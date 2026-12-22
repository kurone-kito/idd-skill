// idd-generated-from: src/scripts/marker-helpers.mts
//
// The scripts/marker-helpers.mjs copy is generated from the .mts source
// named above by `pnpm run build`. Edit the .mts source, never the
// generated .mjs. See docs/typescript-sources.md.
//
// Operational-marker rendering and parsing (wave 1 of the protocol-helpers
// split; see #1209): the render*/parse* functions for the claim, watermark,
// baseline, advisory-wait, forced-handoff, and external-check-waiver
// HTML-comment markers, plus the marker-field validation helpers they
// share. The protocol-helpers module re-exports every name below (a plain
// `export * from` re-export), so existing call sites are unaffected.
//
// Layering: this module MUST NOT import from protocol-helpers — that would
// form an import cycle, since protocol-helpers imports from here. Gate-level
// aggregation that folds many markers together with trust/policy context
// (summarizeExternalCheckWaivers, summarizeAdvisoryWaitMarkers,
// resolveLatestReviewWatermark, deriveIddAgentLogins, and friends) stays in
// protocol-helpers on purpose: those depend on the broader trusted-actor
// resolution machinery there (normalizeTrustedMarkerLogins and friends), and
// moving them here would force exactly that forbidden back-import. Only the
// single-marker parse/render primitives move in this wave.

import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { parseF4HeadProofBody } from './f4-head-proof.mts';
import { createMarkerRegex, escapeRegex } from './marker-regex.mts';

/** Operational marker matcher entry. */
export interface OperationalMarker {
  label: string;
  pattern: RegExp;
  /**
   * Anchored `^` at the same position as `pattern`'s token, but token-only
   * (no field validation, no trailing anchor): matches whenever the body's
   * first bytes (after `operationalMarkerPrefixByStart`'s `trimStart()`)
   * are this marker's literal label, regardless of what -- if anything --
   * follows it or how its fields are shaped. Required on every entry (#1720)
   * so `operationalMarkerPrefixByStart()` never needs a lower-fidelity
   * case-sensitive `normalized.startsWith(candidate.label)` fallback; must
   * carry the exact same `i` flag as `pattern` -- a dedicated test asserts
   * that parity for every `OPERATIONAL_MARKERS` entry. Deliberately **not**
   * the same regex as `malformedPrefixPattern` below: that field validates
   * the full field grammar, which is stricter than the token-only match
   * this field replaces, and reusing it here would newly un-filter
   * field-broken bodies (e.g. `<!-- claimed-by: -->`) that are filtered
   * today.
   */
  startPattern: RegExp;
  /**
   * Anchored at the same `^` position as `pattern`, with the same field
   * validation, but without the trailing `OPTIONAL_IDD_VISIBLE_NOTE_PATTERN`
   * group and `$` end anchor: matches whenever the body's first bytes are a
   * structurally valid marker token (see #1316), regardless of what -- if
   * anything -- follows it. `detectMalformedOperationalMarker` uses the gap
   * between this and `pattern` to tell three cases apart:
   *   - `pattern` matches -> well-formed marker: token, then either nothing
   *     more or exactly one well-formed single-line note, and nothing else.
   *   - `pattern` fails but this matches -> marker-shaped prefix: the token
   *     itself is valid, but the body does not match `pattern` all the way
   *     to the end, for **any** reason -- content appended directly after
   *     the token with no note at all, content appended after an otherwise-
   *     valid note, a note that does not satisfy the required note grammar
   *     (e.g. missing the required `IDD` word), more than one note, or any
   *     other departure from the canonical token-then-optional-single-note
   *     shape. This is the malformed case this issue surfaces; it is
   *     deliberately broader than any single illustrative example (such as
   *     "appended content after a valid note") might suggest.
   *   - Neither matches -> not marker-shaped at all, including a marker
   *     merely quoted or embedded mid-prose (anti-spoofing: both patterns
   *     require the token to be the literal first bytes of the body, so a
   *     preamble before it defeats both).
   * Defined for the markers that end in a token and an optional single note
   * (`claimed-by`, `unclaimed-by`, `activation-nonce`, `idd-hold`,
   * `idd-f4-head-proof`, `review-watermark`, `review-baseline`,
   * `zero-accepted-path-a-gate`); `advisory-wait`, `forced-handoff`, and
   * `idd-external-check-waiver` do not use the shared note-optional grammar
   * this field targets.
   */
  malformedPrefixPattern?: RegExp;
}

/** Parsed `<!-- claimed-by: ... -->` claim marker. */
export interface ParsedClaimMarker {
  agentId: string;
  claimId: string;
  supersedes: string;
  branch: string;
  createdAt: string;
}

/**
 * Parsed `<!-- activation-nonce: ... -->` marker: a session-local token
 * posted alongside a claim-id at activation time (both an ordinary fresh
 * claim and a forced-handoff adopt-verbatim reconciliation), so a second,
 * independent activation of the same claim-id can be distinguished even
 * though nothing else differs between the two sessions' observed state.
 */
export interface ParsedActivationNonceMarker {
  agentId: string;
  claimId: string;
  nonce: string;
  createdAt: string;
}

/** Parsed `<!-- unclaimed-by: ... -->` release marker. */
export interface ParsedReleaseMarker {
  agentId: string;
  claimId: string;
}

/** Parsed claim-id-less marker retained for legacy routing compatibility. */
export interface ParsedLegacyClaimMarker {
  agentId: string;
  /**
   * The comment's GitHub `created_at`, never the embedded timestamp --
   * `idd-overview-core.instructions.md` ("Thresholds") and
   * `idd-claim.instructions.md` ("Legacy claim migration") both require
   * staleness and ordering decisions to ignore the embedded value, since it
   * is chosen by the posting agent's own (potentially skewed) clock.
   */
  createdAt: string;
  branch: string;
  /**
   * The raw timestamp embedded in the legacy marker body, retained only for
   * marker-shape diagnostics. Never feed this into a staleness or ordering
   * decision -- use `createdAt` instead. `null` when the embedded value did
   * not parse as a valid timestamp.
   */
  embeddedTimestamp: string | null;
}

/** Minimal event shape consumed by the legacy claim-state resolver. */
export interface LegacyClaimEventLike {
  body?: string | null;
  createdAt?: string | null;
}

/** Resolved legacy claim/release pair from normalized comment events. */
export interface LegacyClaimState {
  claim: ParsedLegacyClaimMarker | null;
  released: boolean;
  releasedClaim: ParsedLegacyClaimMarker | null;
}

/** Parsed `<!-- forced-handoff: {...} -->` marker payload. */
export interface ParsedForcedHandoffMarker {
  oldAgentId: string;
  oldClaimId: string;
  newAgentId: string;
  newClaimId: string;
  branch: string;
  linkedPr?: string;
  forcedBy: string;
  reason: string;
  timestamp: string;
  contextScope: string;
  createdAt?: string;
}

/** Parsed `<!-- idd-external-check-waiver: ... -->` marker. */
export interface ParsedExternalCheckWaiver {
  agentId: string;
  /**
   * The marker's positional claim-id field, verbatim (case preserved). May
   * be an arbitrary claim id, or the case-insensitive literal sentinel
   * `none` (#1905) declaring a deliberately claimless waiver -- the
   * consumer (`summarizeExternalCheckWaivers` in `protocol-helpers.mts`)
   * decides whether the sentinel applies by comparing
   * `claimId.toLowerCase() === 'none'` against its own resolved active
   * claim; this parser does not special-case the token.
   */
  claimId: string;
  headSha: string;
  checkSelector: string;
  reason: string;
  expiresAt: string;
  createdAt: string;
  /**
   * Optional trailing `run-id:{run-id}` field (kurone-kito/idd-skill#2657):
   * the posting GitHub Actions run's own `GITHUB_RUN_ID`, carried verbatim
   * (never percent-encoded/decoded -- it is a numeric run id, not free
   * text). Empty string when the marker predates this field or omits it;
   * every existing person-authored waiver has no `run-id:` and keeps
   * parsing identically. The consumer
   * (`self-referential-bootstrap-auto` trust check in
   * `advisory-convergence.mts`) resolves this against the live
   * `GET /repos/{owner}/{repo}/actions/runs/{run-id}` response; this
   * parser only recovers the wire value.
   */
  runId: string;
}

/**
 * Parsed `<!-- idd-provider-outage-declaration: ... -->` marker (#2320): a
 * repository-scoped, time-boxed outage relief declaration posted to the
 * configured `providerOutage.declarationTarget` issue. Validity (actor
 * authority, expiry) is evaluated by the caller from these raw fields --
 * this parser only recovers the wire shape, mirroring
 * {@link ParsedExternalCheckWaiver}.
 */
export interface ParsedProviderOutageDeclaration {
  actor: string;
  service: string;
  startedAt: string;
  expiresAt: string;
  createdAt: string;
}

/**
 * Parsed `<!-- idd-provider-outage-advanced: ... -->` marker (#2320): one
 * record of a pull request advanced under an active outage declaration,
 * posted to the same declaration-target issue so a post-recovery sweep can
 * list every pull request that needs its advisory review re-requested.
 * HEAD-pinned by `headSha`.
 */
export interface ParsedProviderOutageAdvancement {
  actor: string;
  prNumber: number;
  headSha: string;
  declaredAt: string;
  createdAt: string;
}

/**
 * Parsed `<!-- idd-provider-outage-park: ... -->` marker (#2321): posted on
 * the parked pull request itself (unlike the declaration-target-scoped
 * markers above) when its sole blocker is a `providerHealth` verdict of
 * `unavailable` for `service`. `issueNumber` names the originating issue
 * whose claim was released on entry, so a later resume re-claims the right
 * target without re-parsing the pull request body's closing keyword.
 */
export interface ParsedProviderOutagePark {
  actor: string;
  issueNumber: number;
  service: string;
  headSha: string;
  claimId: string;
  parkedAt: string;
  blockers: string[];
  createdAt: string;
}

/**
 * Parsed `<!-- idd-local-validation-evidence: ... -->` marker (#2323): a
 * HEAD-pinned record that a configured local command set (typically
 * `pre-push-validate`) ran against this exact commit and produced
 * `outcome`. `covers` names the required GitHub check names this run is
 * asserted to substitute evidence for -- never a claim that any platform
 * check itself passed. Recency is read from the comment's own `createdAt`
 * (never an embedded timestamp), mirroring
 * {@link ParsedProviderOutageAdvancement}.
 */
export interface ParsedLocalValidationEvidence {
  actor: string;
  headSha: string;
  commandSet: string;
  covers: string[];
  outcome: 'pass' | 'fail';
  createdAt: string;
}

export type ScopeOverrunEffort = 'S' | 'M' | 'L';

interface ScopeOverrunRecordBase {
  agentId: string;
  issueNumber: number;
  effort: ScopeOverrunEffort;
  candidateFiles: string[];
}

/** Pre-push scope-overrun snapshot; PR fields are absent by design. */
export interface ParsedPrePushScopeOverrunRecord
  extends ScopeOverrunRecordBase {
  kind: 'pre-push';
}

/** Post-push scope-overrun snapshot bound to one PR branch and full HEAD. */
export interface ParsedPostPushScopeOverrunRecord
  extends ScopeOverrunRecordBase {
  kind: 'post-push';
  pullRequestNumber: number;
  branch: string;
  headSha: string;
}

export type ParsedScopeOverrunRecord =
  | ParsedPrePushScopeOverrunRecord
  | ParsedPostPushScopeOverrunRecord;

/** Comment fields required to resolve scope-overrun and decision evidence. */
export interface ScopeOverrunEvidenceComment {
  /** GitHub issue-comment id, used only to break same-second ordering ties. */
  id?: number | string | null;
  /** GitHub server timestamp, used to select the active append-only record. */
  createdAt?: string | null;
  body?: string | null;
  authorLogin?: string | null;
  /** Only explicit null proves the body has not been edited. */
  lastEditedAt?: string | null;
}

export type ScopeOverrunEvidenceStatus =
  | 'absent'
  | 'invalid'
  | 'pending'
  | 'accepted';

export type ScopeOverrunEvidenceReason =
  | 'no-record'
  | 'record-untrusted'
  | 'record-edited-or-unknown'
  | 'record-malformed'
  | 'record-issue-mismatch'
  | 'record-conflict'
  | 'decision-without-record'
  | 'decision-untrusted'
  | 'decision-agent-authored'
  | 'decision-edited-or-unknown'
  | 'decision-malformed'
  | 'decision-conflict'
  | 'no-decision'
  | 'pre-push-record-has-no-head'
  | 'decision-head-mismatch'
  | 'current-head-unavailable'
  | 'current-head-mismatch'
  | 'accepted';

export interface ScopeOverrunEvidenceResolution {
  status: ScopeOverrunEvidenceStatus;
  reason: ScopeOverrunEvidenceReason;
  record: ParsedScopeOverrunRecord | null;
  decisionHeadSha: string | null;
}

interface ScopeOverrunCommentOrder {
  createdAtMs: number;
  id: number;
}

function scopeOverrunCommentOrder(
  comment: ScopeOverrunEvidenceComment,
): ScopeOverrunCommentOrder | null {
  const createdAt = comment?.createdAt;
  if (
    typeof createdAt !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(createdAt)
  ) {
    return null;
  }
  const createdAtMs = Date.parse(createdAt);
  const id = normalizePositiveIntegerToken(
    typeof comment?.id === 'number' ? String(comment.id) : comment?.id,
  );
  return Number.isFinite(createdAtMs) && id !== null
    ? { createdAtMs, id }
    : null;
}

function latestScopeOverrunValue<T>(
  entries: Array<{
    comment: ScopeOverrunEvidenceComment;
    value: T;
  }>,
): T | null {
  const ordered: Array<{
    comment: ScopeOverrunEvidenceComment;
    value: T;
    order: ScopeOverrunCommentOrder;
  }> = [];
  for (const entry of entries) {
    const order = scopeOverrunCommentOrder(entry.comment);
    if (!order) {
      return null;
    }
    ordered.push({ ...entry, order });
  }
  ordered.sort(
    (left, right) =>
      left.order.createdAtMs - right.order.createdAtMs ||
      left.order.id - right.order.id,
  );
  for (let index = 1; index < ordered.length; index += 1) {
    if (
      ordered[index - 1].order.createdAtMs ===
        ordered[index].order.createdAtMs &&
      ordered[index - 1].order.id === ordered[index].order.id
    ) {
      return null;
    }
  }
  return ordered.at(-1)?.value ?? null;
}

function normalizeScopeOverrunFiles(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0) {
    return null;
  }
  const files: string[] = [];
  for (const entry of value) {
    const file = typeof entry === 'string' ? entry : '';
    if (!file || /[`\r\n\uFFFD]/u.test(file)) {
      return null;
    }
    if (
      file !== file.trim() ||
      file.startsWith('/') ||
      /^[A-Za-z]:/u.test(file) ||
      file.includes('\\') ||
      /[\p{Cc}\p{Zl}\p{Zp}]/u.test(file) ||
      file
        .split('/')
        .some((segment) => !segment || segment === '.' || segment === '..')
    ) {
      return null;
    }
    files.push(file);
  }
  if (new Set(files).size !== files.length) {
    return null;
  }
  return files.sort((left, right) =>
    Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8')),
  );
}

/**
 * Render the append-only scope-overrun snapshot for an issue. The first
 * record has only issue scope; the optional PR tuple is all-or-nothing and
 * binds the snapshot to one branch and full observed HEAD.
 */
export function renderScopeOverrunRecordComment(payload: {
  markerPrefix?: unknown;
  agentId?: unknown;
  issueNumber?: unknown;
  effort?: unknown;
  candidateFiles?: unknown;
  pullRequestNumber?: unknown;
  branch?: unknown;
  headSha?: unknown;
}): string {
  const markerPrefix = normalizeNonWhitespaceToken(payload?.markerPrefix);
  const agentId = normalizeNonWhitespaceToken(payload?.agentId);
  const issueNumber = normalizePositiveIntegerToken(payload?.issueNumber);
  const effort = String(payload?.effort ?? '').trim();
  const candidateFiles = normalizeScopeOverrunFiles(payload?.candidateFiles);
  const pullRequestNumber =
    payload?.pullRequestNumber === undefined ||
    payload?.pullRequestNumber === null ||
    payload?.pullRequestNumber === ''
      ? null
      : normalizePositiveIntegerToken(payload.pullRequestNumber);
  const branch =
    payload?.branch === undefined || payload?.branch === null
      ? ''
      : normalizeNonWhitespaceToken(payload.branch);
  const headSha =
    payload?.headSha === undefined || payload?.headSha === null
      ? ''
      : normalizeNonWhitespaceToken(payload.headSha).toLowerCase();
  const hasAnyPullRequestField =
    payload?.pullRequestNumber !== undefined ||
    payload?.branch !== undefined ||
    payload?.headSha !== undefined;
  const hasCompletePullRequestFields =
    pullRequestNumber !== null &&
    Boolean(branch) &&
    /^[0-9a-f]{40}$/.test(headSha);
  if (
    !markerPrefix ||
    !agentId ||
    issueNumber === null ||
    (effort !== 'S' && effort !== 'M' && effort !== 'L') ||
    !candidateFiles ||
    (hasAnyPullRequestField && !hasCompletePullRequestFields)
  ) {
    throw new Error(
      'invalid scope overrun record payload: provide a marker prefix, agent ID, positive issue number, S/M/L effort, a non-empty array of unique repository-relative POSIX paths, and either no PR fields or a PR number, branch, and full 40-character HEAD together',
    );
  }
  const files = encodeURIComponent(JSON.stringify(candidateFiles));
  const postFields = hasCompletePullRequestFields
    ? ` pr=${pullRequestNumber} branch=${encodeURIComponent(branch)} head=${headSha}`
    : '';
  const codeSpan = String.fromCharCode(0x60);
  const postNote = hasCompletePullRequestFields
    ? `; PR #${pullRequestNumber}, branch \`${branch}\`, HEAD \`${headSha}\``
    : '';
  const visibleFiles = candidateFiles
    .map((file) => codeSpan + file + codeSpan)
    .join(', ');
  const visibleNote =
    '_' +
    agentId +
    ': scope overrun snapshot for issue #' +
    issueNumber +
    ' (' +
    effort +
    '; candidate files: ' +
    visibleFiles +
    postNote +
    ') — IDD automation marker. Do not edit._';
  const record =
    `<!-- ${markerPrefix}-scope-overrun: v1 agent=${agentId} issue=${issueNumber} ` +
    `effort=${effort} files=${files}${postFields} -->`;
  return [record, '', visibleNote].join('\n');
}

/** Parse a canonical scope-overrun record using the configured marker prefix. */
export function parseScopeOverrunRecordComment(
  body: string,
  markerPrefix: string,
): ParsedScopeOverrunRecord | null {
  const prefix = normalizeNonWhitespaceToken(markerPrefix);
  if (!prefix || typeof body !== 'string') {
    return null;
  }
  const match = body.match(
    new RegExp(
      `^<!-- ${escapeRegex(prefix)}-scope-overrun: v1 agent=(\\S+) issue=(\\d+) ` +
        `effort=([SML]) files=(\\S+)(?: pr=(\\d+) branch=(\\S+) head=([0-9a-f]{40}))? -->\\n\\n`,
    ),
  );
  if (!match) {
    return null;
  }
  const agentId = normalizeNonWhitespaceToken(match[1]);
  const issueNumber = normalizePositiveIntegerToken(match[2]);
  const effort = match[3] as ScopeOverrunEffort;
  let candidateFiles: unknown;
  try {
    candidateFiles = JSON.parse(decodeURIComponent(match[4]));
  } catch {
    return null;
  }
  const files = normalizeScopeOverrunFiles(candidateFiles);
  if (
    !agentId ||
    issueNumber === null ||
    !files ||
    JSON.stringify(candidateFiles) !== JSON.stringify(files)
  ) {
    return null;
  }
  let parsed: ParsedScopeOverrunRecord;
  if (
    match[5] === undefined &&
    match[6] === undefined &&
    match[7] === undefined
  ) {
    parsed = {
      kind: 'pre-push',
      agentId,
      issueNumber,
      effort,
      candidateFiles: files,
    };
  } else {
    const pullRequestNumber = normalizePositiveIntegerToken(match[5]);
    let branch = '';
    try {
      branch = decodeURIComponent(match[6] ?? '');
    } catch {
      return null;
    }
    const normalizedBranch = normalizeNonWhitespaceToken(branch);
    const headSha = normalizeNonWhitespaceToken(match[7]).toLowerCase();
    if (
      pullRequestNumber === null ||
      !normalizedBranch ||
      !/^[0-9a-f]{40}$/.test(headSha)
    ) {
      return null;
    }
    parsed = {
      kind: 'post-push',
      agentId,
      issueNumber,
      effort,
      candidateFiles: files,
      pullRequestNumber,
      branch: normalizedBranch,
      headSha,
    };
  }
  try {
    return renderScopeOverrunRecordComment({
      markerPrefix: prefix,
      agentId: parsed.agentId,
      issueNumber: parsed.issueNumber,
      effort: parsed.effort,
      candidateFiles: parsed.candidateFiles,
      ...(parsed.kind === 'post-push'
        ? {
            pullRequestNumber: parsed.pullRequestNumber,
            branch: parsed.branch,
            headSha: parsed.headSha,
          }
        : {}),
    }) === body.trimEnd()
      ? parsed
      : null;
  } catch {
    return null;
  }
}

function isScopeOverrunRecordShaped(
  body: string,
  markerPrefix: string,
): boolean {
  return new RegExp(
    `^<!--\\s*${escapeRegex(markerPrefix)}-scope-overrun\\b`,
    'i',
  ).test(body.trimStart());
}

function isScopeOverrunDecisionShaped(body: string): boolean {
  return body.trimStart().startsWith('Scope decision:');
}

function hasIddAgentAuthoredMarker(body: string): boolean {
  return /<!--\s*idd-agent-authored\s*:/i.test(body);
}

function scopeOverrunResolution(
  status: ScopeOverrunEvidenceStatus,
  reason: ScopeOverrunEvidenceReason,
  record: ParsedScopeOverrunRecord | null = null,
  decisionHeadSha: string | null = null,
): ScopeOverrunEvidenceResolution {
  return { status, reason, record, decisionHeadSha };
}

/**
 * Resolve trusted, unedited scope evidence and an owner's exact-head
 * decision. A decision-shaped comment carrying the self-reported
 * `idd-agent-authored` marker is rejected even when its GitHub author is
 * trusted. The marker is operational attribution, not authentication.
 * Ordinary issue-body edits are intentionally not an input, so they cannot
 * rewrite the effort or candidate-file snapshot.
 */
// audit:ignore-dead-export: public evidence resolver for downstream claim/resume/readiness checks; those callers are outside #4674
export function resolveScopeOverrunEvidence(options: {
  comments?: ScopeOverrunEvidenceComment[];
  markerPrefix?: unknown;
  trustedMarkerLogins?: unknown;
  issueNumber?: unknown;
  currentHeadSha?: unknown;
}): ScopeOverrunEvidenceResolution {
  const markerPrefix = normalizeNonWhitespaceToken(options?.markerPrefix);
  const issueNumber = normalizePositiveIntegerToken(options?.issueNumber);
  if (!markerPrefix || issueNumber === null) {
    return scopeOverrunResolution('invalid', 'record-malformed');
  }
  const trusted = new Set(
    (Array.isArray(options?.trustedMarkerLogins)
      ? options.trustedMarkerLogins
      : []
    )
      .map((login) => normalizeNonWhitespaceToken(login).toLowerCase())
      .filter(Boolean),
  );
  const records: Array<{
    record: ParsedScopeOverrunRecord;
    comment: ScopeOverrunEvidenceComment;
  }> = [];
  const decisions: Array<{
    headSha: string;
    comment: ScopeOverrunEvidenceComment;
  }> = [];
  let hasDecision = false;

  for (const comment of options?.comments ?? []) {
    const body = typeof comment?.body === 'string' ? comment.body : '';
    if (isScopeOverrunRecordShaped(body, markerPrefix)) {
      const authorLogin = normalizeNonWhitespaceToken(comment?.authorLogin);
      if (!authorLogin || !trusted.has(authorLogin.toLowerCase())) {
        return scopeOverrunResolution('invalid', 'record-untrusted');
      }
      if (comment?.lastEditedAt !== null) {
        return scopeOverrunResolution('invalid', 'record-edited-or-unknown');
      }
      if (!scopeOverrunCommentOrder(comment)) {
        return scopeOverrunResolution('invalid', 'record-malformed');
      }
      const record = parseScopeOverrunRecordComment(body, markerPrefix);
      if (!record) {
        return scopeOverrunResolution('invalid', 'record-malformed');
      }
      if (record.issueNumber !== issueNumber) {
        return scopeOverrunResolution('invalid', 'record-issue-mismatch');
      }
      records.push({ record, comment });
    }
    if (isScopeOverrunDecisionShaped(body)) {
      hasDecision = true;
      if (hasIddAgentAuthoredMarker(body)) {
        return scopeOverrunResolution('invalid', 'decision-agent-authored');
      }
      const authorLogin = normalizeNonWhitespaceToken(comment?.authorLogin);
      if (!authorLogin || !trusted.has(authorLogin.toLowerCase())) {
        return scopeOverrunResolution('invalid', 'decision-untrusted');
      }
      if (comment?.lastEditedAt !== null) {
        return scopeOverrunResolution('invalid', 'decision-edited-or-unknown');
      }
      if (!scopeOverrunCommentOrder(comment)) {
        return scopeOverrunResolution('invalid', 'decision-malformed');
      }
      const firstLine = body.split(/\r?\n/, 1)[0];
      const match = firstLine.match(
        /^Scope decision: accept head ([0-9a-f]{40})$/,
      );
      if (!match) {
        return scopeOverrunResolution('invalid', 'decision-malformed');
      }
      decisions.push({ headSha: match[1], comment });
    }
  }

  if (records.length === 0 && !hasDecision) {
    return scopeOverrunResolution('absent', 'no-record');
  }
  if (records.length === 0) {
    return scopeOverrunResolution('invalid', 'decision-without-record');
  }
  const prePush = records.filter(
    (
      entry,
    ): entry is {
      record: ParsedPrePushScopeOverrunRecord;
      comment: ScopeOverrunEvidenceComment;
    } => entry.record.kind === 'pre-push',
  );
  const postPush = records.filter(
    (
      entry,
    ): entry is {
      record: ParsedPostPushScopeOverrunRecord;
      comment: ScopeOverrunEvidenceComment;
    } => entry.record.kind === 'post-push',
  );
  const sameSnapshot = (
    left: ScopeOverrunRecordBase,
    right: ScopeOverrunRecordBase,
  ) =>
    left.issueNumber === right.issueNumber &&
    left.effort === right.effort &&
    left.candidateFiles.length === right.candidateFiles.length &&
    left.candidateFiles.every(
      (file, index) => file === right.candidateFiles[index],
    );
  if (
    prePush.some((entry) => !sameSnapshot(entry.record, records[0].record)) ||
    postPush.some((entry) => !sameSnapshot(entry.record, records[0].record)) ||
    new Set(
      postPush.map((entry) =>
        JSON.stringify([entry.record.pullRequestNumber, entry.record.branch]),
      ),
    ).size > 1
  ) {
    return scopeOverrunResolution('invalid', 'record-conflict');
  }
  const postPushHeads = new Set(postPush.map((entry) => entry.record.headSha));
  let record: ParsedScopeOverrunRecord | null =
    postPush[0]?.record ?? prePush[0]?.record ?? null;
  if (postPushHeads.size > 1) {
    const latestRecord = latestScopeOverrunValue(
      postPush.map((entry) => ({
        comment: entry.comment,
        value: entry.record,
      })),
    );
    if (!latestRecord) {
      return scopeOverrunResolution('invalid', 'record-conflict');
    }
    record = latestRecord;
  }
  const decisionHeads = new Set(decisions.map((decision) => decision.headSha));
  let decisionHeadSha: string | null = decisions[0]?.headSha ?? null;
  if (decisionHeads.size > 1) {
    decisionHeadSha = latestScopeOverrunValue(
      decisions.map((decision) => ({
        comment: decision.comment,
        value: decision.headSha,
      })),
    );
    if (!decisionHeadSha) {
      return scopeOverrunResolution('invalid', 'decision-conflict', record);
    }
  }
  if (decisionHeads.size === 0) {
    return scopeOverrunResolution('pending', 'no-decision', record);
  }
  if (record?.kind !== 'post-push') {
    return scopeOverrunResolution(
      'invalid',
      'pre-push-record-has-no-head',
      record,
      decisionHeadSha,
    );
  }
  if (decisionHeadSha !== record.headSha) {
    return scopeOverrunResolution(
      'pending',
      'decision-head-mismatch',
      record,
      decisionHeadSha,
    );
  }
  const currentHeadSha = normalizeNonWhitespaceToken(
    options?.currentHeadSha,
  ).toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(currentHeadSha)) {
    return scopeOverrunResolution(
      'pending',
      'current-head-unavailable',
      record,
      decisionHeadSha,
    );
  }
  if (currentHeadSha !== record.headSha) {
    return scopeOverrunResolution(
      'pending',
      'current-head-mismatch',
      record,
      decisionHeadSha,
    );
  }
  return scopeOverrunResolution(
    'accepted',
    'accepted',
    record,
    decisionHeadSha,
  );
}

/**
 * Parsed `<!-- idd-out-of-loop: ... -->` marker (kurone-kito/idd-skill#3328):
 * dedicated, explicit authorization evidence that a PR runs outside the IDD
 * claim loop (today, only the documented issue-mediated bootstrap PR --
 * `reason` is a closed one-value enum on purpose, see
 * {@link renderOutOfLoopMarker}). `prNumber` binds the marker to the exact
 * PR it must be posted on -- `classifyPrLoopMembership`
 * (`protocol-helpers.mts`) rejects a marker whose `prNumber` names a
 * different PR, even one otherwise trusted and unedited. `at` is the
 * poster-supplied authorization timestamp (never used for ordering or
 * trust -- mirrors {@link ParsedProviderOutageAdvancement}'s `declaredAt`);
 * `createdAt` is the comment's own GitHub `created_at`, which
 * `isTrustEvidenceComment`'s edit-state check (via `lastEditedAt`, not this
 * field) actually gates trust on.
 */
export interface ParsedOutOfLoopMarker {
  agentId: string;
  prNumber: number;
  reason: string;
  at: string;
  createdAt: string;
}

/**
 * Parsed `<!-- idd-hold: ... -->` marker (kurone-kito/idd-skill#4310): the
 * stamped record a delegated worker posts on its claimed issue when it stops
 * at a hold under the orchestrator fan-out variant (`docs/idd-workflow.md`,
 * "Hold marker"). Informational only: it never starts, ends, releases, or
 * transfers a claim, so the claim parsers deliberately do not read it.
 * `createdAt` is the comment's GitHub `created_at`, the clock the hold-start
 * and ordering rules use. `timestamp` is the poster-supplied value embedded in
 * the body; it is kept for diagnostics only and must never feed an ordering,
 * hold-start, or cap decision, since the posting agent's own clock may be
 * skewed (the same rule {@link ParsedLegacyClaimMarker.embeddedTimestamp}
 * records for legacy claims).
 */
export interface ParsedHoldMarker {
  agentId: string;
  claimId: string;
  timestamp: string;
  createdAt: string;
}

/** Parsed `<!-- review-watermark: ... -->` marker. */
export interface ParsedReviewWatermark {
  agentId: string;
  claimId: string;
  headSha: string;
  maxActivityUpdatedAt: string;
  totalItemCount: number;
  latestCiCompletedAt: string;
  baseRef: string | null;
  createdAt: string;
}

/**
 * Parsed bound `advisory-wait-recovery: ...` marker (#1572): the extended
 * shape that additionally binds the active claim and the attempt number,
 * distinguishing it from the plain-text
 * `{agentId} {headSha} {timestamp}` legacy form (still valid and still
 * matched by `OPERATIONAL_MARKERS`, but not parseable by
 * {@link parseAdvisoryRecoveryComment}, which requires the bound suffix). The
 * `attempt` field is a diagnostic only -- a caller counting completed
 * recovery cycles counts trusted, claim-bound, head-bound *markers*, never
 * trusts the largest embedded `attempt` value, mirroring how embedded
 * timestamps never move the terminal clock (see
 * `buildCopilotRecoverySummary` in advisory-wait-state.mts).
 */
export interface ParsedAdvisoryRecoveryMarker {
  agentId: string;
  headSha: string;
  timestamp: string;
  claimId: string;
  attempt: number;
  createdAt: string;
}

/**
 * Parsed `review-ack: ...` marker (#2050/#2754). Plain 3-field shape
 * (agent, HEAD SHA, timestamp) -- same family shape as `advisory-wait:` /
 * `advisory-reroll:`, no claim/attempt binding.
 */
export interface ParsedReviewAckMarker {
  agentId: string;
  headSha: string;
  timestamp: string;
  createdAt: string;
}

/**
 * Parsed `copilot-unavailable: ...` terminal marker (#1572). Same bound
 * shape as {@link ParsedAdvisoryRecoveryMarker} (agent, claim, HEAD, attempt
 * number) -- this marker has no legacy unbound form, so every field is
 * always required. Posting this marker is out of this issue's scope (the
 * sibling execution/routing tracks own that); this defines the wire
 * contract only.
 */
export interface ParsedCopilotUnavailableMarker {
  agentId: string;
  headSha: string;
  timestamp: string;
  claimId: string;
  attempt: number;
  createdAt: string;
}

const ISO8601_UTC_PATTERN = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/;
const OPTIONAL_IDD_VISIBLE_NOTE_PATTERN = String.raw`(?:\s*|\s*\n\s*_[^\n]*\bIDD\b[^\n]*_\s*)`;
const LEGACY_CLAIM_PATTERN =
  /^<!--\s*claimed-by:\s+(\S+)\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)\s+branch:\s+([^\s>]+)\s*-->(?:\s*|\s*\n\s*_[^\n]*\bIDD\b[^\n]*_\s*)$/i;
const LEGACY_RELEASE_PATTERN =
  /^<!--\s*unclaimed-by:\s+(\S+)\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)\s*-->(?:\s*|\s*\n\s*_[^\n]*\bIDD\b[^\n]*_\s*)$/i;

const OPERATIONAL_MARKER_ENTRIES: OperationalMarker[] = [
  {
    label: '<!-- claimed-by:',
    pattern:
      /^<!--\s*claimed-by:\s+\S+\s+\S+\s+supersedes:\s+\S+\s+\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z\s+branch:\s+[^\s>]+\s*-->(?:\s*|\s*\n\s*_[^\n]*\bIDD\b[^\n]*_\s*)$/i,
    startPattern: /^<!--\s*claimed-by:/i,
    malformedPrefixPattern:
      /^<!--\s*claimed-by:\s+\S+\s+\S+\s+supersedes:\s+\S+\s+\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z\s+branch:\s+[^\s>]+\s*-->/i,
  },
  {
    label: '<!-- unclaimed-by:',
    pattern:
      /^<!--\s*unclaimed-by:\s+\S+\s+\S+\s+\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z\s*-->(?:\s*|\s*\n\s*_[^\n]*\bIDD\b[^\n]*_\s*)$/i,
    startPattern: /^<!--\s*unclaimed-by:/i,
    malformedPrefixPattern:
      /^<!--\s*unclaimed-by:\s+\S+\s+\S+\s+\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z\s*-->/i,
  },
  {
    label: '<!-- activation-nonce:',
    pattern:
      /^<!--\s*activation-nonce:\s+\S+\s+\S+\s+\S+\s+\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z\s*-->(?:\s*|\s*\n\s*_[^\n]*\bIDD\b[^\n]*_\s*)$/i,
    startPattern: /^<!--\s*activation-nonce:/i,
    malformedPrefixPattern:
      /^<!--\s*activation-nonce:\s+\S+\s+\S+\s+\S+\s+\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z\s*-->/i,
  },
  {
    // kurone-kito/idd-skill#4310: held-worker marker (`docs/idd-workflow.md`,
    // "Hold marker"). Issue-scoped and informational: recognized here so it
    // reads as IDD automation rather than human discussion, but never part of
    // claim-family resolution. Both identifiers use the same grammar as
    // `renderHoldMarker` and `parseHoldMarker` (no whitespace, and no `<!--`
    // or `-->` inside the token), so a body whose identifier closes the HTML
    // comment early is not recognized as a hold marker here either.
    label: '<!-- idd-hold:',
    pattern:
      /^<!--\s*idd-hold:\s+(?:(?!<!--|-->)\S)+\s+(?:(?!<!--|-->)\S)+\s+\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z\s*-->(?:\s*|\s*\n\s*_[^\n]*\bIDD\b[^\n]*_\s*)$/i,
    startPattern: /^<!--\s*idd-hold:/i,
    malformedPrefixPattern:
      /^<!--\s*idd-hold:\s+(?:(?!<!--|-->)\S)+\s+(?:(?!<!--|-->)\S)+\s+\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z\s*-->/i,
  },
  {
    // kurone-kito/idd-skill#4368: the F4 head-proof record a claimed session
    // posts on its issue before F4 step 3 (docs/idd-resume-detail.md, "F4
    // Head Proof"). Issue-scoped and durable. The token grammar is the v2
    // format that `renderF4HeadProofBody` (f4-head-proof.mts) emits, with no
    // whitespace and no `<!--` or `-->` inside a free-form value. The visible
    // note ("F4 head-proof marker. Do not edit.") carries no `IDD` word, so
    // the tail is the one `parseF4HeadProofBody` accepts (nothing, or one
    // italic note line) rather than the shared IDD-note grammar. A body with
    // anything else after the token is not recognized here, and
    // `malformedPrefixPattern` reports it as a malformed marker.
    label: '<!-- idd-f4-head-proof:',
    pattern:
      /^<!--\s*idd-f4-head-proof:\s+v2\s+pr=[1-9]\d*\s+claim=(?:(?!<!--|-->)\S)+\s+branch=(?:(?!<!--|-->)\S)+\s+f2=[0-9a-f]{40}\s+branch-tip=[0-9a-f]{40}\s+merge=[0-9a-f]{40}\s+head=[0-9a-f]{40}(?:\s+supersedes=[1-9]\d*)?\s*-->(?:\s*|\s*\n\s*_[^\n]*_\s*)$/i,
    startPattern: /^<!--\s*idd-f4-head-proof:/i,
    malformedPrefixPattern:
      /^<!--\s*idd-f4-head-proof:\s+v2\s+pr=[1-9]\d*\s+claim=(?:(?!<!--|-->)\S)+\s+branch=(?:(?!<!--|-->)\S)+\s+f2=[0-9a-f]{40}\s+branch-tip=[0-9a-f]{40}\s+merge=[0-9a-f]{40}\s+head=[0-9a-f]{40}(?:\s+supersedes=\S*)?\s*-->/i,
  },
  {
    label: '<!-- review-watermark:',
    pattern:
      /^<!--\s*review-watermark:\s+\S+\s+\S+\s+\S+\s+\S+\s+\d+\s+\S+(?:\s+\S+)?\s*-->(?:\s*|\s*\n\s*_[^\n]*\bIDD\b[^\n]*_\s*)$/i,
    startPattern: /^<!--\s*review-watermark:/i,
    malformedPrefixPattern:
      /^<!--\s*review-watermark:\s+\S+\s+\S+\s+\S+\s+\S+\s+\d+\s+\S+(?:\s+\S+)?\s*-->/i,
  },
  {
    label: '<!-- review-baseline:',
    pattern:
      /^<!--\s*review-baseline:\s+\S+\s+\S+\s+\S+\s*-->(?:\s*|\s*\n\s*_[^\n]*\bIDD\b[^\n]*_\s*)$/i,
    startPattern: /^<!--\s*review-baseline:/i,
    malformedPrefixPattern: /^<!--\s*review-baseline:\s+\S+\s+\S+\s+\S+\s*-->/i,
  },
  {
    // #3159: durable Zero-Accepted-PATH-A branch-sync gate state
    // (idd-review-triage.instructions.md), the same HTML-comment-plus-note
    // family as review-watermark/review-baseline above -- not folded into
    // either of those markers' own schemas because the gate's condition
    // (`a`/`b`) and HEAD SHA are a distinct durable fact from a review
    // snapshot or critique baseline. The third field is the literal
    // documented condition letter (`a` or `b`), not a generic token, so an
    // out-of-vocabulary look-alike value stays unrecognized here the same
    // way a malformed review-watermark/review-baseline body does.
    label: '<!-- zero-accepted-path-a-gate:',
    pattern:
      /^<!--\s*zero-accepted-path-a-gate:\s+\S+\s+\S+\s+[ab]\s+\S+\s*-->(?:\s*|\s*\n\s*_[^\n]*\bIDD\b[^\n]*_\s*)$/i,
    startPattern: /^<!--\s*zero-accepted-path-a-gate:/i,
    malformedPrefixPattern:
      /^<!--\s*zero-accepted-path-a-gate:\s+\S+\s+\S+\s+[ab]\s+\S+\s*-->/i,
  },
  {
    label: 'advisory-wait:',
    pattern:
      /^advisory-wait:\s+\S+\s+[0-9a-f]{40}\s+\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s*$/,
    // Case-sensitive on purpose (#1720): `pattern` above has no `/i`, so
    // `startPattern` must not gain one either -- widening this one would
    // loosen a marker family the issue explicitly requires to stay
    // case-sensitive on both paths.
    startPattern: /^advisory-wait:/,
  },
  {
    // #1572: the trailing ` claim:{claimId} attempt:{n}` suffix is OPTIONAL
    // here on purpose. The shipped AW3-R recovery flow
    // (idd-advisory-wait.instructions.md) already posts and consumes the
    // legacy 3-field form via post-idd-marker's `--type advisory-recovery`
    // and protocol-helpers.mts's `advisoryWaitMarkerMatchesHead` (which
    // matches on a prefix, so any well-formed suffix here stays compatible
    // with it unmodified). Making the suffix required would silently break
    // that live flow; making it optional keeps the legacy form recognized
    // (`operationalMarkerPrefix*`) while still letting a future bound
    // marker match here too. Only the bound form parses via
    // `parseAdvisoryRecoveryComment` -- the legacy form is recognized
    // (filtered as a trusted operational comment) but is NOT usable
    // recovery-cycle evidence (excluded from counting/anchoring).
    label: 'advisory-wait-recovery:',
    pattern:
      /^advisory-wait-recovery:\s+\S+\s+[0-9a-f]{40}\s+\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z(?:\s+claim:\S+\s+attempt:[1-9]\d*)?\s*$/,
    // Case-sensitive on purpose (#1720), same reasoning as advisory-wait:
    // above; also structurally distinct from it (the literal `:` sits right
    // after `-recovery`, so this never matches an `advisory-wait:` body).
    startPattern: /^advisory-wait-recovery:/,
  },
  {
    label: '<!-- advisory-wait:',
    pattern: /^<!--\s*advisory-wait:\s+\S+\s+[0-9a-f]{40}\s+\S+\s*-->\s*$/,
    // Case-sensitive on purpose (#1720): not one of the issue's four named
    // plain-text markers, but `pattern` above has no `/i` either, so this
    // must not gain case-insensitivity -- only the same internal-whitespace
    // tolerance after `<!--` that `pattern` already allows.
    startPattern: /^<!--\s*advisory-wait:/,
  },
  {
    // #1511: bounded same-HEAD advisory reroll request marker. PLAIN-TEXT,
    // same shape as advisory-wait: (no visible note), so it is excluded from
    // activity/currency/watermark computations exactly like advisory-wait /
    // advisory-wait-recovery already are -- otherwise the agent's own
    // reroll-request comment would pollute review-currency logic the same
    // way a stray bot ack would (see the ack-only-convergence rationale).
    // Deliberately a DISTINCT prefix from advisory-wait: so it never counts
    // toward REQUEST_CAP / REQUEST_MARKER_COUNT (separateness is a named
    // acceptance criterion of #1511).
    label: 'advisory-reroll:',
    pattern:
      /^advisory-reroll:\s+\S+\s+[0-9a-f]{40}\s+\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s*$/,
    // Case-sensitive on purpose (#1720), same reasoning as the
    // advisory-wait: entry above.
    startPattern: /^advisory-reroll:/,
  },
  {
    // #2050: disposition-aware Clause 1 escape hatch. A trusted actor posts
    // this after reading a specific primary-bot review's findings
    // (including any body-embedded `Suppressed comments (N)` section, #1880)
    // -- a whole-review acknowledgement rather than a per-finding identifier
    // scheme (see the issue's "Decision" section for why). PLAIN-TEXT, same
    // family shape as advisory-reroll: above (no visible note), for the same
    // reason: the ack comment itself must never pollute review-currency/
    // watermark computations. Same field shape as advisory-reroll:
    // (`{agentId} {headSha} {timestamp}`) -- see post-idd-marker.mts's
    // `--type review-ack`. This entry only recognizes/parses the marker's
    // shape; validity (a trusted author whose OWN `created_at` postdates the
    // latest primary-bot review's `submittedAt`) is evaluated by
    // `advisory-convergence.mts`'s `resolveHasValidReviewAck`, not here.
    label: 'review-ack:',
    pattern:
      /^review-ack:\s+\S+\s+[0-9a-f]{40}\s+\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s*$/,
    // Case-sensitive on purpose (#1720), same reasoning as the
    // advisory-wait: entry above.
    startPattern: /^review-ack:/,
  },
  {
    // #5662 (roadmap #5654): the per-head operator opt-in to skip the review
    // wait. PLAIN-TEXT, same 3-field family shape as review-ack: above
    // (`{agentId} {headSha} {timestamp}`); #5659 owns the render/parse
    // contract (`parseReviewWaitSkipMarker`) and the `post-idd-marker` type,
    // so this regex must stay the same shape as that parser's. This entry only
    // makes the shared registry recognize the marker's first bytes; sibling
    // #5666 then adds the prefix to PR_OPERATIONAL_COMMENT_PREFIXES so E1's
    // review activity excludes it. Whether the opt-in is valid for a head is
    // decided by the review-wait callers, not here.
    label: 'review-wait-skip:',
    pattern:
      /^review-wait-skip:\s+\S+\s+[0-9a-f]{40}\s+\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s*$/,
    // Case-sensitive on purpose (#1720), same reasoning as the
    // advisory-wait: entry above.
    startPattern: /^review-wait-skip:/,
  },
  {
    // #1572: brand-new terminal marker type, no legacy form to preserve, so
    // the `claim:{claimId} attempt:{n}` binding suffix is unconditionally
    // required (unlike advisory-wait-recovery: above). PLAIN-TEXT, same
    // family shape as advisory-wait: / advisory-wait-recovery: (no visible
    // note). This issue defines the render/parse contract only; deciding
    // when to post it is out of scope (owned by the sibling execution/
    // routing tracks).
    label: 'copilot-unavailable:',
    pattern:
      /^copilot-unavailable:\s+\S+\s+[0-9a-f]{40}\s+\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s+claim:\S+\s+attempt:[1-9]\d*\s*$/,
    // Case-sensitive on purpose (#1720), same reasoning as the
    // advisory-wait: entry above.
    startPattern: /^copilot-unavailable:/,
  },
  {
    label: '<!-- forced-handoff:',
    pattern: /^\s*<!--\s*forced-handoff:\s*\{[\s\S]*\}\s*-->[\s\S]*$/i,
    startPattern: /^<!--\s*forced-handoff:/i,
  },
  {
    label: '<!-- idd-external-check-waiver:',
    // kurone-kito/idd-skill#2657 (Codex review, PR #2895): the trailing
    // `run-id:` field is optional -- only `--auto-bootstrap` posts it --
    // and must be accepted here the same way
    // `parseExternalCheckWaiverComment`'s own regex already does.
    // Without this, every auto-bootstrap marker fails this shape check,
    // `operationalMarkerPrefix` returns null for it, and
    // `summarizeRegularCommentsForGate`/`summarizeDispositionEvidenceForGate`
    // misclassify the bot's own posted marker as unreplied regular
    // feedback requiring human disposition -- a comment no one will ever
    // reply to, permanently routing F2 back to E1 even after the waiver
    // makes the required check ready.
    pattern:
      /^<!--\s*idd-external-check-waiver:\s+\S+\s+\S+\s+[0-9a-f]{40}\s+check:\S+\s+reason:\S+\s+expires:\S+(?:\s+run-id:\S+)?\s*-->[\s\S]*$/i,
    startPattern: /^<!--\s*idd-external-check-waiver:/i,
  },
  {
    label: '<!-- idd-provider-outage-declaration:',
    pattern:
      /^<!--\s*idd-provider-outage-declaration:\s+\S+\s+service:\S+\s+started:\S+\s+expires:\S+\s*-->[\s\S]*$/i,
    startPattern: /^<!--\s*idd-provider-outage-declaration:/i,
  },
  {
    label: '<!-- idd-provider-outage-advanced:',
    pattern:
      /^<!--\s*idd-provider-outage-advanced:\s+\S+\s+pr:\d+\s+head:[0-9a-f]{40}\s+declared:\S+\s*-->[\s\S]*$/i,
    startPattern: /^<!--\s*idd-provider-outage-advanced:/i,
  },
  {
    label: '<!-- idd-provider-outage-park:',
    pattern:
      /^<!--\s*idd-provider-outage-park:\s+\S+\s+issue:\d+\s+service:\S+\s+head:[0-9a-f]{40}\s+claim:\S+\s+parked:\S+\s+blockers:\S+\s*-->[\s\S]*$/i,
    startPattern: /^<!--\s*idd-provider-outage-park:/i,
  },
  {
    label: '<!-- idd-local-validation-evidence:',
    pattern:
      /^<!--\s*idd-local-validation-evidence:\s+\S+\s+head:[0-9a-f]{40}\s+commands:\S+\s+covers:\S+\s+outcome:(?:pass|fail)\s*-->[\s\S]*$/i,
    startPattern: /^<!--\s*idd-local-validation-evidence:/i,
  },
  {
    label: '<!-- idd-out-of-loop:',
    pattern:
      /^<!--\s*idd-out-of-loop:\s+\S+\s+pr:\d+\s+reason:bootstrap\s+at:\S+\s*-->[\s\S]*$/i,
    startPattern: /^<!--\s*idd-out-of-loop:/i,
  },
];

/**
 * Frozen, exported view of {@link OPERATIONAL_MARKER_ENTRIES}. This array is
 * exported (and re-exported transitively via `protocol-helpers.mts`'s
 * `export * from './marker-helpers.mts'`) so tests can iterate every entry
 * for the case-flag-parity / label-correspondence invariants (#1720). The
 * `readonly OperationalMarker[]` type is compile-time only and does not
 * stop a JS consumer -- or a TS call site that casts around the type --
 * from mutating the array or an entry at runtime, which would silently
 * change marker recognition for every `operationalMarkerPrefix*` call
 * process-wide (this module's own three call sites included). `Object.freeze`
 * on both the array and each entry makes that mutation a no-op (throwing in
 * strict mode) instead of a silent, shared-state corruption.
 */
export const OPERATIONAL_MARKERS: readonly OperationalMarker[] = Object.freeze(
  OPERATIONAL_MARKER_ENTRIES.map((marker) => Object.freeze(marker)),
);

/**
 * Hide-at-post-time classification for one `OPERATIONAL_MARKERS` entry,
 * keyed by that entry's `label` (#2751/#2752). `wired` marker families
 * already have a documented pre-merge hide-at-post-time supersession rule
 * (see `docs/idd-comment-minimization.md`'s "## Timing" section); `f4-only`
 * families have no such pre-merge wiring, so the post-merge F4 cleanup
 * batch is their only cleanup path today -- concretely,
 * `audit-pr-cleanup.mts`'s generic `operationalMarkerPrefix` match against
 * comments on the merged PR, which recognizes the full
 * `OPERATIONAL_MARKERS` set directly -- the running code never parses
 * `docs/idd-comment-minimization.md`, so its own dry run never depended
 * on that document's "## Candidate Rules" list staying in sync with this
 * map. Only the manual GraphQL fallback, which has no code behind it and
 * uses that list as its literal operating procedure, was narrowed when
 * that list fell behind (caught by chatgpt-codex-connector review on PR
 * #2759, a fresh round after this fix's own docs correction introduced
 * the overclaim that both paths were affected); issue #2778 reconciled
 * the list against this map and added a mechanical drift-guard test
 * (`tests/marker-helpers-facade.test.mts`) so a future drift fails
 * closed instead of recurring silently. `excluded` families are
 * deliberately kept out of the `wired` pre-merge grouping, each for the
 * reason recorded on its own entry below. This
 * classification alone does not guarantee an F4 cleanup
 * path either: `<!-- forced-handoff:` carries an explicit F4 skip
 * (`evaluateOperationalComment` hardcodes it for that one prefix), and
 * `<!-- activation-nonce:` is issue-scoped, so F4's PR-scoped
 * `audit-pr-cleanup.mts` structurally never even sees that comment --
 * both permanently outside F4's reach, for different reasons. The
 * remaining `excluded` entries carry no explicit exemption; whether F4's
 * generic rule actually reaches each of them depends on where that family
 * is posted -- a gap their own reasons argue against, flagged for a
 * follow-up rather than fully audited or fixed by this classification
 * pass.
 */
export type MarkerHidePolicyKind = 'wired' | 'f4-only' | 'excluded';

/** One {@link MARKER_HIDE_POLICY} row: see {@link MarkerHidePolicyKind}. */
export interface MarkerHidePolicyEntry {
  readonly label: string;
  readonly policy: MarkerHidePolicyKind;
  readonly reason: string;
}

const MARKER_HIDE_POLICY_ENTRIES: readonly MarkerHidePolicyEntry[] = [
  {
    label: '<!-- claimed-by:',
    policy: 'wired',
    reason:
      'Claim chain, grouped by supersedes: claim-id lineage (idd-claim.instructions.md).',
  },
  {
    label: '<!-- unclaimed-by:',
    policy: 'wired',
    reason:
      'Claim chain, grouped by supersedes: claim-id lineage (idd-claim.instructions.md).',
  },
  {
    label: '<!-- activation-nonce:',
    policy: 'excluded',
    reason:
      "No hide-at-post-time wiring yet: idd-claim.instructions.md's takeover " +
      'minimization only targets claimed-by/unclaimed-by/heartbeat comments, ' +
      'not activation-nonce (caught by Copilot review on PR #2759). Also ' +
      'issue-scoped, not PR-scoped (posted via `post-idd-marker --type ' +
      'activation-nonce --target issue`), so unlike an ordinary f4-only ' +
      "family it has no F4 cleanup path either: audit-pr-cleanup.mts's " +
      'GraphQL fetch is bound to the merged PR number and never sees a ' +
      'comment on the separate issue (caught by chatgpt-codex-connector ' +
      'review, second round).',
  },
  {
    label: '<!-- idd-hold:',
    policy: 'excluded',
    reason:
      "Live hold-state evidence: the orchestrator's held-worker renewal rule (docs/idd-workflow.md, Hold marker) re-reads the hold start from the earliest marker in an unbroken run on every wake-up, so hiding an earlier marker would shift the start of the 72 h cap. Issue-scoped, not PR-scoped, so F4's PR-bound cleanup never reaches it either (kurone-kito/idd-skill#4310).",
  },
  {
    label: '<!-- idd-f4-head-proof:',
    policy: 'excluded',
    reason:
      "Durable F4 cleanup evidence: the proof pins the merged PR's SHAs and the local branch tip after the PR comments and the branch are gone, and F4 step 7 reads it again after cleanup, so hiding it would remove the only record. Issue-scoped, not PR-scoped, so F4's PR-bound cleanup never reaches it either (kurone-kito/idd-skill#4368).",
  },
  {
    label: '<!-- review-watermark:',
    policy: 'wired',
    reason: 'Grouped by same claim-id (idd-review-snapshot.instructions.md).',
  },
  {
    label: '<!-- review-baseline:',
    policy: 'wired',
    reason: 'Grouped by same claim-id (idd-review-snapshot.instructions.md).',
  },
  {
    label: '<!-- zero-accepted-path-a-gate:',
    policy: 'f4-only',
    reason:
      "PR-scoped like review-watermark/review-baseline above (F4's generic " +
      'audit-pr-cleanup.mts sweep structurally reaches it), but ' +
      'idd-review-triage.instructions.md defines no pre-merge same-claim ' +
      'hide-at-post-time step for it -- only "post a fresh marker... skip a ' +
      'duplicate" when the durable (a)/(b) state changes, unlike ' +
      "review-watermark/review-baseline's documented supersession rule. " +
      "Adding that wiring is a gate-design decision, out of this fix's own " +
      'scope (helper-side consistency only).',
  },
  {
    label: 'advisory-wait:',
    policy: 'wired',
    reason:
      'Advisory-wait family, grouped by embedded HEAD SHA mismatch, AW3-H (idd-advisory-wait.instructions.md).',
  },
  {
    label: 'advisory-wait-recovery:',
    policy: 'wired',
    reason:
      'Advisory-wait family, grouped by embedded HEAD SHA mismatch, AW3-H (idd-advisory-wait.instructions.md).',
  },
  {
    label: '<!-- advisory-wait:',
    policy: 'wired',
    reason:
      'Advisory-wait family (HTML-comment form), grouped by embedded HEAD SHA mismatch, AW3-H (idd-advisory-wait.instructions.md).',
  },
  {
    label: 'advisory-reroll:',
    policy: 'wired',
    reason:
      'Advisory-wait family, grouped by embedded HEAD SHA mismatch, AW3-H (idd-advisory-wait.instructions.md).',
  },
  {
    label: 'review-ack:',
    policy: 'wired',
    reason:
      'review-ack family, grouped by embedded HEAD SHA mismatch. Hidden at post time by post-idd-marker.mjs itself (code-automated, not an agent-followed instruction step, unlike the other wired families above); requires a helper runtime, so an instructions-only manual post gets no equivalent hide step yet -- roadmap #2751 Track 2 (#2754).',
  },
  {
    label: 'review-wait-skip:',
    policy: 'f4-only',
    reason:
      'Per-head operator opt-in to skip the review wait (roadmap #5654, #5662): it records the opt-in, is never hidden at post time, and so stays visible until merge. The post-merge F4 sweep minimizes it once sibling #5666 adds its prefix to PR_OPERATIONAL_COMMENT_PREFIXES; until then classifyIddPrComment still classifies it as review and F4 reaches nothing.',
  },
  {
    label: 'copilot-unavailable:',
    policy: 'wired',
    reason:
      'copilot-unavailable family, grouped by same claim: value and a strictly lower attempt: number (a same-or-higher attempt is left alone). Hidden at post time by post-idd-marker.mjs itself (code-automated, not an agent-followed instruction step, unlike the other wired families above); requires a helper runtime, so an instructions-only manual post gets no equivalent hide step yet -- roadmap #2751 Track 2 (#2754).',
  },
  {
    label: '<!-- forced-handoff:',
    policy: 'excluded',
    reason:
      'Permanent maintainer-authority audit record of a claim transfer. The only excluded family with a matching F4 exemption today: audit-pr-cleanup.mts hardcodes a skip for this prefix.',
  },
  {
    label: '<!-- idd-external-check-waiver:',
    policy: 'excluded',
    reason:
      'Maintainer-authority marker; a correct grouping key needs the embedded check: selector, and hiding a still-relevant waiver for a different check would hide live authorization (roadmap #2751 Background).',
  },
  {
    label: '<!-- idd-provider-outage-declaration:',
    policy: 'excluded',
    reason:
      'Issue-scoped, cross-PR declare/advance protocol with no clean single-PR grouping key (roadmap #2751 Background).',
  },
  {
    label: '<!-- idd-provider-outage-advanced:',
    policy: 'excluded',
    reason:
      'Issue-scoped, cross-PR declare/advance protocol with no clean single-PR grouping key (roadmap #2751 Background).',
  },
  {
    label: '<!-- idd-provider-outage-park:',
    policy: 'excluded',
    reason:
      'Supersession would need to track claim lineage the way the claim chain does, but the marker carries no supersedes: reference back to it -- a same-claim-only rule risks leaving a park marker for an already-superseded claim visible, while a lineage-aware rule risks the reverse; needs its own design pass (roadmap #2751 Background).',
  },
  {
    label: '<!-- idd-local-validation-evidence:',
    policy: 'wired',
    reason:
      'idd-local-validation-evidence family, grouped by embedded HEAD SHA mismatch (mirroring the shipped advisory-wait AW3-H rule). Hidden at post time by local-validation-evidence.mts itself (code-automated, right after its own --record --apply POST succeeds) -- roadmap #2751 Track 3 (#2755).',
  },
  {
    label: '<!-- idd-out-of-loop:',
    policy: 'excluded',
    reason:
      'Live authorization evidence for the bootstrap PR, like the idd-external-check-waiver marker above (kurone-kito/idd-skill#3328) -- pre-merge-readiness/resolve-review-thread re-read it fresh on every --claimless call, so hiding it would remove active authorization state the same way hiding a still-relevant waiver would.',
  },
];

/**
 * Wraps `map` in a brand-new, closure-backed object exposing only the
 * `ReadonlyMap<K, V>` surface -- no mutating method, and no reference to
 * `map` ever reaches the returned object's own property graph. This
 * function went through two narrower attempts first, both a `Proxy` over
 * the real `Map`, before landing here; both attempts are recorded so the
 * next reader does not retry them:
 *
 * 1. A `Proxy` whose `get` trap rejected `set`/`delete`/`clear` and bound
 *    every other method to the real underlying `map` (`Map.prototype`'s
 *    own methods require a genuine `Map` internal slot as `this`, and
 *    `Object.freeze` on a `Map` instance does not stop `#set`/`#delete`/
 *    `#clear` -- those mutate the `[[MapData]]` internal slot, not an
 *    ordinary object property, so freezing the `Map` itself was never a
 *    workable option). `forEach` needed special-casing even within this
 *    approach: `Map#forEach`'s native implementation passes its *own
 *    receiver* as the callback's third argument, so a plain bind would
 *    hand callers the real, mutable map as that argument (caught by
 *    chatgpt-codex-connector review on PR #2759; found during this fix's
 *    own E10 self-critique).
 * 2. Adding `Object.preventExtensions(map)` to close a further reflective
 *    escape from attempt 1: a `Proxy` with no `defineProperty`/`set` trap
 *    still forwards a brand-new own-property assignment straight to
 *    `target`, so a caller could define `MARKER_HIDE_POLICY.leak =
 *    function () { return this; }` and read it back through the generic
 *    function-binding `get` path, which bound it to `target` and handed
 *    back the raw, mutable map (caught by chatgpt-codex-connector review
 *    on PR #2759, a second round).
 *
 * Both attempts still shared the same flaw: the generic function-binding
 * path (`typeof value === 'function' ? value.bind(target) : value`) binds
 * *any* inherited function property to `target`, not just the ones this
 * function intended to expose. `Object.prototype.valueOf` is one such
 * property -- it is a function, it is inherited by every `Map`, and it
 * returns `this` -- so `MARKER_HIDE_POLICY.valueOf()` bound `valueOf` to
 * `target` and simply handed back the raw, mutable map, and neither
 * `preventExtensions` nor the `mutators` denylist touched it (caught by
 * `advisor()` review during this fix's own verification pass, a third
 * round). A denylist over inherited `Object.prototype` methods would be
 * a fourth patch on the same mechanism -- every fix so far has been
 * "enumerate what's dangerous," and each round found something the
 * previous enumeration missed. This rewrite instead removes the
 * mechanism the escapes have in common: there is no `target` for any
 * trap or bind call to leak, because the returned object has no relation
 * to `map` other than the closures below capturing it by reference. The
 * eight members below are exactly `ReadonlyMap<K, V>`'s interface --
 * `get`/`has`/`size`/`keys`/`values`/`entries`/`forEach`/
 * `[Symbol.iterator]` -- so nothing else is reachable to bind or leak in
 * the first place. `forEach` still substitutes the returned object for
 * its own third callback argument, matching `Map#forEach`'s documented
 * shape without the third-argument leak the earlier `Proxy` attempts had
 * to special-case. `Object.freeze` on the returned object blocks adding
 * new properties (the injection escape from attempt 2), since this is now
 * a plain object, not a `Map` -- `Object.freeze` is fully effective here.
 * The result deliberately does not satisfy `instanceof Map`; nothing in
 * this codebase relies on that, and a lookup that only ever exposes
 * `ReadonlyMap` behavior should not also claim to be a `Map` it isn't.
 */
function freezeMap<K, V>(map: Map<K, V>): ReadonlyMap<K, V> {
  const readOnlyMap: ReadonlyMap<K, V> = {
    get: (key) => map.get(key),
    has: (key) => map.has(key),
    get size() {
      return map.size;
    },
    keys: () => map.keys(),
    values: () => map.values(),
    entries: () => map.entries(),
    forEach(callbackFn, thisArg) {
      map.forEach((value, key) => {
        callbackFn.call(thisArg, value, key, readOnlyMap);
      });
    },
    [Symbol.iterator]: () => map.entries(),
  };
  return Object.freeze(readOnlyMap);
}

/**
 * Builds the frozen {@link MARKER_HIDE_POLICY} lookup from `entries`,
 * throwing if two entries share a `label` -- plain `new Map(...)`
 * construction would otherwise let the later entry silently win, hiding a
 * copy-paste mistake (a duplicate row that still names every required
 * label passes the "exactly one classification per marker" coverage test
 * in `tests/marker-helpers-facade.test.mts`, since that test only checks
 * label-set membership, not per-label uniqueness in the source array).
 * Exported so that test can also exercise the duplicate-detection path
 * directly, without needing to corrupt the real production entries (caught
 * by chatgpt-codex-connector review on PR #2759).
 */
export function buildMarkerHidePolicyMap(
  entries: readonly MarkerHidePolicyEntry[],
): ReadonlyMap<string, MarkerHidePolicyEntry> {
  const map = new Map<string, MarkerHidePolicyEntry>();
  for (const entry of entries) {
    if (map.has(entry.label)) {
      throw new Error(`duplicate hide-policy label: ${entry.label}`);
    }
    map.set(entry.label, Object.freeze(entry));
  }
  return freezeMap(map);
}

/**
 * Frozen, exported lookup from an `OPERATIONAL_MARKERS` entry's `label` to
 * its hide-at-post-time classification (#2751/#2752).
 * `tests/marker-helpers-facade.test.mts` asserts this map's key set exactly
 * matches `OPERATIONAL_MARKERS`' labels, so a future new marker family with
 * no entry here fails that test instead of silently drifting the way issue
 * #1705 did. See {@link buildMarkerHidePolicyMap} for the duplicate-label
 * guard and {@link freezeMap} for why this is a closure-backed object
 * exposing only the `ReadonlyMap<K, V>` surface, not a `Map` itself.
 */
// audit:ignore-dead-export: no production caller found by #3478's first repo-wide run; its OPERATIONAL_MARKERS parity/mutation-safety coverage lives in marker-helpers-facade.test.mts (#2752, #2759)
export const MARKER_HIDE_POLICY: ReadonlyMap<string, MarkerHidePolicyEntry> =
  buildMarkerHidePolicyMap(MARKER_HIDE_POLICY_ENTRIES);

export const IDD_AGENT_DERIVED_MARKERS: ReadonlySet<string> = new Set([
  '<!-- claimed-by:',
  '<!-- unclaimed-by:',
  '<!-- activation-nonce:',
  '<!-- idd-hold:',
  '<!-- idd-f4-head-proof:',
  '<!-- review-watermark:',
  '<!-- review-baseline:',
  '<!-- zero-accepted-path-a-gate:',
  'advisory-wait:',
  'advisory-wait-recovery:',
  '<!-- advisory-wait:',
  'advisory-reroll:',
  'review-ack:',
  'review-wait-skip:',
  'copilot-unavailable:',
  '<!-- idd-provider-outage-park:',
]);

// ---------------------------------------------------------------------------
// Review-reply identity stamp (#2135)
//
// Utterance identity on a visible E6/E13 reply body — not an E1 activity
// snapshot. Deliberately absent from OPERATIONAL_MARKERS and
// IDD_AGENT_DERIVED_MARKERS so F4 minimization never hides a stamped
// disposition as OUTDATED and deriveIddAgentLogins never treats the stamp
// as a first-bytes operational marker. The token rides AFTER the visible
// **Accepted** / **Rejected** prefix; first bytes stay the disposition.
// ---------------------------------------------------------------------------

/** Distributed default `markerPrefix` when config is absent. */
const DEFAULT_REVIEW_REPLY_MARKER_PREFIX = 'idd-skill';

/**
 * Suffix passed to {@link createMarkerRegex} for the reply-identity stamp.
 * Must not be `watermark` or `review-watermark` — those are the E1 snapshot.
 */
export const REVIEW_REPLY_STAMP_SUFFIX = 'review-reply';

function normalizeReviewReplyMarkerPrefix(markerPrefix: unknown): string {
  const trimmed = typeof markerPrefix === 'string' ? markerPrefix.trim() : '';
  return trimmed.length > 0 ? trimmed : DEFAULT_REVIEW_REPLY_MARKER_PREFIX;
}

/** Render `<!-- {prefix}-review-reply -->` for the configured marker prefix. */
export function renderReviewReplyStamp(
  markerPrefix: string = DEFAULT_REVIEW_REPLY_MARKER_PREFIX,
): string {
  return `<!-- ${normalizeReviewReplyMarkerPrefix(markerPrefix)}-${REVIEW_REPLY_STAMP_SUFFIX} -->`;
}

/**
 * True when `body` carries a prefix-aware `review-reply` stamp anywhere
 * (typically after the visible disposition). Mid-body match is required:
 * the stamp is not first-bytes. The stamp has no payload, so after the
 * shared `createMarkerRegex` hit we require the matched comment to be
 * exactly `<!-- {prefix}-review-reply -->` (optional whitespace). That
 * rejects suffix extensions such as `review-reply-extra` that `\b`
 * would otherwise accept before a hyphen.
 */
export function hasReviewReplyStamp(
  body: string,
  markerPrefix: string = DEFAULT_REVIEW_REPLY_MARKER_PREFIX,
): boolean {
  const prefix = normalizeReviewReplyMarkerPrefix(markerPrefix);
  const coarse = createMarkerRegex(prefix, REVIEW_REPLY_STAMP_SUFFIX);
  const exact = new RegExp(
    `^<!--\\s*${escapeRegex(prefix)}-${REVIEW_REPLY_STAMP_SUFFIX}\\s*-->$`,
    'i',
  );
  // createMarkerRegex is non-global and will stop at the first suffix
  // lookalike. Scan every match so an earlier `review-reply-extra` does
  // not hide a later valid stamp (and so append stays idempotent).
  const global = new RegExp(coarse.source, 'gi');
  for (const match of (body ?? '').matchAll(global)) {
    if (exact.test(match[0])) {
      return true;
    }
  }
  return false;
}

/**
 * Classify a comment as IDD-originated from the reply-identity stamp alone.
 * Ordinary human prose (`LGTM`, `thanks, fixed`) is not originated. A
 * well-formed stamp is sufficient; this does not inspect author login and
 * does not satisfy Copilot Clause 2 by itself (that still needs a valid
 * disposition body).
 */
export function isIddOriginatedReply(
  body: string,
  markerPrefix: string = DEFAULT_REVIEW_REPLY_MARKER_PREFIX,
): boolean {
  return hasReviewReplyStamp(body, markerPrefix);
}

/**
 * Append the reply-identity stamp after a visible reply body. Empty input
 * is left unchanged. Already-stamped input is not double-stamped. The
 * visible first bytes are preserved so `isDispositionComment` still matches.
 */
export function appendReviewReplyStamp(
  body: string,
  markerPrefix: string = DEFAULT_REVIEW_REPLY_MARKER_PREFIX,
): string {
  const text = body ?? '';
  if (text.trim() === '') {
    return text;
  }
  if (hasReviewReplyStamp(text, markerPrefix)) {
    return text;
  }
  return `${text.replace(/\s+$/, '')}\n\n${renderReviewReplyStamp(markerPrefix)}`;
}

const FORCED_HANDOFF_CONTEXT_SCOPES = new Set(['issue-only', 'issue-plus-pr']);
const FORCED_HANDOFF_LINKED_PR_PATTERN = /^(?:[1-9]\d*|https?:\/\/[^\s<>"]+)$/;

export function parseClaimComment(
  body: string,
  createdAt: string,
): ParsedClaimMarker | null {
  const match = body
    .trimEnd()
    .match(
      new RegExp(
        `^<!--\\s*claimed-by:\\s+(\\S+)\\s+(\\S+)\\s+supersedes:\\s+(\\S+)\\s+(${ISO8601_UTC_PATTERN.source})\\s+branch:\\s+([^\\s>]+)\\s*-->${OPTIONAL_IDD_VISIBLE_NOTE_PATTERN}$`,
        'i',
      ),
    );
  if (!match || !isValidIsoTimestamp(match[4])) {
    return null;
  }
  // #3339: the grammar above is case-insensitive (`/i`), so a trusted,
  // otherwise well-formed marker hand-composed with `supersedes: None` or
  // `supersedes: NONE` parses successfully but carries a non-lowercase
  // token. `applyClaimEvent` activates a fresh claim only when
  // `claim.supersedes === 'none'` exactly, so leaving it verbatim would
  // silently drop such a claim instead of activating it. Mirror
  // `renderClaimedByMarker`'s emit-side normalization here on the parse
  // side; a real claim ID (never a case-variant of `none`) passes through
  // unchanged.
  const supersedes = match[3].toLowerCase() === 'none' ? 'none' : match[3];
  return {
    agentId: match[1],
    claimId: match[2],
    supersedes,
    branch: match[5],
    createdAt,
  };
}

export function parseActivationNonceComment(
  body: string,
  createdAt: string,
): ParsedActivationNonceMarker | null {
  const match = body
    .trimEnd()
    .match(
      new RegExp(
        `^<!--\\s*activation-nonce:\\s+(\\S+)\\s+(\\S+)\\s+(\\S+)\\s+(${ISO8601_UTC_PATTERN.source})\\s*-->${OPTIONAL_IDD_VISIBLE_NOTE_PATTERN}$`,
        'i',
      ),
    );
  if (!match || !isValidIsoTimestamp(match[4])) {
    return null;
  }
  return {
    agentId: match[1],
    claimId: match[2],
    nonce: match[3],
    createdAt,
  };
}

/** Minimal comment shape consumed by {@link findActivationNonceWinner}. */
export interface NonceEventLike {
  body?: string | null;
  createdAt?: string | null;
}

/**
 * Resolve the winning activation nonce among `events` for `claimId`: the
 * lexicographically earliest nonce (`.sort()`) among every trusted
 * `activation-nonce` marker parsed from `events` whose `claimId` matches.
 * This is a pure function of the observed nonce *set* (not post order or
 * timestamp), so two sessions that both activated the same claim-id compute
 * the identical winner once each has re-read the same trusted comment
 * stream (#1522). `events` must already be trust-filtered by the caller --
 * this function does no author checks of its own. Returns `null` when no
 * matching `activation-nonce` marker exists -- callers must treat that as
 * "no comparison possible," not a mismatch (#1522 AC3).
 */
/** Sorted activation-nonce values in `events` for `claimId`. Empty when
 * none match. `events` must already be trust-filtered. */
export function listActivationNonces(
  events: NonceEventLike[],
  claimId: string,
): string[] {
  return events
    .map((event) =>
      parseActivationNonceComment(event.body ?? '', event.createdAt ?? ''),
    )
    .filter(
      (marker): marker is ParsedActivationNonceMarker =>
        Boolean(marker) && marker?.claimId === claimId,
    )
    .map((marker) => marker.nonce)
    .sort();
}

export function findActivationNonceWinner(
  events: NonceEventLike[],
  claimId: string,
): string | null {
  const nonces = listActivationNonces(events, claimId);
  return nonces.length > 0 ? nonces[0] : null;
}

export function parseReleaseComment(body: string): ParsedReleaseMarker | null {
  const match = body
    .trimEnd()
    .match(
      new RegExp(
        `^<!--\\s*unclaimed-by:\\s+(\\S+)\\s+(\\S+)\\s+(${ISO8601_UTC_PATTERN.source})\\s*-->${OPTIONAL_IDD_VISIBLE_NOTE_PATTERN}$`,
        'i',
      ),
    );
  if (!match || !isValidIsoTimestamp(match[3])) {
    return null;
  }
  return {
    agentId: match[1],
    claimId: match[2],
  };
}

function normalizeLegacyTimestamp(value: unknown): string | null {
  if (!value) {
    return null;
  }
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function parseLegacyClaimComment(
  body: string,
  createdAt: string,
): ParsedLegacyClaimMarker | null {
  const match = String(body ?? '')
    .trimEnd()
    .match(LEGACY_CLAIM_PATTERN);
  if (!match) {
    return null;
  }
  return {
    agentId: match[1],
    // Age this claim by the comment's own GitHub `created_at`, never the
    // embedded timestamp (see the field doc on `ParsedLegacyClaimMarker`).
    // Fall back to the raw value only when it fails to normalize, mirroring
    // the fail-open formatting behavior this replaces.
    createdAt: normalizeLegacyTimestamp(createdAt) ?? createdAt,
    branch: match[3],
    embeddedTimestamp: normalizeLegacyTimestamp(match[2]),
  };
}

export function parseLegacyReleaseComment(
  body: string,
  createdAt: string,
): {
  agentId: string;
  createdAt: string;
  embeddedTimestamp: string | null;
} | null {
  const match = String(body ?? '')
    .trimEnd()
    .match(LEGACY_RELEASE_PATTERN);
  if (!match) {
    return null;
  }
  return {
    agentId: match[1],
    // Order this release by the comment's own GitHub `created_at`, never
    // the embedded timestamp -- same rationale as the claim parser above.
    createdAt: normalizeLegacyTimestamp(createdAt) ?? createdAt,
    embeddedTimestamp: normalizeLegacyTimestamp(match[2]),
  };
}

/**
 * Resolve the latest legacy claim and its matching later release.
 *
 * Both inputs and the "later" comparison below are keyed on each comment's
 * GitHub `created_at` (via `parseLegacyClaimComment` /
 * `parseLegacyReleaseComment`), never the embedded timestamp -- a release
 * is treated as later than its claim only when the release comment's own
 * `created_at` strictly postdates the claim comment's `created_at`.
 */
export function resolveLegacyClaimState(
  events: readonly LegacyClaimEventLike[],
): LegacyClaimState {
  let latestClaim: ParsedLegacyClaimMarker | null = null;
  let latestMatchingRelease: {
    agentId: string;
    createdAt: string;
    embeddedTimestamp: string | null;
  } | null = null;
  const orderedEvents = events
    .map((event, index) => ({ event, index }))
    .sort((left, right) => {
      const leftTime = Date.parse(left.event.createdAt ?? '');
      const rightTime = Date.parse(right.event.createdAt ?? '');
      if (Number.isFinite(leftTime) && Number.isFinite(rightTime)) {
        return leftTime - rightTime || left.index - right.index;
      }
      if (Number.isFinite(leftTime)) {
        return -1;
      }
      if (Number.isFinite(rightTime)) {
        return 1;
      }
      return left.index - right.index;
    });
  for (const { event } of orderedEvents) {
    const claim = parseLegacyClaimComment(
      event.body ?? '',
      event.createdAt ?? '',
    );
    if (claim) {
      latestClaim = claim;
      latestMatchingRelease = null;
      continue;
    }
    const release = parseLegacyReleaseComment(
      event.body ?? '',
      event.createdAt ?? '',
    );
    if (
      release &&
      latestClaim &&
      release.agentId === latestClaim.agentId &&
      Number.isFinite(Date.parse(release.createdAt)) &&
      Number.isFinite(Date.parse(latestClaim.createdAt)) &&
      Date.parse(release.createdAt) > Date.parse(latestClaim.createdAt)
    ) {
      latestMatchingRelease = release;
    }
  }
  if (!latestClaim) {
    return { claim: null, released: false, releasedClaim: null };
  }
  const released = Boolean(latestMatchingRelease);
  return {
    claim: latestClaim,
    released,
    releasedClaim: released ? latestClaim : null,
  };
}

export function parseForcedHandoffComment(
  body: string,
  createdAt: string,
): ParsedForcedHandoffMarker | null {
  const trimmed = body.trimStart().trimEnd();
  const markerMatch = trimmed.match(/^<!--\s*forced-handoff:\s*/i);
  if (!markerMatch) {
    return null;
  }

  const markerEnd = trimmed.indexOf('-->');
  if (markerEnd < 0) {
    return null;
  }

  const visibleNote = trimmed.slice(markerEnd + 3);
  const visibleText = visibleNote
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<!--[\s\S]*$/g, ' ')
    .trim();
  if (!visibleText) {
    return null;
  }

  const payloadText = trimmed.slice(markerMatch[0].length, markerEnd).trim();
  let payload: unknown;
  try {
    payload = JSON.parse(payloadText);
  } catch {
    return null;
  }

  return normalizeForcedHandoffPayload(payload, { createdAt });
}

export function normalizeForcedHandoffPayload(
  payload: unknown,
  options: { createdAt?: unknown } = {},
): ParsedForcedHandoffMarker | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }
  const record = payload as Record<string, unknown>;

  if (
    hasConflictingPayloadAliases(record, 'oldAgentId', 'old-agent-id') ||
    hasConflictingPayloadAliases(record, 'oldClaimId', 'old-claim-id') ||
    hasConflictingPayloadAliases(record, 'newAgentId', 'new-agent-id') ||
    hasConflictingPayloadAliases(record, 'newClaimId', 'new-claim-id') ||
    hasConflictingPayloadAliases(record, 'forcedBy', 'forced-by') ||
    hasConflictingPayloadAliases(record, 'linkedPr', 'linked-pr') ||
    hasConflictingPayloadAliases(record, 'contextScope', 'context-scope')
  ) {
    return null;
  }

  const oldAgentId = normalizeNonWhitespaceToken(
    pickPayloadValue(record, 'oldAgentId', 'old-agent-id'),
  );
  const oldClaimId = normalizeNonWhitespaceToken(
    pickPayloadValue(record, 'oldClaimId', 'old-claim-id'),
  );
  const newAgentId = normalizeNonWhitespaceToken(
    pickPayloadValue(record, 'newAgentId', 'new-agent-id'),
  );
  const newClaimId = normalizeNonWhitespaceToken(
    pickPayloadValue(record, 'newClaimId', 'new-claim-id'),
  );
  const branch = normalizeBranchToken(pickPayloadValue(record, 'branch'));
  const forcedBy = normalizeNonWhitespaceToken(
    pickPayloadValue(record, 'forcedBy', 'forced-by'),
  );
  const reason = normalizeForcedHandoffReason(
    pickPayloadValue(record, 'reason'),
  );
  const timestamp = normalizeSecondPrecisionIsoTimestamp(
    pickPayloadValue(record, 'timestamp'),
  );
  const contextScope = normalizeContextScope(
    pickPayloadValue(record, 'contextScope', 'context-scope'),
  );
  const linkedPr = normalizeLinkedPr(
    pickPayloadValue(record, 'linkedPr', 'linked-pr'),
  );
  const createdAt = normalizeSecondPrecisionIsoTimestamp(options.createdAt);

  if (
    !oldAgentId ||
    !oldClaimId ||
    !newAgentId ||
    !newClaimId ||
    !branch ||
    !forcedBy ||
    !reason ||
    !timestamp ||
    !contextScope
  ) {
    return null;
  }

  if (oldClaimId === newClaimId) {
    return null;
  }

  if (contextScope === 'issue-plus-pr' && !linkedPr) {
    return null;
  }

  if (contextScope === 'issue-only' && linkedPr) {
    return null;
  }

  return {
    oldAgentId,
    oldClaimId,
    newAgentId,
    newClaimId,
    branch,
    ...(linkedPr ? { linkedPr } : {}),
    forcedBy,
    reason,
    timestamp,
    contextScope,
    ...(createdAt ? { createdAt } : {}),
  };
}

export function renderForcedHandoffConsentNote(payload: unknown): string {
  const normalized = normalizeForcedHandoffPayload(payload);
  if (!normalized) {
    throw new Error('invalid forced handoff payload');
  }

  if (normalized.contextScope === 'issue-plus-pr') {
    const linkedPr = normalized.linkedPr ?? '';
    const prReference = /^\d+$/.test(linkedPr) ? `#${linkedPr}` : linkedPr;
    return [
      `Forced handoff approved by ${normalized.forcedBy}. I verified that the current`,
      'owning session or agent is unavailable. This transfers ownership away',
      `from claim \`${normalized.oldClaimId}\` on branch \`${normalized.branch}\` for PR ${prReference}.`,
      'If the prior session resumes, it must stop immediately and must not',
      'push, comment, resolve review state, or merge until a maintainer',
      'reassigns ownership.',
    ].join('\n');
  }

  return [
    `Forced handoff approved by ${normalized.forcedBy}. I verified that the current`,
    'owning session or agent is unavailable. This transfers ownership away',
    `from claim \`${normalized.oldClaimId}\` on branch \`${normalized.branch}\`.`,
    'If the prior session resumes, it must stop immediately and must not',
    'push, comment, resolve review state, or merge until a maintainer',
    'reassigns ownership.',
  ].join('\n');
}

export function renderForcedHandoffComment(payload: unknown): string {
  const normalized = normalizeForcedHandoffPayload(payload);
  if (!normalized) {
    throw new Error('invalid forced handoff payload');
  }

  const markerPayload = {
    'old-agent-id': normalized.oldAgentId,
    'old-claim-id': normalized.oldClaimId,
    'new-agent-id': normalized.newAgentId,
    'new-claim-id': normalized.newClaimId,
    branch: normalized.branch,
    ...(normalized.linkedPr ? { 'linked-pr': normalized.linkedPr } : {}),
    'forced-by': normalized.forcedBy,
    reason: normalized.reason,
    timestamp: normalized.timestamp,
    'context-scope': normalized.contextScope,
  };

  return `<!-- forced-handoff: ${JSON.stringify(markerPayload)} -->\n\n${renderForcedHandoffConsentNote(normalized)}`;
}

function normalizeExternalCheckWaiverField(value: unknown): string {
  if (typeof value !== 'string') {
    return '';
  }
  const trimmed = value.trim();
  if (
    !trimmed ||
    /[\r\n]/.test(trimmed) ||
    trimmed.includes('<!--') ||
    trimmed.includes('-->')
  ) {
    return '';
  }
  return trimmed;
}

function encodeExternalCheckWaiverField(value: string): string {
  return encodeURIComponent(value);
}

function decodeExternalCheckWaiverField(value: unknown): string {
  try {
    return decodeURIComponent(String(value ?? '').trim());
  } catch {
    return '';
  }
}

function renderExternalCheckWaiverNote(normalized: {
  actor?: unknown;
  checkSelector: string;
  reason: string;
  expiresAt: string;
}): string {
  const actor = normalizeNonWhitespaceToken(normalized.actor) || 'idd-operator';
  return [
    `_${actor}: external check waiver for IDD F phase on \`${normalized.checkSelector}\``,
    `until \`${normalized.expiresAt}\` (reason: ${normalized.reason})._`,
  ].join(' ');
}

export function renderExternalCheckWaiverComment(
  payload:
    | {
        agentId?: unknown;
        claimId?: unknown;
        headSha?: unknown;
        checkSelector?: unknown;
        check?: unknown;
        reason?: unknown;
        expiresAt?: unknown;
        expires?: unknown;
        actor?: unknown;
        /** kurone-kito/idd-skill#2657: optional trailing `run-id:` field --
         * see {@link ParsedExternalCheckWaiver.runId}. Omitted/empty renders
         * the marker exactly as before this field existed. */
        runId?: unknown;
      }
    | null
    | undefined,
): string {
  const agentId = normalizeNonWhitespaceToken(payload?.agentId);
  const claimId = normalizeNonWhitespaceToken(payload?.claimId);
  const headSha = normalizeNonWhitespaceToken(payload?.headSha).toLowerCase();
  const checkSelector = normalizeExternalCheckWaiverField(
    payload?.checkSelector ?? payload?.check,
  );
  const reason = normalizeExternalCheckWaiverField(payload?.reason);
  const expiresAt = normalizeIsoTimestamp(
    payload?.expiresAt ?? payload?.expires,
  );
  const runId = normalizeNonWhitespaceToken(payload?.runId);

  if (
    !agentId ||
    !claimId ||
    !/^[0-9a-f]{40}$/.test(headSha) ||
    !checkSelector ||
    !reason ||
    !expiresAt
  ) {
    throw new Error('invalid external check waiver payload');
  }

  const encodedCheck = encodeExternalCheckWaiverField(checkSelector);
  const encodedReason = encodeExternalCheckWaiverField(reason);
  const runIdSuffix = runId ? ` run-id:${runId}` : '';

  return [
    `<!-- idd-external-check-waiver: ${agentId} ${claimId} ${headSha} check:${encodedCheck} reason:${encodedReason} expires:${expiresAt}${runIdSuffix} -->`,
    '',
    renderExternalCheckWaiverNote({
      actor: payload?.actor,
      checkSelector,
      reason,
      expiresAt,
    }),
  ].join('\n');
}

/**
 * SHA-256 hex digest of `body`'s exact UTF-8 bytes, used to bind a
 * `idd-self-waiver-marker-*` Actions artifact (kurone-kito/idd-skill#2912,
 * round 3) to the precise content of the comment it attests, not merely
 * that comment's id. Round 2's artifact-binding closed the
 * comment-deletion forgery (an attacker deletes the genuine marker,
 * leaving a same-run-id forged sibling as the sole survivor) but left a
 * sibling gap open: `issues: write` also permits EDITING an existing
 * comment's body in place, which preserves its `id` and `createdAt` while
 * replacing the content -- round 2's check alone would still accept the
 * edited body because it only ever looked at the id.
 *
 * Every caller on both sides of this check (the posting CLI in
 * `external-check-waiver.mts`, and `advisory-convergence.mts`'s live
 * comment scan) MUST hash a body obtained the SAME way -- read back from
 * the GitHub API, not a locally-constructed string -- so an unedited
 * comment always digests identically regardless of which side computed
 * it. Hashing a writer-constructed string against a GitHub-returned one
 * risks a false-negative on any GitHub-side content normalization this
 * project does not control (trailing-newline handling, etc.). No
 * normalization is applied here for that reason: both sides are expected
 * to pass an API-returned body verbatim.
 *
 * Round 3 initially let the posting CLI hash a body observed in a LATER,
 * separate re-read (its own post-write reconcile) when available, falling
 * back to the locally-sent string only when that reconcile came up empty.
 * Copilot's review of round 3's own commit (PR #2914) found this
 * introduced a race: the later re-read is mutable in a way the original
 * POST response is not, so a same-repository `issues: write` workflow
 * that edited the genuine comment's body in the window between POST and
 * reconcile would have its forged body hashed and attested as genuine.
 * Round 4 removed that fallback entirely -- the posting CLI now hashes
 * ONLY the `body` field GitHub's create-comment response returns for the
 * exact POST that created the comment, atomically, with no such window;
 * see `ExternalCheckWaiverReport.bodyDigest`'s own doc comment
 * (external-check-waiver.mts) for the full reasoning. This follows the
 * same `bodySha256` / `body-sha256` convention
 * `authoring-owner-provenance.mts` and the issue-authoring skill already
 * use for the identical purpose (binding a marker to an exact
 * API-observed body rather than trusting an id alone).
 */
export function digestExternalCheckWaiverMarkerBody(body: string): string {
  return createHash('sha256').update(body, 'utf8').digest('hex');
}

function renderProviderOutageDeclarationNote(normalized: {
  actor: string;
  service: string;
  expiresAt: string;
}): string {
  return `_${normalized.actor}: provider outage declaration for \`${normalized.service}\` until \`${normalized.expiresAt}\` — IDD automation marker. Do not edit._`;
}

/**
 * Render a `<!-- idd-provider-outage-declaration: ... -->` marker (#2320).
 * Posted to the configured `providerOutage.declarationTarget` issue by an
 * authorized actor to open a repository-scoped, time-boxed outage relief
 * window. `service` and the free-text fields reuse the same percent-encoded,
 * newline/comment-token-safe field grammar as
 * {@link renderExternalCheckWaiverComment}.
 */
export function renderProviderOutageDeclarationComment(payload: {
  actor?: unknown;
  service?: unknown;
  startedAt?: unknown;
  expiresAt?: unknown;
}): string {
  const actor = normalizeNonWhitespaceToken(payload?.actor);
  const service = normalizeExternalCheckWaiverField(payload?.service);
  const startedAt = normalizeSecondPrecisionIsoTimestamp(payload?.startedAt);
  const expiresAt = normalizeSecondPrecisionIsoTimestamp(payload?.expiresAt);
  if (!actor || !service || !startedAt || !expiresAt) {
    throw new Error('invalid provider outage declaration payload');
  }
  const encodedService = encodeExternalCheckWaiverField(service);
  return [
    `<!-- idd-provider-outage-declaration: ${actor} service:${encodedService} started:${startedAt} expires:${expiresAt} -->`,
    '',
    renderProviderOutageDeclarationNote({ actor, service, expiresAt }),
  ].join('\n');
}

export function parseProviderOutageDeclarationComment(
  body: string,
  createdAt: string,
): ParsedProviderOutageDeclaration | null {
  const match = body
    .trimEnd()
    .match(
      new RegExp(
        `^<!--\\s*idd-provider-outage-declaration:\\s+(\\S+)\\s+service:(\\S+)\\s+started:(\\S+)\\s+expires:(\\S+)\\s*-->${OPTIONAL_IDD_VISIBLE_NOTE_PATTERN}$`,
        'i',
      ),
    );
  if (!match) {
    return null;
  }
  const actor = normalizeNonWhitespaceToken(match[1]);
  const service = normalizeExternalCheckWaiverField(
    decodeExternalCheckWaiverField(match[2]),
  );
  const startedAt = normalizeSecondPrecisionIsoTimestamp(match[3]);
  const expiresAt = normalizeSecondPrecisionIsoTimestamp(match[4]);
  if (!actor || !service || !startedAt || !expiresAt) {
    return null;
  }
  return {
    actor,
    service,
    startedAt,
    expiresAt,
    createdAt: isValidIsoTimestamp(createdAt) ? createdAt : 'none',
  };
}

/**
 * Render a `<!-- idd-provider-outage-advanced: ... -->` marker (#2320): one
 * record of a pull request advanced under an active outage declaration,
 * posted to the same declaration-target issue. `declaredAt` pins the record
 * to the specific declaration window that authorized the advancement, so a
 * post-recovery sweep can tell records from a superseded declaration apart
 * from records made under the current one.
 */
export function renderProviderOutageAdvancedComment(payload: {
  actor?: unknown;
  prNumber?: unknown;
  headSha?: unknown;
  declaredAt?: unknown;
}): string {
  const actor = normalizeNonWhitespaceToken(payload?.actor);
  const prNumber = normalizePositiveIntegerToken(payload?.prNumber);
  const headSha = normalizeNonWhitespaceToken(payload?.headSha).toLowerCase();
  const declaredAt = normalizeSecondPrecisionIsoTimestamp(payload?.declaredAt);
  if (
    !actor ||
    prNumber === null ||
    !/^[0-9a-f]{40}$/.test(headSha) ||
    !declaredAt
  ) {
    throw new Error('invalid provider outage advancement payload');
  }
  return [
    `<!-- idd-provider-outage-advanced: ${actor} pr:${prNumber} head:${headSha} declared:${declaredAt} -->`,
    '',
    `_${actor}: pull request #${prNumber} advanced under an active outage declaration — IDD automation marker. Do not edit._`,
  ].join('\n');
}

export function parseProviderOutageAdvancedComment(
  body: string,
  createdAt: string,
): ParsedProviderOutageAdvancement | null {
  const match = body
    .trimEnd()
    .match(
      new RegExp(
        `^<!--\\s*idd-provider-outage-advanced:\\s+(\\S+)\\s+pr:(\\d+)\\s+head:([0-9a-f]{40})\\s+declared:(\\S+)\\s*-->${OPTIONAL_IDD_VISIBLE_NOTE_PATTERN}$`,
        'i',
      ),
    );
  if (!match) {
    return null;
  }
  const actor = normalizeNonWhitespaceToken(match[1]);
  const prNumber = normalizePositiveIntegerToken(match[2]);
  const declaredAt = normalizeSecondPrecisionIsoTimestamp(match[4]);
  if (!actor || prNumber === null || !declaredAt) {
    return null;
  }
  return {
    actor,
    prNumber,
    headSha: match[3].toLowerCase(),
    declaredAt,
    createdAt: isValidIsoTimestamp(createdAt) ? createdAt : 'none',
  };
}

/**
 * Render a `<!-- idd-provider-outage-park: ... -->` marker (#2321). Posted
 * to the parked pull request by the holding session before it releases the
 * originating issue's claim. `service` reuses the same percent-encoded,
 * comment-token-safe field grammar as the sibling outage markers rather than
 * hard-restricting to an enum here -- the caller validates `service` against
 * `PROVIDER_HEALTH_SERVICES` (provider-health.mts) before rendering.
 * `blockers` is the caller's own `pre-merge-readiness` blocker-gate names
 * that justified eligibility (the issue's own acceptance criteria requires
 * naming "the service and the blocking evidence") -- each entry is
 * percent-encoded individually before joining with a raw `,`, matching
 * {@link renderLocalValidationEvidenceComment}'s `covers` field exactly, so
 * a gate name containing a literal comma still round-trips.
 */
export function renderProviderOutageParkComment(payload: {
  actor?: unknown;
  issueNumber?: unknown;
  service?: unknown;
  headSha?: unknown;
  claimId?: unknown;
  parkedAt?: unknown;
  blockers?: unknown;
}): string {
  const actor = normalizeNonWhitespaceToken(payload?.actor);
  const issueNumber = normalizePositiveIntegerToken(payload?.issueNumber);
  const service = normalizeExternalCheckWaiverField(payload?.service);
  const headSha = normalizeNonWhitespaceToken(payload?.headSha).toLowerCase();
  const claimId = normalizeNonWhitespaceToken(payload?.claimId);
  const parkedAt = normalizeSecondPrecisionIsoTimestamp(payload?.parkedAt);
  const blockersList = (
    Array.isArray(payload?.blockers) ? payload.blockers : []
  )
    .map((entry) => String(entry ?? '').trim())
    .filter(Boolean);
  if (
    !actor ||
    issueNumber === null ||
    !service ||
    !/^[0-9a-f]{40}$/.test(headSha) ||
    !claimId ||
    !parkedAt ||
    blockersList.length === 0
  ) {
    throw new Error('invalid provider outage park payload');
  }
  const encodedService = encodeExternalCheckWaiverField(service);
  const encodedBlockers = blockersList
    .map((entry) => encodeExternalCheckWaiverField(entry))
    .join(',');
  return [
    `<!-- idd-provider-outage-park: ${actor} issue:${issueNumber} service:${encodedService} head:${headSha} claim:${claimId} parked:${parkedAt} blockers:${encodedBlockers} -->`,
    '',
    `_${actor}: pull request parked -- \`${service}\` unavailable (blockers: ${blockersList.join(', ')}), issue #${issueNumber}'s claim released -- IDD automation marker. Do not edit._`,
  ].join('\n');
}

export function parseProviderOutageParkComment(
  body: string,
  createdAt: string,
): ParsedProviderOutagePark | null {
  const match = body
    .trimEnd()
    .match(
      new RegExp(
        `^<!--\\s*idd-provider-outage-park:\\s+(\\S+)\\s+issue:(\\d+)\\s+service:(\\S+)\\s+head:([0-9a-f]{40})\\s+claim:(\\S+)\\s+parked:(\\S+)\\s+blockers:(\\S+)\\s*-->${OPTIONAL_IDD_VISIBLE_NOTE_PATTERN}$`,
        'i',
      ),
    );
  if (!match) {
    return null;
  }
  const actor = normalizeNonWhitespaceToken(match[1]);
  const issueNumber = normalizePositiveIntegerToken(match[2]);
  const service = normalizeExternalCheckWaiverField(
    decodeExternalCheckWaiverField(match[3]),
  );
  const claimId = normalizeNonWhitespaceToken(match[5]);
  const parkedAt = normalizeSecondPrecisionIsoTimestamp(match[6]);
  // Split on the raw `,` separator BEFORE decoding each entry -- the render
  // side percent-encodes every entry individually, so a literal comma can
  // only appear here as a join separator, never inside an entry's own
  // encoded form (same invariant as parseLocalValidationEvidenceComment).
  const blockers = match[7]
    .split(',')
    .map((entry) =>
      normalizeExternalCheckWaiverField(decodeExternalCheckWaiverField(entry)),
    )
    .filter(Boolean);
  if (
    !actor ||
    issueNumber === null ||
    !service ||
    !claimId ||
    !parkedAt ||
    blockers.length === 0
  ) {
    return null;
  }
  return {
    actor,
    issueNumber,
    service,
    headSha: match[4].toLowerCase(),
    claimId,
    parkedAt,
    blockers,
    createdAt: isValidIsoTimestamp(createdAt) ? createdAt : 'none',
  };
}

/**
 * Render a `<!-- idd-local-validation-evidence: ... -->` marker (#2323).
 * Each `covers` entry is percent-encoded individually (reusing the same
 * comment-token-safe field grammar as the sibling outage markers) before
 * being joined with a raw `,`, so a check name containing a literal comma
 * still round-trips correctly -- only the join separator itself is ever a
 * raw `,` in the wire form.
 */
export function renderLocalValidationEvidenceComment(payload: {
  actor?: unknown;
  headSha?: unknown;
  commandSet?: unknown;
  covers?: unknown;
  outcome?: unknown;
}): string {
  const actor = normalizeNonWhitespaceToken(payload?.actor);
  const headSha = normalizeNonWhitespaceToken(payload?.headSha).toLowerCase();
  const commandSet = normalizeExternalCheckWaiverField(payload?.commandSet);
  const coversList = (Array.isArray(payload?.covers) ? payload.covers : [])
    .map((entry) => String(entry ?? '').trim())
    .filter(Boolean);
  const outcome = String(payload?.outcome ?? '').trim();
  if (
    !actor ||
    !/^[0-9a-f]{40}$/.test(headSha) ||
    !commandSet ||
    coversList.length === 0 ||
    (outcome !== 'pass' && outcome !== 'fail')
  ) {
    throw new Error('invalid local validation evidence payload');
  }
  const encodedCommandSet = encodeExternalCheckWaiverField(commandSet);
  // #2355 review (Copilot, CodeRabbit): encode each entry BEFORE joining --
  // encoding the joined string instead would also turn a literal comma
  // inside one entry's own name into the same `%2C` the join separator
  // produces, making a comma-containing check name indistinguishable from
  // the boundary between two entries on parse. Each encoded entry can
  // never itself contain a raw `,` (percent-encoded away), so splitting on
  // the raw `,` below is unambiguous.
  const encodedCovers = coversList
    .map((entry) => encodeExternalCheckWaiverField(entry))
    .join(',');
  return [
    `<!-- idd-local-validation-evidence: ${actor} head:${headSha} commands:${encodedCommandSet} covers:${encodedCovers} outcome:${outcome} -->`,
    '',
    `_${actor}: local validation evidence (\`${commandSet}\`, ${outcome}) for \`${headSha}\` — IDD automation marker. Do not edit._`,
  ].join('\n');
}

export function parseLocalValidationEvidenceComment(
  body: string,
  createdAt: string,
): ParsedLocalValidationEvidence | null {
  const match = body
    .trimEnd()
    .match(
      new RegExp(
        `^<!--\\s*idd-local-validation-evidence:\\s+(\\S+)\\s+head:([0-9a-f]{40})\\s+commands:(\\S+)\\s+covers:(\\S+)\\s+outcome:(pass|fail)\\s*-->${OPTIONAL_IDD_VISIBLE_NOTE_PATTERN}$`,
        'i',
      ),
    );
  if (!match) {
    return null;
  }
  const actor = normalizeNonWhitespaceToken(match[1]);
  const commandSet = normalizeExternalCheckWaiverField(
    decodeExternalCheckWaiverField(match[3]),
  );
  // Split on the raw `,` separator BEFORE decoding each entry -- the
  // matching render side percent-encodes every entry individually, so a
  // literal comma can only ever appear here as a join separator, never
  // inside an entry's own encoded form.
  const covers = match[4]
    .split(',')
    .map((entry) =>
      normalizeExternalCheckWaiverField(decodeExternalCheckWaiverField(entry)),
    )
    .filter(Boolean);
  if (!actor || !commandSet || covers.length === 0) {
    return null;
  }
  return {
    actor,
    headSha: match[2].toLowerCase(),
    commandSet,
    covers,
    outcome: match[5].toLowerCase() as 'pass' | 'fail',
    createdAt: isValidIsoTimestamp(createdAt) ? createdAt : 'none',
  };
}

/**
 * Render a `<!-- idd-out-of-loop: ... -->` marker (kurone-kito/idd-skill#3328).
 * `reason` is a closed one-value enum (`'bootstrap'` only) on purpose: the
 * Groom-hearing ruling this issue implements authorizes the marker "only for
 * the bootstrap PR", so the grammar accepts exactly `reason:bootstrap` --
 * widening this would need a fresh maintainer decision, not a payload
 * change here.
 */
export function renderOutOfLoopMarker(payload: {
  agentId?: unknown;
  prNumber?: unknown;
  reason?: unknown;
  at?: unknown;
}): string {
  const agentId = normalizeNonWhitespaceToken(payload?.agentId);
  const prNumber = normalizePositiveIntegerToken(payload?.prNumber);
  const reason = String(payload?.reason ?? '').trim();
  const at = normalizeSecondPrecisionIsoTimestamp(payload?.at);
  if (!agentId || prNumber === null || reason !== 'bootstrap' || !at) {
    throw new Error('invalid out-of-loop marker payload');
  }
  return [
    `<!-- idd-out-of-loop: ${agentId} pr:${prNumber} reason:${reason} at:${at} -->`,
    '',
    `_${agentId}: this PR runs outside the IDD claim loop -- IDD automation marker. Do not edit._`,
  ].join('\n');
}

export function parseOutOfLoopMarker(
  body: string,
  createdAt: string,
): ParsedOutOfLoopMarker | null {
  const match = body
    .trimEnd()
    .match(
      new RegExp(
        `^<!--\\s*idd-out-of-loop:\\s+(\\S+)\\s+pr:(\\d+)\\s+reason:(bootstrap)\\s+at:(\\S+)\\s*-->${OPTIONAL_IDD_VISIBLE_NOTE_PATTERN}$`,
        'i',
      ),
    );
  if (!match) {
    return null;
  }
  const agentId = normalizeNonWhitespaceToken(match[1]);
  const prNumber = normalizePositiveIntegerToken(match[2]);
  const reason = match[3].toLowerCase();
  const at = normalizeSecondPrecisionIsoTimestamp(match[4]);
  if (!agentId || prNumber === null || !at) {
    return null;
  }
  return {
    agentId,
    prNumber,
    reason,
    at,
    createdAt: isValidIsoTimestamp(createdAt) ? createdAt : 'none',
  };
}

/**
 * Parse a `<!-- idd-hold: {agent-id} {claim-id} {ISO8601} -->` marker
 * (kurone-kito/idd-skill#4310). The token must be the literal first bytes of
 * `body`, so a marker quoted or embedded after any preamble does not parse
 * (the same anti-spoofing rule as every other operational marker). Pure
 * grammar only: trust (author and edit state) and claim binding are the
 * caller's decisions, made by {@link resolveTrustedHoldMarkers} in
 * `protocol-helpers.mts`.
 */
export function parseHoldMarker(
  body: string,
  createdAt: string,
): ParsedHoldMarker | null {
  const match = body
    .trimEnd()
    .match(
      new RegExp(
        `^<!--\\s*idd-hold:\\s+(\\S+)\\s+(\\S+)\\s+(${ISO8601_UTC_PATTERN.source})\\s*-->${OPTIONAL_IDD_VISIBLE_NOTE_PATTERN}$`,
        'i',
      ),
    );
  if (!match || !isValidIsoTimestamp(match[3])) {
    return null;
  }
  // The renderer refuses an identifier that contains `<!--` or `-->`, so the
  // read side must too: such a token closes the HTML comment early, and a
  // body posted through the direct-JSON fallback could otherwise parse as a
  // hold marker for a claim it only resembles.
  const agentId = normalizeNonWhitespaceToken(match[1]);
  const claimId = normalizeNonWhitespaceToken(match[2]);
  if (!agentId || !claimId) {
    return null;
  }
  return {
    agentId,
    claimId,
    timestamp: match[3],
    createdAt: isValidIsoTimestamp(createdAt) ? createdAt : 'none',
  };
}

// --- Issue-authoring owner/publication markers (#2621) ---
//
// Three markers from the issue-authoring skill's "Authoring label lifecycle"
// protocol (docs/issue-authoring-skill.md), each using a semicolon-separated
// `key=value; key2=value2` grammar distinct from every marker above (which
// use fixed positional tokens). The issue-authoring skill still posts every
// one of these directly via its own documented HTTP path, not through a
// shared renderer here -- `authoring-publication` stays parse-only for that
// reason. `authoring-owner` and `authoring-publication-intent` additionally
// get a renderer below (#2750): not for posting, but so a byte-exact
// canonical-template match can be detected by parsing a candidate comment
// then re-rendering it from the parsed fields and comparing the result
// against the original body -- see `matchCanonicalAuthoringMarkerFamily`
// below.

/** Parsed `<!-- {prefix}-authoring-owner: ... -->` marker. */
export interface ParsedAuthoringOwnerMarker {
  target: string;
  anchor: string;
  mode:
    | 'acquire'
    | 'resume'
    | 'bootstrap'
    | 'heartbeat'
    | 'release'
    | 'release-guard'
    | 'release-complete';
  owner: string;
  set: string;
  session: string;
  bodySha256: string;
  snapshotSha256: string;
  supersedes: string;
}

/** Parsed `<!-- {prefix}-authoring-publication: ... -->` marker. */
export interface ParsedAuthoringPublicationMarker {
  target: string;
  anchor: string;
  set: string;
  session: string;
  token: string;
}

/** Parsed `<!-- {prefix}-authoring-publication-intent: ... -->` marker. */
export interface ParsedAuthoringPublicationIntentMarker {
  target: string;
  anchor: string;
  set: string;
  session: string;
  token: string;
  journal: string;
  issue: string;
  actor: string;
  state: 'pending' | 'member' | 'cleanup' | 'abandoned';
}

const AUTHORING_OWNER_MODES = new Set([
  'acquire',
  'resume',
  'bootstrap',
  'heartbeat',
  'release',
  'release-guard',
  'release-complete',
]);

const AUTHORING_PUBLICATION_INTENT_STATES = new Set([
  'pending',
  'member',
  'cleanup',
  'abandoned',
]);

// docs/issue-authoring-skill.md documents body-sha256/snapshot-sha256 as
// `<64-lowercase-hex|none>` specifically -- presence alone (accepting a
// garbage value like `body-sha256=garbage`) is not shape-valid per that
// grammar (#2628 review, Codex and Copilot both flagged this).
const AUTHORING_OWNER_DIGEST_PATTERN = /^(?:none|[0-9a-f]{64})$/;

/**
 * Parse the `field=value; field2=value2; ...` payload of a
 * `<!-- {markerPrefix}-{suffix}: ... -->` marker into a raw field map. Each
 * value is split on the first `=` only and trimmed on both sides; a field
 * with no `=` is dropped rather than treated as a key with an empty value,
 * since none of the three markers above have a valueless field. Returns
 * `null` when the marker itself is absent -- callers validate the required
 * field set and any enum values themselves, since each marker's requirement
 * differs.
 */
function parseSemicolonFieldMarker(
  body: string,
  markerPrefix: string,
  suffix: string,
): Record<string, string> | null {
  // Anchored at `^` (position 0, not "anywhere in body") and restricted to
  // same-line whitespace between `<!--` and the prefix-suffix token: the
  // contract requires each of these three markers to be an "HTML-first"
  // comment/body line, not merely present somewhere in a longer comment or
  // pasted example -- an unanchored search would also accept a marker
  // quoted after prose, inside a fenced example, or opened across a
  // newline (`<!--\nidd-skill-authoring-owner: ...`), none of which are the
  // real marker the protocol posts (#2628 review, Codex).
  // The payload capture (and its surrounding whitespace) is restricted to
  // same-line spaces/tabs -- these are "HTML-first body line" markers in
  // their entirety, not just at their opener, so a multi-line comment
  // starting at byte 0 must not parse as well-formed either (#2628 review,
  // Copilot and Codex).
  const pattern = new RegExp(
    `^<!--[ \\t]*${escapeRegex(markerPrefix)}-${suffix}:[ \\t]*([^\\r\\n]*?)[ \\t]*-->`,
    'i',
  );
  const match = body.match(pattern);
  if (!match) {
    return null;
  }
  const fields: Record<string, string> = {};
  for (const part of match[1].split(';')) {
    const separatorIndex = part.indexOf('=');
    if (separatorIndex < 0) {
      continue;
    }
    const key = part.slice(0, separatorIndex).trim();
    const value = part.slice(separatorIndex + 1).trim();
    if (key) {
      fields[key] = value;
    }
  }
  return fields;
}

export function parseAuthoringOwnerComment(
  body: string,
  markerPrefix: string,
): ParsedAuthoringOwnerMarker | null {
  const fields = parseSemicolonFieldMarker(
    body,
    markerPrefix,
    'authoring-owner',
  );
  if (!fields) {
    return null;
  }
  const mode = fields.mode;
  if (
    !fields.target ||
    !fields.anchor ||
    !AUTHORING_OWNER_MODES.has(mode) ||
    !fields.owner ||
    !fields.set ||
    !fields.session ||
    !AUTHORING_OWNER_DIGEST_PATTERN.test(fields['body-sha256'] ?? '') ||
    !AUTHORING_OWNER_DIGEST_PATTERN.test(fields['snapshot-sha256'] ?? '') ||
    !fields.supersedes
  ) {
    return null;
  }
  return {
    target: fields.target,
    anchor: fields.anchor,
    mode: mode as ParsedAuthoringOwnerMarker['mode'],
    owner: fields.owner,
    set: fields.set,
    session: fields.session,
    bodySha256: fields['body-sha256'],
    snapshotSha256: fields['snapshot-sha256'],
    supersedes: fields.supersedes,
  };
}

export function parseAuthoringPublicationComment(
  body: string,
  markerPrefix: string,
): ParsedAuthoringPublicationMarker | null {
  const fields = parseSemicolonFieldMarker(
    body,
    markerPrefix,
    'authoring-publication',
  );
  if (
    !fields?.target ||
    !fields.anchor ||
    !fields.set ||
    !fields.session ||
    !fields.token
  ) {
    return null;
  }
  return {
    target: fields.target,
    anchor: fields.anchor,
    set: fields.set,
    session: fields.session,
    token: fields.token,
  };
}

export function parseAuthoringPublicationIntentComment(
  body: string,
  markerPrefix: string,
): ParsedAuthoringPublicationIntentMarker | null {
  const fields = parseSemicolonFieldMarker(
    body,
    markerPrefix,
    'authoring-publication-intent',
  );
  if (!fields) {
    return null;
  }
  const state = fields.state;
  if (
    !fields.target ||
    !fields.anchor ||
    !fields.set ||
    !fields.session ||
    !fields.token ||
    !fields.journal ||
    !fields.issue ||
    !fields.actor ||
    !AUTHORING_PUBLICATION_INTENT_STATES.has(state)
  ) {
    return null;
  }
  return {
    target: fields.target,
    anchor: fields.anchor,
    set: fields.set,
    session: fields.session,
    token: fields.token,
    journal: fields.journal,
    issue: fields.issue,
    actor: fields.actor,
    state: state as ParsedAuthoringPublicationIntentMarker['state'],
  };
}

/**
 * Render the canonical `authoring-owner` marker body (#2750): HTML-comment
 * token + the fixed visible note, joined by a single newline -- this pair
 * carries **no** blank line between them, unlike the `claimed-by`-family
 * renderers below. This is the format the issue-authoring contract
 * (`skills/issue-authoring/references/contract.md`) now pins as canonical,
 * matching the most recently posted live instances; a real historical
 * comment from before that pin can instead use a blank-line separator
 * (confirmed live, e.g. kurone-kito/idd-skill#2706) and will correctly fail
 * to byte-exact-match -- fail-closed, not a defect (independent critique
 * pass, PR #2821). `markerPrefix` is the same value
 * `parseAuthoringOwnerComment` takes as its second argument; every other
 * field mirrors {@link ParsedAuthoringOwnerMarker}. Throws on an invalid
 * payload, matching every other renderer in this module.
 */
export function renderAuthoringOwnerMarker(payload: {
  markerPrefix?: unknown;
  target?: unknown;
  anchor?: unknown;
  mode?: unknown;
  owner?: unknown;
  set?: unknown;
  session?: unknown;
  bodySha256?: unknown;
  snapshotSha256?: unknown;
  supersedes?: unknown;
}): string {
  const markerPrefix = normalizeNonWhitespaceToken(payload?.markerPrefix);
  const target = normalizeNonWhitespaceToken(payload?.target);
  const anchor = normalizeNonWhitespaceToken(payload?.anchor);
  const mode = normalizeNonWhitespaceToken(payload?.mode);
  const modeValid = AUTHORING_OWNER_MODES.has(mode);
  const owner = normalizeNonWhitespaceToken(payload?.owner);
  const set = normalizeNonWhitespaceToken(payload?.set);
  const session = normalizeNonWhitespaceToken(payload?.session);
  const bodySha256 = normalizeNonWhitespaceToken(payload?.bodySha256);
  const bodySha256Valid = AUTHORING_OWNER_DIGEST_PATTERN.test(bodySha256);
  const snapshotSha256 = normalizeNonWhitespaceToken(payload?.snapshotSha256);
  const snapshotSha256Valid =
    AUTHORING_OWNER_DIGEST_PATTERN.test(snapshotSha256);
  const supersedes = normalizeNonWhitespaceToken(payload?.supersedes);
  if (
    !markerPrefix ||
    !target ||
    !anchor ||
    !modeValid ||
    !owner ||
    !set ||
    !session ||
    !bodySha256Valid ||
    !snapshotSha256Valid ||
    !supersedes
  ) {
    throw new Error(
      'invalid authoring-owner marker payload' +
        describeInvalidMarkerFields([
          {
            name: 'markerPrefix',
            raw: payload?.markerPrefix,
            failed: !markerPrefix,
          },
          { name: 'target', raw: payload?.target, failed: !target },
          { name: 'anchor', raw: payload?.anchor, failed: !anchor },
          { name: 'mode', raw: payload?.mode, failed: !modeValid },
          { name: 'owner', raw: payload?.owner, failed: !owner },
          { name: 'set', raw: payload?.set, failed: !set },
          { name: 'session', raw: payload?.session, failed: !session },
          {
            name: 'bodySha256',
            raw: payload?.bodySha256,
            failed: !bodySha256Valid,
          },
          {
            name: 'snapshotSha256',
            raw: payload?.snapshotSha256,
            failed: !snapshotSha256Valid,
          },
          { name: 'supersedes', raw: payload?.supersedes, failed: !supersedes },
        ]),
    );
  }
  return [
    `<!-- ${markerPrefix}-authoring-owner: target=${target}; anchor=${anchor}; mode=${mode}; owner=${owner}; set=${set}; session=${session}; body-sha256=${bodySha256}; snapshot-sha256=${snapshotSha256}; supersedes=${supersedes} -->`,
    '_Issue-authoring ownership marker. Do not edit or delete._',
  ].join('\n');
}

/**
 * Render the canonical `authoring-publication-intent` marker body (#2750),
 * mirroring {@link renderAuthoringOwnerMarker}'s contract (single-newline
 * join, `markerPrefix` as the resolved target prefix, one field per
 * {@link ParsedAuthoringPublicationIntentMarker}). Before this issue, the
 * contract documented no visible note at all for this marker family, and
 * live comments on the authoring journal (kurone-kito/idd-skill#2674)
 * drifted across three shapes in practice: no note, a blank-line-separated
 * note, and a single-newline-separated note with different wording
 * (confirmed live; independent critique pass, PR #2821). This renderer's
 * shape is the one the contract now pins as canonical going forward; none
 * of the pre-pin variants will byte-exact-match it, by design (fail-closed,
 * not retroactive cleanup). Throws on an invalid payload.
 */
export function renderAuthoringPublicationIntentMarker(payload: {
  markerPrefix?: unknown;
  target?: unknown;
  anchor?: unknown;
  set?: unknown;
  session?: unknown;
  token?: unknown;
  journal?: unknown;
  issue?: unknown;
  actor?: unknown;
  state?: unknown;
}): string {
  const markerPrefix = normalizeNonWhitespaceToken(payload?.markerPrefix);
  const target = normalizeNonWhitespaceToken(payload?.target);
  const anchor = normalizeNonWhitespaceToken(payload?.anchor);
  const set = normalizeNonWhitespaceToken(payload?.set);
  const session = normalizeNonWhitespaceToken(payload?.session);
  const token = normalizeNonWhitespaceToken(payload?.token);
  const journal = normalizeNonWhitespaceToken(payload?.journal);
  const issue = normalizeNonWhitespaceToken(payload?.issue);
  const actor = normalizeNonWhitespaceToken(payload?.actor);
  const state = normalizeNonWhitespaceToken(payload?.state);
  const stateValid = AUTHORING_PUBLICATION_INTENT_STATES.has(state);
  if (
    !markerPrefix ||
    !target ||
    !anchor ||
    !set ||
    !session ||
    !token ||
    !journal ||
    !issue ||
    !actor ||
    !stateValid
  ) {
    throw new Error(
      'invalid authoring-publication-intent marker payload' +
        describeInvalidMarkerFields([
          {
            name: 'markerPrefix',
            raw: payload?.markerPrefix,
            failed: !markerPrefix,
          },
          { name: 'target', raw: payload?.target, failed: !target },
          { name: 'anchor', raw: payload?.anchor, failed: !anchor },
          { name: 'set', raw: payload?.set, failed: !set },
          { name: 'session', raw: payload?.session, failed: !session },
          { name: 'token', raw: payload?.token, failed: !token },
          { name: 'journal', raw: payload?.journal, failed: !journal },
          { name: 'issue', raw: payload?.issue, failed: !issue },
          { name: 'actor', raw: payload?.actor, failed: !actor },
          { name: 'state', raw: payload?.state, failed: !stateValid },
        ]),
    );
  }
  return [
    `<!-- ${markerPrefix}-authoring-publication-intent: target=${target}; anchor=${anchor}; set=${set}; session=${session}; token=${token}; journal=${journal}; issue=${issue}; actor=${actor}; state=${state} -->`,
    '_Issue-authoring publication-intent record. Do not edit or delete._',
  ].join('\n');
}

/**
 * Determine whether `body` is a byte-exact canonical rendering of an
 * `authoring-owner` or `authoring-publication-intent` marker for the given
 * `markerPrefix` (#2750): parse it with {@link parseAuthoringOwnerComment} /
 * {@link parseAuthoringPublicationIntentComment}, re-render the parsed
 * fields with the matching renderer above, and require the result to equal
 * `body` exactly. A body that fails to parse, or that parses but whose
 * canonical re-rendering differs in any way -- reordered or extra fields,
 * altered spacing, trailing content, a different visible note -- is a
 * **non-match**: this function never guesses, matching the "exact-template
 * match only, fail closed" rule the hide-on-supersede step relies on. Tried
 * in `authoring-owner` then `authoring-publication-intent` order; a body
 * cannot validly match both, since each requires a different fixed marker
 * label.
 *
 * Returns the matched family name, or `null` when neither matches.
 */
export function matchCanonicalAuthoringMarkerFamily(
  body: string,
  markerPrefix: string,
): 'authoring-owner' | 'authoring-publication-intent' | null {
  const owner = parseAuthoringOwnerComment(body, markerPrefix);
  if (owner) {
    try {
      if (renderAuthoringOwnerMarker({ markerPrefix, ...owner }) === body) {
        return 'authoring-owner';
      }
    } catch {
      // A parsed field failed the renderer's own stricter validation (for
      // example internal whitespace the parser's plain trim() does not
      // reject) -- a body that cannot be reconstructed is never a safe
      // match.
    }
  }
  const intent = parseAuthoringPublicationIntentComment(body, markerPrefix);
  if (intent) {
    try {
      if (
        renderAuthoringPublicationIntentMarker({ markerPrefix, ...intent }) ===
        body
      ) {
        return 'authoring-publication-intent';
      }
    } catch {
      // Same rationale as the authoring-owner branch above.
    }
  }
  return null;
}

export type AuthoringMarkerFamily =
  | 'authoring-owner'
  | 'authoring-publication-intent';

/** One comment as {@link classifyAuthoringMarkerFamily} needs it -- the
 * narrowest shape common to both of its callers (#2935): `audit-authored-
 * issue.mts`'s network-free `AuthoringCommentInput` and `sweep-authoring-
 * markers.mts`'s GraphQL-fetched candidates each carry additional fields
 * this function never reads. */
export interface AuthoringMarkerCandidateInput {
  body: string;
  author?: string;
  isMinimized?: boolean;
}

/**
 * Result of classifying `comments` against one marker `family` for the
 * hide-on-supersede sweep (#2935; extracted from `audit-authored-
 * issue.mts`'s original `countEligibleSupersededMarkers`, which returned
 * only `eligibleIndexes.length`, so the two never drift on this rule).
 * Every field is an array of INDEXES into the original `comments` array,
 * not comments themselves, so a caller that needs the full comment (e.g.
 * to resolve a GraphQL node id for the minimize mutation) can index back
 * into its own array.
 */
export interface AuthoringMarkerFamilyClassification {
  /** Byte-exact canonical matches for `family`, in input order, regardless
   * of trust or minimization state. */
  matchIndexes: number[];
  /** Subset of {@link matchIndexes} authored by a member of
   * `trustedActors` (case-insensitive); equal to `matchIndexes` when
   * `trustedActors` is `undefined` (trust filtering disabled). */
  trustedMatchIndexes: number[];
  /** The newest (last, in input order) entry of {@link
   * trustedMatchIndexes} within EACH distinct continuity-chain identity
   * group (#3167) -- every one of these is a live marker this sweep must
   * never minimize. A "group" shares both `family` and the identity
   * {@link resolveAuthoringMarkerIdentity} resolves for it (`target=` for
   * `authoring-owner`; `target=`+`token=` for
   * `authoring-publication-intent`), so two markers of the same family
   * that name DIFFERENT targets -- even on the same shared journal issue,
   * even under the same `set=` -- are never compared against each other
   * here. In ascending index order. Empty when every identity group has
   * fewer than two trusted matches (nothing can be "superseded" without a
   * later candidate in the SAME group). */
  newestTrustedIndexes: number[];
  /** Every trusted match minus its own group's entry in {@link
   * newestTrustedIndexes}, further excluding any candidate whose
   * `isMinimized` is already `true`: the actual hide-on-supersede
   * backlog. In ascending index order. */
  eligibleIndexes: number[];
  /** Same population as {@link eligibleIndexes} but already
   * `isMinimized: true` -- not backlog, already handled. In ascending
   * index order. */
  alreadyMinimizedIndexes: number[];
  /** {@link matchIndexes} excluded from {@link trustedMatchIndexes} because
   * their author is missing or not a member of `trustedActors`. Always
   * empty when `trustedActors` is `undefined`: syntax alone never grants
   * ownership, so this set is only meaningful once a trust policy is
   * actually supplied. */
  untrustedIndexes: number[];
}

/**
 * Resolve the continuity-chain identity of one candidate comment body that
 * has ALREADY matched `family` via `matchCanonicalAuthoringMarkerFamily`
 * (#3167): `target=` alone for `authoring-owner`; `target=` and `token=`
 * combined for `authoring-publication-intent`, per
 * `workflow-boundary.md`'s "the append-only replay selects the latest
 * valid record for the exact token tuple" replay rule -- `target` alone
 * is not the fix (a same-`set=` roadmap-plus-children publishes several
 * distinct targets), and neither is `set=` alone (see the issue's
 * Background). Returns `null` when the identity fields cannot be parsed,
 * which should not occur once the byte-exact family match already holds
 * (both parsers below require exactly the fields this function reads),
 * but is handled defensively rather than assumed -- see the caller's own
 * fail-closed handling of a `null` result.
 */
function resolveAuthoringMarkerIdentity(
  body: string,
  markerPrefix: string,
  family: AuthoringMarkerFamily,
): string | null {
  if (family === 'authoring-owner') {
    return parseAuthoringOwnerComment(body, markerPrefix)?.target ?? null;
  }
  const parsed = parseAuthoringPublicationIntentComment(body, markerPrefix);
  // #3374: a raw NUL join is not injective -- a field value containing an
  // embedded NUL byte (parseSemicolonFieldMarker trims but does not reject
  // one) can make two DIFFERENT (target, token) pairs join to the same
  // string, e.g. target="A\0X",token="Y" and target="A",token="X\0Y" both
  // join to "A\0X\0Y". JSON.stringify of a fixed 2-element string array is
  // injective for ANY string content (including an empty string or one
  // containing NUL): JSON.parse is a left-inverse of JSON.stringify for a
  // well-formed string array, so its quote/backslash/control-character
  // escaping always round-trips back to the exact same two strings --
  // never a shortcut that merely happens to work because target/token are
  // non-empty here.
  return parsed ? JSON.stringify([parsed.target, parsed.token]) : null;
}

/**
 * Classify `comments` for exactly one authoring marker `family` (#2935;
 * scoped to continuity-chain identity in #3167): find every byte-exact
 * canonical match (`matchCanonicalAuthoringMarkerFamily`), determine the
 * newest match among trusted-actor authors only (per the contract's
 * "syntax alone never grants ownership" rule -- an untrusted actor's
 * later byte-exact comment must never be mistaken for the live marker to
 * keep) WITHIN EACH continuity-chain identity group
 * ({@link resolveAuthoringMarkerIdentity}) rather than across the whole
 * family, and split the rest into eligible-for-minimization vs.
 * already-minimized. `family` is matched against the RAW `comment.body`
 * (never `stripMarkdownCodeRegions`-masked), matching exactly what a live
 * `matchCanonicalAuthoringMarkerFamily` call against the real comment
 * would see. `trustedActors` left `undefined` disables trust filtering
 * entirely (every byte-exact match counts as a candidate regardless of
 * author) -- callers that need an author-trust-filtered result (both
 * current callers do) must pass a `Set` of lowercase logins.
 */
export function classifyAuthoringMarkerFamily(
  comments: readonly AuthoringMarkerCandidateInput[],
  markerPrefix: string,
  family: AuthoringMarkerFamily,
  trustedActors: ReadonlySet<string> | undefined,
): AuthoringMarkerFamilyClassification {
  const matchIndexes: number[] = [];
  const untrustedIndexes: number[] = [];
  comments.forEach((comment, index) => {
    if (
      matchCanonicalAuthoringMarkerFamily(comment.body, markerPrefix) !== family
    ) {
      return;
    }
    matchIndexes.push(index);
    if (trustedActors !== undefined) {
      const author = comment.author;
      if (
        typeof author !== 'string' ||
        !trustedActors.has(author.toLowerCase())
      ) {
        untrustedIndexes.push(index);
      }
    }
  });
  const untrustedSet = new Set(untrustedIndexes);
  const trustedMatchIndexes =
    trustedActors === undefined
      ? matchIndexes
      : matchIndexes.filter((index) => !untrustedSet.has(index));

  // Group trustedMatchIndexes by continuity-chain identity (#3167): a
  // fail-closed synthetic per-index key stands in for an unresolvable
  // identity, so such a candidate is never compared against -- and never
  // treated as superseding or superseded by -- any other candidate.
  // #3374: the fallback key is a per-index Symbol() rather than a
  // NUL-prefixed string -- a Symbol can never collide with a real
  // resolved identity string (or with another index's own Symbol), so
  // this stays exactly as unique as the prior per-index string while
  // dropping the same class of NUL-collision risk resolveAuthoringMarker
  // Identity's own join had. `groups` never escapes this function (only
  // `.values()` is read below), so widening its key type has no
  // consumer to update.
  const groups = new Map<string | symbol, number[]>();
  for (const index of trustedMatchIndexes) {
    const identity = resolveAuthoringMarkerIdentity(
      comments[index].body,
      markerPrefix,
      family,
    );
    const key = identity ?? Symbol(`unresolved-${index}`);
    const group = groups.get(key);
    if (group) {
      group.push(index);
    } else {
      groups.set(key, [index]);
    }
  }

  const newestTrustedIndexes: number[] = [];
  const eligibleIndexes: number[] = [];
  const alreadyMinimizedIndexes: number[] = [];
  for (const group of groups.values()) {
    // Fewer than two trusted matches in this SAME identity group: nothing
    // can be "superseded" without a later candidate for the same target.
    if (group.length < 2) {
      continue;
    }
    const newestInGroup = group[group.length - 1];
    newestTrustedIndexes.push(newestInGroup);
    for (const index of group) {
      if (index === newestInGroup) {
        continue;
      }
      if (comments[index].isMinimized === true) {
        alreadyMinimizedIndexes.push(index);
      } else {
        eligibleIndexes.push(index);
      }
    }
  }
  // Grouping by identity does not disturb matchIndexes/trustedMatchIndexes'
  // own ascending order, but iterating `groups.values()` can interleave
  // group membership relative to the original comment order -- restore it
  // here so every returned index list keeps the same ascending-order
  // guarantee the pre-#3167 single-group implementation provided.
  newestTrustedIndexes.sort((a, b) => a - b);
  eligibleIndexes.sort((a, b) => a - b);
  alreadyMinimizedIndexes.sort((a, b) => a - b);

  return {
    matchIndexes,
    trustedMatchIndexes,
    newestTrustedIndexes,
    eligibleIndexes,
    alreadyMinimizedIndexes,
    untrustedIndexes,
  };
}

// --- Shared markerPrefix / marker-occurrence helpers, and the
// authoring-bucket marker (moved from audit-authored-issue.mts, #3289)
// ---
//
// suitability-triage.mts already needed normalizeMarkerPrefix and
// parseAuthoringBucketMarker (both originally defined in
// audit-authored-issue.mts) to run its own local evaluators
// (evaluateSuitabilityLocal). Once audit-authored-issue.mts started
// running suitability-triage.mts's evaluateSuitabilityLocal /
// evaluateA4Viability at authoring time (#3289) to catch an A4/A4.5
// triage failure before publish instead of only at Discover time, an
// import straight back from audit-authored-issue.mts to
// suitability-triage.mts would have closed an import cycle between the
// two modules. Moving the shared pieces to this leaf module (imports
// only marker-regex.mts and node:crypto -- see the module header above)
// breaks the cycle: both audit-authored-issue.mts and
// suitability-triage.mts import from here instead of from each other.
// audit-authored-issue.mts re-exports the two functions (and the two
// types below) to keep its own pre-#3289 public surface unchanged for
// any other caller.

/** Distributed default `markerPrefix` when config is absent. */
export const DEFAULT_MARKER_PREFIX = 'idd-skill';

/**
 * Normalize an arbitrary config/CLI `markerPrefix` value: trim, and fall
 * back to {@link DEFAULT_MARKER_PREFIX} for an empty or non-string value --
 * a value with accidental leading/trailing whitespace (e.g. "idd-skill ")
 * would otherwise become a distinct prefix that never matches any real
 * marker, producing confusing false failures across every marker check.
 */
export function normalizeMarkerPrefix(prefix: unknown): string {
  const trimmed = typeof prefix === 'string' ? prefix.trim() : '';
  return trimmed.length > 0 ? trimmed : DEFAULT_MARKER_PREFIX;
}

/**
 * Count every occurrence of the `<!-- {markerPrefix}-{suffix} ... -->`
 * marker in `text`. `text` should already be code-fence/inline-span-masked
 * by the caller (e.g. `stripMarkdownCodeRegions` in
 * audit-authored-issue.mts), so a marker merely quoted in a pasted
 * template/example snippet does not count as a real occurrence.
 */
export function countMarkerOccurrences(
  text: string,
  markerPrefix: string,
  suffix: string,
): number {
  const base = createMarkerRegex(markerPrefix, suffix);
  const global = new RegExp(base.source, `${base.flags}g`);
  return [...text.matchAll(global)].length;
}

/** The two axes `authoring-bucket` may declare (#2639). */
export type AuthoringBucketMarkerValue = 'needs-decision' | 'blocked-by-human';

/**
 * Detection shape for the authored
 * `<!-- {prefix}-authoring-bucket: needs-decision|blocked-by-human -->`
 * marker, mirroring the autopilot-suitability marker's own detection
 * shape (`AutopilotSuitabilityMarkerDetection` in autopilot-suitability.mts):
 * `present` is false only when no marker appears; `value` is the single
 * coherent enum value or null (fail-safe = "no bucket") when the marker is
 * absent, an unrecognized token, or repeated with disagreeing values;
 * `malformed` is true when a marker is present but its value is not one of
 * the two recognized tokens (including a value-less marker with no token
 * at all), or it is repeated with a disagreeing value.
 */
export interface AuthoringBucketMarkerDetection {
  present: boolean;
  value: AuthoringBucketMarkerValue | null;
  malformed: boolean;
}

export function isAuthoringBucketValue(
  value: string,
): value is AuthoringBucketMarkerValue {
  return value === 'needs-decision' || value === 'blocked-by-human';
}

function isEscapedMarkerOpener(text: string, index: number): boolean {
  let backslashCount = 0;
  for (
    let cursor = index - 1;
    cursor >= 0 && text[cursor] === '\\';
    cursor -= 1
  ) {
    backslashCount += 1;
  }
  return backslashCount % 2 === 1;
}

/**
 * Canonical parser for the authored
 * `<!-- {prefix}-authoring-bucket: needs-decision|blocked-by-human -->`
 * marker. `text` must already be `stripMarkdownCodeRegions`-masked (every
 * caller in audit-authored-issue.mts passes the shared masked text, not
 * the raw body), so a marker merely quoted in prose cannot be mistaken
 * for a real one.
 *
 * Uses the same rawCount-vs-coherent-count gap the effort-marker check in
 * audit-authored-issue.mts closes for the `effort` marker: the
 * value-capturing regex below requires a non-empty token (`[^\s>]+`), so a
 * value-less marker like `<!-- {prefix}-authoring-bucket: -->` would
 * otherwise never match it at all and read as `present: false` --
 * indistinguishable from no marker (#2648 review, Copilot).
 * The opener scan is deliberately independent from the closing-comment
 * match: filtering an escaped opener after a non-greedy full-comment regex
 * has matched can consume a later live opener inside the same match.
 * Scanning every opener first keeps that later marker observable (#3548
 * review, Copilot).
 */
export function parseAuthoringBucketMarker(
  text: string,
  markerPrefix: string,
): AuthoringBucketMarkerDetection {
  // A backslash-escaped opener renders as literal text in CommonMark, so it
  // must not turn an issue's documented marker syntax into a live bucket.
  // Count the full preceding run: an even run leaves the opener live. Keep
  // this scan independent from the closing-comment match; a malformed or
  // escaped opener must not consume a later live opener.
  const openerRegex = new RegExp(
    `<!--\\s*${escapeRegex(markerPrefix)}-authoring-bucket\\b`,
    'gi',
  );
  const rawMatches = [...text.matchAll(openerRegex)].filter(
    (match) => !isEscapedMarkerOpener(text, match.index ?? 0),
  );
  const rawCount = rawMatches.length;
  if (rawCount === 0) {
    return { present: false, value: null, malformed: false };
  }
  let coherentCount = 0;
  let value: AuthoringBucketMarkerValue | null = null;
  for (const match of rawMatches) {
    const openerIndex = match.index ?? 0;
    const closeIndex = text.indexOf('-->', openerIndex + match[0].length);
    if (closeIndex < 0) {
      continue;
    }
    const content = text.slice(openerIndex + match[0].length, closeIndex);
    const tokenMatch = /^:\s*([^\s>]+)\s*$/u.exec(content);
    if (!tokenMatch) {
      continue;
    }
    coherentCount += 1;
    const raw = tokenMatch[1];
    const parsed = isAuthoringBucketValue(raw) ? raw : null;
    // Fail-safe: any invalid token, or a value disagreeing with an
    // earlier coherent one, yields no bucket.
    if (parsed === null || (value !== null && parsed !== value)) {
      return { present: true, value: null, malformed: true };
    }
    value = parsed;
  }
  if (coherentCount !== rawCount) {
    // At least one occurrence matched the raw (any-value) scan but not
    // the value-capturing one -- a value-less or otherwise malformed-shape
    // marker.
    return { present: true, value: null, malformed: true };
  }
  return { present: true, value, malformed: false };
}

// --- Per-cycle marker body renderers (#900) ---
//
// Pure, network-free renderers for the three operational markers an agent
// posts every cycle. Each returns the exact ready-to-post body (HTML marker
// token + visible "Do not edit" note); the agent still posts it via the
// documented HTTP path, so the read-only-by-default / instructions-only
// fallback is unaffected. The written formats in idd-overview-core (claim)
// and idd-review-snapshot (watermark/baseline) remain canonical.

function normalizeMarkerCount(value: unknown): string | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
  }
  const trimmed = String(value ?? '').trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  // The watermark parser reads the count back with Number.parseInt; reject
  // magnitudes beyond the safe-integer range, which would not round-trip to
  // the same value (and as a JS number would stringify to exponential form
  // that the parser's `\d+` count pattern rejects outright).
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) ? trimmed : null;
}

// `none` or a valid ISO timestamp (matching the watermark parser's
// none-or-ISO contract); null signals an invalid value the caller rejects.
function normalizeMarkerIsoOrNone(value: unknown): string | null {
  const token = normalizeNonWhitespaceToken(value);
  if (token === '' || token === 'none') {
    return 'none';
  }
  return normalizeIsoTimestamp(token) || null;
}

/**
 * Build the field-attribution suffix for a marker-payload aggregate
 * validation error (`#2247`): names every field whose check failed instead
 * of leaving the generic "invalid ... marker payload" message unattributed.
 * A field is "missing" when its raw payload value is absent, `null`, or (for
 * a string) empty after trimming; anything else that still failed its own
 * normalize/format check is "invalid" -- a non-empty but malformed value
 * (a non-ISO timestamp, a non-hex-40 SHA). Every CLI-reachable renderer
 * caller (`emit-marker.mts`, `post-idd-marker.mts`) already rejects a
 * genuinely omitted flag before this guard runs (`#1722`, `requireFlag`), so
 * this most commonly fires on the "invalid" branch in practice -- but a
 * direct (non-CLI) caller can still hit "missing", so both stay covered.
 * Returns `''` when every listed field passed (never expected to be called
 * that way, but keeps the helper a total function).
 */
function describeInvalidMarkerFields(
  fields: Array<{ name: string; raw: unknown; failed: boolean }>,
): string {
  const missing: string[] = [];
  const invalid: string[] = [];
  for (const { name, raw, failed } of fields) {
    if (!failed) {
      continue;
    }
    const rawMissing =
      raw === undefined ||
      raw === null ||
      (typeof raw === 'string' && raw.trim() === '');
    (rawMissing ? missing : invalid).push(`"${name}"`);
  }
  const parts: string[] = [];
  if (missing.length > 0) {
    parts.push(`missing ${missing.join(', ')}`);
  }
  if (invalid.length > 0) {
    parts.push(`invalid ${invalid.join(', ')}`);
  }
  return parts.length > 0 ? `: ${parts.join('; ')}` : '';
}

export function renderClaimedByMarker(payload: {
  agentId?: unknown;
  claimId?: unknown;
  supersedes?: unknown;
  timestamp?: unknown;
  branch?: unknown;
}): string {
  const agentId = normalizeNonWhitespaceToken(payload?.agentId);
  const claimId = normalizeNonWhitespaceToken(payload?.claimId);
  const supersedesToken = normalizeNonWhitespaceToken(payload?.supersedes);
  // Normalize any case-variant of the sentinel to lowercase `none`. The claim
  // grammar matches case-insensitively on both the emit side (here) and the
  // parse side (`parseClaimComment`, #3339), but the claim lifecycle
  // (`applyClaimEvent`) accepts a fresh claim only when `supersedes === 'none'`
  // exactly, so an unnormalized `None`/`NONE` on either side would round-trip
  // into a claim that is silently ignored. Real claim IDs (never a
  // case-variant of `none`) pass through verbatim.
  const supersedes =
    supersedesToken === '' || supersedesToken.toLowerCase() === 'none'
      ? 'none'
      : supersedesToken;
  const timestamp = normalizeSecondPrecisionIsoTimestamp(payload?.timestamp);
  const branch = normalizeBranchToken(payload?.branch);
  if (!agentId || !claimId || !timestamp || !branch) {
    throw new Error(
      'invalid claimed-by marker payload' +
        describeInvalidMarkerFields([
          { name: 'agentId', raw: payload?.agentId, failed: !agentId },
          { name: 'claimId', raw: payload?.claimId, failed: !claimId },
          { name: 'timestamp', raw: payload?.timestamp, failed: !timestamp },
          { name: 'branch', raw: payload?.branch, failed: !branch },
        ]),
    );
  }
  return [
    `<!-- claimed-by: ${agentId} ${claimId} supersedes: ${supersedes} ${timestamp} branch: ${branch} -->`,
    '',
    `_${agentId}: issue claim — IDD automation marker. Do not edit._`,
  ].join('\n');
}

export function renderActivationNonceMarker(payload: {
  agentId?: unknown;
  claimId?: unknown;
  nonce?: unknown;
  timestamp?: unknown;
}): string {
  const agentId = normalizeNonWhitespaceToken(payload?.agentId);
  const claimId = normalizeNonWhitespaceToken(payload?.claimId);
  const nonce = normalizeNonWhitespaceToken(payload?.nonce);
  const timestamp = normalizeSecondPrecisionIsoTimestamp(payload?.timestamp);
  if (!agentId || !claimId || !nonce || !timestamp) {
    throw new Error(
      'invalid activation-nonce marker payload' +
        describeInvalidMarkerFields([
          { name: 'agentId', raw: payload?.agentId, failed: !agentId },
          { name: 'claimId', raw: payload?.claimId, failed: !claimId },
          { name: 'nonce', raw: payload?.nonce, failed: !nonce },
          { name: 'timestamp', raw: payload?.timestamp, failed: !timestamp },
        ]),
    );
  }
  return [
    `<!-- activation-nonce: ${agentId} ${claimId} ${nonce} ${timestamp} -->`,
    '',
    `_${agentId}: claim activation nonce — IDD automation marker. Do not edit._`,
  ].join('\n');
}

export function renderReviewWatermarkMarker(payload: {
  agentId?: unknown;
  claimId?: unknown;
  headSha?: unknown;
  maxActivityAt?: unknown;
  totalItemCount?: unknown;
  ciCompletedAt?: unknown;
  baseRef?: unknown;
}): string {
  const agentId = normalizeNonWhitespaceToken(payload?.agentId);
  const claimId = normalizeNonWhitespaceToken(payload?.claimId);
  const headSha = normalizeNonWhitespaceToken(payload?.headSha).toLowerCase();
  const maxActivityAt = normalizeMarkerIsoOrNone(payload?.maxActivityAt);
  const totalItemCount = normalizeMarkerCount(payload?.totalItemCount);
  const ciCompletedAt = normalizeMarkerIsoOrNone(payload?.ciCompletedAt);
  const baseRef = payload?.baseRef;
  const baseRefValid =
    baseRef === undefined ||
    (typeof baseRef === 'string' &&
      baseRef.length > 0 &&
      !/[\s<>]/u.test(baseRef));
  const headShaValid = /^[0-9a-f]{40}$/.test(headSha);
  if (
    !agentId ||
    !claimId ||
    !headShaValid ||
    maxActivityAt === null ||
    totalItemCount === null ||
    ciCompletedAt === null ||
    !baseRefValid
  ) {
    throw new Error(
      'invalid review-watermark marker payload' +
        describeInvalidMarkerFields([
          { name: 'agentId', raw: payload?.agentId, failed: !agentId },
          { name: 'claimId', raw: payload?.claimId, failed: !claimId },
          { name: 'headSha', raw: payload?.headSha, failed: !headShaValid },
          {
            name: 'maxActivityAt',
            raw: payload?.maxActivityAt,
            failed: maxActivityAt === null,
          },
          {
            name: 'totalItemCount',
            raw: payload?.totalItemCount,
            failed: totalItemCount === null,
          },
          {
            name: 'ciCompletedAt',
            raw: payload?.ciCompletedAt,
            failed: ciCompletedAt === null,
          },
          { name: 'baseRef', raw: baseRef, failed: !baseRefValid },
        ]),
    );
  }
  const baseRefField = baseRef === undefined ? '' : ` ${baseRef as string}`;
  return [
    `<!-- review-watermark: ${agentId} ${claimId} ${headSha} ${maxActivityAt} ${totalItemCount} ${ciCompletedAt}${baseRefField} -->`,
    '',
    `_${agentId}: review triage snapshot — IDD automation marker. Do not edit._`,
  ].join('\n');
}

export function renderReviewBaselineMarker(payload: {
  agentId?: unknown;
  claimId?: unknown;
  sha?: unknown;
}): string {
  const agentId = normalizeNonWhitespaceToken(payload?.agentId);
  const claimId = normalizeNonWhitespaceToken(payload?.claimId);
  const sha = normalizeNonWhitespaceToken(payload?.sha).toLowerCase();
  const shaValid = /^[0-9a-f]{40}$/.test(sha);
  if (!agentId || !claimId || !shaValid) {
    throw new Error(
      'invalid review-baseline marker payload' +
        describeInvalidMarkerFields([
          { name: 'agentId', raw: payload?.agentId, failed: !agentId },
          { name: 'claimId', raw: payload?.claimId, failed: !claimId },
          { name: 'sha', raw: payload?.sha, failed: !shaValid },
        ]),
    );
  }
  return [
    `<!-- review-baseline: ${agentId} ${claimId} ${sha} -->`,
    '',
    `_${agentId}: critique baseline — IDD automation marker. Do not edit._`,
  ].join('\n');
}

// --- Write-side companion renderers (#1047) ---
//
// The post-idd-marker helper POSTs the same operational markers an agent emits
// per cycle, so it needs a renderer for every type it can post. claim /
// watermark / baseline already have renderers above; these three cover the
// remaining post-idd-marker types so the body formats stay single-sourced.

export function renderUnclaimedByMarker(payload: {
  agentId?: unknown;
  claimId?: unknown;
  timestamp?: unknown;
}): string {
  const agentId = normalizeNonWhitespaceToken(payload?.agentId);
  const claimId = normalizeNonWhitespaceToken(payload?.claimId);
  const timestamp = normalizeSecondPrecisionIsoTimestamp(payload?.timestamp);
  if (!agentId || !claimId || !timestamp) {
    throw new Error(
      'invalid unclaimed-by marker payload' +
        describeInvalidMarkerFields([
          { name: 'agentId', raw: payload?.agentId, failed: !agentId },
          { name: 'claimId', raw: payload?.claimId, failed: !claimId },
          { name: 'timestamp', raw: payload?.timestamp, failed: !timestamp },
        ]),
    );
  }
  return [
    `<!-- unclaimed-by: ${agentId} ${claimId} ${timestamp} -->`,
    '',
    `_${agentId}: issue claim released — IDD automation marker. Do not edit._`,
  ].join('\n');
}

/**
 * Render a `<!-- idd-hold: ... -->` marker (kurone-kito/idd-skill#4310): the
 * stamped record a delegated worker posts on its claimed issue when it stops
 * at a hold (`docs/idd-workflow.md`, "Hold marker"). The body is the token as
 * the literal first bytes, a blank line, then the standard visible note. It
 * records the hold only; it never changes who owns the claim.
 */
export function renderHoldMarker(payload: {
  agentId?: unknown;
  claimId?: unknown;
  timestamp?: unknown;
}): string {
  const agentId = normalizeNonWhitespaceToken(payload?.agentId);
  const claimId = normalizeNonWhitespaceToken(payload?.claimId);
  const timestamp = normalizeSecondPrecisionIsoTimestamp(payload?.timestamp);
  if (!agentId || !claimId || !timestamp) {
    throw new Error(
      'invalid idd-hold marker payload' +
        describeInvalidMarkerFields([
          { name: 'agentId', raw: payload?.agentId, failed: !agentId },
          { name: 'claimId', raw: payload?.claimId, failed: !claimId },
          { name: 'timestamp', raw: payload?.timestamp, failed: !timestamp },
        ]),
    );
  }
  return [
    `<!-- idd-hold: ${agentId} ${claimId} ${timestamp} -->`,
    '',
    `_${agentId}: issue hold — IDD automation marker. Do not edit._`,
  ].join('\n');
}

// advisory-wait / advisory-wait-recovery are PLAIN-TEXT markers (no visible
// note): the AW2 / shell-fallback recognizers anchor on `-->$` / `\s*$`, so a
// trailing visible note would break them. They carry the PR HEAD SHA (not a
// claim id) per the AW3 protocol.
export function renderAdvisoryWaitMarker(payload: {
  agentId?: unknown;
  headSha?: unknown;
  timestamp?: unknown;
}): string {
  const agentId = normalizeNonWhitespaceToken(payload?.agentId);
  const headSha = normalizeNonWhitespaceToken(payload?.headSha).toLowerCase();
  const timestamp = normalizeSecondPrecisionIsoTimestamp(payload?.timestamp);
  const headShaValid = /^[0-9a-f]{40}$/.test(headSha);
  if (!agentId || !headShaValid || !timestamp) {
    throw new Error(
      'invalid advisory-wait marker payload' +
        describeInvalidMarkerFields([
          { name: 'agentId', raw: payload?.agentId, failed: !agentId },
          { name: 'headSha', raw: payload?.headSha, failed: !headShaValid },
          { name: 'timestamp', raw: payload?.timestamp, failed: !timestamp },
        ]),
    );
  }
  return `advisory-wait: ${agentId} ${headSha} ${timestamp}`;
}

/**
 * Normalize a claimed positive-integer token (e.g. an attempt number):
 * accepts a JS number or a purely-numeric string, rejects anything else
 * (fractional, negative, zero, non-numeric, or unsafe magnitude). Returns
 * `null` on any invalid input so callers can fail closed.
 */
function normalizePositiveIntegerToken(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 1 ? value : null;
  }
  const trimmed = String(value ?? '').trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
}

/**
 * `#1572`: extended to OPTIONALLY bind the active claim and an attempt
 * number, in addition to the original agent/HEAD/timestamp triple. Passing
 * neither `claimId` nor `attempt` renders the exact legacy 3-field body
 * (byte-for-byte unchanged, preserving the shipped AW3-R recovery flow that
 * calls this renderer today without those fields). Passing both appends the
 * bound suffix. Passing only one of the two throws -- a half-bound marker
 * would be ambiguous evidence, so this fails closed rather than silently
 * omitting the partial field.
 */
export function renderAdvisoryWaitRecoveryMarker(payload: {
  agentId?: unknown;
  headSha?: unknown;
  timestamp?: unknown;
  claimId?: unknown;
  attempt?: unknown;
}): string {
  const agentId = normalizeNonWhitespaceToken(payload?.agentId);
  const headSha = normalizeNonWhitespaceToken(payload?.headSha).toLowerCase();
  const timestamp = normalizeSecondPrecisionIsoTimestamp(payload?.timestamp);
  const headShaValid = /^[0-9a-f]{40}$/.test(headSha);
  if (!agentId || !headShaValid || !timestamp) {
    throw new Error(
      'invalid advisory-wait-recovery marker payload' +
        describeInvalidMarkerFields([
          { name: 'agentId', raw: payload?.agentId, failed: !agentId },
          { name: 'headSha', raw: payload?.headSha, failed: !headShaValid },
          { name: 'timestamp', raw: payload?.timestamp, failed: !timestamp },
        ]),
    );
  }
  const claimIdProvided =
    payload?.claimId !== undefined &&
    payload?.claimId !== null &&
    payload?.claimId !== '';
  const attemptProvided =
    payload?.attempt !== undefined &&
    payload?.attempt !== null &&
    payload?.attempt !== '';
  if (!claimIdProvided && !attemptProvided) {
    return `advisory-wait-recovery: ${agentId} ${headSha} ${timestamp}`;
  }
  const claimId = normalizeNonWhitespaceToken(payload?.claimId);
  const attempt = normalizePositiveIntegerToken(payload?.attempt);
  if (!claimId || attempt === null) {
    throw new Error(
      'invalid advisory-wait-recovery marker payload: claimId and attempt must both be provided together',
    );
  }
  return `advisory-wait-recovery: ${agentId} ${headSha} ${timestamp} claim:${claimId} attempt:${attempt}`;
}

/**
 * `#1572`: brand-new terminal marker, no legacy unbound form -- agent,
 * claim, HEAD, and attempt number are all unconditionally required (unlike
 * {@link renderAdvisoryWaitRecoveryMarker}'s optional binding). Rendering
 * this marker does not decide *when* to post it; that policy belongs to the
 * sibling execution/routing tracks (#1571/#1570).
 */
export function renderCopilotUnavailableMarker(payload: {
  agentId?: unknown;
  claimId?: unknown;
  headSha?: unknown;
  attempt?: unknown;
  timestamp?: unknown;
}): string {
  const agentId = normalizeNonWhitespaceToken(payload?.agentId);
  const claimId = normalizeNonWhitespaceToken(payload?.claimId);
  const headSha = normalizeNonWhitespaceToken(payload?.headSha).toLowerCase();
  const attempt = normalizePositiveIntegerToken(payload?.attempt);
  const timestamp = normalizeSecondPrecisionIsoTimestamp(payload?.timestamp);
  const headShaValid = /^[0-9a-f]{40}$/.test(headSha);
  if (!agentId || !claimId || !headShaValid || attempt === null || !timestamp) {
    throw new Error(
      'invalid copilot-unavailable marker payload' +
        describeInvalidMarkerFields([
          { name: 'agentId', raw: payload?.agentId, failed: !agentId },
          { name: 'claimId', raw: payload?.claimId, failed: !claimId },
          { name: 'headSha', raw: payload?.headSha, failed: !headShaValid },
          {
            name: 'attempt',
            raw: payload?.attempt,
            failed: attempt === null,
          },
          { name: 'timestamp', raw: payload?.timestamp, failed: !timestamp },
        ]),
    );
  }
  return `copilot-unavailable: ${agentId} ${headSha} ${timestamp} claim:${claimId} attempt:${attempt}`;
}

// #1511: advisory-reroll is ALSO a PLAIN-TEXT marker (no visible note), same
// reasoning as advisory-wait/advisory-wait-recovery above -- AW6's recognizer
// anchors on `\s*$` with no trailing note. It carries the PR HEAD SHA (not a
// claim id), matching the advisory-wait family's shape exactly, since it is
// the same "which HEAD is this about" question, just for a distinct bounded
// budget kept separate from REQUEST_CAP.
export function renderAdvisoryRerollMarker(payload: {
  agentId?: unknown;
  headSha?: unknown;
  timestamp?: unknown;
}): string {
  const agentId = normalizeNonWhitespaceToken(payload?.agentId);
  const headSha = normalizeNonWhitespaceToken(payload?.headSha).toLowerCase();
  const timestamp = normalizeSecondPrecisionIsoTimestamp(payload?.timestamp);
  const headShaValid = /^[0-9a-f]{40}$/.test(headSha);
  if (!agentId || !headShaValid || !timestamp) {
    throw new Error(
      'invalid advisory-reroll marker payload' +
        describeInvalidMarkerFields([
          { name: 'agentId', raw: payload?.agentId, failed: !agentId },
          { name: 'headSha', raw: payload?.headSha, failed: !headShaValid },
          { name: 'timestamp', raw: payload?.timestamp, failed: !timestamp },
        ]),
    );
  }
  return `advisory-reroll: ${agentId} ${headSha} ${timestamp}`;
}

// #2050: review-ack is ALSO a PLAIN-TEXT marker (no visible note), same
// family shape as advisory-wait: / advisory-reroll: above -- a trusted actor
// posts it after reading a specific primary-bot review's findings (including
// any body-embedded suppressed-comments section), so Clause 1
// (advisory-convergence.mts) can treat that review's `suppressedCount` as
// covered without a per-finding identifier scheme. It carries the PR HEAD
// SHA (not a claim id), matching the advisory-wait/advisory-reroll shape
// exactly, though -- unlike advisory-reroll's same-HEAD filter -- Clause 1's
// own validity check does not filter on it: see
// `resolveHasValidReviewAck`'s doc comment (advisory-convergence.mts) for
// why the marker's own `created_at` compared against the review's
// `submittedAt` is sufficient on its own.
export function renderReviewAckMarker(payload: {
  agentId?: unknown;
  headSha?: unknown;
  timestamp?: unknown;
}): string {
  const agentId = normalizeNonWhitespaceToken(payload?.agentId);
  const headSha = normalizeNonWhitespaceToken(payload?.headSha).toLowerCase();
  const timestamp = normalizeSecondPrecisionIsoTimestamp(payload?.timestamp);
  const headShaValid = /^[0-9a-f]{40}$/.test(headSha);
  if (!agentId || !headShaValid || !timestamp) {
    throw new Error(
      'invalid review-ack marker payload' +
        describeInvalidMarkerFields([
          { name: 'agentId', raw: payload?.agentId, failed: !agentId },
          { name: 'headSha', raw: payload?.headSha, failed: !headShaValid },
          { name: 'timestamp', raw: payload?.timestamp, failed: !timestamp },
        ]),
    );
  }
  return `review-ack: ${agentId} ${headSha} ${timestamp}`;
}

/**
 * Parse a `review-ack:` marker (#2754). Returns `null` on any structural
 * mismatch (including a `copilot-unavailable:`-shaped bound body, which this
 * plain 3-field pattern never matches). Used by `post-idd-marker.mts`'s
 * hide-at-post-time step to find prior `review-ack:` comments whose
 * embedded HEAD SHA differs from a freshly posted one.
 */
export function parseReviewAckComment(
  body: string,
  createdAt: string,
): ParsedReviewAckMarker | null {
  const match = body
    .trimEnd()
    .match(
      /^review-ack:\s+(\S+)\s+([0-9a-f]{40})\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s*$/,
    );
  if (!match) {
    return null;
  }
  return {
    agentId: match[1],
    headSha: match[2].toLowerCase(),
    timestamp: match[3],
    createdAt: isValidIsoTimestamp(createdAt) ? createdAt : 'none',
  };
}

// #5659 (roadmap #5654, decision 6): `review-wait-skip` is a PLAIN-TEXT
// marker in the same family shape as `review-ack:` above. A trusted actor
// posts it to end the review wait for one PR head after looking over the
// pull request; it names that head so a helper or a later session can
// verify the opt-in for exactly that head.
export function renderReviewWaitSkipMarker(payload: {
  agentId?: unknown;
  headSha?: unknown;
  timestamp?: unknown;
}): string {
  const agentId = normalizeNonWhitespaceToken(payload?.agentId);
  const headSha = normalizeNonWhitespaceToken(payload?.headSha).toLowerCase();
  const timestamp = normalizeSecondPrecisionIsoTimestamp(payload?.timestamp);
  const headShaValid = /^[0-9a-f]{40}$/.test(headSha);
  if (!agentId || !headShaValid || !timestamp) {
    throw new Error(
      'invalid review-wait-skip marker payload' +
        describeInvalidMarkerFields([
          { name: 'agentId', raw: payload?.agentId, failed: !agentId },
          { name: 'headSha', raw: payload?.headSha, failed: !headShaValid },
          { name: 'timestamp', raw: payload?.timestamp, failed: !timestamp },
        ]),
    );
  }
  return `review-wait-skip: ${agentId} ${headSha} ${timestamp}`;
}

/**
 * Parse a `review-wait-skip:` marker (#5659). Returns `null` on any
 * structural mismatch, a `review-ack:` body included. Only trailing
 * whitespace is accepted, and the timestamp may carry fractional seconds,
 * as in {@link parseReviewAckComment}.
 */
// audit:ignore-dead-export: consumed by #5664 (findTrustedReviewWaitSkipHeadSha)
export function parseReviewWaitSkipMarker(
  body: string,
): { agentId: string; headSha: string; timestamp: string } | null {
  const match = body
    .trimEnd()
    .match(
      /^review-wait-skip:\s+(\S+)\s+([0-9a-f]{40})\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s*$/,
    );
  return match
    ? { agentId: match[1], headSha: match[2], timestamp: match[3] }
    : null;
}

// #1905: the grammar's positional claim-id field
// (`{agent-id} {claim-id|none} {head-sha} ...`) already accepts an
// arbitrary non-whitespace token, so the case-insensitive literal `none`
// sentinel parses through the SAME `(\S+)` capture as any other claim id --
// no regex change needed here. `parsed.claimId` carries the token verbatim
// (case preserved); see `ParsedExternalCheckWaiver.claimId`'s doc comment
// for how the consumer resolves the sentinel.
export function parseExternalCheckWaiverComment(
  body: string,
  createdAt: string,
): ParsedExternalCheckWaiver | null {
  const match = body
    .trimEnd()
    .match(
      new RegExp(
        `^<!--\\s*idd-external-check-waiver:\\s+(\\S+)\\s+(\\S+)\\s+([0-9a-f]{40})\\s+check:(\\S+)\\s+reason:(\\S+)\\s+expires:(\\S+)(?:\\s+run-id:(\\S+))?\\s*-->${OPTIONAL_IDD_VISIBLE_NOTE_PATTERN}$`,
        'i',
      ),
    );
  if (!match) {
    return null;
  }

  const checkSelector = normalizeExternalCheckWaiverField(
    decodeExternalCheckWaiverField(match[4]),
  );
  const reason = normalizeExternalCheckWaiverField(
    decodeExternalCheckWaiverField(match[5]),
  );
  const expiresAt = normalizeIsoTimestamp(match[6]);
  if (!checkSelector || !reason || !expiresAt) {
    return null;
  }

  return {
    agentId: match[1],
    claimId: match[2],
    headSha: match[3].toLowerCase(),
    checkSelector,
    reason,
    expiresAt,
    createdAt: isValidIsoTimestamp(createdAt) ? createdAt : 'none',
    // kurone-kito/idd-skill#2657: raw token, no percent-decoding -- see
    // ParsedExternalCheckWaiver.runId's doc comment.
    runId: match[7] ?? '',
  };
}

export function parseReviewWatermarkComment(
  body: string,
  createdAt: string,
): ParsedReviewWatermark | null {
  const match = body
    .trimEnd()
    .match(
      new RegExp(
        `^<!--\\s*review-watermark:\\s+(\\S+)\\s+(\\S+)\\s+([0-9a-f]{40})\\s+(\\S+)\\s+(\\d+)\\s+(\\S+)(?:\\s+(\\S+))?\\s*-->${OPTIONAL_IDD_VISIBLE_NOTE_PATTERN}$`,
        'i',
      ),
    );
  if (!match) {
    return null;
  }

  const maxActivityUpdatedAt = match[4];
  const latestCiCompletedAt = match[6];
  const baseRef = match[7] ?? null;
  if (baseRef !== null && /[<>]/u.test(baseRef)) {
    return null;
  }
  if (
    maxActivityUpdatedAt !== 'none' &&
    !isValidIsoTimestamp(maxActivityUpdatedAt)
  ) {
    return null;
  }
  if (
    latestCiCompletedAt !== 'none' &&
    !isValidIsoTimestamp(latestCiCompletedAt)
  ) {
    return null;
  }

  const totalItemCount = Number.parseInt(match[5], 10);
  if (!Number.isInteger(totalItemCount) || totalItemCount < 0) {
    return null;
  }

  return {
    agentId: match[1],
    claimId: match[2],
    // #1693: the `i` flag accepts an uppercase-hex SHA (the documented
    // manual hand-composed fallback path), but downstream comparisons
    // (diffReviewSnapshot in protocol-helpers.mts) match exactly against
    // the always-lowercase live head SHA. Returning match[3] verbatim let a
    // hand-composed uppercase watermark parse as valid yet never satisfy
    // the F2 currency check, producing an unexplained head-changed
    // repost loop. Lowercase here, matching parseExternalCheckWaiverComment's
    // existing headSha.toLowerCase() below.
    headSha: match[3].toLowerCase(),
    maxActivityUpdatedAt,
    totalItemCount,
    latestCiCompletedAt,
    baseRef,
    createdAt: isValidIsoTimestamp(createdAt) ? createdAt : 'none',
  };
}

/**
 * Shared parser for the bound `{prefix}: {agentId} {headSha} {timestamp}
 * claim:{claimId} attempt:{attempt}` shape used by both
 * `advisory-wait-recovery:` (when bound) and `copilot-unavailable:` (always
 * bound). Returns `null` on any structural mismatch, including the legacy
 * unbound `advisory-wait-recovery:` form -- that form is still recognized as
 * an operational marker by `OPERATIONAL_MARKERS`, but is not usable evidence
 * for recovery-cycle counting or terminal-clock anchoring (#1572 AC3: fail
 * closed, exclude rather than guess).
 */
function parseBoundAdvisoryEvidenceMarker(
  prefix: string,
  body: string,
): {
  agentId: string;
  headSha: string;
  timestamp: string;
  claimId: string;
  attempt: number;
} | null {
  const match = body.trimEnd().match(
    new RegExp(
      // Fractional seconds, when present, sit before the `Z` designator
      // per ISO 8601 (e.g. `00:00:00.123Z`) -- this must match the
      // OPERATIONAL_MARKERS `advisory-wait-recovery:` / `copilot-unavailable:`
      // patterns exactly, or a fractional embedded timestamp could be
      // recognized as an operational marker but rejected here (or vice
      // versa). `ISO8601_UTC_PATTERN` itself has no fractional-seconds
      // slot, so it is not reused for this group.
      // attempt requires a positive integer ([1-9]\d*, no leading zero,
      // no zero) -- matching OPERATIONAL_MARKERS' recognizer patterns
      // exactly, so `attempt:0` is rejected structurally by BOTH the
      // recognizer and the parser instead of being recognized as a
      // well-formed marker here and then discarded post-parse.
      `^${prefix}:\\s+(\\S+)\\s+([0-9a-f]{40})\\s+(\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?Z)\\s+claim:(\\S+)\\s+attempt:([1-9]\\d*)\\s*$`,
    ),
  );
  if (!match) {
    return null;
  }
  const attempt = Number.parseInt(match[5], 10);
  if (!Number.isSafeInteger(attempt) || attempt < 1) {
    // Unreachable given the regex above already excludes 0 and non-digits;
    // kept as defense-in-depth against a future regex edit that widens the
    // attempt group without updating this guard.
    return null;
  }
  return {
    agentId: match[1],
    headSha: match[2].toLowerCase(),
    timestamp: match[3],
    claimId: match[4],
    attempt,
  };
}

/**
 * Parse a bound `advisory-wait-recovery:` marker (#1572). Returns `null` for
 * the legacy 3-field form (no claim/attempt binding) -- callers must treat
 * that as unusable recovery-cycle evidence, not a parse failure to retry.
 */
export function parseAdvisoryRecoveryComment(
  body: string,
  createdAt: string,
): ParsedAdvisoryRecoveryMarker | null {
  const parsed = parseBoundAdvisoryEvidenceMarker(
    'advisory-wait-recovery',
    body,
  );
  if (!parsed) {
    return null;
  }
  return {
    ...parsed,
    createdAt: isValidIsoTimestamp(createdAt) ? createdAt : 'none',
  };
}

/** Parse a `copilot-unavailable:` terminal marker (#1572). */
export function parseCopilotUnavailableComment(
  body: string,
  createdAt: string,
): ParsedCopilotUnavailableMarker | null {
  const parsed = parseBoundAdvisoryEvidenceMarker('copilot-unavailable', body);
  if (!parsed) {
    return null;
  }
  return {
    ...parsed,
    createdAt: isValidIsoTimestamp(createdAt) ? createdAt : 'none',
  };
}

/** The `advisory-wait:` marker family's four recognized shapes (#3338). */
export type AdvisoryWaitMarkerFamily =
  | 'advisory-wait'
  | 'advisory-wait-recovery'
  | 'advisory-reroll'
  | 'advisory-wait-html';

/** Result of `parseAdvisoryWaitFamilyMarker`. */
export interface ParsedAdvisoryWaitFamilyMarker {
  family: AdvisoryWaitMarkerFamily;
  agentId: string;
  headSha: string;
  timestamp: string;
}

// Maps each advisory-wait-family member to its OPERATIONAL_MARKERS label
// (the single source of grammar truth) and a loose field-extraction regex
// that only ever runs AFTER that entry's own `pattern` has already
// validated the body -- so the extraction regex only needs to locate the
// three fields inside an already-known-valid string, not re-validate the
// grammar itself (#3338: this is what keeps OPERATIONAL_MARKERS the one
// canonical grammar instead of a duplicated fifth regex).
const ADVISORY_WAIT_FAMILY_ENTRIES: {
  family: AdvisoryWaitMarkerFamily;
  label: string;
  extract: RegExp;
}[] = [
  {
    family: 'advisory-wait',
    label: 'advisory-wait:',
    extract: /^advisory-wait:\s+(\S+)\s+(\S+)\s+(\S+)\s*$/,
  },
  {
    family: 'advisory-wait-recovery',
    label: 'advisory-wait-recovery:',
    // The optional ` claim:{id} attempt:{n}` suffix (#1572) is deliberately
    // not captured here -- this shared parser only ever needs the agent,
    // SHA, and timestamp fields common to the whole family; the bound
    // recovery form's own suffix is parsed separately by
    // `parseAdvisoryRecoveryComment` above. `(\S+)` for the timestamp group
    // naturally stops at the following whitespace (before `claim:` or end
    // of string) without needing its own trailing anchor.
    extract: /^advisory-wait-recovery:\s+(\S+)\s+(\S+)\s+(\S+)/,
  },
  {
    family: 'advisory-reroll',
    label: 'advisory-reroll:',
    extract: /^advisory-reroll:\s+(\S+)\s+(\S+)\s+(\S+)\s*$/,
  },
  {
    family: 'advisory-wait-html',
    label: '<!-- advisory-wait:',
    // Greedy timestamp capture, `$`-anchored to the true end of the
    // (already `trimEnd()`'d) body -- mirroring the canonical entry's own
    // `pattern` (`\S+\s*-->\s*$`) exactly, including its end anchor,
    // rather than stopping at the first `-->`. The canonical grammar's
    // last field is an unrestricted `\S+` token, so it can itself contain
    // the literal sequence `-->` (Copilot review, PR #3380: a body like
    // `<!-- advisory-wait: agent sha foo-->bar -->` is well-formed with
    // timestamp `foo-->bar`). A non-`$`-anchored lazy `(\S+?)\s*-->`
    // previously stopped at the FIRST `-->` instead, truncating that
    // field to `foo` -- wrong per the parser's own field contract, and a
    // regression: the pre-shared-grammar provider-health regex required
    // its captured field to be a complete ISO timestamp immediately
    // followed by `-->`, so it already rejected this exact adversarial
    // shape outright (see the regression corpus rows below) rather than
    // silently truncating it into a spurious ISO match. Since this regex
    // only ever runs after `marker.pattern.test()` has already validated
    // the body via that same `$`-anchored canonical pattern, backtracking
    // here is guaranteed to find a match, and greedy + `$` forces it to
    // the FINAL `-->` -- the correct field boundary.
    extract: /^<!--\s*advisory-wait:\s+(\S+)\s+(\S+)\s+(\S+)\s*-->\s*$/,
  },
];

/**
 * Shared parser for the whole `advisory-wait:` marker family --
 * `advisory-wait:`, `advisory-wait-recovery:` (legacy or bound form),
 * `advisory-reroll:`, and the `<!-- advisory-wait: ... -->` HTML form
 * (#3338). Anchors at byte 0 (`trimEnd()` only, never `trimStart()`),
 * matching the canonical `OPERATIONAL_MARKERS` entries this delegates to
 * for validation -- a body only reaches field extraction after its
 * family's own `pattern` already matched it in full, so this function's
 * notion of "well-formed" is identical to `operationalMarkerPrefix`'s for
 * these four labels by construction. Returns `null` when no family's
 * `pattern` matches.
 */
export function parseAdvisoryWaitFamilyMarker(
  body: string,
): ParsedAdvisoryWaitFamilyMarker | null {
  const normalized = body.trimEnd();
  for (const entry of ADVISORY_WAIT_FAMILY_ENTRIES) {
    const marker = OPERATIONAL_MARKERS.find((m) => m.label === entry.label);
    if (!marker?.pattern.test(normalized)) {
      continue;
    }
    const match = entry.extract.exec(normalized);
    if (!match) {
      // Unreachable given `marker.pattern` already validated the same
      // shape this loose regex only re-locates fields within; kept as
      // defense-in-depth against a future divergence between the two.
      return null;
    }
    return {
      family: entry.family,
      agentId: match[1],
      headSha: match[2].toLowerCase(),
      timestamp: match[3],
    };
  }
  return null;
}

/**
 * Byte-0-anchored, prefix-only predicate over the same four
 * `advisory-wait:` family labels as `parseAdvisoryWaitFamilyMarker`, using
 * each entry's `startPattern` (not `pattern` -- no field validation, so a
 * structurally incomplete body such as `advisory-wait: agent-id` alone
 * still matches, same as `advisoryMarkerComment`'s pre-#3338 `startsWith`
 * checks). Deliberately does not route through
 * `operationalMarkerPrefixByStart`, which `trimStart()`s the body first --
 * that would accept a marker that does not start at byte 0, which is
 * exactly the drift this issue fixes.
 */
export function advisoryWaitFamilyMarkerStart(
  body: string,
): AdvisoryWaitMarkerFamily | null {
  const normalized = String(body ?? '');
  for (const entry of ADVISORY_WAIT_FAMILY_ENTRIES) {
    const marker = OPERATIONAL_MARKERS.find((m) => m.label === entry.label);
    if (marker?.startPattern.test(normalized)) {
      return entry.family;
    }
  }
  return null;
}

/**
 * Parse a trusted `advisory-wait:` REQUEST marker's own embedded
 * `{ISO8601-requested-at}` field -- the plain `advisory-wait:` and HTML
 * `<!-- advisory-wait: ... -->` forms only, not `advisory-wait-recovery:`
 * or `advisory-reroll:` (#3338, replacing `provider-health.mts`'s former
 * private copy of this same grammar). The plain form's timestamp is
 * already ISO-shaped by construction (`OPERATIONAL_MARKERS` validated it),
 * but the HTML form's last field accepts any non-whitespace token in the
 * canonical grammar -- so this layers an explicit ISO check on top for
 * that form only. Deliberately not `isValidIsoTimestamp`: that helper
 * round-trips through `Date#toISOString()` and rejects a well-formed but
 * non-3-digit fractional value (e.g. `...00.1Z`) that the marker family's
 * own `(?:\.\d+)?Z` grammar accepts, which would wrongly discard a genuine
 * request marker's timing evidence.
 */
export function parseAdvisoryWaitRequestMarker(body: string): string | null {
  const parsed = parseAdvisoryWaitFamilyMarker(body);
  if (
    !parsed ||
    (parsed.family !== 'advisory-wait' &&
      parsed.family !== 'advisory-wait-html')
  ) {
    return null;
  }
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(
    parsed.timestamp,
  )
    ? parsed.timestamp
    : null;
}

export function operationalMarkerPrefix(body: string): string | null {
  const normalized = body.trimEnd();
  const marker = OPERATIONAL_MARKERS.find((candidate) =>
    candidate.pattern.test(normalized),
  );
  if (!marker) {
    return null;
  }
  if (
    marker.label === '<!-- forced-handoff:' &&
    !isValidForcedHandoffOperationalMarker(normalized)
  ) {
    return null;
  }
  // kurone-kito/idd-skill#4310: the shape-only pattern accepts a date that
  // cannot exist (month 13, day 45), which parseHoldMarker rejects. Keep the
  // two in step so a malformed hold comment is not classified as a live
  // operational marker; `detectMalformedOperationalMarker` still reports it
  // through the entry's `malformedPrefixPattern`. The token-only
  // `operationalMarkerPrefixByStart` is unchanged.
  if (
    marker.label === '<!-- idd-hold:' &&
    !isValidHoldOperationalMarker(normalized)
  ) {
    return null;
  }
  // kurone-kito/idd-skill#4368: the shape-only pattern is looser than
  // `parseF4HeadProofBody` (case, spacing, a pr number beyond the safe
  // integers, a `>` in a value). A body the parser calls malformed is not a
  // live proof; `detectMalformedOperationalMarker` still reports it through
  // the entry's `malformedPrefixPattern` when the token shape matches.
  if (
    marker.label === '<!-- idd-f4-head-proof:' &&
    !isValidF4HeadProofOperationalMarker(normalized)
  ) {
    return null;
  }
  return marker.label;
}

export function operationalMarkerPrefixByStart(body: string): string | null {
  const normalized = body.trimStart();
  const marker = OPERATIONAL_MARKERS.find((candidate) =>
    candidate.startPattern.test(normalized),
  );
  if (!marker) {
    return null;
  }
  if (
    marker.label === '<!-- forced-handoff:' &&
    !isValidForcedHandoffOperationalMarker(normalized)
  ) {
    return null;
  }
  return marker.label;
}

/**
 * Detects a `claimed-by` / `unclaimed-by` / `activation-nonce` /
 * `idd-hold` / `idd-f4-head-proof` / `review-watermark` /
 * `review-baseline` / `zero-accepted-path-a-gate`
 * comment whose body starts with a structurally valid marker token but
 * whose whole body does not match the canonical, strict
 * `pattern` -- for **any** reason: content appended directly after the
 * token with no note, a well-intentioned human rationale appended after an
 * otherwise-canonical token + note (the motivating case), a note that does
 * not satisfy the required note grammar (e.g. missing the required `IDD`
 * word), or any other departure from the canonical token-then-optional-
 * single-note shape. Such a body already fails `operationalMarkerPrefix`'s
 * whole-body anchor and is therefore never treated as a live marker for
 * state resolution (`parseClaimComment`, `resolveActiveClaim`, and friends
 * keep returning `null` / ignoring it, unchanged by this function's
 * existence); this gives a caller that wants one a **distinct** "malformed
 * marker" signal instead of the comment silently reading as ordinary,
 * unremarkable content (#1316).
 *
 * Returns the matching marker's `label` (e.g. `'<!-- claimed-by:'`) when the
 * body is malformed in that specific way, or `null` when the body is either
 * a well-formed marker (not malformed) or not marker-shaped at all.
 *
 * Anti-spoofing is preserved: like `pattern`, `malformedPrefixPattern`
 * anchors `^` at byte 0 with no leading-whitespace tolerance, so a marker
 * merely quoted or embedded mid-prose -- i.e. not literally the first bytes
 * of the body -- matches neither pattern and is never flagged here.
 */
export function detectMalformedOperationalMarker(body: string): string | null {
  if (operationalMarkerPrefix(body) !== null) {
    // Already a well-formed marker (or otherwise-recognized marker type) --
    // not malformed. Checking this first avoids double-classifying the
    // happy path that `parseClaimComment` and friends already handle.
    return null;
  }
  const marker = OPERATIONAL_MARKERS.find((candidate) =>
    candidate.malformedPrefixPattern?.test(body),
  );
  return marker ? marker.label : null;
}

function normalizeNonWhitespaceToken(value: unknown): string {
  if (typeof value !== 'string') {
    return '';
  }
  const trimmed = value.trim();
  if (
    !trimmed ||
    /\s/.test(trimmed) ||
    trimmed.includes('<!--') ||
    trimmed.includes('-->')
  ) {
    return '';
  }
  return trimmed;
}

function pickPayloadValue(
  payload: Record<string, unknown>,
  ...keys: string[]
): unknown {
  for (const key of keys) {
    if (Object.hasOwn(payload, key)) {
      return payload[key];
    }
  }
  return undefined;
}

function hasConflictingPayloadAliases(
  payload: Record<string, unknown>,
  firstKey: string,
  secondKey: string,
): boolean {
  if (!Object.hasOwn(payload, firstKey) || !Object.hasOwn(payload, secondKey)) {
    return false;
  }

  return (
    String(payload[firstKey] ?? '').trim() !==
    String(payload[secondKey] ?? '').trim()
  );
}

function normalizeBranchToken(value: unknown): string {
  const token = normalizeNonWhitespaceToken(value);
  if (!token || token.includes('>')) {
    return '';
  }
  return token;
}

function normalizeForcedHandoffReason(value: unknown): string {
  if (typeof value !== 'string') {
    return '';
  }
  const trimmed = value.trim();
  if (!trimmed || /[\r\n]/.test(trimmed) || trimmed.includes('-->')) {
    return '';
  }
  return trimmed;
}

function normalizeIsoTimestamp(value: unknown): string {
  if (typeof value !== 'string') {
    return '';
  }
  const trimmed = value.trim();
  if (!trimmed || !isValidIsoTimestamp(trimmed)) {
    return '';
  }
  return trimmed;
}

export function normalizeSecondPrecisionIsoTimestamp(value: unknown): string {
  const timestamp = normalizeIsoTimestamp(value);
  if (!timestamp) {
    return '';
  }
  // Truncate a well-formed fractional-second timestamp (e.g. the millisecond
  // precision `Date#toISOString()` always emits) down to second precision
  // instead of rejecting it outright -- reusing the same canonical
  // truncation `toSecondPrecisionIso` already applies for apply-time "now"
  // values (see the comment below), rather than re-deriving it here.
  const truncated = toSecondPrecisionIso(new Date(timestamp));
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(truncated)) {
    return '';
  }
  return truncated;
}

function normalizeContextScope(value: unknown): string {
  if (typeof value !== 'string') {
    return '';
  }
  const trimmed = value.trim();
  return FORCED_HANDOFF_CONTEXT_SCOPES.has(trimmed) ? trimmed : '';
}

function normalizeLinkedPr(value: unknown): string {
  const token = normalizeNonWhitespaceToken(value);
  if (!token || !FORCED_HANDOFF_LINKED_PR_PATTERN.test(token)) {
    return '';
  }
  return token;
}

function isValidForcedHandoffOperationalMarker(body: string): boolean {
  return parseForcedHandoffComment(body, '') !== null;
}

function isValidHoldOperationalMarker(body: string): boolean {
  return parseHoldMarker(body, '') !== null;
}

function isValidF4HeadProofOperationalMarker(body: string): boolean {
  return parseF4HeadProofBody(body).kind === 'proof';
}

export function isValidIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return false;
  const normalize = (ts: string) => ts.replace('.000Z', 'Z');
  return normalize(new Date(time).toISOString()) === normalize(value);
}

// --- Apply-time "now" normalization (#2568) ---
//
// `renderUnclaimedByMarker` and the other operational-marker renderers above
// accept a second-precision `…Z` timestamp, or a well-formed sub-second `…Z`
// value truncated down to one (#2592) -- but throw on anything else (an
// offset form, or an otherwise malformed value). A production `now`
// (`new Date().toISOString()`) always carries millisecond precision. These
// two were independently re-implemented four times across
// `idd-roadmap-audit-execute.mts`, `suitability-close-execute.mts`,
// `provider-outage-park.mts`, and `provider-outage-declaration.mts` before
// being consolidated here as the one canonical, tested implementation every
// caller now imports instead of re-deriving.

/**
 * Strip the fractional-second component `Date#toISOString()` always emits,
 * matching this repository's second-precision operational-marker
 * convention.
 */
export function toSecondPrecisionIso(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Validate and normalize an apply-time "now" value to UTC second-precision
 * ISO (`YYYY-MM-DDTHH:mm:ssZ`), or `null` when unparseable. Callers that
 * gate a mutation on this value (claim staleness, release markers) must fail
 * closed on `null` BEFORE any mutation: an unparseable value would
 * mis-evaluate staleness (`NaN` comparisons read as not-stale), and an
 * offset form (e.g. `…+09:00`) would otherwise reach
 * `renderUnclaimedByMarker` -- which throws on anything but a (possibly
 * sub-second, per #2592) `…Z` value -- and throw AFTER other side effects
 * (an evidence comment, a close) had already landed. Normalizing through
 * `toISOString()` also converts any
 * zone offset to UTC, so the single normalized value is safe for both the
 * staleness checks and the release marker.
 */
export function normalizeApplyNow(raw: string): string | null {
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  return toSecondPrecisionIso(parsed);
}

// --- CLI-boundary `--now` normalization (#3541) ---
//
// `advisory-convergence.mts`, `advisory-wait-state.mts`,
// `rerun-advisory-convergence.mts`, `idd-merge-execute.mts`, and
// `pre-merge-readiness.mts` each forward a raw `--now` CLI value into a pure
// function gated by `isValidIsoTimestamp` above, which accepts only the
// exact `Date#toISOString()` shape (a `Z`-suffixed value, optionally without
// the `.000` millisecond fraction) -- so an otherwise well-formed ISO 8601
// value carrying a numeric UTC offset (e.g. `2026-09-27T02:20:20+09:00`, the
// field-feedback reproduction case) is rejected outright, even though it
// unambiguously names one instant in time. `normalizeApplyNow` above is too
// lenient for this boundary instead: it round-trips through `new Date()`,
// which also accepts a date-only value or a non-ISO string like
// `Sep 27 2026`, silently coercing either to midnight UTC rather than
// failing closed.
//
// `normalizeNowFlag` below is the dedicated CLI-boundary normalizer this
// issue adds: strict enough to reject anything `isValidIsoTimestamp` would
// (plus a date-only value and non-ISO strings `new Date()` alone would
// accept), lenient enough to accept a numeric-offset value, and it keeps
// millisecond precision -- the same canonical shape these helpers' own
// default `now` (`new Date().toISOString()`, minus a `.000` fraction)
// already produces. `normalizeApplyNow`'s second-precision semantics and
// existing callers stay unchanged; this is a new, independent function for
// a new, independent call-site family.

/**
 * An ISO 8601 date-time with a `Z` or numeric `+HH:MM` / `-HH:MM` UTC offset,
 * optionally with one or more fractional-second digits. Deliberately
 * excludes a date-only value (`2026-09-27`) and any non-ISO string (e.g.
 * `Sep 27 2026`) that `new Date()` would otherwise parse leniently. Capture
 * groups 1-5 (year/month/day/hour) back the calendar-overflow check below --
 * this pattern alone cannot reject an impossible date (`2026-02-30`) or an
 * out-of-range hour (`24`), since each component is only shape-checked here.
 */
const OFFSET_NOW_FLAG_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * One-line usage-error text naming `--now` and the shapes it accepts,
 * shared by every CLI that routes `--now` through {@link normalizeNowFlag}
 * so a malformed value's error message stays identical across all five
 * helpers.
 */
export const NOW_FLAG_USAGE_MESSAGE =
  '--now must be an ISO 8601 date-time with a Z or numeric UTC offset ' +
  '(e.g. 2026-09-27T02:20:20Z or 2026-09-27T02:20:20+09:00), optionally ' +
  'with fractional seconds';

function isGregorianLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/**
 * `new Date()` silently rolls an impossible calendar date forward instead
 * of rejecting it -- verified empirically: `new Date('2026-02-30T00:00:00Z')`
 * parses to `2026-03-02T00:00:00.000Z` (Copilot + Codex review, PR #3551,
 * both independently on `normalizeNowFlag`). Since the normalized value
 * drives merge-gate/advisory-wait clocks (deadlines, waiver expiry, quiet
 * windows), a typo'd day must fail closed instead of silently shifting
 * those clocks by hours or days. `month`/`day` are the raw 1-indexed
 * calendar fields as written in the input, not JS `Date`'s own
 * zero-indexed month.
 */
function isValidCalendarDate(
  year: number,
  month: number,
  day: number,
): boolean {
  if (month < 1 || month > 12) {
    return false;
  }
  const daysInMonth = [
    31,
    isGregorianLeapYear(year) ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  return day >= 1 && day <= daysInMonth[month - 1];
}

/**
 * Validate and normalize a CLI `--now` flag value at the argument-handling
 * boundary, before it ever reaches a pure function gated by
 * {@link isValidIsoTimestamp}. Accepts only the shape
 * {@link OFFSET_NOW_FLAG_PATTERN} describes, a real calendar date (see
 * {@link isValidCalendarDate}), and an hour of `00`-`23` (`new Date()`
 * itself already rejects every other malformed component -- an
 * out-of-range month, minute, second, or offset -- via the
 * `Number.isNaN` check below; only the calendar-day-overflow and
 * hour-`24` cases pass shape validation yet still silently roll over).
 * Returns `null` for anything else (including a date-only value, a
 * non-ISO string, or an empty string -- callers treat an empty `--now`
 * as "not provided" before ever calling this function).
 *
 * Returns the canonical UTC form these helpers' own default `now` already
 * produces: `new Date(raw).toISOString()` with a trailing `.000Z` shortened
 * to `Z`, otherwise keeping millisecond precision (unlike
 * {@link normalizeApplyNow}, which truncates to second precision -- that
 * function's own existing callers and semantics are unchanged by this one).
 */
export function normalizeNowFlag(raw: string): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const match = OFFSET_NOW_FLAG_PATTERN.exec(raw);
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  if (!isValidCalendarDate(year, month, day) || hour > 23) {
    return null;
  }
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  return parsed.toISOString().replace('.000Z', 'Z');
}

// ---------------------------------------------------------------------------
// Commit inventory record (kurone-kito/idd-skill#5213)
//
// A machine-readable form of the scope-overrun commit inventory. Cleanup
// accepts it only when exactly one trusted, unedited record exists for the
// live head. Every other shape stops; none falls back to the prose rule.
// The rules are fail-closed: an unknown edit state, an untrusted author, an
// unreadable or reach-less entry, and a second live record each stop.
// ---------------------------------------------------------------------------

export type CommitInventoryDisposition = 'child' | 'in-base' | 'not-reusable';
export type CommitInventoryReach = 'pushed' | 'unpushed';

export interface CommitInventoryEntry {
  sha: string;
  paths: string[];
  disposition: CommitInventoryDisposition;
  reach: CommitInventoryReach;
}

export interface ParsedCommitInventoryRecord {
  agentId: string;
  issueNumber: number;
  branch: string;
  baseSha: string;
  headSha: string;
  entries: CommitInventoryEntry[];
}

const COMMIT_INVENTORY_DISPOSITIONS: readonly string[] = [
  'child',
  'in-base',
  'not-reusable',
];
const COMMIT_INVENTORY_REACHES: readonly string[] = ['pushed', 'unpushed'];

function isFullSha(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
}

/**
 * Validate the entry list. An empty list is valid: a scope overrun before the
 * first implementation commit has no branch-only commits, and its record must
 * still be postable (kurone-kito/idd-skill#5213). Returns null when the value
 * is not an array, any entry is unreadable, a SHA repeats, or an entry omits
 * its reach (issue #5213: such an entry does not count, so the record does not
 * count either).
 */
function normalizeCommitInventoryEntries(
  value: unknown,
): CommitInventoryEntry[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const seen = new Set<string>();
  const entries: CommitInventoryEntry[] = [];
  for (const raw of value) {
    if (typeof raw !== 'object' || raw === null) {
      return null;
    }
    const { sha, paths, disposition, reach } = raw as Record<string, unknown>;
    if (!isFullSha(sha) || seen.has(sha)) {
      return null;
    }
    seen.add(sha);
    if (
      !Array.isArray(paths) ||
      paths.some((path) => typeof path !== 'string' || path.length === 0)
    ) {
      return null;
    }
    if (
      typeof disposition !== 'string' ||
      !COMMIT_INVENTORY_DISPOSITIONS.includes(disposition)
    ) {
      return null;
    }
    if (
      typeof reach !== 'string' ||
      !COMMIT_INVENTORY_REACHES.includes(reach)
    ) {
      return null;
    }
    entries.push({
      sha,
      paths: [...paths] as string[],
      disposition: disposition as CommitInventoryDisposition,
      reach: reach as CommitInventoryReach,
    });
  }
  return entries;
}

/** Render the commit inventory record comment for one head. */
export function renderCommitInventoryComment(payload: {
  markerPrefix?: unknown;
  agentId?: unknown;
  issueNumber?: unknown;
  branch?: unknown;
  baseSha?: unknown;
  headSha?: unknown;
  entries?: unknown;
}): string {
  const markerPrefix = normalizeNonWhitespaceToken(payload?.markerPrefix);
  const agentId = normalizeNonWhitespaceToken(payload?.agentId);
  const issueNumber = normalizePositiveIntegerToken(payload?.issueNumber);
  const branch = normalizeNonWhitespaceToken(payload?.branch);
  const baseSha = normalizeNonWhitespaceToken(payload?.baseSha).toLowerCase();
  const headSha = normalizeNonWhitespaceToken(payload?.headSha).toLowerCase();
  const entries = normalizeCommitInventoryEntries(payload?.entries);
  if (
    !markerPrefix ||
    !agentId ||
    issueNumber === null ||
    !branch ||
    !isFullSha(baseSha) ||
    !isFullSha(headSha) ||
    !entries
  ) {
    throw new Error(
      'invalid commit inventory payload: provide a marker prefix, agent ID, positive issue number, branch, full base and head SHAs, and an entry list (empty when no commit is branch-only) where each entry has a full SHA, paths, a disposition of child, in-base, or not-reusable, and a reach of pushed or unpushed',
    );
  }
  // The entries are percent-encoded, as the scope-overrun file list is, so a
  // path that contains `-->` cannot end the marker early.
  const encodedEntries = encodeURIComponent(JSON.stringify(entries));
  const record =
    `<!-- ${markerPrefix}-commit-inventory: v1 agent=${agentId} ` +
    `issue=${issueNumber} branch=${encodeURIComponent(branch)} ` +
    `base=${baseSha} head=${headSha} entries=${encodedEntries} -->`;
  const visibleNote =
    '_' +
    agentId +
    ': commit inventory record for issue #' +
    issueNumber +
    ' at HEAD `' +
    headSha +
    '` (' +
    entries.length +
    ' entries) — IDD automation marker. Do not edit._';
  return [record, '', visibleNote].join('\n');
}

/**
 * Parse one canonical commit inventory record. Returns null unless the
 * comment re-renders from the parsed fields. Trailing whitespace at the end
 * of the comment is ignored, as the scope-overrun parser ignores it; any
 * other difference, including leading whitespace or CRLF inside the record,
 * is refused.
 */
export function parseCommitInventoryComment(
  body: string,
  markerPrefix: string,
): ParsedCommitInventoryRecord | null {
  const prefix = normalizeNonWhitespaceToken(markerPrefix);
  if (!prefix || typeof body !== 'string') {
    return null;
  }
  const match = body.match(
    new RegExp(
      `^<!-- ${escapeRegex(prefix)}-commit-inventory: v1 agent=(\\S+) ` +
        `issue=(\\d+) branch=(\\S+) base=([0-9a-f]{40}) head=([0-9a-f]{40}) ` +
        `entries=(\\S+) -->\\n\\n`,
    ),
  );
  if (!match) {
    return null;
  }
  const agentId = normalizeNonWhitespaceToken(match[1]);
  const issueNumber = normalizePositiveIntegerToken(match[2]);
  let branch: string;
  let entries: CommitInventoryEntry[] | null;
  try {
    branch = normalizeNonWhitespaceToken(decodeURIComponent(match[3]));
    entries = normalizeCommitInventoryEntries(
      JSON.parse(decodeURIComponent(match[6])) as unknown,
    );
  } catch {
    return null;
  }
  if (!agentId || issueNumber === null || !branch || !entries) {
    return null;
  }
  const parsed: ParsedCommitInventoryRecord = {
    agentId,
    issueNumber,
    branch,
    baseSha: match[4],
    headSha: match[5],
    entries,
  };
  try {
    return renderCommitInventoryComment({
      markerPrefix: prefix,
      agentId,
      issueNumber,
      branch,
      baseSha: parsed.baseSha,
      headSha: parsed.headSha,
      entries,
    }) === body.trimEnd()
      ? parsed
      : null;
  } catch {
    return null;
  }
}

/** A comment as the selector reads it. Mirrors GraphQL IssueComment fields. */
export interface CommitInventoryCommentInput {
  body: string;
  /** Login of the comment author, or null when GitHub reports none. */
  authorLogin: string | null;
  /**
   * GraphQL `IssueComment.lastEditedAt`: null means never edited, a string
   * means edited, and undefined means the edit state is unknown.
   */
  lastEditedAt?: string | null;
}

export type CommitInventorySelection =
  | { status: 'absent' }
  | { status: 'accepted'; record: ParsedCommitInventoryRecord }
  | {
      status: 'stop';
      reason:
        | 'untrusted-author'
        | 'unknown-edit-state'
        | 'edited'
        | 'malformed'
        | 'wrong-issue'
        | 'stale-record'
        | 'duplicate';
    };

/** True when a comment opens with this prefix's commit inventory marker. */
export function isCommitInventoryRecordShaped(
  body: string,
  markerPrefix: string,
): boolean {
  return new RegExp(
    `^<!--\\s*${escapeRegex(markerPrefix)}-commit-inventory\\b`,
    'i',
  ).test(body.trimStart());
}

/**
 * Decide what the commit inventory record says about one live head.
 *
 * - `absent`: no record-shaped comment exists for this issue. The caller then
 *   applies the prose rule (exactly one trusted, unedited prose comment for
 *   the live head). Prose is used only in this case.
 * - `accepted`: exactly one record names the live head, and it is trusted,
 *   unedited, well formed, and for this issue. Older records are ignored.
 * - `stop`: anything else, and never a fallback to prose. An untrusted,
 *   edited, malformed, or wrong-issue record stops. A trusted, unedited record
 *   for an older head stops when no record names the live head, so a fresh
 *   record must be posted. Two records for the live head stop.
 *
 * Callers pass `trustedLogins` from `resolveTrustedMarkerActors`.
 */
// audit:ignore-dead-export: the reference selector for the agent-applied cleanup rule (kurone-kito/idd-skill#5213); the procedure applies the same rule by reading comments, and tests pin it.
export function selectCommitInventoryForHead(
  comments: readonly CommitInventoryCommentInput[],
  options: {
    markerPrefix: string;
    headSha: string;
    issueNumber: number;
    trustedLogins: readonly string[];
  },
): CommitInventorySelection {
  const prefix = normalizeNonWhitespaceToken(options.markerPrefix);
  const head = options.headSha.toLowerCase();
  const trusted = new Set(
    options.trustedLogins.map((login) => login.toLowerCase()),
  );
  const live: ParsedCommitInventoryRecord[] = [];
  const stale: ParsedCommitInventoryRecord[] = [];
  for (const comment of comments) {
    if (!isCommitInventoryRecordShaped(comment.body, prefix)) {
      continue;
    }
    // Author and edit state come before any reading of the record, so an
    // edited or untrusted record is refused whatever head it names.
    if (
      comment.authorLogin === null ||
      !trusted.has(comment.authorLogin.toLowerCase())
    ) {
      return { status: 'stop', reason: 'untrusted-author' };
    }
    if (comment.lastEditedAt === undefined) {
      return { status: 'stop', reason: 'unknown-edit-state' };
    }
    if (comment.lastEditedAt !== null) {
      return { status: 'stop', reason: 'edited' };
    }
    const record = parseCommitInventoryComment(comment.body, prefix);
    if (!record) {
      return { status: 'stop', reason: 'malformed' };
    }
    if (record.issueNumber !== options.issueNumber) {
      return { status: 'stop', reason: 'wrong-issue' };
    }
    if (record.headSha === head) {
      live.push(record);
    } else {
      stale.push(record);
    }
  }
  if (live.length > 1) {
    return { status: 'stop', reason: 'duplicate' };
  }
  if (live.length === 1) {
    return { status: 'accepted', record: live[0] };
  }
  if (stale.length > 0) {
    return { status: 'stop', reason: 'stale-record' };
  }
  return { status: 'absent' };
}
