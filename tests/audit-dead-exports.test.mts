import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  blankOutComments,
  collectDeadExportAuditResult,
} from '../src/scripts/audit-dead-exports.mts';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Builds a fresh fixture tree under a unique temp directory with the
 * three subdirectories `collectDeadExportAuditResult` scans, and returns
 * its root -- callers write into `src/scripts/`, `src/bin/`, `tests/`
 * beneath it. */
function makeFixtureRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'audit-dead-exports-'));
  mkdirSync(join(root, 'src', 'scripts'), { recursive: true });
  mkdirSync(join(root, 'src', 'bin'), { recursive: true });
  mkdirSync(join(root, 'tests'), { recursive: true });
  return root;
}

function write(root: string, relPath: string, content: string): void {
  const full = join(root, relPath);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

function findByName(
  result: ReturnType<typeof collectDeadExportAuditResult>,
  name: string,
) {
  const match = result.all.find((entry) => entry.name === name);
  assert.ok(match, `expected an export named "${name}" in the audit result`);
  return match;
}

test('an export imported only from a fixture path under tests/** is flagged test-only', () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/widget.mts',
      "export function renderWidget(): string {\n  return 'widget';\n}\n",
    );
    write(
      root,
      'tests/fixtures/widget-fixture.mts',
      "import { renderWidget } from '../../src/scripts/widget.mts';\n" +
        'renderWidget();\n',
    );
    const result = collectDeadExportAuditResult(root);
    const entry = findByName(result, 'renderWidget');
    assert.equal(entry.category, 'test-only');
    assert.ok(
      result.findings.some((f) => f.name === 'renderWidget'),
      'an unsuppressed test-only export must appear in findings',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an export imported from a fixture path under src/scripts/** is not flagged', () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/widget.mts',
      "export function renderWidget(): string {\n  return 'widget';\n}\n",
    );
    write(
      root,
      'src/scripts/widget-consumer.mts',
      "import { renderWidget } from './widget.mts';\n" + 'renderWidget();\n',
    );
    const result = collectDeadExportAuditResult(root);
    const entry = findByName(result, 'renderWidget');
    assert.equal(entry.category, 'production');
    assert.equal(
      result.findings.some((f) => f.name === 'renderWidget'),
      false,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an export with no importer anywhere is flagged unused', () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/widget.mts',
      'export function forgottenHelper(): number {\n  return 1;\n}\n',
    );
    const result = collectDeadExportAuditResult(root);
    const entry = findByName(result, 'forgottenHelper');
    assert.equal(entry.category, 'unused');
    assert.ok(result.findings.some((f) => f.name === 'forgottenHelper'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a suppressed export with only test importers is not flagged', () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/widget.mts',
      '// audit:ignore-dead-export: exercised only via the test harness, by design\n' +
        "export function renderWidget(): string {\n  return 'widget';\n}\n",
    );
    write(
      root,
      'tests/widget.test.mts',
      "import { renderWidget } from '../src/scripts/widget.mts';\n" +
        'renderWidget();\n',
    );
    const result = collectDeadExportAuditResult(root);
    const entry = findByName(result, 'renderWidget');
    assert.equal(entry.category, 'test-only');
    assert.equal(entry.suppressed, true);
    assert.equal(
      entry.suppressionReason,
      'exercised only via the test harness, by design',
    );
    assert.equal(
      result.findings.some((f) => f.name === 'renderWidget'),
      false,
      'a suppressed finding must never appear in findings',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a marker-helpers.mts export consumed only via the protocol-helpers.mts export * barrel is not flagged (production credited back through the barrel)', () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/marker-helpers.mts',
      "export function renderClaimedByMarker(): string {\n  return 'marker';\n}\n",
    );
    write(
      root,
      'src/scripts/protocol-helpers.mts',
      "export * from './marker-helpers.mts';\n",
    );
    write(
      root,
      'src/scripts/post-idd-marker.mts',
      "import { renderClaimedByMarker } from './protocol-helpers.mts';\n" +
        'renderClaimedByMarker();\n',
    );
    const result = collectDeadExportAuditResult(root);
    const entry = findByName(result, 'renderClaimedByMarker');
    assert.equal(entry.category, 'production');
    assert.equal(
      result.findings.some((f) => f.name === 'renderClaimedByMarker'),
      false,
    );
    // protocol-helpers.mts itself declares no exports of its own here (a
    // pure barrel file), so it must not appear in `all` at all.
    assert.equal(
      result.all.some((f) => f.file === 'src/scripts/protocol-helpers.mts'),
      false,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a named (non-barrel) re-export from a specific file is also credited back to the origin', () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/advisory-wait-policy.mts',
      'export const DEFAULT_BOT_LOGINS = [] as const;\n',
    );
    write(
      root,
      'src/scripts/protocol-helpers.mts',
      "export { DEFAULT_BOT_LOGINS } from './advisory-wait-policy.mts';\n",
    );
    write(
      root,
      'src/scripts/disposition.mts',
      "import { DEFAULT_BOT_LOGINS } from './protocol-helpers.mts';\n" +
        'void DEFAULT_BOT_LOGINS;\n',
    );
    const result = collectDeadExportAuditResult(root);
    const entry = findByName(result, 'DEFAULT_BOT_LOGINS');
    assert.equal(entry.category, 'production');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an aliased named re-export (`export { x as y } from` ...) is still credited back to the origin declaration (#3478 review: the alias must not be lost when resolving the chain)', () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/advisory-wait-policy.mts',
      'export const ORIGIN_BOT_LOGINS = [] as const;\n',
    );
    write(
      root,
      'src/scripts/protocol-helpers.mts',
      "export { ORIGIN_BOT_LOGINS as EXPOSED_BOT_LOGINS } from './advisory-wait-policy.mts';\n",
    );
    write(
      root,
      'src/scripts/disposition.mts',
      "import { EXPOSED_BOT_LOGINS } from './protocol-helpers.mts';\n" +
        'void EXPOSED_BOT_LOGINS;\n',
    );
    const result = collectDeadExportAuditResult(root);
    const entry = findByName(result, 'ORIGIN_BOT_LOGINS');
    assert.equal(
      entry.category,
      'production',
      'the origin declaration must be credited with the importer that ' +
        'reached it through the alias, not misclassified as unused ' +
        'because the alias broke the chain',
    );
    assert.equal(
      result.all.some((f) => f.name === 'EXPOSED_BOT_LOGINS'),
      false,
      'the alias itself is a pass-through name, never a declaration -- ' +
        'only the origin identifier is tracked in `all`',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a namespace import reaching an aliased named re-export is also credited back to the origin declaration (same #3478 review finding, namespace-import path)', () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/advisory-wait-policy.mts',
      'export const ORIGIN_BOT_LOGINS = [] as const;\n',
    );
    write(
      root,
      'src/scripts/protocol-helpers.mts',
      "export { ORIGIN_BOT_LOGINS as EXPOSED_BOT_LOGINS } from './advisory-wait-policy.mts';\n",
    );
    write(
      root,
      'src/scripts/disposition.mts',
      "import * as helpers from './protocol-helpers.mts';\n" +
        'void helpers.EXPOSED_BOT_LOGINS;\n',
    );
    const result = collectDeadExportAuditResult(root);
    assert.equal(
      findByName(result, 'ORIGIN_BOT_LOGINS').category,
      'production',
      'a namespace import must also resolve an aliased named re-export ' +
        'back to the origin declaration, not just a direct named import',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a two-hop alias chain (each hop renaming via `as`) still resolves back to the origin declaration', () => {
  const root = makeFixtureRoot();
  try {
    write(root, 'src/scripts/origin.mts', 'export const ORIGIN_VALUE = 1;\n');
    write(
      root,
      'src/scripts/middle-facade.mts',
      "export { ORIGIN_VALUE as MIDDLE_VALUE } from './origin.mts';\n",
    );
    write(
      root,
      'src/scripts/outer-facade.mts',
      "export { MIDDLE_VALUE as OUTER_VALUE } from './middle-facade.mts';\n",
    );
    write(
      root,
      'src/scripts/consumer.mts',
      "import { OUTER_VALUE } from './outer-facade.mts';\n" +
        'void OUTER_VALUE;\n',
    );
    const result = collectDeadExportAuditResult(root);
    assert.equal(
      findByName(result, 'ORIGIN_VALUE').category,
      'production',
      'each hop renames the export via `as`; the chain must still ' +
        'resolve back to the real origin declaration two hops away',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an export referenced only elsewhere in its own declaring file (self-use) is production, even with zero cross-file importers', () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/gate.mts',
      [
        'export function evaluateThing(): boolean {',
        '  return true;',
        '}',
        '',
        'export function main(): void {',
        '  evaluateThing();',
        '}',
        '',
      ].join('\n'),
    );
    const result = collectDeadExportAuditResult(root);
    const entry = findByName(result, 'evaluateThing');
    assert.equal(entry.category, 'production');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an odd number of `/*` glob strings does not open a comment that hides a same-file call (#5749)', () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/globs.mts',
      [
        "const DOCS = '**/*.md';",
        "const SOURCES = '**/*.mts';",
        "const SCHEMAS = '**/*.json';",
        '',
        'export function findThing(): boolean {',
        '  return DOCS.length + SOURCES.length + SCHEMAS.length > 0;',
        '}',
        '',
        'export function main(): boolean {',
        '  return findThing();',
        '}',
        '',
      ].join('\n'),
    );
    const result = collectDeadExportAuditResult(root);
    assert.equal(findByName(result, 'findThing').category, 'production');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a string holding a URL does not hide the rest of its line from the audit (#5749)', () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/urls.mts',
      [
        'export function findThing(): number {',
        '  return 1;',
        '}',
        '',
        "export const ROW = ['https://example.test/a', findThing()];",
        '',
      ].join('\n'),
    );
    const result = collectDeadExportAuditResult(root);
    assert.equal(findByName(result, 'findThing').category, 'production');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an escaped quote, a template literal and a regex literal each keep their comment markers as text (#5749)', () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/literals.mts',
      [
        'export function escaped(): number {',
        '  return 1;',
        '}',
        'export function templated(): number {',
        '  return 1;',
        '}',
        'export function matched(): number {',
        '  return 1;',
        '}',
        'export function afterReturn(): number {',
        '  return 1;',
        '}',
        'export function escapedTick(): number {',
        '  return 1;',
        '}',
        'export function afterBang(): number {',
        '  return 1;',
        '}',
        'export function afterReturnBang(): number {',
        '  return 1;',
        '}',
        '',
        "export const A = ['it\\'s // text', escaped()];",
        `export const B = [\`https://x.test/\${1}\`, templated()];`,
        'export const C = [/[/*]/u, matched()];',
        'export const E = [`a \\` // b`, escapedTick()];',
        'export function viaReturn(): boolean {',
        '  return /[/*]/u.test(String(afterReturn()));',
        '}',
        'export const J = !/[/*]/u.test(String(afterBang()));',
        'export function viaReturnBang(): boolean {',
        '  return!/[/*]/u.test(String(afterReturnBang()));',
        '}',
        '',
      ].join('\n'),
    );
    const result = collectDeadExportAuditResult(root);
    assert.equal(findByName(result, 'escaped').category, 'production');
    assert.equal(findByName(result, 'templated').category, 'production');
    assert.equal(findByName(result, 'matched').category, 'production');
    assert.equal(findByName(result, 'afterReturn').category, 'production');
    assert.equal(findByName(result, 'escapedTick').category, 'production');
    assert.equal(findByName(result, 'afterBang').category, 'production');
    assert.equal(findByName(result, 'afterReturnBang').category, 'production');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a comment holding emoji does not shift the offsets the suppression lookup reads (#5749)', () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/emoji.mts',
      [
        `// ${'\u{1F600}'.repeat(30)} a note`,
        '// audit:ignore-dead-export: kept for the harness, by design',
        'export function keptOnPurpose(): number {',
        '  return 1;',
        '}',
        '',
      ].join('\n'),
    );
    const result = collectDeadExportAuditResult(root);
    const entry = findByName(result, 'keptOnPurpose');
    assert.equal(entry.suppressed, true);
    assert.equal(entry.suppressionReason, 'kept for the harness, by design');
    assert.deepEqual(result.findings, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a stray quote or slash ends at its own line, so a comment on the next line is still blanked (#5749)', () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/stray.mts',
      [
        'export function onlyInComments(): number {',
        '  return 1;',
        '}',
        '',
        'export const X = yield / 2;',
        '// onlyInComments() is mentioned after a slash',
        "export const S = 'unterminated;",
        '// onlyInComments() is mentioned after a quote',
        '',
      ].join('\n'),
    );
    const result = collectDeadExportAuditResult(root);
    assert.equal(findByName(result, 'onlyInComments').category, 'unused');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a CRLF line continuation inside a string does not end the string early (#5749)', () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/crlf.mts',
      [
        'export function onlyInComments(): number {',
        '  return 1;',
        '}',
        '',
        'export const T = "a\\',
        'b"; // onlyInComments() is mentioned after a continued string',
        '',
      ].join('\r\n'),
    );
    const result = collectDeadExportAuditResult(root);
    assert.equal(findByName(result, 'onlyInComments').category, 'unused');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a real comment after a string or a regex literal is still blanked, so a name only mentioned there stays unused (#5749)', () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/after.mts',
      [
        'export function onlyInComments(): number {',
        '  return 1;',
        '}',
        '',
        "export const A = 'text'; // onlyInComments() is mentioned here",
        'export const B = /[`\'"]/u; // and onlyInComments() here',
        'export const D = TOTAL / 2 / 3; // and onlyInComments() after a division',
        'export const E = counter++ / 2; // and onlyInComments() after a postfix',
        'export const F = /[/"]/u; // and onlyInComments() after a character class',
        'export const H = obj.return / 2; // and onlyInComments() after a property',
        'export const I = value! / 2; // and onlyInComments() after a non-null',
        'export const K = (value)! / 2; // and onlyInComments() after a paren',
        'export const L = list[0]! / 2; // and onlyInComments() after an index',
        "export const N = '10' / 2; // and onlyInComments() after a string",
        `export const O = \`\${1}\` / 2; // and onlyInComments() after a template`,
        'export const P = {} / 2; // and onlyInComments() after a closing brace',
        `export const R = TOTAL${' '.repeat(2000)}/ 2; // and onlyInComments() after a long gap`,
        `export const T = TOTAL /*${' x'.repeat(1000)} */ / 2; // and onlyInComments() after a long comment`,
        `export const G = \`\${TOTAL /* and onlyInComments() in an expression */}\`;`,
        '/* and onlyInComments() in a block comment */',
        '',
      ].join('\n'),
    );
    const result = collectDeadExportAuditResult(root);
    assert.equal(findByName(result, 'onlyInComments').category, 'unused');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a regex after any keyword that starts an expression keeps its quote as text (#5749)', () => {
  const root = makeFixtureRoot();
  try {
    const keywords = [
      'await',
      'case',
      'default',
      'delete',
      'do',
      'else',
      'extends',
      'in',
      'instanceof',
      'new',
      'return',
      'throw',
      'typeof',
      'void',
      'yield',
      'break',
      'continue',
      'debugger',
    ];
    write(
      root,
      'src/scripts/keywords.mts',
      [
        'export function onlyInComments(): number {',
        '  return 1;',
        '}',
        '',
        ...keywords.map(
          (keyword) =>
            `${keyword} /"/u; // and onlyInComments() after ${keyword}`,
        ),
        '',
      ].join('\n'),
    );
    const result = collectDeadExportAuditResult(root);
    assert.equal(findByName(result, 'onlyInComments').category, 'unused');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a regex after a spread keyword, a for-of or a control-flow header keeps its quote as text, and a name or an assertion chain still divides (#5749)', () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/context.mts',
      [
        'export function onlyInComments(): number {',
        '  return 1;',
        '}',
        '',
        `export const A = [...typeof /"/u.test('')]; // onlyInComments() after a spread keyword`,
        'export async function B(text: string): Promise<void> {',
        '  for (const key of /"/u.exec(text) ?? []) {} // and onlyInComments() after of',
        '  for await (const key of /"/u.exec(text) ?? []) {} // and onlyInComments() after await of',
        '  for (const [first] of /"/u.exec(text) ?? []) {} // and onlyInComments() after a list binding',
        '  for (const \u{10400} of /"/u.exec(text) ?? []) {} // and onlyInComments() after an astral target',
        '  for ((first) of /"/u.exec(text) ?? []) {} // and onlyInComments() after a parenthesized target',
        '  for (first! of /"/u.exec(text) ?? []) {} // and onlyInComments() after an asserted target',
        `  for (let i = 0; i < 2; i++) /"/u.test(''); // and onlyInComments() after a for header`,
        '  for (const k of items.map((e) => {',
        '    const n = 1',
        '    of / 2; // and onlyInComments() after a name called of inside a for header',
        '    return e;',
        '  })) {}',
        '  for (const { first } of /"/u.exec(text) ?? []) {} // and onlyInComments() after an object binding',
        '  for (let q = of / 2; ; ) {} // and onlyInComments() after a name called of',
        '}',
        'const of = 4;',
        'export const C = of / 2; // and onlyInComments() after a name called of',
        'const total = 1',
        'of / 2; // and onlyInComments() after a line break',
        'export const M = obj.if(2) / 2; // and onlyInComments() after a method called if',
        'class Holder {',
        '  #if(x: number): number { return x; }',
        '  half(): number { return this.#if(4) / 2; } // and onlyInComments() after a private method called if',
        '}',
        'const éif = (x: number): number => x;',
        'export const Q = éif(4) / 2; // and onlyInComments() after a name ending in if',
        'const \u{10400}if = (x: number): number => x;',
        `export const V = \u{10400}if(4) / 2; // and onlyInComments() after an astral name ending in if`,
        'const \u{10400} = 4;',
        `export const W = \u{10400} / 2; // and onlyInComments() after an astral name`,
        'export const Y = 1..return / 2; // and onlyInComments() after a number with a dot',
        `if (ready) !/"/u.test(''); // and onlyInComments() after a condition`,
        `while (ready) /"/u.test(''); // and onlyInComments() after a loop condition`,
        'if (compute(1) / 2) {} // and onlyInComments() after a call',
        'export const D = value!! / 2; // and onlyInComments() after chained assertions',
        "export const E = '10'! / 2; // and onlyInComments() after a string assertion",
        'export function F(): boolean {',
        `  return!!/"/u.test(''); // and onlyInComments() after a prefix negation`,
        '}',
        '',
      ].join('\n'),
    );
    const result = collectDeadExportAuditResult(root);
    assert.equal(findByName(result, 'onlyInComments').category, 'unused');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a braced unicode escape stays inside its identifier (#5749)', () => {
  // Each shape is its own file, so one leak cannot hide another. The source
  // holds a literal backslash: `String.raw` keeps it, while a plain `'\u{61}'`
  // would already be the letter `a` and pass before any fix.
  const unused: ReadonlyArray<readonly [string, readonly string[]]> = [
    [
      'escape-before-keyword',
      [String.raw`const quotient = \u{61}return / 2; // onlyInComments()`],
    ],
    [
      'two-escapes-before-keyword',
      [
        String.raw`const quotient = \u{61}\u{62}return / 2; // onlyInComments()`,
      ],
    ],
    [
      'escape-inside-name',
      [String.raw`const q = a\u{62}return / 2; // onlyInComments()`],
    ],
    [
      'escape-before-in',
      [String.raw`const q = \u{61}in / 2; // onlyInComments()`],
    ],
    [
      'escape-before-if',
      [String.raw`const q = \u{61}if(4) / 2; // onlyInComments()`],
    ],
    [
      'escape-after-dot',
      [String.raw`const q = obj.\u{61}return / 2; // onlyInComments()`],
    ],
    [
      'escape-ends-name-before-bang',
      [String.raw`const q = a\u{62}! / 2; // onlyInComments()`],
    ],
    // A bare `}` still ends a word, because `return` and `else` after it are
    // keywords that start an expression.
    [
      'four-digit-escape',
      [String.raw`const quotient = \u0061return / 2; // onlyInComments()`],
    ],
    [
      'return-after-block',
      ["if (s) { s.trim(); }return /'/.test(s); // onlyInComments()"],
    ],
    [
      'else-after-block',
      ["if (s) { s.trim(); }else /'/.test(s); // onlyInComments()"],
    ],
    [
      'return-inside-block',
      ["if (s) {return /'/.test(s); // onlyInComments()", '}'],
    ],
    [
      'return-inside-function',
      [
        "export function f(s: string) { return /'/.test(s); // onlyInComments()",
        '}',
      ],
    ],
  ];
  for (const [name, lines] of unused) {
    const root = makeFixtureRoot();
    try {
      write(
        root,
        `src/scripts/${name}.mts`,
        [
          'export function onlyInComments(): number { return 1; }',
          ...lines,
          '',
        ].join('\n'),
      );
      const result = collectDeadExportAuditResult(root);
      assert.equal(
        findByName(result, 'onlyInComments').category,
        'unused',
        `the comment in the ${name} fixture must stay a comment`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('a regex after a prefix increment or decrement keeps its quote as text (#5749)', () => {
  // Each shape is its own file, so one leak cannot hide another. The shapes
  // in `leaks` read as a division before the change; those in `divisions`
  // are real postfix operators followed by a division and must keep working.
  const leaks: ReadonlyArray<readonly [string, readonly string[]]> = [
    ['statement-increment', ['++/"/u.lastIndex; // onlyInComments()']],
    ['statement-decrement', ["--/'/.lastIndex; // onlyInComments()"]],
    [
      'after-binary-plus',
      ['export const G = 1 + ++/"/u.lastIndex; // onlyInComments()'],
    ],
    [
      'in-parentheses',
      ['export const H = (++/"/u.lastIndex); // onlyInComments()'],
    ],
    [
      'after-return',
      [
        'export const R = (): number => { return ++/"/u.lastIndex; }; // onlyInComments()',
      ],
    ],
    [
      'after-condition',
      [
        'export const S = (c: boolean): void => { if (c) ++/"/u.lastIndex; }; // onlyInComments()',
      ],
    ],
    [
      'after-typeof',
      ['export const N = typeof ++/"/u.lastIndex; // onlyInComments()'],
    ],
    [
      'after-negation',
      ['export const O = !++/"/u.lastIndex; // onlyInComments()'],
    ],
  ];
  const divisions: ReadonlyArray<readonly [string, readonly string[]]> = [
    [
      'postfix-increment',
      ['let a = 1;', 'export const A = a++ / 2; // onlyInComments()'],
    ],
    [
      'postfix-decrement',
      ['let a = 1;', 'export const A = a-- / 2; // onlyInComments()'],
    ],
    [
      'postfix-spaced',
      ['let a = 1;', 'export const A = a ++ / 2; // onlyInComments()'],
    ],
    [
      'postfix-accented-name',
      ['let ä = 1;', 'export const I = ä++ / 2; // onlyInComments()'],
    ],
    [
      'postfix-astral-name',
      [
        'let \u{20BB7} = 1;',
        'export const I = \u{20BB7}++ / 2; // onlyInComments()',
      ],
    ],
    [
      'postfix-after-assertion',
      ['export const C = x!++ / 2; // onlyInComments()'],
    ],
    [
      'postfix-after-parenthesis',
      ['export const D = (a)++ / 2; // onlyInComments()'],
    ],
    [
      'postfix-after-index',
      ['export const E = a[0]++ / 2; // onlyInComments()'],
    ],
    [
      'postfix-after-property',
      ['export const F = a.b++ / 2; // onlyInComments()'],
    ],
  ];
  for (const [name, lines] of [...leaks, ...divisions]) {
    const root = makeFixtureRoot();
    try {
      write(
        root,
        `src/scripts/${name}.mts`,
        [
          'export function onlyInComments(): number { return 1; }',
          ...lines,
          '',
        ].join('\n'),
      );
      const result = collectDeadExportAuditResult(root);
      assert.equal(
        findByName(result, 'onlyInComments').category,
        'unused',
        `the comment in the ${name} fixture must stay a comment`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

const ONLY_IN_COMMENTS_DECLARATION =
  'export function onlyInComments(): number { return 1; }';

/** The category of `onlyInComments` after the audit reads a one-file tree
 * whose file holds `lines` joined with newlines. Each call is its own tree,
 * so one leaking shape cannot hide another. */
function categoryOfOnlyInComments(
  name: string,
  lines: readonly string[],
): string {
  const root = makeFixtureRoot();
  try {
    write(root, `src/scripts/${name}.mts`, lines.join('\n'));
    return findByName(collectDeadExportAuditResult(root), 'onlyInComments')
      .category;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** Asserts that every `[name, lines]` shape keeps its trailing comment a
 * comment: the declaration line comes first and `onlyInComments` is then
 * mentioned only inside that comment, so the audit must call it unused. */
function assertCommentsStayComments(
  shapes: ReadonlyArray<readonly [string, readonly string[]]>,
): void {
  for (const [name, lines] of shapes) {
    assert.equal(
      categoryOfOnlyInComments(name, [ONLY_IN_COMMENTS_DECLARATION, ...lines]),
      'unused',
      `the comment in the ${name} fixture must stay a comment`,
    );
  }
}

test('a number that ends in a dot is an operand, and a name or a fraction before a dot is not (#5749)', () => {
  assertCommentsStayComments([
    [
      'dotted-number-division',
      ['export const A = 1. / 2; // onlyInComments()'],
    ],
    ['dotted-number-in', ["export const B = 1. in /'/; // onlyInComments()"]],
    [
      'number-property',
      ['export const E = 1..return / 2; // onlyInComments()'],
    ],
    ['name-property-in', ['export const F = a1.in / 2; // onlyInComments()']],
    [
      'name-property-default',
      ['export const G = x1.default / 2; // onlyInComments()'],
    ],
    [
      'leading-dot-property',
      ['export const N = .5.return / 2; // onlyInComments()'],
    ],
    [
      'leading-dot-digit-separator',
      ['export const O = .5_5.in / 2; // onlyInComments()'],
    ],
    [
      'negative-exponent-property',
      ['export const P = 1e-5.return / 2; // onlyInComments()'],
    ],
    [
      'positive-exponent-property',
      ['export const Q = 1E+5.in / 2; // onlyInComments()'],
    ],
    [
      'fraction-exponent-property',
      ['export const R = 1.5e-3.default / 2; // onlyInComments()'],
    ],
    [
      'dot-exponent-property',
      ['export const S = 1.e-5.return / 2; // onlyInComments()'],
    ],
    [
      'leading-dot-exponent-property',
      ['export const T = .5e-1.in / 2; // onlyInComments()'],
    ],
    [
      'escaped-name-property',
      [
        String.raw`const ab1 = { in: 1 };`,
        String.raw`export const U = a\u{62}1.in / 2; // onlyInComments()`,
      ],
    ],
    [
      'name-minus-dotted-number',
      ["export const V = e-5. in /'/; // onlyInComments()"],
    ],
    [
      'spread-then-regex',
      ["export const M = [.../'/.exec(s)]; // onlyInComments()"],
    ],
    [
      'fraction-property',
      ['export const H = 1.5.return / 2; // onlyInComments()'],
    ],
  ]);
});

test('a regex literal without flags is an operand for a following division (#5749)', () => {
  assertCommentsStayComments([
    [
      'regex-no-flags-division',
      ['export const C = /x/ / 2; // onlyInComments()'],
    ],
    [
      'regex-flags-division',
      ['export const D = /x/g / 2; // onlyInComments()'],
    ],
    [
      'division-then-regex',
      ["export const I = 4 / /'/.lastIndex; // onlyInComments()"],
    ],
  ]);
});

test('an odd run of plus or minus signs ends in one operator, after which a regex can start (#5749)', () => {
  assertCommentsStayComments([
    [
      'plus-run',
      ['let a = 1;', "export const J = a+++/'/.lastIndex; // onlyInComments()"],
    ],
    [
      'minus-run',
      ['let a = 1;', "export const J = a---/'/.lastIndex; // onlyInComments()"],
    ],
    [
      'postfix-division',
      ['let a = 1;', 'export const K = a++ / 2; // onlyInComments()'],
    ],
  ]);
});

test('a name called of after a for-in or for-of target is a name, and a real for-of target still opens a regex (#5749)', () => {
  assertCommentsStayComments([
    [
      'of-after-of',
      ['let a, of = 1;', 'for (a of of / 2) {} // onlyInComments()'],
    ],
    [
      'of-after-in',
      ['let a, of = 1;', 'for (a in of / 2) {} // onlyInComments()'],
    ],
    [
      'of-after-bang-of',
      ['let a, of = 1;', 'for (a of !of / 2) {} // onlyInComments()'],
    ],
    [
      'declared-name-of',
      ['for (const of of /"/u.exec(text) ?? []) {} // onlyInComments()'],
    ],
    [
      'await-using-declared-of',
      ["for (await using of of /'/.exec(s) ?? []) {} // onlyInComments()"],
    ],
    [
      'await-using-declared-of-division',
      [
        'const of = [1];',
        'for (await using of of of / 2) {} // onlyInComments()',
      ],
    ],
    [
      'using-target',
      ["for (using of /'/.exec(s) ?? []) {} // onlyInComments()"],
    ],
    [
      'await-using-name',
      ["for (await using x of /'/.exec(s) ?? []) {} // onlyInComments()"],
    ],
    [
      'target-name',
      ['for (const x of /"/u.exec(text) ?? []) {} // onlyInComments()'],
    ],
    [
      'target-object',
      ["for (const { a } of /'/.exec(s) ?? []) {} // onlyInComments()"],
    ],
    ['target-list', ["for ([a] of /'/.exec(s) ?? []) {} // onlyInComments()"]],
    [
      'target-property',
      ["for (o.a of /'/.exec(s) ?? []) {} // onlyInComments()"],
    ],
    [
      'target-parenthesized',
      ["for ((a) of /'/.exec(s) ?? []) {} // onlyInComments()"],
    ],
  ]);
});

test('a regex on the line after break, continue or debugger, or after extends, keeps its quote as text (#5749)', () => {
  assertCommentsStayComments([
    [
      'break-then-regex',
      ['for (;;) { break', "/'/.test('s') } // onlyInComments()"],
    ],
    [
      'continue-then-regex',
      ['for (;;) { continue', "/'/.test('s') } // onlyInComments()"],
    ],
    ['debugger-then-regex', ['debugger', "/'/.test('s') // onlyInComments()"]],
    [
      'extends-regex',
      ["class K extends /'/.constructor {} // onlyInComments()"],
    ],
    [
      'division-on-next-line',
      ['export const L = t', '  / c; // onlyInComments()'],
    ],
  ]);
});

test('a line comment ends at every line terminator, not only at a line feed (#5749)', () => {
  for (const [name, terminator] of [
    ['line-separator', '\u2028'],
    ['paragraph-separator', '\u2029'],
    ['carriage-return', '\r'],
  ] as const) {
    assert.equal(
      categoryOfOnlyInComments(name, [
        ONLY_IN_COMMENTS_DECLARATION,
        `export const b = 1; // c${terminator}onlyInComments();`,
      ]),
      'production',
      `code after a comment that ends in the ${name} fixture's terminator is code`,
    );
  }
  assert.equal(
    blankOutComments('const c = 1; // c\r\nconst d = 2;'),
    'const c = 1;     \r\nconst d = 2;',
    'a carriage return after a line comment is kept, not blanked',
  );
});

test('a hashbang first line is blanked like a comment (#5749)', () => {
  assert.equal(
    categoryOfOnlyInComments('hashbang', [
      '#!/usr/bin/env onlyInComments',
      ONLY_IN_COMMENTS_DECLARATION,
    ]),
    'unused',
  );
  assert.equal(
    blankOutComments('#!/usr/bin/env node\nconst a = 1;'),
    `${' '.repeat('#!/usr/bin/env node'.length)}\nconst a = 1;`,
  );
});

test('a braced unicode escape longer than the look window stays whole (#5749)', () => {
  // A braced escape with `zeros` padding zeros before its last digits. The
  // source holds a literal backslash (`\\` in a plain string): a single `\u{61}`
  // written as `'\u{61}'` would already be the letter `a`.
  const bracedEscape = (zeros: number, digits: string): string =>
    `\\u{${'0'.repeat(zeros)}${digits}}`;
  assertCommentsStayComments([
    // Each shape divides a name by 2 (`\u{61}return` is one name), but the
    // escape is longer than the window, so its start is trimmed away.
    [
      'long-escape-before-keyword',
      [`const q = ${bracedEscape(1100, '61')}return / 2; // onlyInComments()`],
    ],
    [
      'long-escape-inside-name',
      [`const q = a${bracedEscape(1100, '62')}return / 2; // onlyInComments()`],
    ],
    [
      'long-escape-ends-name-before-bang',
      [`const q = a${bracedEscape(1100, '62')}! / 2; // onlyInComments()`],
    ],
    // The digits may be letters too (`6a` is `j`, `E9` is an accented letter).
    [
      'long-escape-with-lowercase-hex-letter',
      [`const q = ${bracedEscape(1100, '6a')}return / 2; // onlyInComments()`],
    ],
    [
      'long-escape-with-uppercase-hex-letter',
      [`const q = a${bracedEscape(1100, 'E9')}! / 2; // onlyInComments()`],
    ],
    // A window ten times larger would still not hold this one.
    [
      'very-long-escape-before-keyword',
      [
        `const q = ${bracedEscape(100000, '61')}return / 2; // onlyInComments()`,
      ],
    ],
    // The escape ends a name that a digit and a dot follow, which is a member
    // access and not the number `5.`.
    [
      'long-escape-then-digit-and-dot',
      [
        `const q = a${bracedEscape(1100, '62')}5.return / 2; // onlyInComments()`,
      ],
    ],
    // After a shortened escape a regex is still a regex, and the `/` after
    // that regex still divides.
    [
      'long-escape-then-regex-then-division',
      [`const q = ${bracedEscape(1100, '61')} + /'/ / 2; // onlyInComments()`],
    ],
    [
      'long-escape-then-regex-with-quote',
      [
        `const q = ${bracedEscape(1100, '61')} + /'/.test(s); // onlyInComments()`,
      ],
    ],
    // These stay unused today and must stay so.
    [
      'short-escape-before-keyword',
      [`const q = ${bracedEscape(100, '61')}return / 2; // onlyInComments()`],
    ],
    [
      'return-after-block',
      ["if (s) { s.trim(); }return /'/.test(s); // onlyInComments()"],
    ],
    [
      'else-after-block',
      ["if (s) { s.trim(); }else /'/.test(s); // onlyInComments()"],
    ],
    // A bare `}` after a long run of hex-looking letters is not an escape, so a
    // fix that read every hex run that reaches the window start as one fails.
    [
      'long-hex-name-before-block-end',
      [
        `if (s) { ${'beef'.repeat(300)}}return /'/.test(s); // onlyInComments()`,
      ],
    ],
  ]);
});

/** What the audit says of one export. */
interface EntryFacts {
  readonly name: string;
  readonly category: string;
  readonly line: number;
  readonly suppressed: boolean;
}

/** The facts of the exports `names` in a one-file tree whose file holds
 * `text`. */
function entriesOfFile(
  name: string,
  text: string,
  names: readonly string[],
): EntryFacts[] {
  const root = makeFixtureRoot();
  try {
    write(root, `src/scripts/${name}.mts`, text);
    const result = collectDeadExportAuditResult(root);
    return names.map((entryName) => {
      const { category, line, suppressed } = findByName(result, entryName);
      return { name: entryName, category, line, suppressed };
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** The facts of an unsuppressed export at `line`. */
function unused(name: string, line: number, suppressed = false): EntryFacts {
  return { name, category: 'unused', line, suppressed };
}

test('a lone carriage return, U+2028 and U+2029 start a new line in the declaration scan (#5749)', () => {
  const declaration = 'export function foo(): number { return 1; }';
  for (const [name, terminator] of [
    ['carriage-return', '\r'],
    ['line-separator', '\u2028'],
    ['paragraph-separator', '\u2029'],
  ] as const) {
    for (const [shape, first] of [
      ['plain', 'export const a = 1;'],
      ['after-comment', 'export const a = 1; // note'],
    ] as const) {
      assert.deepEqual(
        entriesOfFile(
          `${name}-${shape}`,
          `${first}${terminator}${declaration}\n`,
          ['foo'],
        ),
        [unused('foo', 2)],
        `a declaration after a ${name} (${shape}) starts its own line`,
      );
    }
  }
  // The two terminators that already worked stay as they are, and a CRLF
  // pair is one break.
  for (const [name, terminator] of [
    ['line-feed', '\n'],
    ['crlf', '\r\n'],
  ] as const) {
    assert.deepEqual(
      entriesOfFile(name, `export const a = 1;${terminator}${declaration}\n`, [
        'foo',
      ]),
      [unused('foo', 2)],
    );
  }
  assert.deepEqual(
    entriesOfFile(
      'crlf-three',
      'export const a = 1;\r\nexport const b = 2;\r\nexport const c = 3;\r\n',
      ['a', 'b', 'c'],
    ),
    [unused('a', 1), unused('b', 2), unused('c', 3)],
  );
  // Each text gives the same names, categories, lines and suppressions with
  // every terminator as with a line feed in its place. The last item of each
  // is the names that carry an ignore comment.
  const pairs: ReadonlyArray<
    readonly [
      string,
      (terminator: string) => string,
      readonly string[],
      readonly string[],
    ]
  > = [
    ['block-comment', (t) => `/* a${t}b */\n${declaration}\n`, ['foo'], []],
    [
      'export-list',
      (t) =>
        `const a2 = 1;\nconst b = 2;\nexport { a2 as A2 };${t}` +
        'export { b as B2 }; // audit:ignore-dead-export: why\n',
      ['A2', 'B2'],
      ['B2'],
    ],
    // A marker in a block comment before an item on the same line still covers
    // it, as it did before.
    [
      'ignore-comment-before-item',
      (t) =>
        `const a = 1;\nexport {${t}/* // audit:ignore-dead-export: x */ a as A };\n`,
      ['A'],
      ['A'],
    ],
    [
      'export-list-item',
      (t) =>
        `const c = 1;\nconst d = 2;\nexport {${t}  c as C2,${t}  d as D2, // audit:ignore-dead-export: why\n};\n`,
      ['C2', 'D2'],
      ['D2'],
    ],
  ];
  for (const [shape, build, names, ignored] of pairs) {
    const expected = entriesOfFile(`pair-${shape}-lf`, build('\n'), names);
    assert.deepEqual(
      expected.filter((entry) => entry.suppressed).map((entry) => entry.name),
      ignored,
      `the ${shape} shape with line feeds suppresses only its ignore comment`,
    );
    for (const [name, terminator] of [
      ['carriage-return', '\r'],
      ['line-separator', '\u2028'],
      ['paragraph-separator', '\u2029'],
    ] as const) {
      assert.deepEqual(
        entriesOfFile(`pair-${shape}-${name}`, build(terminator), names),
        expected,
        `the ${shape} shape reads the same with a ${name} as with a line feed`,
      );
    }
  }
});

test('a multi-line export list and a column-zero item count lines the same with every terminator (#5749)', () => {
  // The brace-list scan jumps over the lines of a list by line number, so a
  // count that disagrees with the line list would skip or repeat lines.
  for (const [name, terminator] of [
    ['line-feed', '\n'],
    ['crlf', '\r\n'],
    ['carriage-return', '\r'],
    ['line-separator', '\u2028'],
    ['paragraph-separator', '\u2029'],
  ] as const) {
    assert.deepEqual(
      entriesOfFile(
        `list-${name}`,
        [
          'const a = 1;',
          'const b = 2;',
          'export {',
          '  a,',
          '  b',
          '};',
          'export const c = 3;',
          'export const d = 4;',
          '',
        ].join(terminator),
        ['a', 'b', 'c', 'd'],
      ),
      [unused('a', 1), unused('b', 2), unused('c', 7), unused('d', 8)],
      `the lines after a list that spans lines hold with a ${name}`,
    );
    assert.deepEqual(
      entriesOfFile(
        `column-zero-${name}`,
        ["import { x } from './y.mts';", 'export {', 'x', '};', ''].join(
          terminator,
        ),
        ['x'],
      ).map((entry) => entry.line),
      [3],
      `a list item at column zero is on its own line with a ${name}`,
    );
  }
});

test('a stray quote or an open regex cannot swallow later lines in a file with lone line breaks (#5749)', () => {
  // `++` at the start of a line after an operand reads as postfix, which makes
  // the `/` after it a division (a documented limit), so the quote after it
  // opens a string; that string must end at any of the three line breaks a
  // string cannot hold.
  for (const [name, terminator] of [
    ['line-feed', '\n'],
    ['carriage-return', '\r'],
    ['crlf', '\r\n'],
  ] as const) {
    assert.deepEqual(
      entriesOfFile(
        `stray-quote-${name}`,
        [
          'let a = 1',
          "++/'/.lastIndex;",
          'export function foo(): number { return 1; }',
          '// foo is only a note',
          'export const z = 1;',
          '',
        ].join(terminator),
        ['foo', 'z'],
      ),
      [unused('foo', 3), unused('z', 5)],
      `the quote ends at the ${name}`,
    );
  }
  // U+2028 and U+2029 can sit inside a string, so they do not end one: the text
  // after them is still string content and not a comment.
  for (const [name, terminator] of [
    ['line-separator', '\u2028'],
    ['paragraph-separator', '\u2029'],
  ] as const) {
    assert.deepEqual(
      entriesOfFile(
        `string-with-${name}`,
        [
          ONLY_IN_COMMENTS_DECLARATION,
          `export const s = 'a${terminator}// onlyInComments()';`,
          '',
        ].join('\n'),
        ['onlyInComments'],
      ).map((entry) => entry.category),
      ['production'],
      `a ${name} inside a string does not end it`,
    );
  }
  // A regex literal holds no line break of any kind, so a `/` with no closing
  // `/` on its line is not a regex and the next line stays a comment.
  for (const [name, terminator] of [
    ['line-feed', '\n'],
    ['carriage-return', '\r'],
    ['line-separator', '\u2028'],
    ['paragraph-separator', '\u2029'],
  ] as const) {
    assert.deepEqual(
      entriesOfFile(
        `open-regex-${name}`,
        [
          ONLY_IN_COMMENTS_DECLARATION,
          'export const z = /a',
          '// onlyInComments()',
          '',
        ].join(terminator),
        ['onlyInComments'],
      ),
      [unused('onlyInComments', 1)],
      `a slash with no closing slash before a ${name} is not a regex`,
    );
  }
});

/** The names of every export the audit lists for a one-file tree whose file
 * holds `text`. */
function exportNamesOfFile(name: string, text: string): string[] {
  const root = makeFixtureRoot();
  try {
    write(root, `src/scripts/${name}.mts`, text);
    return collectDeadExportAuditResult(root).all.map((entry) => entry.name);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('a line break inside a literal counts as a line but splits no statement (#5749)', () => {
  // A string may hold a raw U+2028 or U+2029, and a template literal any raw
  // break, so the text after one is still part of the same statement. The
  // parser counts such a break as a line, which moves the lines behind it.
  for (const [name, terminator] of [
    ['line-separator', '\u2028'],
    ['paragraph-separator', '\u2029'],
  ] as const) {
    // A trailing suppression comment still covers the declaration.
    assert.deepEqual(
      entriesOfFile(
        `literal-suppressed-${name}`,
        `export const SEP = '${terminator}'; // audit:ignore-dead-export: why\n`,
        ['SEP'],
      ),
      [{ ...unused('SEP', 1), suppressed: true }],
      `a ${name} in a string leaves its line comment on the declaration`,
    );
    assert.deepEqual(
      entriesOfFile(
        `literal-continuation-${name}`,
        `export const SEP = 'a\\${terminator}b'; // audit:ignore-dead-export: why\n`,
        ['SEP'],
      ),
      [{ ...unused('SEP', 1), suppressed: true }],
      `a ${name} after a backslash in a string leaves its line comment`,
    );
    // The same inside the `${...}` of a template literal.
    assert.deepEqual(
      entriesOfFile(
        `literal-expression-${name}`,
        `export const SEP = \`x\${'a${terminator}b'}\`; // audit:ignore-dead-export: why\n`,
        ['SEP'],
      ),
      [{ ...unused('SEP', 1), suppressed: true }],
      `a ${name} in a string inside a template expression leaves the comment`,
    );
    // The jumps over a brace list use the statement lines, not the count.
    for (const [shape, list] of [
      ['export-list', ['export {', '  s as A', '};']],
      ['import-list', ['import {', '  x', "} from './y.mts';"]],
      ['export-type-list', ['export type {', '  T', "} from './y.mts';"]],
      ['import-type-list', ['import type {', '  T', "} from './y.mts';"]],
    ] as const) {
      assert.deepEqual(
        entriesOfFile(
          `literal-jump-${shape}-${name}`,
          [
            `const s = 'a${terminator}b';`,
            ...list,
            'export const C = 1;',
            '',
          ].join('\n'),
          ['C'],
        ),
        [unused('C', 6)],
        `the line after a ${shape} that follows a ${name} in a string is read`,
      );
    }
    // A stray quote is no string, so a break after it still splits.
    for (const [shape, text, line] of [
      [
        'stray-regex',
        `if (x) {}\n/'/.test(y);${terminator}export const B = 1;\n`,
        3,
      ],
      ['unterminated', `const a = 'oops;${terminator}export const B = 1;\n`, 2],
    ] as const) {
      assert.deepEqual(
        entriesOfFile(`literal-${shape}-${name}`, text, ['B']),
        [unused('B', line)],
        `a ${name} after a ${shape} quote still starts a line`,
      );
    }
    // The comment of an export-list item is looked up on its statement line.
    for (const [shape, text] of [
      [
        'item-before-string',
        `const h = 1;\nexport { h as H }; const s = '${terminator}'; // audit:ignore-dead-export: why\n`,
      ],
      [
        'string-export-name',
        `const h = 1;\nexport { h as H, h as 'x${terminator}y' }; // audit:ignore-dead-export: why\n`,
      ],
    ] as const) {
      assert.deepEqual(
        entriesOfFile(`literal-item-${shape}-${name}`, text, ['H']),
        [{ ...unused('H', 1), suppressed: true }],
        `a ${name} in a string leaves the comment on its export-list item`,
      );
    }
    // A later declarator of the same statement is still read.
    assert.deepEqual(
      entriesOfFile(
        `literal-declarator-${name}`,
        `const sep = '${terminator}', helper = 1;\nexport { helper as Pub };\n`,
        ['Pub'],
      ),
      [unused('Pub', 2)],
      `a declarator after a ${name} in a string is still found`,
    );
    // Text that looks like a declaration inside a literal is not one.
    for (const [shape, literal] of [
      ['string', `'a${terminator}export const x = 1'`],
      ['template', `\`a${terminator}export const x = 1\``],
      ['string-continuation', `'a\\${terminator}export const x = 1'`],
      ['template-continuation', `\`a\\${terminator}export const x = 1\``],
    ] as const) {
      assert.deepEqual(
        exportNamesOfFile(
          `literal-phantom-${shape}-${name}`,
          `const s = ${literal};\nexport const y = 1;\n`,
        ),
        ['y'],
        `a ${name} in a ${shape} starts no declaration`,
      );
    }
    // The lines behind the break still count it, as the parser does.
    assert.deepEqual(
      entriesOfFile(
        `literal-count-${name}`,
        `const s = 'a${terminator}b';\nexport const after = 1;\n`,
        ['after'],
      ),
      [unused('after', 3)],
      `a ${name} in a string moves the lines behind it by one`,
    );
  }
  assert.deepEqual(
    entriesOfFile(
      'literal-item-template-carriage-return',
      'const h = 1;\nexport { h as H }; const s = `a\rb`; // audit:ignore-dead-export: why\n',
      ['H'],
    ),
    [{ ...unused('H', 1), suppressed: true }],
    'a carriage return in a template leaves the comment on its export-list item',
  );
  // An unescaped carriage return ends a string, so one only sits in a string
  // after a backslash (a line continuation), and in a template literal.
  assert.deepEqual(
    entriesOfFile(
      'literal-continuation-carriage-return',
      "export const SEP = 'a\\\rb'; // audit:ignore-dead-export: why\n",
      ['SEP'],
    ),
    [{ ...unused('SEP', 1), suppressed: true }],
    'a carriage return after a backslash in a string leaves its comment',
  );
  assert.deepEqual(
    exportNamesOfFile(
      'literal-phantom-template-carriage-return',
      'const s = `a\rexport const x = 1`;\nexport const y = 1;\n',
    ),
    ['y'],
    'a carriage return in a template starts no declaration',
  );
  // A line feed in a template literal splits, as it always has, and so does a
  // `\r\n` pair.
  for (const [name, terminator] of [
    ['line-feed', '\n'],
    ['crlf', '\r\n'],
  ] as const) {
    assert.deepEqual(
      exportNamesOfFile(
        `literal-template-${name}`,
        `const s = \`a${terminator}export const x = 1\`;${terminator}export const y = 1;${terminator}`,
      ),
      ['x', 'y'],
      `a ${name} in a template still starts a line`,
    );
  }
});

test('a name longer than the look window keeps its dot a member access (#5749)', () => {
  const longName = (digits: number): string => `a${'1'.repeat(digits)}`;
  const memberAccess = (name: string): readonly string[] => [
    `const ${name} = { in: 1 };`,
    `export const Z = ${name}.in / 2; // onlyInComments()`,
  ];
  assertCommentsStayComments([
    ['long-name-1100', memberAccess(longName(1100))],
    ['long-name-100000', memberAccess(longName(100000))],
    // The same cut through the other tokens that end in a digit.
    [
      'long-hex-number',
      [
        'export const Z = 0x' +
          '1'.repeat(1100) +
          '.in / 2; // onlyInComments()',
      ],
    ],
    [
      'long-exponent-number',
      [
        'export const Z = 1e' +
          '1'.repeat(1100) +
          '.in / 2; // onlyInComments()',
      ],
    ],
    [
      'long-fraction-number',
      [
        'export const Z = 1.' +
          '1'.repeat(1100) +
          '.in / 2; // onlyInComments()',
      ],
    ],
    [
      'long-hex-number-with-separators',
      [
        'export const Z = 0x1' +
          '_1'.repeat(600) +
          '.in / 2; // onlyInComments()',
      ],
    ],
    // These stay unused today and must stay so.
    ['short-name-100', memberAccess(longName(100))],
    [
      'number-with-trailing-dot',
      ["export const A = 1. in /'/; // onlyInComments()"],
    ],
    [
      'long-number-with-trailing-dot',
      [`export const B = ${'1'.repeat(1100)}. in /'/; // onlyInComments()`],
    ],
    // A trailing-dot number with separators ends in a digit, so a limit that
    // dropped the digits past its cap and kept an underscore last would fail.
    [
      'long-number-with-separators-and-trailing-dot',
      [`export const B = 1${'_1'.repeat(600)}. in /'/; // onlyInComments()`],
    ],
    [
      'number-with-trailing-dot-seven-digits',
      ["export const B = 1234567. in /'/; // onlyInComments()"],
    ],
  ]);
});

test('a long name keeps its dot a member access at every phase of the window trim (#5749)', () => {
  const comment = '// c';
  const shapes: ReadonlyArray<readonly [string, string, string]> = [
    ['digits', `a${'1'.repeat(1100)}`, `.in / 2; ${comment}`],
    ['n1-units', `x${'n1'.repeat(600)}`, `.in / 2; ${comment}`],
    ['12n-units', `x${'12n'.repeat(600)}`, `.in / 2; ${comment}`],
    ['1e1n-units', `x${'1e1n'.repeat(400)}`, `.in / 2; ${comment}`],
    ['hex-letters', `0x${'1a'.repeat(500)}1`, `.in / 2; ${comment}`],
    // The cut can fall inside the stand-in that an escape leaves in the window,
    // and inside a character outside the Basic Multilingual Plane.
    [
      'escape-then-1n-units',
      `\\u{61}${'1n'.repeat(260)}1`,
      `.in / 2; ${comment}`,
    ],
    [
      'escape-in-name-then-12n-units',
      `a\\u{62}${'12n'.repeat(200)}`,
      `.in / 2; ${comment}`,
    ],
    ['astral-units', `x${'\u{1d7ce}1'.repeat(400)}`, `.in / 2; ${comment}`],
    // A real number that ends in a dot ends there, however many digits it has.
    ['long-trailing-dot', '1'.repeat(1100), `. in /'/; ${comment}`],
  ];
  // Each statement before the name is one character, so 520 of them move the
  // name across every alignment of the trim of the window.
  for (const [name, head, tail] of shapes) {
    for (let pad = 0; pad <= 520; pad += 1) {
      const source = `${';'.repeat(pad)}export const Z = ${head}${tail}\n`;
      const expected = source.replace(comment, ' '.repeat(comment.length));
      if (blankOutComments(source) !== expected) {
        assert.fail(
          `the comment after the ${name} fixture leaks at pad ${pad}`,
        );
      }
    }
  }
});

test('a namespace import (import * as x) credits every export the target module declares', () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/widget.mts',
      "export function renderWidget(): string {\n  return 'widget';\n}\n" +
        'export const WIDGET_KIND = 42;\n',
    );
    write(
      root,
      'tests/widget-namespace.test.mts',
      "import * as widget from '../src/scripts/widget.mts';\n" +
        'widget.renderWidget();\n',
    );
    const result = collectDeadExportAuditResult(root);
    assert.equal(findByName(result, 'renderWidget').category, 'test-only');
    assert.equal(findByName(result, 'WIDGET_KIND').category, 'test-only');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a type-only export list item is never classified as an export, and a type-only re-export credits nothing', () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/shapes.mts',
      [
        'interface Local {',
        '  id: string;',
        '}',
        'function makeLocal(): Local {',
        "  return { id: 'x' };",
        '}',
        'export { type Local, makeLocal };',
        '',
      ].join('\n'),
    );
    const result = collectDeadExportAuditResult(root);
    assert.equal(
      result.all.some((f) => f.name === 'Local'),
      false,
      'a `type`-prefixed list item must never be tracked as an export',
    );
    assert.ok(result.all.some((f) => f.name === 'makeLocal'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a namespace import of a barrel-only file (no declarations of its own) still credits the barrel target's own exports (transitive namespace-import resolution)", () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/marker-helpers.mts',
      "export function renderClaimedByMarker(): string {\n  return 'x';\n}\n",
    );
    write(
      root,
      'src/scripts/protocol-helpers.mts',
      "export * from './marker-helpers.mts';\n",
    );
    write(
      root,
      'tests/protocol-helpers-facade.test.mts',
      "import * as facade from '../src/scripts/protocol-helpers.mts';\n" +
        'facade.renderClaimedByMarker();\n',
    );
    const result = collectDeadExportAuditResult(root);
    assert.equal(
      findByName(result, 'renderClaimedByMarker').category,
      'test-only',
      'a namespace import of a pure barrel file must still reach the ' +
        "barrel target's own declarations, not just the barrel file's " +
        '(empty) own declared-export set',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a suppression comment on the export declaration's own line (not the preceding line) also suppresses it", () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/widget.mts',
      'export function forgottenHelper(): number { // audit:ignore-dead-export: kept for a planned CLI wiring\n' +
        '  return 1;\n' +
        '}\n',
    );
    const result = collectDeadExportAuditResult(root);
    const entry = findByName(result, 'forgottenHelper');
    assert.equal(entry.suppressed, true);
    assert.equal(entry.suppressionReason, 'kept for a planned CLI wiring');
    assert.equal(
      result.findings.some((f) => f.name === 'forgottenHelper'),
      false,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a whole-statement `export type { X } from` re-export credits nothing (type-only re-export)', () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/shapes.mts',
      'export interface Shape {\n  id: string;\n}\n' +
        // A real, declared (value-kind) export sharing the type-only
        // re-export's role, so the assertion below is discriminating --
        // `Shape` alone (an interface) is never tracked in `all` at all
        // regardless of whether the re-export skip works, since only
        // function/const/class declarations are. `ShapeImpl` IS tracked,
        // so a broken skip that wrongly created a real re-export edge for
        // it would show up as a credited importer, not as an entry in
        // `all` (re-export edges never appear in `all` themselves).
        'export class ShapeImpl {}\n',
    );
    write(
      root,
      'src/scripts/shapes-facade.mts',
      "export type { Shape, ShapeImpl } from './shapes.mts';\n" +
        'export function noop(): void {}\n',
    );
    write(
      root,
      'src/scripts/shapes-consumer.mts',
      "import { ShapeImpl } from './shapes-facade.mts';\n" +
        'void ShapeImpl;\n',
    );
    const result = collectDeadExportAuditResult(root);
    assert.equal(
      result.all.some((f) => f.name === 'Shape'),
      false,
      'an interface is never tracked as a declared export in the first place',
    );
    assert.equal(
      findByName(result, 'ShapeImpl').category,
      'unused',
      'a whole-statement `export type {...} from` re-export must credit ' +
        "no importer -- shapes-consumer.mts's import goes through the " +
        'type-only facade and must not resolve back to the real declaration',
    );
    // The facade file's own real export must still parse correctly --
    // proves the type-only-statement skip did not swallow the next line.
    assert.ok(result.all.some((f) => f.name === 'noop'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a no-`from` aliased export-list item whose underlying declaration has zero real importers is classified unused, not masked as production by the declarationLine mismatch (#3498)', () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/widget.mts',
      [
        'function helper(): void {',
        "  console.log('hi');",
        '}',
        '',
        'export { helper as PublicHelper };',
        '',
      ].join('\n'),
    );
    const result = collectDeadExportAuditResult(root);
    const entry = findByName(result, 'PublicHelper');
    assert.equal(
      entry.category,
      'unused',
      'the underlying declaration is never referenced anywhere but its ' +
        'own declaration line and has zero cross-file importers -- it ' +
        'must not be masked as `production` by crediting the export ' +
        "statement's own line as a false self-reference",
    );
    assert.ok(result.findings.some((f) => f.name === 'PublicHelper'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a no-`from` unaliased export-list item whose underlying declaration has zero real importers is classified unused (same declarationLine fix, no alias)', () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/widget.mts',
      [
        'function forgottenLocal(): void {',
        "  console.log('hi');",
        '}',
        '',
        'export { forgottenLocal };',
        '',
      ].join('\n'),
    );
    const result = collectDeadExportAuditResult(root);
    const entry = findByName(result, 'forgottenLocal');
    assert.equal(entry.category, 'unused');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a no-`from` aliased export-list item whose underlying declaration IS genuinely self-referenced elsewhere is still classified production (declarationLine fix does not break the true-positive path)', () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/widget.mts',
      [
        'function helper(): void {',
        "  console.log('hi');",
        '}',
        '',
        'export function main(): void {',
        '  helper();',
        '}',
        '',
        'export { helper as PublicHelper };',
        '',
      ].join('\n'),
    );
    const result = collectDeadExportAuditResult(root);
    assert.equal(findByName(result, 'PublicHelper').category, 'production');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a no-`from` export list appearing BEFORE the declaration it re-exports (valid via function hoisting) still resolves the real declaration line, not the export statement's own line (#3498 C1 finding)", () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/widget.mts',
      [
        'export { helper as PublicHelper };',
        '',
        'function helper(): void {',
        "  console.log('hi');",
        '}',
        '',
      ].join('\n'),
    );
    const result = collectDeadExportAuditResult(root);
    assert.equal(
      findByName(result, 'PublicHelper').category,
      'unused',
      'the declaration is textually AFTER the export statement (hoisting) ' +
        '-- the real declaration line must still be resolved via a ' +
        'full-file scan, not only a forward, in-order lookup',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a multi-line no-`from` export list resolves the item's own line to the identifier's actual line, not the opening brace's line (#3498 C1 finding)", () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/widget.mts',
      [
        'function helper(): void {',
        "  console.log('hi');",
        '}',
        '',
        'export {',
        '  helper as PublicHelper,',
        '};',
        '',
      ].join('\n'),
    );
    const result = collectDeadExportAuditResult(root);
    assert.equal(
      findByName(result, 'PublicHelper').category,
      'unused',
      "a multi-line export-list item's own line must resolve to the " +
        "identifier's actual line, not the `export {` opening-brace " +
        'line -- otherwise the wrong line is excluded from the ' +
        "self-reference scan and the real declaration's own occurrence " +
        'is wrongly counted as "elsewhere"',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('two aliases of the same local name in a multi-line no-`from` export list do not falsely count each other as a self-reference (#3498 C1 finding)', () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/widget.mts',
      [
        'function helper(): void {',
        "  console.log('hi');",
        '}',
        '',
        'export {',
        '  helper as PublicA,',
        '  helper as PublicB,',
        '};',
        '',
      ].join('\n'),
    );
    const result = collectDeadExportAuditResult(root);
    assert.equal(
      findByName(result, 'PublicA').category,
      'unused',
      "PublicB's own list line must not count as a self-reference for " +
        'PublicA, and vice versa -- both are re-export mechanisms for ' +
        'the same local name, neither is real usage',
    );
    assert.equal(findByName(result, 'PublicB').category, 'unused');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('two aliases of the same local name are classified independently when only one has a real cross-file importer (#3498 C1 finding: the shared exclude-lines fix must not blur independent importer credit)', () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/widget.mts',
      [
        'function helper(): void {',
        "  console.log('hi');",
        '}',
        '',
        'export {',
        '  helper as PublicA,',
        '  helper as PublicB,',
        '};',
        '',
      ].join('\n'),
    );
    write(
      root,
      'src/scripts/widget-consumer.mts',
      "import { PublicA } from './widget.mts';\n" + 'void PublicA;\n',
    );
    const result = collectDeadExportAuditResult(root);
    assert.equal(
      findByName(result, 'PublicA').category,
      'production',
      'PublicA has a genuine cross-file importer',
    );
    assert.equal(
      findByName(result, 'PublicB').category,
      'unused',
      'PublicB has zero importers and no real self-use -- it must not ' +
        "inherit PublicA's production status just because they share a " +
        'local name and an export statement',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a no-`from` export list re-exporting a BARE function with multiple TypeScript overload signatures is classified unused, not masked by the other overload lines (Copilot High-severity finding, post-reduction review)', () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/widget.mts',
      [
        'function helper(a: number): void;',
        'function helper(a: string): void;',
        'function helper(a: number | string): void {',
        '  console.log(a);',
        '}',
        '',
        'export { helper as PublicHelper };',
        '',
      ].join('\n'),
    );
    const result = collectDeadExportAuditResult(root);
    assert.equal(
      findByName(result, 'PublicHelper').category,
      'unused',
      'every overload signature line mentions `helper` -- all of them ' +
        'must be excluded from the self-reference scan, not only the ' +
        'last one recorded (a plain overwrite of a single-line map ' +
        'entry kept only the LAST signature line, so the EARLIER ' +
        'signature lines registered as false self-references and ' +
        'masked a genuinely dead export as production)',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a no-`from` export list re-exporting the SECOND declarator of a bare, single-line multi-declarator `const` statement is classified unused, not masked by the whole statement counting as a self-reference (Copilot High-severity finding, post-reduction review)', () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/widget.mts',
      ['const other = 1, helper = 2;', '', 'export { helper };', ''].join('\n'),
    );
    const result = collectDeadExportAuditResult(root);
    assert.equal(
      findByName(result, 'helper').category,
      'unused',
      '`BARE_CONST_DECL_PATTERN` only ever captures the FIRST ' +
        'identifier in the declarator list -- before this fix, the ' +
        'SECOND declarator (`helper`) never got a real declaration ' +
        'line at all, so the no-`from` item fell back to the ' +
        "export-list's own line and the const statement's own " +
        '(un-excluded) mention of `helper` registered as a false ' +
        'self-reference, masking a genuinely unimported export as ' +
        'production',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a no-`from` export list re-exporting the SECOND declarator of an EXPORTED, single-line multi-declarator `const` statement is classified unused (proactive fix, same class as the bare-const finding above, found before Copilot flagged it)', () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/widget.mts',
      [
        'export const other = 1, helper = 2;',
        '',
        'export { helper as PublicHelper };',
        '',
      ].join('\n'),
    );
    const result = collectDeadExportAuditResult(root);
    assert.equal(
      findByName(result, 'PublicHelper').category,
      'unused',
      '`CONST_DECL_PATTERN` only ever captures the FIRST identifier -- ' +
        'a SEPARATE no-`from` item re-exporting the SECOND declarator ' +
        "under an alias must still resolve that declarator's own real " +
        'line, not fall back to the export-list line and let the ' +
        'const statement itself register as a false self-reference',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a genuine same-line usage after a bare declaration is still detected as a self-reference (round-15 redesign: offset-based exclusion, not whole-line, Codex/Copilot C1 findings)', () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/widget.mts',
      [
        'function register(x: unknown): void { console.log(x); }',
        'const helper = 1; register(helper);',
        '',
        'export { helper as PublicHelper };',
        '',
      ].join('\n'),
    );
    const result = collectDeadExportAuditResult(root);
    assert.equal(
      findByName(result, 'PublicHelper').category,
      'production',
      'excluding the WHOLE declaration line (the earlier, line-based ' +
        'design) discarded the genuine `register(helper)` call sharing ' +
        'that line, wrongly classifying a genuinely-used export as ' +
        'unused -- a verified regression relative to pre-#3498 ' +
        "behavior; excluding only the declaration identifier's own " +
        'offset must still let the real usage register',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a genuine same-line usage after a no-`from` export-list statement is still detected as a self-reference (round-15 redesign: offset-based exclusion, not whole-line, Codex/Copilot C1 findings)', () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/widget.mts',
      ['function helper(): void {}', 'export { helper }; helper();', ''].join(
        '\n',
      ),
    );
    const result = collectDeadExportAuditResult(root);
    assert.equal(
      findByName(result, 'helper').category,
      'production',
      'excluding the WHOLE export-list item line (the earlier, ' +
        'line-based design) discarded the genuine `helper()` call ' +
        'sharing that line, wrongly classifying a genuinely-used ' +
        "export as unused; excluding only the export-list item's own " +
        'offset must still let the real usage register',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a function parameter sharing the exact same name as the function itself is a DOCUMENTED, ACCEPTED limitation of the whole-file text match (Codex C1 finding, round-15 redesign) -- verified to predate the offset redesign via a multi-line sibling fixture, not a new regression it introduced', () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/widget.mts',
      'export function helper(helper: unknown): void {}\n',
    );
    const result = collectDeadExportAuditResult(root);
    assert.equal(
      findByName(result, 'helper').category,
      'production',
      'documents the accepted false positive: the shadowing PARAMETER ' +
        'named `helper` is an unrelated local binding, not a use of ' +
        'the exported function -- the SAME whole-file-text-match ' +
        'limitation already accepted since the #3478 review, now ' +
        'applying uniformly (a multi-line sibling with the parameter ' +
        'on a DIFFERENT line already misclassified the same way ' +
        'BEFORE the offset redesign, since the OLD whole-line ' +
        'exclusion never covered a later signature line either -- ' +
        'this is not something the redesign introduced). If this ever ' +
        'starts reading `unused`, the limitation may have been fixed ' +
        'for real (update this test and the doc comment together)',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a REDUNDANT self-alias no-`from` item (`export { helper as helper };`) is still classified unused, not masked by its own alias token counting as a self-reference (Codex C1 finding, round-16, offset redesign)', () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/widget.mts',
      [
        'function helper(): void {}',
        '',
        'export { helper as helper };',
        '',
      ].join('\n'),
    );
    const result = collectDeadExportAuditResult(root);
    assert.equal(
      findByName(result, 'helper').category,
      'unused',
      'a redundant self-alias textually mentions the same word TWICE ' +
        "in one item -- excluding only the ORIGINAL name's own offset " +
        'left the ALIAS token counted as a separate, genuine ' +
        'self-reference, masking a genuinely unimported export as ' +
        'production',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a no-`from` item whose alias merely CONTAINS the local name as a whole word (`export { helper as $helper };`) is still classified unused (Codex C1 finding, round 17: the alias's own start offset is the `$`, but `\\bhelper\\b` matches one character later)", () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/widget.mts',
      [
        'function helper(): void {}',
        '',
        'export { helper as $helper };',
        '',
      ].join('\n'),
    );
    const result = collectDeadExportAuditResult(root);
    assert.equal(
      findByName(result, '$helper').category,
      'unused',
      "excluding the alias's own start offset (the `$` character) does " +
        'not exclude the actual `\\bhelper\\b` match, which starts one ' +
        "character later -- the fix must scan the alias's own text for " +
        'the real match position(s) instead of assuming they coincide ' +
        "with the alias's own start",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a bare declaration crammed onto the SAME physical line as a preceding, already-consumed no-`from` export list is a DOCUMENTED, ACCEPTED limitation of the line-oriented parsing loop (Codex C1 finding, round 18) -- verified this is specifically about a trailing same-line statement, not declaration-after-export ordering in general, since moving the declaration to its own separate line already works correctly', () => {
  const root = makeFixtureRoot();
  try {
    write(
      root,
      'src/scripts/widget.mts',
      'export { helper as PublicHelper }; const helper = 1;\n',
    );
    const result = collectDeadExportAuditResult(root);
    assert.equal(
      findByName(result, 'PublicHelper').category,
      'production',
      'documents the accepted limitation: once the export-list is ' +
        'consumed, the loop advances past its closing line ' +
        'unconditionally, so a declaration crammed onto that SAME ' +
        'line afterward is never scanned or added to ' +
        'declarationOffsetsByLocalName -- unchanged since this ' +
        "branch's first commit, but only exposed now that exclusion " +
        'is offset-based rather than whole-line (the old whole-line ' +
        'exclusion masked it by coincidence, not because the ' +
        'declaration was ever found). If this ever starts reading ' +
        '`unused`, the limitation may have been fixed for real ' +
        '(update this test and the doc comment together)',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('this repository, at its current state, has no unsuppressed dead/test-only export (regression guard for the acceptance criterion)', () => {
  const result = collectDeadExportAuditResult(REPO_ROOT);
  assert.deepEqual(
    result.findings.map((f) => `${f.file}:${f.name}`),
    [],
    'a new export was added without either a real production caller or a ' +
      '`// audit:ignore-dead-export: <reason>` suppression comment -- run ' +
      '`node scripts/audit-dead-exports.mjs --check` locally for the full table',
  );
});
