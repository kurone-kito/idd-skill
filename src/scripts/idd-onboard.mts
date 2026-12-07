#!/usr/bin/env node
// idd-generated-from: src/scripts/idd-onboard.mts
//
// The scripts/idd-onboard.mjs copy is generated from the .mts source
// named above by `pnpm run build`. Edit the .mts source, never the
// generated .mjs. See docs/typescript-sources.md.
//
// Onboarding automation CLI — wave 1: placeholder substitution (#1263,
// roadmap #1262). Wave 2 (#1292) adds the --import fetch/copy stage. Wave 3
// (#1293) adds the --verify post-import check stage.
//
// --substitute: given a target tree that already contains the imported
// template files, resolve the seven onboarding placeholders (auto-derived
// from repository evidence where
// `idd-template/docs/onboarding/placeholders.md` defines a derivation;
// explicit flags override) and rewrite the files. `--dry-run` prints the
// per-file, per-placeholder plan without writing anything. That reference
// document is the source of truth this CLI must match; a drift test in
// tests/idd-onboard.test.mts fails on mismatch.
//
// --import: copy the distributed core template file set (and, with
// `--profile vendored-node`, the profile-conditional helper bundle) from a
// local idd-skill source tree into a target repository. The file set is
// read from `audit/sync-manifest.json`'s `idd-template-core-files`
// generated block — the same canonical source `sync-docs.mjs` /
// `audit-docs.mjs` render into `idd-template/ONBOARDING.md`'s Step 2 file
// list — so the CLI and the manual doc can never carry two independently
// hardcoded file lists. A drift test in tests/idd-onboard.test.mts fails on
// mismatch. `--hold <target-path>` (repeatable, #3214) opts an adopter out
// of importing one or more named manifest entries -- for a target file the
// adopter deliberately forked -- while every other resolved entry still
// imports; omitting it leaves this stage's behavior unchanged.
//
// --verify: mechanical pass/fail for a target tree after --import and
// --substitute have run, replacing a manual walkthrough of
// `idd-template/ONBOARDING.md` Step 6 with six check groups: manifest
// completeness (reuses --import's own manifest resolution — no second file
// list), placeholder residue (reuses --substitute's scanner — no second
// scan), a helper-load check (#3238: for --profile vendored-node only,
// spawns every cataloged helper under --target with --help and reports
// any that fail to load), a stale-import signal (re-runs idd-doctor's
// content-based drift detector against the target's imported files
// instead of forking its logic, the #1208 shared-module convention
// `check-pnpm-boundary.mts` already uses), a package-pin advisory
// (#2987: warns, but never blocks, when the target's effective
// `helperRuntime.profile` is `ephemeral-npx`/`package-manager`/`user-global`
// with no
// `helperRuntime.packageSpec` configured, so helper commands silently
// resolve against the mutable default archive URL instead of an audited
// pin), and a held-schema drift advisory (#3215: warns, but never
// blocks, when --hold leaves a src/scripts module behind while a schema
// or fixture it textually references would be updated).
//
// --install-user-global / --uninstall (#4245): expose the user-global
// install and uninstall of user-global-install.mts on this CLI. They call
// only that module's install, uninstall, and plan functions, and add no
// write or removal of their own.

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { resolveBundleRoot } from './bundle-root.mts';
import { stripLeadingArgumentSeparator } from './cli-args.mts';
import type {
  BindDistributionSelectionResult,
  DistributionSelectionReport,
} from './distribution-selection.mts';
import {
  bindDistributionSelection,
  inspectDistributionSelection,
  isNoFollowReadSupported,
  NODE_FS_OPS,
  readNoFollowBytes,
} from './distribution-selection.mts';
import { safeGhText } from './gh-exec.mts';
import type {
  HelperCliResult,
  IddHelperErrorKind,
} from './helper-cli-runner.mts';
import {
  applyHelperCliOutcomeWhenDisabled,
  buildHelperErrorEnvelope,
  classifyHelperError,
  isHelperErrorEnvelopeEnabled,
  markCliUsageError,
  runHelperCli,
  writeStderrSync,
} from './helper-cli-runner.mts';
import {
  buildCommandCatalog,
  collectHelperRuntimeEvidence,
  collectVendoredFiles,
  PROFILE_NAMES,
} from './helper-runtime-manifest.mts';
import { findMissingWorktreeHardening } from './idd-doctor.mts';
import type {
  HearingCatalogItem,
  OnboardingHearingCatalog,
} from './onboarding-hearing.mts';
import { loadOnboardingHearingCatalog } from './onboarding-hearing.mts';
import {
  inspectDevelopmentBranch,
  inspectHelperRuntimeConfig,
  normalizePolicyConfig,
} from './policy-helpers.mts';
import type { PromptFn } from './readline-prompt.mts';
import { makeReadlinePrompt } from './readline-prompt.mts';
import {
  ENTRY_HARNESSES,
  type EntryHarness,
} from './user-global-entry-files.mts';
import type {
  PrepareDistributionOptions,
  PreparedDistributionResult,
  UnrecordedPath,
} from './user-global-install.mts';
import {
  installPayload,
  planInstall,
  planUninstall,
  prepareDistributionSet,
  uninstallPayload,
} from './user-global-install.mts';
import type { FsOps } from './user-global-paths.mts';
import {
  loadJson,
  validate,
  validateConfigSection,
} from './validate-schemas.mts';

/** Substitution role of a placeholder: only `command` rows may be `true`. */
export type OnboardingPlaceholderKind = 'identity' | 'command';

/** One of the seven template placeholders the replacement pass rewrites. */
export interface OnboardingPlaceholder {
  /** Bare name as it appears between the braces, e.g. `REPO_NAME`. */
  name: string;
  /** Literal doubled-brace token to replace in scanned files. */
  token: string;
  kind: OnboardingPlaceholderKind;
  /** CLI override flag, e.g. `--repo-name`. */
  flag: string;
}

function placeholder(
  name: string,
  kind: OnboardingPlaceholderKind,
  flag: string,
): OnboardingPlaceholder {
  return { name, token: `{{${name}}}`, kind, flag };
}

/**
 * The seven placeholders, in the order of the "Final placeholder
 * meanings" table in `idd-template/docs/onboarding/placeholders.md`. The
 * drift test asserts this list matches that table exactly.
 */
export const ONBOARDING_PLACEHOLDERS: readonly OnboardingPlaceholder[] = [
  placeholder('REPO_NAME', 'identity', '--repo-name'),
  placeholder('PROJECT_MARKER_PREFIX', 'identity', '--marker-prefix'),
  placeholder('TRUSTED_MARKER_ACTOR', 'identity', '--trusted-marker-actor'),
  placeholder('FIX_VALIDATE_COMMANDS', 'command', '--fix-validate-commands'),
  placeholder(
    'PRE_PUSH_VALIDATE_COMMANDS',
    'command',
    '--pre-push-validate-commands',
  ),
  placeholder(
    'POST_FIX_VALIDATE_COMMANDS',
    'command',
    '--post-fix-validate-commands',
  ),
  placeholder('INSTALL_DEPS_COMMAND', 'command', '--install-deps-command'),
];

/** Validation pattern for the PROJECT_MARKER_PREFIX value (reference). */
export const MARKER_PREFIX_PATTERN = /^[a-z][a-z0-9-]{1,31}$/;

/** Owner/repo pair parsed from a git remote URL. */
export interface RemoteRepoRef {
  /**
   * Owner segment, known only for the plain two-segment `owner/repo`
   * form; deeper paths (GitLab subgroups, Azure `_git` routes) leave it
   * `null` rather than guessing a wrong segment.
   */
  owner: string | null;
  repo: string;
}

/**
 * Parse the owner and repository short name from a git remote URL.
 * Supports the common `https://`, `ssh://`, and scp-like
 * `git@host:owner/repo(.git)` forms, tolerating a trailing slash.
 * Returns `null` when the URL does not carry a repository path —
 * derivation then falls back to flags.
 */
export function parseRemoteRepoRef(url: unknown): RemoteRepoRef | null {
  const raw = String(url ?? '')
    .trim()
    .replace(/\/+$/, '');
  if (raw === '') {
    return null;
  }
  // Normalize the scp-like form (`git@host:owner/repo.git`) into a path.
  const scpMatch = raw.match(/^[\w.-]+@([\w.-]+):(.+)$/);
  const path = scpMatch
    ? scpMatch[2]
    : raw.replace(/^[a-z+]+:\/\/([^/@]+@)?[^/]+\//i, '');
  if (path === raw && !scpMatch) {
    return null;
  }
  const segments = path.split('/').filter((segment) => segment.length > 0);
  if (segments.length < 2) {
    return null;
  }
  const repo = (segments[segments.length - 1] ?? '').replace(/\.git$/, '');
  if (repo === '') {
    return null;
  }
  const owner = segments.length === 2 ? (segments[0] ?? null) : null;
  return { owner, repo };
}

/**
 * Normalize a repository short name into a PROJECT_MARKER_PREFIX
 * candidate: lowercase, non-`[a-z0-9-]` runs collapsed to `-`, leading
 * non-letter characters stripped (the prefix must start with a letter),
 * cut to 32 characters, trailing `-` stripped. Returns `null` when the
 * result does not satisfy `MARKER_PREFIX_PATTERN` (fail closed).
 */
export function deriveMarkerPrefix(repoName: unknown): string | null {
  const candidate = String(repoName ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[^a-z]+/, '')
    .slice(0, 32)
    .replace(/-+$/, '');
  return MARKER_PREFIX_PATTERN.test(candidate) ? candidate : null;
}

/**
 * JSON-escape a substitution value for a placeholder site inside a JSON
 * string field (the template provides the surrounding quotes, so this is
 * the escaped string *content* only). Escaping is a property of the
 * substitution site, not the value: the same command row lands raw in
 * the markdown command tables and escaped inside `config.json`, and the
 * onboarding reference requires the JSON command strings to stay
 * JSON-escaped rather than raw shell.
 */
export function escapeJsonStringContent(value: string): string {
  return JSON.stringify(value).slice(1, -1);
}

/** Install command per detected Node.js package manager. */
const NODE_INSTALL_COMMANDS: Record<string, string> = {
  npm: 'npm install',
  pnpm: 'pnpm install',
  yarn: 'yarn install',
};

/**
 * Python tool table from the reference (`pyproject.toml` tool section →
 * command). Patterns match the bare `[tool.x]` header and its dotted
 * sub-tables (`[tool.x.y]`), the common real-world shape.
 */
const PYPROJECT_TOOL_COMMANDS: readonly {
  pattern: RegExp;
  command: string;
}[] = [
  { pattern: /^\s*\[tool\.poetry[.\]]/mu, command: 'poetry install' },
  { pattern: /^\s*\[tool\.pdm[.\]]/mu, command: 'pdm install' },
  { pattern: /^\s*\[tool\.hatch[.\]]/mu, command: 'hatch env create' },
  { pattern: /^\s*\[tool\.uv[.\]]/mu, command: 'uv sync' },
];

// lstatSync, not statSync: every existence/type check below feeds a
// decision about whether it is safe to read from or write to a path (the
// --import planner's fileExists / pathExists / hasNonDirectoryAncestor,
// plus the placeholder-derivation checks below that also call
// fileExists). statSync follows symlinks, so a symlink leaf or ancestor
// would be silently treated as whatever it points to; a symlink inside
// --source or --target could then let a copy read from or write outside
// the intended root. lstatSync reports the entry itself, so any symlink
// is classified as "not a plain file/directory" and — for the --import
// planner — falls through to the existing blocked-non-file handling
// instead of being followed.

function fileExists(root: string, name: string): boolean {
  try {
    return lstatSync(join(root, name)).isFile();
  } catch {
    return false;
  }
}

/** Whether any filesystem entry exists at `root`/`name`, of any type. */
function pathExists(root: string, name: string): boolean {
  try {
    lstatSync(join(root, name));
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether any ancestor directory segment of `root`/`relativePath` already
 * exists as a non-directory entry (e.g. a plain file — or a symlink,
 * including one that points at a real directory — at `.github` when
 * planning `.github/idd/config.json`). `mkdirSync`'s recursive mode
 * cannot create a directory through such an obstruction (and would
 * otherwise silently traverse a symlinked ancestor), so this must be
 * checked separately from the leaf path itself (see `pathExists`).
 * `relativePath` uses `/` separators, matching every
 * `ManifestFile.targetPath` in this module. A missing (rather than
 * non-directory) ancestor is fine — `mkdirSync`'s recursive mode creates
 * it — so this returns `false` as soon as an ancestor segment does not
 * exist yet.
 */
function hasNonDirectoryAncestor(root: string, relativePath: string): boolean {
  const segments = relativePath.split('/').slice(0, -1);
  let current = root;
  for (const segment of segments) {
    current = join(current, segment);
    try {
      if (!lstatSync(current).isDirectory()) {
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

function readTextIfPresent(root: string, name: string): string | null {
  try {
    return readFileSync(join(root, name), 'utf8');
  } catch {
    return null;
  }
}

/** Dependency tooling recognized by the derivation table. */
function hasAnyRecognizedTooling(targetDir: string): boolean {
  return (
    fileExists(targetDir, 'package.json') ||
    fileExists(targetDir, 'pnpm-lock.yaml') ||
    fileExists(targetDir, 'package-lock.json') ||
    fileExists(targetDir, 'yarn.lock') ||
    fileExists(targetDir, 'requirements.txt') ||
    fileExists(targetDir, 'pyproject.toml') ||
    fileExists(targetDir, 'go.mod') ||
    fileExists(targetDir, 'Gemfile') ||
    fileExists(targetDir, 'Cargo.toml')
  );
}

/**
 * Derive the INSTALL_DEPS_COMMAND row from the target tree per the
 * reference table. Returns `null` when the evidence is ambiguous or
 * insufficient (bare `package.json` without package-manager signals,
 * `pyproject.toml` + `requirements.txt` together, an unrecognized Python
 * tool) — the reference says not to guess in those cases. Returns the
 * no-op `true` only when no standard dependency tooling exists at all.
 */
export function deriveInstallDepsCommand(targetDir: string): string | null {
  const hasRequirements = fileExists(targetDir, 'requirements.txt');
  const pyproject = readTextIfPresent(targetDir, 'pyproject.toml');
  if (hasRequirements && pyproject !== null) {
    // Both Python workflows present: confirm with the operator.
    return null;
  }
  // The reference's Node signals — declared packageManager metadata or
  // exactly one supported lockfile — apply with or without a
  // package.json alongside them.
  const evidence = collectHelperRuntimeEvidence(targetDir);
  if (evidence.detectedPackageManager !== '') {
    return NODE_INSTALL_COMMANDS[evidence.detectedPackageManager] ?? null;
  }
  if (fileExists(targetDir, 'package.json')) {
    // A bare package.json without those signals is not enough evidence
    // to infer `npm install`.
    return null;
  }
  if (hasRequirements) {
    return 'pip install -r requirements.txt';
  }
  if (pyproject !== null) {
    const match = PYPROJECT_TOOL_COMMANDS.find(({ pattern }) =>
      pattern.test(pyproject),
    );
    return match ? match.command : null;
  }
  if (fileExists(targetDir, 'go.mod')) {
    return 'go mod download';
  }
  if (fileExists(targetDir, 'Gemfile')) {
    return 'bundle install';
  }
  if (!hasAnyRecognizedTooling(targetDir)) {
    return 'true';
  }
  return null;
}

/** The three validate-command rows derived together. */
export interface ValidateCommandRows {
  fixValidate: string | null;
  prePushValidate: string | null;
  postFixValidate: string | null;
}

// The exact set of doubled-brace tokens this module's own onboarding
// substitution ever writes/reads (ONBOARDING_PLACEHOLDERS above). An
// adopter's own commands row can legitimately hold a `{{...}}`-shaped
// literal value that has nothing to do with this onboarding flow (their
// own downstream template syntax); only a row matching one of *our* seven
// known tokens is unresolved onboarding residue worth treating as unset,
// not any string that merely has the same doubled-brace shape (Copilot
// review on PR #2254).
const KNOWN_PLACEHOLDER_TOKENS: ReadonlySet<string> = new Set(
  ONBOARDING_PLACEHOLDERS.map((entry) => entry.token),
);

/**
 * Read the target tree's existing `.github/idd/config.json` `commands`
 * table, when present, parseable, and non-empty (#2222). A row still
 * holding one of this module's own unsubstituted onboarding placeholder
 * tokens — a freshly imported tree before `--substitute` has run, e.g.
 * the raw doubled-brace FIX_VALIDATE_COMMANDS token (spelled without
 * braces here per this module's own comment convention below, so this
 * file's own generated `.mjs` copy never registers as leftover template
 * residue) — is treated as unset rather than as a real existing value.
 * Returns `null` for a missing file, unparseable JSON, or an
 * absent/non-object/empty `commands` table; every such case means
 * first-time onboarding, so the caller falls back to the
 * package.json-derived heuristic unchanged.
 *
 * Exported so `runImportCli` can snapshot the pre-import table before
 * `--import` overwrites `.github/idd/config.json`, restoring it afterward
 * via `restoreExistingCommandsTable` below.
 */
export function readExistingCommandsTable(
  targetDir: string,
): Record<string, string> | null {
  // fileExists uses lstatSync (never follows symlinks), matching this
  // module's existing convention (see the lstatSync note above) --
  // readTextIfPresent's plain readFileSync would otherwise happily follow
  // a symlinked config.json (or a symlinked .github/.github/idd ancestor
  // directory -- fileExists alone only lstats the leaf) and let its
  // target-boundary-external content leak into the substitution verdict
  // and target files (#2254 review).
  if (
    hasNonDirectoryAncestor(targetDir, '.github/idd/config.json') ||
    !fileExists(targetDir, '.github/idd/config.json')
  ) {
    return null;
  }
  const configText = readTextIfPresent(targetDir, '.github/idd/config.json');
  if (configText === null) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(configText);
  } catch {
    return null;
  }
  // A valid JSON document can still parse to a non-object root (`null`, a
  // number, a bare string, an array) -- guard before reading `.commands`
  // off it, since a `null` root would otherwise throw on property access
  // rather than being treated as "no commands table" like every other
  // malformed-config case above.
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const commands = (parsed as { commands?: unknown }).commands;
  if (
    commands === null ||
    typeof commands !== 'object' ||
    Array.isArray(commands)
  ) {
    return null;
  }
  const table: Record<string, string> = {};
  for (const [key, value] of Object.entries(
    commands as Record<string, unknown>,
  )) {
    const trimmed = typeof value === 'string' ? value.trim() : '';
    if (trimmed !== '' && !KNOWN_PLACEHOLDER_TOKENS.has(trimmed)) {
      table[key] = value as string;
    }
  }
  return Object.keys(table).length > 0 ? table : null;
}

/**
 * Derive the three validate-command rows from the target tree per the
 * reference patterns: Node trees read the existing `package.json` scripts;
 * `go.mod` / `Cargo.toml` trees use the fixed rows; a tree with no
 * recognized tooling at all takes the no-op `true` rows. Anything else
 * stays unresolved so the operator supplies flags.
 *
 * A re-import against a tree that already carries a populated `commands`
 * table in `.github/idd/config.json` (#2222) prefers each existing row
 * over this re-derivation instead of silently overwriting a deliberately
 * customized command with a mechanically re-derived one; the caller's own
 * `--*-commands` flag overrides still take priority over both (applied by
 * `resolvePlaceholderValues`, not here). Only a row the existing table
 * leaves unset falls through to the heuristic below, and a first-time
 * onboarding (no existing table) leaves every row on the heuristic exactly
 * as before.
 */
export function deriveValidateCommands(targetDir: string): ValidateCommandRows {
  const heuristic = deriveValidateCommandsFromTooling(targetDir);
  const existing = readExistingCommandsTable(targetDir);
  if (existing === null) {
    return heuristic;
  }
  return {
    fixValidate: existing['fix-validate'] ?? heuristic.fixValidate,
    prePushValidate: existing['pre-push-validate'] ?? heuristic.prePushValidate,
    postFixValidate: existing['post-fix-validate'] ?? heuristic.postFixValidate,
  };
}

function deriveValidateCommandsFromTooling(
  targetDir: string,
): ValidateCommandRows {
  const packageJsonText = readTextIfPresent(targetDir, 'package.json');
  if (packageJsonText !== null) {
    let scripts: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(packageJsonText) as {
        scripts?: Record<string, unknown>;
      };
      scripts = parsed.scripts ?? {};
    } catch {
      // Unparseable package.json: leave every row unresolved.
      return {
        fixValidate: null,
        prePushValidate: null,
        postFixValidate: null,
      };
    }
    const evidence = collectHelperRuntimeEvidence(targetDir);
    const pm = evidence.detectedPackageManager;
    if (pm === '') {
      // Package manager unknown or ambiguous: do not guess npm — the
      // same fail-closed stance deriveInstallDepsCommand applies to the
      // exact same evidence.
      return {
        fixValidate: null,
        prePushValidate: null,
        postFixValidate: null,
      };
    }
    const fixValidate =
      'lint:fix' in scripts && 'lint' in scripts
        ? `${pm} run lint:fix && ${pm} run lint`
        : null;
    const prePushParts = ['lint', 'build', 'test'].filter(
      (name) => name in scripts,
    );
    const prePushValidate =
      prePushParts.length > 0
        ? prePushParts.map((name) => `${pm} run ${name}`).join(' && ')
        : null;
    // Superset of the two rows with duplicate steps removed (a naive
    // concatenation would run `<pm> run lint` twice back to back).
    const postFixCommands = [
      ...(fixValidate ? fixValidate.split(' && ') : []),
      ...(prePushValidate ? prePushValidate.split(' && ') : []),
    ].filter((command, index, all) => all.indexOf(command) === index);
    const postFixValidate =
      postFixCommands.length > 0 ? postFixCommands.join(' && ') : null;
    return { fixValidate, prePushValidate, postFixValidate };
  }
  if (fileExists(targetDir, 'go.mod')) {
    return {
      fixValidate: 'go fmt ./...',
      prePushValidate: 'go vet ./... && go test ./...',
      postFixValidate: 'go fmt ./... && go vet ./... && go test ./...',
    };
  }
  if (fileExists(targetDir, 'Cargo.toml')) {
    return {
      fixValidate: 'cargo fmt',
      prePushValidate: 'cargo check && cargo test',
      postFixValidate: 'cargo fmt && cargo check && cargo test',
    };
  }
  if (!hasAnyRecognizedTooling(targetDir)) {
    return {
      fixValidate: 'true',
      prePushValidate: 'true',
      postFixValidate: 'true',
    };
  }
  return { fixValidate: null, prePushValidate: null, postFixValidate: null };
}

/** Escape a literal string for embedding in a `RegExp` source. */
function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

// The three validate-command rows (#2222) and install-deps are restored
// the same way. install-deps is restored too: a forced re-import must not
// discard a customized install command. The restore only replaces a row
// that is still the raw placeholder token, so an operator's value survives,
// and a fresh placeholder is left for --substitute to resolve through
// deriveInstallDepsCommand.
const RESTORABLE_COMMAND_KEYS: ReadonlySet<string> = new Set([
  'fix-validate',
  'pre-push-validate',
  'post-fix-validate',
  'install-deps',
]);

/**
 * The optional Windows gate entry (#5420, child of #5416). The template has no
 * row for it, so the restore inserts an operator value after the
 * `post-fix-validate` row. A placeholder or empty value is never copied.
 */
const OPTIONAL_RESTORABLE_COMMAND_KEYS: ReadonlySet<string> = new Set([
  'pre-push-validate-windows',
]);

/** A usable operator command: non-empty and not a double-brace placeholder token. */
function isUsableOperatorCommand(value: string): boolean {
  const trimmed = value.trim();
  return trimmed !== '' && !/^\{\{[A-Z][A-Z0-9_]*\}\}$/u.test(trimmed);
}

/** The optional entries of a snapshot that hold a usable operator value (#5420). */
function usableOptionalCommandKeys(
  existingCommands: Record<string, string> | null,
): string[] {
  if (existingCommands === null) return [];
  return [...OPTIONAL_RESTORABLE_COMMAND_KEYS].filter((key) => {
    const value = existingCommands[key];
    return typeof value === 'string' && isUsableOperatorCommand(value);
  });
}

/**
 * Insert `"key": "value"` after the `"post-fix-validate"` row, with that row's
 * indentation and the file's own line ending. A comma goes directly after the
 * matched row, so the new row never carries its own trailing comma, and a row
 * that already had a following comma keeps it. Returns null when the row is
 * not found. Slicing, not a replacement string, keeps `$` sequences in the value
 * literal.
 */
function insertAfterPostFixValidate(
  text: string,
  key: string,
  value: string,
): string | null {
  const rowPattern = /"post-fix-validate"\s*:\s*"(?:[^"\\\n]|\\.)*"/u;
  const match = rowPattern.exec(text);
  if (match === null) return null;
  const end = match.index + match[0].length;
  const lineStart = text.lastIndexOf('\n', match.index) + 1;
  const indent = /^[ \t]*/u.exec(text.slice(lineStart))?.[0] ?? '';
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const row = `"${key}": "${escapeJsonStringContent(value)}"`;
  return `${text.slice(0, end)},${eol}${indent}${row}${text.slice(end)}`;
}

/**
 * Restore a target's pre-import command row values into its freshly-copied
 * `.github/idd/config.json` (#2222), and return the optional entries that were
 * not written (#5420).
 *
 * `--import` copies `.github/idd/config.json` byte-for-byte from source, so a
 * re-import over an onboarded target clobbers an operator's customized
 * `commands` table. The restore puts back operator values:
 * - `RESTORABLE_COMMAND_KEYS` rows, only where the copied row is still the raw
 *   placeholder token; a source-provided literal value is left untouched.
 * - `OPTIONAL_RESTORABLE_COMMAND_KEYS` (`pre-push-validate-windows`): a usable
 *   operator value replaces a placeholder row when the template has one, and is
 *   inserted after the `post-fix-validate` row when the template has no row.
 *   When `post-fix-validate` is not found, nothing is inserted and the key is
 *   returned.
 *
 * Call this after `applyImportPlan` has copied the target tree, passing the
 * `commands` snapshot `readExistingCommandsTable` captured from the pre-import
 * target. Every path returns the list, including the early returns for a
 * missing snapshot or config, and the list is empty when nothing is pending.
 */
export function restoreExistingCommandsTable(
  targetDir: string,
  existingCommands: Record<string, string> | null,
): string[] {
  const optionalCandidates = usableOptionalCommandKeys(existingCommands);
  if (existingCommands === null || Object.keys(existingCommands).length === 0) {
    return optionalCandidates;
  }
  const configRelativePath = '.github/idd/config.json';
  // Same ancestor-and-leaf symlink rejection as readExistingCommandsTable
  // above -- a symlinked config.json, or a symlinked .github/.github/idd
  // ancestor directory, would otherwise let this function write through
  // it to a target-boundary-external file.
  if (
    hasNonDirectoryAncestor(targetDir, configRelativePath) ||
    !fileExists(targetDir, configRelativePath)
  ) {
    return optionalCandidates;
  }
  const text = readTextIfPresent(targetDir, configRelativePath);
  if (text === null) {
    return optionalCandidates;
  }
  let updated = text;
  for (const [key, value] of Object.entries(existingCommands)) {
    if (!RESTORABLE_COMMAND_KEYS.has(key)) {
      continue;
    }
    const rowPattern = new RegExp(
      `("${escapeRegExpLiteral(key)}"\\s*:\\s*)"\\{\\{[A-Z][A-Z0-9_]*\\}\\}"`,
    );
    updated = updated.replace(
      rowPattern,
      (_match, prefix: string) =>
        `${prefix}"${escapeJsonStringContent(value)}"`,
    );
  }
  const written = new Set<string>();
  for (const key of optionalCandidates) {
    const value = (existingCommands[key] ?? '') as string;
    const placeholderRow = new RegExp(
      `("${escapeRegExpLiteral(key)}"\\s*:\\s*)"\\{\\{[A-Z][A-Z0-9_]*\\}\\}"`,
    );
    if (placeholderRow.test(updated)) {
      updated = updated.replace(
        placeholderRow,
        (_match, prefix: string) =>
          `${prefix}"${escapeJsonStringContent(value)}"`,
      );
      written.add(key);
      continue;
    }
    if (new RegExp(`"${escapeRegExpLiteral(key)}"\\s*:`).test(updated)) {
      // A literal template row is left untouched, so the entry stays pending.
      continue;
    }
    const inserted = insertAfterPostFixValidate(updated, key, value);
    if (inserted !== null) {
      updated = inserted;
      written.add(key);
    }
  }
  if (updated !== text) {
    writeFileSync(join(targetDir, ...configRelativePath.split('/')), updated);
  }
  return optionalCandidates.filter((key) => !written.has(key));
}

/** How a placeholder value was established. */
export type PlaceholderValueSource = 'flag' | 'derived';

/** A resolved placeholder value with its provenance. */
export interface ResolvedPlaceholderValue {
  value: string;
  source: PlaceholderValueSource;
}

/** Explicit override values keyed by placeholder name. */
export type PlaceholderOverrides = Partial<Record<string, string>>;

/** Injectable evidence readers so resolution stays unit-testable. */
export interface OnboardEvidenceReaders {
  /** Returns the target tree's `remote.origin.url`, or `null`. */
  readRemoteUrl?: (targetDir: string) => string | null;
  /**
   * Returns the repository's live GitHub default branch (#2271), or
   * `null` when `gh` is unavailable, unauthenticated, or the read fails.
   * Injectable so hearing-flow tests never need real `gh` credentials.
   */
  readDefaultBranch?: (targetDir: string) => string | null;
  /**
   * True when `branch` exists on the configured `origin` remote (#2271).
   * Injectable for the same reason as {@link readDefaultBranch} -- the
   * default implementation shells out to `git ls-remote`, which real
   * unit tests must not depend on.
   */
  readRemoteBranchExists?: (targetDir: string, branch: string) => boolean;
}

/** Default remote-URL reader: `git -C <target> config remote.origin.url`. */
export function readGitRemoteUrl(targetDir: string): string | null {
  try {
    const output = execFileSync(
      'git',
      ['-C', targetDir, 'config', '--get', 'remote.origin.url'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    return output === '' ? null : output;
  } catch {
    return null;
  }
}

/**
 * Default GitHub default-branch reader: `gh repo view <owner>/<repo>
 * --json defaultBranchRef` (#2271), via the shared `gh-exec.mts` layer
 * (#1675 -- every `gh` spawn routes through it, never a direct spawn of
 * the `gh` executable itself). The explicit `owner/repo` positional (derived
 * from the target's own `remote.origin.url`, the same evidence
 * `resolvePlaceholderValues`'s `REPO_NAME` already reads) means this
 * never depends on this *process's* cwd matching `targetDir`, unlike a
 * bare `gh repo view`. Returns `null` on any failure -- unparsable
 * remote, missing `gh`, no auth, no network, or an incomplete response --
 * so callers fall back to treating the candidate as undetermined.
 */
export function readGithubDefaultBranch(targetDir: string): string | null {
  const remoteRef = parseRemoteRepoRef(readGitRemoteUrl(targetDir));
  if (!remoteRef || remoteRef.owner === null) {
    return null;
  }
  const output = safeGhText([
    'repo',
    'view',
    `${remoteRef.owner}/${remoteRef.repo}`,
    '--json',
    'defaultBranchRef',
  ]);
  if (output === '') {
    return null;
  }
  try {
    const parsed = JSON.parse(output) as {
      defaultBranchRef?: { name?: unknown };
    };
    const branch = parsed.defaultBranchRef?.name;
    return typeof branch === 'string' && branch.length > 0 ? branch : null;
  } catch {
    return null;
  }
}

/**
 * Default remote-branch-existence reader: `git ls-remote --exit-code
 * --heads origin <branch>` (#2271). Deliberately independent of `gh` --
 * a plain `git`-only check so recording an explicitly-selected
 * development branch never requires GitHub CLI auth, only the `origin`
 * remote already required for `readGitRemoteUrl` above.
 */
export function checkGitRemoteBranchExists(
  targetDir: string,
  branch: string,
): boolean {
  try {
    execFileSync(
      'git',
      [
        '-C',
        targetDir,
        'ls-remote',
        '--exit-code',
        '--heads',
        'origin',
        branch,
      ],
      { stdio: 'ignore' },
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Derive the onboarding candidate for `developmentBranch` (#2271): the
 * repository's live GitHub default branch, via the injectable
 * {@link OnboardEvidenceReaders.readDefaultBranch} (default
 * {@link readGithubDefaultBranch}). Returns `null` when undetermined --
 * the hearing flow then falls back to prompting with no derived default.
 */
export function deriveDevelopmentBranchCandidate(
  targetDir: string,
  readers: OnboardEvidenceReaders = {},
): string | null {
  const readDefaultBranch =
    readers.readDefaultBranch ?? readGithubDefaultBranch;
  return readDefaultBranch(targetDir);
}

/** Outcome of resolving all seven placeholder values for a target tree. */
export interface PlaceholderResolution {
  values: Record<string, ResolvedPlaceholderValue | null>;
  /** Placeholder names that could not be resolved. */
  unresolved: string[];
}

/**
 * Resolve the seven placeholder values: explicit flag overrides win;
 * otherwise auto-derive from the target tree where the reference defines
 * a derivation. Enforces the no-op rule (`true` is valid only for the
 * command placeholders) and the marker-prefix pattern on explicit
 * overrides (fail closed on invalid input rather than substituting a
 * value the template contract rejects).
 *
 * `TRUSTED_MARKER_ACTOR` is never auto-derived: the remote owner slug is
 * an organization name on org-owned repositories, not a login that posts
 * markers, so silently writing it into the trust configuration would
 * fail open. The reference's owner-derived candidate is an operator
 * proposal, not a substitution value — the flag is required.
 */
export function resolvePlaceholderValues(
  targetDir: string,
  overrides: PlaceholderOverrides = {},
  readers: OnboardEvidenceReaders = {},
): PlaceholderResolution {
  const knownNames = new Set(
    ONBOARDING_PLACEHOLDERS.map((entry) => entry.name),
  );
  for (const key of Object.keys(overrides)) {
    if (!knownNames.has(key)) {
      throw markCliUsageError(
        new Error(`unknown placeholder override: ${key}`),
      );
    }
  }
  for (const entry of ONBOARDING_PLACEHOLDERS) {
    const override = overrides[entry.name];
    if (override === 'true' && entry.kind !== 'command') {
      throw markCliUsageError(
        new Error(
          `the no-op value "true" is only valid for command placeholders, not ${entry.name}`,
        ),
      );
    }
  }
  const markerOverride = overrides.PROJECT_MARKER_PREFIX;
  if (
    markerOverride !== undefined &&
    !MARKER_PREFIX_PATTERN.test(markerOverride)
  ) {
    throw markCliUsageError(
      new Error(
        `--marker-prefix must match ${MARKER_PREFIX_PATTERN}: ${markerOverride}`,
      ),
    );
  }

  const readRemoteUrl = readers.readRemoteUrl ?? readGitRemoteUrl;
  const remoteRef = parseRemoteRepoRef(readRemoteUrl(targetDir));
  const validateRows = deriveValidateCommands(targetDir);
  // The marker prefix derives from the *finalized* repository name, so an
  // explicit --repo-name feeds the derivation exactly as the reference
  // ("start from the repository name") describes.
  const repoName = overrides.REPO_NAME ?? remoteRef?.repo ?? null;
  const derived: Record<string, string | null> = {
    REPO_NAME: remoteRef?.repo ?? null,
    PROJECT_MARKER_PREFIX:
      repoName !== null ? deriveMarkerPrefix(repoName) : null,
    TRUSTED_MARKER_ACTOR: null,
    FIX_VALIDATE_COMMANDS: validateRows.fixValidate,
    PRE_PUSH_VALIDATE_COMMANDS: validateRows.prePushValidate,
    POST_FIX_VALIDATE_COMMANDS: validateRows.postFixValidate,
    INSTALL_DEPS_COMMAND: deriveInstallDepsCommand(targetDir),
  };

  const values: Record<string, ResolvedPlaceholderValue | null> = {};
  const unresolved: string[] = [];
  for (const entry of ONBOARDING_PLACEHOLDERS) {
    const override = overrides[entry.name];
    let resolved: ResolvedPlaceholderValue | null = null;
    if (override !== undefined) {
      resolved = { value: override, source: 'flag' };
    } else if (derived[entry.name] !== null) {
      resolved = { value: derived[entry.name] as string, source: 'derived' };
    }
    // Values stay raw here; JSON escaping is applied per substitution
    // site by buildSubstitutionPlan (the same value lands raw in the
    // markdown tables and escaped inside config.json string fields).
    values[entry.name] = resolved;
    if (!resolved) {
      unresolved.push(entry.name);
    }
  }
  return { values, unresolved };
}

// Placeholder-shaped tokens: doubled braces around an upper-snake name.
// Comments in this module spell token names WITHOUT the doubled braces:
// idd-doctor's unresolved-placeholder scan reads the generated artifact,
// and a braced example would register as leftover template residue.
const PLACEHOLDER_TOKEN_PATTERN = /\{\{[A-Z][A-Z0-9_]*\}\}/g;

/** Directories never scanned for placeholder tokens. */
const SCAN_EXCLUDED_DIRS = new Set(['.git', 'node_modules']);

/**
 * Paths (relative to the substitution target root, `/`-separated) that
 * document the seven onboarding placeholders rather than consume them —
 * they intentionally keep every worked-example token literal, so a blind
 * global rewrite corrupts their headings and orphans prose that refers
 * back to the token by name (#1924). Both `scanPlaceholderTokens` and
 * `applySubstitutionPlan` skip these paths, so they neither contribute
 * matches to a substitution plan nor get rewritten even if a plan is
 * ever built from a hand-rolled scan. Extend this set in one place if a
 * later meta-doc needs the same carve-out.
 */
export const SCAN_EXCLUDED_PATHS = new Set([
  'docs/onboarding/placeholders.md',
  'docs/customization.md',
  'docs/onboarding/policy-decisions.md',
  // #2489: same type: reference / literal-token-display pattern as the
  // three above, found during a sweep of docs/onboarding/*.md for
  // anything else missed by #1924's original list.
  'docs/onboarding/agent-entry-and-verification.md',
  'docs/onboarding/project-tuning.md',
]);

/** Token occurrences found in one scanned file. */
export interface PlaceholderFileScan {
  /** Path relative to the scan root, `/`-separated. */
  file: string;
  /** Token literal → occurrence count within the file. */
  tokens: Map<string, number>;
}

function isProbablyBinary(content: Buffer): boolean {
  return content.includes(0);
}

/**
 * Walk the target tree (excluding `.git` and `node_modules`, skipping
 * binary files and `SCAN_EXCLUDED_PATHS`) and collect every
 * placeholder-shaped `{{...}}` token per file, in ascending path order.
 * Symlinks are deliberately not followed: imported template files are
 * regular files, and following links could escape the target tree. This
 * function stays whole-tree and scope-agnostic on purpose (#3291): a
 * caller that needs to distinguish an imported file from an adopter-owned
 * one narrows the result afterward via `partitionScansByScope`, so the
 * walk itself never has to know the manifest.
 */
export function scanPlaceholderTokens(
  targetDir: string,
): PlaceholderFileScan[] {
  const results: PlaceholderFileScan[] = [];
  const compareEntryNames = (
    left: { name: string },
    right: { name: string },
  ): number => {
    if (left.name < right.name) {
      return -1;
    }
    return left.name > right.name ? 1 : 0;
  };
  const walk = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort(
      compareEntryNames,
    );
    for (const entry of entries) {
      const absolute = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SCAN_EXCLUDED_DIRS.has(entry.name)) {
          walk(absolute);
        }
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      const relativePath = relative(targetDir, absolute).split('\\').join('/');
      if (SCAN_EXCLUDED_PATHS.has(relativePath)) {
        continue;
      }
      const raw = readFileSync(absolute);
      if (isProbablyBinary(raw)) {
        continue;
      }
      const tokens = new Map<string, number>();
      for (const match of raw
        .toString('utf8')
        .matchAll(PLACEHOLDER_TOKEN_PATTERN)) {
        tokens.set(match[0], (tokens.get(match[0]) ?? 0) + 1);
      }
      if (tokens.size > 0) {
        results.push({
          file: relativePath,
          tokens,
        });
      }
    }
  };
  walk(targetDir);
  return results;
}

/**
 * The subset of `SCAN_EXCLUDED_PATHS` that exists under `targetDir`,
 * sorted. `--substitute` reports this list as `skippedPaths` in its
 * printed verdict so an operator can see the meta-doc carve-out applied
 * rather than inferring it from an absent plan entry.
 */
export function listSkippedPlaceholderPaths(targetDir: string): string[] {
  return [...SCAN_EXCLUDED_PATHS]
    .filter((path) => existsSync(resolve(targetDir, path)))
    .sort();
}

/** One planned rewrite: every occurrence of a token in one file. */
export interface SubstitutionPlanEntry {
  file: string;
  placeholder: string;
  occurrences: number;
  from: string;
  to: string;
}

/** One residue finding: an unresolved placeholder that would survive. */
export interface SubstitutionResidueEntry {
  file: string;
  token: string;
  occurrences: number;
}

/** One informational finding: a `{{...}}`-shaped token not in the seven. */
export interface UnknownTokenEntry {
  file: string;
  token: string;
  occurrences: number;
}

/**
 * The full dry-run/apply plan for one target tree, over whichever scans
 * the caller passes in. `buildSubstitutionPlan` itself is scope-agnostic
 * -- it never reads the filesystem or knows about
 * `SCAN_EXCLUDED_PATHS`/scope narrowing; every caller (`--substitute`,
 * `checkPlaceholderResidue`) pre-filters via `partitionScansByScope`
 * (#3291) before calling this, so only in-scope scans ever reach it.
 */
export interface SubstitutionPlan {
  entries: SubstitutionPlanEntry[];
  /** Unresolved onboarding placeholders — blocking (exit 1). */
  residue: SubstitutionResidueEntry[];
  /**
   * Placeholder-shaped tokens outside the seven, found in an IN-SCOPE
   * file — informational only. A token found in an OUT-OF-SCOPE file
   * instead lands in the caller's own `outOfScopeTokens`
   * (`partitionScansByScope`/`PlaceholderResidueResult`, #3291), never
   * here, regardless of whether it happens to match one of the seven.
   */
  unknownTokens: UnknownTokenEntry[];
}

/**
 * Combine the token scan with the resolved values into the substitution
 * plan: known tokens with resolved values become plan entries; known
 * tokens without values become blocking residue (the reference's final
 * "verify that no `{{...}}` strings remain" pass for the seven); other
 * `{{...}}`-shaped tokens are reported informationally.
 */
export function buildSubstitutionPlan(
  scans: readonly PlaceholderFileScan[],
  resolution: PlaceholderResolution,
): SubstitutionPlan {
  const byToken = new Map(
    ONBOARDING_PLACEHOLDERS.map((entry) => [entry.token, entry]),
  );
  const entries: SubstitutionPlanEntry[] = [];
  const residue: SubstitutionResidueEntry[] = [];
  const unknownTokens: UnknownTokenEntry[] = [];
  for (const scan of scans) {
    for (const [token, occurrences] of scan.tokens) {
      const known = byToken.get(token);
      if (!known) {
        unknownTokens.push({ file: scan.file, token, occurrences });
        continue;
      }
      const resolved = resolution.values[known.name];
      if (!resolved) {
        residue.push({ file: scan.file, token, occurrences });
        continue;
      }
      // Site-aware escaping: a placeholder inside a JSON file sits in a
      // string field the template already quotes, so the value must be
      // JSON-escaped there (a command row containing quotes would
      // otherwise break config.json); every other site takes it raw.
      const isJsonSite = scan.file.endsWith('.json');
      entries.push({
        file: scan.file,
        placeholder: known.name,
        occurrences,
        from: token,
        to: isJsonSite
          ? escapeJsonStringContent(resolved.value)
          : resolved.value,
      });
    }
  }
  return { entries, residue, unknownTokens };
}

/**
 * Apply the plan: rewrite each planned file in a single replacement pass
 * over the placeholder-token pattern, so a token injected by one
 * substitution value is never re-substituted by a later one. Returns the
 * count of files written. `SCAN_EXCLUDED_PATHS` entries are skipped here
 * too, defense-in-depth alongside `scanPlaceholderTokens`'s own skip, in
 * case a caller ever builds a plan from a hand-rolled scan.
 */
export function applySubstitutionPlan(
  targetDir: string,
  plan: SubstitutionPlan,
): number {
  const byFile = new Map<string, Map<string, string>>();
  for (const entry of plan.entries) {
    if (SCAN_EXCLUDED_PATHS.has(entry.file)) {
      continue;
    }
    const tokens = byFile.get(entry.file) ?? new Map<string, string>();
    tokens.set(entry.from, entry.to);
    byFile.set(entry.file, tokens);
  }
  for (const [file, tokens] of byFile) {
    const absolute = resolve(targetDir, file);
    const content = readFileSync(absolute, 'utf8');
    const rewritten = content.replace(
      PLACEHOLDER_TOKEN_PATTERN,
      (token) => tokens.get(token) ?? token,
    );
    writeFileSync(absolute, rewritten);
  }
  return byFile.size;
}

// ---------------------------------------------------------------------------
// --substitute sub-step: untrusted-labeler guard-workflow generation (#2671)
// ---------------------------------------------------------------------------

/** Target-relative path (POSIX, `/`-separated) of the generated guard workflow. */
export const UNTRUSTED_LABELER_GUARD_WORKFLOW_PATH =
  '.github/workflows/strip-untrusted-labels.yml';

/**
 * Read and JSON-parse the target tree's `.github/idd/config.json`, or
 * `null` for a missing file, an unreadable path (e.g. a symlinked
 * ancestor), or unparseable JSON. Mirrors `readExistingCommandsTable`'s
 * fail-safe shape above, but returns the whole parsed document instead of
 * only its `commands` table, for the untrusted-labeler guard-workflow
 * generation step below.
 */
function readTargetPolicyConfig(targetDir: string): unknown {
  if (
    hasNonDirectoryAncestor(targetDir, '.github/idd/config.json') ||
    !fileExists(targetDir, '.github/idd/config.json')
  ) {
    return null;
  }
  const configText = readTextIfPresent(targetDir, '.github/idd/config.json');
  if (configText === null) {
    return null;
  }
  try {
    return JSON.parse(configText);
  } catch {
    return null;
  }
}

/**
 * Escape a value for embedding inside a single-quoted GitHub Actions
 * expression string literal (a literal `'` doubles, the same convention
 * YAML single-quoted scalars already use).
 *
 * Quote-doubling alone is not sufficient: a policy value containing a
 * line-break character can break out of the surrounding `if: |-` block
 * scalar and inject arbitrary top-level YAML keys (e.g. a second
 * `permissions:` block) into the generated workflow file — a real
 * privilege-escalation primitive, since `.github/idd/config.json`
 * typically receives less review scrutiny than
 * `.github/workflows/*.yml` (#2671 review). Reject any control
 * character outright rather than attempting to escape it, since GitHub
 * Actions expression strings have no escape sequence for one. Beyond
 * ASCII C0/DEL, YAML 1.1 (which several GitHub Actions YAML parsers
 * still follow) also treats NEL/C1 (`\x80`-`\x9f`) and the Unicode line
 * (U+2028) and paragraph (U+2029) separators as line breaks, so those
 * are rejected too (#2684 review).
 */
function escapeActionsExpressionStringLiteral(
  value: string,
  context: string,
): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: deliberately matching C0/C1/DEL to reject them
  if (/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(value)) {
    throw new Error(
      `${context} must not contain control characters (including newlines): ${JSON.stringify(value)}`,
    );
  }
  return value.replace(/'/g, "''");
}

/**
 * Policy shape this generation step reads: the `labels.*` fields of
 * `normalizePolicyConfig().labels`, plus `confirmationLabelName` from
 * `normalizePolicyConfig().autoDecide` (#4959). The confirmation label name
 * is required, so no caller can leave it out of the reserved set by accident.
 */
export interface UntrustedLabelerGuardLabelsPolicy {
  roadmapLabelName: string;
  blockedByHumanLabelName: string;
  needsDecisionLabelName: string;
  authoringOnlyLabelName: string;
  /** The effective `autoDecide.confirmationLabelName`. */
  confirmationLabelName: string;
  untrustedLabelerLogins: readonly string[];
}

/**
 * Build the generated `strip-untrusted-labels.yml` content from a target
 * repository's own configured (or defaulted) `labels.roadmapLabelName` /
 * `labels.blockedByHumanLabelName` / `labels.needsDecisionLabelName` /
 * `labels.authoringOnlyLabelName` / `autoDecide.confirmationLabelName`
 * (#4959) and declared `labels.untrustedLabelerLogins` (#2671) — the same
 * trust-model shape as this repository's own hand-written workflow of the
 * same name, but with the reserved-label set and untrusted-actor logins
 * substituted from the target's own policy instead of hardcoded. Never
 * called with an empty `untrustedLabelerLogins`; the caller skips
 * generation entirely in that case (opt-in, not opt-out).
 */
export function buildUntrustedLabelerGuardWorkflowContent(
  labels: UntrustedLabelerGuardLabelsPolicy,
): string {
  const labelFields: readonly [name: string, value: string][] = [
    ['labels.roadmapLabelName', labels.roadmapLabelName],
    ['labels.blockedByHumanLabelName', labels.blockedByHumanLabelName],
    ['labels.needsDecisionLabelName', labels.needsDecisionLabelName],
    ['labels.authoringOnlyLabelName', labels.authoringOnlyLabelName],
    // #4959: a confirmation label applied by an untrusted labeler would hide
    // an ordinary issue from Discover, the same as a stray hold label.
    ['autoDecide.confirmationLabelName', labels.confirmationLabelName],
  ];
  const labelCondition = labelFields
    .map(
      ([context, name]) =>
        `github.event.label.name == '${escapeActionsExpressionStringLiteral(name, context)}'`,
    )
    .join(' || ');
  const loginsJson = escapeActionsExpressionStringLiteral(
    JSON.stringify(labels.untrustedLabelerLogins),
    'labels.untrustedLabelerLogins',
  );
  return `# Generated by \`node scripts/idd-onboard.mjs --substitute\` from this
# repository's own \`.github/idd/config.json\` \`labels.*\` and
# \`autoDecide.confirmationLabelName\` configuration (#2671). Re-running
# onboarding regenerates this file; edit
# \`labels.untrustedLabelerLogins\` / \`labels.roadmapLabelName\` /
# \`labels.blockedByHumanLabelName\` / \`labels.needsDecisionLabelName\` /
# \`labels.authoringOnlyLabelName\` / \`autoDecide.confirmationLabelName\`
# instead of this file directly.
#
# Trust model: this workflow triggers on \`issues: labeled\` and
# \`pull_request_target: labeled\`, which each fire once per label
# application and carry both \`label.name\` and \`sender.login\` (the actor
# who applied that specific label) in the event payload -- no extra API
# call is needed to attribute the mutation to an actor.
#   - \`pull_request_target\`, not \`pull_request\`, for the PR branch: a
#     label applied to a fork-originated PR gets an automatically
#     read-only \`GITHUB_TOKEN\` under \`pull_request\` regardless of the
#     declared \`permissions:\` block below -- the label-removal call would
#     silently 403 with no visible failure. \`pull_request_target\` grants
#     the base-repository token scopes declared below regardless of fork
#     origin. This is safe here because no repository content is ever
#     checked out (see below), so there is no PR-supplied workflow or code
#     to run with the elevated token.
#   - The job runs only when BOTH hold for this one event:
#     \`github.event.sender.login\` is one of this repository's declared
#     \`labels.untrustedLabelerLogins\`, AND \`github.event.label.name\` is
#     one of this repository's configured reserved IDD labels.
#   - This is fail-safe by construction against ever re-fighting a human: a
#     human re-adding the same label afterward is a *separate* \`labeled\`
#     event whose \`sender.login\` is the human, not a declared untrusted
#     labeler, so the condition above does not match and the human's
#     re-add is left untouched.
#   - No repository content is checked out (this job never runs
#     \`actions/checkout\`) and no code from the issue/PR body, comments, or
#     label metadata is executed. The job's only action is a single \`gh\`
#     call that removes one already-known label from one already-known
#     issue or pull request via the REST/GraphQL API.
#   - \`permissions:\` stays least-privilege: \`issues: write\` and
#     \`pull-requests: write\` only -- no \`contents\` or other elevated
#     scopes.
# If a future change widens the trigger, adds repository checkout, executes
# issue/PR-supplied content, or broadens \`permissions:\`, re-review this
# trust model before merging that change.
name: Strip untrusted reserved IDD labels
on:
  issues:
    types:
      - labeled
  pull_request_target:
    types:
      - labeled
permissions:
  issues: write
  pull-requests: write
concurrency:
  group: strip-untrusted-labels-\${{ github.event.issue.number || github.event.pull_request.number }}-\${{ github.event.label.name }}
  cancel-in-progress: true
jobs:
  strip-label:
    if: |-
      contains(fromJSON('${loginsJson}'), github.event.sender.login) && (${labelCondition})
    # ubuntu-latest here for maximum portability across time and
    # adopters, matching docs/customization.md's own reserved-label
    # guard recipe (#2684 review) -- ubuntu-slim is a valid alternative
    # for this single-\`gh\`-call job, but it is not a runner label every
    # adopter's account can assume is available.
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - name: Remove reserved label applied by an untrusted labeler
        env:
          GH_TOKEN: \${{ github.token }}
          GH_ENTERPRISE_TOKEN: \${{ github.token }}
          ISSUE_NUMBER: \${{ github.event.issue.number }}
          PR_NUMBER: \${{ github.event.pull_request.number }}
          LABEL_NAME: \${{ github.event.label.name }}
        run: |
          export GH_HOST="\${GITHUB_SERVER_URL#https://}"
          export GH_HOST="\${GH_HOST#http://}"
          if [ "$GITHUB_EVENT_NAME" = "pull_request_target" ]; then
            gh pr edit "$PR_NUMBER" --repo "$GITHUB_REPOSITORY" --remove-label "$LABEL_NAME"
          else
            gh issue edit "$ISSUE_NUMBER" --repo "$GITHUB_REPOSITORY" --remove-label "$LABEL_NAME"
          fi
`;
}

/** Planning result for the untrusted-labeler guard-workflow generation step. */
export interface UntrustedLabelerGuardPlan {
  /** Target-relative path (POSIX, `/`-separated) of the generated file. */
  path: string;
  /** The resolved (or defaulted) untrusted-labeler logins driving this plan. */
  untrustedLabelerLogins: readonly string[];
  /** Generated file content, or `null` when logins are absent/empty (no-op). */
  content: string | null;
}

/**
 * Fail closed (throw, no return value to ignore) when writing `path`
 * under `targetDir` could do something other than create-or-replace a
 * plain file confined to `targetDir` (#2684 review):
 *
 * - an unsafe `path` itself (absolute, `..`-traversing, or
 *   Windows-drive-qualified) via the same `isSafeRelativePath` guard the
 *   import manifest paths already use;
 * - a symlinked (or otherwise non-directory) ancestor directory that
 *   would let the write escape `targetDir` — the same class of check
 *   `readTargetPolicyConfig` above already applies on the read side;
 * - an existing non-plain-file leaf (e.g. the destination is already a
 *   symlink).
 *
 * Called during planning (before any file in the --substitute run is
 * written) so a rejection aborts the whole run with no partial write,
 * and again immediately before the write itself as a TOCTOU-narrowing
 * belt-and-suspenders check for any other caller of
 * `applyUntrustedLabelerGuardPlan`.
 */
function assertSafeGuardWorkflowDestination(
  targetDir: string,
  path: string,
): void {
  if (!isSafeRelativePath(path)) {
    throw new Error(`refusing to write an unsafe path: ${path}`);
  }
  assertSafePlainFileDestination(targetDir, path);
}

/**
 * Whether `error` (from a caught `fs` call) is exactly Node's "no such
 * file or directory" errno -- the only failure that legitimately means
 * "this path doesn't exist yet," as opposed to `EACCES`/`EPERM` (exists,
 * but this process can't read it) or another I/O error. A caller
 * conflating any of those with "absent" can silently treat a real,
 * unreadable file as safe to overwrite (#3292 review, Copilot).
 */
function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

/**
 * Fail closed (throw) unless `relativePath` (already confirmed safe and
 * `targetDir`-relative by the caller — this does not itself run
 * {@link isSafeRelativePath}) has no symlinked or otherwise
 * non-directory ancestor under `targetDir`, and its leaf is either
 * absent or a plain file. Generalized out of
 * {@link assertSafeGuardWorkflowDestination} (#3292) so the
 * `--write-policy-doc` destination guard and the `.github/idd/config.json`
 * write guard share the same ancestor/leaf check instead of each writing
 * their own. A non-`ENOENT` `lstatSync` failure (for example `EACCES` on
 * the leaf itself) is never treated as "absent" -- it fails closed with
 * its own error instead, rather than silently letting an unreadable
 * existing entry through as if nothing were there (#3292 review,
 * Copilot).
 */
function assertSafePlainFileDestination(
  targetDir: string,
  relativePath: string,
): void {
  if (hasNonDirectoryAncestor(targetDir, relativePath)) {
    throw new Error(
      `refusing to write ${relativePath}: a non-directory (e.g. a symlink) sits on its path under ${targetDir}`,
    );
  }
  const absolute = resolve(targetDir, relativePath);
  let leafStat: ReturnType<typeof lstatSync> | null;
  try {
    leafStat = lstatSync(absolute);
  } catch (error) {
    if (!isEnoent(error)) {
      throw new Error(
        `refusing to write ${relativePath}: could not stat the destination under ${targetDir} (${
          error instanceof Error ? error.message : String(error)
        })`,
      );
    }
    leafStat = null;
  }
  if (leafStat !== null && !leafStat.isFile()) {
    throw new Error(
      `refusing to write ${relativePath}: an existing non-plain-file entry (e.g. a symlink) already occupies that path under ${targetDir}`,
    );
  }
}

/**
 * Plan the untrusted-labeler guard-workflow generation step (#2671) for a
 * target tree, reading its own `.github/idd/config.json` `labels.*` and
 * `autoDecide.confirmationLabelName` (#4959) configuration. `content` is
 * `null` — a deliberate no-op, not an error —
 * when `labels.untrustedLabelerLogins` is absent or empty (opt-in, not
 * opt-out). Read-only; see `applyUntrustedLabelerGuardPlan` for the write
 * step. When `content` will be non-`null`, also validates the write
 * destination via `assertSafeGuardWorkflowDestination` here — before
 * `runCli`'s --substitute branch writes anything else — so an unsafe
 * destination aborts the whole run before `applySubstitutionPlan` has
 * written any placeholder substitution, rather than surfacing only once
 * the guard write itself runs after that other write already landed
 * (#2684 review).
 */
export function planUntrustedLabelerGuardWorkflow(
  targetDir: string,
): UntrustedLabelerGuardPlan {
  const { labels, autoDecide } = normalizePolicyConfig(
    readTargetPolicyConfig(targetDir),
  );
  const path = UNTRUSTED_LABELER_GUARD_WORKFLOW_PATH;
  if (labels.untrustedLabelerLogins.length === 0) {
    return {
      path,
      untrustedLabelerLogins: labels.untrustedLabelerLogins,
      content: null,
    };
  }
  assertSafeGuardWorkflowDestination(targetDir, path);
  return {
    path,
    untrustedLabelerLogins: labels.untrustedLabelerLogins,
    content: buildUntrustedLabelerGuardWorkflowContent({
      ...labels,
      confirmationLabelName: autoDecide.confirmationLabelName,
    }),
  };
}

/**
 * Write a non-`null` `plan.content` to `plan.path` under `targetDir`,
 * creating parent directories as needed. Returns whether a write
 * happened — `false` for the `content: null` no-op plan or when the
 * existing file already holds byte-identical content (a genuine
 * idempotent no-op, not an error), never an error otherwise. Idempotent:
 * re-running with an unchanged plan reproduces the same file content
 * without reporting a spurious write — automation consuming this return
 * value (or the CLI verdict's `written` field) to decide whether to
 * commit would otherwise attempt an empty commit on every unchanged
 * rerun (#2684 review). Re-validates the write destination via
 * `assertSafeGuardWorkflowDestination` immediately before writing —
 * `planUntrustedLabelerGuardWorkflow` above already validates it once at
 * plan time, but this call stays the authoritative, load-bearing check
 * for any other caller that constructs a plan by hand.
 */
export function applyUntrustedLabelerGuardPlan(
  targetDir: string,
  plan: UntrustedLabelerGuardPlan,
): boolean {
  if (plan.content === null) {
    return false;
  }
  assertSafeGuardWorkflowDestination(targetDir, plan.path);
  const absolute = resolve(targetDir, plan.path);
  if (readTextIfPresent(targetDir, plan.path) === plan.content) {
    return false;
  }
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, plan.content);
  return true;
}

// ---------------------------------------------------------------------------
// Wave 2: --import (manifest-driven fetch/copy)
// ---------------------------------------------------------------------------

/** One file the import stage copies: paths are relative to their root. */
export interface ManifestFile {
  /** Path relative to the `--source` idd-skill tree. */
  sourcePath: string;
  /** Path relative to the `--target` repository. */
  targetPath: string;
}

const CORE_TEMPLATE_BLOCK_ID = 'idd-template-core-files';

interface SyncManifestGeneratedBlock {
  id: string;
  paths?: string[];
  stripPrefix?: string;
}

interface SyncManifest {
  generatedBlocks?: SyncManifestGeneratedBlock[];
}

/**
 * Resolve the distributed core template file set from the same
 * `audit/sync-manifest.json` canonical source that `sync-docs.mjs` /
 * `audit-docs.mjs` render into `idd-template/ONBOARDING.md`'s Step 2
 * `idd-template-core-files` block, so this CLI never carries a second,
 * independently hardcoded file list. `sourcePath` is relative to
 * `sourceRoot` (the manifest's recorded paths already carry the
 * `idd-template/` prefix); `targetPath` has `stripPrefix` removed, landing
 * at the same relative path the generated ONBOARDING.md list documents.
 * Throws when `sourceRoot` has no readable manifest or no block with a
 * `paths` list — that tree is not a usable idd-skill source root.
 */
export function resolveCoreTemplateFiles(sourceRoot: string): ManifestFile[] {
  const manifestPath = join(sourceRoot, 'audit', 'sync-manifest.json');
  let manifest: SyncManifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as SyncManifest;
  } catch (error) {
    // Not tagged markCliUsageError: this path is reached both with a
    // user-supplied --source (a real usage error) and with the running
    // CLI's own resolved bundle root under --substitute (#3291 -- an
    // internal packaging defect, not caller input), and the throw site
    // cannot distinguish which caller reached it.
    throw new Error(
      `--source is not a readable idd-skill tree (missing or invalid audit/sync-manifest.json): ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  // `manifest` is only type-asserted, not runtime-validated, so a corrupted
  // manifest can carry a `generatedBlocks` / `paths` / `stripPrefix` of the
  // wrong shape. Validate every level before using it as an array/string —
  // otherwise a malformed manifest throws a raw, unhelpful TypeError
  // (`.find is not a function`, `.map is not a function`) instead of the
  // actionable error this function otherwise gives for a missing block.
  const rawBlocks = manifest.generatedBlocks;
  if (!Array.isArray(rawBlocks)) {
    throw new Error(
      "--source's audit/sync-manifest.json has a malformed generatedBlocks (expected an array)",
    );
  }
  const block = rawBlocks.find((entry) => entry?.id === CORE_TEMPLATE_BLOCK_ID);
  if (
    !block ||
    !Array.isArray(block.paths) ||
    !block.paths.every((entry) => typeof entry === 'string') ||
    (block.stripPrefix !== undefined && typeof block.stripPrefix !== 'string')
  ) {
    throw new Error(
      `--source's audit/sync-manifest.json has no "${CORE_TEMPLATE_BLOCK_ID}" generated block with a valid paths: string[] (and stripPrefix?: string)`,
    );
  }
  const prefix = block.stripPrefix ?? '';
  return block.paths.map((sourcePath) => {
    if (prefix && !sourcePath.startsWith(prefix)) {
      throw new Error(
        `${CORE_TEMPLATE_BLOCK_ID}: manifest path "${sourcePath}" does not start with its stripPrefix "${prefix}"`,
      );
    }
    return assertSafeManifestFile(
      { sourcePath, targetPath: sourcePath.slice(prefix.length) },
      CORE_TEMPLATE_BLOCK_ID,
    );
  });
}

/**
 * Whether `relativePath` is safe to join onto a root directory: no
 * absolute-path form, no parent-traversal (`..`) or empty segment, and no
 * backslash (which `path.join` treats as a separator on Windows even
 * though every path in this module is `/`-normalized). Defense-in-depth
 * against a corrupted or hostile manifest / helper bundle escaping the
 * intended `--source` / `--target` root through `join()`.
 */
function isSafeRelativePath(relativePath: string): boolean {
  if (!relativePath || relativePath.includes('\\')) {
    return false;
  }
  if (relativePath.startsWith('/') || /^[a-zA-Z]:/.test(relativePath)) {
    return false;
  }
  return relativePath
    .split('/')
    .every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/** Whether `candidate` is `boundary` itself or nested under it. */
function isWithinBoundary(candidate: string, boundary: string): boolean {
  const rel = relative(boundary, candidate);
  // Only an exact ".." segment or a "../"-prefixed path climbs out of
  // `boundary` -- `rel.startsWith('..')` alone is too broad: a real child
  // directory literally named e.g. "..foo" also produces a relative()
  // string starting with "..", which is not a traversal at all (#2357
  // review).
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

/**
 * Resolve `raw` (a `--source` / `--target` / `--allow-root` value) to an
 * existing directory, confined to the current working directory or one of
 * `allowedRoots` (#2216). `idd-onboard` is designed for unattended
 * dispatch, not only an interactive human operator typing the value
 * first -- an unconfined root lets the process read from or write to any
 * path it can reach. Confinement is in addition to, not a replacement
 * for, `isSafeRelativePath`'s existing per-manifest-entry traversal
 * protection below the resolved root.
 *
 * Confinement compares REALPATHs (symlinks resolved), not the raw
 * `resolve()`d path, so a symlink that points outside every boundary is
 * caught even when the symlink's own location is nested inside one.
 * The returned path is the plain `resolve()`d value (unchanged from
 * pre-#2216 behavior) -- only the confinement check itself resolves
 * symlinks.
 */
export function resolveConfinedDirectory(
  raw: string,
  flagName: string,
  allowedRoots: string[],
): string {
  const resolved = resolve(raw);
  if (!statSync(resolved).isDirectory()) {
    throw markCliUsageError(
      new Error(`${flagName} is not a directory: ${raw}`),
    );
  }
  const realResolved = realpathSync(resolved);
  const boundaries = [process.cwd(), ...allowedRoots].map((root) => {
    try {
      return realpathSync(resolve(root));
    } catch {
      throw markCliUsageError(
        new Error(`--allow-root does not exist: ${root}`),
      );
    }
  });
  if (
    !boundaries.some((boundary) => isWithinBoundary(realResolved, boundary))
  ) {
    throw markCliUsageError(
      new Error(
        `${flagName} resolves outside the confined root(s) (${boundaries.join(', ')}): ${raw} -> ${realResolved}. Pass --allow-root <path> to widen the confined root.`,
      ),
    );
  }
  return resolved;
}

/**
 * Validate both sides of a manifest file entry with `isSafeRelativePath`
 * and return it unchanged, or throw a hard, fail-closed error naming
 * `origin` (the manifest source this entry came from). A path-safety
 * violation is manifest corruption, not an ordinary missing/blocked file,
 * so it is reported the same way as the other manifest-integrity checks
 * in this module (stripPrefix mismatch, duplicate target path): a thrown
 * usage/config error, never a soft `missingSource` / blocking-plan entry.
 */
function assertSafeManifestFile(
  file: ManifestFile,
  origin: string,
): ManifestFile {
  if (
    !isSafeRelativePath(file.sourcePath) ||
    !isSafeRelativePath(file.targetPath)
  ) {
    throw new Error(
      `${origin}: unsafe manifest path (absolute or parent-traversal segment): source="${file.sourcePath}" target="${file.targetPath}"`,
    );
  }
  return file;
}

/** Result of resolving the import file set: files plus any unresolved paths. */
export interface ResolvedImportFiles {
  files: ManifestFile[];
  /**
   * Declared or expected source paths that could not be resolved (e.g. a
   * missing helper file interrupted the vendored-node bundle walk).
   * Blocking, same as `ImportPlan.missingSource`.
   */
  missingSource: string[];
}

/**
 * Manifest target path of the adopter's policy config. The overview's
 * command rows read its `commands` object, so `--hold` must never skip it
 * (#3959).
 */
const CONFIG_TARGET_PATH = '.github/idd/config.json';

/**
 * Refuses `--hold` on the config file, on both the import and verify paths
 * (#3959). A held config would leave the overview's command rows unresolved.
 */
function assertConfigNotHeld(hold: readonly string[]): void {
  if (hold.includes(CONFIG_TARGET_PATH)) {
    throw new Error(
      `refusing --hold ${CONFIG_TARGET_PATH}: the overview's command rows read its commands object, so the file must always be imported (#3959)`,
    );
  }
}

/**
 * Resolve the full import file set: the core template files, plus — only
 * when `profile` is exactly `vendored-node` — the profile-conditional
 * helper bundle from `helper-runtime-manifest.mts`'s `collectVendoredFiles`
 * (mirroring ONBOARDING Step 2's profile guidance). Every other known
 * profile name vends zero extra files, matching its own `managedFiles: []`
 * catalog entry. `profile` is validated against the same `PROFILE_NAMES`
 * the helper manifest CLI itself validates against — no second hardcoded
 * profile-name list.
 */
export function resolveImportFiles(
  sourceRoot: string,
  profile?: string,
): ResolvedImportFiles {
  const coreFiles = resolveCoreTemplateFiles(sourceRoot);
  if (!profile) {
    return { files: coreFiles, missingSource: [] };
  }
  if (!PROFILE_NAMES.includes(profile)) {
    throw new Error(
      `unknown --profile: ${profile} (expected one of ${PROFILE_NAMES.join(', ')})`,
    );
  }
  if (profile !== 'vendored-node') {
    return { files: coreFiles, missingSource: [] };
  }
  let vendoredFiles: { sourcePath: string; targetPath: string }[];
  try {
    vendoredFiles = collectVendoredFiles(sourceRoot);
  } catch (error) {
    // collectVendoredFiles reads each helper entry's content to walk its
    // import graph, so a missing helper file under an incomplete or
    // version-skewed --source tree throws a raw fs error (ENOENT) instead
    // of the missingSource reporting the core file set uses. Degrade to
    // the core file set alone and surface the specific unreadable path
    // (when the error exposes one) as a blocking finding, rather than
    // letting the raw exception crash the CLI with a bare exit 2.
    return {
      files: coreFiles,
      missingSource: [describeUnresolvedVendoredPath(sourceRoot, error)],
    };
  }
  // Outside the try/catch above: a path-safety violation is manifest
  // corruption, not a missing file, so it must hard-fail (propagate as a
  // thrown usage/config error) rather than being absorbed as a
  // missingSource finding the same way a genuinely absent file is.
  const helperFiles = vendoredFiles.map((file) =>
    assertSafeManifestFile(
      { sourcePath: file.sourcePath, targetPath: file.targetPath },
      'vendored-node helper bundle',
    ),
  );
  const merged = [...coreFiles, ...helperFiles];
  const seenTargets = new Set<string>();
  for (const file of merged) {
    if (seenTargets.has(file.targetPath)) {
      throw new Error(
        `manifest drift: duplicate target path "${file.targetPath}" across the core file set and the profile-conditional bundle`,
      );
    }
    seenTargets.add(file.targetPath);
  }
  return { files: merged, missingSource: [] };
}

/**
 * Best-effort description of the source path that broke the vendored-node
 * bundle walk, derived from the failing fs error's `path` property. Falls
 * back to a generic label when the error does not expose one so a caller
 * always has a non-empty `missingSource` entry to report.
 */
function describeUnresolvedVendoredPath(
  sourceRoot: string,
  error: unknown,
): string {
  const path = (error as { path?: unknown } | null | undefined)?.path;
  if (typeof path === 'string') {
    return relative(sourceRoot, path).replaceAll('\\', '/');
  }
  return 'vendored-node helper bundle (unresolvable: unreadable helper source)';
}

/** How one planned import file relates to the current target tree. */
export type ImportClassification =
  | 'new'
  | 'unchanged'
  | 'overwrite'
  | 'blocked-non-file'
  | 'held';

/** One planned copy: a manifest file plus its target-tree classification. */
export interface ImportPlanEntry extends ManifestFile {
  classification: ImportClassification;
}

/** The full dry-run/apply plan for one `--import` invocation. */
export interface ImportPlan {
  entries: ImportPlanEntry[];
  /** Declared source files missing under `--source`. Blocking. */
  missingSource: string[];
  /**
   * Existing target files whose content differs from source, without
   * `--force`. Blocking.
   */
  blockedOverwrites: string[];
  /**
   * Target paths that already exist but are not a regular file (e.g. a
   * directory). These can never be copied onto, so they are always
   * blocking — `--force` does not override this, since it only means
   * "allow overwriting a differing file", not "remove whatever is
   * already there". Entries are classified `blocked-non-file`.
   */
  nonFileTargetCollisions: string[];
  /**
   * Manifest target paths excluded from this import by `--hold`
   * (repeatable), in manifest-resolution order (not argv order). Never
   * blocking — a held entry is a deliberate, caller-requested skip, not
   * a failure. Still listed as a `held` plan entry (see
   * {@link ImportClassification}), so `--dry-run` shows it as skipped
   * rather than silently omitting it from the plan.
   */
  heldTargets: string[];
}

/**
 * Build the import plan: classify each manifest file as `new` (no target
 * path yet), `unchanged` (target already matches byte-for-byte — a safe
 * no-op), `overwrite` (target exists as a file and differs),
 * `blocked-non-file` (target path exists but is not a regular file, e.g. a
 * directory — always blocking, see `nonFileTargetCollisions`), or `held`
 * (excluded by `--hold`; see below) — matching {@link ImportClassification}'s
 * own declaration order. An `overwrite` entry is also recorded in
 * `blockedOverwrites` unless `force` is set — the fail-closed default
 * refuses to clobber a differing target file. A missing declared source
 * file is recorded in `missingSource` instead of a plan entry.
 *
 * `hold` (repeatable) names manifest **target** paths — the same
 * `targetPath` this function's own entries and `--dry-run`'s plan output
 * report, matched by exact string equality (no `./`-prefix or
 * trailing-slash normalization) — to exclude from this import while
 * still importing every other resolved entry. A held entry is
 * classified `held` and skips every existence/content check above
 * (source-missing, overwrite, non-file collision) entirely, since it is
 * never read from `--source` or written to `--target` — `--force` has
 * no effect on it either way. A `hold` value that does not match any
 * path in the resolved manifest (for the given `profile`) is a usage
 * error, fail-closed: it throws rather than silently matching nothing,
 * since a stale or misspelled `--hold` value would otherwise import
 * every file, including the one the caller meant to keep local.
 *
 * That unknown-path check is skipped when `resolved.missingSource` is
 * already non-empty — the `profile: 'vendored-node'` helper-bundle walk
 * failed against an incomplete `--source` tree, so `resolved.files` is
 * itself a degraded (core-files-only) view, not the true resolved
 * manifest. Validating `--hold` against that degraded view would throw
 * a misleading "unknown --hold" usage error that masks the real
 * problem; `missingSource`'s own blocking finding is the correct signal
 * there instead, and a `--hold` value simply matches nothing beyond the
 * degraded set in that case.
 *
 * `--hold` on `.github/idd/config.json` is refused outright (fail closed,
 * #3959). The overview's command rows read the `commands` object of that
 * file, so a skipped import would leave those rows with no source.
 */
export function buildImportPlan(
  sourceRoot: string,
  targetRoot: string,
  {
    profile,
    force = false,
    hold = [],
  }: { profile?: string; force?: boolean; hold?: string[] } = {},
): ImportPlan {
  const resolved = resolveImportFiles(sourceRoot, profile);
  assertConfigNotHeld(hold);
  const holdSet = new Set(hold);
  if (holdSet.size > 0 && resolved.missingSource.length === 0) {
    const knownTargets = new Set(resolved.files.map((file) => file.targetPath));
    const unknown = [...holdSet].filter((target) => !knownTargets.has(target));
    if (unknown.length > 0) {
      throw new Error(
        `unknown --hold path(s), not present in the resolved manifest for this --profile: ${unknown.join(', ')}`,
      );
    }
  }
  const entries: ImportPlanEntry[] = [];
  const missingSource: string[] = [...resolved.missingSource];
  const blockedOverwrites: string[] = [];
  const nonFileTargetCollisions: string[] = [];
  const heldTargets: string[] = [];
  for (const file of resolved.files) {
    if (holdSet.has(file.targetPath)) {
      entries.push({ ...file, classification: 'held' });
      heldTargets.push(file.targetPath);
      continue;
    }
    if (!fileExists(sourceRoot, file.sourcePath)) {
      missingSource.push(file.sourcePath);
      continue;
    }
    // Check the ancestor chain unconditionally, before the leaf-existence
    // check below. A symlinked ancestor directory can resolve straight to
    // a real, already-existing leaf file (fileExists on the joined path
    // follows every ancestor segment, symlinked or not, the same way a
    // plain stat/lstat would) — checking hasNonDirectoryAncestor only
    // inside the "leaf does not exist" branch would then never run,
    // letting applyImportPlan read/write straight through the symlinked
    // ancestor and escape --target.
    if (hasNonDirectoryAncestor(targetRoot, file.targetPath)) {
      entries.push({ ...file, classification: 'blocked-non-file' });
      nonFileTargetCollisions.push(file.targetPath);
      continue;
    }
    if (!fileExists(targetRoot, file.targetPath)) {
      if (pathExists(targetRoot, file.targetPath)) {
        // The target path itself exists but is not a regular file (e.g. a
        // directory or a symlink). Treating this as "new" would make
        // applyImportPlan's copyFileSync throw EISDIR/ENOTDIR, possibly
        // after already writing earlier entries — fail closed instead.
        entries.push({ ...file, classification: 'blocked-non-file' });
        nonFileTargetCollisions.push(file.targetPath);
        continue;
      }
      entries.push({ ...file, classification: 'new' });
      continue;
    }
    const sourceBytes = readFileSync(join(sourceRoot, file.sourcePath));
    const targetBytes = readFileSync(join(targetRoot, file.targetPath));
    if (sourceBytes.equals(targetBytes)) {
      entries.push({ ...file, classification: 'unchanged' });
      continue;
    }
    entries.push({ ...file, classification: 'overwrite' });
    if (!force) {
      blockedOverwrites.push(file.targetPath);
    }
  }
  return {
    entries,
    missingSource,
    blockedOverwrites,
    nonFileTargetCollisions,
    heldTargets,
  };
}

/**
 * Apply the plan: copy every `new` or `overwrite` entry (skipping
 * `unchanged` entries, which already match; `blocked-non-file` entries,
 * which can never be copied onto; and `held` entries, which `--hold`
 * deliberately excluded from this import), creating parent directories
 * as needed. Preserves the source file's permission bits — a plain byte
 * copy would otherwise silently drop the executable bit that
 * `.githooks/pre-commit` / `.githooks/pre-push` require. Returns the count
 * of files written. Callers must gate on `missingSource` /
 * `blockedOverwrites` / `nonFileTargetCollisions` themselves; this
 * function copies whatever the plan contains without re-checking blocking
 * conditions (except that it never attempts the impossible
 * `blocked-non-file` copy, regardless of caller gating).
 */
export function applyImportPlan(
  sourceRoot: string,
  targetRoot: string,
  plan: ImportPlan,
): number {
  let filesChanged = 0;
  for (const entry of plan.entries) {
    if (
      entry.classification === 'unchanged' ||
      entry.classification === 'blocked-non-file' ||
      entry.classification === 'held'
    ) {
      continue;
    }
    const sourceAbsolute = join(sourceRoot, entry.sourcePath);
    const targetAbsolute = join(targetRoot, entry.targetPath);
    mkdirSync(dirname(targetAbsolute), { recursive: true });
    copyFileSync(sourceAbsolute, targetAbsolute);
    chmodSync(targetAbsolute, statSync(sourceAbsolute).mode);
    filesChanged += 1;
  }
  return filesChanged;
}

// ---------------------------------------------------------------------------
// Wave 3: --verify (post-import verification, reusing doctor drift checks)
// ---------------------------------------------------------------------------

/** Manifest-completeness result: declared files missing from either side. */
export interface ManifestCompletenessResult {
  /**
   * Declared source paths missing under `--source` — a corrupt or
   * incomplete idd-skill source tree, not a target-side gap. Mirrors
   * `ImportPlan.missingSource`.
   */
  missingSource: string[];
  /**
   * Manifest target paths not named by `--hold`, declared for `--source` /
   * `--profile`, that are absent under `--target` — the post-import
   * completeness gap this check exists to catch.
   */
  missingTarget: string[];
}

/**
 * Check that every file not named by `--hold` that the manifest declares for
 * `profile` exists on both sides, reusing wave 2's own
 * `resolveImportFiles` resolution (the same source `--import` copies from)
 * instead of a second hardcoded file list. Held target paths remain
 * intentionally absent from `missingTarget`; source completeness is still
 * checked for every declared entry.
 *
 * `resolveImportFiles`'s own `missingSource` only ever reports a
 * vendored-node bundle resolution failure (see `resolveImportFiles`'s doc
 * comment) — it does not check the core/profile file set's declared
 * `sourcePath` entries against `sourceRoot`, unlike `buildImportPlan`, which
 * performs that `fileExists(sourceRoot, file.sourcePath)` check itself. This
 * check mirrors that same existence check here so a corrupt or incomplete
 * `--source` tree is caught, not just a target that failed to receive a
 * file `--import` did manage to copy from a complete source.
 */
export function checkManifestCompleteness(
  sourceRoot: string,
  targetRoot: string,
  profile?: string,
  hold: readonly string[] = [],
): ManifestCompletenessResult {
  const resolved = resolveImportFiles(sourceRoot, profile);
  const holdSet = new Set(hold);
  const missingSource = [
    ...resolved.missingSource,
    ...resolved.files
      .filter((file) => !fileExists(sourceRoot, file.sourcePath))
      .map((file) => file.sourcePath),
  ];
  const missingTarget = resolved.files
    .filter(
      (file) =>
        !holdSet.has(file.targetPath) &&
        !fileExists(targetRoot, file.targetPath),
    )
    .map((file) => file.targetPath);
  return { missingSource, missingTarget };
}

/**
 * The set of target-relative paths the placeholder scanner treats as
 * in-scope (#3291): exactly the imported manifest's own target paths,
 * minus `SCAN_EXCLUDED_PATHS`. Built from `resolveImportFiles`'s already-
 * resolved file list -- callers do that I/O and pass `.files` in, so this
 * stays a pure set-builder with no filesystem access of its own. The
 * `SCAN_EXCLUDED_PATHS` subtraction lives here (not left to each caller)
 * because several of its entries -- the `docs/onboarding/*.md` meta-docs
 * -- ARE part of the core manifest, so omitting the subtraction here
 * would silently widen scope back to files the scanner must still never
 * read for substitution purposes.
 */
export function resolvePlaceholderScanScope(
  files: readonly ManifestFile[],
): ReadonlySet<string> {
  const scope = new Set<string>();
  for (const file of files) {
    if (!SCAN_EXCLUDED_PATHS.has(file.targetPath)) {
      scope.add(file.targetPath);
    }
  }
  return scope;
}

/** A scan's tokens partitioned by whether its file is in `scope`. */
export interface ScopedPlaceholderScans {
  /** Scans whose file is in scope -- feed these into `buildSubstitutionPlan`. */
  inScope: PlaceholderFileScan[];
  /**
   * Every token occurrence (known onboarding placeholder or not) found in
   * a file OUTSIDE `scope` -- informational only, never contributes to a
   * `SubstitutionPlan`'s `entries`/`residue`/`unknownTokens` (#3291): an
   * adopter-owned file `--import` never copied is not this scanner's to
   * rewrite or to flag as blocking residue, even when it happens to
   * contain a `{{ONBOARDING_TOKEN}}`-shaped string of its own.
   */
  outOfScopeTokens: UnknownTokenEntry[];
}

/**
 * Split `scans` into the files `scope` covers and everything else,
 * flattening every out-of-scope file's tokens into `outOfScopeTokens`
 * (#3291). `scanPlaceholderTokens`/`buildSubstitutionPlan` keep scanning
 * and planning exactly as before -- this is a thin pre-filter in front of
 * them, not a change to either, so no existing direct caller of either
 * function is affected.
 */
export function partitionScansByScope(
  scans: readonly PlaceholderFileScan[],
  scope: ReadonlySet<string>,
): ScopedPlaceholderScans {
  const inScope: PlaceholderFileScan[] = [];
  const outOfScopeTokens: UnknownTokenEntry[] = [];
  for (const scan of scans) {
    if (scope.has(scan.file)) {
      inScope.push(scan);
      continue;
    }
    for (const [token, occurrences] of scan.tokens) {
      outOfScopeTokens.push({ file: scan.file, token, occurrences });
    }
  }
  return { inScope, outOfScopeTokens };
}

/**
 * Placeholder-residue result: blocking residue plus informational tokens
 * (`unknownTokens` for an in-scope file's non-onboarding `{{...}}` token,
 * `outOfScopeTokens` for ANY `{{...}}` token -- known or not -- found
 * outside the imported file set; #3291).
 */
export interface PlaceholderResidueResult {
  residue: SubstitutionResidueEntry[];
  unknownTokens: UnknownTokenEntry[];
  outOfScopeTokens: UnknownTokenEntry[];
}

/**
 * Scan the target tree for leftover `{{...}}` tokens after onboarding,
 * scoped to `scope` (#3291: the imported manifest's own target paths --
 * see `resolvePlaceholderScanScope`). Reuses wave 1's
 * `scanPlaceholderTokens` / `buildSubstitutionPlan` scanner rather than a
 * new scan: verify mode has no resolved substitution values to consult
 * (an empty resolution), so `buildSubstitutionPlan` puts every occurrence
 * of one of the seven onboarding placeholder tokens found in an IN-SCOPE
 * file into `residue` -- the correct outcome here, since a converged
 * onboarding run should have already replaced them. An in-scope file's
 * other `{{...}}`-shaped tokens land in `unknownTokens`; ANY token found
 * outside `scope` lands in `outOfScopeTokens` instead, informational only
 * and never blocking, matching `--substitute`'s own scope contract.
 */
export function checkPlaceholderResidue(
  targetRoot: string,
  scope: ReadonlySet<string>,
): PlaceholderResidueResult {
  const { inScope, outOfScopeTokens } = partitionScansByScope(
    scanPlaceholderTokens(targetRoot),
    scope,
  );
  const plan = buildSubstitutionPlan(inScope, {
    values: {},
    unresolved: [],
  });
  return {
    residue: plan.residue,
    unknownTokens: plan.unknownTokens,
    outOfScopeTokens,
  };
}

// ---------------------------------------------------------------------------
// Wave 3 --verify: helper-load check (#3238)
// ---------------------------------------------------------------------------

/** One cataloged helper that failed to start under `--target`. */
export interface HelperLoadFailure {
  id: string;
  entryPath: string;
  reason: string;
}

/** Helper-load result: blocking failures for one target tree. */
export interface HelperLoadResult {
  /** True only for `--profile vendored-node`; every other profile (or no
   * profile) vends no helper files, so this check has nothing to probe. */
  applicable: boolean;
  /** entryPaths this check actually spawned; empty when `applicable` is
   * false, or when every cataloged entryPath is absent under `--target`
   * (already `manifestCompleteness.missingTarget`'s own finding). An
   * entryPath that resolves outside `--target` through a symlinked
   * ancestor is also excluded here -- it is never spawned, and reported
   * in `failed` instead. */
  probed: string[];
  failed: HelperLoadFailure[];
}

/** Per-helper `--help` timeout: generous relative to the ~60ms/helper the
 * full 50-helper sweep took in the issue's own reproduction, so only a
 * genuine hang trips it, not ordinary process-startup variance. */
const HELPER_LOAD_TIMEOUT_MS = 15_000;

/**
 * Whether `targetRoot`/`entryPath`'s REALPATH (symlinks resolved) still
 * resolves inside `targetRoot`'s own realpath. `fileExists`'s `lstatSync`
 * only protects the leaf path component -- a symlinked ANCESTOR directory
 * (for example `targetRoot/scripts` itself) is still followed during
 * ordinary path resolution, so a real file reached only through such a
 * symlink would otherwise be spawned from outside the confined `--target`
 * root (Copilot review, PR #3303). Mirrors `resolveConfinedDirectory`'s
 * own realpath-boundary check (`isWithinBoundary`), reused here for one
 * helper entry instead of the whole `--target` root. Fails closed
 * (`false`) on any `realpathSync` error, e.g. a dangling symlink.
 */
function isHelperEntryConfined(targetRoot: string, entryPath: string): boolean {
  try {
    const realTarget = realpathSync(targetRoot);
    const realEntry = realpathSync(resolve(targetRoot, entryPath));
    return isWithinBoundary(realEntry, realTarget);
  } catch {
    return false;
  }
}

/** Spawn one cataloged helper's `entryPath` under `targetRoot` with
 * `--help`, working directory `targetRoot`, stdin ignored (so a
 * TTY-sensitive helper like `force-handoff` observes a non-TTY stdin the
 * same way a real onboarding session's non-interactive shell would). */
function spawnHelperHelp(
  targetRoot: string,
  entryPath: string,
): {
  status: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  /** `true` only when `node:child_process` itself reports this exact
   * spawn's own `timeout` option fired (`error.code === 'ETIMEDOUT'`) --
   * never inferred from `signal` alone, since an unrelated external
   * signal (for example an OS OOM-killer `SIGKILL`) would also leave
   * `signal` non-null without this spawn's timeout ever having elapsed. */
  timedOut: boolean;
} {
  const result = spawnSync(
    process.execPath,
    [resolve(targetRoot, entryPath), '--help'],
    {
      cwd: targetRoot,
      encoding: 'utf8',
      timeout: HELPER_LOAD_TIMEOUT_MS,
      // node:child_process's `timeout` option only *sends* `killSignal`
      // once the deadline elapses -- it is not itself a hard deadline.
      // The default killSignal is SIGTERM, which a cataloged helper (or
      // one of its imports) can install its own handler for and ignore,
      // leaving this synchronous call blocked indefinitely despite the
      // configured timeout (Copilot review, PR #3303). --verify executes
      // target-owned code, so this check cannot assume every helper
      // cooperates with SIGTERM the way this repository's own helpers do
      // -- force termination instead.
      killSignal: 'SIGKILL',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    timedOut:
      (result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT',
  };
}

/** Describe why one probe did not match its expected outcome, for
 * `HelperLoadFailure.reason`. */
function describeHelperLoadFailure(probe: {
  status: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}): string {
  if (probe.timedOut) {
    return `timed out after ${HELPER_LOAD_TIMEOUT_MS}ms (signal ${String(probe.signal)})`;
  }
  if (probe.signal !== null) {
    return `killed by signal ${probe.signal}`;
  }
  const stderrSnippet = probe.stderr.trim().split('\n')[0] ?? '';
  return `exited ${String(probe.status)}${stderrSnippet ? `: ${stderrSnippet}` : ' with no stderr'}`;
}

/**
 * For `--profile vendored-node`, spawn every cataloged helper's
 * `entryPath` under `targetRoot` with `--help` and report any that fail
 * to load (#3238: many vendored helpers cannot even print `--help` in a
 * target with no `package.json` before the `bundle-root.mts` fix this
 * issue also lands). `--verify` reports a clean `manifestCompleteness`
 * while the helpers cannot start is the exact gap this check exists to
 * close.
 *
 * Reads the catalog from `helper-runtime-manifest.mts`'s
 * `buildCommandCatalog` (a pure map over the static `HELPER_COMMANDS`
 * table, not a filesystem walk) rather than `collectVendoredFiles`, since
 * only the cataloged top-level entry points are spawned here, not every
 * file their import graphs transitively touch.
 *
 * Skips (never probes, never fails) an entryPath absent under
 * `targetRoot` — that is `checkManifestCompleteness`'s own
 * `missingTarget` finding; probing a file that does not exist would only
 * duplicate it under a different name. An entryPath present under
 * `targetRoot` only through a symlinked ancestor directory is a blocking
 * failure instead (`isHelperEntryConfined`), never spawned: `fileExists`'s
 * leaf-only `lstatSync` cannot by itself prove the resolved path stays
 * inside `--target`.
 */
export function checkHelperLoad(
  targetRoot: string,
  profile?: string,
): HelperLoadResult {
  if (profile !== 'vendored-node') {
    return { applicable: false, probed: [], failed: [] };
  }
  const probed: string[] = [];
  const failed: HelperLoadFailure[] = [];
  for (const command of buildCommandCatalog()) {
    if (!fileExists(targetRoot, command.entryPath)) {
      continue;
    }
    if (!isHelperEntryConfined(targetRoot, command.entryPath)) {
      failed.push({
        id: command.id,
        entryPath: command.entryPath,
        reason:
          'resolves outside --target through a symlinked ancestor directory; refusing to spawn it',
      });
      continue;
    }
    probed.push(command.entryPath);
    const probe = spawnHelperHelp(targetRoot, command.entryPath);
    // #3346: force-handoff.mjs previously rejected non-TTY stdin with its
    // NON_TTY_ERROR before parsing any argument (including --help), so its
    // own "loaded successfully" outcome used to need a special case here
    // (exit 1 with that message on stderr, never exit 0 with stdout). It
    // now parses --help before the TTY check (a --help-only flag spec, see
    // force-handoff.mts), so it loads like every other cataloged helper.
    const loaded = probe.status === 0 && probe.stdout.trim() !== '';
    if (!loaded) {
      failed.push({
        id: command.id,
        entryPath: command.entryPath,
        reason: describeHelperLoadFailure(probe),
      });
    }
  }
  return { applicable: true, probed, failed };
}

/** Stale-import-signal result: informational drift findings, never blocking. */
export interface StaleImportSignalResult {
  missing: string[];
}

/**
 * Re-run idd-doctor's content-based stale-import detector
 * (`findMissingWorktreeHardening`) against the target tree's imported
 * files, instead of forking its logic — the same #1208 shared-module
 * convention `check-pnpm-boundary.mts` already uses for
 * `parseProjectCommandRows`. Matches `checkWorktreeHardeningPresence`'s own
 * severity in idd-doctor: these are warning-level drift signals, not
 * blocking findings, so a target that is merely behind on the latest
 * hardening guidance does not fail verify on its own.
 */
export function checkStaleImportSignal(
  targetRoot: string,
): StaleImportSignalResult {
  const missing = findMissingWorktreeHardening({
    work: readTextIfPresent(
      targetRoot,
      '.github/instructions/idd-work.instructions.md',
    ),
    core: readTextIfPresent(
      targetRoot,
      '.github/instructions/idd-overview-core.instructions.md',
    ),
    doctor: readTextIfPresent(targetRoot, 'scripts/idd-doctor.mjs'),
  });
  return { missing };
}

// ---------------------------------------------------------------------------
// Wave 3 --verify: package-pin advisory (#2987)
// ---------------------------------------------------------------------------

/**
 * `helperRuntime.profile` values whose helper commands resolve a package
 * spec (`npx --yes --package <spec> idd-*`, the equivalent `package.json`
 * dependency pin, or the operator-level global install) -- the profiles
 * `helperRuntime.packageSpec` actually affects. `instructions-only` never
 * runs a helper command, and `vendored-node` copies helper files into the
 * repository instead of resolving them from a package spec, so a missing
 * `packageSpec` is a no-op for both.
 */
const PACKAGE_SPEC_APPLICABLE_PROFILES: ReadonlySet<string> = new Set([
  'ephemeral-npx',
  'package-manager',
  'user-global',
]);

/** Non-blocking package-pin advisory result for one target tree (#2987). */
export interface PackagePinWarningResult {
  /** The target's effective `helperRuntime.profile` (defaults to `instructions-only`). */
  profile: string;
  /** True when `profile` is one that `helperRuntime.packageSpec` applies to. */
  applicable: boolean;
  /** True when the target's `helperRuntime.packageSpec` is configured. */
  packageSpecConfigured: boolean;
  /**
   * The advisory message, present only when `applicable` is true and
   * `packageSpecConfigured` is false; `null` for every other combination
   * (a non-applicable profile, or a profile with a configured
   * `packageSpec`) -- a stable shape so a caller can gate on
   * `warning !== null` without re-deriving `applicable &&
   * !packageSpecConfigured` itself.
   */
  warning: string | null;
}

/**
 * Check whether the target's effective helper runtime profile can silently
 * resolve helper commands against the mutable default archive URL instead
 * of an audited pin (#2987 background: an adopter completed the whole
 * hearing/import/substitute/record-policy sequence with `ephemeral-npx` or
 * `package-manager` selected and never set `helperRuntime.packageSpec`,
 * caught only by a downstream reviewer -- see
 * `idd-template/docs/onboarding/policy-decisions.md#helper-runtime-profile`
 * for the full incident).
 *
 * Reads the target's own `.github/idd/config.json` via this module's
 * existing lstat-guarded `readTargetPolicyConfig` reader -- the same
 * reader `planUntrustedLabelerGuardWorkflow` above uses, though that
 * caller pairs it with `normalizePolicyConfig`, not
 * `inspectHelperRuntimeConfig` -- paired here instead with
 * `inspectHelperRuntimeConfig` (from `policy-helpers.mts`), the same
 * schema-aware profile/packageSpec inspector idd-doctor.mts's own
 * `resolveConfiguredHelperRuntime` uses. Deliberately narrower than that
 * idd-doctor.mts resolver, which also falls back to the legacy
 * `idd-policy.json` filename for repository-wide diagnostics outside
 * onboarding: a `--verify` target's manifest completeness check already
 * requires the canonical `.github/idd/config.json` path to exist, so
 * there is no legacy-filename case to fall back to here, and reusing this
 * module's own symlink-safe reader keeps every `--verify` file read on
 * one convention (#2254 review history).
 *
 * The CLI's own `--profile` flag selects which file set `--import` /
 * `--verify` check (`vendored-node` vs. the default set) -- it is not the
 * same thing as the effective `helperRuntime.profile` this function
 * resolves, which always comes from the target's own recorded
 * configuration regardless of the `--profile` flag's value.
 *
 * Non-blocking by design (Groom hearing, 2026-09-15, issue `#2987`):
 * `instructions-only` and `vendored-node` never warn (no remote package
 * resolution to pin for either), and a profile with a configured
 * `packageSpec` already reflects an audited pin. A malformed or invalid
 * `helperRuntime` (an unsupported `profile` string, an invalid
 * `packageSpec`, unparseable JSON, etc.) collapses to the same
 * `instructions-only` / non-applicable fallback as a wholly absent one --
 * matching `idd-doctor.mts`'s own fail-closed convention -- so this check
 * never flags a misconfigured `helperRuntime` itself; that stays
 * idd-doctor's separate `checkHelperRuntimeConfig` diagnostic, which
 * `--verify` does not run.
 */
export function checkPackagePinWarning(
  targetRoot: string,
): PackagePinWarningResult {
  const inspected = inspectHelperRuntimeConfig(
    readTargetPolicyConfig(targetRoot),
  );
  const profile =
    inspected.status === 'ok' ? inspected.profile : 'instructions-only';
  const packageSpec =
    inspected.status === 'ok' ? (inspected.packageSpec ?? '') : '';
  const applicable = PACKAGE_SPEC_APPLICABLE_PROFILES.has(profile);
  const packageSpecConfigured = packageSpec !== '';
  // Profile-specific subject and verb, not just a shared-subject verb swap
  // (Copilot review, PR #3052, round 2): `ephemeral-npx` embeds the pin
  // directly in its own `npx --yes --package <spec> idd-*` invocation
  // string, so "helper commands ... resolve against" is literally true of
  // the commands themselves. `package-manager`'s emitted commands are bare
  // `idd-*` bin names (buildProfileCatalog, helper-runtime-manifest.mts) --
  // the commands install nothing; the *profile's own install step* does,
  // pinning only its install command and `devDependencies` entry. Making
  // "helper commands" the subject of an "install" verb for that profile is
  // a category error a shared-subject template can't avoid, so the two
  // branches use different subjects entirely rather than sharing one
  // sentence shape. Both still name "the mutable default archive URL" per
  // the acceptance criteria's own wording.
  const warning =
    applicable && !packageSpecConfigured
      ? profile === 'ephemeral-npx'
        ? `helper commands for the "ephemeral-npx" helper runtime profile resolve against the mutable default archive URL because helperRuntime.packageSpec is not configured; see docs/onboarding/policy-decisions.md#helper-runtime-profile for pinning guidance.`
        : profile === 'user-global'
          ? `the "user-global" helper runtime profile installs its helper bins for the operator from the mutable default archive URL because helperRuntime.packageSpec is not configured; see docs/onboarding/policy-decisions.md#helper-runtime-profile for pinning guidance.`
          : `the "package-manager" helper runtime profile installs its helper dependency from the mutable default archive URL because helperRuntime.packageSpec is not configured; see docs/onboarding/policy-decisions.md#helper-runtime-profile for pinning guidance.`
      : null;
  return { profile, applicable, packageSpecConfigured, warning };
}

// ---------------------------------------------------------------------------
// Wave 3 --verify: held schema/fixture drift advisory (#3215)
// ---------------------------------------------------------------------------

/**
 * This repository's schema and fixture paths, as they appear in the
 * vendored helper bundle (`schemas/*.json`, and JSON under `fixtures/`).
 * A manifest entry outside both shapes is never a drift candidate.
 */
const SCHEMA_MANIFEST_PATH = /^schemas\/[^/]+\.json$/;
const FIXTURE_MANIFEST_PATH = /^fixtures\/.+\.json$/;

/** One held module that still names a schema or fixture `--import` would update. */
export interface HeldSchemaDriftFinding {
  /** Manifest target path of the schema or fixture whose content differs. */
  schemaOrFixturePath: string;
  /** Held src/scripts module (.mts) that textually references it. */
  heldModulePath: string;
}

/**
 * Non-blocking held-schema drift advisory (#3215). `findings` is empty
 * when nothing qualifies; `warning` is the same list as one sentence
 * per finding, or `null` when the list is empty — the same
 * `warning !== null` gate `PackagePinWarningResult` uses.
 */
export interface HeldSchemaDriftResult {
  findings: HeldSchemaDriftFinding[];
  warning: string | null;
}

function isSchemaOrFixtureManifestPath(targetPath: string): boolean {
  return (
    SCHEMA_MANIFEST_PATH.test(targetPath) ||
    FIXTURE_MANIFEST_PATH.test(targetPath)
  );
}

/**
 * True when `--import` would copy this manifest entry because the two
 * trees disagree. A missing source file is not drift (manifest
 * completeness already reports it). A target path that exists but is
 * not a regular file is a non-file collision, not a content change.
 */
function manifestContentDiffers(
  sourceRoot: string,
  targetRoot: string,
  file: ManifestFile,
  baseline?: GitTargetBaseline,
): boolean {
  if (!fileExists(sourceRoot, file.sourcePath)) {
    return false;
  }
  // A symlinked ancestor is not a content change. Import classifies it
  // as blocked-non-file and never reads through it; fileExists only
  // lstats the leaf, so without this guard readFileSync would follow
  // the link outside the root.
  if (
    hasNonDirectoryAncestor(sourceRoot, file.sourcePath) ||
    hasNonDirectoryAncestor(targetRoot, file.targetPath)
  ) {
    return false;
  }
  if (
    !fileExists(targetRoot, file.targetPath) &&
    pathExists(targetRoot, file.targetPath)
  ) {
    return false;
  }
  if (baseline !== undefined) {
    const baselineContent = baseline.read(file.targetPath);
    return (
      baselineContent === null ||
      !readFileSync(join(sourceRoot, file.sourcePath)).equals(baselineContent)
    );
  }
  if (!fileExists(targetRoot, file.targetPath)) {
    return !pathExists(targetRoot, file.targetPath);
  }
  return !readFileSync(join(sourceRoot, file.sourcePath)).equals(
    readFileSync(join(targetRoot, file.targetPath)),
  );
}

/**
 * Regular `.mts` files under `targetRoot/src/scripts`. A symlinked
 * ancestor (`src` or `src/scripts`) is refused the same way
 * `hasNonDirectoryAncestor` refuses an import path: `lstat` of the
 * joined leaf would otherwise follow that ancestor out of the target.
 */
function listTargetScriptModules(
  targetRoot: string,
): { path: string; text: string }[] {
  if (hasNonDirectoryAncestor(targetRoot, 'src/scripts/module.mts')) {
    return [];
  }
  const scriptsRoot = join(targetRoot, 'src', 'scripts');
  let rootStat: ReturnType<typeof lstatSync>;
  try {
    rootStat = lstatSync(scriptsRoot);
  } catch {
    return [];
  }
  if (!rootStat.isDirectory()) {
    return [];
  }
  const modules: { path: string; text: string }[] = [];
  const walk = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort(
      (left, right) => {
        if (left.name < right.name) {
          return -1;
        }
        return left.name > right.name ? 1 : 0;
      },
    );
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const absolute = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SCAN_EXCLUDED_DIRS.has(entry.name)) {
          walk(absolute);
        }
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.mts')) {
        continue;
      }
      modules.push({
        path: relative(targetRoot, absolute).split('\\').join('/'),
        text: readFileSync(absolute, 'utf8'),
      });
    }
  };
  walk(scriptsRoot);
  return modules;
}

/**
 * Held manifest entries the src/scripts walk does not see. A
 * vendored-node import's helpers land as `scripts/*.mjs`, and `--hold`
 * names those target paths. Source-tree `.mts` modules stay covered by
 * `listTargetScriptModules`.
 */
function isHeldDistributedScript(targetPath: string): boolean {
  return (
    !targetPath.split(/[\\/]/u).some((segment) => segment === '..') &&
    /^(?:src\/scripts|scripts)\/.+\.(?:mjs|cjs|mts|js)$/.test(targetPath)
  );
}

function readHeldModule(
  targetRoot: string,
  targetPath: string,
): { path: string; text: string } | null {
  if (!isHeldDistributedScript(targetPath)) {
    return null;
  }
  if (hasNonDirectoryAncestor(targetRoot, targetPath)) {
    return null;
  }
  if (!fileExists(targetRoot, targetPath)) {
    return null;
  }
  return {
    path: targetPath,
    text: readFileSync(join(targetRoot, targetPath), 'utf8'),
  };
}

/**
 * Directory enumeration APIs that can discover every schema/fixture entry
 * without naming each basename. This is deliberately narrow: a directory
 * string alone is not enough to infer a dependency, because modules often
 * mention a directory in comments or diagnostics without reading it.
 */
const DIRECTORY_SCAN_API_NAMES = [
  'readdir',
  'readdirSync',
  'opendir',
  'opendirSync',
  'glob',
  'globSync',
  'walkDir',
  'walkDirectory',
  'scanDir',
  'scanDirectory',
  'listFiles',
  'listEntries',
  'listDirectory',
  'collectFiles',
  'collectEntries',
] as const;

function createDirectoryScanApiNameAtStart(names: Iterable<string>): RegExp {
  const alternatives = [...new Set(names)]
    .sort((left, right) => right.length - left.length)
    .map(escapeRegExp)
    .join('|');
  return new RegExp(`^(?:${alternatives})`, 'u');
}

const DIRECTORY_SCAN_API_NAME_AT_START = createDirectoryScanApiNameAtStart(
  DIRECTORY_SCAN_API_NAMES,
);

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function isControlFlowClosingParenthesis(text: string, index: number): boolean {
  let depth = 0;
  for (let current = index; current >= 0; current -= 1) {
    const character = text[current] ?? '';
    if (character === ')') {
      depth += 1;
    } else if (character === '(') {
      depth -= 1;
      if (depth === 0) {
        return /\b(?:if|while|for|with|switch|catch)\s*$/u.test(
          text.slice(0, current),
        );
      }
    }
  }
  return false;
}

function isFunctionClosingParenthesis(text: string, index: number): boolean {
  let depth = 0;
  for (let current = index; current >= 0; current -= 1) {
    const character = text[current] ?? '';
    if (character === ')') {
      depth += 1;
    } else if (character === '(') {
      depth -= 1;
      if (depth === 0) {
        return /\bfunction(?:\s*\*)?(?:\s+[$\w]+)?\s*$/u.test(
          text.slice(0, current),
        );
      }
    }
  }
  return false;
}

/**
 * Match the optional TypeScript type-parameter suffix after a function name.
 * The scanner has already masked strings and comments, but generic
 * constraints can still contain nested angle brackets and arrow types. A
 * flat `<[^<>]*>` expression therefore stops too early on a declaration such
 * as `function helper<T extends Promise<string>>()` and leaves the following
 * regex literal exposed as executable code.
 */
function isBalancedFunctionTypeParameterSuffix(text: string): boolean {
  const suffix = text.trimStart();
  if (suffix.length === 0) {
    return true;
  }
  if (!suffix.startsWith('<')) {
    return false;
  }
  let depth = 0;
  for (let index = 0; index < suffix.length; index += 1) {
    const character = suffix[index] ?? '';
    if (character === '<') {
      depth += 1;
      continue;
    }
    if (character !== '>' || suffix[index - 1] === '=') {
      continue;
    }
    depth -= 1;
    if (depth < 0) {
      return false;
    }
    if (depth === 0) {
      return suffix.slice(index + 1).trim().length === 0;
    }
  }
  return false;
}

function isFunctionDeclarationPrefix(text: string): boolean {
  const trimmed = text.trimEnd();
  for (
    let close = trimmed.lastIndexOf(')');
    close >= 0;
    close = trimmed.lastIndexOf(')', close - 1)
  ) {
    let depth = 0;
    for (let current = close; current >= 0; current -= 1) {
      const character = trimmed[current] ?? '';
      if (character === ')') {
        depth += 1;
      } else if (character === '(') {
        depth -= 1;
        if (depth === 0) {
          const returnAnnotation = trimmed.slice(close + 1).trimStart();
          if (returnAnnotation !== '' && !returnAnnotation.startsWith(':')) {
            break;
          }
          const declarationPrefix = trimmed.slice(0, current);
          let declarationStart: RegExpMatchArray | undefined;
          for (const match of declarationPrefix.matchAll(
            /(?:^|[;{}])\s*(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*(?:[$\w]+\s*)?/gu,
          )) {
            declarationStart = match;
          }
          const declarationIndex = declarationStart?.index;
          if (
            declarationStart !== undefined &&
            declarationIndex !== undefined &&
            isBalancedFunctionTypeParameterSuffix(
              declarationPrefix.slice(
                declarationIndex + declarationStart[0].length,
              ),
            )
          ) {
            return true;
          }
          break;
        }
      }
    }
  }
  return false;
}

function stripLeadingDecorators(text: string): string {
  let candidate = text.trimStart();
  while (candidate.startsWith('@')) {
    const decorator =
      /^@[^\n;{}]*?(?=\s+(?:@|(?:export\s+(?:default\s+)?)?(?:declare\s+|abstract\s+)?(?:class|interface|enum|namespace|module|type)\b)|$)/u.exec(
        candidate,
      );
    if (!decorator) {
      break;
    }
    candidate = candidate.slice(decorator[0].length).trimStart();
  }
  return candidate;
}

function isClassLikeDeclarationPrefix(text: string): boolean {
  const statementStart =
    Math.max(
      text.lastIndexOf(';'),
      text.lastIndexOf('}'),
      text.lastIndexOf('{'),
    ) + 1;
  const declarationPrefix = stripLeadingDecorators(text.slice(statementStart));
  return /^(?:export\s+(?:default\s+)?)?(?:declare\s+|abstract\s+)?(?:class|interface|enum|namespace|module|type)\b[^;]*$/u.test(
    declarationPrefix,
  );
}

function isSwitchCaseOpeningPrefix(text: string): boolean {
  return /(?:^|[{};])\s*(?:case\b[\s\S]*|default)\s*:\s*$/u.test(text);
}

function isBlockClosingBrace(text: string, index: number): boolean {
  let depth = 0;
  for (let current = index; current >= 0; current -= 1) {
    const character = text[current] ?? '';
    if (character === '}') {
      depth += 1;
    } else if (character === '{') {
      depth -= 1;
      if (depth === 0) {
        const openingPrefix = text.slice(0, current);
        return (
          /(?:^|[;}])\s*(?:else|do|try|finally|catch)\s*$/u.test(
            openingPrefix,
          ) ||
          isFunctionDeclarationPrefix(openingPrefix) ||
          (/\)\s*$/u.test(openingPrefix) &&
            !isFunctionClosingParenthesis(
              openingPrefix,
              openingPrefix.trimEnd().length - 1,
            )) ||
          /=>\s*$/u.test(openingPrefix) ||
          /(?:^|;)\s*$/u.test(openingPrefix) ||
          /(?:^|[;}])\s*(?:[$\w]+\s*:\s*)+$/u.test(openingPrefix) ||
          isSwitchCaseOpeningPrefix(openingPrefix) ||
          isClassLikeDeclarationPrefix(openingPrefix)
        );
      }
    }
  }
  return false;
}

function isRegexLiteralStart(text: string, index: number): boolean {
  let previousIndex = index - 1;
  while (previousIndex >= 0 && /\s/u.test(text[previousIndex] ?? '')) {
    previousIndex -= 1;
  }
  if (previousIndex < 0) {
    return true;
  }
  const previous = text[previousIndex] ?? '';
  if (
    (previous === '+' && /\+\+\s*$/u.test(text.slice(0, previousIndex + 1))) ||
    (previous === '-' && /--\s*$/u.test(text.slice(0, previousIndex + 1)))
  ) {
    return false;
  }
  if (/[=([{,:;!?&|+\-*%^~<>]/u.test(previous)) {
    return true;
  }
  if (
    previous === ')' &&
    isControlFlowClosingParenthesis(text, previousIndex)
  ) {
    return true;
  }
  if (previous === '}' && isBlockClosingBrace(text, previousIndex)) {
    return true;
  }
  return /\b(?:return|case|throw|else|do|break|continue|debugger|await|yield|typeof|void|delete|new|in|of|instanceof|export\s+default)$/u.test(
    text.slice(0, previousIndex + 1),
  );
}

function maskDirectoryApiNamesInString(
  text: string,
  apiNameAtStart = DIRECTORY_SCAN_API_NAME_AT_START,
): string {
  let result = '';
  for (let index = 0; index < text.length; index += 1) {
    const apiName = text.slice(index).match(apiNameAtStart)?.[0];
    const previous = text[index - 1] ?? '';
    const after = text[index + (apiName?.length ?? 0)] ?? '';
    if (
      apiName !== undefined &&
      !/[A-Za-z0-9_$]/u.test(previous) &&
      !/[A-Za-z0-9_$]/u.test(after)
    ) {
      result += ' '.repeat(apiName.length);
      index += apiName.length - 1;
      continue;
    }
    result += text[index] ?? '';
  }
  return result;
}

function stripJavaScriptComments(
  text: string,
  apiNameAtStart: RegExp | null = DIRECTORY_SCAN_API_NAME_AT_START,
): string {
  type ScanResult = { text: string; nextIndex: number };
  const preserveString = (value: string): string =>
    apiNameAtStart === null
      ? value
      : maskDirectoryApiNamesInString(value, apiNameAtStart);
  let scanCode: (start: number, stopAtClosingBrace: boolean) => ScanResult;
  let scanTemplate: (start: number) => ScanResult;

  scanTemplate = (start) => {
    let result = '`';
    let index = start + 1;
    let literalStart = index;
    while (index < text.length) {
      const character = text[index] ?? '';
      if (character === '\\') {
        index += 2;
        continue;
      }
      if (character === '`') {
        result += preserveString(text.slice(literalStart, index));
        result += '`';
        return { text: result, nextIndex: index + 1 };
      }
      if (character === '$' && text[index + 1] === '{') {
        result += preserveString(text.slice(literalStart, index));
        result += '${';
        const expression = scanCode(index + 2, true);
        result += expression.text;
        index = expression.nextIndex;
        literalStart = index;
        continue;
      }
      index += 1;
    }
    result += preserveString(text.slice(literalStart));
    return { text: result, nextIndex: text.length };
  };

  scanCode = (start, stopAtClosingBrace) => {
    let result = '';
    let index = start;
    let braceDepth = 0;
    while (index < text.length) {
      const character = text[index] ?? '';
      const next = text[index + 1] ?? '';
      if (stopAtClosingBrace && character === '}' && braceDepth === 0) {
        return { text: result, nextIndex: index + 1 };
      }
      if (character === "'" || character === '"') {
        let end = index + 1;
        let escaped = false;
        while (end < text.length) {
          const quotedCharacter = text[end] ?? '';
          if (escaped) {
            escaped = false;
          } else if (quotedCharacter === '\\') {
            escaped = true;
          } else if (quotedCharacter === character) {
            end += 1;
            break;
          }
          end += 1;
        }
        result += preserveString(text.slice(index, end));
        index = end;
        continue;
      }
      if (character === '`') {
        const template = scanTemplate(index);
        result += template.text;
        index = template.nextIndex;
        continue;
      }
      if (character === '/' && next === '/') {
        result += ' ';
        index += 2;
        while (index < text.length && text[index] !== '\n') {
          index += 1;
        }
        continue;
      }
      if (character === '/' && next === '*') {
        result += ' ';
        index += 2;
        while (index < text.length) {
          if (text[index] === '*' && text[index + 1] === '/') {
            index += 2;
            break;
          }
          if (text[index] === '\n' || text[index] === '\r') {
            result += text[index];
          }
          index += 1;
        }
        continue;
      }
      if (
        character === '/' &&
        next !== '/' &&
        next !== '*' &&
        isRegexLiteralStart(text, index)
      ) {
        result += ' ';
        index += 1;
        let inCharacterClass = false;
        let regexEscaped = false;
        while (index < text.length) {
          const regexCharacter = text[index] ?? '';
          if (regexCharacter === '\n' || regexCharacter === '\r') {
            result += regexCharacter;
            index += 1;
            break;
          }
          if (regexEscaped) {
            regexEscaped = false;
          } else if (regexCharacter === '\\') {
            regexEscaped = true;
          } else if (regexCharacter === '[') {
            inCharacterClass = true;
          } else if (regexCharacter === ']') {
            inCharacterClass = false;
          } else if (regexCharacter === '/' && !inCharacterClass) {
            index += 1;
            while (/[A-Za-z]/u.test(text[index] ?? '')) {
              index += 1;
            }
            break;
          }
          index += 1;
        }
        continue;
      }
      if (character === '{') {
        braceDepth += 1;
      } else if (character === '}') {
        braceDepth -= 1;
      }
      result += character;
      index += 1;
    }
    return { text: result, nextIndex: index };
  };

  return scanCode(0, false).text;
}

function isTypedMethodDeclarationPrefix(text: string, index: number): boolean {
  const prefix = text.slice(0, index);
  const boundary = Math.max(
    prefix.lastIndexOf('\n'),
    prefix.lastIndexOf('{'),
    prefix.lastIndexOf('}'),
    prefix.lastIndexOf(';'),
    prefix.lastIndexOf(','),
  );
  if (boundary === -1) {
    return false;
  }
  return /^(?:(?:public|private|protected|static|readonly|abstract|async|get|set|override|declare)\s+|\*\s*)*$/u.test(
    prefix.slice(boundary + 1).trim(),
  );
}

function maskJavaScriptStringContents(text: string): string {
  let result = '';
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index] ?? '';
    if (character !== "'" && character !== '"' && character !== '`') {
      result += character;
      continue;
    }
    let end = index + 1;
    let escaped = false;
    while (end < text.length) {
      const quotedCharacter = text[end] ?? '';
      if (!escaped && quotedCharacter === character) {
        break;
      }
      if (escaped) {
        escaped = false;
      } else if (quotedCharacter === '\\') {
        escaped = true;
      }
      end += 1;
    }
    const content = text.slice(index + 1, end);
    let after = end + (end < text.length ? 1 : 0);
    while (/\s/u.test(text[after] ?? '')) {
      after += 1;
    }
    const isPropertyKey =
      /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(content) && text[after] === ':';
    result += character;
    result += isPropertyKey
      ? content
      : [...content]
          .map((entry) => (entry === '\n' || entry === '\r' ? entry : ' '))
          .join('');
    if (end < text.length) {
      result += text[end];
    }
    index = end;
  }
  return result;
}

function splitTopLevelArguments(text: string, separator = ','): string[] {
  const argumentsList: string[] = [];
  let start = 0;
  let quote: string | null = null;
  let escaped = false;
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index] ?? '';
    if (quote !== null) {
      if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (character === quote) {
        quote = null;
      }
      continue;
    }
    if (character === "'" || character === '"' || character === '`') {
      quote = character;
    } else if (character === '(' || character === '[' || character === '{') {
      depth += 1;
    } else if (character === ')' || character === ']' || character === '}') {
      depth = Math.max(0, depth - 1);
    } else if (character === separator && depth === 0) {
      argumentsList.push(text.slice(start, index));
      start = index + 1;
    }
  }
  argumentsList.push(text.slice(start));
  return argumentsList;
}

function firstCallArgument(text: string): string {
  return splitTopLevelArguments(text)[0] ?? '';
}

function findTopLevelCharacter(text: string, target: string): number {
  let quote: string | null = null;
  let escaped = false;
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index] ?? '';
    if (quote !== null) {
      if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (character === quote) {
        quote = null;
      }
      continue;
    }
    if (character === "'" || character === '"' || character === '`') {
      quote = character;
    } else if (character === '(' || character === '[' || character === '{') {
      depth += 1;
    } else if (character === ')' || character === ']' || character === '}') {
      depth = Math.max(0, depth - 1);
    } else if (character === target && depth === 0) {
      return index;
    }
  }
  return -1;
}

function topLevelObjectExpression(text: string): string | null {
  const expression = text.trim();
  if (!expression.startsWith('{')) {
    return null;
  }
  let quote: string | null = null;
  let escaped = false;
  let depth = 0;
  for (let index = 0; index < expression.length; index += 1) {
    const character = expression[index] ?? '';
    if (quote !== null) {
      if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (character === quote) {
        quote = null;
      }
      continue;
    }
    if (character === "'" || character === '"' || character === '`') {
      quote = character;
    } else if (character === '{') {
      depth += 1;
    } else if (character === '}') {
      depth -= 1;
      if (depth === 0) {
        const suffix = expression.slice(index + 1).trim();
        return suffix === '' || /^(?:as|satisfies)\b/u.test(suffix)
          ? expression.slice(0, index + 1)
          : null;
      }
    }
  }
  return null;
}

function parseStaticOptionKey(text: string): string | null {
  let key = text.trim();
  if (key.startsWith('[') && key.endsWith(']')) {
    key = key.slice(1, -1).trim();
  }
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(key)) {
    return key;
  }
  if (
    key.length >= 2 &&
    (key.startsWith("'") || key.startsWith('"') || key.startsWith('`')) &&
    key.at(-1) === key[0] &&
    !key.includes('${')
  ) {
    return decodeJavaScriptStringLiteral(key.slice(1, -1));
  }
  return null;
}

function objectPropertyValue(
  objectExpression: string,
  property: string,
): string | null {
  const options = topLevelObjectExpression(objectExpression);
  if (options === null) {
    return null;
  }
  let value: string | null = null;
  const optionEntries = splitTopLevelArguments(options.slice(1, -1));
  for (const entry of optionEntries) {
    const trimmed = entry.trim();
    if (trimmed.startsWith('...')) {
      const spreadValue = objectPropertyValue(trimmed.slice(3), property);
      if (spreadValue !== null) {
        value = spreadValue;
      }
      continue;
    }
    const colon = findTopLevelCharacter(trimmed, ':');
    if (
      colon !== -1 &&
      parseStaticOptionKey(trimmed.slice(0, colon)) === property
    ) {
      value = trimmed.slice(colon + 1).trim();
    }
  }
  return value;
}

function topLevelOptionPropertyValue(
  argumentsText: string,
  property: string,
): string | null {
  return objectPropertyValue(
    splitTopLevelArguments(argumentsText)[1] ?? '',
    property,
  );
}

function isStaticTrueExpression(expression: string): boolean {
  let candidate = expression.trim();
  for (let attempt = 0; attempt < 8; attempt += 1) {
    if (
      candidate.startsWith('(') &&
      findGlobGroupEnd(candidate, 0, '(', ')') === candidate.length - 1
    ) {
      candidate = candidate.slice(1, -1).trim();
      continue;
    }
    const assertion = /^(.*?)\s+(?:as|satisfies)\s+[\s\S]+$/u.exec(candidate);
    if (assertion !== null) {
      candidate = assertion[1]?.trim() ?? '';
      continue;
    }
    break;
  }
  return candidate === 'true';
}

function stripStaticTypeAssertions(expression: string): string {
  let candidate = expression.trim();
  for (let attempt = 0; attempt < 8; attempt += 1) {
    if (
      candidate.startsWith('(') &&
      findGlobGroupEnd(candidate, 0, '(', ')') === candidate.length - 1
    ) {
      candidate = candidate.slice(1, -1).trim();
      continue;
    }
    const assertion = /^(.*?)\s+(?:as|satisfies)\s+[\s\S]+$/u.exec(candidate);
    if (assertion === null) {
      break;
    }
    candidate = assertion[1]?.trim() ?? '';
  }
  return candidate;
}

function isFunctionValuedExpression(text: string): boolean {
  const expression = maskJavaScriptStringContents(text).trim();
  return /=>/u.test(expression) || /^(?:async\s+)?function\b/u.test(expression);
}

function normalizeComputedDirectoryScanMembers(text: string): string {
  return text.replace(
    /\[\s*(['"`])((?:readdir(?:Sync)?|opendir(?:Sync)?|glob(?:Sync)?|walk(?:Dir|Directory)|scan(?:Dir|Directory)|list(?:Files|Entries|Directory)|collect(?:Files|Entries)))\1\s*\](?=\s*(?:\?\.|!)?\s*(?:<[^\r\n]*>)?(?:\s*\(|\s*[;,)]|\s*$))/gu,
    (_match, _quote: string, apiName: string) => `.${apiName}`,
  );
}

function resolveBoundDirectoryScanAlias(
  sourceName: string,
  knownNames: Set<string>,
  namespaceNames: Set<string>,
): string | undefined {
  const boundSource = /^([\w$]+)(?:\.|\?\.)([\w$]+)\.bind\([\s\S]*\)$/u.exec(
    sourceName,
  );
  if (
    boundSource !== null &&
    namespaceNames.has(boundSource[1] ?? '') &&
    knownNames.has(boundSource[2] ?? '')
  ) {
    return boundSource[2];
  }
  const directBoundSource = /^([\w$]+)(?:\.|\?\.)bind\([\s\S]*\)$/u.exec(
    sourceName,
  );
  if (
    directBoundSource !== null &&
    knownNames.has(directBoundSource[1] ?? '')
  ) {
    return directBoundSource[1];
  }
  return undefined;
}

function findDirectoryScanAliases(text: string): Map<string, string> {
  const aliases = new Map<string, string>();
  const knownNames: Set<string> = new Set(DIRECTORY_SCAN_API_NAMES);
  const namespaceNames = new Set<string>();
  const namespaceImportPattern =
    /(?:^|[;\n])\s*import\s+\*\s+as\s+([\w$]+)\s+from\s*(['"])(?:node:)?(?:fs|fs\/promises)\2\s*;?/gu;
  for (const match of text.matchAll(namespaceImportPattern)) {
    namespaceNames.add(match[1] ?? '');
  }
  const defaultImportPattern =
    /(?:^|[;\n])\s*import\s+([\w$]+)(?:\s*,\s*\{[\s\S]*?\})?\s+from\s*(['"])(?:node:)?(?:fs|fs\/promises)\2\s*;?/gu;
  for (const match of text.matchAll(defaultImportPattern)) {
    namespaceNames.add(match[1] ?? '');
  }
  const namespaceRequirePattern =
    /(?:^|[;\n])\s*(?:const|let|var)\s+([\w$]+)\s*=\s*require\(\s*(['"])(?:node:)?(?:fs|fs\/promises)\2\s*\)\s*;?/gu;
  for (const match of text.matchAll(namespaceRequirePattern)) {
    namespaceNames.add(match[1] ?? '');
  }
  const importPattern =
    /(?:^|[;\n])\s*import(?:\s+[\w$]+\s*,)?\s*\{([\s\S]*?)\}\s*from\s*(['"])(?:node:)?(?:fs|fs\/promises)\2\s*;?/gu;
  for (const match of text.matchAll(importPattern)) {
    for (const specifier of splitTopLevelArguments(match[1] ?? '')) {
      const alias = /^([\w$]+)\s+as\s+([\w$]+)$/u.exec(specifier.trim());
      if (alias !== null && knownNames.has(alias[1] ?? '')) {
        aliases.set(alias[2] ?? '', alias[1] ?? '');
      }
    }
  }
  const requirePattern =
    /(?:^|[;\n])\s*(?:const|let|var)\s*\{([\s\S]*?)\}\s*=\s*require\(\s*(['"])(?:node:)?(?:fs|fs\/promises)\2\s*\)\s*;?/gu;
  for (const match of text.matchAll(requirePattern)) {
    for (const specifier of splitTopLevelArguments(match[1] ?? '')) {
      const alias = /^([\w$]+)\s*:\s*([\w$]+)(?:\s*=\s*[\s\S]+)?$/u.exec(
        specifier.trim(),
      );
      if (alias !== null && knownNames.has(alias[1] ?? '')) {
        aliases.set(alias[2] ?? '', alias[1] ?? '');
      }
    }
  }
  const directAliasDeclarationPattern =
    /(?:^|[;\n])\s*(?:export\s+)?(?:const|let|var)\s+([^;]+)/gu;
  for (const match of text.matchAll(directAliasDeclarationPattern)) {
    for (const declarator of splitTopLevelArguments(match[1] ?? '')) {
      const equals = findTopLevelCharacter(declarator, '=');
      if (equals === -1) {
        continue;
      }
      const aliasNameMatch = /^(?<name>[\w$]+)(?:\s*:\s*[\s\S]+)?$/u.exec(
        declarator.slice(0, equals).trim(),
      );
      const aliasName = aliasNameMatch?.groups?.name ?? '';
      const sourceName = stripStaticTypeAssertions(
        declarator.slice(equals + 1),
      );
      if (!/^[\w$]+$/u.test(aliasName)) {
        continue;
      }
      const inlineRequireSource =
        /^require\(\s*(['"])(?:node:)?(?:fs|fs\/promises)\1\s*\)\.([\w$]+)$/u.exec(
          sourceName,
        );
      const qualifiedSource = /^([\w$]+)(?:\.|\?\.)([\w$]+)$/u.exec(sourceName);
      const boundApiName = resolveBoundDirectoryScanAlias(
        sourceName,
        knownNames,
        namespaceNames,
      );
      const apiName = knownNames.has(sourceName)
        ? sourceName
        : (aliases.get(sourceName) ??
          (inlineRequireSource !== null &&
          knownNames.has(inlineRequireSource[2] ?? '')
            ? inlineRequireSource[2]
            : qualifiedSource !== null &&
                namespaceNames.has(qualifiedSource[1] ?? '') &&
                knownNames.has(qualifiedSource[2] ?? '')
              ? qualifiedSource[2]
              : boundApiName));
      if (apiName !== undefined) {
        aliases.set(aliasName, apiName);
      }
    }
  }
  const directAliasAssignmentPattern = /(?:^|[;\n])\s*([\w$]+)\s*=\s*([^;]+)/gu;
  for (const match of text.matchAll(directAliasAssignmentPattern)) {
    const aliasName = match[1] ?? '';
    if (!/^[\w$]+$/u.test(aliasName)) {
      continue;
    }
    const sourceName = stripStaticTypeAssertions(match[2] ?? '');
    const inlineRequireSource =
      /^require\(\s*(['"])(?:node:)?(?:fs|fs\/promises)\1\s*\)\.([\w$]+)$/u.exec(
        sourceName,
      );
    const qualifiedSource = /^([\w$]+)(?:\.|\?\.)([\w$]+)$/u.exec(sourceName);
    const boundApiName = resolveBoundDirectoryScanAlias(
      sourceName,
      knownNames,
      namespaceNames,
    );
    const apiName = knownNames.has(sourceName)
      ? sourceName
      : (aliases.get(sourceName) ??
        (inlineRequireSource !== null &&
        knownNames.has(inlineRequireSource[2] ?? '')
          ? inlineRequireSource[2]
          : qualifiedSource !== null &&
              namespaceNames.has(qualifiedSource[1] ?? '') &&
              knownNames.has(qualifiedSource[2] ?? '')
            ? qualifiedSource[2]
            : boundApiName));
    if (apiName !== undefined) {
      aliases.set(aliasName, apiName);
    }
  }
  return aliases;
}

function createDirectoryScanApiPattern(names: Iterable<string>): RegExp {
  const alternatives = [...new Set(names)]
    .sort((left, right) => right.length - left.length)
    .map(escapeRegExp)
    .join('|');
  return new RegExp(
    `(?<!['"\\x60])(?<![\\p{ID_Continue}$#])(${alternatives})(?=\\s*(?:\\?\\.|!)?\\s*(?:<|\\)|\\())`,
    'gu',
  );
}

function findDirectoryScanCalls(
  text: string,
): Array<{ apiName: string; argumentsText: string }> {
  const calls: Array<{ apiName: string; argumentsText: string }> = [];
  const normalizedSource = normalizeComputedDirectoryScanMembers(text);
  const aliases = findDirectoryScanAliases(
    stripJavaScriptComments(normalizedSource),
  );
  const apiNames = new Set<string>([
    ...DIRECTORY_SCAN_API_NAMES,
    ...aliases.keys(),
  ]);
  const normalizedText = stripJavaScriptComments(
    normalizedSource,
    createDirectoryScanApiNameAtStart(apiNames),
  );
  const pathExpressionText = stripJavaScriptComments(normalizedSource, null);
  for (const match of normalizedText.matchAll(
    createDirectoryScanApiPattern(apiNames),
  )) {
    const matchedApiName = match[1] ?? '';
    const apiName = aliases.get(matchedApiName) ?? matchedApiName;
    let openIndex = (match.index ?? 0) + matchedApiName.length;
    while (true) {
      while (/\s/u.test(normalizedText[openIndex] ?? '')) {
        openIndex += 1;
      }
      if (normalizedText.slice(openIndex, openIndex + 2) === '?.') {
        openIndex += 2;
        continue;
      }
      if (normalizedText[openIndex] === '!') {
        openIndex += 1;
        continue;
      }
      if (normalizedText[openIndex] === ')') {
        openIndex += 1;
        continue;
      }
      if (normalizedText[openIndex] === '<') {
        let angleDepth = 0;
        let closed = false;
        for (; openIndex < normalizedText.length; openIndex += 1) {
          const character = normalizedText[openIndex] ?? '';
          if (character === "'" || character === '"' || character === '`') {
            const quote = character;
            let escaped = false;
            openIndex += 1;
            for (; openIndex < normalizedText.length; openIndex += 1) {
              const quotedCharacter = normalizedText[openIndex] ?? '';
              if (escaped) {
                escaped = false;
              } else if (quotedCharacter === '\\') {
                escaped = true;
              } else if (quotedCharacter === quote) {
                break;
              }
            }
            continue;
          }
          if (character === '<') {
            angleDepth += 1;
          } else if (
            character === '>' &&
            normalizedText[openIndex - 1] !== '='
          ) {
            angleDepth -= 1;
            if (angleDepth === 0) {
              openIndex += 1;
              closed = true;
              break;
            }
          }
        }
        if (!closed) {
          break;
        }
        continue;
      }
      break;
    }
    if (normalizedText[openIndex] !== '(') {
      continue;
    }
    let depth = 1;
    let quote: string | null = null;
    let escaped = false;
    for (let index = openIndex + 1; index < normalizedText.length; index += 1) {
      const character = normalizedText[index] ?? '';
      if (quote !== null) {
        if (escaped) {
          escaped = false;
        } else if (character === '\\') {
          escaped = true;
        } else if (character === quote) {
          quote = null;
        }
        continue;
      }
      if (character === "'" || character === '"' || character === '`') {
        quote = character;
      } else if (character === '(') {
        depth += 1;
      } else if (character === ')') {
        depth -= 1;
        if (depth === 0) {
          let afterCall = index + 1;
          const gap = normalizedText.slice(afterCall);
          while (/\s/u.test(normalizedText[afterCall] ?? '')) {
            afterCall += 1;
          }
          const matchIndex = match.index ?? 0;
          const declarationPrefix = normalizedText.slice(
            Math.max(0, matchIndex - 64),
            matchIndex,
          );
          const isDeclaration =
            (normalizedText[afterCall] === '{' &&
              (!/[\r\n]/u.test(gap.slice(0, afterCall - index - 1)) ||
                isTypedMethodDeclarationPrefix(normalizedText, matchIndex))) ||
            (normalizedText[afterCall] === ':' &&
              isTypedMethodDeclarationPrefix(normalizedText, matchIndex)) ||
            /\bfunction\s*\*?\s*$/u.test(declarationPrefix);
          if (!isDeclaration) {
            calls.push({
              apiName,
              argumentsText: pathExpressionText.slice(openIndex + 1, index),
            });
          }
          break;
        }
      }
    }
  }
  return calls;
}

function decodeJavaScriptStringLiteral(text: string): string {
  const simpleEscapes: Record<string, string> = {
    b: '\b',
    f: '\f',
    n: '\n',
    r: '\r',
    t: '\t',
    v: '\v',
    '0': '\0',
  };
  let result = '';
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index] ?? '';
    if (character !== '\\') {
      result += character;
      continue;
    }
    const escaped = text[index + 1] ?? '';
    if (escaped === '\n') {
      index += 1;
      continue;
    }
    if (escaped === '\r') {
      index += text[index + 2] === '\n' ? 2 : 1;
      continue;
    }
    if (escaped === 'x') {
      const hex = text.slice(index + 2, index + 4);
      if (/^[0-9A-Fa-f]{2}$/u.test(hex)) {
        result += String.fromCharCode(Number.parseInt(hex, 16));
        index += 3;
        continue;
      }
    }
    if (escaped === 'u') {
      if (text[index + 2] === '{') {
        const close = text.indexOf('}', index + 3);
        const hex = text.slice(index + 3, close);
        const value = Number.parseInt(hex, 16);
        if (
          close !== -1 &&
          /^[0-9A-Fa-f]{1,6}$/u.test(hex) &&
          Number.isInteger(value) &&
          value <= 0x10ffff
        ) {
          result += String.fromCodePoint(value);
          index = close;
          continue;
        }
      } else {
        const hex = text.slice(index + 2, index + 6);
        if (/^[0-9A-Fa-f]{4}$/u.test(hex)) {
          result += String.fromCharCode(Number.parseInt(hex, 16));
          index += 5;
          continue;
        }
      }
    }
    result += simpleEscapes[escaped] ?? escaped;
    index += 1;
  }
  return result;
}

function scanStringLiterals(text: string): string[] {
  const literals: string[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const quote = text[index];
    if (quote !== "'" && quote !== '"' && quote !== '`') {
      continue;
    }
    const isRawTemplate =
      quote === '`' &&
      /(?:^|[^A-Za-z0-9_$])String\.raw\s*$/u.test(text.slice(0, index));
    let content = '';
    for (let cursor = index + 1; cursor < text.length; cursor += 1) {
      const character = text[cursor] ?? '';
      if (character === '\\') {
        content += character;
        const escaped = text[cursor + 1];
        if (escaped !== undefined) {
          content += escaped;
          cursor += 1;
        }
        continue;
      }
      if (character === quote) {
        literals.push(
          isRawTemplate ? content : decodeJavaScriptStringLiteral(content),
        );
        index = cursor;
        break;
      }
      if (character === '\n' || character === '\r') {
        break;
      }
      content += character;
    }
  }
  return literals;
}

function unwrapParenthesizedExpression(text: string): string {
  let expression = text.trim();
  while (expression.startsWith('(') && expression.endsWith(')')) {
    let depth = 0;
    let quote: string | null = null;
    let escaped = false;
    let closesAt = -1;
    for (let index = 0; index < expression.length; index += 1) {
      const character = expression[index] ?? '';
      if (quote !== null) {
        if (escaped) {
          escaped = false;
        } else if (character === '\\') {
          escaped = true;
        } else if (character === quote) {
          quote = null;
        }
        continue;
      }
      if (character === "'" || character === '"' || character === '`') {
        quote = character;
      } else if (character === '(') {
        depth += 1;
      } else if (character === ')') {
        depth -= 1;
        if (depth === 0) {
          closesAt = index;
          break;
        }
      }
    }
    if (closesAt !== expression.length - 1) {
      break;
    }
    expression = expression.slice(1, -1).trim();
  }
  return expression;
}

function pathExpressionCandidates(text: string): string[] {
  const expression = unwrapParenthesizedExpression(text);
  if (expression.startsWith('[') && expression.endsWith(']')) {
    return splitTopLevelArguments(expression.slice(1, -1)).flatMap((entry) =>
      pathExpressionCandidates(entry),
    );
  }
  const conditionalIndex = findTopLevelCharacter(expression, '?');
  if (conditionalIndex !== -1 && expression[conditionalIndex + 1] !== '.') {
    const alternateIndex = findConditionalAlternateIndex(
      expression,
      conditionalIndex,
    );
    if (alternateIndex !== -1) {
      return [
        ...pathExpressionCandidates(
          expression.slice(conditionalIndex + 1, alternateIndex),
        ),
        ...pathExpressionCandidates(expression.slice(alternateIndex + 1)),
      ];
    }
  }
  const expressionText = maskJavaScriptStringContents(expression);
  if (/\+\s*/u.test(expressionText)) {
    const argumentGroups = splitTopLevelArguments(expression, '+')
      .map((argument) => pathExpressionCandidates(argument))
      .filter((candidates) => candidates.length > 0);
    if (argumentGroups.length === 0) {
      return [];
    }
    return argumentGroups.reduce<string[]>(
      (paths, candidates) =>
        paths.flatMap((path) =>
          candidates.map((candidate) => `${path}${candidate}`),
        ),
      [''],
    );
  }
  const literals = scanStringLiterals(expression);
  if (/\b(?:join|resolve)\s*\(/u.test(expressionText)) {
    const call = /\b(join|resolve)\s*\(/u.exec(expressionText);
    if (call !== null) {
      const open = expressionText.indexOf('(', call.index);
      const closing = findGlobGroupEnd(expression, open, '(', ')');
      if (open !== -1 && closing !== -1) {
        const argumentGroups = splitTopLevelArguments(
          expression.slice(open + 1, closing),
        )
          .map((argument) => pathExpressionCandidates(argument))
          .filter((candidates) => candidates.length > 0);
        if (argumentGroups.length === 0) {
          return [];
        }
        if (
          call[1] === 'resolve' &&
          argumentGroups.some((candidates) =>
            candidates.some((candidate) => candidate.startsWith('/')),
          )
        ) {
          return [];
        }
        return argumentGroups.reduce<string[]>(
          (paths, candidates) =>
            paths.flatMap((path) =>
              candidates.map((candidate) =>
                path === '' ? candidate : `${path}/${candidate}`,
              ),
            ),
          [''],
        );
      }
    }
    return literals.length === 0 ? [] : [literals.join('/')];
  }
  return literals;
}

function findConditionalAlternateIndex(
  expression: string,
  questionIndex: number,
): number {
  let quote: string | null = null;
  let escaped = false;
  let delimiterDepth = 0;
  let nestedConditionalDepth = 0;
  for (let index = questionIndex + 1; index < expression.length; index += 1) {
    const character = expression[index] ?? '';
    if (quote !== null) {
      if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (character === quote) {
        quote = null;
      }
      continue;
    }
    if (character === "'" || character === '"' || character === '`') {
      quote = character;
      continue;
    }
    if (character === '(' || character === '[' || character === '{') {
      delimiterDepth += 1;
      continue;
    }
    if (character === ')' || character === ']' || character === '}') {
      delimiterDepth = Math.max(0, delimiterDepth - 1);
      continue;
    }
    if (delimiterDepth !== 0) {
      continue;
    }
    if (character === '?' && expression[index + 1] !== '.') {
      nestedConditionalDepth += 1;
    } else if (character === ':') {
      if (nestedConditionalDepth === 0) {
        return index;
      }
      nestedConditionalDepth -= 1;
    }
  }
  return -1;
}

function normalizeManifestScanPath(
  path: string,
  preserveTrailingSlash = false,
  preserveGlobCharacterClassEscapes = false,
): string {
  let normalized = '';
  let inCharacterClass = false;
  let inPosixCharacterClass = false;
  for (let index = 0; index < path.length; index += 1) {
    const character = path[index] ?? '';
    if (character === '\\') {
      if (preserveGlobCharacterClassEscapes && inCharacterClass) {
        normalized += character;
        const escapedCharacter = path[index + 1];
        if (escapedCharacter !== undefined) {
          normalized += escapedCharacter;
          index += 1;
        }
      } else {
        normalized += '/';
      }
      continue;
    }
    normalized += character;
    if (preserveGlobCharacterClassEscapes && inCharacterClass) {
      if (character === '[' && /[:.=]/u.test(path[index + 1] ?? '')) {
        inPosixCharacterClass = true;
      } else if (character === ']') {
        if (inPosixCharacterClass) {
          inPosixCharacterClass = false;
        } else {
          inCharacterClass = false;
        }
      }
    } else if (preserveGlobCharacterClassEscapes && character === '[') {
      inCharacterClass = true;
    }
  }
  const hasTrailingSlash = preserveTrailingSlash && normalized.endsWith('/');
  if (normalized.startsWith('/')) {
    return normalized;
  }
  const segments: string[] = [];
  for (const segment of normalized.split('/')) {
    if (segment === '' || segment === '.') {
      continue;
    }
    if (segment === '..') {
      if (segments.at(-1) !== undefined && segments.at(-1) !== '..') {
        segments.pop();
      } else {
        segments.push(segment);
      }
      continue;
    }
    segments.push(segment);
  }
  const result = segments.join('/');
  return hasTrailingSlash && result !== '' ? `${result}/` : result;
}

function resolveModuleRelativeScanPath(
  path: string,
  modulePath: string | undefined,
  leadingSlashIsRelative = false,
): string {
  if (
    modulePath === undefined ||
    (path.startsWith('/') && !leadingSlashIsRelative)
  ) {
    return path;
  }
  const moduleSlash = modulePath.lastIndexOf('/');
  if (moduleSlash <= 0) {
    return path;
  }
  const base = modulePath.slice(0, moduleSlash);
  return normalizeManifestScanPath(
    `${base}/${path}`,
    false,
    isGlobPattern(path),
  );
}

function usesModuleRelativePathExpression(text: string): boolean {
  return (
    text.includes('import.meta.dirname') || text.includes('import.meta.url')
  );
}

function isModuleRelativeFragmentExpression(text: string): boolean {
  return (
    /import\.meta\.dirname\s*\+\s*['"`]/u.test(text) ||
    /\b(?:join|resolve)\s*\(\s*import\.meta\.dirname\s*,\s*['"`]/u.test(text)
  );
}

function isBareModuleDirectoryExpression(text: string): boolean {
  return /^import\.meta\.dirname(?:\s*\})?$/u.test(text.trim());
}

function isGlobPattern(text: string): boolean {
  return /[?*[\]{}]|[+@!]\(/u.test(text);
}

function findGlobGroupEnd(
  pattern: string,
  start: number,
  opening: string,
  closing: string,
): number {
  let depth = 0;
  let inCharacterClass = false;
  let characterClassStart = false;
  for (let index = start; index < pattern.length; index += 1) {
    if (pattern[index] === '\\') {
      index += 1;
      continue;
    }
    if (inCharacterClass) {
      if (pattern[index] === ']' && !characterClassStart) {
        inCharacterClass = false;
      } else {
        characterClassStart = false;
      }
      continue;
    }
    if (pattern[index] === '[') {
      inCharacterClass = true;
      characterClassStart = true;
    } else if (pattern[index] === opening) {
      depth += 1;
    } else if (pattern[index] === closing) {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  return -1;
}

function splitGlobAlternatives(text: string, separator: string): string[] {
  const alternatives: string[] = [];
  let depth = 0;
  let inCharacterClass = false;
  let characterClassStart = false;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\\') {
      index += 1;
      continue;
    }
    if (text[index] === '[' && !inCharacterClass) {
      inCharacterClass = true;
      characterClassStart = true;
    } else if (
      text[index] === ']' &&
      inCharacterClass &&
      !characterClassStart
    ) {
      inCharacterClass = false;
    } else if (inCharacterClass) {
      characterClassStart = false;
    } else if (text[index] === '(' || text[index] === '{') {
      depth += 1;
    } else if (text[index] === ')' || text[index] === '}') {
      depth = Math.max(0, depth - 1);
    } else if (text[index] === separator && depth === 0) {
      alternatives.push(text.slice(start, index));
      start = index + 1;
    }
  }
  alternatives.push(text.slice(start));
  return alternatives;
}

function containsUnescapedGlobSlash(text: string): boolean {
  let inCharacterClass = false;
  let characterClassStart = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index] ?? '';
    if (character === '\\') {
      index += 1;
      continue;
    }
    if (inCharacterClass) {
      if (character === ']' && !characterClassStart) {
        inCharacterClass = false;
      } else {
        characterClassStart = false;
      }
      continue;
    }
    if (character === '[') {
      inCharacterClass = true;
      characterClassStart = true;
    } else if (character === '/') {
      return true;
    }
  }
  return false;
}

function hasCrossSegmentExtglob(pattern: string): boolean {
  for (let index = 0; index < pattern.length - 1; index += 1) {
    if (!/[+@!?*]/u.test(pattern[index] ?? '') || pattern[index + 1] !== '(') {
      continue;
    }
    const closing = findGlobGroupEnd(pattern, index + 1, '(', ')');
    if (
      closing !== -1 &&
      containsUnescapedGlobSlash(pattern.slice(index + 2, closing))
    ) {
      return true;
    }
  }
  return false;
}

function expandGlobRange(text: string): string[] | null {
  const numeric =
    /^(?<start>-?\d+)\.\.(?<end>-?\d+)(?:\.\.(?<step>-?\d+))?$/u.exec(text);
  if (numeric?.groups !== undefined) {
    const start = Number(numeric.groups.start);
    const end = Number(numeric.groups.end);
    const requestedStep = Number(numeric.groups.step ?? 0);
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      !Number.isSafeInteger(requestedStep)
    ) {
      return null;
    }
    const direction = start <= end ? 1 : -1;
    const step = direction * (Math.abs(requestedStep) || 1);
    const values: string[] = [];
    const startDigits = numeric.groups.start.replace(/^-/u, '');
    const endDigits = numeric.groups.end.replace(/^-/u, '');
    const hasPadding = [startDigits, endDigits].some(
      (digits) => digits.length > 1 && digits.startsWith('0'),
    );
    const width = hasPadding
      ? Math.max(numeric.groups.start.length, numeric.groups.end.length)
      : 0;
    for (
      let value = start;
      (step > 0 && value <= end) || (step < 0 && value >= end);
      value += step
    ) {
      if (values.length >= MAX_GLOB_BRACE_EXPANSIONS) {
        return ['*'];
      }
      const sign = value < 0 ? '-' : '';
      const absoluteText = Math.abs(value).toString();
      const absolute = hasPadding
        ? absoluteText.padStart(
            sign === '' ? width : Math.max(0, width - 1),
            '0',
          )
        : absoluteText;
      values.push(`${sign}${absolute}`);
    }
    return values;
  }
  const alphabetic =
    /^(?<start>[A-Za-z])\.\.(?<end>[A-Za-z])(?:\.\.(?<step>-?\d+))?$/u.exec(
      text,
    );
  if (alphabetic?.groups !== undefined) {
    const start = alphabetic.groups.start.codePointAt(0) ?? 0;
    const end = alphabetic.groups.end.codePointAt(0) ?? 0;
    const requestedStep = Number(alphabetic.groups.step ?? 0);
    const direction = start <= end ? 1 : -1;
    const step = direction * (Math.abs(requestedStep) || 1);
    if (!Number.isSafeInteger(requestedStep) || !Number.isSafeInteger(step)) {
      return null;
    }
    const values: string[] = [];
    for (
      let value = start;
      (step > 0 && value <= end) || (step < 0 && value >= end);
      value += step
    ) {
      if (values.length >= MAX_GLOB_BRACE_EXPANSIONS) {
        return ['*'];
      }
      values.push(String.fromCodePoint(value));
    }
    return values;
  }
  return null;
}

const MAX_GLOB_BRACE_EXPANSIONS = 1024;
const MAX_GLOB_BRACE_EXPANSION_DEPTH = 32;
const MAX_GLOB_REGEX_PATTERN_LENGTH = 2048;
const MAX_GLOB_REGEX_TARGET_LENGTH = 2048;
const MAX_GLOB_REGEX_WILDCARDS_PER_SEGMENT = 4;

function expandGlobBracePatternsBounded(
  text: string,
  depth: number,
  maxExpansions: number,
  maxDepth: number,
): string[] | null {
  if (depth > maxDepth) {
    return null;
  }
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== '{') {
      continue;
    }
    const closing = findGlobGroupEnd(text, index, '{', '}');
    if (closing === -1) {
      continue;
    }
    const content = text.slice(index + 1, closing);
    const expandedRange = expandGlobRange(content);
    const alternatives = expandedRange ?? splitGlobAlternatives(content, ',');
    if (expandedRange === null && alternatives.length === 1) {
      index = closing;
      continue;
    }
    if (alternatives.length > maxExpansions) {
      return null;
    }
    const prefixes = expandGlobBracePatternsBounded(
      text.slice(0, index),
      depth + 1,
      maxExpansions,
      maxDepth,
    );
    const suffixes = expandGlobBracePatternsBounded(
      text.slice(closing + 1),
      depth + 1,
      maxExpansions,
      maxDepth,
    );
    if (
      prefixes === null ||
      suffixes === null ||
      prefixes.length * alternatives.length * suffixes.length > maxExpansions
    ) {
      return null;
    }
    return prefixes.flatMap((prefix) =>
      alternatives.flatMap((alternative) =>
        suffixes.map((suffix) => `${prefix}${alternative}${suffix}`),
      ),
    );
  }
  return [text];
}

function hasAmbiguousRepeatingExtglob(pattern: string): boolean {
  for (let index = 0; index < pattern.length - 1; index += 1) {
    const operator = pattern[index] ?? '';
    if (!/[+*]/u.test(operator) || pattern[index + 1] !== '(') {
      continue;
    }
    const closing = findGlobGroupEnd(pattern, index + 1, '(', ')');
    if (closing === -1) {
      continue;
    }
    const content = pattern.slice(index + 2, closing);
    if (hasNestedRepeatingExtglob(content)) {
      return true;
    }
    const expandedGroups = expandGlobBracePatternsBounded(
      content,
      0,
      MAX_GLOB_BRACE_EXPANSIONS,
      MAX_GLOB_BRACE_EXPANSION_DEPTH,
    );
    if (expandedGroups === null) {
      continue;
    }
    for (const expandedGroup of expandedGroups) {
      const alternatives = splitGlobAlternatives(expandedGroup, '|');
      for (let left = 0; left < alternatives.length; left += 1) {
        for (let right = left + 1; right < alternatives.length; right += 1) {
          const first = alternatives[left] ?? '';
          const second = alternatives[right] ?? '';
          if (first.startsWith(second) || second.startsWith(first)) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

function hasNestedRepeatingExtglob(text: string): boolean {
  let inCharacterClass = false;
  for (let index = 0; index < text.length - 1; index += 1) {
    const character = text[index] ?? '';
    if (character === '\\') {
      index += 1;
      continue;
    }
    if (character === '[') {
      inCharacterClass = true;
      continue;
    }
    if (character === ']') {
      inCharacterClass = false;
      continue;
    }
    if (
      !inCharacterClass &&
      /[+*]/u.test(character) &&
      text[index + 1] === '('
    ) {
      return true;
    }
  }
  return false;
}

type GlobQuestionCapture = {
  name: string;
  codeUnitCount: number;
  allowsAstralCodePoint?: boolean;
  requiresCodePointCount?: boolean;
};

const UNICODE_POSIX_GLOB_CLASS_PATTERN =
  /^\[\[:(?:alnum|alpha|blank|digit|graph|lower|punct|space|upper|word):\]\]/u;
const UNICODE_POSIX_GLOB_CLASS_AT_END_PATTERN =
  /\[\[:(?:alnum|alpha|blank|digit|graph|lower|punct|space|upper|word):\]\]$/u;
const UNICODE_POSIX_GLOB_CLASS_ANYWHERE_PATTERN =
  /\[\[:(?:alnum|alpha|blank|digit|graph|lower|punct|space|upper|word):\]\]/u;

function hasUnicodePosixGlobClassInSegment(
  pattern: string,
  index: number,
): boolean {
  const segmentStart = pattern.lastIndexOf('/', index) + 1;
  const segmentEnd = pattern.indexOf('/', index);
  return UNICODE_POSIX_GLOB_CLASS_ANYWHERE_PATTERN.test(
    pattern.slice(segmentStart, segmentEnd === -1 ? undefined : segmentEnd),
  );
}

function matchSimpleStarGlob(
  pattern: string,
  targetPath: string,
): boolean | null {
  if (pattern.includes('**') || /[?[\]{}\\]|[+@!?*]\(/u.test(pattern)) {
    return null;
  }
  let patternIndex = 0;
  let targetIndex = 0;
  let lastStarIndex = -1;
  let lastStarTargetIndex = -1;
  while (targetIndex < targetPath.length) {
    const character = pattern[patternIndex] ?? '';
    if (character !== '*' && character === targetPath[targetIndex]) {
      patternIndex += 1;
      targetIndex += 1;
      continue;
    }
    if (character === '*') {
      if (
        (patternIndex === 0 || pattern[patternIndex - 1] === '/') &&
        targetPath[targetIndex] === '.'
      ) {
        return false;
      }
      lastStarIndex = patternIndex;
      lastStarTargetIndex = targetIndex;
      patternIndex += 1;
      continue;
    }
    if (lastStarIndex === -1) {
      return false;
    }
    if ((targetPath[lastStarTargetIndex] ?? '') === '/') {
      return false;
    }
    const nextStarTargetIndex = lastStarTargetIndex + 1;
    lastStarTargetIndex = nextStarTargetIndex;
    targetIndex = lastStarTargetIndex;
    patternIndex = lastStarIndex + 1;
  }
  while (pattern[patternIndex] === '*') {
    patternIndex += 1;
  }
  return patternIndex === pattern.length;
}

function hasBoundedGlobRegexComplexity(
  pattern: string,
  targetPath: string,
): boolean {
  if (
    pattern.length > MAX_GLOB_REGEX_PATTERN_LENGTH ||
    targetPath.length > MAX_GLOB_REGEX_TARGET_LENGTH
  ) {
    return false;
  }
  let wildcardsInSegment = 0;
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index] ?? '';
    if (character === '\\') {
      index += 1;
      continue;
    }
    if (character === '/') {
      wildcardsInSegment = 0;
      continue;
    }
    const isExtglobOperator =
      /[+@!?*]/u.test(character) && pattern[index + 1] === '(';
    const countsTowardBacktrackingRisk =
      (character === '*' && pattern[index + 1] !== '*') || isExtglobOperator;
    if (countsTowardBacktrackingRisk) {
      wildcardsInSegment += 1;
      if (wildcardsInSegment > MAX_GLOB_REGEX_WILDCARDS_PER_SEGMENT) {
        return false;
      }
    }
  }
  return true;
}

function globPatternToRegex(
  pattern: string,
  initialSegmentStart = true,
  inheritedSuffix = '',
  questionCaptures: GlobQuestionCapture[] = [],
  exactQuestionWidth = false,
): string {
  let expression = '';
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index] ?? '';
    const segmentStart =
      index === 0 ? initialSegmentStart : pattern[index - 1] === '/';
    if (character === '\\') {
      const escaped = pattern[index + 1];
      if (escaped === undefined) {
        expression += '\\\\';
      } else {
        expression += escapeRegExp(escaped);
        index += 1;
      }
    } else if (/[+@!?*]/u.test(character) && pattern[index + 1] === '(') {
      const closing = findGlobGroupEnd(pattern, index + 1, '(', ')');
      if (closing === -1) {
        expression += escapeRegExp(character);
        continue;
      }
      const trailingPattern = `${pattern.slice(closing + 1)}${inheritedSuffix}`;
      const expandedGroups = expandGlobBracePatternsBounded(
        pattern.slice(index + 2, closing),
        0,
        MAX_GLOB_BRACE_EXPANSIONS,
        MAX_GLOB_BRACE_EXPANSION_DEPTH,
      );
      if (expandedGroups === null) {
        expression += `${segmentStart ? '(?!\\.)' : ''}[^/]*`;
        index = closing;
        continue;
      }
      const innerExpressions = expandedGroups.map((expandedGroup) =>
        splitGlobAlternatives(expandedGroup, '|')
          .map((alternative) =>
            globPatternToRegex(
              alternative,
              segmentStart,
              trailingPattern,
              questionCaptures,
              exactQuestionWidth,
            ),
          )
          .join('|'),
      );
      const translatedGroups = innerExpressions.map((inner) => {
        if (character === '!') {
          if (/[+@!?*]\(/u.test(pattern.slice(index + 2, closing))) {
            return `${segmentStart ? '(?!\\.)' : ''}[^/]*`;
          }
          const slash = trailingPattern.indexOf('/');
          const suffix = trailingPattern.slice(
            0,
            slash === -1 ? trailingPattern.length : slash,
          );
          const wildcard = /^\?/u.test(trailingPattern) ? '[^/]*?' : '[^/]*';
          return `${segmentStart ? '(?!\\.)' : ''}(?!(?:${inner})${globPatternToRegex(suffix, false, '', questionCaptures, true)}(?=$|/))${wildcard}`;
        }
        const quantifier =
          character === '@'
            ? ''
            : /^\?/u.test(trailingPattern)
              ? `${character}?`
              : character;
        return `(?:${inner})${quantifier}`;
      });
      expression +=
        translatedGroups.length === 1
          ? translatedGroups[0]
          : `(?:${translatedGroups.join('|')})`;
      index = closing;
    } else if (
      character === '*' &&
      pattern[index + 1] === '*' &&
      pattern[index + 2] === '('
    ) {
      expression += `${segmentStart ? '(?!\\.)' : ''}[^/]*`;
    } else if (character === '*' && pattern[index + 1] === '*') {
      index += 1;
      if (segmentStart && pattern[index + 1] === '/') {
        index += 1;
        expression += '(?:(?!\\.)[^/]+/)*';
      } else if (segmentStart && index + 1 === pattern.length) {
        expression += '(?:(?!\\.)[^/]+(?:/|$))*';
      } else {
        const wildcard = pattern[index + 1] === '?' ? '[^/]*?' : '[^/]*';
        expression += `${segmentStart ? '(?!\\.)' : ''}${wildcard}`;
      }
    } else if (character === '*') {
      const questionRunFollows = pattern[index + 1] === '?';
      expression += `${segmentStart ? '(?!\\.)' : ''}[^/]*${questionRunFollows ? '?' : ''}`;
    } else if (character === '?') {
      let questionEnd = index + 1;
      while (pattern[questionEnd] === '?' && pattern[questionEnd + 1] !== '(') {
        questionEnd += 1;
      }
      const captureName = `__iddQuestion${questionCaptures.length}`;
      const hasAdjacentPosixClass =
        UNICODE_POSIX_GLOB_CLASS_AT_END_PATTERN.test(pattern.slice(0, index)) ||
        UNICODE_POSIX_GLOB_CLASS_PATTERN.test(pattern.slice(questionEnd));
      const hasPosixClassInSegment = hasUnicodePosixGlobClassInSegment(
        pattern,
        index,
      );
      questionCaptures.push({
        name: captureName,
        codeUnitCount: questionEnd - index,
        allowsAstralCodePoint:
          questionEnd - index === 1 &&
          ((pattern[questionEnd] === '*' && pattern[questionEnd + 1] !== '(') ||
            hasPosixClassInSegment),
        requiresCodePointCount: hasAdjacentPosixClass,
      });
      const questionQuantifier = exactQuestionWidth
        ? `{${questionEnd - index}}`
        : `{1,${questionEnd - index}}`;
      expression += `(?<${captureName}>${segmentStart ? '(?!\\.)' : ''}[^/]${questionQuantifier})`;
      index = questionEnd - 1;
    } else if (character === '[') {
      let closing = index + 1;
      if (pattern[closing] === '!') {
        closing += 1;
      }
      if (pattern[closing] === ']') {
        closing += 1;
      }
      while (closing < pattern.length) {
        if (
          pattern[closing] === '[' &&
          /[:.=]/u.test(pattern[closing + 1] ?? '')
        ) {
          const delimiter = pattern[closing + 1] ?? '';
          const posixClosing = pattern.indexOf(`${delimiter}]`, closing + 2);
          if (posixClosing !== -1) {
            closing = posixClosing + 2;
            continue;
          }
        }
        if (pattern[closing] === ']') {
          break;
        }
        closing += 1;
      }
      if (closing >= pattern.length) {
        expression += '\\[';
      } else {
        let characterClass = pattern.slice(index + 1, closing);
        const negatedCharacterClass = characterClass.startsWith('!');
        const explicitlyMatchesDot =
          !negatedCharacterClass && characterClass === '.';
        if (characterClass.startsWith('!')) {
          characterClass = `^${characterClass.slice(1)}`;
        }
        const posixClassReplacements: Record<string, string> = {
          alnum: '\\p{L}\\p{N}',
          alpha: '\\p{L}',
          ascii: '\\x00-\\x7F',
          blank: '\\p{Zs}\\t',
          cntrl: '\\x00-\\x1F\\x7F',
          digit: '\\p{Nd}',
          graph: '\\p{L}\\p{M}\\p{N}\\p{P}\\p{S}',
          lower: '\\p{Ll}',
          print: '\\x00-\\x1F\\x7F',
          punct: '\\p{P}',
          space: '\\s',
          upper: '\\p{Lu}',
          word: '\\p{L}\\p{N}_',
          xdigit: 'A-Fa-f0-9',
        };
        characterClass = characterClass.replace(
          /\[:(alnum|alpha|ascii|blank|cntrl|digit|graph|lower|print|punct|space|upper|word|xdigit):\]/gu,
          (_match, name: string) => `__IDD_POSIX_${name}__`,
        );
        let escapedCharacterClass = '';
        for (
          let classIndex = 0;
          classIndex < characterClass.length;
          classIndex += 1
        ) {
          const classCharacter = characterClass[classIndex] ?? '';
          if (classCharacter !== '\\') {
            escapedCharacterClass += classCharacter;
            continue;
          }
          const escapedCharacter = characterClass[classIndex + 1];
          if (escapedCharacter === undefined) {
            escapedCharacterClass += '\\\\';
            continue;
          }
          if (/[-[\\\]^]/u.test(escapedCharacter)) {
            escapedCharacterClass += `\\${escapedCharacter}`;
          } else {
            escapedCharacterClass += escapeRegExp(escapedCharacter);
          }
          classIndex += 1;
        }
        characterClass = escapedCharacterClass.replace(
          /__IDD_POSIX_(alnum|alpha|ascii|blank|cntrl|digit|graph|lower|print|punct|space|upper|word|xdigit)__/gu,
          (_match, name: string) => posixClassReplacements[name] ?? _match,
        );
        if (characterClass.startsWith('^]')) {
          characterClass = `^\\]${characterClass.slice(2)}`;
        } else if (characterClass.startsWith(']')) {
          characterClass = `\\]${characterClass.slice(1)}`;
        }
        const classPrefix =
          segmentStart && !explicitlyMatchesDot ? '(?!\\.)' : '';
        const segmentCharacterClassPrefix = `${classPrefix}(?!/)`;
        const hasPosixClass = /\\p\{|\\s/u.test(characterClass);
        if (hasPosixClass) {
          expression += `${segmentCharacterClassPrefix}[${characterClass}]`;
        } else {
          const captureName = `__iddQuestion${questionCaptures.length}`;
          const hasAdjacentPosixClass =
            UNICODE_POSIX_GLOB_CLASS_AT_END_PATTERN.test(
              pattern.slice(0, index),
            ) ||
            UNICODE_POSIX_GLOB_CLASS_PATTERN.test(pattern.slice(closing + 1));
          const hasPosixClassInSegment = hasUnicodePosixGlobClassInSegment(
            pattern,
            index,
          );
          questionCaptures.push({
            name: captureName,
            codeUnitCount: 1,
            allowsAstralCodePoint:
              (pattern[closing + 1] === '*' && pattern[closing + 2] !== '(') ||
              hasPosixClassInSegment,
            requiresCodePointCount: hasAdjacentPosixClass,
          });
          expression += `(?<${captureName}>${segmentCharacterClassPrefix}[${characterClass}])`;
        }
        index = closing;
      }
    } else if (character === '{') {
      const closing = findGlobGroupEnd(pattern, index, '{', '}');
      if (closing === -1) {
        expression += '\\{';
      } else {
        const content = pattern.slice(index + 1, closing);
        const expandedRange = expandGlobRange(content);
        const rawAlternatives =
          expandedRange ?? splitGlobAlternatives(content, ',');
        const alternatives =
          expandedRange === null
            ? rawAlternatives.flatMap(
                (alternative) =>
                  expandGlobBracePatternsBounded(
                    alternative,
                    0,
                    MAX_GLOB_BRACE_EXPANSIONS,
                    MAX_GLOB_BRACE_EXPANSION_DEPTH,
                  ) ?? [],
              )
            : rawAlternatives;
        if (expandedRange === null && alternatives.length === 1) {
          expression += escapeRegExp(pattern.slice(index, closing + 1));
          index = closing;
          continue;
        }
        if (
          alternatives.length === 0 ||
          alternatives.length > MAX_GLOB_BRACE_EXPANSIONS
        ) {
          expression += `${segmentStart ? '(?!\\.)' : ''}[^/]*`;
          index = closing;
          continue;
        }
        const trailingPattern = `${pattern.slice(closing + 1)}${inheritedSuffix}`;
        expression += `(?:${alternatives
          .map((alternative) =>
            globPatternToRegex(
              alternative,
              segmentStart,
              trailingPattern,
              questionCaptures,
              exactQuestionWidth,
            ),
          )
          .join('|')})`;
        index = closing;
      }
    } else {
      expression += escapeRegExp(character);
    }
  }
  return expression;
}

function globPatternMatchesPath(
  pattern: string,
  targetPath: string,
  { unknownMatches = true }: { unknownMatches?: boolean } = {},
): boolean {
  if (!isGlobPattern(pattern)) {
    return false;
  }
  const simpleMatch = matchSimpleStarGlob(pattern, targetPath);
  if (simpleMatch !== null) {
    return simpleMatch;
  }
  if (
    expandGlobBracePatternsBounded(
      pattern,
      0,
      MAX_GLOB_BRACE_EXPANSIONS,
      MAX_GLOB_BRACE_EXPANSION_DEPTH,
    ) === null
  ) {
    return unknownMatches;
  }
  if (
    hasCrossSegmentExtglob(pattern) ||
    hasAmbiguousRepeatingExtglob(pattern)
  ) {
    return false;
  }
  if (!hasBoundedGlobRegexComplexity(pattern, targetPath)) {
    return false;
  }
  const questionCaptures: GlobQuestionCapture[] = [];
  const expression = globPatternToRegex(pattern, true, '', questionCaptures);
  try {
    const regexSource = `^${expression}$`;
    const capturesHaveExpectedWidth = (
      match: RegExpExecArray | null,
    ): boolean =>
      match !== null &&
      questionCaptures.every(
        ({
          name,
          codeUnitCount,
          allowsAstralCodePoint,
          requiresCodePointCount,
        }) => {
          const captured = match.groups?.[name];
          if (captured === undefined) {
            return true;
          }
          if (requiresCodePointCount) {
            return Array.from(captured).length === codeUnitCount;
          }
          return (
            captured.length === codeUnitCount ||
            (allowsAstralCodePoint && captured.length === 2)
          );
        },
      );
    const unicodeMatch = new RegExp(regexSource, 'u').exec(targetPath);
    if (capturesHaveExpectedWidth(unicodeMatch)) {
      return true;
    }
    // Node's glob implementation counts UTF-16 code units for adjacent
    // fixed-width wildcards. Retry without Unicode mode so a surrogate
    // pair can be consumed by two neighboring classes or wildcards. POSIX
    // classes remain Unicode-only because their translated escapes are not
    // valid in a non-Unicode regexp.
    if (!/\\p\{/u.test(expression)) {
      return capturesHaveExpectedWidth(
        new RegExp(regexSource).exec(targetPath),
      );
    }
    return false;
  } catch {
    return false;
  }
}

function moduleScansManifestDirectory(
  text: string,
  targetPath: string,
  modulePath?: string,
): boolean {
  const slash = targetPath.lastIndexOf('/');
  if (slash <= 0) {
    return false;
  }
  const directory = targetPath.slice(0, slash);
  for (const match of findDirectoryScanCalls(text)) {
    const { apiName, argumentsText } = match;
    const isGlobScanApi = /^glob(?:Sync)?$/u.test(apiName);
    const recursiveExpression = topLevelOptionPropertyValue(
      argumentsText,
      'recursive',
    );
    const recursive =
      (recursiveExpression !== null &&
        isStaticTrueExpression(recursiveExpression)) ||
      /^(?:walk(?:Dir|Directory)|scan(?:Dir|Directory))$/u.test(apiName);
    const firstArgument = firstCallArgument(argumentsText);
    const firstCandidates = pathExpressionCandidates(firstArgument).map(
      (candidate) =>
        usesModuleRelativePathExpression(firstArgument)
          ? resolveModuleRelativeScanPath(
              candidate,
              modulePath,
              isModuleRelativeFragmentExpression(firstArgument),
            )
          : candidate,
    );
    const cwdCandidates = (() => {
      if (!isGlobScanApi) {
        return [];
      }
      const cwdExpression = topLevelOptionPropertyValue(argumentsText, 'cwd');
      if (cwdExpression === null) {
        return [];
      }
      if (
        /^(?:undefined|import\.meta\.dirname)(?:\s*\})?$/u.test(
          cwdExpression.trim(),
        )
      ) {
        return isBareModuleDirectoryExpression(cwdExpression)
          ? [modulePath === undefined ? '' : dirname(modulePath)]
          : [''];
      }
      return pathExpressionCandidates(cwdExpression).map((candidate) =>
        usesModuleRelativePathExpression(cwdExpression) &&
        !isBareModuleDirectoryExpression(cwdExpression)
          ? resolveModuleRelativeScanPath(
              candidate,
              modulePath,
              isModuleRelativeFragmentExpression(cwdExpression),
            )
          : candidate,
      );
    })();
    const cwdExpression = isGlobScanApi
      ? topLevelOptionPropertyValue(argumentsText, 'cwd')
      : null;
    const hasCwd = cwdExpression !== null;
    const excludeExpression = isGlobScanApi
      ? topLevelOptionPropertyValue(argumentsText, 'exclude')
      : null;
    if (
      excludeExpression !== null &&
      isFunctionValuedExpression(excludeExpression)
    ) {
      continue;
    }
    const excludeCandidates =
      excludeExpression === null ? [] : scanStringLiterals(excludeExpression);
    const joinScanPath = (base: string, path: string): string =>
      base === '' ? path : `${base}/${path}`;
    const candidates = (
      hasCwd
        ? firstCandidates.flatMap((candidate) =>
            cwdCandidates
              .filter((cwd) => !isGlobPattern(cwd))
              .map((cwd) => joinScanPath(cwd, candidate)),
          )
        : firstCandidates
    )
      .flat()
      .map((candidate) =>
        normalizeManifestScanPath(
          candidate,
          isGlobScanApi,
          isGlobPattern(candidate),
        ),
      );
    const exclusions = (
      hasCwd
        ? excludeCandidates.flatMap((candidate) =>
            cwdCandidates
              .filter((cwd) => !isGlobPattern(cwd))
              .map((cwd) => joinScanPath(cwd, candidate)),
          )
        : excludeCandidates
    )
      .flat()
      .map((candidate) =>
        normalizeManifestScanPath(candidate, false, isGlobPattern(candidate)),
      );
    const normalizedTargetPath = normalizeManifestScanPath(targetPath);
    const normalizedDirectory = normalizeManifestScanPath(directory);
    const readsDirectoryEntries = !isGlobScanApi;
    if (
      candidates.some(
        (candidate) =>
          !exclusions.some(
            (exclusion) =>
              globPatternMatchesPath(exclusion, normalizedTargetPath, {
                unknownMatches: false,
              }) ||
              exclusion === normalizedTargetPath ||
              (!isGlobPattern(exclusion) &&
                normalizedTargetPath.startsWith(`${exclusion}/`)),
          ) &&
          (globPatternMatchesPath(candidate, normalizedTargetPath) ||
            candidate === normalizedTargetPath ||
            (!isGlobPattern(candidate) &&
              (recursive
                ? candidate === '' ||
                  new RegExp(`^${escapeRegExp(candidate)}(?=$|/)`, 'u').test(
                    normalizedTargetPath,
                  )
                : readsDirectoryEntries && candidate === normalizedDirectory))),
      )
    ) {
      return true;
    }
  }
  return false;
}

function moduleDerivesSchemaFixturePath(
  text: string,
  targetPath: string,
  modulePath?: string,
): boolean {
  const match = /^fixtures\/schemas\/(.+)\.(valid|invalid)\.json$/u.exec(
    targetPath,
  );
  if (match === null) {
    return false;
  }
  const schemaName = match[1] ?? '';
  const fixtureKind = match[2] ?? '';
  const schemaPath = `schemas/${schemaName}.schema.json`;
  const code = stripJavaScriptComments(text);
  const fixtureTemplate = new RegExp(
    '`fixtures/schemas/\\$\\{[^}\\r\\n]+(?:\\}|(?=\\.' +
      `${fixtureKind}\\.json))\\.` +
      `${fixtureKind}\\.json` +
      '`',
    'u',
  );
  return (
    fixtureTemplate.test(code) &&
    moduleScansManifestDirectory(code, schemaPath, modulePath)
  );
}

function moduleReferencesManifestPath(
  text: string,
  targetPath: string,
  modulePath?: string,
): boolean {
  const basename = targetPath.slice(targetPath.lastIndexOf('/') + 1);
  return (
    text.includes(targetPath) ||
    text.includes(basename) ||
    moduleScansManifestDirectory(text, targetPath, modulePath) ||
    moduleDerivesSchemaFixturePath(text, targetPath, modulePath)
  );
}

interface GitTargetBaseline {
  read: (targetPath: string) => Buffer | null;
}

/**
 * Keep target baseline reads tied to the requested repository instead of
 * ambient Git overrides inherited from a hook, wrapper, or parent process.
 */
const GIT_REPOSITORY_OVERRIDE_NAMES = new Set([
  'GIT_DIR',
  'GIT_INDEX_FILE',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CEILING_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_QUARANTINE_PATH',
  'GIT_REPLACE_REF_BASE',
  'GIT_NO_REPLACE_OBJECTS',
]);

function normalizedGitEnvironmentName(
  key: string,
  platform: NodeJS.Platform,
): string {
  return platform === 'win32' ? key.toUpperCase() : key;
}

function isGitEnvironmentKey(key: string, platform: NodeJS.Platform): boolean {
  return normalizedGitEnvironmentName(key, platform).startsWith('GIT_');
}

function isGitRepositoryOverrideKey(
  key: string,
  platform: NodeJS.Platform,
): boolean {
  const normalizedKey = normalizedGitEnvironmentName(key, platform);
  return (
    normalizedKey.startsWith('GIT_CONFIG') ||
    GIT_REPOSITORY_OVERRIDE_NAMES.has(normalizedKey)
  );
}

export function sanitizedGitEnvironment(
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (isGitRepositoryOverrideKey(key, platform)) delete env[key];
  }
  return env;
}

/** Temporarily remove caller-controlled Git overrides from synchronous work. */
export function withSanitizedGitEnvironment<T>(
  operation: () => T,
  platform: NodeJS.Platform = process.platform,
): T {
  const sanitized = sanitizedGitEnvironment(platform);
  const originalValues = new Map<string, string | undefined>();
  const keys = new Set([
    ...Object.keys(process.env),
    ...Object.keys(sanitized),
  ]);
  for (const key of keys) {
    if (!isGitEnvironmentKey(key, platform)) continue;
    originalValues.set(key, process.env[key]);
    const value = sanitized[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return operation();
  } finally {
    for (const [key, value] of originalValues) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function hasGitMetadataInAncestors(targetRoot: string): boolean {
  let current = resolve(targetRoot);
  while (true) {
    try {
      lstatSync(join(current, '.git'));
      return true;
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error
          ? error.code
          : undefined;
      if (code !== 'ENOENT') {
        return true;
      }
    }
    const parent = dirname(current);
    if (parent === current) {
      return false;
    }
    current = parent;
  }
}

function isUnbornGitHead(targetRoot: string): boolean {
  let headRef: string;
  try {
    headRef = execFileSync(
      'git',
      ['-C', targetRoot, 'symbolic-ref', '--quiet', 'HEAD'],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        env: sanitizedGitEnvironment(),
      },
    ).trim();
  } catch {
    return false;
  }
  try {
    execFileSync(
      'git',
      ['-C', targetRoot, 'show-ref', '--verify', '--quiet', headRef],
      { stdio: ['ignore', 'ignore', 'ignore'], env: sanitizedGitEnvironment() },
    );
    return false;
  } catch (error) {
    const status =
      typeof error === 'object' && error !== null && 'status' in error
        ? error.status
        : undefined;
    if (status !== 1) {
      return false;
    }
    let refPath: string;
    try {
      refPath = execFileSync(
        'git',
        ['-C', targetRoot, 'rev-parse', '--git-path', headRef],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          env: sanitizedGitEnvironment(),
        },
      ).trim();
    } catch {
      return false;
    }
    const resolvedRefPath = isAbsolute(refPath)
      ? refPath
      : resolve(targetRoot, refPath);
    if (existsSync(resolvedRefPath)) {
      return false;
    }
    let packedRefsPath: string;
    try {
      packedRefsPath = execFileSync(
        'git',
        ['-C', targetRoot, 'rev-parse', '--git-path', 'packed-refs'],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          env: sanitizedGitEnvironment(),
        },
      ).trim();
    } catch {
      return true;
    }
    const resolvedPackedRefsPath = isAbsolute(packedRefsPath)
      ? packedRefsPath
      : resolve(targetRoot, packedRefsPath);
    try {
      return !readFileSync(resolvedPackedRefsPath, 'utf8')
        .split(/\r?\n/u)
        .some((line) => line.endsWith(` ${headRef}`));
    } catch {
      return true;
    }
  }
}

/**
 * Resolve a target repository's pre-import Git tree. Non-Git target trees
 * keep the historical source-vs-current-target comparison so the exported
 * helper remains useful for directory fixtures and non-Git adopters. A Git
 * target with an invalid baseline ref fails closed instead of silently
 * suppressing an advisory.
 */
function resolveGitTargetBaseline(
  targetRoot: string,
  targetBaseRef?: string,
): GitTargetBaseline | undefined {
  let gitRoot: string;
  try {
    gitRoot = execFileSync(
      'git',
      ['-C', targetRoot, 'rev-parse', '--show-toplevel'],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        env: sanitizedGitEnvironment(),
      },
    ).trim();
  } catch (error) {
    if (targetBaseRef !== undefined) {
      throw new Error(
        `--target-base-ref requires a Git target: ${targetBaseRef}`,
      );
    }
    if (hasGitMetadataInAncestors(targetRoot)) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `unable to inspect Git target baseline at ${targetRoot}: ${detail}`,
      );
    }
    return undefined;
  }
  const normalize = (path: string): string => {
    try {
      return realpathSync(path);
    } catch {
      return resolve(path);
    }
  };
  const normalizedGitRoot = normalize(gitRoot);
  const normalizedTargetRoot = normalize(targetRoot);
  const targetPrefix = relative(normalizedGitRoot, normalizedTargetRoot)
    .split(sep)
    .join('/');
  if (
    isAbsolute(targetPrefix) ||
    targetPrefix === '..' ||
    targetPrefix.startsWith('../')
  ) {
    return undefined;
  }
  const baselineRef = targetBaseRef ?? 'HEAD';
  let baselineCommit: string;
  try {
    const resolvedBaselineRef = execFileSync(
      'git',
      [
        '-C',
        targetRoot,
        'rev-parse',
        '--verify',
        '--quiet',
        '--end-of-options',
        baselineRef,
      ],
      { stdio: ['ignore', 'pipe', 'ignore'], env: sanitizedGitEnvironment() },
    )
      .toString('utf8')
      .trim();
    baselineCommit = execFileSync(
      'git',
      [
        '-C',
        targetRoot,
        'rev-parse',
        '--verify',
        '--quiet',
        '--end-of-options',
        `${resolvedBaselineRef}^{commit}`,
      ],
      { stdio: ['ignore', 'pipe', 'ignore'], env: sanitizedGitEnvironment() },
    )
      .toString('utf8')
      .trim();
  } catch {
    if (targetBaseRef === undefined && isUnbornGitHead(targetRoot)) {
      // A freshly initialized target has no HEAD commit yet. The advisory
      // must retain the historical working-tree comparison in that case.
      return undefined;
    }
    if (targetBaseRef === undefined) {
      throw new Error(
        `unable to resolve Git target baseline at ${targetRoot}: HEAD does not resolve to a commit`,
      );
    }
    throw new Error(
      `--target-base-ref does not resolve to a commit in --target: ${targetBaseRef}`,
    );
  }
  return {
    read: (targetPath: string): Buffer | null => {
      const treePath = targetPrefix
        ? `${targetPrefix}/${targetPath}`
        : targetPath;
      const treeEntry = execFileSync(
        'git',
        [
          '-C',
          normalizedGitRoot,
          'ls-tree',
          '-z',
          '--full-tree',
          baselineCommit,
          '--',
          `:(literal)${treePath}`,
        ],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          env: sanitizedGitEnvironment(),
        },
      );
      if (treeEntry.length === 0) {
        // A path absent from the baseline is meaningful drift: --import
        // would add the source entry while the held module remains old.
        return null;
      }
      const entryHeader = treeEntry.slice(0, treeEntry.indexOf('\t'));
      const [entryMode, entryType] = entryHeader.split(' ');
      if (
        entryType !== 'blob' ||
        (entryMode !== '100644' && entryMode !== '100755')
      ) {
        throw new Error(
          `Git target baseline path is not a regular file: ${treePath}`,
        );
      }
      const temporaryRoot = mkdtempSync(
        join(tmpdir(), 'idd-onboard-baseline-'),
      );
      const temporaryPath = join(temporaryRoot, 'blob');
      let outputFd: number | undefined;
      try {
        outputFd = openSync(temporaryPath, 'w');
        const result = spawnSync(
          'git',
          ['-C', normalizedGitRoot, 'show', `${baselineCommit}:${treePath}`],
          {
            stdio: ['ignore', outputFd, 'pipe'],
            env: sanitizedGitEnvironment(),
          },
        );
        closeSync(outputFd);
        outputFd = undefined;
        if (result.error !== undefined) {
          throw result.error;
        }
        if (result.status !== 0) {
          throw new Error(
            `Command failed: git show ${baselineCommit}:${treePath}`,
          );
        }
        return readFileSync(temporaryPath);
      } finally {
        if (outputFd !== undefined) {
          closeSync(outputFd);
        }
        rmSync(temporaryRoot, { recursive: true, force: true });
      }
    },
  };
}

function formatHeldSchemaDriftWarning(
  findings: readonly HeldSchemaDriftFinding[],
): string | null {
  if (findings.length === 0) {
    return null;
  }
  return findings
    .map(
      (finding) =>
        `${finding.schemaOrFixturePath} changed while held module ${finding.heldModulePath} still references it`,
    )
    .join('; ');
}

/**
 * Report a partial import that updates a schema or fixture while a
 * module that names that file stays on `--hold` (#3215). The walk
 * covers `src/scripts` `.mts` files. A held `scripts/*.mjs` entry — the
 * path a vendored-node import actually copies — is read directly.
 *
 * The scan is a static text match against the entry's manifest path or
 * its basename — the same grep-level proxy the Groom hearing adopted —
 * plus a narrow set of directory-enumeration consumers. It recognizes
 * the supported `readdir*`/`opendir*`/`glob*` call forms, literal path composition,
 * recursive and `cwd`/`exclude` options, and the bounded glob syntax
 * implemented by `globPatternToRegex`. It remains conservative: it cannot
 * see a semantic dependency that no source text names, or arbitrary
 * runtime-computed paths. An empty `hold` list short-circuits to no
 * findings, so a verify that never passes `--hold` keeps the previous cost
 * and result.
 *
 * An unknown `--hold` path throws the same usage error
 * `buildImportPlan` throws, including the skip when manifest resolution
 * already reported `missingSource`.
 */
export function checkHeldSchemaDrift(
  sourceRoot: string,
  targetRoot: string,
  {
    profile,
    hold = [],
    targetBaseRef,
  }: {
    profile?: string;
    hold?: readonly string[];
    targetBaseRef?: string;
  } = {},
): HeldSchemaDriftResult {
  const baseline =
    targetBaseRef === undefined && hold.length === 0
      ? undefined
      : resolveGitTargetBaseline(targetRoot, targetBaseRef);
  if (hold.length === 0) {
    return { findings: [], warning: null };
  }
  const resolved = resolveImportFiles(sourceRoot, profile);
  const holdSet = new Set(hold);
  if (resolved.missingSource.length === 0) {
    const knownTargets = new Set(resolved.files.map((file) => file.targetPath));
    const unknown = [...holdSet].filter((target) => !knownTargets.has(target));
    if (unknown.length > 0) {
      throw new Error(
        `unknown --hold path(s), not present in the resolved manifest for this --profile: ${unknown.join(', ')}`,
      );
    }
  }
  const changed = resolved.files.filter(
    (file) =>
      !holdSet.has(file.targetPath) &&
      isSchemaOrFixtureManifestPath(file.targetPath) &&
      manifestContentDiffers(sourceRoot, targetRoot, file, baseline),
  );
  if (changed.length === 0) {
    return { findings: [], warning: null };
  }
  const findings: HeldSchemaDriftFinding[] = [];
  const modules = listTargetScriptModules(targetRoot);
  const seen = new Set(modules.map((module) => module.path));
  for (const heldPath of holdSet) {
    if (seen.has(heldPath)) {
      continue;
    }
    const heldModule = readHeldModule(targetRoot, heldPath);
    if (heldModule !== null) {
      modules.push(heldModule);
      seen.add(heldPath);
    }
  }
  for (const module of modules) {
    if (!holdSet.has(module.path)) {
      continue;
    }
    for (const file of changed) {
      if (
        !moduleReferencesManifestPath(module.text, file.targetPath, module.path)
      ) {
        continue;
      }
      findings.push({
        schemaOrFixturePath: file.targetPath,
        heldModulePath: module.path,
      });
    }
  }
  findings.sort((left, right) => {
    if (left.schemaOrFixturePath !== right.schemaOrFixturePath) {
      return left.schemaOrFixturePath < right.schemaOrFixturePath ? -1 : 1;
    }
    if (left.heldModulePath === right.heldModulePath) {
      return 0;
    }
    return left.heldModulePath < right.heldModulePath ? -1 : 1;
  });
  return { findings, warning: formatHeldSchemaDriftWarning(findings) };
}

/** The combined wave-3 verify verdict for one target tree. */
export interface VerifyResult {
  manifestCompleteness: ManifestCompletenessResult;
  placeholderResidue: PlaceholderResidueResult;
  /** Blocking helper-load findings (#3238), vendored-node only. */
  helperLoad: HelperLoadResult;
  staleImportSignal: StaleImportSignalResult;
  /** Non-blocking package-pin advisory (#2987); never contributes to `blocking`. */
  packagePinWarning: PackagePinWarningResult;
  /** Non-blocking held schema/fixture drift advisory (#3215); never contributes to `blocking`. */
  heldSchemaDrift: HeldSchemaDriftResult;
  /** True when a blocking finding exists (manifest gap, placeholder residue, or a helper-load failure). */
  blocking: boolean;
}

/**
 * Run all six wave-3 check groups against one target tree. The
 * stale-import signal, the package-pin advisory, and the held-schema
 * drift advisory never contribute to `blocking` (see
 * `checkStaleImportSignal`, `checkPackagePinWarning`, and
 * `checkHeldSchemaDrift`); a manifest gap, placeholder residue, or a
 * helper-load failure can fail verify, matching the exit contract in
 * `runVerifyCli`. `hold` is the same repeatable `--hold` target-path
 * list `--import` accepts; an empty list leaves the drift advisory
 * with no findings.
 */
export function runVerify(
  sourceRoot: string,
  targetRoot: string,
  profile?: string,
  hold: readonly string[] = [],
  targetBaseRef?: string,
): VerifyResult {
  assertConfigNotHeld(hold);
  const manifestCompleteness = checkManifestCompleteness(
    sourceRoot,
    targetRoot,
    profile,
    hold,
  );
  // #3291: a second `resolveImportFiles` call, deliberately -- keeping
  // `checkManifestCompleteness`'s direct callers compatible when they omit
  // the new hold argument -- costs one extra manifest resolution per
  // `--verify` run rather than changing the placeholder-scope data flow.
  // `--verify` is not a hot loop, and the vendored-node profile's extra
  // helper-bundle walk this duplicates is a small, bounded read.
  const placeholderScanScope = resolvePlaceholderScanScope(
    resolveImportFiles(sourceRoot, profile).files,
  );
  const placeholderResidue = checkPlaceholderResidue(
    targetRoot,
    placeholderScanScope,
  );
  const helperLoad = checkHelperLoad(targetRoot, profile);
  const staleImportSignal = checkStaleImportSignal(targetRoot);
  const packagePinWarning = checkPackagePinWarning(targetRoot);
  const heldSchemaDrift = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    profile,
    hold,
    targetBaseRef,
  });
  const blocking =
    manifestCompleteness.missingSource.length > 0 ||
    manifestCompleteness.missingTarget.length > 0 ||
    placeholderResidue.residue.length > 0 ||
    helperLoad.failed.length > 0;
  return {
    manifestCompleteness,
    placeholderResidue,
    helperLoad,
    staleImportSignal,
    packagePinWarning,
    heldSchemaDrift,
    blocking,
  };
}

// --hear (#2281): the operator-facing hearing CLI. Wires the catalog
// loader (#2279) and the existing placeholder-derivation hooks
// (deriveMarkerPrefix, deriveInstallDepsCommand, deriveValidateCommands
// via resolvePlaceholderValues, collectHelperRuntimeEvidence) into
// three modes: --propose (read-only JSON), --apply --answers <file>
// (validate a flat id->value map, print a confirmed transcript), and a
// bare TTY wizard producing the same transcript shape. --hear never
// persists config or rewrites ONBOARDING.md.

/** Catalog item kinds the hearing transcript records an answer for. */
function isAnswerableHearingItem(item: HearingCatalogItem): boolean {
  return item.kind !== 'check';
}

/** One catalog item as rendered for --propose / the TTY wizard. */
interface HearCatalogItemView {
  id: string;
  step: HearingCatalogItem['step'];
  kind: HearingCatalogItem['kind'];
  prompt: string;
  explanation: string;
  options?: HearingCatalogItem['options'];
  /** The `isDefault` option's value, or null (no enum options). */
  documentedDefault: string | null;
  /** The matching resolvePlaceholderValues() candidate, only when its
   *  source is 'derived' (never an operator-supplied override). */
  derived: string | null;
}

/**
 * Runtime derivation hooks for `policy`-kind catalog items (#2271's
 * `development-branch` is the first). Distinct from `resolvePlaceholderValues`
 * above, which only ever derives the seven PLACEHOLDER substitution
 * values -- a policy item's `derivationHook` looks itself up here instead.
 */
const POLICY_DERIVATION_HOOKS: Record<
  string,
  (targetDir: string, readers: OnboardEvidenceReaders) => string | null
> = {
  deriveDevelopmentBranchCandidate,
};

function buildHearCatalogItemViews(
  items: readonly HearingCatalogItem[],
  targetDir: string,
  readers: OnboardEvidenceReaders = {},
): HearCatalogItemView[] {
  const resolution = resolvePlaceholderValues(targetDir, {}, readers);
  return items.map((item) => {
    const documentedDefault =
      item.options?.find((o) => o.isDefault)?.value ?? null;
    const resolved = resolution.values[item.id];
    const policyHook =
      item.kind === 'policy' && item.derivationHook !== undefined
        ? POLICY_DERIVATION_HOOKS[item.derivationHook]
        : undefined;
    const derived =
      resolved != null && resolved.source === 'derived'
        ? resolved.value
        : (policyHook?.(targetDir, readers) ?? null);
    const view: HearCatalogItemView = {
      id: item.id,
      step: item.step,
      kind: item.kind,
      prompt: item.prompt,
      explanation: item.explanation,
      documentedDefault,
      derived,
    };
    if (item.options) {
      view.options = item.options;
    }
    return view;
  });
}

function execSucceeds(command: string, execArgs: string[]): boolean {
  try {
    execFileSync(command, execArgs, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function safeExecOutput(command: string, execArgs: string[]): string | null {
  try {
    return execFileSync(command, execArgs, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

/** Derive the `gh --hostname` value from the target's git remote (#2279's gh-cli / git-remote-host catalog items). */
function deriveGitRemoteHost(targetDir: string): string | null {
  const remoteUrl = readGitRemoteUrl(targetDir);
  if (remoteUrl === null) {
    return null;
  }
  const scpMatch = remoteUrl.match(/^[\w.-]+@([\w.-]+):/);
  if (scpMatch) {
    return scpMatch[1] ?? null;
  }
  try {
    return new URL(remoteUrl).host || null;
  } catch {
    return null;
  }
}

interface HearGhCliEvidence {
  available: boolean;
  version: string | null;
  hostAuthenticated: boolean | null;
}

function collectGhCliEvidence(host: string | null): HearGhCliEvidence {
  const versionOutput = safeExecOutput('gh', ['--version']);
  const available = versionOutput !== null;
  const version = available ? (versionOutput.split('\n')[0] ?? null) : null;
  const hostAuthenticated =
    available && host !== null
      ? execSucceeds('gh', ['auth', 'status', '--hostname', host])
      : null;
  return { available, version, hostAuthenticated };
}

// Fenced-block utilities the distributed workflow instructions assume
// (idd-template/docs/onboarding/hearing-catalog.json's execution-environment
// item explanation) -- `sh`/`bash` themselves are checked separately below.
// `jq` is the item's own separately-called-out requirement for the
// instructions-only advisory-wait fallback (#2304 review).
const HEAR_REQUIRED_UTILITIES = [
  'grep',
  'sed',
  'mkdir',
  'dirname',
  'tr',
  'head',
  'sort',
  'curl',
  'jq',
] as const;

function isUtilityAvailable(shell: string, name: string): boolean {
  // `name` is always one of the fixed HEAR_REQUIRED_UTILITIES literals
  // above, never dash-prefixed or otherwise untrusted, so the `--`
  // end-of-options guard buys no real safety here -- and some /bin/sh
  // implementations treat `--` as the command_name argument to the
  // `command` builtin instead of an option terminator, which would
  // misreport every utility as missing (#2304 review).
  return execSucceeds(shell, ['-c', `command -v ${name}`]);
}

interface HearExecutionEnvironmentEvidence {
  shAvailable: boolean;
  bashAvailable: boolean;
  missingUtilities: string[];
}

function collectExecutionEnvironmentEvidence(): HearExecutionEnvironmentEvidence {
  const shAvailable = execSucceeds('sh', ['-c', 'true']);
  const bashAvailable = execSucceeds('bash', ['-c', 'true']);
  // Probe utilities through whichever POSIX-ish shell is actually
  // present -- the catalog item accepts either (#2304 review).
  const probeShell = shAvailable ? 'sh' : bashAvailable ? 'bash' : null;
  const missingUtilities = probeShell
    ? HEAR_REQUIRED_UTILITIES.filter(
        (name) => !isUtilityAvailable(probeShell, name),
      )
    : [...HEAR_REQUIRED_UTILITIES];
  return { shAvailable, bashAvailable, missingUtilities };
}

function isValidHearAnswerValue(
  item: HearingCatalogItem,
  value: string,
): boolean {
  if (value.length === 0) {
    return false;
  }
  if (item.options && item.options.length > 0) {
    return item.options.some((option) => option.value === value);
  }
  return true;
}

/** One confirmed `{id, value}` pair, matching the transcript schema's answers[] shape. */
interface HearAnswer {
  id: string;
  value: string;
}

interface HearAnswerValidation {
  valid: boolean;
  /** Offending ids: missing, unknown, or an invalid/out-of-enum value. */
  unresolved: string[];
  answers: HearAnswer[];
}

/**
 * Validate a flat `{catalogItemId: value}` map against the answerable
 * (non-`check`) catalog items: every answerable id must be present with
 * a value valid for that item (enum membership when `options` is set,
 * any non-empty string otherwise); any key outside the answerable id
 * set is unknown and also fails closed.
 */
function validateHearAnswers(
  items: readonly HearingCatalogItem[],
  answersMap: Record<string, unknown>,
): HearAnswerValidation {
  const answerable = items.filter(isAnswerableHearingItem);
  const answerableIds = new Set(answerable.map((item) => item.id));
  const unresolved = new Set<string>(
    Object.keys(answersMap).filter((key) => !answerableIds.has(key)),
  );
  const answers: HearAnswer[] = [];
  for (const item of answerable) {
    const raw = answersMap[item.id];
    // Trim to match the TTY wizard's own input handling, so a
    // whitespace-only answers-file value is treated the same as an
    // empty one instead of silently passing option-less validation.
    const value = typeof raw === 'string' ? raw.trim() : raw;
    if (typeof value !== 'string' || !isValidHearAnswerValue(item, value)) {
      unresolved.add(item.id);
      continue;
    }
    answers.push({ id: item.id, value });
  }
  return {
    valid: unresolved.size === 0,
    unresolved: [...unresolved].sort(),
    answers,
  };
}

/** Confirmed transcript document, matching schemas/onboarding-hearing-transcript.schema.json. */
function buildHearTranscript(answers: readonly HearAnswer[]): {
  version: string;
  confirmedAt: string;
  answers: readonly HearAnswer[];
} {
  return { version: '1.0.0', confirmedAt: new Date().toISOString(), answers };
}

function validateHearTranscriptShape(transcript: unknown): string[] {
  const schema = loadJson('schemas/onboarding-hearing-transcript.schema.json');
  return validate(transcript, schema);
}

/** Options accepted by {@link runHearWizard}, injectable for tests (mirrors force-handoff.mts's RunHandoffOptions). */
interface RunHearWizardOptions {
  isTTY?: boolean;
  prompt?: PromptFn;
  /** Injected evidence readers (#2271); tests use this to avoid real `gh`/`git` network calls. */
  readers?: OnboardEvidenceReaders;
}

export const HEAR_NON_TTY_ERROR =
  'operator interaction is required; run idd-onboard --hear in an interactive TTY, or use --hear --propose / --hear --apply';

/**
 * Bounds the TTY wizard's per-item retry loop: a non-interactive caller
 * (a scripted PromptFn, or a closed/EOF stdin under a spoofed isTTY) that
 * never supplies a valid answer must fail loudly instead of spinning
 * forever.
 */
const HEAR_WIZARD_MAX_ATTEMPTS_PER_ITEM = 5;

export async function runHearWizard(
  catalog: OnboardingHearingCatalog,
  targetDir: string,
  options: RunHearWizardOptions = {},
): Promise<HearAnswer[]> {
  const {
    isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY),
    prompt: promptFn,
    readers = {},
  } = options;
  if (!isTTY) {
    throw new Error(HEAR_NON_TTY_ERROR);
  }
  const ask = promptFn ?? makeReadlinePrompt();
  // #3346 review finding ("Close wizard prompt on all failure paths"):
  // pre-migration, this CLI's own main() called process.exit(2) on any
  // error, which forcibly tore the whole process (and with it, the
  // readline interface `ask` opened on stdin) down regardless of where
  // the wizard failed. Post-migration, main() returns an error outcome
  // through runHelperCli/applyHelperCliOutcomeWhenDisabled instead of
  // calling process.exit() itself, so a throw from buildHearCatalogItemViews
  // or any other step before the loop's own ask.close?.() calls now
  // leaves that readline interface open, hanging a real interactive
  // invocation instead of exiting -- the same regression already fixed
  // in force-handoff.mts's runHandoff. Wrap the whole body so
  // ask.close?.() always runs, on every exit path; the loop's own
  // existing ask.close?.() calls stay as an early release once no
  // further prompt is needed, and are harmless here since readline's
  // close() is idempotent.
  try {
    return await runHearWizardBody();
  } finally {
    ask.close?.();
  }

  async function runHearWizardBody(): Promise<HearAnswer[]> {
    const views = buildHearCatalogItemViews(
      catalog.items,
      targetDir,
      readers,
    ).filter((view) => view.kind !== 'check');
    const byId = new Map(catalog.items.map((item) => [item.id, item]));
    const answers: HearAnswer[] = [];
    for (const view of views) {
      const item = byId.get(view.id);
      if (!item) {
        continue;
      }
      const effectiveDefault = view.derived ?? view.documentedDefault;
      process.stdout.write(`\n${view.prompt}\n${view.explanation}\n`);
      if (view.options && view.options.length > 0) {
        process.stdout.write(
          `Options: ${view.options.map((option) => option.value).join(', ')}\n`,
        );
      }
      let value: string | null = null;
      for (
        let attempt = 0;
        value === null && attempt < HEAR_WIZARD_MAX_ATTEMPTS_PER_ITEM;
        attempt += 1
      ) {
        const suffix =
          effectiveDefault !== null ? ` [${effectiveDefault}]` : '';
        const raw = (await ask(`${view.id}${suffix}: `)).trim();
        const candidate =
          raw === '' && effectiveDefault !== null ? effectiveDefault : raw;
        if (isValidHearAnswerValue(item, candidate)) {
          value = candidate;
        } else {
          process.stdout.write('Invalid answer; please try again.\n');
        }
      }
      if (value === null) {
        ask.close?.();
        throw new Error(
          `no valid answer for ${view.id} after ${HEAR_WIZARD_MAX_ATTEMPTS_PER_ITEM} attempts`,
        );
      }
      answers.push({ id: view.id, value });
    }
    ask.close?.();
    return answers;
  }
}

function runHearProposeCli(
  catalog: OnboardingHearingCatalog,
  targetDir: string,
): HelperCliResult {
  const items = buildHearCatalogItemViews(catalog.items, targetDir);
  const gitRemoteHost = deriveGitRemoteHost(targetDir);
  const verdict = {
    protocolVersion: '1',
    mode: 'propose',
    target: targetDir,
    catalogVersion: catalog.version,
    items,
    stepZeroEvidence: {
      ghCli: collectGhCliEvidence(gitRemoteHost),
      gitRemoteHost,
      executionEnvironment: collectExecutionEnvironmentEvidence(),
    },
    helperRuntimeEvidence: collectHelperRuntimeEvidence(targetDir),
  };
  process.stdout.write(`${JSON.stringify(verdict, null, 2)}\n`);
  return 0;
}

function runHearApplyCli(
  catalog: OnboardingHearingCatalog,
  answersPath: string,
): HelperCliResult {
  const raw = readFileSync(resolve(answersPath), 'utf8');
  let answersMap: unknown;
  try {
    answersMap = JSON.parse(raw);
  } catch {
    throw markCliUsageError(
      new Error(`--answers file is not valid JSON: ${answersPath}`),
    );
  }
  if (
    typeof answersMap !== 'object' ||
    answersMap === null ||
    Array.isArray(answersMap)
  ) {
    throw markCliUsageError(
      new Error(
        '--answers file must be a JSON object mapping catalog item id to value',
      ),
    );
  }
  const result = validateHearAnswers(
    catalog.items,
    answersMap as Record<string, unknown>,
  );
  if (!result.valid) {
    process.stdout.write(
      `${JSON.stringify(
        {
          protocolVersion: '1',
          mode: 'apply',
          valid: false,
          unresolved: result.unresolved,
        },
        null,
        2,
      )}\n`,
    );
    return 1;
  }
  const transcript = buildHearTranscript(result.answers);
  const schemaErrors = validateHearTranscriptShape(transcript);
  if (schemaErrors.length > 0) {
    process.stdout.write(
      `${JSON.stringify(
        {
          protocolVersion: '1',
          mode: 'apply',
          valid: false,
          unresolved: schemaErrors,
        },
        null,
        2,
      )}\n`,
    );
    return 1;
  }
  // Print the transcript document itself (matching the interactive
  // --hear wizard's own output), not a wrapper -- the printed JSON must
  // validate against onboarding-hearing-transcript.schema.json directly
  // (#2304 review).
  process.stdout.write(`${JSON.stringify(transcript, null, 2)}\n`);
  return 0;
}

async function runHearCli(args: ParsedArgs): Promise<HelperCliResult> {
  const targetDir = resolveConfinedDirectory(
    args.target,
    '--target',
    args.allowRoots,
  );
  if (args.propose && args.apply) {
    throw markCliUsageError(
      new Error('--hear --propose and --hear --apply are mutually exclusive'),
    );
  }
  const catalog = loadOnboardingHearingCatalog();
  if (args.propose) {
    return runHearProposeCli(catalog, targetDir);
  }
  if (args.apply) {
    if (!args.answers) {
      throw markCliUsageError(
        new Error('--hear --apply requires --answers <file>'),
      );
    }
    return runHearApplyCli(catalog, args.answers);
  }
  const answers = await runHearWizard(catalog, targetDir);
  const transcript = buildHearTranscript(answers);
  const schemaErrors = validateHearTranscriptShape(transcript);
  if (schemaErrors.length > 0) {
    throw new Error(
      `generated transcript failed schema validation: ${schemaErrors.join('; ')}`,
    );
  }
  process.stdout.write(`${JSON.stringify(transcript, null, 2)}\n`);
  return 0;
}

/** Confirmed transcript document shape consumed by --from-transcript / --record-policy. */
interface HearTranscriptDocument {
  version: string;
  confirmedAt?: string;
  answers: readonly HearAnswer[];
}

/**
 * Read, parse, and schema-validate a confirmed hearing transcript file
 * (the output of `--hear --apply` or the interactive wizard). Throws
 * only on unparseable JSON (a usage error, exit 2, matching `--hear
 * --apply`'s own file-reading check); a schema mismatch is returned as
 * `errors` instead, so the caller can print the same
 * `{valid:false, unresolved}` shape `--hear --apply` prints and exit 1
 * -- "reject a transcript that fails the transcript schema... (exit 1,
 * no writes)" per #2282.
 */
function readAndValidateTranscript(path: string):
  | { transcript: HearTranscriptDocument; errors: readonly [] }
  | {
      transcript: null;
      errors: readonly string[];
    } {
  const raw = readFileSync(resolve(path), 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`transcript file is not valid JSON: ${path}`);
  }
  const schemaErrors = validateHearTranscriptShape(parsed);
  if (schemaErrors.length > 0) {
    return { transcript: null, errors: schemaErrors };
  }
  return { transcript: parsed as HearTranscriptDocument, errors: [] };
}

/**
 * Map a confirmed transcript's answers onto `resolvePlaceholderValues`
 * overrides, using each catalog item's `mapsToPlaceholder` field. An
 * answer for an item with no `mapsToPlaceholder` (a policy or check
 * item) is not a placeholder override and is ignored here.
 */
function buildTranscriptPlaceholderOverrides(
  catalog: OnboardingHearingCatalog,
  transcript: HearTranscriptDocument,
): PlaceholderOverrides {
  const byId = new Map(catalog.items.map((item) => [item.id, item]));
  const overrides: PlaceholderOverrides = {};
  for (const answer of transcript.answers) {
    const placeholderName = byId.get(answer.id)?.mapsToPlaceholder;
    if (placeholderName !== undefined) {
      overrides[placeholderName] = answer.value;
    }
  }
  return overrides;
}

/**
 * Catalog item ids whose confirmed answer is a meta-choice about
 * whether to override the distributed default, not the override value
 * itself -- `claimTiming` needs an ISO-duration pair
 * (`staleAge`/`heartbeatInterval`) and `labels` needs actual label-name
 * strings, neither derivable from `distributed-defaults` /
 * `repository-override` / `custom-taxonomy` alone. `--record-policy`
 * surfaces these in the filled Markdown template but never invents a
 * config value for them (see #2282 B2 plan).
 */
const RECORD_POLICY_NO_LITERAL_CONFIG_IDS = new Set([
  'claim-timing',
  'idd-label-names',
]);

/**
 * Sentinel patch value meaning "remove this key from the merged config"
 * rather than "set it to this value". Used when a confirmed transcript
 * answer reconfirms a distributed default that has no on-the-wire
 * representation of its own (an absent key already means default) --
 * without this, reconfirming the default would silently leave a stale
 * non-default value from a prior run in place (#2282 review follow-up).
 */
const DELETE_CONFIG_KEY = Symbol('idd-record-policy-delete-config-key');

/**
 * Translate one confirmed hearing answer into a `.github/idd/config.json`
 * patch entry (a dotted key path plus the value to write, where the value
 * may be {@link DELETE_CONFIG_KEY}), or `null` when the item is docs-only
 * or has no literal config value (see
 * {@link RECORD_POLICY_NO_LITERAL_CONFIG_IDS}). The two items whose
 * "distributed default" answer has no positive on-the-wire representation
 * (`helper-runtime-profile`'s `instructions-only`,
 * `issue-author-approval-gate`'s `enabled-by-default`) delete their key
 * instead, so reconfirming the default clears a stale override from a
 * prior run rather than preserving it. Every other mapped item's
 * confirmed value is written verbatim, including when it happens to
 * equal that item's own documented default.
 */
function translateRecordPolicyAnswer(
  item: HearingCatalogItem,
  value: string,
): { path: readonly string[]; value: unknown } | null {
  if (!item.mapsToConfig || RECORD_POLICY_NO_LITERAL_CONFIG_IDS.has(item.id)) {
    return null;
  }
  if (item.id === 'helper-runtime-profile' && value === 'instructions-only') {
    // The whole `helperRuntime` key defaults to the instructions-only
    // fallback when absent (schema); delete it rather than writing the
    // value literally, clearing any stale non-default profile.
    return { path: ['helperRuntime'], value: DELETE_CONFIG_KEY };
  }
  if (item.id === 'issue-author-approval-gate') {
    if (value === 'enabled-by-default') {
      // Schema default (omitted or `false`) already keeps the gate on;
      // delete a stale `true` opt-out rather than preserving it.
      return {
        path: ['skipIssueAuthorApprovalGate'],
        value: DELETE_CONFIG_KEY,
      };
    }
    return { path: ['skipIssueAuthorApprovalGate'], value: true };
  }
  const path = item.mapsToConfig
    .split('/')
    .filter((segment) => segment.length > 0);
  return { path, value };
}

/** Set a value at a nested key path, creating intermediate objects as needed. */
function setNestedValue(
  target: Record<string, unknown>,
  path: readonly string[],
  value: unknown,
): void {
  let cursor = target;
  for (let depth = 0; depth < path.length - 1; depth += 1) {
    const key = path[depth];
    const next = cursor[key];
    if (typeof next !== 'object' || next === null || Array.isArray(next)) {
      cursor[key] = {};
    }
    cursor = cursor[key] as Record<string, unknown>;
  }
  cursor[path[path.length - 1]] = value;
}

/**
 * Recursively merge `patch` into `target`, preserving sibling keys in
 * any nested object both sides declare (e.g. merging `ciWait.rerunPolicy`
 * must not discard an existing `ciWait.runningTimeout`). Scalars and
 * arrays in `patch` overwrite `target` outright. A {@link DELETE_CONFIG_KEY}
 * patch value removes that key from the result instead of setting it.
 */
function deepMergeConfigPatch(
  target: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...target };
  for (const [key, value] of Object.entries(patch)) {
    if (value === DELETE_CONFIG_KEY) {
      delete result[key];
      continue;
    }
    const existing = result[key];
    if (
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value) &&
      typeof existing === 'object' &&
      existing !== null &&
      !Array.isArray(existing)
    ) {
      result[key] = deepMergeConfigPatch(
        existing as Record<string, unknown>,
        value as Record<string, unknown>,
      );
    } else {
      result[key] = value;
    }
  }
  return result;
}

/**
 * Render a config patch for the JSON verdict: a {@link DELETE_CONFIG_KEY}
 * sentinel isn't itself meaningful JSON, so it renders as an explicit
 * marker string instead of silently vanishing (a bare `Symbol` value is
 * dropped by `JSON.stringify`).
 */
function renderPatchForVerdict(
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const rendered: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    rendered[key] =
      value === DELETE_CONFIG_KEY
        ? '(reset to distributed default: key removed)'
        : value;
  }
  return rendered;
}

/** One row of the filled policy-decisions Markdown template. */
interface RecordPolicyDocRow {
  id: string;
  heading: string;
  label: string;
  /**
   * Override the default `**label**: `value`` line with a structured
   * bullet body for a row whose template section
   * (`idd-template/docs/onboarding/policy-decisions.md`) documents more
   * sub-fields than the hearing catalog item actually confirms.
   */
  renderBody?: (value: string) => string;
}

/** Distributed-default sub-values the hearing catalog does not itself elicit. */
const CLAIM_TIMING_DEFAULTS = {
  staleAge: '24 h',
  heartbeatInterval: '12 h',
} as const;
const CI_WAIT_DEFAULTS = {
  runningTimeout: '`PT30M` / 30 min',
  generationTimeout: '`PT10M` / 10 min',
} as const;

/**
 * Catalog-item-id-ordered rows for the filled Markdown template,
 * mirroring `idd-template/docs/onboarding/policy-decisions.md`'s
 * "Recording the selected policies" example structure. Only items the
 * hearing catalog can actually answer (policy-kind items) are listed;
 * the three Step 0 `check`-kind items are evidence, not a policy
 * decision, and are not part of this template.
 */
const RECORD_POLICY_DOC_ROWS: readonly RecordPolicyDocRow[] = [
  { id: 'development-branch', heading: 'Development Branch', label: 'Branch' },
  { id: 'merge-policy', heading: 'Merge Policy', label: 'Policy' },
  { id: 'review-policy', heading: 'PR Review Policy', label: 'Profile' },
  {
    id: 'thread-resolution-policy',
    heading: 'Review-Thread Resolution Policy',
    label: 'Policy',
  },
  {
    id: 'critique-loop-profile',
    heading: 'Critique-Loop Profile',
    label: 'Profile',
  },
  { id: 'credential-scope', heading: 'Credential Scope', label: 'Scope' },
  {
    id: 'claim-timing',
    heading: 'Claim Timing',
    label: 'Selection',
    // The catalog item confirms only the defaults-vs-override meta
    // choice, not override sub-values, so the distributed constants
    // are rendered as the known baseline and an override is flagged
    // as needing manual recording rather than invented.
    renderBody: (value) =>
      value === 'distributed-defaults'
        ? [
            `- **claim-stale-age**: ${CLAIM_TIMING_DEFAULTS.staleAge} (distributed default)`,
            `- **claim-heartbeat-interval**: ${CLAIM_TIMING_DEFAULTS.heartbeatInterval} (distributed default)`,
          ].join('\n')
        : `**Selection**: \`${value}\` (override values not captured by this hearing item -- record them manually)`,
  },
  {
    id: 'ci-wait-policy',
    heading: 'CI Wait Policy',
    label: 'Rerun policy',
    // Only rerunPolicy is a confirmed answer here; the running/generation
    // timeouts are the distributed constants, not something this catalog
    // item elicits, so they are labeled as unconfirmed defaults.
    renderBody: (value) =>
      [
        `- **running timeout**: ${CI_WAIT_DEFAULTS.runningTimeout} (distributed default, not confirmed by this hearing item)`,
        `- **generation timeout**: ${CI_WAIT_DEFAULTS.generationTimeout} (distributed default, not confirmed by this hearing item)`,
        `- **rerun policy**: \`${value}\``,
      ].join('\n'),
  },
  {
    id: 'issue-author-approval-gate',
    heading: 'Issue-Author Approval Gate',
    label: 'Selection',
  },
  {
    id: 'maintainer-approval-actor-policy',
    heading: 'Maintainer Approval Actor Policy',
    label: 'Policy',
  },
  {
    id: 'issue-authoring-companion',
    heading: 'Issue-Authoring Companion',
    label: 'Status',
  },
  {
    id: 'helper-runtime-profile',
    heading: 'Helper Runtime Profile',
    label: 'Profile',
  },
  { id: 'idd-label-names', heading: 'IDD Label Names', label: 'Selection' },
  {
    id: 'up-to-date-head-ruleset',
    heading: 'Up-to-Date-Head Ruleset',
    label: 'Policy',
  },
  {
    id: 'bootstrap-execution-mode',
    heading: 'Bootstrap Execution Mode',
    label: 'Mode',
  },
];

/**
 * Word-wrap a single rendered policy-doc line to at most `width` columns
 * (#3227's `MD013` fix). A leading `- ` list marker (used by the
 * `claim-timing` / `ci-wait-policy` bullet rows) is kept only on the
 * first physical line, and every wrapped continuation line is indented
 * to align under the item's own text so it stays a lazy continuation of
 * the same CommonMark list item rather than starting a new block. Wraps
 * only at word boundaries -- matching this repository's own
 * inline-code-span-wrap convention -- so a single token longer than
 * `width` on its own (an unusually long `development-branch` name, for
 * example) is still emitted whole rather than force-cut. Ported locally
 * from `token-cost-report.mts`'s module-private `wrapProse` rather than
 * exported and shared, per this issue's own out-of-scope note against a
 * general-purpose Markdown-wrapping utility.
 *
 * Groups the line into **units** on a bare single space only (never a
 * bare `' '`.split that would collapse a multi-space run): a run of two
 * or more spaces glues its neighboring words into one indivisible unit
 * instead of being treated as a break point. A recorded freeform value
 * (e.g. `credential-scope`, rendered inside an inline code span) can
 * contain internal multiple spaces, and silently collapsing them to one
 * space would change the recorded content rather than only inserting
 * line breaks -- a real defect Copilot review caught (#3227 review),
 * not merely a cosmetic one, since the issue's own acceptance criteria
 * requires existing content to remain unchanged after wrapping. A lone
 * space is always content-neutral to swap for a line break (CommonMark
 * renders a line ending inside a code span as one space too), so
 * ordinary single-spaced content wraps exactly as it did before this
 * grouping step existed. Wrapping the resulting units is then the same
 * greedy pass as any plain word-wrap: a multi-space-glued unit is
 * wider than a normal word, so it can trip the same pre-existing
 * single-long-token exception below (still never force-cut), but the
 * greedy pass still breaks *before* it whenever that keeps the
 * preceding line within `width` -- unlike naively gluing it onto
 * whatever was already accumulated, which could carry needless
 * overflow forward (#3227 review round 2).
 */
function wrapPolicyDocLine(line: string, width = 80): string {
  if (line.length <= width) {
    return line;
  }
  const marker = /^-\s+/.exec(line)?.[0] ?? '';
  const continuationIndent = ' '.repeat(marker.length);
  const units: string[] = [];
  let unit = '';
  for (const token of line.slice(marker.length).split(/(\s+)/)) {
    if (token === '') {
      continue;
    }
    if (token === ' ') {
      if (unit !== '') {
        units.push(unit);
        unit = '';
      }
    } else {
      // Ordinary text, or a 2+ space run: both stay glued into the
      // current unit, since only a lone space is a break point.
      unit += token;
    }
  }
  if (unit !== '') {
    units.push(unit);
  }
  const wrapped: string[] = [];
  let current = '';
  for (const word of units) {
    const prefixLength =
      wrapped.length === 0 ? marker.length : continuationIndent.length;
    const candidate = current.length === 0 ? word : `${current} ${word}`;
    if (prefixLength + candidate.length > width && current.length > 0) {
      wrapped.push(
        `${wrapped.length === 0 ? marker : continuationIndent}${current}`,
      );
      current = word;
    } else {
      current = candidate;
    }
  }
  if (current.length > 0) {
    wrapped.push(
      `${wrapped.length === 0 ? marker : continuationIndent}${current}`,
    );
  }
  return wrapped.join('\n');
}

/**
 * Render the filled `## IDD Policy Configuration` Markdown document from
 * a confirmed transcript's answers, following the structure shown in
 * `idd-template/docs/onboarding/policy-decisions.md`'s
 * "Recording the selected policies" section. An item with no confirmed
 * answer is omitted rather than printed with a placeholder value. The
 * issue-mediated bootstrap option can override the companion row without
 * changing the transcript or config patch.
 *
 * The document opens with a distinct `#` title (#3227) so the standalone
 * file `--write-policy-doc` writes satisfies `MD041`/first-line-heading
 * -- added above the original `## IDD Policy Configuration` heading
 * rather than promoting it, so that heading's own text is unchanged.
 * Every row's rendered body is then wrapped at 80 columns
 * (`wrapPolicyDocLine`) to satisfy `MD013`; this is a no-op for the
 * already-short enum-valued rows and only actually wraps a long
 * freeform answer (`credential-scope`, `development-branch`) or the
 * fixed `ci-wait-policy` bullet text.
 */
function buildFilledPolicyDocument(
  answers: readonly HearAnswer[],
  options: { readonly issueMediated?: boolean } = {},
): string {
  const valueById = new Map(answers.map((answer) => [answer.id, answer.value]));
  const sections = RECORD_POLICY_DOC_ROWS.filter((row) =>
    valueById.has(row.id),
  ).map((row) => {
    const transcriptValue = valueById.get(row.id) as string;
    const value =
      row.id === 'issue-authoring-companion'
        ? options.issueMediated
          ? 'not installed'
          : normalizeCompanionStatusDisplay(transcriptValue)
        : transcriptValue;
    const rawBody = row.renderBody
      ? row.renderBody(value)
      : `**${row.label}**: \`${value}\``;
    const body = rawBody
      .split('\n')
      .map((line) => wrapPolicyDocLine(line))
      .join('\n');
    return `### ${row.heading}\n\n${body}`;
  });
  return [
    '# IDD Policy Configuration Record',
    '',
    '## IDD Policy Configuration',
    '',
    'This repository uses the following IDD policies:',
    '',
    sections.join('\n\n'),
  ].join('\n');
}

/**
 * Map the `issue-authoring-companion` catalog's enum value
 * (`hearing-catalog.json`'s `not-installed` / `installed` options) to the
 * documented display form the rest of the template ecosystem uses
 * (`{installed | not installed}` in `policy-decisions.md`,
 * `issue-mediated-bootstrap.md`, and `--issue-mediated`'s own override
 * above). Only `not-installed` has a differing display form; `installed`
 * is already identical either way (#3292).
 */
function normalizeCompanionStatusDisplay(value: string): string {
  return value === 'not-installed' ? 'not installed' : value;
}

/**
 * HTML-comment marker naming the generator, so a re-run can recognize its
 * own prior output (see {@link buildPolicyDocWithSentinel}). Not a secret
 * or a security boundary by itself -- only the accompanying content hash
 * proves the body is unedited.
 */
const POLICY_DOC_SENTINEL_TAG = 'idd-onboard-generated-policy-document';

/** The literal text preceding the sentinel's hex digest, used by both render and parse. */
const POLICY_DOC_SENTINEL_MARKER = `\n\n<!-- ${POLICY_DOC_SENTINEL_TAG}\nsha256: `;

/**
 * Append a trailing sentinel to `body` (the rendered
 * {@link buildFilledPolicyDocument} output) before it is written to
 * `--write-policy-doc`'s destination (#3292): an HTML comment naming the
 * generator and carrying a SHA-256 of `body` on its own line, so every
 * sentinel line stays well inside `MD013`'s 80-column limit. Placed after
 * a blank line at the very end of the document -- never at the top --
 * so it cannot interfere with #3227's first-line `# IDD Policy
 * Configuration Record` heading. `body` itself (the return value of
 * `buildFilledPolicyDocument`) is never mutated; only the file this
 * function's result is written to carries the sentinel -- the JSON
 * verdict's `policyDocument` field stays sentinel-free.
 */
function buildPolicyDocWithSentinel(body: string): string {
  const hash = createHash('sha256').update(body).digest('hex');
  return `${body}${POLICY_DOC_SENTINEL_MARKER}${hash}\n-->\n`;
}

/**
 * Parse a previously written {@link buildPolicyDocWithSentinel} document
 * back into its pre-sentinel `body` and the hex digest the sentinel
 * carries, or `null` when no well-formed sentinel is found at the end of
 * `content` (absent, truncated, or followed by anything other than the
 * closing `-->` and an optional trailing newline). Uses the *last*
 * occurrence of the marker so a coincidental match earlier in `content`
 * (never expected in practice — the rendered template does not contain
 * this literal text) cannot be mistaken for the real, trailing sentinel.
 */
function parsePolicyDocSentinel(
  content: string,
): { body: string; hash: string } | null {
  const markerIndex = content.lastIndexOf(POLICY_DOC_SENTINEL_MARKER);
  if (markerIndex === -1) {
    return null;
  }
  const afterMarker = content.slice(
    markerIndex + POLICY_DOC_SENTINEL_MARKER.length,
  );
  const match = /^([0-9a-f]{64})\n-->\n?$/.exec(afterMarker);
  if (!match) {
    return null;
  }
  return { body: content.slice(0, markerIndex), hash: match[1] };
}

/**
 * Whether `content` is exactly this generator's own, unedited prior
 * output: it carries a well-formed {@link parsePolicyDocSentinel} sentinel
 * whose embedded hash matches a fresh SHA-256 of its own preceding body.
 * A hand-edited former generated document (body changed without touching
 * or recomputing the sentinel) or a file this generator never wrote both
 * return `false` here -- the anti-clobber check
 * ({@link assertPolicyDocNotClobbered}) refuses to overwrite either
 * without `--force` (#3292).
 */
function isUneditedGeneratedPolicyDoc(content: string): boolean {
  const parsed = parsePolicyDocSentinel(content);
  return (
    parsed !== null &&
    createHash('sha256').update(parsed.body).digest('hex') === parsed.hash
  );
}

/**
 * Resolve and validate `--write-policy-doc`'s raw argument as a write
 * destination confined to `targetDir` (#3292). `rawPath` is resolved
 * against the current working directory exactly as the write itself
 * already did (documented in `ONBOARDING.md`'s Step 5 -- a relative path
 * is not rooted at `--target`), then the result must land inside
 * `targetDir` itself: a path resolving outside it (an absolute path
 * elsewhere, or enough `..` segments to escape) is refused before any
 * write, rather than silently writing there. `assertSafePlainFileDestination`
 * then applies the same ancestor/leaf checks
 * `assertSafeGuardWorkflowDestination` uses for the guard-workflow write
 * (no symlinked or otherwise non-directory ancestor below `targetDir`,
 * and a leaf that is either absent or a plain file) -- reused rather than
 * duplicated, per this issue's own proposed change. Every violation here
 * is a usage error (thrown, exit `2`), matching `resolveConfinedDirectory`'s
 * own convention for `--target`/`--source`/`--allow-root`.
 */
function resolvePolicyDocDestination(
  targetDir: string,
  rawPath: string,
): string {
  const absolute = resolve(rawPath);
  const relativeToTarget = relative(targetDir, absolute);
  if (
    relativeToTarget === '' ||
    relativeToTarget === '..' ||
    relativeToTarget.startsWith(`..${sep}`) ||
    isAbsolute(relativeToTarget)
  ) {
    throw new Error(
      `--write-policy-doc must resolve inside --target, not outside it: ${rawPath}`,
    );
  }
  assertSafePlainFileDestination(
    targetDir,
    relativeToTarget.split(sep).join('/'),
  );
  return absolute;
}

/**
 * Fail closed (throw, usage error, exit `2`) when writing `content` to
 * `absolutePath` would silently destroy content this generator did not
 * itself produce (#3292): an absent destination is always safe (first
 * write); an existing plain file is safe to overwrite only when it is
 * already this generator's own unedited output
 * ({@link isUneditedGeneratedPolicyDoc}) or `force` was passed. A
 * non-plain-file leaf (a symlink, a directory) is never reachable here --
 * `resolvePolicyDocDestination`'s own `assertSafePlainFileDestination`
 * call already refused it earlier, and unlike this content check,
 * `force` cannot override that one (matching `--import`'s own
 * non-file-collision convention). A non-`ENOENT` read failure (for
 * example `EACCES` on an existing-but-unreadable file) is never treated
 * as "absent" either -- silently doing so would let this process
 * overwrite content it never actually verified was safe to overwrite
 * (#3292 review, Copilot).
 */
function assertPolicyDocNotClobbered(
  absolutePath: string,
  force: boolean,
): void {
  if (force) {
    return;
  }
  let existing: string | null;
  try {
    existing = readFileSync(absolutePath, 'utf8');
  } catch (error) {
    if (!isEnoent(error)) {
      throw new Error(
        `refusing to write ${absolutePath}: could not read the existing destination to verify it is safe to overwrite (${
          error instanceof Error ? error.message : String(error)
        })`,
      );
    }
    existing = null;
  }
  if (existing === null || isUneditedGeneratedPolicyDoc(existing)) {
    return;
  }
  throw new Error(
    `refusing to overwrite ${absolutePath}: it already exists and is not ` +
      'an unedited idd-onboard --record-policy generated document -- pass ' +
      '--force to overwrite it anyway, or choose a different --write-policy-doc path',
  );
}

/**
 * Whether `pathA` and `pathB` -- both already confirmed to exist and be
 * plain files by the caller -- denote the same underlying file, by
 * comparing device/inode identity rather than a literal string or
 * `realpathSync` comparison (#3292 review, Copilot, two rounds):
 * `realpathSync` alone still misses a hard link, since a hard link is a
 * second directory entry pointing at the same inode with no symlink for
 * `realpathSync` to resolve through -- it has its own fully-canonical
 * path, distinct from the original's. Comparing `lstatSync(...).dev`/
 * `.ino` instead catches both that case and the earlier
 * case-insensitive-filesystem alias (`.github/idd/CONFIG.JSON` and
 * `.github/idd/config.json` on Windows/macOS share one directory entry,
 * hence one inode) with a single mechanism -- the identity test Node's
 * own `fs.Stats` documentation recommends for this exact purpose.
 * Returns `false` on any `lstatSync` failure (for example one path no
 * longer exists by the time this runs) rather than throwing here -- the
 * caller's own ancestor/leaf checks are the authoritative existence
 * guard; this helper only decides sameness for two paths already known
 * to exist.
 */
function isSameExistingFile(pathA: string, pathB: string): boolean {
  try {
    const statA = lstatSync(pathA);
    const statB = lstatSync(pathB);
    return statA.dev === statB.dev && statA.ino === statB.ino;
  } catch {
    return false;
  }
}

/**
 * #3346: `runRecordPolicyCli` is exported and directly imported (in-process,
 * not subprocess) by `tests/idd-onboard.test.mts`, which stubs
 * `process.exit` itself and asserts it is called with a specific code --
 * so this function's own `process.exit(N)` calls stay literal calls (never
 * converted to `return`, unlike every other CLI-mode function in this
 * file). Since `process.exit()` never returns to `runHelperCli`'s own
 * outcome handling, this writes the envelope manually first, matching
 * `audit-pr-cleanup.mts`'s established `fail(message, error?)` pattern.
 */
function exitRecordPolicy(exitCode: number, kind: IddHelperErrorKind): never {
  // Uses the exported writeStderrSync (a raw synchronous fd write), not
  // process.stderr.write: process.exit() right below can truncate a
  // still-pending asynchronous stdio write (#3346 review finding), the
  // same hazard runHelperCli's own crash path already guards against.
  if (isHelperErrorEnvelopeEnabled()) {
    writeStderrSync(
      `${JSON.stringify(
        buildHelperErrorEnvelope('idd-onboard', exitCode, {
          kind,
          message: `idd-onboard exited with code ${exitCode}`,
          httpStatus: null,
        }),
      )}\n`,
    );
  }
  process.exit(exitCode);
}

/**
 * Exported (not just called from the CLI dispatcher below) so the
 * `readers` parameter is a genuine injection point unit tests can reach
 * directly, matching {@link OnboardEvidenceReaders.readRemoteBranchExists}'s
 * own doc comment (#2271 review).
 */
export function runRecordPolicyCli(
  args: ParsedArgs,
  readers: OnboardEvidenceReaders = {},
): void {
  if (!args.transcript) {
    throw markCliUsageError(
      new Error('--record-policy requires --transcript <file>'),
    );
  }
  const targetDir = resolveConfinedDirectory(
    args.target,
    '--target',
    args.allowRoots,
  );
  const configPath = join(targetDir, '.github', 'idd', 'config.json');
  // #3292: the same ancestor/leaf guard the --write-policy-doc destination
  // uses below, applied to .github/idd/config.json itself before this
  // function reads or writes it -- a symlinked ancestor or a symlinked
  // config.json leaf pointing outside --target must never be silently
  // followed by either the read further down or the --apply write.
  assertSafePlainFileDestination(targetDir, '.github/idd/config.json');
  if (!existsSync(configPath)) {
    throw new Error(
      `--record-policy is post-import only; missing ${configPath}`,
    );
  }
  const result = readAndValidateTranscript(args.transcript);
  if (result.transcript === null) {
    // Matches --hear --apply's own schema-failure shape and exit code.
    // --dry-run always wins over --apply here too, matching the success
    // path's canWrite convention below.
    process.stdout.write(
      `${JSON.stringify(
        {
          protocolVersion: '1',
          mode: args.apply && !args.dryRun ? 'apply' : 'dry-run',
          valid: false,
          unresolved: result.errors,
        },
        null,
        2,
      )}\n`,
    );
    exitRecordPolicy(1, 'gate');
  }
  const transcript = result.transcript;
  const catalog = loadOnboardingHearingCatalog();
  const byId = new Map(catalog.items.map((item) => [item.id, item]));
  const patch: Record<string, unknown> = {};
  for (const answer of transcript.answers) {
    const item = byId.get(answer.id);
    if (!item) {
      continue;
    }
    const translated = translateRecordPolicyAnswer(item, answer.value);
    if (translated) {
      setNestedValue(patch, translated.path, translated.value);
    }
  }
  // #2271: verify developmentBranch before recording rather than creating
  // the branch or silently falling back to another one.
  if (typeof patch.developmentBranch === 'string') {
    const developmentBranch = patch.developmentBranch;
    // Shape first (inspectDevelopmentBranch -- the one real non-test call
    // site its own doc comment describes, #2271 review): a malformed
    // value (whitespace, a `refs/heads/` prefix) gets its own specific
    // reason instead of a misleading "not found on remote" message, and
    // never reaches the git ls-remote call below at all.
    const inspection = inspectDevelopmentBranch({ developmentBranch });
    // Only a non-string/whitespace/refs-heads-prefixed value reaches
    // 'invalid' here -- translateRecordPolicyAnswer already produced a
    // plain string from the transcript, so 'absent' cannot occur.
    if (inspection.status === 'invalid') {
      process.stdout.write(
        `${JSON.stringify(
          {
            protocolVersion: '1',
            mode: args.apply && !args.dryRun ? 'apply' : 'dry-run',
            valid: false,
            unresolved: [`development-branch: ${inspection.reason}`],
          },
          null,
          2,
        )}\n`,
      );
      exitRecordPolicy(1, 'gate');
    }
    // Local-git-only (`git ls-remote`, or the injected reader in tests),
    // so this needs no GitHub CLI auth, only the `origin` remote --import
    // already requires.
    const remoteBranchExists =
      readers.readRemoteBranchExists ?? checkGitRemoteBranchExists;
    if (!remoteBranchExists(targetDir, developmentBranch)) {
      process.stdout.write(
        `${JSON.stringify(
          {
            protocolVersion: '1',
            mode: args.apply && !args.dryRun ? 'apply' : 'dry-run',
            valid: false,
            unresolved: [
              `development-branch: "${developmentBranch}" was not found on the configured origin remote`,
            ],
          },
          null,
          2,
        )}\n`,
      );
      exitRecordPolicy(1, 'gate');
    }
  }
  // A syntactically valid config.json can still parse to a non-object root
  // (`null`, a number, a bare string, an array); deepMergeConfigPatch would
  // silently spread that into `{}` (or an index-keyed object for an array)
  // and --apply would overwrite the file with the patch alone, losing the
  // original document. Same guard convention as readExistingCommandsTable.
  const parsedConfig: unknown = JSON.parse(readFileSync(configPath, 'utf8'));
  if (
    typeof parsedConfig !== 'object' ||
    parsedConfig === null ||
    Array.isArray(parsedConfig)
  ) {
    throw new Error(`--record-policy requires a JSON object at ${configPath}`);
  }
  const existingConfig = parsedConfig as Record<string, unknown>;
  const mergedConfig = deepMergeConfigPatch(existingConfig, patch);
  // Validate only the sections this patch touched (#1359 pattern via
  // validateConfigSection), never the whole document: --record-policy
  // runs post-import, pre-substitute, so the "pristine imported"
  // config.json still carries unresolved double-brace placeholder
  // tokens in required fields like markerPrefix -- a whole-document
  // validate would reject every real invocation.
  const schema = loadJson('schemas/policy.schema.json');
  const schemaErrors = Object.keys(patch).flatMap((key) =>
    validateConfigSection(mergedConfig, schema, key),
  );
  if (schemaErrors.length > 0) {
    throw new Error(
      `config.json patch failed schema validation: ${schemaErrors.join('; ')}`,
    );
  }
  const policyDocument = buildFilledPolicyDocument(transcript.answers, {
    issueMediated: args.issueMediated,
  });
  // --dry-run always wins over --apply, matching runImportCli's convention.
  const canWrite = args.apply && !args.dryRun;
  // #3292: resolve and validate the --write-policy-doc destination (and
  // refuse an unsafe/clobbering one) before either write below, so a
  // refusal here never leaves config.json written while the doc write is
  // skipped -- the ordering the issue's own proposed change requires.
  let policyDocDestination: string | null = null;
  if (canWrite && args.writePolicyDoc) {
    policyDocDestination = resolvePolicyDocDestination(
      targetDir,
      args.writePolicyDoc,
    );
    // #3292 review (Copilot): reject a --write-policy-doc destination
    // that resolves to .github/idd/config.json itself, unconditionally
    // -- --force must never permit this. Without this check, --force
    // would pass assertPolicyDocNotClobbered's content guard (it
    // short-circuits before even reading the file), then the Markdown
    // document write below would immediately overwrite the config
    // write that already landed on the very same path, leaving the
    // required config.json invalid. The literal-string check catches
    // the common identical-path case cheaply; isSameExistingFile also
    // catches a case-insensitive-filesystem alias (#3292 review round
    // 2, Copilot) that differs as a string but denotes the same file.
    if (
      policyDocDestination === resolve(configPath) ||
      isSameExistingFile(policyDocDestination, configPath)
    ) {
      throw new Error(
        `--write-policy-doc must not resolve to .github/idd/config.json itself: ${args.writePolicyDoc}`,
      );
    }
    assertPolicyDocNotClobbered(policyDocDestination, args.force);
    // Create a missing parent directory before either write below (#3292
    // review, CodeRabbit): the ancestor check inside
    // resolvePolicyDocDestination only refuses a non-directory ancestor,
    // by design leaving a genuinely absent one for this recursive
    // mkdirSync to create -- matching applyUntrustedLabelerGuardPlan's
    // own mkdirSync-then-write convention. Doing this before the
    // config.json write keeps a missing-directory failure from landing
    // config.json first and then failing the doc write on the very next
    // line, which is exactly the half-applied --apply the ordering
    // requirement above exists to prevent.
    mkdirSync(dirname(policyDocDestination), { recursive: true });
  }
  if (canWrite) {
    // #3292 review (Copilot): re-run the ancestor/leaf confinement
    // check immediately before each write below, narrowing the gap
    // between it and the earlier check to a single-statement TOCTOU
    // window -- the same belt-and-suspenders precedent
    // assertSafeGuardWorkflowDestination's own doc comment already
    // documents for applyUntrustedLabelerGuardPlan's write. This
    // narrows, but does not eliminate, a concurrent symlink-swap race;
    // no no-follow/atomic-write primitive exists anywhere in this
    // module (a larger hardening effort across every write path here,
    // out of scope for this issue).
    assertSafePlainFileDestination(targetDir, '.github/idd/config.json');
    writeFileSync(configPath, `${JSON.stringify(mergedConfig, null, 2)}\n`);
    if (policyDocDestination) {
      assertSafePlainFileDestination(
        targetDir,
        relative(targetDir, policyDocDestination).split(sep).join('/'),
      );
      writeFileSync(
        policyDocDestination,
        buildPolicyDocWithSentinel(policyDocument),
      );
    }
  }
  const verdict = {
    protocolVersion: '1',
    mode: canWrite ? 'apply' : 'dry-run',
    target: targetDir,
    transcript: resolve(args.transcript),
    configPatch: renderPatchForVerdict(patch),
    policyDocument,
    writtenPolicyDocPath: policyDocDestination,
    written: canWrite,
  };
  process.stdout.write(`${JSON.stringify(verdict, null, 2)}\n`);
  process.exit(0);
}

// ---------------------------------------------------------------------------
// user-global modes: begin
//
// `--install-user-global` and `--uninstall` (#4245) only call the install,
// uninstall, and plan functions of `user-global-install.mts`; they add no
// write or removal of their own. tests/idd-onboard.test.mts scans this block
// (between the begin and end markers) to keep that true, so keep every
// user-global-mode helper inside it. The block sits above the entry guard
// because a module-level constant initialized after it would be unset when
// `main()` starts running.
// ---------------------------------------------------------------------------

/** The flags both user-global modes accept besides their own mode flag. */
const USER_GLOBAL_COMMON_FLAGS: readonly string[] = ['--dry-run'];

/** The flags only `--install-user-global` accepts. */
const USER_GLOBAL_INSTALL_ONLY_FLAGS: readonly string[] = ['--harness'];

/**
 * The leading word of a line the install module reports, mapped to the status
 * word this CLI prints. A line whose leading word is not listed (for example
 * `no receipt; nothing to remove`) is printed unchanged.
 */
const USER_GLOBAL_STATUS_BY_VERB: ReadonlyMap<string, string> = new Map([
  ['create', 'create'],
  ['replace', 'change'],
  ['repoint', 'change'],
  ['edit', 'change'],
  ['edited', 'change'],
  ['keep', 'keep'],
  ['kept', 'keep'],
  ['left', 'keep'],
  ['absent', 'keep'],
  ['remove', 'remove'],
  ['removed', 'remove'],
  ['dir', 'remove'],
]);

/**
 * The names `--harness` accepts, in the install module's own order, chosen by
 * an exact, lowercase match. Duplicates collapse. An empty list or element,
 * and an unknown name, are usage errors.
 */
function parseHarnessSelection(value: string): EntryHarness[] {
  const chosen = new Set<string>();
  for (const name of value.split(',')) {
    if (!ENTRY_HARNESSES.some((harness) => harness === name)) {
      throw markCliUsageError(
        new Error(
          name === ''
            ? '--harness takes a comma-separated list with no empty name'
            : `unknown --harness name: ${name} (expected one of ${ENTRY_HARNESSES.join(', ')})`,
        ),
      );
    }
    chosen.add(name);
  }
  return ENTRY_HARNESSES.filter((harness) => chosen.has(harness));
}

/** One report line in the CLI's status vocabulary. */
function formatUserGlobalLine(line: string): string {
  const space = line.indexOf(' ');
  const verb = space === -1 ? line : line.slice(0, space);
  const status = USER_GLOBAL_STATUS_BY_VERB.get(verb);
  if (status === undefined) {
    return line;
  }
  const rest = space === -1 ? '' : line.slice(space);
  return verb === 'absent'
    ? `${status}${rest} (already absent)`
    : `${status}${rest}`;
}

/**
 * The two user-level install commands a successful install prints. The
 * package is not published to a registry (issue #5551), so both name the
 * commit archive. `<commit>` stays a placeholder: the installer does not know
 * the commit, and printing it would need a child process.
 */
const USER_GLOBAL_ARCHIVE_SPEC =
  'https://codeload.github.com/kurone-kito/idd-skill/tar.gz/<commit>';

function userGlobalInstallCommands(): string[] {
  return [
    `npm install -g ${USER_GLOBAL_ARCHIVE_SPEC}`,
    `pnpm add -g ${USER_GLOBAL_ARCHIVE_SPEC}`,
  ];
}

/** Each role, with the selection routes its path blocks (see the issue). */
const UNRECORDED_ROLE_LABEL: Record<UnrecordedPath['role'], string> = {
  'payload-file':
    'payload file in the version directory; blocks the unpinned and outside-Git routes',
  'skill-file': 'global SKILL.md; blocks the unpinned and outside-Git routes',
  'version-directory':
    'version directory; blocks the unpinned and outside-Git routes, and bind',
  'current-link':
    'current link; blocks the unpinned and outside-Git routes, and bind',
};

/**
 * Name each path that install kept without recording it, with the selection
 * routes it blocks and the move-aside recovery. It starts after a blank line,
 * so the plan lines above it still read as one status line per path.
 */
function writeUnrecordedKept(paths: readonly UnrecordedPath[]): void {
  if (paths.length === 0) {
    return;
  }
  const rows = paths.map(
    (item) => `  ${item.path} (${UNRECORDED_ROLE_LABEL[item.role]})`,
  );
  process.stdout.write(
    [
      '',
      'Kept but not recorded in the receipt. Each path below blocks distribution selection on the routes named after it:',
      ...rows,
      'Recovery: move the skill directory that holds each named SKILL.md, or the named version directory, aside (rename it; do not delete it). Rename each named payload file aside the same way. Remove a current link that the receipt does not list, or that points at a moved directory. Then rerun --install-user-global.',
      '',
    ].join('\n'),
  );
}

/** Report a refusal (nothing written) or a failure (after the plan passed). */
function reportUserGlobalError(
  label: 'refuse' | 'fail',
  error: unknown,
): HelperCliResult {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`idd-onboard: ${label}: ${message}\n`);
  return { exitCode: 1, kind: 'gate', message };
}

/**
 * Check the mode and flag combination. Everything outside the mode's own
 * whitelist is a usage error, so a flag added later is rejected by default.
 */
function assertUserGlobalFlags(args: ParsedArgs): void {
  if (args.installUserGlobal && args.uninstall) {
    throw markCliUsageError(
      new Error('--install-user-global and --uninstall are mutually exclusive'),
    );
  }
  const mode = args.installUserGlobal ? '--install-user-global' : '--uninstall';
  const stages = [
    args.importMode ? '--import' : '',
    args.substitute ? '--substitute' : '',
    args.verify ? '--verify' : '',
    args.hear ? '--hear' : '',
    args.recordPolicy ? '--record-policy' : '',
  ].filter((flag) => flag !== '');
  if (stages.length > 0) {
    throw markCliUsageError(
      new Error(`${mode} is mutually exclusive with ${stages.join(', ')}`),
    );
  }
  const allowed = new Set<string>([
    mode,
    ...USER_GLOBAL_COMMON_FLAGS,
    ...(args.installUserGlobal ? USER_GLOBAL_INSTALL_ONLY_FLAGS : []),
  ]);
  const foreign = [...new Set(args.givenFlags)].filter(
    (flag) => !allowed.has(flag),
  );
  if (foreign.length > 0) {
    throw markCliUsageError(
      new Error(
        `${mode} does not accept flag(s): ${foreign.join(', ')} (it accepts ${[...allowed].filter((flag) => flag !== mode).join(', ')})`,
      ),
    );
  }
}

/** Print the module's report lines, one per path, in the status vocabulary. */
function writeUserGlobalLines(lines: readonly string[]): void {
  if (lines.length > 0) {
    process.stdout.write(`${lines.map(formatUserGlobalLine).join('\n')}\n`);
  }
}

/**
 * Run `--install-user-global` or `--uninstall`. The plan function runs first
 * in every run, so a throw there is a refusal: nothing was written. A real run
 * then calls the install or uninstall function, which plans again before it
 * writes; a throw from that call is reported as a failure after a clean plan,
 * even when the cause is a refusal from that second plan (the tree changed
 * between the two calls). Both exit 1 and name the path on stderr.
 */
function runUserGlobalCli(args: ParsedArgs): HelperCliResult {
  assertUserGlobalFlags(args);
  const install = args.installUserGlobal;
  // Omitting --harness selects all three; the install module's own default is
  // to edit none.
  const harnesses =
    args.harness === undefined
      ? [...ENTRY_HARNESSES]
      : parseHarnessSelection(args.harness);
  let plan: { lines: string[]; unrecordedKept?: readonly UnrecordedPath[] };
  try {
    plan = install ? planInstall({ harnesses }) : planUninstall();
  } catch (error) {
    return reportUserGlobalError('refuse', error);
  }
  if (args.dryRun) {
    writeUserGlobalLines(plan.lines);
    writeUnrecordedKept(plan.unrecordedKept ?? []);
    return 0;
  }
  try {
    if (install) {
      const result = installPayload({ harnesses });
      writeUserGlobalLines(result.lines);
      writeUnrecordedKept(result.unrecordedKept);
      process.stdout.write(
        `\nThis command does not install the helper commands. Run one yourself:\n${userGlobalInstallCommands()
          .map((command) => `  ${command}`)
          .join(
            '\n',
          )}\nThe package is not published to a registry. <commit> is the full 40-character commit of the reviewed checkout (the sourceCommit that --distribution prepare reports).\n`,
      );
    } else {
      writeUserGlobalLines(uninstallPayload().lines);
    }
    return 0;
  } catch (error) {
    return reportUserGlobalError('fail', error);
  }
}

// user-global modes: end

const DISTRIBUTION_MANIFEST_NAME = 'manifest.json';
const DISTRIBUTION_INVOCATION_COMMAND = 'bin/idd-activation.mjs';
const SOURCE_COMMIT_PATTERN = /^[0-9a-f]{40}$/u;

type DistributionOperation = 'inspect' | 'prepare' | 'bind';

export interface DistributionCliCommand {
  operation: DistributionOperation;
  targetRoot: string;
  sessionId: string;
  sourceRoot?: string;
  sourceCommit?: string;
  helperArgv?: string[];
}

export interface DistributionCliOutcome {
  output: unknown;
  exitCode: 0 | 1;
  message?: string;
}

export interface DistributionCliServices {
  inspect(options: {
    cwd: string;
    sessionId: string;
  }): DistributionSelectionReport;
  prepare(options: PrepareDistributionOptions): PreparedDistributionResult;
  bind(options: {
    cwd: string;
    sessionId: string;
  }): BindDistributionSelectionResult;
  resolveCommit(sourceRoot: string, requested?: string): string;
  readManifest(preparedPath: string): unknown;
  /**
   * Whether `readManifest` can run on this host. Prepare asks it before it
   * writes anything, because the manifest read follows the write. A service
   * set that omits it skips the check: its own `readManifest` owns that.
   */
  canReadManifest?(): boolean;
}

function validateDistributionReport(
  report: DistributionSelectionReport,
  sessionId: string,
): DistributionSelectionReport {
  const errors = validate(
    report,
    loadJson('schemas/distribution-selection.schema.json'),
  );
  if (errors.length > 0) {
    throw new Error(
      `distribution-selection report is invalid: ${errors.join('; ')}`,
    );
  }
  if (report.session.id !== sessionId) {
    throw new Error(
      `distribution-selection report names session ${report.session.id}, expected ${sessionId}`,
    );
  }
  return report;
}

function resolveDistributionCheckoutCommit(
  sourceRoot: string,
  requested?: string,
): string {
  if (requested !== undefined && !SOURCE_COMMIT_PATTERN.test(requested)) {
    throw new Error(
      '--source-commit must be a full lowercase 40-character commit ID',
    );
  }
  let resolvedCommit: string;
  try {
    resolvedCommit = execFileSync(
      'git',
      ['-C', sourceRoot, 'rev-parse', '--verify', 'HEAD^{commit}'],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: sanitizedGitEnvironment(),
      },
    ).trim();
  } catch (error) {
    throw new Error(
      `--source must be a Git checkout with a resolvable HEAD (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (!SOURCE_COMMIT_PATTERN.test(resolvedCommit)) {
    throw new Error('--source did not resolve to a full immutable commit ID');
  }
  if (requested !== undefined && requested !== resolvedCommit) {
    throw new Error(
      `--source-commit ${requested} does not match the checkout HEAD ${resolvedCommit}`,
    );
  }
  return resolvedCommit;
}

/**
 * Read the manifest that prepare just wrote, through the shared no-follow
 * reader: the POSIX flags, or the Windows helper when Node leaves them
 * undefined. A link at the manifest path, a file with several hard links, and
 * a non-regular file are all refused.
 */
export function readPreparedDistributionManifest(
  preparedPath: string,
  fs: FsOps = NODE_FS_OPS,
): unknown {
  const manifestPath = join(preparedPath, DISTRIBUTION_MANIFEST_NAME);
  return JSON.parse(readNoFollowBytes(manifestPath, fs, true).toString('utf8'));
}

function distributionFailure(
  operation: string,
  error: unknown,
  selection?: DistributionSelectionReport,
): DistributionCliOutcome {
  const message = error instanceof Error ? error.message : String(error);
  return {
    output: {
      protocolVersion: '1',
      mode: 'distribution',
      operation,
      status: 'failed',
      error: message,
      recovery:
        operation === 'bind'
          ? 'inspect the same repository and session before retrying bind'
          : operation === 'prepare'
            ? 'inspect the reported state and retry only with the same immutable source commit'
            : operation === 'inspect'
              ? 'retry read-only inspection for the same repository and session'
              : 'choose inspect, prepare, or bind; no operation was run',
      ...(selection === undefined ? {} : { selection }),
    },
    exitCode: 1,
    message,
  };
}

/** Execute one explicit distribution operation; inspection calls no writer. */
export function executeDistributionCli(
  command: DistributionCliCommand,
  services: DistributionCliServices = {
    inspect: inspectDistributionSelection,
    prepare: prepareDistributionSet,
    bind: bindDistributionSelection,
    resolveCommit: resolveDistributionCheckoutCommit,
    readManifest: readPreparedDistributionManifest,
    canReadManifest: () => isNoFollowReadSupported(NODE_FS_OPS),
  },
): DistributionCliOutcome {
  if (!['inspect', 'prepare', 'bind'].includes(command.operation)) {
    return distributionFailure(
      String(command.operation),
      new Error(
        `unsupported distribution operation: ${String(command.operation)}`,
      ),
    );
  }

  const inspect = (): DistributionSelectionReport =>
    validateDistributionReport(
      withSanitizedGitEnvironment(() =>
        services.inspect({
          cwd: command.targetRoot,
          sessionId: command.sessionId,
        }),
      ),
      command.sessionId,
    );

  if (command.operation === 'inspect') {
    try {
      // The schema contract's mutation field is `none`; this route never calls
      // preparation, binding, a package manager, or a network client.
      return { output: inspect(), exitCode: 0 };
    } catch (error) {
      return distributionFailure('inspect', error);
    }
  }

  if (command.operation === 'bind') {
    try {
      const binding = withSanitizedGitEnvironment(() =>
        services.bind({
          cwd: command.targetRoot,
          sessionId: command.sessionId,
        }),
      );
      const selection = validateDistributionReport(
        binding.report,
        command.sessionId,
      );
      const authorized =
        binding.authorized &&
        (binding.status === 'created' || binding.status === 'reused');
      return {
        output: {
          protocolVersion: '1',
          mode: 'distribution',
          operation: 'bind',
          status: binding.status,
          authorized,
          ...(binding.reason === undefined ? {} : { reason: binding.reason }),
          ...(binding.stagedPath === undefined
            ? {}
            : { stagedPath: binding.stagedPath }),
          recovery:
            binding.status === 'partial'
              ? 'inspect the same repository and session before retrying bind'
              : selection.recovery,
          selection,
        },
        exitCode: authorized ? 0 : 1,
        ...(authorized
          ? {}
          : { message: binding.reason ?? `binding was ${binding.status}` }),
      };
    } catch (error) {
      let selection: DistributionSelectionReport | undefined;
      try {
        selection = inspect();
      } catch {
        // Keep the binding failure as the primary result when the recovery
        // inspection is also unavailable.
      }
      return distributionFailure('bind', error, selection);
    }
  }

  if (command.sourceRoot === undefined) {
    return distributionFailure(
      'prepare',
      new Error('prepare requires an explicit --source Git checkout'),
    );
  }

  let before: DistributionSelectionReport;
  try {
    before = inspect();
  } catch (error) {
    return distributionFailure('prepare', error);
  }

  let sourceCommit: string;
  try {
    sourceCommit = services.resolveCommit(
      command.sourceRoot,
      command.sourceCommit,
    );
  } catch (error) {
    return distributionFailure('prepare', error, before);
  }

  try {
    // The manifest read follows the write, so a host that cannot read it must
    // refuse here, before the set and the receipt are written (issue #5548).
    if (services.canReadManifest !== undefined && !services.canReadManifest()) {
      throw new Error(
        'this platform does not support the no-follow manifest read required for distribution preparation; refusing before any write',
      );
    }
    const prepared = withSanitizedGitEnvironment(() =>
      services.prepare({
        sourceRoot: command.sourceRoot as string,
        sourceCommit,
        provenance: { kind: 'checkout', commit: sourceCommit },
        invocation: {
          command: DISTRIBUTION_INVOCATION_COMMAND,
          argv: [...(command.helperArgv ?? [])],
        },
      }),
    );
    if (prepared.sourceCommit !== sourceCommit) {
      throw new Error(
        `preparation returned ${prepared.sourceCommit}, expected ${sourceCommit}`,
      );
    }
    const manifest = services.readManifest(prepared.preparedPath);
    const manifestErrors = validate(
      manifest,
      loadJson('schemas/distribution-manifest.schema.json'),
    );
    if (manifestErrors.length > 0) {
      throw new Error(
        `prepared distribution manifest is invalid: ${manifestErrors.join('; ')}`,
      );
    }
    if (
      typeof manifest !== 'object' ||
      manifest === null ||
      !('sourceCommit' in manifest) ||
      manifest.sourceCommit !== sourceCommit
    ) {
      throw new Error(
        `prepared distribution manifest does not identify ${sourceCommit}`,
      );
    }
    const selection = inspect();
    return {
      output: {
        protocolVersion: '1',
        mode: 'distribution',
        operation: 'prepare',
        status: 'prepared',
        preparation: {
          sourceCommit,
          preparedPath: prepared.preparedPath,
          fileCount: prepared.fileCount,
          reused: prepared.reused,
          manifestSchemaValid: true,
        },
        before,
        selection,
      },
      exitCode: 0,
    };
  } catch (error) {
    let selection: DistributionSelectionReport | undefined;
    try {
      selection = inspect();
    } catch {
      // The preparation error carries its staged-path recovery details.
    }
    return distributionFailure('prepare', error, selection ?? before);
  }
}

function parseHelperArgvJson(value: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    throw markCliUsageError(
      new Error('--helper-argv-json must be a JSON array of strings'),
    );
  }
  if (
    !Array.isArray(parsed) ||
    !parsed.every(
      (argument) => typeof argument === 'string' && !argument.includes('\0'),
    )
  ) {
    throw markCliUsageError(
      new Error('--helper-argv-json must be a JSON array of NUL-free strings'),
    );
  }
  return parsed;
}

function assertDistributionFlags(args: ParsedArgs): void {
  const allowed = new Set([
    '--distribution',
    '--session-id',
    '--target',
    '--allow-root',
    '--source',
    '--source-commit',
    '--helper-argv-json',
  ]);
  const foreign = [...new Set(args.givenFlags)].filter(
    (flag) => !allowed.has(flag),
  );
  if (foreign.length > 0) {
    throw markCliUsageError(
      new Error(
        `--distribution does not accept flag(s): ${foreign.join(', ')}`,
      ),
    );
  }
  if (args.sessionId === undefined || args.sessionId.trim() === '') {
    throw markCliUsageError(
      new Error('--distribution requires a non-empty --session-id'),
    );
  }
  if (/[\r\n\0]/u.test(args.sessionId)) {
    throw markCliUsageError(
      new Error('--session-id must not contain a line break or NUL'),
    );
  }
  if (
    args.sourceCommit !== undefined &&
    !SOURCE_COMMIT_PATTERN.test(args.sourceCommit)
  ) {
    throw markCliUsageError(
      new Error(
        '--source-commit must be a full lowercase 40-character commit ID',
      ),
    );
  }
  if (
    args.distribution !== 'prepare' &&
    (args.source !== undefined ||
      args.sourceCommit !== undefined ||
      args.helperArgvJson !== undefined)
  ) {
    throw markCliUsageError(
      new Error(
        '--source, --source-commit, and --helper-argv-json require --distribution prepare',
      ),
    );
  }
  if (args.distribution === 'prepare' && args.source === undefined) {
    throw markCliUsageError(
      new Error('--distribution prepare requires --source <checkout>'),
    );
  }
}

function runDistributionCli(args: ParsedArgs): HelperCliResult {
  assertDistributionFlags(args);
  const targetRoot = resolveConfinedDirectory(
    args.target,
    '--target',
    args.allowRoots,
  );
  const sourceRoot =
    args.source === undefined
      ? undefined
      : resolveConfinedDirectory(args.source, '--source', args.allowRoots);
  const outcome = executeDistributionCli({
    operation: args.distribution ?? 'inspect',
    targetRoot,
    sessionId: args.sessionId as string,
    ...(sourceRoot === undefined ? {} : { sourceRoot }),
    ...(args.sourceCommit === undefined
      ? {}
      : { sourceCommit: args.sourceCommit }),
    ...(args.helperArgvJson === undefined
      ? {}
      : { helperArgv: parseHelperArgvJson(args.helperArgvJson) }),
  });
  process.stdout.write(`${JSON.stringify(outcome.output, null, 2)}\n`);
  if (outcome.message !== undefined) {
    process.stderr.write(`idd-onboard: ${outcome.message}\n`);
  }
  return outcome.exitCode === 0
    ? 0
    : {
        exitCode: 1,
        kind: 'gate',
        message: outcome.message ?? 'distribution operation failed',
      };
}

async function main(): Promise<HelperCliResult> {
  try {
    return await runCli();
  } catch (error) {
    // Usage/config errors exit 2, keeping exit 1 unambiguous as the
    // residue signal (same split as audit-pr-cleanup's fail()).
    process.stderr.write(
      `idd-onboard: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return { exitCode: 2, ...classifyHelperError(error) };
  }
}

if (import.meta.main) {
  if (isHelperErrorEnvelopeEnabled()) {
    runHelperCli('idd-onboard', main);
  } else {
    main().then(applyHelperCliOutcomeWhenDisabled, (error) => {
      throw error;
    });
  }
}

interface ParsedArgs {
  distribution?: DistributionOperation;
  sessionId?: string;
  sourceCommit?: string;
  helperArgvJson?: string;
  substitute: boolean;
  importMode: boolean;
  verify: boolean;
  hear: boolean;
  recordPolicy: boolean;
  issueMediated: boolean;
  propose: boolean;
  /** Bare `--apply`, shared by `--hear --apply` and `--record-policy --apply`. */
  apply: boolean;
  answers: string | undefined;
  fromTranscript: string | undefined;
  transcript: string | undefined;
  writePolicyDoc: string | undefined;
  source: string | undefined;
  target: string;
  dryRun: boolean;
  force: boolean;
  profile: string | undefined;
  /** `--import`-only; repeatable manifest target paths to exclude. */
  hold: string[];
  /** `--verify`-only Git ref containing the target's pre-import tree. */
  targetBaseRef: string | undefined;
  overrides: PlaceholderOverrides;
  help: boolean;
  /** #2216: additional confinement roots for --source / --target. */
  allowRoots: string[];
  /** #4245: install the payload and skills into the user's own roots. */
  installUserGlobal: boolean;
  /** #4245: remove what the user-global receipt lists. */
  uninstall: boolean;
  /** #4245: the raw `--harness` list; only `--install-user-global` reads it. */
  harness: string | undefined;
  /**
   * #4245: every flag token on the command line, in order. `target` defaults
   * to `.`, so the field values cannot tell an explicit `--target` from the
   * default; the user-global modes check this list against a whitelist.
   */
  givenFlags: string[];
}

// Excluded from the #1446 cli-args.mts wrapper: the placeholder-override
// flags below (`flagToName`) are data-driven from `ONBOARDING_PLACEHOLDERS`
// -- the accepted flag set is built from a runtime table, not a fixed spec
// declared in source. A static cli-args.mts spec object cannot represent a
// flag set that is only known once that table is read.
function parseArgs(rawArgv: string[]): ParsedArgs {
  // #1921/#2465: strip a pnpm-forwarded leading `--` the same way the
  // shared cli-args.mts wrapper does -- this parser is excluded from that
  // wrapper (see the comment above) so it must call the strip directly.
  const argv = stripLeadingArgumentSeparator(rawArgv);
  const parsed: ParsedArgs = {
    distribution: undefined,
    sessionId: undefined,
    sourceCommit: undefined,
    helperArgvJson: undefined,
    substitute: false,
    importMode: false,
    verify: false,
    hear: false,
    recordPolicy: false,
    issueMediated: false,
    propose: false,
    apply: false,
    answers: undefined,
    fromTranscript: undefined,
    transcript: undefined,
    writePolicyDoc: undefined,
    source: undefined,
    target: '.',
    dryRun: false,
    force: false,
    profile: undefined,
    hold: [],
    targetBaseRef: undefined,
    overrides: {},
    help: false,
    allowRoots: [],
    installUserGlobal: false,
    uninstall: false,
    harness: undefined,
    givenFlags: [],
  };
  const flagToName = new Map(
    ONBOARDING_PLACEHOLDERS.map((entry) => [entry.flag, entry.name]),
  );
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    const value = argv[index + 1];
    const requireValue = (): string => {
      if (value === undefined || value.startsWith('--')) {
        throw markCliUsageError(
          new Error(`missing value for argument: ${token}`),
        );
      }
      return value;
    };
    parsed.givenFlags.push(String(token));
    if (token === '--distribution') {
      if (parsed.distribution !== undefined) {
        throw markCliUsageError(
          new Error('--distribution may be specified only once'),
        );
      }
      if (value === 'inspect' || value === 'prepare' || value === 'bind') {
        parsed.distribution = value;
        index += 1;
      } else {
        parsed.distribution = 'inspect';
      }
      continue;
    }
    if (token === '--session-id') {
      parsed.sessionId = requireValue();
      index += 1;
      continue;
    }
    if (token === '--source-commit') {
      parsed.sourceCommit = requireValue();
      index += 1;
      continue;
    }
    if (token === '--helper-argv-json') {
      parsed.helperArgvJson = requireValue();
      index += 1;
      continue;
    }
    if (token === '--substitute') {
      parsed.substitute = true;
      continue;
    }
    if (token === '--install-user-global') {
      parsed.installUserGlobal = true;
      continue;
    }
    if (token === '--uninstall') {
      parsed.uninstall = true;
      continue;
    }
    if (token === '--harness') {
      parsed.harness = requireValue();
      index += 1;
      continue;
    }
    if (token === '--import') {
      parsed.importMode = true;
      continue;
    }
    if (token === '--verify') {
      parsed.verify = true;
      continue;
    }
    if (token === '--hear') {
      parsed.hear = true;
      continue;
    }
    if (token === '--record-policy') {
      parsed.recordPolicy = true;
      continue;
    }
    if (token === '--issue-mediated') {
      parsed.issueMediated = true;
      continue;
    }
    if (token === '--propose') {
      parsed.propose = true;
      continue;
    }
    if (token === '--apply') {
      parsed.apply = true;
      continue;
    }
    if (token === '--answers') {
      parsed.answers = requireValue();
      index += 1;
      continue;
    }
    if (token === '--from-transcript') {
      parsed.fromTranscript = requireValue();
      index += 1;
      continue;
    }
    if (token === '--transcript') {
      parsed.transcript = requireValue();
      index += 1;
      continue;
    }
    if (token === '--write-policy-doc') {
      parsed.writePolicyDoc = requireValue();
      index += 1;
      continue;
    }
    if (token === '--source') {
      parsed.source = requireValue();
      index += 1;
      continue;
    }
    if (token === '--target') {
      parsed.target = requireValue();
      index += 1;
      continue;
    }
    if (token === '--dry-run') {
      parsed.dryRun = true;
      continue;
    }
    if (token === '--force') {
      parsed.force = true;
      continue;
    }
    if (token === '--profile') {
      parsed.profile = requireValue();
      index += 1;
      continue;
    }
    if (token === '--hold') {
      parsed.hold.push(requireValue());
      index += 1;
      continue;
    }
    if (token === '--target-base-ref') {
      parsed.targetBaseRef = requireValue();
      index += 1;
      continue;
    }
    if (token === '--allow-root') {
      parsed.allowRoots.push(requireValue());
      index += 1;
      continue;
    }
    if (token === '--help' || token === '-h') {
      parsed.help = true;
      continue;
    }
    const name = flagToName.get(token);
    if (name !== undefined) {
      parsed.overrides[name] = requireValue();
      index += 1;
      continue;
    }
    throw markCliUsageError(new Error(`unknown argument: ${token}`));
  }
  return parsed;
}

/** Import-only flags the user explicitly passed (present regardless of mode). */
function importOnlyFlagsPresent(args: ParsedArgs): string[] {
  const present: string[] = [];
  if (args.source !== undefined) {
    present.push('--source');
  }
  if (args.force) {
    present.push('--force');
  }
  if (args.profile !== undefined) {
    present.push('--profile');
  }
  if (args.hold.length > 0) {
    present.push('--hold');
  }
  return present;
}

/** Distribution preparation fields are invalid in every legacy stage. */
function distributionOnlyFlagsPresent(args: ParsedArgs): string[] {
  const present: string[] = [];
  if (args.sessionId !== undefined) {
    present.push('--session-id');
  }
  if (args.sourceCommit !== undefined) {
    present.push('--source-commit');
  }
  if (args.helperArgvJson !== undefined) {
    present.push('--helper-argv-json');
  }
  return present;
}

/**
 * Substitute-only flags the user explicitly passed: every placeholder
 * override flag, plus `--from-transcript`.
 */
function substituteOnlyFlagsPresent(args: ParsedArgs): string[] {
  const present = ONBOARDING_PLACEHOLDERS.filter(
    (entry) => args.overrides[entry.name] !== undefined,
  ).map((entry) => entry.flag);
  if (args.fromTranscript !== undefined) {
    present.push('--from-transcript');
  }
  return present;
}

/** --record-policy-only flags the user explicitly passed (present regardless of mode). */
function recordPolicyOnlyFlagsPresent(args: ParsedArgs): string[] {
  const present: string[] = [];
  if (args.issueMediated) {
    present.push('--issue-mediated');
  }
  if (args.transcript !== undefined) {
    present.push('--transcript');
  }
  if (args.writePolicyDoc !== undefined) {
    present.push('--write-policy-doc');
  }
  return present;
}

/**
 * Flags --verify does not accept: every substitute-only override flag (verify
 * never substitutes), plus `--force` and `--dry-run` (verify never writes, so
 * "allow overwriting" and "print the plan without writing" are both
 * meaningless for it). `--hold` is accepted: held target paths are excluded
 * from the manifest-completeness missing-target check, unheld missing entries
 * remain blocking, and `--hold` still feeds the held-schema drift advisory.
 */
function verifyForeignFlagsPresent(args: ParsedArgs): string[] {
  const present = substituteOnlyFlagsPresent(args);
  present.push(...distributionOnlyFlagsPresent(args));
  if (args.force) {
    present.push('--force');
  }
  if (args.dryRun) {
    present.push('--dry-run');
  }
  return present;
}

/** The target-baseline selector is meaningful only to `--verify`. */
function verifyOnlyFlagsPresent(args: ParsedArgs): string[] {
  return args.targetBaseRef === undefined ? [] : ['--target-base-ref'];
}

/**
 * --hear-only flags the user explicitly passed (present regardless of
 * mode). Bare `--apply` is shared with `--record-policy` and reported
 * here as `--apply`; callers that also reject record-policy-only flags
 * separately via {@link recordPolicyOnlyFlagsPresent} still catch a
 * `--record-policy --apply` combination through that function's own
 * `--transcript`/`--write-policy-doc` checks.
 */
function hearOnlyFlagsPresent(args: ParsedArgs): string[] {
  const present: string[] = [];
  if (args.propose) {
    present.push('--propose');
  }
  if (args.apply) {
    present.push('--apply');
  }
  if (args.answers !== undefined) {
    present.push('--answers');
  }
  return present;
}

/**
 * Flags --hear does not accept: every import-only flag (`--source`,
 * `--force`, `--profile` -- --hear never imports or overwrites), every
 * substitute-only placeholder-override flag (--hear derives candidates
 * read-only via the same hooks; it never accepts an explicit override),
 * and every record-policy-only flag.
 */
function hearForeignFlagsPresent(args: ParsedArgs): string[] {
  return [
    ...importOnlyFlagsPresent(args),
    ...distributionOnlyFlagsPresent(args),
    ...verifyOnlyFlagsPresent(args),
    ...substituteOnlyFlagsPresent(args),
    ...recordPolicyOnlyFlagsPresent(args),
  ];
}

async function runCli(): Promise<HelperCliResult> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return 0;
  }
  if (args.installUserGlobal || args.uninstall) {
    return runUserGlobalCli(args);
  }
  if (args.distribution !== undefined) {
    return runDistributionCli(args);
  }
  if (args.harness !== undefined) {
    // Every other stage rejects --harness the way it rejected any flag it
    // never reads, before the stage branches below could ignore it.
    throw markCliUsageError(
      new Error('--harness is accepted only with --install-user-global'),
    );
  }
  const modeCount = [
    args.substitute,
    args.importMode,
    args.verify,
    args.hear,
    args.recordPolicy,
  ].filter(Boolean).length;
  if (modeCount > 1) {
    throw markCliUsageError(
      new Error(
        '--substitute, --import, --verify, --hear, and --record-policy are mutually exclusive',
      ),
    );
  }
  if (args.hear) {
    const foreign = hearForeignFlagsPresent(args);
    if (foreign.length > 0) {
      throw markCliUsageError(
        new Error(
          `--hear does not accept flag(s) it never uses: ${foreign.join(', ')}`,
        ),
      );
    }
    return await runHearCli(args);
  }
  if (args.recordPolicy) {
    // Not hearOnlyFlagsPresent(args): that set includes bare --apply,
    // which --record-policy shares and must accept. Not the full
    // importOnlyFlagsPresent(args) either (#3292): --force is meaningful
    // here too -- it lets --write-policy-doc overwrite a destination that
    // is not this generator's own unedited output -- so it is excluded
    // from this stage's own foreign-flag list even though --hear and bare
    // --substitute below still reject it via the unfiltered helper.
    const foreign = [
      ...importOnlyFlagsPresent(args).filter((flag) => flag !== '--force'),
      ...distributionOnlyFlagsPresent(args),
      ...verifyOnlyFlagsPresent(args),
      ...substituteOnlyFlagsPresent(args),
      ...(args.propose ? ['--propose'] : []),
      ...(args.answers !== undefined ? ['--answers'] : []),
    ];
    if (foreign.length > 0) {
      throw markCliUsageError(
        new Error(
          `--record-policy does not accept flag(s) it never uses: ${foreign.join(', ')}`,
        ),
      );
    }
    // runRecordPolicyCli is exported and directly imported (in-process, not
    // subprocess) by tests/idd-onboard.test.mts, which stubs process.exit
    // and asserts it is called -- it must keep calling process.exit(N)
    // itself rather than returning a value (#3346). This return is dead
    // code at runtime (process.exit always fires first); it exists only so
    // every path through this function returns a HelperCliResult.
    runRecordPolicyCli(args);
    return 0;
  }
  if (args.importMode) {
    // parseArgs collects every known flag regardless of the active stage,
    // so a stage-foreign flag (e.g. a placeholder override alongside
    // --import) would otherwise be silently ignored instead of reported.
    const foreign = [
      ...distributionOnlyFlagsPresent(args),
      ...substituteOnlyFlagsPresent(args),
      ...hearOnlyFlagsPresent(args),
      ...verifyOnlyFlagsPresent(args),
      ...recordPolicyOnlyFlagsPresent(args),
    ];
    if (foreign.length > 0) {
      throw markCliUsageError(
        new Error(
          `--import does not accept distribution-only flag(s), substitute-only flag(s), verify-only flag(s), hear-only flag(s), or record-policy-only flag(s): ${foreign.join(', ')}`,
        ),
      );
    }
    return runImportCli(args);
  }
  if (args.verify) {
    const foreign = [
      ...verifyForeignFlagsPresent(args),
      ...hearOnlyFlagsPresent(args),
      ...recordPolicyOnlyFlagsPresent(args),
    ];
    if (foreign.length > 0) {
      throw markCliUsageError(
        new Error(
          `--verify does not accept flag(s) it never uses: ${foreign.join(', ')}`,
        ),
      );
    }
    return runVerifyCli(args);
  }
  if (!args.substitute) {
    throw markCliUsageError(
      new Error(
        'pass --substitute, --import, --verify, --hear, --record-policy, --distribution, --install-user-global, or --uninstall to select a stage',
      ),
    );
  }
  const foreign = [
    ...importOnlyFlagsPresent(args),
    ...distributionOnlyFlagsPresent(args),
    ...verifyOnlyFlagsPresent(args),
    ...hearOnlyFlagsPresent(args),
    ...recordPolicyOnlyFlagsPresent(args),
  ];
  if (foreign.length > 0) {
    throw markCliUsageError(
      new Error(
        `--substitute does not accept import-only flag(s), distribution-only flag(s), verify-only flag(s), hear-only flag(s), or record-policy-only flag(s): ${foreign.join(', ')}`,
      ),
    );
  }
  const targetDir = resolveConfinedDirectory(
    args.target,
    '--target',
    args.allowRoots,
  );
  let transcriptOverrides: PlaceholderOverrides = {};
  if (args.fromTranscript !== undefined) {
    const result = readAndValidateTranscript(args.fromTranscript);
    if (result.transcript === null) {
      // Matches --hear --apply's own schema-failure shape and exit code.
      process.stdout.write(
        `${JSON.stringify(
          {
            protocolVersion: '1',
            mode: args.dryRun ? 'dry-run' : 'apply',
            valid: false,
            unresolved: result.errors,
          },
          null,
          2,
        )}\n`,
      );
      return 1;
    }
    transcriptOverrides = buildTranscriptPlaceholderOverrides(
      loadOnboardingHearingCatalog(),
      result.transcript,
    );
  }
  // Explicit per-placeholder flags win over the transcript, matching
  // today's "explicit flags override derivation" rule.
  const mergedOverrides: PlaceholderOverrides = {
    ...transcriptOverrides,
    ...args.overrides,
  };
  const resolution = resolvePlaceholderValues(targetDir, mergedOverrides);
  // #3291: --substitute takes no --source, so its scan scope always comes
  // from the RUNNING CLI's own idd-skill package root -- never an
  // adopter-supplied tree. Resolved via the shared, marker-first
  // `resolveBundleRoot` (#3238) rather than a nearest-`package.json`
  // walk of its own (2026-09-24 review): a nearest-`package.json` walk
  // can stop at an outer workspace/package ancestor before reaching the
  // actual idd-skill (or vendored-node bundle) root, reading the wrong
  // `audit/sync-manifest.json` or none at all. A tree with neither the
  // bundle marker nor `package.json` anywhere in the (bounded) walk
  // fails closed here, naming the tried root, and reaches main()'s
  // exit-2 usage-error handling rather than ever falling back to
  // scanning the whole --target tree.
  let scanSourceRoot: string;
  let scanScope: ReadonlySet<string>;
  try {
    scanSourceRoot = resolveBundleRoot(import.meta.dirname);
    scanScope = resolvePlaceholderScanScope(
      resolveImportFiles(scanSourceRoot).files,
    );
  } catch (error) {
    throw new Error(
      `--substitute could not resolve its own core file set: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const { inScope, outOfScopeTokens } = partitionScansByScope(
    scanPlaceholderTokens(targetDir),
    scanScope,
  );
  const plan = buildSubstitutionPlan(inScope, resolution);
  // #2671: planned before any write below (and before the canWrite check),
  // so a malformed `labels.*` or `autoDecide.confirmationLabelName` value
  // (e.g. a control character rejected by
  // `buildUntrustedLabelerGuardWorkflowContent`) throws and aborts the
  // whole --substitute run with no partial write — same fail-closed
  // contract as the residue check just below. Independent of placeholder
  // substitution itself (reads the target's own already-substituted
  // config, not an onboarding placeholder).
  const untrustedLabelerGuardPlan =
    planUntrustedLabelerGuardWorkflow(targetDir);
  // Fail closed: never write a half-substituted tree. Apply mode writes
  // only when every scanned onboarding placeholder resolved.
  const canWrite = !args.dryRun && plan.residue.length === 0;
  const filesChanged = canWrite ? applySubstitutionPlan(targetDir, plan) : 0;
  const untrustedLabelerGuardWritten = canWrite
    ? applyUntrustedLabelerGuardPlan(targetDir, untrustedLabelerGuardPlan)
    : false;
  const verdict = {
    protocolVersion: '1',
    mode: args.dryRun ? 'dry-run' : 'apply',
    target: targetDir,
    values: resolution.values,
    unresolved: resolution.unresolved,
    plan: plan.entries,
    residue: plan.residue,
    unknownTokens: plan.unknownTokens,
    // #3291: every `{{...}}`-shaped token found outside the imported
    // core file set -- informational only, never written, never
    // blocking (see resolvePlaceholderScanScope/partitionScansByScope).
    outOfScopeTokens,
    scope: {
      sourceRoot: scanSourceRoot,
      inScopeFileCount: scanScope.size,
    },
    skippedPaths: listSkippedPlaceholderPaths(targetDir),
    filesChanged,
    // Folds in untrustedLabelerGuardWritten (#2684 review): a caller
    // consuming only this generic top-level field must not conclude "no
    // changes" and skip committing a newly generated guard workflow when
    // filesChanged is 0 but the guard alone was written (e.g. a
    // previously-substituted tree that only just gained a non-empty
    // labels.untrustedLabelerLogins).
    written: (canWrite && filesChanged > 0) || untrustedLabelerGuardWritten,
    untrustedLabelerGuard: {
      path: untrustedLabelerGuardPlan.path,
      logins: untrustedLabelerGuardPlan.untrustedLabelerLogins,
      written: untrustedLabelerGuardWritten,
    },
  };
  process.stdout.write(`${JSON.stringify(verdict, null, 2)}\n`);
  // Residue means the replacement pass cannot converge (an onboarding
  // placeholder would survive): signal it in dry-run and apply alike so
  // callers can gate on the exit code. Unknown tokens are informational.
  return plan.residue.length > 0 ? 1 : 0;
}

function runImportCli(args: ParsedArgs): HelperCliResult {
  if (!args.source) {
    throw markCliUsageError(
      new Error('--import requires --source <idd-skill-tree>'),
    );
  }
  const sourceDir = resolveConfinedDirectory(
    args.source,
    '--source',
    args.allowRoots,
  );
  const targetDir = resolveConfinedDirectory(
    args.target,
    '--target',
    args.allowRoots,
  );
  // Snapshot before the copy: --import always overwrites
  // .github/idd/config.json byte-for-byte from source (#2222), so a
  // re-import's already-customized commands table must be captured now,
  // before applyImportPlan below replaces it with the raw template.
  const existingCommandsSnapshot = readExistingCommandsTable(targetDir);
  const plan = buildImportPlan(sourceDir, targetDir, {
    profile: args.profile,
    force: args.force,
    hold: args.hold,
  });
  // Fail closed: never write a partially-imported tree. Apply mode writes
  // only when every declared source file exists, no existing target file
  // would be silently clobbered without --force, and no target path is
  // blocked by a non-file collision (which --force cannot override).
  const blocking =
    plan.missingSource.length > 0 ||
    plan.blockedOverwrites.length > 0 ||
    plan.nonFileTargetCollisions.length > 0;
  const canWrite = !args.dryRun && !blocking;
  const filesChanged = canWrite
    ? applyImportPlan(sourceDir, targetDir, plan)
    : 0;
  const commandRowsNotRestored =
    canWrite && filesChanged > 0
      ? restoreExistingCommandsTable(targetDir, existingCommandsSnapshot)
      : [];
  const verdict = {
    protocolVersion: '1',
    mode: args.dryRun ? 'dry-run' : 'apply',
    source: sourceDir,
    target: targetDir,
    profile: args.profile ?? null,
    plan: plan.entries,
    missingSource: plan.missingSource,
    blockedOverwrites: plan.blockedOverwrites,
    nonFileTargetCollisions: plan.nonFileTargetCollisions,
    // Only present when --hold actually excluded something: keeps a
    // caller that never passes --hold seeing byte-for-byte the same
    // verdict shape as before this field existed (Copilot review on
    // PR #3224), not just the same file writes.
    ...(plan.heldTargets.length > 0 ? { heldTargets: plan.heldTargets } : {}),
    // Only present when an optional command row could not be written (#5420).
    ...(commandRowsNotRestored.length > 0 ? { commandRowsNotRestored } : {}),
    filesChanged,
    written: canWrite && filesChanged > 0,
  };
  process.stdout.write(`${JSON.stringify(verdict, null, 2)}\n`);
  // Blocking findings signal in dry-run and apply alike so callers can gate
  // on the exit code without needing a separate --dry-run probe first.
  return blocking ? 1 : 0;
}

function runVerifyCli(args: ParsedArgs): HelperCliResult {
  if (!args.source) {
    throw markCliUsageError(
      new Error('--verify requires --source <idd-skill-tree>'),
    );
  }
  const sourceDir = resolveConfinedDirectory(
    args.source,
    '--source',
    args.allowRoots,
  );
  const targetDir = resolveConfinedDirectory(
    args.target,
    '--target',
    args.allowRoots,
  );
  const result = runVerify(
    sourceDir,
    targetDir,
    args.profile,
    args.hold,
    args.targetBaseRef,
  );
  const verdict = {
    protocolVersion: '1',
    mode: 'verify',
    source: sourceDir,
    target: targetDir,
    profile: args.profile ?? null,
    manifestCompleteness: result.manifestCompleteness,
    placeholderResidue: result.placeholderResidue,
    helperLoad: result.helperLoad,
    staleImportSignal: result.staleImportSignal,
    packagePinWarning: result.packagePinWarning,
    heldSchemaDrift: result.heldSchemaDrift,
    blocking: result.blocking,
  };
  process.stdout.write(`${JSON.stringify(verdict, null, 2)}\n`);
  // Blocking findings (manifest gap, placeholder residue, or a helper-load
  // failure) signal via exit 1, matching --substitute / --import's
  // contract; the stale-import signal, the package-pin advisory, and the
  // held-schema drift advisory are informational only and never flip this
  // exit code (see checkStaleImportSignal / checkPackagePinWarning /
  // checkHeldSchemaDrift / runVerify).
  return result.blocking ? 1 : 0;
}

function printHelp(): void {
  const flags = ONBOARDING_PLACEHOLDERS.map(
    (entry) =>
      `  ${entry.flag} <value>${entry.kind === 'command' ? ' (accepts the no-op "true")' : ''}`,
  ).join('\n');
  process.stdout.write(`usage: node scripts/idd-onboard.mjs --substitute [options]
       node scripts/idd-onboard.mjs --substitute --from-transcript <file> [options]
       node scripts/idd-onboard.mjs --import --source <dir> --target <dir> [options]
       node scripts/idd-onboard.mjs --verify --source <dir> --target <dir> [options]
       node scripts/idd-onboard.mjs --hear --propose --target <dir>
       node scripts/idd-onboard.mjs --hear --apply --answers <file> --target <dir>
       node scripts/idd-onboard.mjs --hear --target <dir>   (interactive TTY wizard)
       node scripts/idd-onboard.mjs --record-policy --transcript <file> --target <dir> [--issue-mediated] [--apply] [--write-policy-doc <path>] [--force]
       node scripts/idd-onboard.mjs --distribution [inspect|prepare|bind] --session-id <id> [--target <repo>] [--allow-root <dir>]
       node scripts/idd-onboard.mjs --distribution prepare --session-id <id> --source <checkout> [--allow-root <dir>] [--source-commit <sha>] [--helper-argv-json <json-array>]
       node scripts/idd-onboard.mjs --install-user-global [--harness <list>] [--dry-run]
       node scripts/idd-onboard.mjs --uninstall [--dry-run]

Onboarding automation.

--distribution (issue #4705): inspect the exact repository/session selection
read-only by default. Use --distribution prepare with a Git checkout to
prepare one immutable source commit, or --distribution bind to explicitly
persist a verified selection. Every operation requires a stable, caller-supplied
--session-id; this command never mints one. Preparation verifies the checkout
commit and generated manifest, preserves the repository pin, and does not bind.
--helper-argv-json is parsed as JSON data and is never passed through a shell.
--source and --target must sit inside the working directory or a root named by
--allow-root <dir> (repeat it for more than one root); a path elsewhere is
refused. Bare idd-onboard remains a usage error.

Exit codes: 0 for a valid inspection or verified preparation/binding; 1 for a
refused/partial/failed operation; 2 for invalid flags or configuration.

--substitute (wave 1): resolves the seven template placeholders for a
target tree that already contains the imported template files
(auto-derived from repository evidence where
idd-template/docs/onboarding/placeholders.md defines a derivation;
explicit flags override; --trusted-marker-actor is always explicit) and
rewrites the files. Skips the placeholder-reference meta-docs
(docs/onboarding/placeholders.md, docs/customization.md,
docs/onboarding/policy-decisions.md,
docs/onboarding/agent-entry-and-verification.md,
docs/onboarding/project-tuning.md), which document the tokens rather
than consume them and stay literal on purpose. Prints a JSON verdict
with the per-file, per-placeholder plan, blocking residue (unresolved
onboarding placeholders), informational unknown {{...}} tokens, and the
skipped meta-doc paths present in the target.

Exit codes: 0 converged; 1 residue would remain (apply writes nothing
in that case); 2 usage or configuration error.

  --substitute         run the substitution stage
  --target <dir>       target tree to rewrite (default: current directory)
  --allow-root <dir>   additionally confine --target to this root, on top
                       of the current working directory (#2216); repeat
                       for more than one. Required only when --target
                       resolves outside the working directory. A
                       filesystem root removes this confinement
                       guarantee entirely; a narrower but still broad
                       value (e.g. a home directory) substantially
                       widens it instead.
  --from-transcript <file>
                       read placeholder answers from a confirmed --hear
                       transcript (mapsToPlaceholder items); an explicit
                       placeholder override flag below still wins over
                       the transcript when both are present
  --dry-run            print the plan without writing anything
  --help, -h           show this help

Placeholder overrides:
${flags}

--import (wave 2): copies the distributed core template file set from a
local idd-skill source tree (--source) into --target, driven by
audit/sync-manifest.json's idd-template-core-files generated block (the
same canonical source idd-template/ONBOARDING.md's Step 2 file list
renders from). With --profile vendored-node, also copies the
profile-conditional helper bundle (helper-runtime-manifest.mts's
collectVendoredFiles); every other profile value vends no extra files.
Refuses to overwrite an existing target file whose content differs
unless --force, and reports missing declared source files and non-file
target collisions (e.g. an existing directory at a target path) as
blocking findings. With --hold <target-path> (repeatable), skips the
named manifest entries -- matched against the same targetPath a plan
entry or --dry-run output reports -- while still importing every other
entry in the resolved file set; a --hold value that does not match any
resolved manifest path is a usage error (exit 2), never a silent no-op.
Prints a JSON verdict with the per-file plan
(new / unchanged / overwrite / blocked-non-file / held classification),
the blocking findings, and heldTargets (the target paths --hold
excluded -- never blocking).

Exit codes: 0 converged; 1 a blocking finding exists (apply writes
nothing in that case); 2 usage or configuration error.

  --import                          run the import stage
  --source <dir>                    local idd-skill source tree to copy from
  --target <dir>                    target repository (default: current directory)
  --allow-root <dir>                additionally confine --source / --target
                                     to this root, on top of the current
                                     working directory (#2216); repeat for
                                     more than one. A filesystem root
                                     removes this confinement guarantee
                                     entirely; a narrower but still
                                     broad value (e.g. a home directory)
                                     substantially widens it instead.
  --profile <name>                  ${PROFILE_NAMES.join(' | ')}
  --force                           allow overwriting a differing target file
  --hold <target-path>              skip importing this manifest entry
                                     (repeatable); default behavior (no
                                     --hold) is unchanged
  --dry-run                         print the plan without writing anything
  --help, -h                        show this help

--verify (wave 3): mechanical pass/fail for a target tree after --import and
--substitute have run, in place of a manual walkthrough of
idd-template/ONBOARDING.md Step 6. Reports six check groups:
manifestCompleteness (every file --import would copy for --source /
--profile exists under --target, reusing that same manifest resolution —
missing files not named by --hold are blocking; a held target path is
excluded from this completeness check),
placeholderResidue (leftover {{...}} tokens via --substitute's own scanner
— a remaining onboarding placeholder is blocking residue, any other
{{...}}-shaped token stays informational), helperLoad (--profile
vendored-node only: spawns every cataloged helper under --target's own
tree with --help and reports any that fail to load — a failure is
blocking; not applicable, and spawns nothing, for any other profile),
staleImportSignal (idd-doctor's content-based stale-import detector re-run
against the target's imported files — informational only, never blocking),
packagePinWarning (advisory only, never blocking: flags an
ephemeral-npx/package-manager/user-global helperRuntime.profile with no configured
helperRuntime.packageSpec, so helper commands silently resolve against the
mutable default archive URL instead of an audited pin), and
heldSchemaDrift (advisory only, never blocking: for each schema
(schemas/*.json) or fixture (fixtures/**/*.json) manifest entry that
--hold does not exclude and whose content differs between --source and
the target's pre-import Git tree, reports each held src/scripts .mts
module, and each held scripts/*.mjs module a vendored import copies,
that textually references that entry's path or basename or scans its
containing directory. \`--target-base-ref\` selects that Git ref (default
\`HEAD\` for a Git target); non-Git targets retain the
source-vs-current-target fallback).

Exit codes: 0 no blocking finding; 1 a blocking finding exists (manifest
gap, placeholder residue, or a helper-load failure); 2 usage or
configuration error.

  --verify                           run the verify stage
  --source <dir>                     local idd-skill source tree the target was imported from
  --target <dir>                     target repository to verify (default: current directory)
  --allow-root <dir>                 additionally confine --source / --target
                                      to this root, on top of the current
                                      working directory (#2216); repeat for
                                      more than one. A filesystem root
                                      removes this confinement guarantee
                                      entirely; a narrower but still
                                      broad value (e.g. a home directory)
                                      substantially widens it instead.
  --profile <name>                   ${PROFILE_NAMES.join(' | ')}
  --hold <target-path>               name a manifest entry left at its
                                      current target content (repeatable).
                                      Held target paths are excluded from the
                                      manifest-completeness missing-target
                                      check, unheld missing entries remain
                                      blocking, and --hold still feeds the
                                      held-schema drift advisory. A value that
                                      matches no resolved manifest path is a
                                      usage error (exit 2).
  --target-base-ref <ref>            Git ref containing the target's
                                      pre-import tree (default: HEAD for a
                                      Git target; an unborn HEAD and
                                      non-Git targets use the current tree;
                                      other Git discovery failures are errors)
  --help, -h                         show this help

--hear (#2281): the operator-facing hearing CLI over the catalog and
transcript schemas #2279 ships (idd-template/docs/onboarding/hearing-catalog.json).
Derives candidates for the 21 answerable (non-check) catalog items by
reusing --substitute's own derivation hooks
(resolvePlaceholderValues / deriveMarkerPrefix / deriveInstallDepsCommand /
deriveValidateCommands) and reports helper-runtime evidence
(collectHelperRuntimeEvidence). Never edits idd-template/ONBOARDING.md,
never writes .github/idd/config.json, never requires --source.

  --hear --propose            read-only: print catalog items (with any
                               derived candidate and documented default),
                               Step 0 gh-cli / git-remote-host /
                               execution-environment evidence, and
                               helper-runtime evidence as JSON. Exit 0.
  --hear --apply --answers <file>
                               validate a JSON object mapping catalog
                               item id -> confirmed value against the
                               catalog and the transcript schema, then
                               print the confirmed transcript. Exit 0
                               valid; 1 a required id is missing, an id
                               is unknown, or a value is not one of that
                               item's options (nothing is written
                               either way).
  --hear (no --propose/--apply)
                               interactive TTY wizard over the same 21
                               items; shows each item's explanation,
                               accepts empty input to confirm the shown
                               default, and prints the same transcript
                               shape as --apply. Exit 2 when stdin/stdout
                               is not a TTY.
  --target <dir>               target repository (default: current directory)
  --allow-root <dir>           additionally confine --target to this root,
                               on top of the current working directory
                               (#2216); repeat for more than one. A
                               filesystem root removes this confinement
                               guarantee entirely; a narrower but still
                               broad value (e.g. a home directory)
                               substantially widens it instead.
  --answers <file>              path to the --apply answers JSON file
  --help, -h                    show this help

--record-policy (#2282): consumes a confirmed --hear transcript's
policy-kind answers. Post-import only: --target must already contain
.github/idd/config.json. Refuses (exit 2) to edit ONBOARDING.md,
CLAUDE.md, AGENTS.md, or GEMINI.md -- or any other --write-policy-doc
destination -- unless it is absent, is already this generator's own
unedited prior output, or --force is passed (#3292). The destination
must also resolve inside --target with no symlinked or otherwise
non-directory ancestor and no non-plain-file leaf; --force cannot
override that part of the check, only the content-differs refusal.
The same ancestor/leaf check applies to .github/idd/config.json itself.

  --record-policy --transcript <file> --target <dir>
                               dry-run (default): print the JSON verdict
                               (config.json patch + filled Markdown
                               policy-decisions template) without
                               writing anything.
  --apply                      merge the patch into .github/idd/config.json
                               and write it. helperRuntime is omitted
                               when the confirmed profile is
                               instructions-only; skipIssueAuthorApprovalGate
                               is written true only when the operator
                               opted out. Docs-only answers (critique-loop
                               profile, credential scope, issue-authoring
                               companion, up-to-date-head ruleset,
                               bootstrap execution mode) and the
                               claim-timing / idd-label-names meta-choices
                               never become invented config keys -- they
                               appear in the filled Markdown template only.
  --write-policy-doc <path>    also write the filled Markdown template to
                               <path> (--apply only); without this flag the
                               template is stdout-only. The written file
                               carries a trailing generated-document
                               sentinel (an HTML comment with a content
                               hash) the anti-clobber check above reads on
                               a later run; the stdout-only JSON verdict's
                               policyDocument field never carries it.
  --force                       allow --write-policy-doc to overwrite an
                               existing destination that is not this
                               generator's own unedited output (has no
                               effect without --write-policy-doc).
  --issue-mediated              record the issue-authoring companion as
                               \`not installed\` in the policy document,
                               regardless of the transcript value.
  --target <dir>               target repository (default: current directory)
  --allow-root <dir>           additionally confine --target to this root,
                               on top of the current working directory
                               (#2216); repeat for more than one. A
                               filesystem root removes this confinement
                               guarantee entirely; a narrower but still
                               broad value (e.g. a home directory)
                               substantially widens it instead.
  --transcript <file>          path to the confirmed --hear transcript
  --help, -h                    show this help

--install-user-global and --uninstall (#4245): put the instruction payload
and the issue-authoring and idd-spec-audit skills into the current user's
own directories, and take them out again. They call the install and
uninstall operations of user-global-install.mts and write nothing else.
Install records each path it creates in a receipt under the data root
($XDG_DATA_HOME/idd-skill, else ~/.local/share/idd-skill); uninstall
removes only what the receipt lists and what still matches it, and refuses
the whole run before any removal when a listed file was edited. Each path
is reported on stdout as create, change, keep, or remove. A refusal or a
failure goes to stderr as "idd-onboard: refuse: ..." or "idd-onboard:
fail: ..." and names the path (or variable) it stopped at. After a
successful install the two
user-level commands that put the helpers on PATH are printed (npm install
-g and pnpm add -g, each naming the commit archive, since the package is not
published); this CLI never runs them. A path install kept without recording
it, such as an unlisted skill copy, version directory, or current link, is
named after the plan with its move-aside recovery.
These modes take no --target, --source, --profile, --hold, --force,
--apply, or --allow-root, and are exclusive with the other stages; any
such flag is a usage error (exit 2) and nothing is written.

Install never creates the directory above a root it installs into (for
example ~/.agents or ~/.local/share), so a missing one is a refusal.

Install and uninstall refuse a symbolic link on the path to a root. From the
root you name (HOME, XDG_DATA_HOME, the parent of CODEX_HOME, XDG_CONFIG_HOME)
down to each install root, any link is refused, whoever owns it. Above that
root a link is refused unless root owns it, so system links such as /var ->
/private/var still work; a link root owns is trusted, which is an open risk.
To continue, replace a refused link with the real directory, or for a new
install name the real path (HOME, XDG_DATA_HOME, CODEX_HOME, XDG_CONFIG_HOME).
An install made through a refused link cannot be uninstalled until the link is
replaced by the real directory. Who owns a link is as the filesystem reports.

Exit codes: 0 done (or planned, with --dry-run); 1 the run refused before
writing anything, or failed after a clean plan (the cause is named on
stderr; install rolls back what it wrote when it can and names anything it
left behind, and install is idempotent, so fix the named cause and rerun;
an uninstall that stops partway does not roll back, and the receipt then
lists what remains for the rerun); 2 usage error.

  --install-user-global             install the payload, skills, and receipt
  --harness <list>                  comma-separated claude, codex, opencode
                                     (default: all three); chooses only which
                                     entry files are edited
  --uninstall                       remove what the receipt lists; it takes no
                                     --harness and acts only on that list
  --dry-run                         print the plan without writing anything
  --help, -h                        show this help
`);
}
