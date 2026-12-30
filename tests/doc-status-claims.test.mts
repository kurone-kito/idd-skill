import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { blankFencedCodeBlocks } from '../src/scripts/markdown-code.mts';

// A docs sentence such as "not wired yet" is right on the day it is written,
// but the issue that ships the feature is a different issue and nothing
// connects the two. A sentence that names an issue number can be checked
// later by reading that issue; a sentence without one can only be checked by
// searching the code (issue #5870). This file binds the tracked docs to one
// rule: a passage with a not-shipped-yet phrase must also contain `#<number>`.
// It does not decide if a sentence is true. It reads files only: no network,
// and no file is written.
//
// The unit is the passage (a paragraph, one list item, or one table row), as
// the issue defines it. So one issue number anywhere in a long passage
// satisfies the rule for every phrase in that passage; a sentence-level check
// would be stricter and would change the baseline.

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

// Roots of the scan: tracked Markdown under these directories, plus the two
// root files.
const SCANNED_DIRECTORIES = [
  'docs/',
  'idd-template/docs/',
  '.github/instructions/',
  'idd-template/.github/instructions/',
  'skills/',
];
const SCANNED_ROOT_FILES = ['README.md', 'AGENTS.md'];
// The audit skill's rule text can name these phrases as examples.
const SKIPPED_DIRECTORIES = ['skills/idd-spec-audit/'];

// Case-insensitive phrases of the rule. The last one covers "nothing calls
// it yet", "nothing posts them yet", and the other verb and pronoun pairs.
const STATUS_PHRASE = new RegExp(
  `\\b(?:${[
    'not wired',
    'not yet wired',
    'no shipped command',
    'no shipped helper',
    'no command yet',
    'no command currently',
    'no caller yet',
    'no caller currently',
    'not yet shipped',
    'not yet implemented',
    'nothing (?:calls|posts|uses|reads) (?:it|them) yet',
  ].join('|')})\\b`,
  'i',
);

// An issue number: `#` then digits, as in `#123` or `owner/repo#123`. A digit
// run that a hyphen or a word character continues (an anchor such as
// `page.md#4-heading`) is not an issue number.
const ISSUE_NUMBER = /#\d+(?![-\w])/;

// Text that can hold a `#<digits>` that is not an issue number. It is removed
// before the issue-number check: HTML entities (`&#39;`, `&amp;#39;`), link
// destinations (`](page.md#123)`), autolinks (`<https://x.y/#123>`), and bare
// URLs. The link text stays, so `[#123](https://x.y/issues/123)` counts.
const NOT_AN_ISSUE_REFERENCE = [
  /&(?:amp;)*#\d+;/gi,
  /\]\([^)]*\)/g,
  /<[a-z][a-z0-9+.-]*:[^>\s]*>/gi,
  /\bhttps?:\/\/\S+/gi,
];

// Passages without an issue number that each file has when this test landed.
// A file may have fewer than its number, never more, and a file that is not in
// the map has zero. So fixing a sentence in another branch never fails this
// test. Do not raise a number for a new sentence: add the issue number to the
// sentence instead.
const BASELINE: ReadonlyMap<string, number> = new Map([
  ['.github/instructions/idd-pr-submit.instructions.md', 1],
  ['README.md', 1],
  ['docs/critique-telemetry.md', 1],
  ['docs/customization.md', 2],
  ['docs/idd-autonomy-contract.md', 1],
  ['docs/idd-workflow.md', 2],
  ['idd-template/.github/instructions/idd-pr-submit.instructions.md', 1],
  ['idd-template/docs/customization.md', 2],
  ['idd-template/docs/idd-autonomy-contract.md', 1],
  ['idd-template/docs/idd-workflow.md', 2],
  ['idd-template/docs/onboarding/agent-entry-and-verification.md', 1],
  ['skills/issue-authoring/references/contract.md', 1],
]);

const BLOCKQUOTE_MARKERS = /^\s*(?:>\s?)+/;
const HEADING = /^\s{0,3}#{1,6}(?:\s|$)/;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s/;
const TABLE_ROW = /^\s*\|/;
const TABLE_DELIMITER_ROW = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

/**
 * Split Markdown into passages: a paragraph, one heading, one list item, or
 * one table row, with line breaks turned into spaces so that a phrase wrapped
 * over two lines is found. Fenced code blocks are skipped; the shared
 * `blankFencedCodeBlocks` blanks them and keeps the container rules of
 * CommonMark (a fence in a blockquote ends with the blockquote).
 */
function findPassages(markdown: string): string[] {
  const passages: string[] = [];
  let current: string[] = [];
  let previousQuoted = false;
  let inTable = false;

  const flush = (): void => {
    if (current.length > 0) {
      passages.push(current.join(' ').replace(/\s+/g, ' ').trim());
      current = [];
    }
  };

  for (const rawLine of blankFencedCodeBlocks(markdown).split(/\r?\n/)) {
    const quoted = BLOCKQUOTE_MARKERS.test(rawLine);
    const line = rawLine.replace(BLOCKQUOTE_MARKERS, '');
    if (line.trim() === '') {
      flush();
      inTable = false;
      continue;
    }
    // A blockquote interrupts a paragraph. A line that leaves the blockquote
    // without a marker is a lazy continuation, so it stays in the passage.
    if (quoted && !previousQuoted) {
      flush();
    }
    previousQuoted = quoted;
    if (inTable) {
      flush();
    } else if (
      current.length === 1 &&
      current[0]?.includes('|') &&
      line.includes('|') &&
      TABLE_DELIMITER_ROW.test(line)
    ) {
      // The header row and its delimiter row start a table without outer
      // pipes; from here every line is one row.
      flush();
      inTable = true;
    } else if (
      HEADING.test(line) ||
      LIST_ITEM.test(line) ||
      TABLE_ROW.test(line)
    ) {
      flush();
    }
    current.push(line.trim());
    if (HEADING.test(line)) {
      flush();
    }
  }
  flush();
  return passages;
}

/** Whether a passage names an issue, outside URLs, links, and entities. */
function hasIssueNumber(passage: string): boolean {
  let text = passage;
  for (const pattern of NOT_AN_ISSUE_REFERENCE) {
    text = text.replace(pattern, ' ');
  }
  return ISSUE_NUMBER.test(text);
}

/** Passages that hold a not-shipped-yet phrase but no issue number. */
function findUnnumberedClaims(markdown: string): string[] {
  return findPassages(markdown).filter(
    (passage) => STATUS_PHRASE.test(passage) && !hasIssueNumber(passage),
  );
}

/**
 * The failure message for one file, or `null` when the file is within its
 * baseline. The message names the file, shows the passages, and says what to
 * do.
 */
function checkDocStatusClaims(
  file: string,
  markdown: string,
  baseline: ReadonlyMap<string, number>,
): string | null {
  const claims = findUnnumberedClaims(markdown);
  const allowed = baseline.get(file) ?? 0;
  if (claims.length <= allowed) {
    return null;
  }
  const shown = claims.map((passage) => `  - ${passage}`).join('\n');
  return [
    `${file}: ${claims.length} passage(s) say a feature is not shipped yet ` +
      `without an issue number, and the baseline allows ${allowed}:`,
    shown,
    'Add the number of the tracking issue (`#<number>`) to the passage, or ' +
      'remove the sentence if the feature has shipped. Do not raise the ' +
      'baseline for a new sentence.',
  ].join('\n');
}

function isScannedPath(path: string): boolean {
  if (!path.endsWith('.md')) {
    return false;
  }
  if (SKIPPED_DIRECTORIES.some((directory) => path.startsWith(directory))) {
    return false;
  }
  return (
    SCANNED_ROOT_FILES.includes(path) ||
    SCANNED_DIRECTORIES.some((directory) => path.startsWith(directory))
  );
}

/** Tracked Markdown paths in the scan, in the order that git lists them. */
function listScannedFiles(): string[] {
  const result = spawnSync('git', ['ls-files', '-z'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(
    result.status,
    0,
    `git ls-files failed (status ${result.status}): ${
      result.error?.message ?? result.stderr
    }`,
  );
  return result.stdout.split('\0').filter(isScannedPath);
}

const NO_BASELINE: ReadonlyMap<string, number> = new Map();

test('a phrase without an issue number fails for a file that is not in the map', () => {
  const message = checkDocStatusClaims(
    'docs/example.md',
    '# Title\n\nThe switch is not wired yet, so nothing changes.\n',
    NO_BASELINE,
  );
  assert.notEqual(message, null);
  assert.match(message ?? '', /docs\/example\.md/);
  assert.match(
    message ?? '',
    /The switch is not wired yet, so nothing changes\./,
  );
  assert.match(message ?? '', /Add the number of the tracking issue/);
});

test('the same passage with an issue number passes', () => {
  assert.equal(
    checkDocStatusClaims(
      'docs/example.md',
      'The switch is not wired yet (#123), so nothing changes.\n',
      NO_BASELINE,
    ),
    null,
  );
});

test('a phrase split by a line break and without a number fails', () => {
  const message = checkDocStatusClaims(
    'docs/example.md',
    'The helper is not\nyet shipped, so a person does it by hand.\n',
    NO_BASELINE,
  );
  assert.notEqual(message, null);
  assert.match(message ?? '', /The helper is not yet shipped/);
});

test('a phrase only inside a fenced code block passes', () => {
  const backtickFence = [
    'Text before.',
    '',
    '```text',
    'the switch is not wired yet',
    '```',
    '',
    'Text after.',
    '',
  ].join('\n');
  const tildeFence = backtickFence.replaceAll('```', '~~~');
  assert.equal(
    checkDocStatusClaims('docs/example.md', backtickFence, NO_BASELINE),
    null,
  );
  assert.equal(
    checkDocStatusClaims('docs/example.md', tildeFence, NO_BASELINE),
    null,
  );
});

test('text after a fenced code block is scanned again', () => {
  const markdown = [
    '```text',
    'the switch is not wired yet',
    '```',
    '',
    'The switch is not wired yet.',
    '',
  ].join('\n');
  assert.equal(findUnnumberedClaims(markdown).length, 1);
});

test('a count below or equal to the baseline of the file passes', () => {
  const markdown = [
    '- The first switch is not wired yet.',
    '- The second switch is not wired yet.',
    '',
  ].join('\n');
  assert.equal(
    checkDocStatusClaims(
      'docs/example.md',
      markdown,
      new Map([['docs/example.md', 2]]),
    ),
    null,
  );
  assert.equal(
    checkDocStatusClaims(
      'docs/example.md',
      markdown,
      new Map([['docs/example.md', 3]]),
    ),
    null,
  );
  assert.equal(
    checkDocStatusClaims(
      'docs/example.md',
      'No claim here.\n',
      new Map([['docs/example.md', 1]]),
    ),
    null,
  );
});

test('a count one above the baseline of the file fails and shows each passage', () => {
  const markdown = [
    '- The first switch is not wired yet.',
    '- The second switch is not wired yet.',
    '',
  ].join('\n');
  const message = checkDocStatusClaims(
    'docs/example.md',
    markdown,
    new Map([['docs/example.md', 1]]),
  );
  assert.notEqual(message, null);
  assert.match(message ?? '', /2 passage\(s\)/);
  assert.match(message ?? '', /baseline allows 1/);
  assert.match(message ?? '', /first switch/);
  assert.match(message ?? '', /second switch/);
});

test('every phrase of the rule is found, in any letter case', () => {
  const phrases = [
    'not wired',
    'not yet wired',
    'no shipped command',
    'no shipped helper',
    'no command yet',
    'no command currently',
    'no caller yet',
    'no caller currently',
    'not yet shipped',
    'not yet implemented',
    'nothing calls it yet',
    'nothing posts them yet',
    'nothing uses it yet',
    'nothing reads them yet',
  ];
  for (const phrase of phrases) {
    assert.equal(
      findUnnumberedClaims(`This is ${phrase} today.\n`).length,
      1,
      phrase,
    );
    assert.equal(
      findUnnumberedClaims(`This is ${phrase.toUpperCase()} today.\n`).length,
      1,
      phrase.toUpperCase(),
    );
  }
});

test('a sentence that only shares a word with a phrase passes', () => {
  const markdown = [
    'The cable was wired by hand, and a command was shipped with it.',
    '',
    'Nothing calls the helper twice.',
    '',
  ].join('\n');
  assert.deepEqual(findUnnumberedClaims(markdown), []);
});

test('a passage is one paragraph, one list item, one table row, or one heading', () => {
  const markdown = [
    '## The switch is not wired yet',
    'Next line of the same paragraph, with #12.',
    '',
    '- First item, not wired yet.',
    '  Continued on a second line.',
    '- Second item names #34, so it is fine, and is not wired yet.',
    '',
    '| Switch | State |',
    '| --- | --- |',
    '| `one` | Not wired yet. |',
    '| `two` | Not wired yet, see #56. |',
    '',
    '> A quoted line that is not',
    '> yet implemented.',
    '',
  ].join('\n');
  assert.deepEqual(findUnnumberedClaims(markdown), [
    '## The switch is not wired yet',
    '- First item, not wired yet. Continued on a second line.',
    '| `one` | Not wired yet. |',
    'A quoted line that is not yet implemented.',
  ]);
});

test('an issue number may be bare, quoted, or qualified with the repository', () => {
  for (const reference of [
    '#4',
    '`#4`',
    '(#4)',
    '#4.',
    'kurone-kito/idd-skill#4',
  ]) {
    assert.deepEqual(
      findUnnumberedClaims(`See ${reference} for what is not wired yet.\n`),
      [],
      reference,
    );
  }
});

test('an HTML entity is not an issue number, encoded once or twice', () => {
  assert.equal(findUnnumberedClaims('It&#39;s not wired yet.\n').length, 1);
  assert.equal(findUnnumberedClaims('It&amp;#39;s not wired yet.\n').length, 1);
  assert.equal(
    findUnnumberedClaims('It&amp;amp;#39;s not wired yet.\n').length,
    1,
  );
});

test('a number in a URL, a link destination, or an autolink is not an issue number', () => {
  for (const text of [
    'Not wired yet; see [details](page.md#123).',
    'Not wired yet; see <https://example.com/page#123>.',
    'Not wired yet; see https://example.com/page#123 for more.',
  ]) {
    assert.equal(findUnnumberedClaims(`${text}\n`).length, 1, text);
  }
});

test('the text of a link counts as an issue number, and its destination does not matter', () => {
  assert.deepEqual(
    findUnnumberedClaims(
      'Not wired yet; see [#123](https://example.com/issues/123).\n',
    ),
    [],
  );
});

test('a fence that opens on a list-marker line is skipped', () => {
  const markdown = [
    '- ```sh',
    '  not wired yet',
    '  ```',
    '',
    'The switch is not wired yet.',
    '',
  ].join('\n');
  assert.deepEqual(findUnnumberedClaims(markdown), [
    'The switch is not wired yet.',
  ]);
});

test('a fence keeps its literal blockquote markers and ends with its blockquote', () => {
  const literal = ['```text', '> ```', 'Not wired yet.', '```', 'After.', ''];
  assert.deepEqual(findUnnumberedClaims(literal.join('\n')), []);
  const quoted = ['> ```text', '> example', 'Not wired yet.', ''];
  assert.deepEqual(findUnnumberedClaims(quoted.join('\n')), ['Not wired yet.']);
});

test('a blockquote interrupts a paragraph, and a lazy continuation does not', () => {
  assert.deepEqual(findUnnumberedClaims('See #123.\n> Not wired yet.\n'), [
    'Not wired yet.',
  ]);
  assert.deepEqual(
    findUnnumberedClaims('> The helper is not\nyet shipped (#123).\n'),
    [],
  );
});

test('a table without outer pipes keeps each row as its own passage', () => {
  const markdown = [
    'Feature | State',
    '--- | ---',
    'A | Not wired yet.',
    'B | See #123.',
    '',
    'After the table, #456.',
    '',
  ].join('\n');
  assert.deepEqual(findUnnumberedClaims(markdown), ['A | Not wired yet.']);
});

test('a digit run that continues into an anchor name is not an issue number', () => {
  assert.equal(
    findUnnumberedClaims('See page.md#4-heading: not wired yet.\n').length,
    1,
  );
  assert.equal(
    findUnnumberedClaims('See page.md#4abc: not wired yet.\n').length,
    1,
  );
});

test('the scan reads the intended tracked files', () => {
  const files = listScannedFiles();
  assert.ok(files.includes('README.md'));
  assert.ok(files.includes('AGENTS.md'));
  assert.ok(files.includes('docs/customization.md'));
  assert.ok(files.includes('idd-template/docs/customization.md'));
  assert.ok(
    files.includes(
      'idd-template/.github/instructions/idd-pr-submit.instructions.md',
    ),
  );
  assert.ok(
    files.includes('.github/instructions/idd-pr-submit.instructions.md'),
  );
  assert.ok(files.includes('skills/issue-authoring/references/contract.md'));
  assert.equal(
    files.some((file) => file.startsWith('skills/idd-spec-audit/')),
    false,
  );
});

test('every tracked docs passage that says a feature is not shipped yet names an issue, within the baseline', () => {
  const messages: string[] = [];
  for (const file of listScannedFiles()) {
    const markdown = readFileSync(join(REPO_ROOT, file), 'utf8');
    const message = checkDocStatusClaims(file, markdown, BASELINE);
    if (message !== null) {
      messages.push(message);
    }
  }
  assert.equal(messages.length, 0, `\n${messages.join('\n\n')}\n`);
});
