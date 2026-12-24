// idd-generated-from: src/scripts/gh-http-status.mts
//
// The scripts/gh-http-status.mjs copy is generated from the .mts source named
// above by `pnpm run build`. Edit the .mts source, never the generated .mjs.
// See docs/typescript-sources.md.
//
// Shared HTTP-status derivation for failed `gh api` invocations.
//
// `gh` exits with process code 1 for 401, 403, and 404 alike, so the
// child-process exit status is useless for HTTP classification. The real
// status appears in gh's stderr as `(HTTP NNN)`, a bare `HTTP NNN` line, or
// `HTTP NNN: <message> (<url>)` / `HTTP NNN (<url>)`, or in a JSON error
// body's `"status"` field (#3335). Discovery helpers use this to fail
// closed on auth / rate-limit / network failures instead of misreading
// them as a genuine 404. Consumed by:
//
// - scripts/discover-viability-gate.mjs (A4 viability gate)
// - scripts/discover-readiness-check.mjs (A3 readiness check)
// - scripts/provider-adapter-github.mjs (roadmap-traversal issue lookup)

/**
 * Derive the real HTTP status code from a failed `gh` invocation error.
 *
 * Inspects the error's `stderr`, `stdout`, and `message` text for gh's
 * `(HTTP NNN)` suffix, a JSON error body carrying a `"status"` field, or
 * one of gh's other HTTP-status shapes: a bare `gh: HTTP NNN` line (a
 * non-JSON error body, e.g. an HTML 5xx page), or `HTTP NNN: <message>
 * (<url>)` / `HTTP NNN (<url>)` from non-`api` subcommands. Returns the
 * numeric status, or null when no status can be determined — callers must
 * fail closed on null (treat it as a tool failure, not a genuine 404).
 */
export function deriveGhHttpStatus(error: unknown): number | null {
  const text = ghErrorText(error);
  if (!text) {
    return null;
  }
  // Primary signal: gh prints the real status as `(HTTP NNN)` on stderr.
  const httpMatch = text.match(/\(HTTP (\d{3})\)/);
  if (httpMatch) {
    return Number.parseInt(httpMatch[1], 10);
  }
  // Fallback: a JSON error body may carry a "status" field, as a string
  // (e.g. {"message":"Not Found","status":"404"}) or a number.
  const jsonMatch = text.match(/"status"\s*:\s*"?(\d{3})"?/);
  if (jsonMatch) {
    return Number.parseInt(jsonMatch[1], 10);
  }
  // Fallback: gh's bare `gh: HTTP NNN` line -- always alone on its own
  // line with nothing else (`gh: %s` wrapping a bare `HTTP %d`, printed
  // only for a non-JSON error body). Requires the `gh: ` prefix and end
  // of line so a line-leading "HTTP NNN: ..."/"HTTP NNN (...)" (the
  // *different* shape handled below) cannot also match here.
  const bareGhMatch = text.match(/^gh: HTTP (\d{3})\s*$/m);
  if (bareGhMatch) {
    return Number.parseInt(bareGhMatch[1], 10);
  }
  // Fallback: `HTTP NNN: <message> (<url>)` / `HTTP NNN (<url>)` from
  // non-`api` subcommands. Anchored to the *start* of a line (Copilot
  // review, #3335: a bare `\b` word boundary alone still let prose text
  // like "retry HTTP 404: please try again" match) and requires the
  // parenthesized `http(s)://` URL these two forms always carry --
  // without that requirement, line-leading prose that merely starts with
  // "HTTP NNN:" or "HTTP NNN (" (e.g. "HTTP 404: please try again" or
  // "HTTP 404 (ok)") would still match (Copilot review round 2, #3335).
  const urlSuffixedMatch = text.match(
    /^HTTP (\d{3})(?::.*)? \(https?:\/\/\S+\)\s*$/m,
  );
  if (urlSuffixedMatch) {
    return Number.parseInt(urlSuffixedMatch[1], 10);
  }
  return null;
}

const INACCESSIBLE_403_WORDING =
  /resource not accessible|not accessible by integration|visibility|SAML enforcement/i;

/**
 * Text to run {@link INACCESSIBLE_403_WORDING} against: the real gh-authored
 * `stderr`/`stdout` streams when either is non-empty, falling back to
 * `.message` only when both are empty. A Node `execFile`/`ghTextAsync`
 * rejection's `.message` is synthesized as `Command failed: <full command
 * line>\n<stderr>` -- it always embeds the invoked command (including any
 * `owner`/`repo`/path segment), so scanning it unconditionally lets an
 * owner or repo name that happens to contain "visibility" false-positive
 * an unrelated 403 (e.g. a secondary rate limit) into `'inaccessible'`
 * (Copilot + CodeRabbit review, #3335). `.message` is scanned only as a
 * last resort, when there is no stream text to prefer at all.
 */
function wordingScanText(error: unknown): string {
  const candidate = error as {
    stderr?: unknown;
    stdout?: unknown;
    message?: unknown;
  } | null;
  const streamText = [candidate?.stderr, candidate?.stdout]
    .map((value) => (value == null ? '' : String(value)))
    .filter((value) => value.length > 0)
    .join('\n');
  if (streamText) {
    return streamText;
  }
  return candidate?.message == null ? '' : String(candidate.message);
}

/**
 * Outcome of {@link classifyInaccessibleIssueLookup}: `'not-found'` for a
 * genuine 404, `'inaccessible'` for a downgradeable permission/visibility
 * failure, or `null` when the error is neither (a real, retryable/fatal
 * failure -- fail closed).
 */
export type IssueLookupClassification = 'not-found' | 'inaccessible' | null;

/**
 * Classify a failed issue-lookup `gh` error for the read-side
 * inaccessible/not-found downgrade shared by the roadmap-traversal path
 * (`provider-adapter-github.mts`'s `getWorkItemForTraversalAsync`) and the
 * A3 readiness check (`discover-readiness-check.mts`'s
 * `isInaccessibleIssueLookupError`). A genuine 404 always downgrades to
 * `'not-found'`. 410 (deleted) and 451 (legal) always downgrade to
 * `'inaccessible'` regardless of wording. 403 downgrades to
 * `'inaccessible'` only for visibility, integration-permission, or
 * organization-SAML-enforcement wording -- a 403 secondary rate limit (or
 * a generic auth failure that happens to surface as 403) must keep
 * aborting/retrying instead. Every other status, or no derivable status at
 * all, returns `null` (#3335).
 */
export function classifyInaccessibleIssueLookup(
  error: unknown,
): IssueLookupClassification {
  const status = deriveGhHttpStatus(error);
  if (status === 404) {
    return 'not-found';
  }
  if (status === 410 || status === 451) {
    return 'inaccessible';
  }
  if (status === 403) {
    return INACCESSIBLE_403_WORDING.test(wordingScanText(error))
      ? 'inaccessible'
      : null;
  }
  return null;
}

/**
 * Wording GitHub puts in the body of the `403` it returns for the branch
 * protection and ruleset reads of a private repository whose plan does not
 * include them: "Upgrade to GitHub Pro or make this repository public to
 * enable this feature." Compared case-insensitively. This is the one place
 * the phrase lives; callers use {@link isPlanLimitedGovernanceRead} instead
 * of repeating it (observed 2026-12-24, issue `#5734`).
 */
const PLAN_LIMITED_403_WORDING = /upgrade to github pro/i;

/**
 * Whether a failed governance read (branch protection, branch rules or
 * ruleset) was refused because the repository's plan removed the feature,
 * rather than because the credential lacks a permission. Only a `403` whose
 * text carries the plan-limit wording counts: a `403` with any other text (a
 * missing permission, a rate limit) and any other status, even one whose text
 * quotes the phrase, return `false`. Pure over a status and a text so
 * `idd-doctor`'s classifier, which already holds both, can call it.
 */
export function isPlanLimitedGovernanceRead(
  httpStatus: number | null,
  errorText: string,
): boolean {
  return httpStatus === 403 && PLAN_LIMITED_403_WORDING.test(errorText);
}

/**
 * {@link isPlanLimitedGovernanceRead} for a failed `gh` invocation error:
 * the status comes from {@link deriveGhHttpStatus} (it reads `(HTTP 403)`
 * from the error text) and the text from {@link ghErrorText}.
 */
// audit:ignore-dead-export: first production caller lands in a later child of #5734
export function isPlanLimitedGovernanceError(error: unknown): boolean {
  return isPlanLimitedGovernanceRead(
    deriveGhHttpStatus(error),
    ghErrorText(error),
  );
}

/**
 * Extract the most useful diagnostic text from a failed `gh` invocation (an
 * `execFileSync`-shaped error): stderr first (where `gh` writes most error
 * explanations), then stdout, then the generic Error message, joined so a
 * caller's pattern match sees every available detail regardless of which
 * stream `gh` used. Coerces any non-null value via `String(...)` (not a
 * strict `typeof === 'string'` check) so a `Buffer`-valued stream — e.g. an
 * `execFileSync` call made without `{ encoding: 'utf8' }` — still yields
 * readable text instead of being silently dropped. Exported for reuse by
 * other `gh`-invoking helpers (e.g. `idd-merge-execute.mts`'s solo-CODEOWNER
 * `--admin` fallback, #1521) instead of each hand-rolling its own copy.
 */
export function ghErrorText(error: unknown): string {
  if (!error || typeof error !== 'object') {
    return '';
  }
  const candidate = error as {
    stderr?: unknown;
    stdout?: unknown;
    message?: unknown;
  };
  return [candidate.stderr, candidate.stdout, candidate.message]
    .map((value) => (value == null ? '' : String(value)))
    .filter((value) => value.length > 0)
    .join('\n');
}
