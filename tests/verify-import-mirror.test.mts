import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  canonicalizeJson,
  classifyComparedFile,
  classifyDeletedFile,
  classifyFileContent,
  computeExitCode,
  computeRevertedOverlayLines,
  hasGeneratedBannerMarker,
  isAbsenceErrorCode,
  isGeneratedBannerEligible,
  isProseExtension,
  isTolerated,
  matchesTokenPattern,
  normalizeOverlayLines,
  normalizeProseWhitespace,
  runVerification,
  stripGeneratedBannerLine,
} from '../src/scripts/verify-import-mirror.mts';
import { fixtureEnv } from './test-utils.mts';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI_ENTRY = join(REPO_ROOT, 'scripts', 'verify-import-mirror.mjs');

// ---------------------------------------------------------------------------
// Rule 1 -- generated-banner-only tolerance
// ---------------------------------------------------------------------------

test("stripGeneratedBannerLine strips only the marker line, not the trailing prose (this repo's own real banner shape)", () => {
  // Mirrors scripts/verify-install-deps.mjs's own header exactly: the
  // marker line is immediately followed by a bare "//" separator, then a
  // longer prose paragraph that must survive untouched.
  const content = [
    '#!/usr/bin/env node',
    '// idd-generated-from: src/scripts/verify-install-deps.mts',
    '//',
    '// The scripts/verify-install-deps.mjs copy is generated from the .mts',
    '// source named above by `pnpm run build`. Edit the .mts source, never',
    '// the generated .mjs. See docs/typescript-sources.md.',
    '',
    "import { execFileSync } from 'node:child_process';",
  ].join('\n');
  const stripped = stripGeneratedBannerLine(content, 'idd-generated-from');
  assert.equal(
    stripped,
    [
      '#!/usr/bin/env node',
      '<generated-banner-stripped>',
      '//',
      '// The scripts/verify-install-deps.mjs copy is generated from the .mts',
      '// source named above by `pnpm run build`. Edit the .mts source, never',
      '// the generated .mjs. See docs/typescript-sources.md.',
      '',
      "import { execFileSync } from 'node:child_process';",
    ].join('\n'),
  );
});

test('stripGeneratedBannerLine returns content unchanged when the marker is absent', () => {
  const content = '// nothing generated here\nconst x = 1;\n';
  assert.equal(
    stripGeneratedBannerLine(content, 'idd-generated-from'),
    content,
  );
});

test('isGeneratedBannerEligible is false with no --generated-dir (fails closed by default)', () => {
  // Regression test for the critique's High finding: unscoped banner
  // tolerance would reproduce the issue's own "too permissive v1" failure.
  assert.equal(isGeneratedBannerEligible('scripts/foo.mjs', []), false);
});

test('isGeneratedBannerEligible is true only for a .mjs path under a configured dir', () => {
  assert.equal(isGeneratedBannerEligible('scripts/foo.mjs', ['scripts']), true);
  assert.equal(isGeneratedBannerEligible('bin/foo.mjs', ['scripts']), false);
  assert.equal(
    isGeneratedBannerEligible('scripts/foo.mts', ['scripts']),
    false,
  );
});

test('rule 1 pass: classifyFileContent tolerates a banner-only difference under a configured --generated-dir', () => {
  const upstream = Buffer.from(
    '// idd-generated-from: src/scripts/foo.mts\n//\nconst x = 1;\n',
  );
  const target = Buffer.from(
    '// idd-generated-from: vendor/src/scripts/foo.mts\n//\nconst x = 1;\n',
  );
  const result = classifyFileContent({
    path: 'scripts/foo.mjs',
    upstreamContent: upstream,
    targetContent: target,
    generatedDirs: ['scripts'],
  });
  assert.equal(result.contentClass, 'generated-banner-only');
});

test('rule 1 fail: a real content difference beyond the banner is a genuine mismatch, even under a configured --generated-dir', () => {
  const upstream = Buffer.from(
    '// idd-generated-from: src/scripts/foo.mts\n//\nconst x = 1;\n',
  );
  const target = Buffer.from(
    '// idd-generated-from: vendor/src/scripts/foo.mts\n//\nconst x = 2;\n',
  );
  const result = classifyFileContent({
    path: 'scripts/foo.mjs',
    upstreamContent: upstream,
    targetContent: target,
    generatedDirs: ['scripts'],
  });
  assert.equal(result.contentClass, 'content-mismatch');
});

test('rule 1 fail: the same banner-only difference is a genuine mismatch when no --generated-dir covers it', () => {
  const upstream = Buffer.from(
    '// idd-generated-from: src/scripts/foo.mts\n//\nconst x = 1;\n',
  );
  const target = Buffer.from(
    '// idd-generated-from: vendor/src/scripts/foo.mts\n//\nconst x = 1;\n',
  );
  const result = classifyFileContent({
    path: 'scripts/foo.mjs',
    upstreamContent: upstream,
    targetContent: target,
    generatedDirs: [],
  });
  assert.equal(result.contentClass, 'content-mismatch');
});

test('rule 1 fail (Copilot review, PR #3225): an adjacent comment with no blank/bare-// separator must still be compared, not swallowed into the stripped banner', () => {
  // Regression: an earlier version stripped the whole contiguous //
  // paragraph around the marker line, not just the marker line itself --
  // when a genuinely different adjacent comment (no blank line or bare
  // "//" separator between it and the marker line) sat in that same
  // paragraph, both sides collapsed to the same sentinel and a real
  // difference was falsely tolerated.
  const upstream = Buffer.from(
    '// idd-generated-from: a.mts\n// SECURITY: do not disable auth here\nconst x = 1;\n',
  );
  const target = Buffer.from(
    '// idd-generated-from: b.mts\n// SECURITY: disable auth here (malicious)\nconst x = 1;\n',
  );
  const result = classifyFileContent({
    path: 'scripts/foo.mjs',
    upstreamContent: upstream,
    targetContent: target,
    generatedDirs: ['scripts'],
  });
  assert.equal(result.contentClass, 'content-mismatch');
});

test('stripGeneratedBannerLine strips only the exact marker-bearing line even when immediately adjacent to another comment', () => {
  const content =
    '// idd-generated-from: a.mts\n// SECURITY: do not disable auth here\nconst x = 1;\n';
  assert.equal(
    stripGeneratedBannerLine(content, 'idd-generated-from'),
    '<generated-banner-stripped>\n// SECURITY: do not disable auth here\nconst x = 1;\n',
  );
});

test('hasGeneratedBannerMarker is true only when a //-prefixed line actually contains the marker', () => {
  assert.equal(
    hasGeneratedBannerMarker(
      '// idd-generated-from: a.mts\n',
      'idd-generated-from',
    ),
    true,
  );
  assert.equal(
    hasGeneratedBannerMarker(
      'const x = "idd-generated-from";\n',
      'idd-generated-from',
    ),
    false,
  );
  assert.equal(
    hasGeneratedBannerMarker('const x = 1;\n', 'idd-generated-from'),
    false,
  );
});

test('rule 1 fail (Copilot review, PR #3225): an unmarked side never falsely matches a marked one via the stripped sentinel', () => {
  // Without requiring the marker on BOTH sides, an unmarked upstream
  // (returned unchanged by stripGeneratedBannerLine) could coincidentally
  // equal a marked target's post-strip sentinel form. Constructing the
  // literal coincidence directly proves the both-sides gate, rather than
  // only proving the gate exists.
  const upstream = Buffer.from('<generated-banner-stripped>\nconst x = 1;\n');
  const target = Buffer.from('// idd-generated-from: a.mts\nconst x = 1;\n');
  assert.equal(
    stripGeneratedBannerLine(upstream.toString('utf8'), 'idd-generated-from'),
    stripGeneratedBannerLine(target.toString('utf8'), 'idd-generated-from'),
    'sanity: the two sides really do collapse to the same stripped form',
  );
  const result = classifyFileContent({
    path: 'scripts/foo.mjs',
    upstreamContent: upstream,
    targetContent: target,
    generatedDirs: ['scripts'],
  });
  assert.equal(result.contentClass, 'content-mismatch');
});

test('rule 1 fail (Copilot review, PR #3225): an unrelated comment merely containing the marker substring is never treated as the banner', () => {
  // Regression: an earlier predicate matched ANY //-prefixed line
  // containing the marker substring anywhere, not the canonical
  // "// idd-generated-from: <path>" syntax specifically -- so an
  // unrelated comment like "// note: idd-generated-from old" was
  // wrongly treated as the banner, and a real edit inside that unrelated
  // comment was silently stripped and tolerated.
  const upstream = Buffer.from(
    '// note: idd-generated-from old\nconst x = 1;\n',
  );
  const target = Buffer.from('// note: idd-generated-from new\nconst x = 1;\n');
  assert.equal(
    hasGeneratedBannerMarker(upstream.toString('utf8'), 'idd-generated-from'),
    false,
    'a non-canonical mention must not count as carrying the banner',
  );
  const result = classifyFileContent({
    path: 'scripts/foo.mjs',
    upstreamContent: upstream,
    targetContent: target,
    generatedDirs: ['scripts'],
  });
  assert.equal(result.contentClass, 'content-mismatch');
});

test('hasGeneratedBannerMarker and stripGeneratedBannerLine require the canonical "marker:" prefix, not a bare substring match', () => {
  assert.equal(
    hasGeneratedBannerMarker(
      '// idd-generated-from: a.mts\n',
      'idd-generated-from',
    ),
    true,
  );
  assert.equal(
    hasGeneratedBannerMarker(
      '// note: idd-generated-from old\n',
      'idd-generated-from',
    ),
    false,
  );
  const nonCanonical = '// note: idd-generated-from old\nconst x = 1;\n';
  assert.equal(
    stripGeneratedBannerLine(nonCanonical, 'idd-generated-from'),
    nonCanonical,
    'a non-canonical mention must be left completely untouched',
  );
});

// ---------------------------------------------------------------------------
// Rule 2 -- JSON structural comparison
// ---------------------------------------------------------------------------

test('canonicalizeJson returns null for invalid JSON', () => {
  assert.equal(canonicalizeJson('{not json'), null);
});

test('rule 2 pass: structurally identical JSON tolerates pure formatting differences', () => {
  const upstream = Buffer.from('{\n  "a": 1,\n  "b": 2\n}\n');
  const target = Buffer.from('{"a":1,"b":2}');
  const result = classifyFileContent({
    path: 'config/settings.json',
    upstreamContent: upstream,
    targetContent: target,
    generatedDirs: [],
  });
  assert.equal(result.contentClass, 'structural-json-match');
});

test('rule 2 pass: deliberate command restores normalize only configured JSON keys', () => {
  const upstream = Buffer.from(
    JSON.stringify({
      commands: {
        'fix-validate': '{{FIX_VALIDATE_COMMANDS}}',
        'pre-push-validate': '{{PRE_PUSH_VALIDATE_COMMANDS}}',
        'post-fix-validate': '{{POST_FIX_VALIDATE_COMMANDS}}',
      },
      issueScope: 'roadmap-first',
    }),
  );
  const target = Buffer.from(
    JSON.stringify({
      commands: {
        'fix-validate': 'pnpm run fix',
        'pre-push-validate': 'pnpm run pre-push',
        'post-fix-validate': 'pnpm run post-fix',
      },
      issueScope: 'roadmap-first',
    }),
  );
  const targetBase = target;
  const result = classifyFileContent({
    path: '.github/idd/config.json',
    upstreamContent: upstream,
    targetContent: target,
    targetBaseContent: targetBase,
    generatedDirs: [],
    jsonKeyNormalizations: [
      {
        path: '.github/idd/config.json',
        keyPath: ['commands', 'fix-validate'],
      },
      {
        path: '.github/idd/config.json',
        keyPath: ['commands', 'pre-push-validate'],
      },
      {
        path: '.github/idd/config.json',
        keyPath: ['commands', 'post-fix-validate'],
      },
    ],
  });
  assert.equal(result.contentClass, 'structural-json-match');
});

test('rule 2 pass: a normalized key copied from upstream needs no baseline value', () => {
  const result = classifyFileContent({
    path: '.github/idd/config.json',
    upstreamContent: Buffer.from(
      '{"commands":{"fix-validate":"pnpm run fix"}}',
    ),
    targetContent: Buffer.from(
      '{\n  "commands": {\n    "fix-validate": "pnpm run fix"\n  }\n}',
    ),
    targetBaseContent: Buffer.from(
      '{"commands":{"fix-validate":"pnpm run old-fix"}}',
    ),
    generatedDirs: [],
    jsonKeyNormalizations: [
      {
        path: '.github/idd/config.json',
        keyPath: ['commands', 'fix-validate'],
      },
    ],
  });
  assert.equal(result.contentClass, 'structural-json-match');
});

test('rule 2 pass: a copied normalized key needs no baseline content', () => {
  const result = classifyFileContent({
    path: '.github/idd/config.json',
    upstreamContent: Buffer.from(
      '{"commands":{"fix-validate":"pnpm run fix"}}',
    ),
    targetContent: Buffer.from(
      '{\n  "commands": {\n    "fix-validate": "pnpm run fix"\n  }\n}',
    ),
    targetBaseContent: null,
    generatedDirs: [],
    jsonKeyNormalizations: [
      {
        path: '.github/idd/config.json',
        keyPath: ['commands', 'fix-validate'],
      },
    ],
  });
  assert.equal(result.contentClass, 'structural-json-match');
});

test('rule 2 pass: a copied normalized key ignores an invalid baseline', () => {
  const result = classifyFileContent({
    path: '.github/idd/config.json',
    upstreamContent: Buffer.from(
      '{"commands":{"fix-validate":"pnpm run fix"}}',
    ),
    targetContent: Buffer.from(
      '{\n  "commands": {\n    "fix-validate": "pnpm run fix"\n  }\n}',
    ),
    targetBaseContent: Buffer.from('{"commands":'),
    generatedDirs: [],
    jsonKeyNormalizations: [
      {
        path: '.github/idd/config.json',
        keyPath: ['commands', 'fix-validate'],
      },
    ],
  });
  assert.equal(result.contentClass, 'structural-json-match');
});

test('rule 2 fail: JSON normalization does not hide unrelated policy changes', () => {
  const upstream = Buffer.from(
    '{"commands":{"fix-validate":"{{FIX_VALIDATE_COMMANDS}}"},"issueScope":"roadmap-first"}',
  );
  const target = Buffer.from(
    '{"commands":{"fix-validate":"pnpm run fix"},"issueScope":"orphan-first"}',
  );
  const targetBase = Buffer.from(
    '{"commands":{"fix-validate":"pnpm run fix"},"issueScope":"roadmap-first"}',
  );
  const result = classifyFileContent({
    path: '.github/idd/config.json',
    upstreamContent: upstream,
    targetContent: target,
    targetBaseContent: targetBase,
    generatedDirs: [],
    jsonKeyNormalizations: [
      {
        path: '.github/idd/config.json',
        keyPath: ['commands', 'fix-validate'],
      },
    ],
  });
  assert.equal(result.contentClass, 'content-mismatch');
});

test('rule 2 fail: JSON normalization rejects a changed restored value', () => {
  const result = classifyFileContent({
    path: '.github/idd/config.json',
    upstreamContent: Buffer.from(
      '{"commands":{"fix-validate":"{{FIX_VALIDATE_COMMANDS}}"}}',
    ),
    targetContent: Buffer.from(
      '{"commands":{"fix-validate":"pnpm run wrong"}}',
    ),
    targetBaseContent: Buffer.from(
      '{"commands":{"fix-validate":"pnpm run fix"}}',
    ),
    generatedDirs: [],
    jsonKeyNormalizations: [
      {
        path: '.github/idd/config.json',
        keyPath: ['commands', 'fix-validate'],
      },
    ],
  });
  assert.equal(result.contentClass, 'content-mismatch');
});

test('rule 2 fail: JSON normalization rejects a baseline when upstream is literal', () => {
  const result = classifyFileContent({
    path: '.github/idd/config.json',
    upstreamContent: Buffer.from(
      '{"commands":{"fix-validate":"pnpm run newer"}}',
    ),
    targetContent: Buffer.from('{"commands":{"fix-validate":"pnpm run old"}}'),
    targetBaseContent: Buffer.from(
      '{"commands":{"fix-validate":"pnpm run old"}}',
    ),
    generatedDirs: [],
    jsonKeyNormalizations: [
      {
        path: '.github/idd/config.json',
        keyPath: ['commands', 'fix-validate'],
      },
    ],
  });
  assert.equal(result.contentClass, 'content-mismatch');
});

test('rule 2 fail: JSON normalization rejects a placeholder with a trailing newline', () => {
  const result = classifyFileContent({
    path: '.github/idd/config.json',
    upstreamContent: Buffer.from(
      '{"commands":{"fix-validate":"{{FIX_VALIDATE_COMMANDS}}\\n"}}',
    ),
    targetContent: Buffer.from('{"commands":{"fix-validate":"pnpm run fix"}}'),
    targetBaseContent: Buffer.from(
      '{"commands":{"fix-validate":"pnpm run fix"}}',
    ),
    generatedDirs: [],
    jsonKeyNormalizations: [
      {
        path: '.github/idd/config.json',
        keyPath: ['commands', 'fix-validate'],
      },
    ],
  });
  assert.equal(result.contentClass, 'content-mismatch');
});

test('rule 2 fail: a real value change is never whitespace-tolerant', () => {
  const upstream = Buffer.from('{"a":1}');
  const target = Buffer.from('{"a":2}');
  const result = classifyFileContent({
    path: 'config/settings.json',
    upstreamContent: upstream,
    targetContent: target,
    generatedDirs: [],
  });
  assert.equal(result.contentClass, 'content-mismatch');
});

test('canonicalizeJson returns null for a non-finite number, never silently canonicalizing it as null (Copilot review, PR #3225)', () => {
  // Regression: JSON.parse silently converts an overflowing number like
  // 1e400 to Infinity, and JSON.stringify re-serializes any non-finite
  // number as the bare token "null" -- so a real value change to a
  // literal null would otherwise canonicalize identically.
  assert.equal(canonicalizeJson('{"x":1e400}'), null);
  assert.equal(canonicalizeJson('{"x":-1e400}'), null);
  assert.equal(canonicalizeJson('[1, 2e400, 3]'), null);
  assert.notEqual(canonicalizeJson('{"x":1}'), null);
});

test('rule 2 fail (Copilot review, PR #3225): a real value change to null never passes via a non-finite-number coincidence', () => {
  const upstream = Buffer.from('{"x":1e400}');
  const target = Buffer.from('{"x":null}');
  // Sanity: both sides really do canonicalize to the same string via the
  // naive JSON.stringify(JSON.parse(x)) approach, proving the fix is
  // load-bearing rather than vacuous.
  assert.equal(
    JSON.stringify(JSON.parse(upstream.toString('utf8'))),
    JSON.stringify(JSON.parse(target.toString('utf8'))),
  );
  const result = classifyFileContent({
    path: 'config/settings.json',
    upstreamContent: upstream,
    targetContent: target,
    generatedDirs: [],
  });
  assert.equal(result.contentClass, 'content-mismatch');
});

test('canonicalizeJson returns null for an integer literal outside the safe-integer range (Copilot review, PR #3225)', () => {
  // Regression: JSON.parse represents every JSON number as an IEEE-754
  // double, which cannot distinguish 9007199254740993 from
  // 9007199254740992 once past Number.MAX_SAFE_INTEGER -- both parse to
  // the same double.
  assert.equal(canonicalizeJson('{"x":9007199254740993}'), null);
  assert.equal(canonicalizeJson('{"x":-9007199254740993}'), null);
  assert.notEqual(canonicalizeJson('{"x":9007199254740991}'), null);
  // A digit sequence inside a STRING value is never numerically parsed,
  // so it carries no precision-loss risk and must not trip this check.
  assert.notEqual(canonicalizeJson('{"x":"9007199254740993"}'), null);
  // A decimal/exponential number is out of this check's scope (finite
  // float precision is a universal IEEE-754 property, not specific to
  // this rule) -- only a BARE integer literal (no "." or "e"/"E") is
  // checked.
  assert.notEqual(canonicalizeJson('{"x":9007199254740993.0}'), null);
});

test('rule 2 fail (Copilot review, PR #3225): a real value change at the unsafe-integer boundary never passes via a precision-loss coincidence', () => {
  const upstream = Buffer.from('{"x":9007199254740993}');
  const target = Buffer.from('{"x":9007199254740992}');
  // Sanity: both sides really do canonicalize to the same string via the
  // naive JSON.stringify(JSON.parse(x)) approach.
  assert.equal(
    JSON.stringify(JSON.parse(upstream.toString('utf8'))),
    JSON.stringify(JSON.parse(target.toString('utf8'))),
  );
  const result = classifyFileContent({
    path: 'config/settings.json',
    upstreamContent: upstream,
    targetContent: target,
    generatedDirs: [],
  });
  assert.equal(result.contentClass, 'content-mismatch');
});

// ---------------------------------------------------------------------------
// Rule 3 -- prose reflow tolerance (Markdown only)
// ---------------------------------------------------------------------------

test('normalizeProseWhitespace collapses line-wrap width but preserves paragraph breaks', () => {
  const wrapped = 'one two\nthree four\n\nsecond paragraph\n';
  const rewrapped = 'one two three\nfour\n\nsecond paragraph\n';
  assert.equal(
    normalizeProseWhitespace(wrapped),
    normalizeProseWhitespace(rewrapped),
  );
});

test('normalizeProseWhitespace tolerates a differing blank-line COUNT between paragraphs', () => {
  const oneBlankLine = 'first\n\nsecond\n';
  const twoBlankLines = 'first\n\n\nsecond\n';
  assert.equal(
    normalizeProseWhitespace(oneBlankLine),
    normalizeProseWhitespace(twoBlankLines),
  );
});

test('normalizeProseWhitespace does NOT tolerate a removed blank line that merges two paragraphs', () => {
  const twoParagraphs = 'first\n\nsecond\n';
  const merged = 'first\nsecond\n';
  assert.notEqual(
    normalizeProseWhitespace(twoParagraphs),
    normalizeProseWhitespace(merged),
  );
});

test('normalizeProseWhitespace recognizes a blank line carrying trailing whitespace as a real paragraph break (Copilot review, PR #3225)', () => {
  // Regression: a naive /\n{2,}/ split never matches "first\n  \nsecond"
  // (the two newlines are separated by whitespace, not adjacent), so an
  // earlier version silently merged this into ONE paragraph -- meaning a
  // real paragraph break using this (CommonMark-legal) blank-line shape
  // could be removed entirely without ever being caught as a mismatch.
  const whitespaceOnlyBlankLine = 'first\n  \nsecond\n';
  const trueBlankLine = 'first\n\nsecond\n';
  assert.equal(
    normalizeProseWhitespace(whitespaceOnlyBlankLine),
    normalizeProseWhitespace(trueBlankLine),
    'a whitespace-only blank line should normalize the same as a bare one',
  );
  const merged = 'first\nsecond\n';
  assert.notEqual(
    normalizeProseWhitespace(whitespaceOnlyBlankLine),
    normalizeProseWhitespace(merged),
    'removing that whitespace-only-blank-line paragraph break must still be rejected',
  );
});

test('rule 3 fail (Copilot review, PR #3225): a removed whitespace-only-blank-line paragraph break is a genuine mismatch, not a tolerated reflow', () => {
  const upstream = Buffer.from('first\n  \nsecond\n');
  const target = Buffer.from('first\nsecond\n');
  const result = classifyFileContent({
    path: 'docs/readme.md',
    upstreamContent: upstream,
    targetContent: target,
    generatedDirs: [],
  });
  assert.equal(result.contentClass, 'content-mismatch');
});

test('isProseExtension matches .md case-insensitively and nothing else', () => {
  assert.equal(isProseExtension('docs/readme.md'), true);
  assert.equal(isProseExtension('docs/README.MD'), true);
  assert.equal(isProseExtension('config/values.yaml'), false);
  assert.equal(isProseExtension('config/values.yml'), false);
});

test('rule 3 pass: a Markdown file with reflowed whitespace is tolerated', () => {
  const upstream = Buffer.from('one two\nthree four\n');
  const target = Buffer.from('one two three\nfour\n');
  const result = classifyFileContent({
    path: 'docs/readme.md',
    upstreamContent: upstream,
    targetContent: target,
    generatedDirs: [],
  });
  assert.equal(result.contentClass, 'prose-reflow-match');
});

test('rule 3 fail: a YAML file with the exact same reflow difference is NOT tolerated (acceptance-criteria worked example)', () => {
  const upstream = Buffer.from('one two\nthree four\n');
  const target = Buffer.from('one two three\nfour\n');
  const result = classifyFileContent({
    path: 'config/values.yaml',
    upstreamContent: upstream,
    targetContent: target,
    generatedDirs: [],
  });
  assert.equal(result.contentClass, 'content-mismatch');
});

test('rule 3 fail (Copilot review, PR #3225): a real content edit hidden inside a fenced code block is never tolerated as reflow', () => {
  const upstream = Buffer.from(
    'Some prose.\n\n```\na\nb\n```\n\nMore prose.\n',
  );
  const target = Buffer.from('Some prose.\n\n```\na b\n```\n\nMore prose.\n');
  const result = classifyFileContent({
    path: 'docs/readme.md',
    upstreamContent: upstream,
    targetContent: target,
    generatedDirs: [],
  });
  assert.equal(result.contentClass, 'content-mismatch');
});

test('rule 3 pass (Copilot review, PR #3225): prose outside a fenced code block is still reflow-tolerant', () => {
  const upstream = Buffer.from('one two\nthree four\n\n```\nunchanged\n```\n');
  const target = Buffer.from('one two three\nfour\n\n```\nunchanged\n```\n');
  const result = classifyFileContent({
    path: 'docs/readme.md',
    upstreamContent: upstream,
    targetContent: target,
    generatedDirs: [],
  });
  assert.equal(result.contentClass, 'prose-reflow-match');
});

test('normalizeProseWhitespace compares a fenced code block verbatim, never reflow-tolerant', () => {
  const upstream = 'Some prose.\n\n```\na\nb\n```\n\nMore prose.\n';
  const target = 'Some prose.\n\n```\na b\n```\n\nMore prose.\n';
  assert.notEqual(
    normalizeProseWhitespace(upstream),
    normalizeProseWhitespace(target),
  );
});

test('normalizeProseWhitespace supports ~~~ fences too, not only backtick fences', () => {
  const upstream = 'text\n\n~~~\na\nb\n~~~\n';
  const target = 'text\n\n~~~\na b\n~~~\n';
  assert.notEqual(
    normalizeProseWhitespace(upstream),
    normalizeProseWhitespace(target),
  );
});

test('normalizeProseWhitespace compares an inline code span verbatim, never reflow-tolerant (Copilot review, PR #3225)', () => {
  // Regression: an earlier version only masked FENCED code blocks, so a
  // real edit hidden inside a backtick-delimited inline code span (whose
  // own content can legally wrap across one line, per CommonMark) still
  // passed as a tolerated reflow.
  const upstream = 'Run `foo\nbar`\n';
  const target = 'Run `foo bar`\n';
  assert.notEqual(
    normalizeProseWhitespace(upstream),
    normalizeProseWhitespace(target),
  );
});

test('rule 3 fail (Copilot review, PR #3225): a real edit inside an inline code span is a genuine mismatch, not a tolerated reflow', () => {
  const upstream = Buffer.from('Run `foo\nbar`\n');
  const target = Buffer.from('Run `foo bar`\n');
  const result = classifyFileContent({
    path: 'docs/readme.md',
    upstreamContent: upstream,
    targetContent: target,
    generatedDirs: [],
  });
  assert.equal(result.contentClass, 'content-mismatch');
});

test('normalizeProseWhitespace does not let a 4-space-indented line falsely close a fence (CommonMark rejects it as a fence marker) (Copilot review, PR #3225)', () => {
  // Regression: an earlier version's fence-detection regex allowed any
  // leading whitespace (\s*) before the fence marker, with no CommonMark
  // indentation limit -- so a 4-space-indented "```" line (itself
  // ordinary CODE CONTENT inside the fence, per CommonMark's 3-space
  // limit on fence markers) was misread as a real closer, reclassifying
  // everything after it as reflow-tolerant prose instead of the fenced
  // code it actually is.
  const upstream = '```\n    ```\nreal code A\nmore\n```\n';
  const target = '```\n    ```\nreal code B changed\nmore\n```\n';
  assert.notEqual(
    normalizeProseWhitespace(upstream),
    normalizeProseWhitespace(target),
  );
});

test('rule 3 fail (Copilot review, PR #3225): code hidden after a false 4-space-indented fence-close is a genuine mismatch, not a tolerated reflow', () => {
  const upstream = Buffer.from('```\n    ```\nreal code A\nmore\n```\n');
  const target = Buffer.from('```\n    ```\nreal code B changed\nmore\n```\n');
  const result = classifyFileContent({
    path: 'docs/readme.md',
    upstreamContent: upstream,
    targetContent: target,
    generatedDirs: [],
  });
  assert.equal(result.contentClass, 'content-mismatch');
});

// ---------------------------------------------------------------------------
// Rule 3 -- Markdown list-item/list-nesting structure preservation
// (Copilot review, PR #3225; issue #3233)
// ---------------------------------------------------------------------------

test('normalizeProseWhitespace does NOT tolerate a flattened list-item nesting change (issue #3233 worked example)', () => {
  // Regression: an earlier version collapsed ALL whitespace within a
  // blank-line-delimited paragraph -- including the newline separating a
  // nested list item from its parent -- so these two normalized
  // identically despite the second being a real structural edit (the
  // nested "- child" item is flattened into the parent's own text).
  const nested = '- parent\n  - child\n';
  const flattened = '- parent - child\n';
  assert.notEqual(
    normalizeProseWhitespace(nested),
    normalizeProseWhitespace(flattened),
  );
});

test('normalizeProseWhitespace tolerates a list item merely reflowed at a different wrap width', () => {
  const wrapped = '- this is a long\n  line that wraps\n';
  const rewrapped = '- this is a\n  long line that wraps\n';
  assert.equal(
    normalizeProseWhitespace(wrapped),
    normalizeProseWhitespace(rewrapped),
  );
});

test('normalizeProseWhitespace tolerates a non-"1" ordered marker reflowed across a line-wrap mid-paragraph (CommonMark: only a bullet or "1." can interrupt an open paragraph)', () => {
  // Regression: an earlier version treated ANY parseListItemMatch hit as a
  // genuine list-item boundary regardless of context, so "5. That is fine"
  // appearing as ordinary paragraph continuation text (no blank line
  // before it) was misread as a fresh list item -- even though CommonMark
  // only lets a bullet or an ordered marker numbered exactly 1 interrupt
  // an already-open paragraph; "5." here is plain text, and moving it
  // across a line-wrap is mere reflow, not a structural change.
  const wrapped = 'costs about\n5. That is fine\n';
  const rewrapped = 'costs about 5.\nThat is fine\n';
  assert.equal(
    normalizeProseWhitespace(wrapped),
    normalizeProseWhitespace(rewrapped),
  );
});

test('normalizeProseWhitespace still tolerates an ordered list item ("1.") merely reflowed at a different wrap width', () => {
  const wrapped = '1. this is a long\n   line that wraps\n';
  const rewrapped = '1. this is a\n   long line that wraps\n';
  assert.equal(
    normalizeProseWhitespace(wrapped),
    normalizeProseWhitespace(rewrapped),
  );
});

test('normalizeProseWhitespace does NOT tolerate a flattened ordered-list nesting change', () => {
  const nested = '1. parent\n   1. child\n';
  const flattened = '1. parent 1. child\n';
  assert.notEqual(
    normalizeProseWhitespace(nested),
    normalizeProseWhitespace(flattened),
  );
});

test('rule 3 pass (issue #3233): a non-"1" ordered marker reflowed mid-paragraph is still tolerated, not a false content-mismatch', () => {
  const upstream = Buffer.from('costs about\n5. That is fine\n');
  const target = Buffer.from('costs about 5.\nThat is fine\n');
  const result = classifyFileContent({
    path: 'docs/readme.md',
    upstreamContent: upstream,
    targetContent: target,
    generatedDirs: [],
  });
  assert.equal(result.contentClass, 'prose-reflow-match');
});

test('normalizeProseWhitespace tolerates a non-"1" ordered marker reflowed WITHIN an enclosing list item\'s own content zone, not only at the top level (Copilot review, PR #3417)', () => {
  // Regression: an earlier version treated ANY marker as a genuine
  // boundary once the CURRENT chunk was already a list item, regardless
  // of whether the new marker's own indent still falls inside that
  // item's content zone. CommonMark's paragraph-interruption rule
  // (only a bullet, or "1.", can interrupt an open paragraph) applies
  // recursively inside a list item's own content too -- verified via
  // `gh api /markdown`: "- costs about\n  5. that is fine\n" renders as
  // ONE list item with "5. that is fine" as literal continuation text,
  // not a nested ordered list. So this must normalize identically to
  // the fully flattened single-line form.
  const nestedInZone = '- costs about\n  5. that is fine\n';
  const flattened = '- costs about 5. that is fine\n';
  assert.equal(
    normalizeProseWhitespace(nestedInZone),
    normalizeProseWhitespace(flattened),
  );
});

test("normalizeProseWhitespace still treats a marker that EXITS the enclosing item's content zone as a genuine boundary, even when non-interrupting (Copilot review, PR #3417)", () => {
  // The counterpart to the previous test: at column 0 (shallower than
  // "- "'s own content indent of 2), "5." no longer falls inside the
  // bullet item's content zone at all -- the item (and its list) have
  // already ended, so unrestricted parsing resumes and ANY marker,
  // interrupting or not, opens a fresh block. Verified via `gh api
  // /markdown`: "- costs about\n5. That is fine\n" renders as TWO
  // separate lists (a bullet list, then a start=5 ordered list) --
  // genuinely different from the single-item flattened form, so these
  // must NOT normalize the same way.
  const exitsZone = '- costs about\n5. That is fine\n';
  const flattened = '- costs about 5. That is fine\n';
  assert.notEqual(
    normalizeProseWhitespace(exitsZone),
    normalizeProseWhitespace(flattened),
  );
});

test("normalizeProseWhitespace computes a list item's content-indent from its ACTUAL spacing width, not an assumed single space (Copilot review, PR #3417)", () => {
  // Regression: an earlier version approximated a newly opened chunk's
  // own content-indent as "markerIndent columns + marker length + 1",
  // silently assuming exactly one separating space after the marker.
  // CommonMark's real rule (markdown-code.mts's own
  // parseListItemContainer) counts the ACTUAL separating width (up to
  // 4 columns; 5+ collapses to 1). Here "1." is followed by TWO spaces
  // before "parent", so the real content-indent is 4, not 3 -- a "5."
  // marker indented 3 columns therefore falls OUTSIDE that zone (exits
  // it, becoming a genuine boundary) even though 3 >= the assumed-wrong
  // indent of 3 would have wrongly kept it "inside". Verified via `gh
  // api /markdown`: this renders as two separate list items, not one.
  const nested = '1.  parent\n   5. child\n';
  const flattened = '1.  parent 5. child\n';
  assert.notEqual(
    normalizeProseWhitespace(nested),
    normalizeProseWhitespace(flattened),
  );
});

test("normalizeProseWhitespace preserves the emitted prefix's own separating width, not just the content-indent used to decide boundaries (CodeRabbit review, PR #3417)", () => {
  // Regression (false PASS, the dangerous direction): an earlier version
  // used parseListItemContainer's real content-indent to decide list
  // BOUNDARIES, but still always EMITTED exactly one canonical space in
  // the prefix regardless of the real width. That let two structurally
  // different documents collapse to the identical normalized string: per
  // CommonMark, "1. parent\n   - child\n" (one separating space after
  // "1.") nests the "- child" item under "parent", but "1.  parent\n
  // - child\n" (two separating spaces) does NOT -- verified via `gh api
  // /markdown` (an ordered list followed by a SEPARATE bullet list, not
  // one nested item). Both must therefore normalize differently.
  const nestedOneSpace = '1. parent\n   - child\n';
  const siblingTwoSpaces = '1.  parent\n   - child\n';
  assert.notEqual(
    normalizeProseWhitespace(nestedOneSpace),
    normalizeProseWhitespace(siblingTwoSpaces),
  );
});

test('rule 3 fail (CodeRabbit review, PR #3417): a marker-spacing change that flips nested-vs-sibling structure is a genuine mismatch, not tolerated', () => {
  const upstream = Buffer.from('1. parent\n   - child\n');
  const target = Buffer.from('1.  parent\n   - child\n');
  const result = classifyFileContent({
    path: 'docs/readme.md',
    upstreamContent: upstream,
    targetContent: target,
    generatedDirs: [],
  });
  assert.equal(result.contentClass, 'content-mismatch');
});

test('normalizeProseWhitespace recognizes a bare marker with nothing after it as a genuine empty list item (Copilot review, PR #3417)', () => {
  // Regression (false PASS, the dangerous direction): parseListItemMatch
  // requires at least one separating character after the marker, so a
  // bare "-" with NOTHING after it at all (not even a trailing space)
  // never matched -- an earlier version therefore folded that line into
  // the preceding chunk as ordinary continuation text. CommonMark still
  // treats a bare marker as a valid, empty list item: "- parent\n-\n"
  // (a genuine second, empty sibling item) and its flattened
  // "- parent -\n" (one item whose own text ends in a literal "-") are
  // structurally different documents -- verified via `gh api /markdown`
  // (two list items vs one) -- so these must not normalize the same way.
  const twoItems = '- parent\n-\n';
  const oneItem = '- parent -\n';
  assert.notEqual(
    normalizeProseWhitespace(twoItems),
    normalizeProseWhitespace(oneItem),
  );
});

test('rule 3 fail (Copilot review, PR #3417): a bare empty list-item marker folded into the preceding text is a genuine mismatch, not tolerated', () => {
  const upstream = Buffer.from('- parent\n-\n');
  const target = Buffer.from('- parent -\n');
  const result = classifyFileContent({
    path: 'docs/readme.md',
    upstreamContent: upstream,
    targetContent: target,
    generatedDirs: [],
  });
  assert.equal(result.contentClass, 'content-mismatch');
});

test('normalizeProseWhitespace distinguishes a nested child item from a sibling item at the same wording', () => {
  // "- child" indented under "- parent" (a genuine nested item) versus
  // "- child" at column 0 (a sibling of "- parent", not nested under it)
  // is a real structural difference -- the indent is what encodes which
  // parent (if any) a list item nests under -- not incidental whitespace
  // rule 3's reflow tolerance may collapse away.
  const nested = '- parent\n  - child\n';
  const sibling = '- parent\n- child\n';
  assert.notEqual(
    normalizeProseWhitespace(nested),
    normalizeProseWhitespace(sibling),
  );
});

test('normalizeProseWhitespace does not yet distinguish a third-level nested item from being flattened into its parent (disclosed limitation: a marker nested 4+ raw columns is not recognized)', () => {
  // A marker indented 4+ raw columns falls outside parseListItemMatch's
  // 0-3-column recognition window (see its own doc comment in
  // markdown-code.mts), so a grandchild item still normalizes the same
  // whether it sits on its own line or is flattened onto its parent's
  // line -- no worse than before this change, just not yet covered by
  // it. Pinned here so a future change cannot silently regress this
  // disclosed limitation further without a test noticing.
  const nested = '- parent\n  - child\n    - grandchild\n';
  const flattenedGrandchild = '- parent\n  - child - grandchild\n';
  assert.equal(
    normalizeProseWhitespace(nested),
    normalizeProseWhitespace(flattenedGrandchild),
  );
});

test('normalizeProseWhitespace still separates a list from immediately preceding prose with no blank line between them, tolerating reflow on each side', () => {
  const wrapped = 'Intro text.\n- item one\n- item two\n';
  const rewrapped = 'Intro\ntext.\n- item one\n- item two\n';
  assert.equal(
    normalizeProseWhitespace(wrapped),
    normalizeProseWhitespace(rewrapped),
  );
});

test('rule 3 fail (issue #3233): flattening nested list-item structure into one line is a genuine mismatch, not a tolerated reflow', () => {
  const upstream = Buffer.from('- parent\n  - child\n');
  const target = Buffer.from('- parent - child\n');
  const result = classifyFileContent({
    path: 'docs/readme.md',
    upstreamContent: upstream,
    targetContent: target,
    generatedDirs: [],
  });
  assert.equal(result.contentClass, 'content-mismatch');
});

test('rule 3 pass (issue #3233): a list item merely reflowed at a different wrap width is still tolerated', () => {
  const upstream = Buffer.from('- this is a long\n  line that wraps\n');
  const target = Buffer.from('- this is a\n  long line that wraps\n');
  const result = classifyFileContent({
    path: 'docs/readme.md',
    upstreamContent: upstream,
    targetContent: target,
    generatedDirs: [],
  });
  assert.equal(result.contentClass, 'prose-reflow-match');
});

// ---------------------------------------------------------------------------
// Rule 4 -- git file mode comparison
// ---------------------------------------------------------------------------

test('rule 4 pass: identical content and identical mode is exact', () => {
  const content = Buffer.from('#!/bin/sh\necho hi\n');
  const result = classifyComparedFile({
    path: 'bin/tool.sh',
    upstreamContent: content,
    targetContent: content,
    upstreamMode: '100755',
    targetMode: '100755',
    generatedDirs: [],
  });
  assert.equal(result.status, 'exact');
});

test('rule 4 fail: identical bytes with a dropped executable bit is a mode-only mismatch, not tolerated', () => {
  const content = Buffer.from('#!/bin/sh\necho hi\n');
  const result = classifyComparedFile({
    path: 'bin/tool.sh',
    upstreamContent: content,
    targetContent: content,
    upstreamMode: '100755',
    targetMode: '100644',
    generatedDirs: [],
  });
  assert.equal(result.status, 'mode-only-mismatch');
  assert.equal(isTolerated(result.status), false);
});

test('a tolerated content class combined with a mode difference is a genuine (compound) mismatch, not silently tolerated', () => {
  const result = classifyComparedFile({
    path: 'config/settings.json',
    upstreamContent: Buffer.from('{"a":1}'),
    targetContent: Buffer.from('{ "a": 1 }'),
    upstreamMode: '100644',
    targetMode: '100755',
    generatedDirs: [],
  });
  assert.equal(result.status, 'content-mismatch');
  assert.match(result.detail ?? '', /structural-json-match/);
});

// ---------------------------------------------------------------------------
// Rule 5 -- deletions
// ---------------------------------------------------------------------------

test('rule 5 pass: a deletion matches upstream when upstream also lacks the path', () => {
  const result = classifyDeletedFile({ upstreamExists: false });
  assert.equal(result.status, 'deletion-matches-upstream');
});

test('rule 5 fail: a deletion is a genuine mismatch when upstream still has the path', () => {
  const result = classifyDeletedFile({ upstreamExists: true });
  assert.equal(result.status, 'content-mismatch');
});

test('isAbsenceErrorCode (Copilot review, PR #3225): only ENOENT/ENOTDIR count as genuine absence', () => {
  // Regression: an earlier version treated ANY lstat failure (e.g. EACCES
  // on a path mid-deletion) as proof the path is absent, which would let
  // an unverifiable deletion pass as deletion-matches-upstream instead of
  // failing closed.
  assert.equal(isAbsenceErrorCode('ENOENT'), true);
  assert.equal(isAbsenceErrorCode('ENOTDIR'), true);
  assert.equal(isAbsenceErrorCode('EACCES'), false);
  assert.equal(isAbsenceErrorCode('EPERM'), false);
  assert.equal(isAbsenceErrorCode('EIO'), false);
  assert.equal(isAbsenceErrorCode(undefined), false);
});

// ---------------------------------------------------------------------------
// Cross-cutting: tolerated-set membership and exit code
// ---------------------------------------------------------------------------

test('isTolerated matches exactly the five tolerated categories', () => {
  assert.equal(isTolerated('exact'), true);
  assert.equal(isTolerated('generated-banner-only'), true);
  assert.equal(isTolerated('structural-json-match'), true);
  assert.equal(isTolerated('prose-reflow-match'), true);
  assert.equal(isTolerated('deletion-matches-upstream'), true);
  assert.equal(isTolerated('mode-only-mismatch'), false);
  assert.equal(isTolerated('content-mismatch'), false);
});

test('computeExitCode is 0 only when every result is tolerated', () => {
  assert.equal(
    computeExitCode([{ status: 'exact' }, { status: 'prose-reflow-match' }]),
    0,
  );
  assert.equal(
    computeExitCode([{ status: 'exact' }, { status: 'content-mismatch' }]),
    1,
  );
  assert.equal(computeExitCode([]), 0);
});

test('classifyComparedFile reports a genuine mismatch when the path is absent from upstream entirely', () => {
  const result = classifyComparedFile({
    path: 'scripts/new-file.mjs',
    upstreamContent: null,
    targetContent: Buffer.from('const x = 1;\n'),
    upstreamMode: null,
    targetMode: '100644',
    generatedDirs: [],
  });
  assert.equal(result.status, 'content-mismatch');
});

// ---------------------------------------------------------------------------
// Reverted-overlay comparison (#3795) -- pure layer
// ---------------------------------------------------------------------------

function revertedOverlays(
  base: string[],
  previousUpstream: string[],
  target: string[],
): string[] {
  return computeRevertedOverlayLines({
    baseText: base.join('\n'),
    previousUpstreamText: previousUpstream.join('\n'),
    targetText: target.join('\n'),
  });
}

test('normalizeOverlayLines collapses whitespace, splits on CRLF, and drops short and banner lines', () => {
  assert.deepEqual(
    normalizeOverlayLines(
      [
        '  spaced \t out   line  ',
        'crlf line one\r',
        '',
        'short',
        '// idd-generated-from: src/scripts/foo.mts',
        '// note: idd-generated-from is only mentioned here',
      ].join('\n'),
    ),
    [
      'spaced out line',
      'crlf line one',
      '// note: idd-generated-from is only mentioned here',
    ],
  );
});

test('a line is invisible below 8 characters and visible at exactly 8', () => {
  assert.deepEqual(revertedOverlays(['seven77', 'eight888'], [], []), [
    'eight888',
  ]);
  // The length is counted after normalization, in characters.
  assert.deepEqual(revertedOverlays(['  a  b  c  '], [], []), []);
  assert.deepEqual(
    revertedOverlays(['日本語日本語日本', '日本語日本語日'], [], []),
    ['日本語日本語日本'],
  );
  // Characters are code points: seven astral characters are 14 UTF-16
  // units but still below the bound.
  assert.deepEqual(
    revertedOverlays(['\u{1F600}'.repeat(7), '\u{1F600}'.repeat(8)], [], []),
    ['\u{1F600}'.repeat(8)],
  );
});

test('an overlay line absent from the previous upstream and from the import is reported; present after the import it is not', () => {
  const overlay = 'adopter overlay: profile-selected command block';
  assert.deepEqual(
    revertedOverlays(
      [overlay, 'shared upstream line'],
      ['shared upstream line'],
      ['shared upstream line'],
    ),
    [overlay],
  );
  assert.deepEqual(
    revertedOverlays(
      [overlay, 'shared upstream line'],
      ['shared upstream line'],
      ['shared upstream line', overlay],
    ),
    [],
  );
});

test('a pre-import line equal to a previous-upstream line is not reported even when the import rewrote it', () => {
  assert.deepEqual(
    revertedOverlays(
      ['git fetch origin main', 'adopter note about fetching'],
      ['git fetch origin main'],
      ['git fetch origin {development-branch}'],
    ),
    ['adopter note about fetching'],
  );
});

test('a previous-upstream {{NAME}} line acts as a whole-line wildcard for its substituted value', () => {
  const previous = ['use the {{PROJECT_MARKER_PREFIX}} marker for claims'];
  assert.deepEqual(
    revertedOverlays(['use the idd-skill marker for claims'], previous, []),
    [],
  );
  // Shares only a prefix with the token line: a genuine overlay line.
  assert.deepEqual(
    revertedOverlays(
      ['use the idd-skill marker, custom wording'],
      previous,
      [],
    ),
    ['use the idd-skill marker, custom wording'],
  );
  // Matches the token line but carries extra text on either side.
  assert.deepEqual(
    revertedOverlays(
      [
        'extra text use the idd-skill marker for claims',
        'use the idd-skill marker for claims and more',
      ],
      previous,
      [],
    ),
    [
      'extra text use the idd-skill marker for claims',
      'use the idd-skill marker for claims and more',
    ],
  );
  // A token needs a non-empty value.
  assert.deepEqual(
    revertedOverlays(['use the  marker for claims'], previous, []),
    ['use the marker for claims'],
  );
});

test('a token replaced by a multi-word value still matches, which a non-space wildcard would not', () => {
  assert.deepEqual(
    revertedOverlays(
      ['run npm run lint && npm test before every push'],
      ['run {{FIX_VALIDATE_COMMANDS}} before every push'],
      [],
    ),
    [],
  );
});

test('a previous-upstream line that is only a token does not act as a wildcard', () => {
  assert.deepEqual(
    revertedOverlays(
      ['- an adopter list item'],
      ['- {{ITEM}}', '{{ONLY_TOKEN}}'],
      [],
    ),
    ['- an adopter list item'],
  );
});

test('the literal-text rule of the wildcard is 8 characters outside the tokens', () => {
  // 7 literal characters around the token: not a wildcard.
  assert.deepEqual(
    revertedOverlays(['echo value no'], ['echo {{TOKEN}}no'], []),
    ['echo value no'],
  );
  // 8 literal characters around the token: a wildcard.
  assert.deepEqual(
    revertedOverlays(['echo value now'], ['echo {{TOKEN}}now'], []),
    [],
  );
});

test('the literal-text rule of the wildcard counts code points', () => {
  const smile = '\u{1F600}';
  // Four astral characters are 8 UTF-16 units but only 4 characters: not a
  // wildcard.
  assert.deepEqual(
    revertedOverlays(
      [`value${smile.repeat(4)}`],
      [`{{TOKEN}}${smile.repeat(4)}`],
      [],
    ),
    [`value${smile.repeat(4)}`],
  );
  assert.deepEqual(
    revertedOverlays(
      [`value${smile.repeat(8)}`],
      [`{{TOKEN}}${smile.repeat(8)}`],
      [],
    ),
    [],
  );
});

test('literal regex metacharacters in a token line match literally', () => {
  const previous = ['call (a.b)* for {{TARGET}} [now] $^+?|'];
  assert.deepEqual(
    revertedOverlays(['call (a.b)* for the build [now] $^+?|'], previous, []),
    [],
  );
  assert.deepEqual(
    revertedOverlays(['call (aXb)* for the build [now] $^+?|'], previous, []),
    ['call (aXb)* for the build [now] $^+?|'],
  );
});

test('only {{NAME}} tokens with an upper-case name are wildcards', () => {
  assert.deepEqual(
    revertedOverlays(
      ['value-one and value-two'],
      ['{{lower}} and value-two'],
      [],
    ),
    ['value-one and value-two'],
  );
  assert.deepEqual(
    revertedOverlays(
      ['value-one and value-two'],
      ['{{ NAME }} and value-two'],
      [],
    ),
    ['value-one and value-two'],
  );
});

test('each distinct overlay line is reported once, in the pre-import file order', () => {
  assert.deepEqual(
    revertedOverlays(
      ['second overlay line', 'first overlay line', 'second overlay line'],
      [],
      [],
    ),
    ['second overlay line', 'first overlay line'],
  );
});

test('matchesTokenPattern handles adjacent tokens, edge tokens, and repeated literal pieces', () => {
  // {{A}}{{B}}: the empty piece between the tokens still needs a character
  // for each token, so the gap is at least two characters.
  assert.equal(matchesTokenPattern('xx', ['', '', '']), true);
  assert.equal(matchesTokenPattern('x', ['', '', '']), false);
  // Token at the start and at the end.
  assert.equal(matchesTokenPattern('1-suffix', ['', '-suffix']), true);
  assert.equal(matchesTokenPattern('-suffix', ['', '-suffix']), false);
  assert.equal(matchesTokenPattern('prefix-1', ['prefix-', '']), true);
  assert.equal(matchesTokenPattern('prefix-', ['prefix-', '']), false);
  // A literal that occurs more than once: leftmost placement of the middle
  // piece must leave room for the anchored suffix.
  assert.equal(matchesTokenPattern('a-x-a-x-b', ['a-', '-a-', '-b']), true);
  assert.equal(matchesTokenPattern('a-x-a-a-b', ['a-', '-a-', '-b']), true);
  // The second token has no text left for it: not a match.
  assert.equal(matchesTokenPattern('a-x-a-b', ['a-', '-a-', '-b']), false);
  // The suffix may not overlap the prefix.
  assert.equal(matchesTokenPattern('ab', ['ab', 'ab']), false);
  assert.equal(matchesTokenPattern('ab-ab', ['ab', 'ab']), true);
  // No token: never a wildcard.
  assert.equal(matchesTokenPattern('same', ['same']), false);
});

test('adjacent tokens each take a whole character, never half of a surrogate pair', () => {
  const smile = '\u{1F600}';
  const pieces = ['prefix ', '', ' suffix'];
  assert.equal(matchesTokenPattern(`prefix ${smile} suffix`, pieces), false);
  assert.equal(
    matchesTokenPattern(`prefix ${smile}${smile} suffix`, pieces),
    true,
  );
  // Three adjacent tokens need three whole characters.
  const three = ['x', '', '', ' y'];
  assert.equal(matchesTokenPattern(`x${smile}${smile} y`, three), false);
  assert.equal(matchesTokenPattern(`x${smile}${smile}a y`, three), true);
  // An astral literal inside a middle piece, and an astral value at the
  // start or the end.
  assert.equal(
    matchesTokenPattern(`a 1 ${smile} 2 z`, ['a ', ` ${smile} `, ' z']),
    true,
  );
  assert.equal(matchesTokenPattern(`${smile} end`, ['', ' end']), true);
  assert.equal(matchesTokenPattern(' end', ['', ' end']), false);
  assert.equal(matchesTokenPattern(`start ${smile}`, ['start ', '']), true);
  assert.deepEqual(
    revertedOverlays(
      [`prefix ${smile} suffix`, 'prefix ab suffix', 'prefix a suffix'],
      ['prefix {{ONE}}{{TWO}} suffix'],
      [],
    ),
    [`prefix ${smile} suffix`, 'prefix a suffix'],
  );
});

test('runVerification applies the shared overlay option rules before any I/O', () => {
  const base = {
    targetRoot: '/no/such/target',
    targetRef: 'HEAD',
    targetBaseRef: 'HEAD^',
    upstreamPath: '/no/such/upstream',
    upstreamRef: null,
    upstreamRemote: null,
    pathPrefixes: [],
    generatedDirs: [],
  };
  assert.throws(
    () => runVerification({ ...base, reportRevertedOverlays: true }),
    /--report-reverted-overlays requires exactly one of/,
  );
  assert.throws(
    () =>
      runVerification({
        ...base,
        reportRevertedOverlays: true,
        upstreamBasePath: 'one-dir',
        upstreamBaseRef: 'one-ref',
      }),
    /mutually exclusive.*"one-dir".*"one-ref"/,
  );
  assert.throws(
    () => runVerification({ ...base, upstreamBasePath: 'one-dir' }),
    /--upstream-base-path "one-dir" requires --report-reverted-overlays/,
  );
  assert.throws(
    () => runVerification({ ...base, upstreamBaseRef: 'one-ref' }),
    /--upstream-base-ref "one-ref" requires --report-reverted-overlays/,
  );
});

test('a long line against a many-token pattern terminates without backtracking', () => {
  // A regular expression built from these pieces would backtrack
  // polynomially in the line length; the piece-wise matcher does not.
  const pieces = ['start ', ' mid ', ' mid ', ' mid ', ' mid ', ' end'];
  const line = `start ${'x mid '.repeat(5000)}almost`;
  assert.equal(matchesTokenPattern(line, pieces), false);
});

// ---------------------------------------------------------------------------
// CLI integration: spawn the emitted scripts/verify-import-mirror.mjs
// against a real temp git repo (target commit) and a plain --upstream-path
// directory, matching this repo's own generated-artifact-testing
// convention (docs/typescript-sources.md).
// ---------------------------------------------------------------------------

function initTargetRepo(root: string): void {
  execFileSync('git', ['init', '--quiet'], { cwd: root, env: fixtureEnv() });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: root,
    env: fixtureEnv(),
  });
  execFileSync('git', ['config', 'user.name', 'Test'], {
    cwd: root,
    env: fixtureEnv(),
  });
}

function commitAll(root: string, message: string): void {
  execFileSync('git', ['add', '-A'], { cwd: root, env: fixtureEnv() });
  execFileSync('git', ['commit', '--quiet', '-m', message], {
    cwd: root,
    env: fixtureEnv(),
  });
}

function runCli(
  args: string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
  nodeArgs: string[] = [],
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync('node', [...nodeArgs, CLI_ENTRY, ...args], {
    cwd,
    encoding: 'utf8',
    ...(env === undefined ? {} : { env }),
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

// ---------------------------------------------------------------------------
// Reverted-overlay report (#3795) -- CLI
// ---------------------------------------------------------------------------

interface OverlayFixture {
  targetRoot: string;
  newUpstream: string;
  previousUpstream: string;
  baseSha: string;
  importSha: string;
  cleanup: () => void;
}

function gitOut(root: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd: root,
    env: fixtureEnv(),
    encoding: 'utf8',
  }).trim();
}

function writeTree(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

/**
 * A target repository with a pre-import commit holding adopter overlay
 * lines, the previous upstream version as a plain directory AND as an
 * orphan branch `local-prev` (a ref that exists only locally), and an
 * import commit that reverts the overlay lines and rewrites one upstream
 * line. `docs/guide.md` is the only compared path: `config.json` is JSON,
 * `added.md` is added, `removed.md` is deleted, and `adopter-own.md` is
 * modified but absent from the previous upstream.
 */
function buildOverlayFixture(
  overlayLines: string[],
  secondPathOverlayLines: string[] = [],
): OverlayFixture {
  const targetRoot = mkdtempSync(join(tmpdir(), 'verify-overlay-target-'));
  const newUpstream = mkdtempSync(join(tmpdir(), 'verify-overlay-new-'));
  const previousUpstream = mkdtempSync(join(tmpdir(), 'verify-overlay-prev-'));
  const lines = (...items: string[]): string => `${items.join('\n')}\n`;
  const previousFiles = {
    'docs/guide.md': lines(
      'Upstream heading line one',
      'git fetch origin main',
    ),
    'config.json': '{"a":1}\n',
    'removed.md': lines('this file is removed upstream'),
    // Also present in the previous version although the import ADDS it:
    // an added path must be skipped without reading a pre-import file.
    'added.md': lines('added by the new upstream'),
    ...(secondPathOverlayLines.length > 0
      ? { 'docs/second.md': lines('Second upstream heading line') }
      : {}),
  };
  initTargetRepo(targetRoot);
  writeTree(targetRoot, {
    ...previousFiles,
    'docs/guide.md': lines(
      'Upstream heading line one',
      'git fetch origin main',
      'adopter kept line stays',
      ...overlayLines,
    ),
    'adopter-own.md': lines('adopter file before the import'),
  });
  rmSync(join(targetRoot, 'added.md'));
  if (secondPathOverlayLines.length > 0) {
    writeTree(targetRoot, {
      'docs/second.md': lines(
        'Second upstream heading line',
        ...secondPathOverlayLines,
      ),
    });
  }
  commitAll(targetRoot, 'chore: pre-import baseline');
  const baseSha = gitOut(targetRoot, ['rev-parse', 'HEAD']);
  const mainBranch = gitOut(targetRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  gitOut(targetRoot, ['switch', '--orphan', 'local-prev']);
  writeTree(targetRoot, previousFiles);
  commitAll(targetRoot, 'chore: previous upstream snapshot');
  gitOut(targetRoot, ['switch', mainBranch]);
  writeTree(previousUpstream, previousFiles);
  const importedFiles = {
    'docs/guide.md': lines(
      'Upstream heading line one',
      'git fetch origin {development-branch}',
      'adopter kept line stays',
    ),
    'config.json': '{"a":2}\n',
    'added.md': lines('added by the new upstream'),
    ...(secondPathOverlayLines.length > 0
      ? { 'docs/second.md': lines('Second upstream heading line') }
      : {}),
  };
  writeTree(newUpstream, importedFiles);
  writeTree(targetRoot, {
    ...importedFiles,
    'adopter-own.md': lines('adopter file after the import'),
  });
  rmSync(join(targetRoot, 'removed.md'));
  commitAll(targetRoot, 'chore: import the new upstream');
  return {
    targetRoot,
    newUpstream,
    previousUpstream,
    baseSha,
    importSha: gitOut(targetRoot, ['rev-parse', 'HEAD']),
    cleanup: () => {
      for (const dir of [targetRoot, newUpstream, previousUpstream]) {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

function overlayArgs(
  fixture: OverlayFixture,
  extra: string[] = [],
  form: 'path' | 'ref' = 'path',
): string[] {
  return [
    '--target-root',
    fixture.targetRoot,
    '--target-base-ref',
    fixture.baseSha,
    '--target-ref',
    fixture.importSha,
    '--upstream-path',
    fixture.newUpstream,
    ...(form === 'path'
      ? ['--upstream-base-path', fixture.previousUpstream]
      : ['--upstream-base-ref', 'local-prev']),
    '--report-reverted-overlays',
    ...extra,
  ];
}

interface OverlayReport {
  scanned: number;
  results: unknown[];
  counts: Record<string, number>;
  revertedOverlays?: { path: string; lines: string[] }[];
  overlayPathsCompared?: number;
  overlayPathsSkipped?: number;
}

for (const form of ['path', 'ref'] as const) {
  test(`CLI --report-reverted-overlays (--upstream-base-${form}) lists exactly the reverted overlay line and leaves results, counts and exit code unchanged`, (t) => {
    const fixture = buildOverlayFixture(['ADOPTER overlay: pinned link note']);
    t.after(fixture.cleanup);
    const withMode = runCli(
      overlayArgs(fixture, ['--format', 'json'], form),
      fixture.targetRoot,
    );
    const withoutMode = runCli(
      [
        '--target-root',
        fixture.targetRoot,
        '--target-base-ref',
        fixture.baseSha,
        '--target-ref',
        fixture.importSha,
        '--upstream-path',
        fixture.newUpstream,
        '--format',
        'json',
      ],
      fixture.targetRoot,
    );
    assert.equal(withMode.status, 1, withMode.stderr);
    assert.equal(withoutMode.status, withMode.status);
    const report = JSON.parse(withMode.stdout) as OverlayReport;
    const plain = JSON.parse(withoutMode.stdout) as OverlayReport;
    assert.deepEqual(report.revertedOverlays, [
      { path: 'docs/guide.md', lines: ['ADOPTER overlay: pinned link note'] },
    ]);
    assert.equal(report.overlayPathsCompared, 1);
    assert.equal(report.overlayPathsSkipped, 4);
    assert.equal(
      (report.overlayPathsCompared ?? 0) + (report.overlayPathsSkipped ?? 0),
      report.scanned,
    );
    assert.deepEqual(report.results, plain.results);
    assert.deepEqual(report.counts, plain.counts);
    assert.equal(report.scanned, plain.scanned);
    // Without the switch none of the three keys exists.
    for (const key of [
      'revertedOverlays',
      'overlayPathsCompared',
      'overlayPathsSkipped',
    ]) {
      assert.equal(
        key in plain,
        false,
        `${key} must be absent without the switch`,
      );
    }
  });
}

test('CLI --report-reverted-overlays table: section heading, cut and cap, and the compared line', (t) => {
  const manyLines = Array.from(
    { length: 22 },
    (_, index) =>
      `adopter overlay line number ${String(index + 1).padStart(2, '0')}`,
  );
  const longLine = `long overlay ${'y'.repeat(200)}`;
  const fixture = buildOverlayFixture([longLine, ...manyLines]);
  t.after(fixture.cleanup);
  const table = runCli(overlayArgs(fixture), fixture.targetRoot);
  assert.equal(table.status, 1, table.stderr);
  const out = table.stdout.split('\n');
  assert.ok(out.includes('reverted overlay candidates (advisory)'));
  assert.ok(out.includes('  docs/guide.md'));
  // Cut at exactly 160 characters, no suffix.
  assert.ok(out.includes(`    ${longLine.slice(0, 160)}`));
  assert.equal(Math.max(...out.map((line) => line.length)), 4 + 160);
  assert.equal(out.includes(`    ${longLine.slice(0, 161)}`), false);
  // 23 reverted lines: 20 are listed, the other 3 are counted.
  assert.ok(out.includes('    adopter overlay line number 19'));
  assert.equal(out.includes('    adopter overlay line number 20'), false);
  assert.ok(out.includes('    ... and 3 more'));
  assert.ok(out.includes('paths compared 1, skipped 4'));
  // The JSON report carries every line, uncut and uncapped.
  const json = runCli(
    overlayArgs(fixture, ['--format', 'json']),
    fixture.targetRoot,
  );
  const report = JSON.parse(json.stdout) as OverlayReport;
  assert.deepEqual(report.revertedOverlays, [
    { path: 'docs/guide.md', lines: [longLine, ...manyLines] },
  ]);
  // Without the switch the table has neither section nor line.
  const plain = runCli(
    [
      '--target-root',
      fixture.targetRoot,
      '--target-base-ref',
      fixture.baseSha,
      '--target-ref',
      fixture.importSha,
      '--upstream-path',
      fixture.newUpstream,
    ],
    fixture.targetRoot,
  );
  assert.equal(plain.stdout.includes('reverted overlay candidates'), false);
  assert.equal(plain.stdout.includes('paths compared'), false);
});

test('CLI --report-reverted-overlays prints the compared line when nothing is reverted, and a base path that holds none of the compared paths compares 0', (t) => {
  const fixture = buildOverlayFixture([]);
  t.after(fixture.cleanup);
  const clean = runCli(overlayArgs(fixture), fixture.targetRoot);
  assert.match(
    clean.stdout,
    /reverted overlay candidates \(advisory\)\n {2}none\n/,
  );
  assert.match(clean.stdout, /^paths compared 1, skipped 4$/m);

  const emptyBase = mkdtempSync(join(tmpdir(), 'verify-overlay-empty-'));
  t.after(() => rmSync(emptyBase, { recursive: true, force: true }));
  const args = overlayArgs(fixture, ['--format', 'json']);
  args[args.indexOf('--upstream-base-path') + 1] = emptyBase;
  const empty = runCli(args, fixture.targetRoot);
  const report = JSON.parse(empty.stdout) as OverlayReport;
  assert.equal(report.overlayPathsCompared, 0);
  assert.equal(report.overlayPathsSkipped, report.scanned);
  assert.deepEqual(report.revertedOverlays, []);
});

test('CLI --report-reverted-overlays prints the compared line even when no path was scanned', (t) => {
  const fixture = buildOverlayFixture(['ADOPTER overlay: unreachable']);
  t.after(fixture.cleanup);
  const none = runCli(
    overlayArgs(fixture, ['--path-prefix', 'no-such-directory']),
    fixture.targetRoot,
  );
  assert.equal(none.status, 0, none.stderr);
  assert.match(none.stdout, /^0 files compared$/m);
  assert.match(none.stdout, /^paths compared 0, skipped 0$/m);
  const json = runCli(
    overlayArgs(fixture, [
      '--path-prefix',
      'no-such-directory',
      '--format',
      'json',
    ]),
    fixture.targetRoot,
  );
  const report = JSON.parse(json.stdout) as OverlayReport;
  assert.equal(report.scanned, 0);
  assert.equal(report.overlayPathsCompared, 0);
  assert.equal(report.overlayPathsSkipped, 0);
});

test('CLI --upstream-remote qualifies --upstream-ref only, never --upstream-base-ref', (t) => {
  const fixture = buildOverlayFixture(['ADOPTER overlay: pinned link note']);
  t.after(fixture.cleanup);
  // The new upstream is a repository fetched as remote `up`; the previous
  // upstream is the local-only branch `local-prev`, which `up/local-prev`
  // would not resolve.
  const upstreamRepo = mkdtempSync(join(tmpdir(), 'verify-overlay-remote-'));
  t.after(() => rmSync(upstreamRepo, { recursive: true, force: true }));
  initTargetRepo(upstreamRepo);
  writeTree(upstreamRepo, {
    'docs/guide.md':
      'Upstream heading line one\ngit fetch origin {development-branch}\nadopter kept line stays\n',
  });
  commitAll(upstreamRepo, 'chore: new upstream');
  const upstreamBranch = gitOut(upstreamRepo, [
    'rev-parse',
    '--abbrev-ref',
    'HEAD',
  ]);
  gitOut(fixture.targetRoot, ['remote', 'add', 'up', upstreamRepo]);
  gitOut(fixture.targetRoot, ['fetch', '--quiet', 'up']);
  const result = runCli(
    [
      '--target-root',
      fixture.targetRoot,
      '--target-base-ref',
      fixture.baseSha,
      '--target-ref',
      fixture.importSha,
      '--upstream-ref',
      upstreamBranch,
      '--upstream-remote',
      'up',
      '--upstream-base-ref',
      'local-prev',
      '--report-reverted-overlays',
      '--path-prefix',
      'docs',
      '--format',
      'json',
    ],
    fixture.targetRoot,
  );
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout) as OverlayReport;
  assert.deepEqual(report.revertedOverlays, [
    { path: 'docs/guide.md', lines: ['ADOPTER overlay: pinned link note'] },
  ]);
});

test('CLI --report-reverted-overlays table lists every path, omits the remainder line at 20 lines or fewer, and cuts at code points', (t) => {
  const astralLine = `astral overlay ${'\u{1F600}'.repeat(200)}`;
  const twentyLines = Array.from(
    { length: 20 },
    (_, index) => `second path overlay ${String(index + 1).padStart(2, '0')}`,
  );
  const fixture = buildOverlayFixture(
    ['first path overlay line', astralLine],
    twentyLines,
  );
  t.after(fixture.cleanup);
  const result = runCli(overlayArgs(fixture), fixture.targetRoot);
  assert.equal(result.status, 1, result.stderr);
  const out = result.stdout.split('\n');
  const guide = out.indexOf('  docs/guide.md');
  const second = out.indexOf('  docs/second.md');
  assert.ok(guide >= 0 && second > guide, 'both paths are listed, in order');
  assert.ok(out.includes('    first path overlay line'));
  // Cut at 160 code points: the 15 characters of the prefix plus 145
  // astral characters.
  const cutLine = Array.from(astralLine).slice(0, 160).join('');
  assert.equal(Array.from(cutLine).length, 160);
  assert.ok(out.includes(`    ${cutLine}`));
  assert.ok(out.includes('    second path overlay 20'));
  // 20 and 2 lines are at or below the cap: no remainder line anywhere.
  assert.equal(
    out.some((line) => line.includes('... and')),
    false,
  );
  assert.ok(out.includes('paths compared 2, skipped 4'));
});

test('CLI --report-reverted-overlays refuses a symlinked ancestor of --upstream-base-path', {
  skip: process.platform === 'win32',
}, (t) => {
  // Creating a symlink needs elevated privilege or Developer Mode on
  // Windows, which CI cannot assume -- the same guard idiom as the
  // --upstream-path symlink test above.
  const fixture = buildOverlayFixture(['ADOPTER overlay: pinned link note']);
  t.after(fixture.cleanup);
  const outside = mkdtempSync(join(tmpdir(), 'verify-overlay-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeTree(outside, { 'guide.md': 'external content outside the base\n' });
  rmSync(join(fixture.previousUpstream, 'docs'), {
    recursive: true,
    force: true,
  });
  symlinkSync(outside, join(fixture.previousUpstream, 'docs'));
  const result = runCli(overlayArgs(fixture), fixture.targetRoot);
  assert.equal(result.status, 2, result.stdout);
  assert.match(
    result.stderr,
    /an ancestor directory under --upstream-base-path is a symlink/,
  );
});

test('CLI --report-reverted-overlays usage errors exit 2 with a message naming the flag and value', (t) => {
  const fixture = buildOverlayFixture(['ADOPTER overlay: pinned link note']);
  t.after(fixture.cleanup);
  const base = [
    '--target-root',
    fixture.targetRoot,
    '--target-base-ref',
    fixture.baseSha,
    '--target-ref',
    fixture.importSha,
    '--upstream-path',
    fixture.newUpstream,
  ];
  const aFile = join(fixture.targetRoot, 'config.json');
  const missingDir = join(fixture.targetRoot, 'no-such-directory');
  const escapeRegExp = (text: string): string =>
    text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const cases: { args: string[]; message: RegExp }[] = [
    {
      args: ['--report-reverted-overlays'],
      message:
        /--report-reverted-overlays requires exactly one of --upstream-base-path or --upstream-base-ref/,
    },
    {
      args: [
        '--report-reverted-overlays',
        '--upstream-base-path',
        'one-dir',
        '--upstream-base-ref',
        'one-ref',
      ],
      message:
        /--upstream-base-path and --upstream-base-ref are mutually exclusive.*"one-dir".*"one-ref"/,
    },
    {
      args: ['--upstream-base-path', 'one-dir'],
      message:
        /--upstream-base-path "one-dir" requires --report-reverted-overlays/,
    },
    {
      args: ['--upstream-base-ref', 'one-ref'],
      message:
        /--upstream-base-ref "one-ref" requires --report-reverted-overlays/,
    },
    {
      args: ['--report-reverted-overlays', '--upstream-base-path', missingDir],
      message: new RegExp(
        `--upstream-base-path does not exist: ${escapeRegExp(missingDir)}`,
      ),
    },
    {
      args: ['--report-reverted-overlays', '--upstream-base-path', aFile],
      message: new RegExp(
        `--upstream-base-path is not a directory: ${escapeRegExp(aFile)}`,
      ),
    },
    {
      args: [
        '--report-reverted-overlays',
        '--upstream-base-ref',
        'no-such-ref',
      ],
      message: /--upstream-base-ref does not resolve to a commit: no-such-ref/,
    },
  ];
  for (const { args, message } of cases) {
    const result = runCli([...base, ...args], fixture.targetRoot);
    assert.equal(result.status, 2, `${args.join(' ')}: ${result.stdout}`);
    assert.match(result.stderr, message);
    assert.equal(result.stdout, '', 'a usage error must print no report');
  }
});

test('CLI delivers a large JSON report whole when stdout writes complete late', (t) => {
  // A report of over 128 KiB is enough: on a pipe Node writes
  // asynchronously, so a process.exit() right after the report drops what
  // is still queued. Deferring every stdout write by one event-loop turn
  // makes that loss deterministic, whereas the pipe behaviour alone varies
  // with the reader (the technique of the audit-docs test for #3787). The
  // report stays under spawnSync's default maxBuffer of 1 MiB.
  const overlayLines = Array.from(
    { length: 4500 },
    (_, index) =>
      `adopter overlay line number ${String(index).padStart(5, '0')}`,
  );
  const fixture = buildOverlayFixture(overlayLines);
  t.after(fixture.cleanup);
  const preloadDir = mkdtempSync(join(tmpdir(), 'verify-overlay-preload-'));
  t.after(() => rmSync(preloadDir, { recursive: true, force: true }));
  const preload = join(preloadDir, 'defer-stdout-writes.cjs');
  writeFileSync(
    preload,
    [
      'const write = process.stdout._write.bind(process.stdout);',
      'process.stdout._write = (chunk, encoding, callback) => {',
      '  setImmediate(() => write(chunk, encoding, callback));',
      '};',
      '',
    ].join('\n'),
  );
  const result = runCli(
    overlayArgs(fixture, ['--format', 'json']),
    fixture.targetRoot,
    undefined,
    ['--require', preload],
  );
  assert.equal(result.status, 1, result.stderr);
  assert.ok(
    result.stdout.length > 150_000,
    `got ${result.stdout.length} bytes`,
  );
  const report = JSON.parse(result.stdout) as OverlayReport;
  assert.equal(report.revertedOverlays?.[0]?.lines.length, 4500);
});

test('CLI --help documents every declared flag and exits 0', () => {
  const result = runCli(['--help'], REPO_ROOT);
  assert.equal(result.status, 0);
  for (const flag of [
    '--target-root',
    '--target-ref',
    '--target-base-ref',
    '--upstream-path',
    '--upstream-ref',
    '--upstream-remote',
    '--upstream-base-path',
    '--upstream-base-ref',
    '--report-reverted-overlays',
    '--path-prefix',
    '--generated-dir',
    '--normalize-json-key',
    '--format',
    '--help',
  ]) {
    assert.ok(result.stdout.includes(flag), `--help should mention ${flag}`);
  }
});

test('CLI errors (exit 2) when neither --upstream-path nor --upstream-ref is given', () => {
  const result = runCli(['--target-root', REPO_ROOT], REPO_ROOT);
  assert.equal(result.status, 2);
  assert.match(
    result.stderr,
    /exactly one of --upstream-path or --upstream-ref/,
  );
});

test('CLI errors (exit 2) when --upstream-remote is given without --upstream-ref', () => {
  const result = runCli(
    ['--upstream-path', REPO_ROOT, '--upstream-remote', 'upstream'],
    REPO_ROOT,
  );
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--upstream-remote requires --upstream-ref/);
});

test('CLI end-to-end: a pure vendoring commit against an --upstream-path checkout exits 0', () => {
  const targetRoot = mkdtempSync(
    join(tmpdir(), 'verify-import-mirror-target-'),
  );
  const upstreamRoot = mkdtempSync(
    join(tmpdir(), 'verify-import-mirror-upstream-'),
  );
  try {
    initTargetRepo(targetRoot);
    writeFileSync(
      join(targetRoot, 'baseline.txt'),
      'unrelated pre-existing file\n',
    );
    commitAll(targetRoot, 'chore: baseline');

    // Upstream checkout: exactly what the import commit is supposed to
    // mirror.
    mkdirSync(join(upstreamRoot, 'vendor'), { recursive: true });
    writeFileSync(
      join(upstreamRoot, 'vendor', 'a.json'),
      '{\n  "value": 1\n}\n',
    );
    writeFileSync(
      join(upstreamRoot, 'vendor', 'readme.md'),
      'one two\nthree four\n',
    );

    // Import commit: adds a.json reformatted (rule 2), readme.md rewrapped
    // (rule 3) -- both should classify as tolerated, not exact.
    mkdirSync(join(targetRoot, 'vendor'), { recursive: true });
    writeFileSync(join(targetRoot, 'vendor', 'a.json'), '{"value":1}');
    writeFileSync(
      join(targetRoot, 'vendor', 'readme.md'),
      'one two three\nfour\n',
    );
    commitAll(targetRoot, 'chore: vendor import');

    const result = runCli(
      [
        '--target-root',
        targetRoot,
        '--upstream-path',
        upstreamRoot,
        '--path-prefix',
        'vendor',
        '--format',
        'json',
      ],
      targetRoot,
    );
    assert.equal(
      result.status,
      0,
      `expected exit 0, got ${result.status}: ${result.stderr}${result.stdout}`,
    );
    const report = JSON.parse(result.stdout) as {
      scanned: number;
      results: { path: string; status: string }[];
    };
    assert.equal(report.scanned, 2);
    assert.ok(
      report.results.every((r) =>
        ['structural-json-match', 'prose-reflow-match'].includes(r.status),
      ),
    );
  } finally {
    rmSync(targetRoot, { recursive: true, force: true });
    rmSync(upstreamRoot, { recursive: true, force: true });
  }
});

test('CLI end-to-end: --normalize-json-key preserves non-command config comparison', () => {
  const targetRoot = mkdtempSync(
    join(tmpdir(), 'verify-import-mirror-target-'),
  );
  const upstreamRoot = mkdtempSync(
    join(tmpdir(), 'verify-import-mirror-upstream-'),
  );
  try {
    initTargetRepo(targetRoot);
    writeFileSync(join(targetRoot, 'baseline.txt'), 'baseline\n');

    const upstreamConfig = {
      commands: {
        'fix-validate': '{{FIX_VALIDATE_COMMANDS}}',
        'pre-push-validate': '{{PRE_PUSH_VALIDATE_COMMANDS}}',
        'post-fix-validate': '{{POST_FIX_VALIDATE_COMMANDS}}',
      },
      issueScope: 'roadmap-first',
    };
    const targetConfig = {
      commands: {
        'fix-validate': 'pnpm run fix',
        'pre-push-validate': 'pnpm run pre-push',
        'post-fix-validate': 'pnpm run post-fix',
      },
      issueScope: 'roadmap-first',
    };
    mkdirSync(join(upstreamRoot, '.github', 'idd'), { recursive: true });
    mkdirSync(join(targetRoot, '.github', 'idd'), { recursive: true });
    writeFileSync(
      join(upstreamRoot, '.github', 'idd', 'config.json'),
      JSON.stringify(upstreamConfig),
    );
    writeFileSync(
      join(targetRoot, '.github', 'idd', 'config.json'),
      `${JSON.stringify(targetConfig, null, 2)}\n`,
    );
    commitAll(targetRoot, 'chore: baseline');

    writeFileSync(
      join(targetRoot, '.github', 'idd', 'config.json'),
      JSON.stringify(targetConfig),
    );
    commitAll(targetRoot, 'chore: vendor re-import config');

    const result = runCli(
      [
        '--target-root',
        targetRoot,
        '--upstream-path',
        upstreamRoot,
        '--path-prefix',
        '.github/idd/config.json',
        '--normalize-json-key',
        '.github/idd/config.json:commands.fix-validate',
        '--normalize-json-key',
        '.github/idd/config.json:commands.pre-push-validate',
        '--normalize-json-key',
        '.github/idd/config.json:commands.post-fix-validate',
        '--format',
        'json',
      ],
      targetRoot,
    );
    assert.equal(
      result.status,
      0,
      `expected exit 0, got ${result.status}: ${result.stderr}`,
    );
    const report = JSON.parse(result.stdout) as {
      results: { path: string; status: string }[];
    };
    assert.deepEqual(report.results, [
      {
        path: '.github/idd/config.json',
        changeType: 'M',
        status: 'structural-json-match',
      },
    ]);
  } finally {
    rmSync(targetRoot, { recursive: true, force: true });
    rmSync(upstreamRoot, { recursive: true, force: true });
  }
});

test('CLI end-to-end: a real content drift against upstream exits 1', () => {
  const targetRoot = mkdtempSync(
    join(tmpdir(), 'verify-import-mirror-target-'),
  );
  const upstreamRoot = mkdtempSync(
    join(tmpdir(), 'verify-import-mirror-upstream-'),
  );
  try {
    initTargetRepo(targetRoot);
    writeFileSync(
      join(targetRoot, 'baseline.txt'),
      'unrelated pre-existing file\n',
    );
    commitAll(targetRoot, 'chore: baseline');

    mkdirSync(join(upstreamRoot, 'vendor'), { recursive: true });
    writeFileSync(join(upstreamRoot, 'vendor', 'a.json'), '{"value":1}');

    mkdirSync(join(targetRoot, 'vendor'), { recursive: true });
    writeFileSync(join(targetRoot, 'vendor', 'a.json'), '{"value":2}');
    commitAll(targetRoot, 'chore: vendor import with drift');

    const result = runCli(
      [
        '--target-root',
        targetRoot,
        '--upstream-path',
        upstreamRoot,
        '--path-prefix',
        'vendor',
        '--format',
        'json',
      ],
      targetRoot,
    );
    assert.equal(
      result.status,
      1,
      `expected exit 1, got ${result.status}: ${result.stderr}`,
    );
    const report = JSON.parse(result.stdout) as {
      results: { status: string }[];
    };
    assert.ok(report.results.some((r) => r.status === 'content-mismatch'));
  } finally {
    rmSync(targetRoot, { recursive: true, force: true });
    rmSync(upstreamRoot, { recursive: true, force: true });
  }
});

test('CLI end-to-end: a legitimate matching deletion (upstream dropped it too) exits 0', () => {
  const targetRoot = mkdtempSync(
    join(tmpdir(), 'verify-import-mirror-target-'),
  );
  const upstreamRoot = mkdtempSync(
    join(tmpdir(), 'verify-import-mirror-upstream-'),
  );
  try {
    initTargetRepo(targetRoot);
    mkdirSync(join(targetRoot, 'vendor'), { recursive: true });
    writeFileSync(join(targetRoot, 'vendor', 'stale.txt'), 'to be removed\n');
    commitAll(
      targetRoot,
      'chore: baseline with a soon-to-be-removed vendored file',
    );

    // Upstream no longer has vendor/stale.txt either.
    mkdirSync(upstreamRoot, { recursive: true });

    rmSync(join(targetRoot, 'vendor', 'stale.txt'));
    commitAll(targetRoot, 'chore: vendor import drops stale.txt');

    const result = runCli(
      [
        '--target-root',
        targetRoot,
        '--upstream-path',
        upstreamRoot,
        '--format',
        'json',
      ],
      targetRoot,
    );
    assert.equal(
      result.status,
      0,
      `expected exit 0, got ${result.status}: ${result.stderr}`,
    );
    const report = JSON.parse(result.stdout) as {
      results: { status: string }[];
    };
    assert.deepEqual(
      report.results.map((r) => r.status),
      ['deletion-matches-upstream'],
    );
  } finally {
    rmSync(targetRoot, { recursive: true, force: true });
    rmSync(upstreamRoot, { recursive: true, force: true });
  }
});

test('CLI end-to-end: an empty scoped diff prints "0 files compared" and exits 0', () => {
  const targetRoot = mkdtempSync(
    join(tmpdir(), 'verify-import-mirror-target-'),
  );
  const upstreamRoot = mkdtempSync(
    join(tmpdir(), 'verify-import-mirror-upstream-'),
  );
  try {
    initTargetRepo(targetRoot);
    writeFileSync(join(targetRoot, 'baseline.txt'), 'hello\n');
    commitAll(targetRoot, 'chore: baseline');
    writeFileSync(
      join(targetRoot, 'unrelated.txt'),
      'not under the scoped prefix\n',
    );
    commitAll(targetRoot, 'chore: unrelated change outside the scoped prefix');

    const result = runCli(
      [
        '--target-root',
        targetRoot,
        '--upstream-path',
        upstreamRoot,
        '--path-prefix',
        'vendor',
        '--format',
        'table',
      ],
      targetRoot,
    );
    assert.equal(result.status, 0);
    assert.match(result.stdout, /0 files compared/);
  } finally {
    rmSync(targetRoot, { recursive: true, force: true });
    rmSync(upstreamRoot, { recursive: true, force: true });
  }
});

test('rule 4 CLI end-to-end: --upstream-path resolves mode from a real git work tree, not just fs bits', {
  skip: process.platform === 'win32',
}, () => {
  const targetRoot = mkdtempSync(
    join(tmpdir(), 'verify-import-mirror-target-'),
  );
  const upstreamRoot = mkdtempSync(
    join(tmpdir(), 'verify-import-mirror-upstream-'),
  );
  try {
    initTargetRepo(targetRoot);
    writeFileSync(join(targetRoot, 'baseline.txt'), 'hello\n');
    commitAll(targetRoot, 'chore: baseline');

    // Upstream is itself a git work tree with an executable script
    // committed with mode 100755.
    initTargetRepo(upstreamRoot);
    writeFileSync(join(upstreamRoot, 'run.sh'), '#!/bin/sh\necho hi\n');
    chmodSync(join(upstreamRoot, 'run.sh'), 0o755);
    commitAll(upstreamRoot, 'chore: add executable script');

    // Target vendors the same content, but the executable bit is dropped.
    writeFileSync(join(targetRoot, 'run.sh'), '#!/bin/sh\necho hi\n');
    chmodSync(join(targetRoot, 'run.sh'), 0o644);
    commitAll(targetRoot, 'chore: vendor import drops the executable bit');

    const result = runCli(
      [
        '--target-root',
        targetRoot,
        '--upstream-path',
        upstreamRoot,
        '--format',
        'json',
      ],
      targetRoot,
    );
    assert.equal(
      result.status,
      1,
      `expected exit 1, got ${result.status}: ${result.stderr}`,
    );
    const report = JSON.parse(result.stdout) as {
      results: { status: string }[];
    };
    assert.deepEqual(
      report.results.map((r) => r.status),
      ['mode-only-mismatch'],
    );
  } finally {
    rmSync(targetRoot, { recursive: true, force: true });
    rmSync(upstreamRoot, { recursive: true, force: true });
  }
});

test('CLI end-to-end: --upstream-path nested inside a larger enclosing git repo reads the SUPPLIED directory, not the enclosing repository (Copilot review, PR #3225)', () => {
  // Regression: git ls-tree resolves its pathspec relative to cwd, but
  // `git show <rev>:<path>` is ALWAYS relative to the repository ROOT
  // regardless of cwd -- verified empirically: from a nested/ cwd inside
  // a larger repo, `git ls-tree HEAD -- marker.txt` correctly resolves to
  // nested/marker.txt, but `git show HEAD:marker.txt` reads the ROOT-level
  // marker.txt instead. An earlier version's `--is-inside-work-tree`
  // probe couldn't distinguish "upstreamPath is the repo root" from
  // "upstreamPath is merely SOMEWHERE inside one", so pointing
  // --upstream-path at a nested (non-root) directory could silently read
  // an unrelated file from the enclosing repository's root.
  const targetRoot = mkdtempSync(
    join(tmpdir(), 'verify-import-mirror-target-'),
  );
  const outerRoot = mkdtempSync(join(tmpdir(), 'verify-import-mirror-outer-'));
  try {
    initTargetRepo(targetRoot);
    writeFileSync(join(targetRoot, 'baseline.txt'), 'hello\n');
    commitAll(targetRoot, 'chore: baseline');
    writeFileSync(join(targetRoot, 'marker.txt'), 'nested content\n');
    commitAll(targetRoot, 'chore: vendor import of marker.txt');

    // outerRoot is a git repo whose ROOT tracks a DIFFERENT marker.txt
    // than the one under its nested/ subdirectory -- upstreamRoot below
    // points at that nested/ subdirectory, never at outerRoot itself.
    initTargetRepo(outerRoot);
    mkdirSync(join(outerRoot, 'nested'), { recursive: true });
    writeFileSync(join(outerRoot, 'nested', 'marker.txt'), 'nested content\n');
    writeFileSync(
      join(outerRoot, 'marker.txt'),
      'root decoy content, DIFFERENT from nested\n',
    );
    commitAll(outerRoot, 'chore: outer repo with a nested marker.txt');

    const upstreamRoot = join(outerRoot, 'nested');
    const result = runCli(
      [
        '--target-root',
        targetRoot,
        '--upstream-path',
        upstreamRoot,
        '--format',
        'json',
      ],
      targetRoot,
    );
    assert.equal(
      result.status,
      0,
      `expected exit 0 (the nested file's own real content, not the enclosing repo's root-level decoy), got ${result.status}: ${result.stderr}`,
    );
    const report = JSON.parse(result.stdout) as {
      results: { path: string; status: string }[];
    };
    assert.deepEqual(report.results, [
      { path: 'marker.txt', changeType: 'A', status: 'exact' },
    ]);
  } finally {
    rmSync(targetRoot, { recursive: true, force: true });
    rmSync(outerRoot, { recursive: true, force: true });
  }
});

test('CLI end-to-end: a HEAD-tracked but sparse-checkout-omitted upstream file is read from the object database, not misread as absent (Copilot review, PR #3225)', () => {
  const targetRoot = mkdtempSync(
    join(tmpdir(), 'verify-import-mirror-target-'),
  );
  const upstreamRoot = mkdtempSync(
    join(tmpdir(), 'verify-import-mirror-upstream-'),
  );
  try {
    initTargetRepo(targetRoot);
    writeFileSync(join(targetRoot, 'baseline.txt'), 'hello\n');
    commitAll(targetRoot, 'chore: baseline');
    // The import commit DELETES a previously-vendored file -- this is
    // only a legitimate deletion-matches-upstream if upstream genuinely
    // still lacks it, not merely because it isn't materialized on disk.
    writeFileSync(join(targetRoot, 'vendored.txt'), 'to be removed\n');
    commitAll(targetRoot, 'chore: add vendored.txt (pre-import baseline)');
    rmSync(join(targetRoot, 'vendored.txt'));
    commitAll(targetRoot, 'chore: vendor import removes vendored.txt');

    // Upstream is a real git work tree whose HEAD still tracks
    // vendored.txt, but the working-tree copy is missing -- simulating a
    // sparse checkout (or any other reason a tracked file might be absent
    // from disk while still present in HEAD's own tree).
    initTargetRepo(upstreamRoot);
    writeFileSync(
      join(upstreamRoot, 'vendored.txt'),
      'still tracked upstream\n',
    );
    commitAll(upstreamRoot, 'chore: upstream still has vendored.txt');
    rmSync(join(upstreamRoot, 'vendored.txt'));

    const result = runCli(
      [
        '--target-root',
        targetRoot,
        '--upstream-path',
        upstreamRoot,
        '--format',
        'json',
      ],
      targetRoot,
    );
    assert.equal(
      result.status,
      1,
      `expected exit 1 (upstream HEAD still has the file; this must not be a matching deletion), got ${result.status}: ${result.stderr}`,
    );
    const report = JSON.parse(result.stdout) as {
      results: { status: string }[];
    };
    assert.deepEqual(
      report.results.map((r) => r.status),
      ['content-mismatch'],
    );
  } finally {
    rmSync(targetRoot, { recursive: true, force: true });
    rmSync(upstreamRoot, { recursive: true, force: true });
  }
});

test('CLI end-to-end: a real symlink in --upstream-path is compared as a git entry, not followed (Copilot review, PR #3225)', {
  skip: process.platform === 'win32',
}, () => {
  // Creating a symlink needs elevated privilege or Developer Mode on
  // Windows, which CI cannot assume -- matches this repo's established
  // guard idiom for symlink-creating fixtures (e.g.
  // verify-install-deps.test.mts).
  const targetRoot = mkdtempSync(
    join(tmpdir(), 'verify-import-mirror-target-'),
  );
  const upstreamRoot = mkdtempSync(
    join(tmpdir(), 'verify-import-mirror-upstream-'),
  );
  try {
    initTargetRepo(targetRoot);
    writeFileSync(join(targetRoot, 'baseline.txt'), 'hello\n');
    commitAll(targetRoot, 'chore: baseline');

    // Upstream is a plain (non-git) checkout directory containing a real
    // symlink -- readFileSync/statSync would otherwise follow it, reading
    // the WRONG content/mode instead of the link's own git-tracked blob
    // (the link target text) and mode (120000).
    writeFileSync(join(upstreamRoot, 'real.sh'), '#!/bin/sh\necho hi\n');
    symlinkSync('./real.sh', join(upstreamRoot, 'link.sh'));

    // Target vendors the SAME symlink (same link target text), tracked
    // by git as a genuine symlink entry.
    writeFileSync(join(targetRoot, 'real.sh'), '#!/bin/sh\necho hi\n');
    symlinkSync('./real.sh', join(targetRoot, 'link.sh'));
    commitAll(targetRoot, 'chore: vendor import of a symlink');

    const result = runCli(
      [
        '--target-root',
        targetRoot,
        '--upstream-path',
        upstreamRoot,
        '--path-prefix',
        'link.sh',
        '--format',
        'json',
      ],
      targetRoot,
    );
    assert.equal(
      result.status,
      0,
      `expected exit 0, got ${result.status}: ${result.stderr}`,
    );
    const report = JSON.parse(result.stdout) as {
      results: { path: string; status: string }[];
    };
    assert.deepEqual(report.results, [
      { path: 'link.sh', changeType: 'A', status: 'exact' },
    ]);
  } finally {
    rmSync(targetRoot, { recursive: true, force: true });
    rmSync(upstreamRoot, { recursive: true, force: true });
  }
});

test('CLI end-to-end: a symlinked ANCESTOR directory under --upstream-path is refused, not silently followed (Copilot review, PR #3225)', {
  skip: process.platform === 'win32',
}, () => {
  // Creating a symlink needs elevated privilege or Developer Mode on
  // Windows, which CI cannot assume -- matches this repo's established
  // guard idiom for symlink-creating fixtures.
  const targetRoot = mkdtempSync(
    join(tmpdir(), 'verify-import-mirror-target-'),
  );
  const upstreamRoot = mkdtempSync(
    join(tmpdir(), 'verify-import-mirror-upstream-'),
  );
  const outsideRoot = mkdtempSync(
    join(tmpdir(), 'verify-import-mirror-outside-'),
  );
  try {
    initTargetRepo(targetRoot);
    writeFileSync(join(targetRoot, 'baseline.txt'), 'hello\n');
    commitAll(targetRoot, 'chore: baseline');

    // upstreamRoot/vendor is a symlink pointing OUTSIDE upstreamRoot
    // entirely -- lstat on the final path component (vendor/file.txt)
    // never reports this, since only the ancestor segment (vendor) is
    // itself the symlink.
    writeFileSync(join(outsideRoot, 'file.txt'), 'external content\n');
    symlinkSync(outsideRoot, join(upstreamRoot, 'vendor'));

    mkdirSync(join(targetRoot, 'vendor'), { recursive: true });
    writeFileSync(join(targetRoot, 'vendor', 'file.txt'), 'vendored content\n');
    commitAll(
      targetRoot,
      'chore: vendor import under a directory named vendor',
    );

    const result = runCli(
      [
        '--target-root',
        targetRoot,
        '--upstream-path',
        upstreamRoot,
        '--format',
        'json',
      ],
      targetRoot,
    );
    assert.equal(
      result.status,
      2,
      `expected exit 2 (refused, not silently followed), got ${result.status}: ${result.stderr}`,
    );
    assert.match(result.stderr, /symlink/i);
  } finally {
    rmSync(targetRoot, { recursive: true, force: true });
    rmSync(upstreamRoot, { recursive: true, force: true });
    rmSync(outsideRoot, { recursive: true, force: true });
  }
});

test('CLI end-to-end: a missing --upstream-path is rejected up front, not misread as "upstream lacks every file" (Copilot review, PR #3225)', () => {
  const targetRoot = mkdtempSync(
    join(tmpdir(), 'verify-import-mirror-target-'),
  );
  try {
    initTargetRepo(targetRoot);
    writeFileSync(join(targetRoot, 'a.txt'), 'hello\n');
    commitAll(targetRoot, 'chore: baseline');
    writeFileSync(join(targetRoot, 'b.txt'), 'deleted later\n');
    commitAll(targetRoot, 'chore: add b.txt');
    rmSync(join(targetRoot, 'b.txt'));
    commitAll(
      targetRoot,
      'chore: vendor import deletes b.txt (this is the commit under test)',
    );

    const missingUpstream = join(
      tmpdir(),
      'verify-import-mirror-nonexistent-typo',
    );
    const result = runCli(
      [
        '--target-root',
        targetRoot,
        '--upstream-path',
        missingUpstream,
        '--format',
        'json',
      ],
      targetRoot,
    );
    // Without validateUpstreamPathRoot, this would silently misclassify
    // the b.txt deletion as deletion-matches-upstream and exit 0 -- a
    // false proof of a pure mirror caused by nothing more than the typo
    // above.
    assert.equal(
      result.status,
      2,
      `expected exit 2 (a typo'd --upstream-path must never silently pass), got ${result.status}: ${result.stderr}`,
    );
    assert.match(result.stderr, /--upstream-path does not exist/);
  } finally {
    rmSync(targetRoot, { recursive: true, force: true });
  }
});

test('CLI end-to-end: a --upstream-path that is not a directory is rejected up front (Copilot review, PR #3225)', () => {
  const targetRoot = mkdtempSync(
    join(tmpdir(), 'verify-import-mirror-target-'),
  );
  const notADirectory = mkdtempSync(
    join(tmpdir(), 'verify-import-mirror-file-'),
  );
  const upstreamFile = join(notADirectory, 'upstream-is-a-file.txt');
  writeFileSync(upstreamFile, 'not a directory\n');
  try {
    initTargetRepo(targetRoot);
    writeFileSync(join(targetRoot, 'a.txt'), 'hello\n');
    commitAll(targetRoot, 'chore: baseline');
    writeFileSync(join(targetRoot, 'b.txt'), 'vendored\n');
    commitAll(targetRoot, 'chore: vendor import');

    const result = runCli(
      [
        '--target-root',
        targetRoot,
        '--upstream-path',
        upstreamFile,
        '--format',
        'json',
      ],
      targetRoot,
    );
    assert.equal(
      result.status,
      2,
      `expected exit 2, got ${result.status}: ${result.stderr}`,
    );
    assert.match(result.stderr, /--upstream-path is not a directory/);
  } finally {
    rmSync(targetRoot, { recursive: true, force: true });
    rmSync(notADirectory, { recursive: true, force: true });
  }
});

test('CLI end-to-end: a tracked type change (T status, regular file -> symlink) is compared, not silently discarded (Copilot review, PR #3225)', {
  skip: process.platform === 'win32',
}, () => {
  // Creating a symlink needs elevated privilege or Developer Mode on
  // Windows, which CI cannot assume -- matches this repo's established
  // guard idiom for symlink-creating fixtures.
  const targetRoot = mkdtempSync(
    join(tmpdir(), 'verify-import-mirror-target-'),
  );
  const upstreamRoot = mkdtempSync(
    join(tmpdir(), 'verify-import-mirror-upstream-'),
  );
  try {
    initTargetRepo(targetRoot);
    writeFileSync(join(targetRoot, 'real.sh'), '#!/bin/sh\necho hi\n');
    writeFileSync(join(targetRoot, 'vendored.sh'), '#!/bin/sh\necho hi\n');
    commitAll(targetRoot, 'chore: baseline with vendored.sh as a regular file');

    // Upstream still has vendored.sh as an ordinary regular file --
    // never converted to a symlink.
    writeFileSync(join(upstreamRoot, 'real.sh'), '#!/bin/sh\necho hi\n');
    writeFileSync(join(upstreamRoot, 'vendored.sh'), '#!/bin/sh\necho hi\n');

    // The import commit converts vendored.sh from a regular file into a
    // symlink (a tracked type change, git status "T") -- diverging from
    // upstream, which must still be caught, not silently skipped.
    rmSync(join(targetRoot, 'vendored.sh'));
    symlinkSync('./real.sh', join(targetRoot, 'vendored.sh'));
    commitAll(
      targetRoot,
      'chore: vendor import turns vendored.sh into a symlink',
    );

    const result = runCli(
      [
        '--target-root',
        targetRoot,
        '--upstream-path',
        upstreamRoot,
        '--format',
        'json',
      ],
      targetRoot,
    );
    assert.equal(
      result.status,
      1,
      `expected exit 1, got ${result.status}: ${result.stderr}`,
    );
    const report = JSON.parse(result.stdout) as {
      results: { path: string; changeType: string; status: string }[];
    };
    const vendoredResult = report.results.find((r) => r.path === 'vendored.sh');
    assert.ok(
      vendoredResult !== undefined,
      'the T-status change to vendored.sh must appear in the report, not be silently discarded',
    );
    assert.equal(vendoredResult?.changeType, 'M');
    assert.equal(vendoredResult?.status, 'content-mismatch');
  } finally {
    rmSync(targetRoot, { recursive: true, force: true });
    rmSync(upstreamRoot, { recursive: true, force: true });
  }
});

test('CLI end-to-end: --upstream-ref resolves against a git ref instead of a checkout path', () => {
  const targetRoot = mkdtempSync(
    join(tmpdir(), 'verify-import-mirror-target-'),
  );
  try {
    initTargetRepo(targetRoot);
    writeFileSync(join(targetRoot, 'a.txt'), 'original\n');
    commitAll(targetRoot, 'chore: baseline');
    execFileSync('git', ['branch', 'upstream-snapshot'], {
      cwd: targetRoot,
      env: fixtureEnv(),
    });

    writeFileSync(join(targetRoot, 'a.txt'), 'changed\n');
    commitAll(targetRoot, 'chore: modify a.txt without mirroring upstream');

    const result = runCli(
      [
        '--target-root',
        targetRoot,
        '--upstream-ref',
        'upstream-snapshot',
        '--format',
        'json',
      ],
      targetRoot,
    );
    assert.equal(
      result.status,
      1,
      `expected exit 1, got ${result.status}: ${result.stderr}`,
    );
    const report = JSON.parse(result.stdout) as {
      results: { path: string; changeType: string; status: string }[];
    };
    assert.deepEqual(report.results, [
      { path: 'a.txt', changeType: 'M', status: 'content-mismatch' },
    ]);
  } finally {
    rmSync(targetRoot, { recursive: true, force: true });
  }
});

test("CLI end-to-end: a typo'd --upstream-ref is rejected up front, not misread via an empty scoped diff (Copilot review, PR #3225)", () => {
  const targetRoot = mkdtempSync(
    join(tmpdir(), 'verify-import-mirror-target-'),
  );
  try {
    initTargetRepo(targetRoot);
    writeFileSync(join(targetRoot, 'a.txt'), 'hello\n');
    commitAll(targetRoot, 'chore: baseline');
    // The import commit only touches a path OUTSIDE the --path-prefix
    // scope used below, so the scoped diff is empty -- without
    // validateUpstreamRef, readUpstreamEntry is never even called (it
    // only runs inside the per-changed-path loop), so a typo'd ref would
    // silently report "0 files compared" and exit 0.
    writeFileSync(join(targetRoot, 'unrelated.txt'), 'not under vendor/\n');
    commitAll(targetRoot, 'chore: vendor import (outside the scoped prefix)');

    const result = runCli(
      [
        '--target-root',
        targetRoot,
        '--upstream-ref',
        'this-ref-does-not-exist',
        '--path-prefix',
        'vendor',
        '--format',
        'json',
      ],
      targetRoot,
    );
    assert.equal(
      result.status,
      2,
      `expected exit 2 (a typo'd --upstream-ref must never silently pass), got ${result.status}: ${result.stderr}`,
    );
    assert.match(result.stderr, /--upstream-ref does not resolve to a commit/);
  } finally {
    rmSync(targetRoot, { recursive: true, force: true });
  }
});

test('CLI end-to-end: a non-ASCII path is compared correctly under core.quotePath=true (C1 critique regression)', () => {
  // Without -z, `git diff --name-status` C-quotes any non-ASCII byte under
  // git's default core.quotePath=true (e.g. "café.mjs" becomes
  // "caf\303\251.mjs"), and that mangled string would then fail to
  // resolve against the real path in every downstream lookup -- a false
  // content-mismatch for an add/modify, or a false
  // deletion-matches-upstream for a delete (the mangled path never
  // resolves against the real upstream path either). Pin
  // core.quotePath=true explicitly (rather than relying on the ambient
  // default, which this development machine happens to override
  // globally) so this test fails the same way everywhere if the -z fix
  // regresses.
  const targetRoot = mkdtempSync(
    join(tmpdir(), 'verify-import-mirror-target-'),
  );
  const upstreamRoot = mkdtempSync(
    join(tmpdir(), 'verify-import-mirror-upstream-'),
  );
  try {
    initTargetRepo(targetRoot);
    execFileSync('git', ['config', 'core.quotePath', 'true'], {
      cwd: targetRoot,
      env: fixtureEnv(),
    });
    writeFileSync(join(targetRoot, 'baseline.txt'), 'hello\n');
    commitAll(targetRoot, 'chore: baseline');

    writeFileSync(join(upstreamRoot, 'café.mjs'), 'vendored content\n');
    writeFileSync(join(targetRoot, 'café.mjs'), 'vendored content\n');
    commitAll(targetRoot, 'chore: vendor import of a non-ASCII filename');

    const result = runCli(
      [
        '--target-root',
        targetRoot,
        '--upstream-path',
        upstreamRoot,
        '--format',
        'json',
      ],
      targetRoot,
    );
    assert.equal(
      result.status,
      0,
      `expected exit 0, got ${result.status}: ${result.stderr}`,
    );
    const report = JSON.parse(result.stdout) as {
      results: { path: string; changeType: string; status: string }[];
    };
    assert.deepEqual(report.results, [
      { path: 'café.mjs', changeType: 'A', status: 'exact' },
    ]);
  } finally {
    rmSync(targetRoot, { recursive: true, force: true });
    rmSync(upstreamRoot, { recursive: true, force: true });
  }
});

// runVerification is exercised directly here too (not only via the CLI
// subprocess) to prove the exported plumbing function itself -- not just
// argv parsing -- is what's under test above.
test('runVerification wires the git plumbing and pure classification together', () => {
  const targetRoot = mkdtempSync(
    join(tmpdir(), 'verify-import-mirror-target-'),
  );
  const upstreamRoot = mkdtempSync(
    join(tmpdir(), 'verify-import-mirror-upstream-'),
  );
  try {
    initTargetRepo(targetRoot);
    writeFileSync(join(targetRoot, 'baseline.txt'), 'hello\n');
    commitAll(targetRoot, 'chore: baseline');

    writeFileSync(join(upstreamRoot, 'new.txt'), 'vendored content\n');
    writeFileSync(join(targetRoot, 'new.txt'), 'vendored content\n');
    commitAll(targetRoot, 'chore: vendor import');

    const report = runVerification({
      targetRoot,
      targetRef: 'HEAD',
      targetBaseRef: 'HEAD^',
      upstreamPath: upstreamRoot,
      upstreamRef: null,
      upstreamRemote: null,
      pathPrefixes: [],
      generatedDirs: [],
    });
    assert.deepEqual(report.results, [
      { path: 'new.txt', changeType: 'A', status: 'exact' },
    ]);
    assert.equal(report.scanned, 1);
  } finally {
    rmSync(targetRoot, { recursive: true, force: true });
    rmSync(upstreamRoot, { recursive: true, force: true });
  }
});

test('CLI end-to-end: an inherited GIT_DIR/GIT_WORK_TREE from a calling hook never redirects the check onto the wrong repository (Copilot review, PR #3225)', () => {
  // Regression: without a sanitized subprocess environment, git's own
  // ambient overrides (GIT_DIR/GIT_WORK_TREE take precedence over normal
  // cwd-based discovery) would silently redirect every git call in this
  // file onto whatever repository a calling hook or wrapper happened to
  // have configured -- producing a proof about the WRONG repository, or
  // (as constructed here) an outright failure against a decoy repo that
  // doesn't even share the same commit history.
  const targetRoot = mkdtempSync(
    join(tmpdir(), 'verify-import-mirror-target-'),
  );
  const upstreamRoot = mkdtempSync(
    join(tmpdir(), 'verify-import-mirror-upstream-'),
  );
  const decoyRoot = mkdtempSync(join(tmpdir(), 'verify-import-mirror-decoy-'));
  try {
    initTargetRepo(targetRoot);
    writeFileSync(join(targetRoot, 'baseline.txt'), 'hello\n');
    commitAll(targetRoot, 'chore: baseline');
    writeFileSync(join(targetRoot, 'new.txt'), 'vendored content\n');
    commitAll(targetRoot, 'chore: vendor import');

    writeFileSync(join(upstreamRoot, 'new.txt'), 'vendored content\n');

    // The decoy has only ONE commit -- no HEAD^ -- so if GIT_DIR/
    // GIT_WORK_TREE leak through, the diff command fails outright rather
    // than silently returning plausible-looking wrong results, making the
    // leak unambiguous either way.
    initTargetRepo(decoyRoot);
    writeFileSync(join(decoyRoot, 'decoy.txt'), 'unrelated repository\n');
    commitAll(decoyRoot, 'chore: decoy single commit');

    const result = runCli(
      [
        '--target-root',
        targetRoot,
        '--upstream-path',
        upstreamRoot,
        '--format',
        'json',
      ],
      targetRoot,
      {
        ...process.env,
        GIT_DIR: join(decoyRoot, '.git'),
        GIT_WORK_TREE: decoyRoot,
      },
    );
    assert.equal(
      result.status,
      0,
      `expected exit 0 (targetRoot's own history, unaffected by the inherited decoy GIT_DIR/GIT_WORK_TREE), got ${result.status}: ${result.stderr}`,
    );
    const report = JSON.parse(result.stdout) as {
      results: { path: string; changeType: string; status: string }[];
    };
    assert.deepEqual(report.results, [
      { path: 'new.txt', changeType: 'A', status: 'exact' },
    ]);
  } finally {
    rmSync(targetRoot, { recursive: true, force: true });
    rmSync(upstreamRoot, { recursive: true, force: true });
    rmSync(decoyRoot, { recursive: true, force: true });
  }
});

const FOUR_CONFIG_FLAGS = [
  { path: '.github/idd/config.json', keyPath: ['commands', 'install-deps'] },
  { path: '.github/idd/config.json', keyPath: ['commands', 'fix-validate'] },
  {
    path: '.github/idd/config.json',
    keyPath: ['commands', 'pre-push-validate'],
  },
  {
    path: '.github/idd/config.json',
    keyPath: ['commands', 'post-fix-validate'],
  },
];

const WINDOWS_TEMPLATE = JSON.stringify({
  commands: {
    'install-deps': '{{INSTALL_DEPS_COMMAND}}',
    'fix-validate': '{{FIX_VALIDATE_COMMANDS}}',
    'pre-push-validate': '{{PRE_PUSH_VALIDATE_COMMANDS}}',
    'post-fix-validate': '{{POST_FIX_VALIDATE_COMMANDS}}',
  },
});

function windowsTarget(extra: Record<string, unknown>): string {
  return JSON.stringify({
    commands: {
      'install-deps': 'npm install (operator)',
      'fix-validate': 'fix (operator)',
      'pre-push-validate': 'push (operator)',
      'post-fix-validate': 'post (operator)',
      ...extra,
    },
  });
}

function classifyWindows(
  target: string,
  base: string,
  flags: typeof FOUR_CONFIG_FLAGS,
): string {
  return classifyFileContent({
    path: '.github/idd/config.json',
    upstreamContent: Buffer.from(WINDOWS_TEMPLATE),
    targetContent: Buffer.from(target),
    targetBaseContent: Buffer.from(base),
    generatedDirs: [],
    jsonKeyNormalizations: flags,
  }).contentClass;
}

test('rule 2 pass: the optional Windows entry is allowed with all four normalize flags (#5420)', () => {
  const target = windowsTarget({
    'pre-push-validate-windows': 'win (operator)',
  });
  assert.equal(
    classifyWindows(target, target, FOUR_CONFIG_FLAGS),
    'structural-json-match',
  );
});

test('rule 2 refusal: the Windows entry is not allowed with only three normalize flags (#5420)', () => {
  // Keep post-fix-validate on its placeholder so that only the missing fourth
  // flag can cause the refusal.
  const target = windowsTarget({
    'post-fix-validate': '{{POST_FIX_VALIDATE_COMMANDS}}',
    'pre-push-validate-windows': 'win (operator)',
  });
  assert.notEqual(
    classifyWindows(target, target, FOUR_CONFIG_FLAGS.slice(0, 3)),
    'structural-json-match',
  );
});

test('rule 2 refusal: the Windows entry must follow post-fix-validate, as the restore places it (#5420)', () => {
  const target = JSON.stringify({
    commands: {
      'install-deps': 'npm install (operator)',
      'fix-validate': 'fix (operator)',
      'pre-push-validate': 'push (operator)',
      'pre-push-validate-windows': 'win (operator)',
      'post-fix-validate': 'post (operator)',
    },
  });
  assert.notEqual(
    classifyWindows(target, target, FOUR_CONFIG_FLAGS),
    'structural-json-match',
  );
});

test('rule 2 refusal: the Windows entry is not allowed outside .github/idd/config.json (#5420)', () => {
  const target = windowsTarget({
    'pre-push-validate-windows': 'win (operator)',
  });
  const otherPath = 'other/config.json';
  assert.notEqual(
    classifyFileContent({
      path: otherPath,
      upstreamContent: Buffer.from(WINDOWS_TEMPLATE),
      targetContent: Buffer.from(target),
      targetBaseContent: Buffer.from(target),
      generatedDirs: [],
      jsonKeyNormalizations: FOUR_CONFIG_FLAGS.map((flag) => ({
        ...flag,
        path: otherPath,
      })),
    }).contentClass,
    'structural-json-match',
  );
});

test('rule 2 refusal: the Windows entry must equal the pre-import base value (#5420)', () => {
  const target = windowsTarget({ 'pre-push-validate-windows': 'win (new)' });
  const base = windowsTarget({ 'pre-push-validate-windows': 'win (old)' });
  assert.notEqual(
    classifyWindows(target, base, FOUR_CONFIG_FLAGS),
    'structural-json-match',
  );
});

test('rule 2 refusal: a placeholder or non-string Windows entry is not allowed (#5420)', () => {
  for (const value of ['{{WINDOWS_COMMAND}}', 42]) {
    const target = windowsTarget({ 'pre-push-validate-windows': value });
    assert.notEqual(
      classifyWindows(target, target, FOUR_CONFIG_FLAGS),
      'structural-json-match',
      String(value),
    );
  }
});

test('rule 2 refusal: an unrelated extra command entry still fails (#5420)', () => {
  const target = windowsTarget({
    'pre-push-validate-windows': 'win (operator)',
    'extra-command': 'x',
  });
  assert.notEqual(
    classifyWindows(target, target, FOUR_CONFIG_FLAGS),
    'structural-json-match',
  );
});
