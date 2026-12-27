#!/usr/bin/env node
// idd-generated-from: src/scripts/audit-dead-exports.mts
//
// The scripts/audit-dead-exports.mjs copy is generated from the .mts
// source named above by `pnpm run build`. Edit the .mts source, never the
// generated .mjs. See docs/typescript-sources.md.
//
// Issue #3478: flags a production export that is imported ONLY from a
// test file -- an out-of-the-box tool like `ts-prune`/`knip` treats any
// importer as "used" and would miss this class entirely (#3341 found
// three such exports, each with a dedicated test file exercising a route
// vocabulary the real production code never reaches).
//
// Scope (single-hop, per the issue's own "Deeper transitive-only-
// reachable-from-tests chains ... are out of scope" note): this audit
// asks only "who directly imports this export's name", never "who calls
// the function that imports it". Two refinements go beyond the issue's
// literal wording, both load-bearing -- disabling either turns this tool
// unusable (see the design-rationale block below each):
//
// 1. **Self-reference counts as production.** An export referenced
//    elsewhere in ITS OWN declaring file (e.g. a CLI's own
//    `main()`/`CRITERIA` table calling an exported-for-testability pure
//    function) is `production`, even with zero cross-file importers.
//    Without this, every helper migrated onto the `evaluate*`/`parseArgs`/
//    `renderCsv` pattern (~70 files in this repository) reports as
//    `test-only`, since its own unit test is often the only file that
//    imports it directly -- a live prototype run against this exact
//    worktree, pre-refinement, found 625 false `test-only` + 98 false
//    `unused` out of 1119 real exports; post-refinement, 44 and 24.
// 2. **Re-export chains are resolved to their origin.** `export { X }
//    from './y.mts'` and `export * from './y.mts'` (a barrel) are
//    pass-through, not a declaration -- classifying `y.mts`'s `X` must
//    also count an importer that wrote `import { X } from './z.mts'`
//    where `z.mts` re-exports `X` (directly or transitively) from
//    `y.mts`. `protocol-helpers.mts` re-exports both wholesale
//    (`export * from './marker-helpers.mts'`, wave 1 of #1209) and by
//    name (`DEFAULT_ADVISORY_BOT_LOGINS` from `advisory-wait-policy.mts`,
//    `isCopilotErrorReviewBody` from `copilot-review-body.mts`); several
//    other files re-export from `protocol-helpers.mts` in turn
//    (`review-clause.mts`, `disposition-non-review-notices.mts`,
//    `resolved-decision.mts`, `consistency-helpers.mts`). Without this,
//    real production callers that import through a barrel (the majority
//    of `marker-helpers.mts` consumers import via `protocol-helpers.mts`,
//    never `marker-helpers.mts` directly) read as phantom `unused`/
//    `test-only` findings.
//
// A namespace import (`import * as x from './y.mts'`) is treated as
// importing every name `y.mts` declares -- this repository has several
// (`marker-helpers-facade.test.mts` et al.), and there is no static way to
// tell which of `x`'s properties a later `x.someName` expression actually
// reaches without a real type checker, which this bare-node audit
// deliberately does not depend on (see the module-scope note below).
//
// Deliberately regex/line-based, not an AST parse: `docs/typescript-
// sources.md`'s bare-node CI lane runs `node --test tests/*.test.mts`
// with NO package-manager install, so this module (and its test file)
// may import only `node:` builtins -- the `typescript` devDependency is
// unavailable there. This mirrors the existing precedent in
// `audit-code-span-wrap.mts` and `markdown-link-audit.mts`.
// #3240: side-effect-only import, kept first so an unsupported Node fails
// loudly before this entry block runs. See node-runtime-guard.mts.
import './node-runtime-guard.mjs';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';

// The suppression marker (#3478 Proposed change step 6), mirroring
// `markdown-link-audit.mts`'s `IGNORE_MARKER_PATTERN` convention one
// syntax family over (a `//` line comment, not an HTML comment, since
// `.mts` has no HTML-comment syntax): well-formed only, so a longer,
// unrelated comment that merely starts with this text never suppresses a
// real finding. For a `function`/`const`/`class` declaration, it may sit
// on the declaration's own line OR, since a multi-line signature makes
// that cramped, as a standalone comment on the line immediately above the
// declaration. For an `export { a, b };` list item, it is checked only on
// that item's own physical line (see `parseBracedItems`).
const IGNORE_EXPORT_PATTERN =
  /\/\/\s*audit:ignore-dead-export(?::\s*(.*))?\s*$/;
const RELATIVE_SPECIFIER_PATTERN = /^\.\.?\//;
/** Recursively lists every `.mts` file under `dir` (absolute paths). */
function listMtsFilesRecursive(dir) {
  const out = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listMtsFilesRecursive(full));
    } else if (entry.isFile() && extname(entry.name) === '.mts') {
      out.push(full);
    }
  }
  return out.sort();
}
/** Words after which a `/` opens a regex literal, not a division. `of` is not
 * listed: it is a keyword only in a `for` header (`isForOfOperator`) and a plain
 * name elsewhere (`of / 2`). `await` and `yield` are reserved words in the
 * strict-mode modules this scan reads, so they never name a value. `break`,
 * `continue` and `debugger` take no expression, so a `/` after one (on the
 * next line, since the statement ends there) starts a new statement. */
const REGEX_PRECEDING_KEYWORDS = new Set([
  'await',
  'break',
  'case',
  'continue',
  'debugger',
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
]);
/** Words whose parenthesized header is followed by a statement, so a `/`
 * after the closing `)` opens a regex (`if (ready) /x/.test(y)`). `for` is
 * tracked as its own kind because `of` needs it, and its closing `)` is
 * recorded the same way; `switch` and `catch` are always followed by a `{`,
 * and `with` is not allowed in modules. */
const CONTROL_HEADER_KEYWORDS = new Set(['if', 'while']);
/** Words that open a `for` declaration, so what follows is a loop variable
 * and the word itself is not a target (`for (const of of x)` declares a
 * variable called `of`). `await using` is the two-word form, handled in
 * `endsForTarget`. */
const DECLARATION_KEYWORDS = new Set(['const', 'let', 'var']);
const IDENTIFIER_CHAR_PATTERN = /[\p{ID_Continue}$]/u;
const HEX_DIGIT_PATTERN = /[\da-f]/iu;
const STRING_END_PATTERN = /['"`]/u;
const FOR_TARGET_END_PATTERN = /[\]})]/u;
const DIGIT_PATTERN = /\d/u;
/** The characters a numeric literal, a name (with `\u{...}` escapes), a
 * spread or an operator sign next to one is made of. */
const NUMBER_RUN_CHAR_PATTERN = /[\p{ID_Continue}$\\{}.+-]/u;
const NUMBER_TOKEN_PATTERN =
  /0[xX][\da-fA-F_]+n?|0[bB][01_]+n?|0[oO][0-7_]+n?|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?[\d_]+)?n?/uy;
const NAME_TOKEN_PATTERN =
  /(?:[\p{ID_Start}$_]|\\u\{[\da-fA-F]+\}|\\u[\da-fA-F]{4})(?:[\p{ID_Continue}$\u200c\u200d]|\\u\{[\da-fA-F]+\}|\\u[\da-fA-F]{4})*/uy;
const PUNCTUATION_TOKEN_PATTERN = /\.\.\.|[\s\S]/uy;
/** The token that `pattern` (a sticky pattern) matches at `index` of `text`,
 * or an empty string. */
function tokenAt(pattern, text, index) {
  pattern.lastIndex = index;
  return pattern.exec(text)?.[0] ?? '';
}
/** How much of the code scanned so far `ScanState.look` keeps at most. */
const LOOK_WINDOW = 512;
/** How many digits and underscores in a row `ScanState.look` keeps. Another
 * one takes the place of the last, so the window still ends with the newest
 * character. A decimal number of that length is still a decimal number and a
 * name is still a name, and no word that long is a keyword. Without the limit
 * a name such as `a` and 1100 digits loses its letter to the trim of the
 * window, and the digits that are left read as a number, so a dot after them
 * reads as the end of that number and not as a member access. */
const MAX_DIGIT_RUN = 16;
/** A digit or an underscore, the characters a run of digits is made of. */
const DIGIT_RUN_CHAR_PATTERN = /[\d_]/u;
/** A character that can start a name (an escape that starts one is not a
 * single character). */
const NAME_START_PATTERN = /[\p{ID_Start}$_]/u;
/** True for a UTF-16 low surrogate, the second half of a pair. */
function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}
/** True for a UTF-16 high surrogate, the first half of a pair. */
function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}
/** What `ScanState.look` keeps in place of any braced Unicode escape (`\u{61}`,
 * `\u{000061}`). Outside a literal such an escape is part of the identifier
 * that holds it, whatever code point it names, and an identifier with an
 * escape is never a keyword, so the digits decide nothing. An escape of any
 * length takes five characters. The trim of the window can still start inside
 * the stand-in, which matters only to a word that spans that cut: the limit on
 * a long word that `blankOutComments` names. */
const ESCAPE_STAND_IN = '\\u{0}';
/** Moves the reader of braced Unicode escapes past the code piece `piece`,
 * and tells whether `piece` is the `}` that closes one. Only a single
 * character of code continues an escape: a comment, a string, a template or a
 * regex arrives as one longer piece and ends it. It runs before `piece` is
 * added to the window, so `lookTotal` is the offset `piece` will have. */
function advanceEscape(state, piece) {
  const stage = state.escapeStage;
  state.escapeStage = 'none';
  if (piece === '\\') {
    state.escapeStage = 'backslash';
    state.escapeStart = state.lookTotal;
  } else if (stage === 'backslash' && piece === 'u') {
    state.escapeStage = 'u';
  } else if (stage === 'u' && piece === '{') {
    state.escapeStage = 'open';
  } else if (
    (stage === 'open' || stage === 'digits') &&
    piece.length === 1 &&
    HEX_DIGIT_PATTERN.test(piece)
  ) {
    state.escapeStage = 'digits';
  } else if (stage === 'digits' && piece === '}') {
    return true;
  }
  return false;
}
/** Replaces the braced Unicode escape that has just ended the window with
 * `ESCAPE_STAND_IN`. An escape longer than the window loses its start to the
 * trim otherwise, and its closing `}` then reads as the end of a block, so a
 * `/` after `\u{000...061}return` opens a regex. `lookTotal` drops by the
 * characters removed: every offset recorded earlier (`controlCloses`,
 * `regexCloses`) lies before the escape and stays right, and later ones follow
 * the stand-in. */
function shortenEscape(state) {
  const length = state.lookTotal - state.escapeStart;
  const inWindow = Math.min(length, state.look.length);
  state.look =
    state.look.slice(0, state.look.length - inWindow) + ESCAPE_STAND_IN;
  state.lookTotal -= length - ESCAPE_STAND_IN.length;
}
/** The last `LOOK_WINDOW` characters of `look`, give or take the few that keep
 * the cut off a whole escape stand-in and a whole code point. When the cut
 * falls inside a word and leaves a character that cannot start a name (a
 * digit, say) first, that character becomes `a`, of the same length. In code
 * a word long enough to be cut is a name or a hex, binary or octal number (a
 * run of digits is kept short, see `MAX_DIGIT_RUN`), and a dot after one of
 * them is a member access. Read from a digit, though, the tail of a name such
 * as `x` and 600 `n1` units is a chain of bigint numbers whose last one ends
 * in a dot. */
function trimLook(look) {
  let cut = look.length - LOOK_WINDOW;
  const standIn = look.lastIndexOf(ESCAPE_STAND_IN, cut);
  if (standIn !== -1 && cut <= standIn + ESCAPE_STAND_IN.length) {
    cut = standIn;
  } else if (
    isLowSurrogate(look.charCodeAt(cut)) &&
    isHighSurrogate(look.charCodeAt(cut - 1))
  ) {
    cut -= 1;
  }
  const first = String.fromCodePoint(look.codePointAt(cut) ?? 0x20);
  return IDENTIFIER_CHAR_PATTERN.test(codePointBefore(look, cut)) &&
    IDENTIFIER_CHAR_PATTERN.test(first) &&
    !NAME_START_PATTERN.test(first)
    ? 'a'.repeat(first.length) + look.slice(cut + first.length)
    : look.slice(cut);
}
/** Adds the code piece `text` to the window of `state`; a digit or an
 * underscore past `MAX_DIGIT_RUN` in a row takes the place of the last one
 * instead. */
function remember(state, text) {
  const blank = text.trim() === '';
  const piece = blank ? ' ' : text;
  const closesEscape = advanceEscape(state, piece);
  const digit = piece.length === 1 && DIGIT_RUN_CHAR_PATTERN.test(piece);
  if (digit && state.digitRun >= MAX_DIGIT_RUN) {
    state.look = state.look.slice(0, -1) + piece;
    return;
  }
  state.digitRun = digit ? state.digitRun + 1 : 0;
  if (blank && (state.look === '' || state.look.endsWith(' '))) {
    return;
  }
  state.look += piece;
  state.lookTotal += piece.length;
  if (closesEscape) {
    shortenEscape(state);
  }
  if (state.look.length > 2 * LOOK_WINDOW) {
    state.look = trimLook(state.look);
  }
}
/** `end` moved left past any whitespace in `before`. */
function skipWhitespaceBack(before, end) {
  let index = end;
  while (index > 0 && before.charAt(index - 1).trim() === '') {
    index -= 1;
  }
  return index;
}
/** The code point that ends at `end` in `before` (empty at the start), so a
 * character outside the Basic Multilingual Plane is read whole and not as its
 * two surrogate halves. */
function codePointBefore(before, end) {
  const low = before.charCodeAt(end - 1);
  const high = before.charCodeAt(end - 2);
  return low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff
    ? before.slice(end - 2, end)
    : before.charAt(end - 1);
}
/** Where the braced Unicode escape (a backslash, `u`, then hex digits in
 * braces) that ends at `end` in `before` starts, or -1 when the text before
 * `end` is not one. Outside a string, template or regex literal such an
 * escape is always part of an identifier (`\u{61}return` is the name
 * `areturn`), so its closing `}` belongs to the word. A bare `}` does not:
 * `}return /x/` is a block end followed by a keyword. The window holds each
 * escape as `ESCAPE_STAND_IN`, so an escape is read whole except inside a word
 * that the trim cuts (see `blankOutComments`). */
function bracedEscapeStart(before, end) {
  if (before.charAt(end - 1) !== '}') {
    return -1;
  }
  let index = end - 2;
  while (index >= 0 && HEX_DIGIT_PATTERN.test(before.charAt(index))) {
    index -= 1;
  }
  return index < end - 2 &&
    before.charAt(index) === '{' &&
    before.charAt(index - 1) === 'u' &&
    before.charAt(index - 2) === '\\'
    ? index - 2
    : -1;
}
/** The identifier word that ends at `end` in `before` (empty when none) and
 * where it starts. A braced Unicode escape inside the word is part of it. */
function wordEndingAt(before, end) {
  let start = end;
  while (start > 0) {
    const escapeStart = bracedEscapeStart(before, start);
    if (escapeStart !== -1) {
      start = escapeStart;
      continue;
    }
    const char = codePointBefore(before, start);
    if (!IDENTIFIER_CHAR_PATTERN.test(char)) {
      break;
    }
    start -= char.length;
  }
  return { word: before.slice(start, end), start };
}
/** True when the `.` at `dot` in `before` ends a numeric literal (`1.`,
 * `1_0.`, `e-5.`) and so is not a member access. A dot after `a1`, `1.5`,
 * `.5`, `1e-5` or `0x1F` follows a name or a number that is already whole, so
 * it is a member access. The run of word, dot, brace and sign characters that
 * ends at the dot is read forward, token by token, because a `+` or `-` can
 * belong to an exponent (`1e-5`) or be an operator (`e-5.`), and `\u{62}` is
 * part of a name. */
function dotEndsNumber(before, dot) {
  if (!DIGIT_PATTERN.test(before.charAt(dot - 1))) {
    return false;
  }
  let start = dot + 1;
  for (;;) {
    const char = codePointBefore(before, start);
    if (start === 0 || !NUMBER_RUN_CHAR_PATTERN.test(char)) {
      break;
    }
    start -= char.length;
  }
  const run = before.slice(start, dot + 1);
  let index = 0;
  let endsWithNumberDot = false;
  while (index < run.length) {
    const number = tokenAt(NUMBER_TOKEN_PATTERN, run, index);
    const token =
      number ||
      tokenAt(NAME_TOKEN_PATTERN, run, index) ||
      tokenAt(PUNCTUATION_TOKEN_PATTERN, run, index);
    index += token.length;
    endsWithNumberDot =
      number !== '' && index === run.length && number.endsWith('.');
  }
  return endsWithNumberDot;
}
/** True when the word that starts at `end` is a property name: it follows a
 * `.` that is neither the end of a spread `...` nor the end of a number
 * written with a trailing dot, or a `#` of a private name. A number such as
 * `1.` can end in a dot, so only a run of three dots is a spread
 * (`1..return` is a property of `1.`, while `1. in x` is the number `1.` and
 * the `in` operator). */
function followsPropertyDot(before, end) {
  const previous = before.charAt(end - 1);
  return (
    previous === '#' ||
    (previous === '.' &&
      !(before.charAt(end - 2) === '.' && before.charAt(end - 3) === '.') &&
      !dotEndsNumber(before, end - 1))
  );
}
/** True when `before[0, end)` ends the loop target of a `for ... of` header:
 * a property name, a name that is not a keyword, `]`, `}` or `)`, each
 * optionally followed by `!` assertions. A name called `of` is a target only
 * when it is not itself the operator (`for (a of of / 2)`), and a `!` counts
 * only when a target precedes it (`for (a of !of / 2)` negates a name). */
function endsForTarget(before, end, state) {
  let targetEnd = end;
  while (before.charAt(targetEnd - 1) === '!') {
    targetEnd = skipWhitespaceBack(before, targetEnd - 1);
  }
  if (FOR_TARGET_END_PATTERN.test(before.charAt(targetEnd - 1))) {
    return true;
  }
  if (!IDENTIFIER_CHAR_PATTERN.test(codePointBefore(before, targetEnd))) {
    return false;
  }
  const { word, start } = wordEndingAt(before, targetEnd);
  const beforeWord = skipWhitespaceBack(before, start);
  if (followsPropertyDot(before, beforeWord)) {
    return true;
  }
  if (word === 'of') {
    return !isForOfOperator(before, beforeWord, state);
  }
  if (word === 'using') {
    // `await using` opens a declaration (`for (await using of of x)` declares
    // `of`), while a bare `using` is a name (`for (using of x)`).
    return wordEndingAt(before, beforeWord).word !== 'await';
  }
  return !REGEX_PRECEDING_KEYWORDS.has(word) && !DECLARATION_KEYWORDS.has(word);
}
/** True when `of`, which `beforeOf` precedes, is the `for ... of` operator:
 * the innermost open paren is a `for` header and the loop target ends right
 * before it (`endsForTarget`). After `=`, an operator or a keyword such as
 * `in` it is a plain name (`for (let q = of / 2; ;)`, `for (a in of / 2)`). */
function isForOfOperator(before, beforeOf, state) {
  return (
    state.open[state.open.length - 1] === 'for' &&
    endsForTarget(before, beforeOf, state)
  );
}
/** True when `before[0, end)` ends an operand: a closing `)` that does not end
 * a control-flow header, a closing `]`, the closing `/` of a regex literal, a
 * number (one written with a trailing dot included), or a name that is a
 * property (`obj.return`) or not a keyword such as `return` that is followed
 * by an expression. */
function endsOperand(end, state) {
  const before = state.look;
  const last = before.charAt(end - 1);
  if (last === ')') {
    return !state.controlCloses.has(state.lookTotal - before.length + end - 1);
  }
  if (last === ']') {
    return true;
  }
  if (last === '.') {
    return dotEndsNumber(before, end - 1);
  }
  if (last === '/') {
    return state.regexCloses.has(state.lookTotal - before.length + end - 1);
  }
  if (
    !IDENTIFIER_CHAR_PATTERN.test(codePointBefore(before, end)) &&
    bracedEscapeStart(before, end) === -1
  ) {
    return false;
  }
  const { word, start } = wordEndingAt(before, end);
  const beforeWord = skipWhitespaceBack(before, start);
  if (followsPropertyDot(before, beforeWord)) {
    return true;
  }
  if (word === 'of') {
    return !isForOfOperator(before, beforeWord, state);
  }
  return !REGEX_PRECEDING_KEYWORDS.has(word);
}
/** What the `(` that comes after the already-scanned code `before` opens. */
function parenKindAfter(before) {
  const { word, start } = wordEndingAt(
    before,
    skipWhitespaceBack(before, before.length),
  );
  const beforeWord = skipWhitespaceBack(before, start);
  if (word === '' || followsPropertyDot(before, beforeWord)) {
    return 'plain';
  }
  if (
    word === 'for' ||
    (word === 'await' && wordEndingAt(before, beforeWord).word === 'for')
  ) {
    return 'for';
  }
  return CONTROL_HEADER_KEYWORDS.has(word) ? 'control' : 'plain';
}
/** True when an operand (or a string) ends right before the run of `!`
 * assertions, if any, that ends at `end` in the window: the `!` run or the
 * `++` / `--` after it is then a postfix operator, not a prefix one. */
function operandEndsBeforeBangs(end, state) {
  const before = state.look;
  let operandEnd = end;
  while (before.charAt(operandEnd - 1) === '!') {
    operandEnd = skipWhitespaceBack(before, operandEnd - 1);
  }
  return (
    endsOperand(operandEnd, state) ||
    STRING_END_PATTERN.test(before.charAt(operandEnd - 1))
  );
}
/**
 * True when a `/` that follows the already-scanned code `before` opens a
 * regex literal rather than a division. Judged by the previous significant
 * character (comments are already blanked, so they read as whitespace): an
 * operand end, a `}`, a quote, or a postfix `++`, `--` or `!` means the `/`
 * divides. A run of `!` is postfix only after an operand end or a string
 * (`value!! / 2`, `'10'! / 2`); after anything else it negates
 * (`!/x/.test(y)`, `return!!/x/`, `if (ready) !/x/.test(y)`). A `++` or `--`
 * is postfix on the same terms, only when an operand ends right before it
 * (`a++ / 2`, `x!++ / 2`); after a keyword, an operator or an opening
 * bracket it is a prefix operator and a regex may follow (`return ++/x/.y`,
 * `1 + ++/x/.y`). The window folds a line break into a space, so a `++` that
 * starts a line after an operand reads as postfix, a known limit.
 */
function regexMayStartAfter(state) {
  const before = state.look;
  const end = skipWhitespaceBack(before, before.length);
  if (end === 0) {
    return true;
  }
  const last = before.charAt(end - 1);
  if ((last === '+' || last === '-') && before.charAt(end - 2) === last) {
    return !operandEndsBeforeBangs(skipWhitespaceBack(before, end - 2), state);
  }
  if (last === '!') {
    return !operandEndsBeforeBangs(end, state);
  }
  return !(
    endsOperand(end, state) ||
    last === '}' ||
    STRING_END_PATTERN.test(last)
  );
}
/** Scans the single- or double-quoted string literal that opens at `start`.
 * A backslash skips the next character (a CRLF line break counts as one
 * character), and a line feed or carriage return ends an unterminated
 * literal, so a stray quote ends at the next such break, with `closed` false.
 * U+2028 and U+2029 can sit inside a string, so they do not end it. */
function scanQuotedString(text, start) {
  const quote = text.charAt(start);
  let index = start + 1;
  while (index < text.length) {
    const char = text.charAt(index);
    if (char === '\\') {
      index += text.startsWith('\r\n', index + 1) ? 3 : 2;
    } else if (char === quote) {
      return { end: index + 1, closed: true };
    } else if (char === '\n' || char === '\r') {
      return { end: index, closed: false };
    } else {
      index += 1;
    }
  }
  return { end: text.length, closed: false };
}
/** Index just past the regex literal that opens at `start`, or -1 when the
 * line holds no closing `/` (so the `/` was not a regex after all). A `/`
 * inside a character class does not close it, and any line terminator ends the
 * line. */
function endOfRegexLiteral(text, start) {
  let index = start + 1;
  let inClass = false;
  while (index < text.length) {
    const char = text.charAt(index);
    if (char === '\\') {
      index += 2;
      continue;
    }
    if (isLineTerminatorCode(char.charCodeAt(0))) {
      return -1;
    }
    if (inClass) {
      inClass = char !== ']';
    } else if (char === '[') {
      inClass = true;
    } else if (char === '/') {
      return index + 1;
    }
    index += 1;
  }
  return -1;
}
/** Scans the template literal that opens at `start`, keeping its text and
 * blanking comments only inside its `${...}` expressions. */
function scanTemplateLiteral(text, start, literalBreaks) {
  let result = '`';
  let index = start + 1;
  while (index < text.length) {
    const char = text.charAt(index);
    if (char === '\\') {
      result += text.slice(index, index + 2);
      noteLiteralBreaks(text, index, index + 2, literalBreaks);
      index += 2;
    } else if (char === '`') {
      return { result: `${result}\``, next: index + 1 };
    } else if (char === '$' && text.charAt(index + 1) === '{') {
      const inner = scanCode(text, index + 2, true, literalBreaks);
      result += `\${${inner.result}`;
      index = inner.next;
    } else {
      result += char;
      noteLiteralBreaks(text, index, index + 1, literalBreaks);
      index += 1;
    }
  }
  return { result, next: text.length };
}
/** True when the UTF-16 code unit `code` is one of the four line terminators
 * of the language: `\n`, `\r`, U+2028 and U+2029. */
function isLineTerminatorCode(code) {
  return code === 0x0a || code === 0x0d || code === 0x2028 || code === 0x2029;
}
/** Index of the first line terminator (`\n`, `\r`, U+2028 or U+2029) at or
 * after `from`, which ends a `//` comment or a hashbang line, or the length of
 * `text` when none follows. */
function endOfLine(text, from) {
  let index = from;
  while (index < text.length && !isLineTerminatorCode(text.charCodeAt(index))) {
    index += 1;
  }
  return index;
}
/** Index where the line that holds `offset` starts: just past the line
 * terminator that precedes it, or 0. */
function startOfLine(text, offset) {
  let index = offset;
  while (index > 0 && !isLineTerminatorCode(text.charCodeAt(index - 1))) {
    index -= 1;
  }
  return index;
}
/** Index just past the line break that starts at `index` in `text`, or -1 when
 * none starts there. A `\r\n` pair is one break. */
function lineBreakEnd(text, index) {
  const code = text.charCodeAt(index);
  if (code === 0x0d) {
    return text.charCodeAt(index + 1) === 0x0a ? index + 2 : index + 1;
  }
  return isLineTerminatorCode(code) ? index + 1 : -1;
}
/** Records in `literalBreaks` every U+2028, U+2029 and carriage return that
 * is not part of a `\r\n` pair in `text` from `from` up to `stop`, the text of
 * a string or template literal. A line feed is left out on purpose: one inside
 * a template literal has always split the scan, and a `\r\n` pair counts by
 * its `\n`. */
function noteLiteralBreaks(text, from, stop, literalBreaks) {
  for (let index = from; index < stop; index += 1) {
    const code = text.charCodeAt(index);
    if (
      code === 0x2028 ||
      code === 0x2029 ||
      (code === 0x0d && text.charCodeAt(index + 1) !== 0x0a)
    ) {
      literalBreaks.add(index);
    }
  }
}
/** Blanks every UTF-16 code unit of `text` from `index` to `stop`, keeping
 * line terminators so the lines of the result are those of `text`. The pattern
 * has no `u` flag on purpose: with it an astral character (an emoji in a
 * comment) would become one space instead of two, and the result would be
 * shorter than `text`. */
function blankSpan(text, index, stop) {
  return text.slice(index, stop).replace(/[^\n\r\u2028\u2029]/g, ' ');
}
/** Scans code from `from`, blanking comments and copying string, template
 * and regex literals through untouched, and notes in `literalBreaks` the
 * U+2028, U+2029 and carriage return characters that sit inside a closed
 * string or a template literal (`noteLiteralBreaks`). With
 * `inTemplateExpression` it stops at the `}` that closes the surrounding `${`,
 * without consuming it. */
function scanCode(text, from, inTemplateExpression, literalBreaks) {
  let result = '';
  let index = from;
  let depth = 0;
  const state = {
    controlCloses: new Set(),
    regexCloses: new Set(),
    open: [],
    look: '',
    lookTotal: 0,
    escapeStage: 'none',
    escapeStart: 0,
    digitRun: 0,
  };
  if (from === 0 && !inTemplateExpression && text.startsWith('#!')) {
    // A hashbang first line is a comment to the parser (ES2023).
    index = endOfLine(text, 0);
    result = blankSpan(text, 0, index);
  }
  while (index < text.length) {
    const char = text.charAt(index);
    const twoChars = text.slice(index, index + 2);
    let stop = index + 1;
    let kept = char;
    if (twoChars === '/*') {
      const end = text.indexOf('*/', index + 2);
      stop = end === -1 ? text.length : end + 2;
      kept = blankSpan(text, index, stop);
    } else if (twoChars === '//') {
      stop = endOfLine(text, index);
      kept = blankSpan(text, index, stop);
    } else if (char === '"' || char === "'") {
      const quoted = scanQuotedString(text, index);
      stop = quoted.end;
      kept = text.slice(index, stop);
      if (quoted.closed) {
        // A stray quote is no string, so a break after it still splits.
        noteLiteralBreaks(text, index + 1, stop, literalBreaks);
      }
    } else if (char === '`') {
      const template = scanTemplateLiteral(text, index, literalBreaks);
      stop = template.next;
      kept = template.result;
    } else if (char === '/' && regexMayStartAfter(state)) {
      const end = endOfRegexLiteral(text, index);
      if (end !== -1) {
        stop = end;
        kept = text.slice(index, stop);
        state.regexCloses.add(state.lookTotal + kept.length - 1);
      }
    } else if (char === '(') {
      state.open.push(parenKindAfter(state.look));
    } else if (char === ')') {
      const kind = state.open.pop();
      if (kind === 'control' || kind === 'for') {
        state.controlCloses.add(state.lookTotal);
      }
    } else if (inTemplateExpression && char === '{') {
      depth += 1;
    } else if (inTemplateExpression && char === '}') {
      if (depth === 0) {
        return { result, next: index };
      }
      depth -= 1;
    }
    result += kept;
    remember(state, kept);
    index = stop;
  }
  return { result, next: text.length };
}
/**
 * Blanks out every block (`/* ... *\/`) and line (`//...`) comment,
 * replacing each removed character with a space (newlines are kept as
 * newlines) so the result has the exact same length and line structure as
 * `text` -- every later regex/line-number computation stays aligned with
 * the ORIGINAL source, while no structural regex below can ever match
 * text that only exists inside a comment.
 *
 * Comment markers inside a string, template or regex literal are text, not
 * comments, so those literals are copied through untouched: a glob such as
 * `'**\/*.md'` or a URL such as `'https://example.test/a'` never starts one
 * (issue #5749). A regex literal is told from a division by the previous
 * significant token. That is a heuristic, not a parser. Its known limits
 * include a regex right after the `}` that closes a block, which reads as a
 * division, a `++` or `--` that starts a line after an operand, which reads
 * as postfix, and a regex or `!` that starts a line after a statement
 * without a semicolon (for example after `let a`, `f()` or `import 'x'`),
 * which reads as a division or a postfix. The last two need the line break
 * that the look-behind window folds into one space, and the repository
 * writes semicolons. The window is bounded, so a word of about 500 characters
 * or more is read from its tail only. A run of more than 16 digits and
 * underscores is kept as 16, the newest last, and a tail that would start at a
 * digit inside a word starts with `a` instead, so a dot after a long name of
 * digits, or of letters and digits, reads as a member access (`a` and 1100
 * digits, then `.in`) and a dot after a long decimal number still ends it. A
 * braced Unicode escape that the scan reads as code is shortened to five
 * characters of the window, so only the name around it, not its digits, counts
 * toward that length. A misjudged `/` can leave a later comment on that line
 * unmasked, or hide code behind a `/*` in the regex; a backtick in it opens a
 * template that runs to the next backtick. No source in this repository has
 * such a `/`.
 */
export function blankOutComments(text) {
  return scanCode(text, 0, false, new Set()).result;
}
/** Scans `text` once for the comment-free text and the literal line breaks. */
function scanSource(text) {
  const literalBreaks = new Set();
  return {
    stripped: scanCode(text, 0, false, literalBreaks).result,
    literalBreaks,
  };
}
/** The 1-based line that holds `offset` in `text`, counted the way the parser
 * counts. A line break (`\n`, `\r`, `\r\n`, U+2028 or U+2029) starts the next
 * line once it is behind `offset`, so the `\n` of a `\r\n` pair still belongs to
 * the line it ends. A raw U+2028, U+2029 or carriage return inside a literal
 * counts too, so the lines after it are one higher than in an editor that
 * counts line feeds only; it still does not split a statement (`SourceScan`). */
function lineNumberAt(text, offset) {
  let line = 1;
  let index = 0;
  while (index < offset && index < text.length) {
    const end = lineBreakEnd(text, index);
    if (end === -1) {
      index += 1;
    } else {
      if (end <= offset) {
        line += 1;
      }
      index = end;
    }
  }
  return line;
}
/** The index in `lineStarts` of the statement line that holds `offset`: the
 * last start at or before it. */
function lineIndexAt(lineStarts, offset) {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (lineStarts[middle] <= offset) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return low;
}
/** Finds the index of the `}` matching the `{` at `openIndex`, scanning
 * `strippedText` (comments already blanked out, so a stray brace can never
 * hide inside one). Returns -1 when unbalanced. */
function findMatchingBrace(strippedText, openIndex) {
  let depth = 0;
  for (let i = openIndex; i < strippedText.length; i += 1) {
    const char = strippedText[i];
    if (char === '{') {
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}
/** Splits the raw content between `{`/`}` (exclusive) on top-level commas
 * and parses each item's optional `type` prefix and `as alias`. */
function parseBracedItems(
  originalText,
  strippedText,
  contentStart,
  contentEnd,
) {
  const items = [];
  const raw = strippedText.slice(contentStart, contentEnd);
  let cursor = 0;
  for (const chunk of raw.split(',')) {
    const chunkStart = contentStart + cursor;
    cursor += chunk.length + 1;
    const trimmed = chunk.trim();
    if (trimmed === '') {
      continue;
    }
    // #3498 (CodeRabbit C1 finding): `chunkStart` is the RAW split
    // boundary -- right after the opening `{` or the previous comma --
    // which for a multi-line list (each item on its own indented line)
    // lands on a DIFFERENT physical line than the item's own identifier
    // (the delimiter's line, not the name's). Skip the chunk's leading
    // whitespace/newline(s) to land on the identifier's actual first
    // character before computing its line -- both for `line` itself and
    // for the own-line suppression-comment lookup below.
    const itemStart = chunkStart + (chunk.length - chunk.trimStart().length);
    const isType = /^type\s+/.test(trimmed);
    const withoutType = trimmed.replace(/^type\s+/, '');
    const nameMatch = /^([A-Za-z_$][\w$]*)/.exec(withoutType);
    if (!nameMatch) {
      continue;
    }
    const name = nameMatch[1];
    const withoutTypeStart = itemStart + (trimmed.length - withoutType.length);
    const aliasMatch = /^\s+as\s+([A-Za-z_$][\w$]*)/.exec(
      withoutType.slice(nameMatch[0].length),
    );
    const alias = aliasMatch ? aliasMatch[1] : null;
    // Round 17: do NOT assume `name`'s only possible occurrence inside
    // the alias is at the alias's own start offset (true only when
    // `alias === name` exactly) -- scan the alias text itself for
    // `\bname\b`, the same pattern `hasSelfReference` uses, and record
    // every match's real absolute offset. Suffix-length trick (same as
    // every other capture-group-is-the-tail call site in this file):
    // `aliasMatch[0]` ends exactly where the alias identifier ends, so
    // its own start offset is the match's own start plus (full match
    // length minus captured identifier length).
    const aliasNameOffsets = [];
    if (aliasMatch) {
      const aliasIdentifierStart =
        withoutTypeStart +
        nameMatch[0].length +
        (aliasMatch[0].length - aliasMatch[1].length);
      const nameInAliasPattern = new RegExp(`\\b${name}\\b`, 'g');
      for (const innerMatch of aliasMatch[1].matchAll(nameInAliasPattern)) {
        aliasNameOffsets.push(aliasIdentifierStart + (innerMatch.index ?? 0));
      }
    }
    const line = lineNumberAt(strippedText, itemStart);
    const lineText = originalText.slice(
      startOfLine(originalText, itemStart),
      endOfLine(originalText, itemStart),
    );
    const ignoreMatch = IGNORE_EXPORT_PATTERN.exec(lineText);
    items.push({
      name,
      alias,
      isType,
      line,
      offset: itemStart,
      aliasNameOffsets,
      suppressed: !!ignoreMatch,
      reason: (ignoreMatch?.[1] ?? '').trim(),
    });
  }
  return items;
}
function resolveSpecifier(importerFile, specifier) {
  return resolve(dirname(importerFile), specifier);
}
const FUNCTION_DECL_PATTERN =
  /^export\s+(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/;
const CONST_DECL_PATTERN = /^export\s+const\s+([A-Za-z_$][\w$]*)/;
const CLASS_DECL_PATTERN =
  /^export\s+(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/;
// #3498: the no-`from` `export { a [as b] };` list branch below re-exports
// an already-declared LOCAL binding -- the common/idiomatic shape leaves
// the underlying `function`/`const`/`class` declaration itself WITHOUT an
// `export` keyword (the list statement is its only export), so the three
// patterns above (which all require a leading `export`) never record its
// real line. These bare variants exist solely to resolve that real
// declaration line for the no-`from` branch's deferred finalization pass
// (`declarationOffsetsByLocalName.get(pending.localName)`, after the
// full-file loop) -- they never feed `declared` directly, so a plain
// unexported helper never becomes a phantom entry in the audit results.
const BARE_FUNCTION_DECL_PATTERN =
  /^(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/;
const BARE_CONST_DECL_PATTERN = /^const\s+([A-Za-z_$][\w$]*)/;
const BARE_CLASS_DECL_PATTERN = /^(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/;
const TYPE_ONLY_STATEMENT_PATTERN = /^export\s+type\b/;
const INTERFACE_DECL_PATTERN = /^export\s+interface\b/;
const BARREL_STAR_PATTERN = /^export\s+\*\s+from\s*['"](\.[^'"]+)['"]/;
const EXPORT_BRACE_PATTERN = /^export\s*\{/;
const FROM_CLAUSE_AFTER_BRACE_PATTERN = /^\s*from\s*['"](\.[^'"]+)['"]/;
const IMPORT_TYPE_ONLY_STATEMENT_PATTERN = /^import\s+type\b/;
const IMPORT_BRACE_PATTERN = /^import\s*\{/;
const IMPORT_NAMESPACE_PATTERN =
  /^import\s*\*\s*as\s+[A-Za-z_$][\w$]*\s+from\s*['"](\.[^'"]+)['"]/;
const IMPORT_FROM_AFTER_BRACE_PATTERN = /^\s*from\s*['"](\.[^'"]+)['"]/;
/** #3498 (Copilot High-severity finding, post-reduction review): a bare
 * `const` statement can declare MULTIPLE comma-separated bindings on one
 * line (`const other = 1, helper = 2;`), but `BARE_CONST_DECL_PATTERN`
 * itself only ever captures the FIRST identifier -- a no-`from` item
 * re-exporting a LATER declarator never found its real line at all,
 * falling back to the export-list line and letting the const
 * statement's own (un-excluded) mention of the name register as a false
 * self-reference. Scans the declarator list starting at
 * `declaratorListStart` (the absolute offset into `strippedText` right
 * after the `const ` keyword) and bounded to `scanEnd` (the CURRENT
 * physical line's own end offset -- never beyond it), tracking
 * bracket/paren/brace depth AND quote state so neither a declarator's
 * own initializer (`const a = foo(1, 2), b = 3;`) nor a comma inside a
 * string/template literal (`const text = 'x, helper';`) is mistaken for
 * a declarator boundary. Stops early at the first top-level (depth 0,
 * unquoted) `;`, or otherwise at `scanEnd`. Returns each declarator's
 * name and absolute offset -- the caller resolves the real 1-based line
 * via `lineNumberAt` (all declarators returned here share the same
 * line, since the scan never crosses a line boundary).
 *
 * **Deliberately single-line, not multi-line.** A multi-line
 * declarator list (`const a = 1,\n  b = 2;`) stays an accepted,
 * out-of-scope limitation: searching forward across physical lines for
 * the terminating `;` risks crossing into a FOLLOWING statement for
 * ordinary semicolonless (ASI) code (`const helper = 1\nexport {
 * helper };`), consuming the export statement into the scan and
 * silently dropping that export from the audit entirely -- a strictly
 * worse failure mode (real findings vanish) than the narrow multi-line-
 * declarator gap it would close (a finding is merely misclassified).
 * See the module header's "regex/line-based, not an AST parse" note.
 *
 * A quoted span (single, double, or backtick) is treated as fully
 * OPAQUE text, including a template literal's own `${...}` interpolation
 * -- an accepted simplification: only a comma meant as a genuine
 * declarator separator INSIDE an interpolation expression (an
 * exceedingly rare construct) would be missed. **Also accepted, NOT
 * handled**: a regex literal's own delimiters (`const OPEN = /\{/;`)
 * are not tracked as opaque, so a bracket character inside one can
 * corrupt `depth`; and a TypeScript generic angle-bracket list (`<T,
 * U>`) is not tracked as a depth-increasing pair, so its own commas can
 * be mistaken for declarator boundaries. Both are the same class of
 * ambiguity real JS/TS parsers resolve only with full grammar context
 * (regex-vs-division, generic-vs-comparison) -- genuinely unsafe to
 * guess at with a regex/line-based scanner, so they stay accepted
 * limitations rather than heuristics that could silently misfire the
 * other way. Destructuring declarators (`const { a, b } = obj;`) stay
 * out of scope too -- `BARE_CONST_DECL_PATTERN` never matches them at
 * all (no identifier immediately follows `const `), a separate,
 * pre-existing limitation this scanner does not extend to. */
function scanBareConstDeclarators(strippedText, declaratorListStart, scanEnd) {
  const declarators = [];
  let depth = 0;
  let quote = null;
  let segmentStart = declaratorListStart;
  const pushSegment = (segmentEnd) => {
    const raw = strippedText.slice(segmentStart, segmentEnd);
    const leading = raw.length - raw.trimStart().length;
    const nameMatch = /^([A-Za-z_$][\w$]*)/.exec(raw.slice(leading));
    if (nameMatch) {
      declarators.push({
        name: nameMatch[1],
        offset: segmentStart + leading,
      });
    }
  };
  let i = declaratorListStart;
  for (; i < scanEnd; i += 1) {
    const char = strippedText[i];
    if (quote) {
      if (char === '\\') {
        i += 1; // skip the escaped character -- never its own quote/comma
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
    } else if (char === '(' || char === '[' || char === '{') {
      depth += 1;
    } else if (char === ')' || char === ']' || char === '}') {
      depth -= 1;
    } else if (char === ',' && depth === 0) {
      pushSegment(i);
      segmentStart = i + 1;
    } else if (char === ';' && depth === 0) {
      pushSegment(i);
      return declarators;
    }
  }
  pushSegment(i);
  return declarators;
}
/** Parses one `.mts` file's own top-level export declarations, re-export
 * edges, and import statements. `originalText` is used only for
 * suppression-comment text and self-reference scanning; every structural
 * match runs against `strippedText` (comments blanked out). */
function parseFile(absPath, originalText) {
  const { stripped: strippedText, literalBreaks } = scanSource(originalText);
  const declared = new Map();
  const reExports = [];
  const imports = [];
  // #3498: real declaration OFFSET(s) for EVERY top-level function/const/
  // class name in this file, exported or not -- see the bare-pattern
  // comment above. Populated alongside `declared` below; consulted only
  // when finalizing a no-`from` export-list item (after the full-file
  // loop below, not inline) to resolve its `declarationLine`.
  //
  // An array, not a single value (Copilot High-severity finding, post-
  // reduction review): a bare FUNCTION specifically can have multiple
  // TypeScript overload signature lines sharing one name (`function
  // helper(a: number): void; function helper(a: string): void; function
  // helper(a) { ... }`) -- every one of them mentions the name, so a
  // no-`from` item resolving to only the LAST such occurrence (a plain
  // overwrite) would still see the earlier overload lines as a false
  // self-reference, wrongly classifying a genuinely dead export as
  // `production`. `addDeclarationOffset` accumulates every introducing
  // occurrence per name instead of overwriting (harmless for
  // `const`/`class`, which can only ever contribute one declarator per
  // name -- duplicate top-level bindings are themselves a compile
  // error).
  //
  // OFFSETS, not lines (round-15 redesign, Codex/Copilot C1 findings):
  // excluding a whole physical LINE from `hasSelfReference` discarded any
  // genuine, unrelated usage sharing that line with a declaration
  // (`const helper = 1; register(helper);`) -- a verified regression
  // relative to pre-#3498 behavior, since the export statement's own
  // (correct) line is not the only thing that can share a line with real
  // code. Tracking the exact character offset of each declaration
  // identifier's own occurrence instead lets `hasSelfReference` exclude
  // only that one occurrence, never a sibling statement's genuine usage.
  const declarationOffsetsByLocalName = new Map();
  function addDeclarationOffset(name, offset) {
    const existing = declarationOffsetsByLocalName.get(name);
    if (existing) {
      if (!existing.includes(offset)) {
        existing.push(offset);
      }
    } else {
      declarationOffsetsByLocalName.set(name, [offset]);
    }
  }
  // #3498 (C1 finding, both the CodeRabbit delegate and the independent
  // subagent critique): a no-`from` export-list item can textually
  // PRECEDE the declaration it re-exports (valid via function hoisting),
  // and the SAME local name can be re-exported under two or more aliases
  // from separate items/statements anywhere in the file -- each such
  // mention is a re-export mechanism, never itself "wired into other
  // code". Finalizing `declared` entries for no-`from` items only AFTER
  // the whole file has been scanned (below) lets both maps be complete
  // first: `declarationOffsetsByLocalName` (regardless of textual order)
  // and this one, which accumulates EVERY no-`from` item's own identifier
  // OFFSET (round-15 redesign, not just its line) for a given local name
  // across the entire file.
  const noFromItemOffsetsByLocalName = new Map();
  const pendingNoFromItems = [];
  const claimedNoFromExposedNames = new Set();
  // One entry per statement line. A break inside a string or template
  // literal (U+2028, U+2029 or a lone carriage return) starts no line, since
  // the literal goes on past it, but it still counts toward `reportedLines`,
  // the number the audit reports for a line.
  const lineStarts = [0];
  const reportedLines = [1];
  let reportedLine = 1;
  for (let i = 0; i < strippedText.length; ) {
    const end = lineBreakEnd(strippedText, i);
    if (end === -1) {
      i += 1;
    } else {
      reportedLine += 1;
      if (!literalBreaks.has(i)) {
        lineStarts.push(end);
        reportedLines.push(reportedLine);
      }
      i = end;
    }
  }
  let lineIndex = 0;
  while (lineIndex < lineStarts.length) {
    const start = lineStarts[lineIndex];
    const end =
      lineIndex + 1 < lineStarts.length
        ? lineStarts[lineIndex + 1] - 1
        : strippedText.length;
    const line = strippedText.slice(start, end);
    if (
      TYPE_ONLY_STATEMENT_PATTERN.test(line) ||
      INTERFACE_DECL_PATTERN.test(line)
    ) {
      if (
        EXPORT_BRACE_PATTERN.test(line.replace(/^export\s+type\s*/, 'export '))
      ) {
        // `export type { ... } from '...';` -- consume and discard the
        // whole (possibly multi-line) list; a type-only re-export credits
        // nothing.
        const braceOffset = strippedText.indexOf('{', start);
        const closeIndex = findMatchingBrace(strippedText, braceOffset);
        lineIndex =
          closeIndex === -1
            ? lineIndex + 1
            : lineIndexAt(lineStarts, closeIndex);
      }
      lineIndex += 1;
      continue;
    }
    if (IMPORT_TYPE_ONLY_STATEMENT_PATTERN.test(line)) {
      const braceOffset = strippedText.indexOf('{', start);
      if (braceOffset !== -1 && braceOffset < end) {
        const closeIndex = findMatchingBrace(strippedText, braceOffset);
        lineIndex =
          closeIndex === -1
            ? lineIndex + 1
            : lineIndexAt(lineStarts, closeIndex);
      }
      lineIndex += 1;
      continue;
    }
    const functionMatch = FUNCTION_DECL_PATTERN.exec(line);
    const constMatch = !functionMatch && CONST_DECL_PATTERN.exec(line);
    const classMatch =
      !functionMatch && !constMatch && CLASS_DECL_PATTERN.exec(line);
    const declMatch = functionMatch ?? constMatch ?? classMatch;
    if (declMatch) {
      const name = declMatch[1];
      // The suppression comment may sit on the declaration's own line, or
      // (more practical for a multi-line signature, and consistent with
      // this repository's habit of a lone note right above a JSDoc-less
      // declaration) as a standalone comment on the line immediately
      // before it.
      const ownLineIgnoreMatch = IGNORE_EXPORT_PATTERN.exec(
        originalText.slice(start, end),
      );
      const precedingLineIgnoreMatch = ownLineIgnoreMatch
        ? null
        : (() => {
            if (lineIndex === 0) {
              return null;
            }
            const precedingStart = lineStarts[lineIndex - 1];
            const precedingEnd = start - 1;
            return IGNORE_EXPORT_PATTERN.exec(
              originalText.slice(precedingStart, precedingEnd),
            );
          })();
      const ignoreMatch = ownLineIgnoreMatch ?? precedingLineIgnoreMatch;
      // #3498 (round-15 redesign): the identifier's own absolute offset,
      // via the same suffix-length trick used at every other capture-
      // group-is-the-tail call site in this file (the capture group is
      // the LAST thing each of `FUNCTION_DECL_PATTERN`/
      // `CONST_DECL_PATTERN`/`CLASS_DECL_PATTERN` can match, so the match
      // always ends exactly where the identifier ends).
      const nameOffset = start + (declMatch[0].length - declMatch[1].length);
      declared.set(name, {
        line: reportedLines[lineIndex],
        suppressed: !!ignoreMatch,
        reason: (ignoreMatch?.[1] ?? '').trim(),
        localName: name,
        selfReferenceExcludeOffsets: [nameOffset],
      });
      // #3498 (proactive fix, same class as the bare-const findings
      // above): `export const a = 1, b = 2;` is a genuine direct export
      // of BOTH `a` and `b` -- `CONST_DECL_PATTERN` itself only captures
      // the FIRST identifier, so a SEPARATE no-`from` item re-exporting
      // `b` under an alias (`export { b as PublicB };`) would otherwise
      // never find `b`'s real declaration offset in
      // `declarationOffsetsByLocalName` and fall back to the export-list
      // item's own offset, letting this const statement's own un-excluded
      // mention of `b` register as a false self-reference -- the same
      // defect Copilot found for the BARE case, just on the EXPORTED
      // branch. Only `declarationOffsetsByLocalName` gets every
      // declarator here; `declared` above still resolves only the first
      // (a separate, pre-existing, unrelated gap: a LATER declarator's
      // own direct export entry is silently missing from the audit
      // entirely, not something the no-`from` mechanism this issue fixes
      // touches).
      if (constMatch) {
        const declaratorListStart =
          start + (constMatch[0].length - constMatch[1].length);
        const declarators = scanBareConstDeclarators(
          strippedText,
          declaratorListStart,
          end,
        );
        for (const declarator of declarators) {
          addDeclarationOffset(declarator.name, declarator.offset);
        }
      } else {
        addDeclarationOffset(name, nameOffset);
      }
      lineIndex += 1;
      continue;
    }
    // #3498: a bare (no `export` keyword) top-level function/const/class
    // declaration -- never added to `declared` itself (it is not exported
    // under this name), but its real line is recorded so a later no-`from`
    // `export { a [as b] };` list item re-exporting it can resolve the
    // TRUE declaration line instead of the export statement's own line.
    {
      const bareFunctionMatch = BARE_FUNCTION_DECL_PATTERN.exec(line);
      const bareConstMatch =
        !bareFunctionMatch && BARE_CONST_DECL_PATTERN.exec(line);
      const bareClassMatch =
        !bareFunctionMatch &&
        !bareConstMatch &&
        BARE_CLASS_DECL_PATTERN.exec(line);
      const bareMatch = bareFunctionMatch ?? bareConstMatch ?? bareClassMatch;
      if (bareMatch) {
        // #3498 (Copilot High-severity finding, post-reduction review):
        // a bare `const` statement can declare MULTIPLE comma-separated
        // bindings on one line (`const other = 1, helper = 2;`) --
        // resolve every declarator on this line, not just the first
        // (`BARE_CONST_DECL_PATTERN` itself only ever captures the
        // first identifier). Single-line only -- see
        // `scanBareConstDeclarators`'s own doc comment.
        const bareDeclarators = bareConstMatch
          ? scanBareConstDeclarators(
              strippedText,
              start + (bareConstMatch[0].length - bareConstMatch[1].length),
              end,
            )
          : [
              {
                name: bareMatch[1],
                offset: start + (bareMatch[0].length - bareMatch[1].length),
              },
            ];
        for (const declarator of bareDeclarators) {
          addDeclarationOffset(declarator.name, declarator.offset);
        }
      }
    }
    const barrelMatch = BARREL_STAR_PATTERN.exec(line);
    if (barrelMatch) {
      reExports.push({
        name: '*',
        sourceName: '*',
        targetFile: resolveSpecifier(absPath, barrelMatch[1]),
      });
      lineIndex += 1;
      continue;
    }
    if (EXPORT_BRACE_PATTERN.test(line)) {
      const braceOffset = strippedText.indexOf('{', start);
      const closeIndex = findMatchingBrace(strippedText, braceOffset);
      if (closeIndex === -1) {
        lineIndex += 1;
        continue;
      }
      // #3498 (Codex C1 finding, round 18; known limitation, NOT fixed):
      // once this brace list is consumed, `lineIndex` below advances
      // PAST the closing brace's own physical line unconditionally --
      // any FURTHER statement crammed onto that SAME line, after the
      // list's own terminating `;` (`export { helper as Public };
      // const helper = 1;`), is never scanned at all, so a bare
      // declaration written there is never added to
      // `declarationOffsetsByLocalName`. This is unchanged from this
      // branch's very first commit (`b05b5cf05`) -- the loop has always
      // advanced past a consumed construct this way -- but the ORIGINAL
      // whole-LINE self-reference exclusion masked it by coincidence
      // (excluding the export item's own line also excluded the
      // trailing declaration sharing it, purely because they shared a
      // line number, not because the declaration was ever found). The
      // offset redesign's finer exclusion granularity exposes this
      // pre-existing loop-SCANNING gap -- a different mechanism from,
      // though the same general category (a redesign-revealed,
      // previously-masked pre-existing limitation) as, the shadowing-
      // parameter TEXT-MATCH limitation documented on `hasSelfReference`
      // below. Verified this is specifically about a TRAILING statement
      // sharing the closing brace's own physical line, not about
      // declaration-after-export ordering in general: moving the
      // declaration to its own separate line (valid via hoisting) is
      // already handled correctly. A real fix needs a statement-level
      // cursor into the current line's remaining text, not just a
      // bounded lookahead regex -- a bigger structural change than this
      // line-oriented parser's design accommodates safely right now;
      // deferred as a follow-up rather than risking a hasty rewrite of
      // the core scanning loop under review pressure.
      const items = parseBracedItems(
        originalText,
        strippedText,
        braceOffset + 1,
        closeIndex,
      );
      const afterBrace = strippedText.slice(closeIndex + 1, closeIndex + 200);
      const fromMatch = FROM_CLAUSE_AFTER_BRACE_PATTERN.exec(afterBrace);
      if (fromMatch) {
        const targetFile = resolveSpecifier(absPath, fromMatch[1]);
        for (const item of items) {
          if (item.isType) {
            continue;
          }
          reExports.push({
            name: item.alias ?? item.name,
            sourceName: item.name,
            targetFile,
          });
        }
      } else {
        for (const item of items) {
          if (item.isType) {
            continue;
          }
          // No `from` clause: this re-exports an already-declared local
          // binding, so the key a consumer's import must match is the
          // EXPOSED name (the `as` alias when present), not the local
          // binding `item.name` identifies -- but self-reference
          // detection still needs `item.name` (`localName` below), since
          // this file's OTHER code reads the local binding, never the
          // alias.
          //
          // #3498: do NOT finalize into `declared` here -- defer to the
          // pending-item finalization after the full-file loop below, so
          // both `declarationOffsetsByLocalName` (which may not have seen
          // `item.name`'s declaration yet if it is textually declared
          // LATER, e.g. via function hoisting) and
          // `noFromItemOffsetsByLocalName` (which accumulates every
          // no-`from` item mentioning this local name anywhere in the
          // file, including sibling aliases split across lines) are
          // complete by the time this item's exclude-offsets are
          // computed.
          const exposedName = item.alias ?? item.name;
          let offsetSet = noFromItemOffsetsByLocalName.get(item.name);
          if (!offsetSet) {
            offsetSet = new Set();
            noFromItemOffsetsByLocalName.set(item.name, offsetSet);
          }
          offsetSet.add(item.offset);
          // #3498 (Codex C1 findings, rounds 16-17): an alias can ALSO
          // textually mention `name` -- a REDUNDANT self-alias
          // (`export { helper as helper };`, one match at the alias's
          // own start) or `name` appearing as a whole word somewhere
          // inside a longer alias identifier (`export { helper as
          // $helper };`, one match one character in, right after the
          // non-word `$`) -- exclude every such occurrence found by
          // `aliasNameOffsets` (see `BracedItem`'s own doc comment for
          // why a naive "alias's own start offset" guess is wrong).
          for (const aliasNameOffset of item.aliasNameOffsets) {
            offsetSet.add(aliasNameOffset);
          }
          if (
            !declared.has(exposedName) &&
            !claimedNoFromExposedNames.has(exposedName)
          ) {
            claimedNoFromExposedNames.add(exposedName);
            pendingNoFromItems.push({
              exposedName,
              localName: item.name,
              itemLine: item.line,
              itemOffset: item.offset,
              suppressed: item.suppressed,
              reason: item.reason,
            });
          }
        }
      }
      lineIndex = lineIndexAt(lineStarts, closeIndex);
      lineIndex += 1;
      continue;
    }
    const namespaceMatch = IMPORT_NAMESPACE_PATTERN.exec(line);
    if (namespaceMatch) {
      imports.push({
        name: '*',
        targetFile: resolveSpecifier(absPath, namespaceMatch[1]),
        importerFile: absPath,
      });
      lineIndex += 1;
      continue;
    }
    if (IMPORT_BRACE_PATTERN.test(line)) {
      const braceOffset = strippedText.indexOf('{', start);
      const closeIndex = findMatchingBrace(strippedText, braceOffset);
      if (closeIndex === -1) {
        lineIndex += 1;
        continue;
      }
      const items = parseBracedItems(
        originalText,
        strippedText,
        braceOffset + 1,
        closeIndex,
      );
      const afterBrace = strippedText.slice(closeIndex + 1, closeIndex + 200);
      const fromMatch = IMPORT_FROM_AFTER_BRACE_PATTERN.exec(afterBrace);
      if (fromMatch && RELATIVE_SPECIFIER_PATTERN.test(fromMatch[1])) {
        const targetFile = resolveSpecifier(absPath, fromMatch[1]);
        for (const item of items) {
          if (item.isType) {
            continue;
          }
          imports.push({ name: item.name, targetFile, importerFile: absPath });
        }
      }
      lineIndex = lineIndexAt(lineStarts, closeIndex);
      lineIndex += 1;
      continue;
    }
    lineIndex += 1;
  }
  // #3498: finalize every deferred no-`from` export-list item now that the
  // whole file has been scanned -- see the pending-item comment above for
  // why this must happen after the loop, not inline.
  for (const pending of pendingNoFromItems) {
    const realOffsets = declarationOffsetsByLocalName.get(pending.localName);
    const line =
      realOffsets && realOffsets.length > 0
        ? lineNumberAt(strippedText, realOffsets[0])
        : pending.itemLine;
    const excludeOffsets = new Set();
    if (realOffsets) {
      for (const realOffset of realOffsets) {
        excludeOffsets.add(realOffset);
      }
    }
    for (const itemOffset of noFromItemOffsetsByLocalName.get(
      pending.localName,
    ) ?? []) {
      excludeOffsets.add(itemOffset);
    }
    declared.set(pending.exposedName, {
      line,
      suppressed: pending.suppressed,
      reason: pending.reason,
      localName: pending.localName,
      selfReferenceExcludeOffsets: [...excludeOffsets],
    });
  }
  return { declared, reExports, imports };
}
function toPosixRelative(root, absPath) {
  return relative(root, absPath).split(sep).join('/');
}
/** Whether `name` (as a whole word) appears anywhere in `strippedText`
 * OTHER than at one of `excludeOffsets` -- i.e. the export is wired into
 * its own declaring file's other code, not merely declared (and, for a
 * no-`from` export-list item, not merely re-exported by name). Most
 * callers pass a single-element array (the declaration identifier's own
 * offset); a no-`from` `export { a [as b] };` list item passes both the
 * real declaration's offset AND the export-list item's own identifier
 * offset, since re-exporting a name necessarily mentions it a second
 * time in a SEPARATE statement, which is not itself "wired into other
 * code" either (#3498).
 *
 * **Offsets, not lines (round-15 redesign, Codex/Copilot C1 findings).**
 * An earlier revision excluded a whole PHYSICAL LINE per declaration/
 * item instead of one exact character offset. That discarded any
 * genuine, unrelated usage sharing that line with a declaration or
 * export-list item -- `const helper = 1; register(helper);` or
 * `export { helper }; helper();` both silently misclassified a
 * genuinely used export as `unused`, a verified regression relative to
 * pre-#3498 behavior (reproduced against the pre-#3498 commit: those
 * exact fixtures correctly read `production` there, for the wrong
 * reason -- the OLD code's own declarationLine bug left the real
 * declaration line un-excluded too, so ITS OWN mention masked whether the
 * real usage was ever separately detected). Matching each occurrence's
 * absolute character offset instead of its line number closes this
 * whole class at once: only the exact declaration/item occurrence is
 * excluded, never a sibling statement that happens to share its line.
 *
 * **Known false-POSITIVE risk (C1 critique, #3478 review; heading
 * corrected -- the effect below is a false positive, a dead export
 * wrongly read as used, not a false negative)**: this is a whole-file
 * text match, not a scope-aware reference check, so it can still be
 * fooled into reporting a self-reference that is not really one -- an
 * unrelated local variable/parameter that happens to share the export's
 * name elsewhere in the same file, or the name appearing only inside a
 * string literal (this function's `strippedText` input has comments
 * blanked out, but string contents are left intact). A false positive
 * here means a genuinely dead export is wrongly classified `production`
 * and never surfaced -- accepted as a limitation of the regex/line-based
 * design this audit deliberately uses (see the module header), not
 * something a full scope-aware fix belongs in this issue's scope.
 *
 * **Same limitation, a narrower sub-case (Codex C1 finding, round-15
 * redesign)**: a function's own PARAMETER sharing the exact same name as
 * the function itself (`export function helper(helper: unknown): void
 * {}`) is this exact limitation -- the parameter is an unrelated,
 * shadowing local binding, not a use of the exported `helper`. Verified
 * this predates the offset redesign: the same shape with the parameter
 * on a DIFFERENT physical line from the function's own declaration
 * (`export function helper(\n  helper: unknown\n): void {}`) already
 * misclassified as `production` before this redesign too, since the
 * OLD whole-LINE exclusion only ever covered the declaration's own
 * first line, never a later signature line. The offset redesign applies
 * this same, pre-existing limitation UNIFORMLY (including the same-line
 * sub-case, previously masked there only by incidental over-exclusion,
 * never by any deliberate distinction from a genuine same-line usage)
 * instead of inconsistently. Deliberately not specially handled:
 * excluding a whole parameter-list RANGE to close this narrow sub-case
 * would reintroduce the same class of over-exclusion this redesign
 * removed, at a smaller radius -- a default parameter value can
 * genuinely reference the exported name (`function factory(cb =
 * helper) {}`), which a range exclusion would then wrongly swallow too.
 * Between the two error directions, the offset redesign accepts the
 * narrower, rarer false positive (shadowing-parameter code masked as
 * used) over the broader false negative it replaces (any genuine
 * same-line usage silently discarded).
 *
 * **Known limitation, deferred to a follow-up issue (#3498 scope note,
 * post-merge review)**: the fix above resolves `declarationLine`
 * correctly only when the no-`from` list item's local name comes from a
 * bare or exported top-level `function`/`const`/`class` declaration --
 * `declarationOffsetsByLocalName` is populated by two scans, both
 * feeding `addDeclarationOffset` directly rather than reading `declared`:
 * the EXPORTED-declaration scan (which also creates that name's own
 * `declared` entry) and the BARE-declaration scan (a name with no
 * `export` keyword of its own, so it is never added to `declared` at
 * all -- only a later no-`from` list item re-exports it). A local name
 * introduced instead by an `import` (named, default, namespace, or any
 * combined form) still falls back to the export statement's own item
 * offset, the same pre-#3498 mismatch this issue fixed for the declared
 * case, since an import statement feeds neither scan. This was found
 * and fixed on this issue's own PR during E-phase review, but reverted
 * before merge as a genuine scope expansion beyond this issue's own
 * repro and acceptance criteria (which cover only a declared, not
 * imported, local name) -- deliberately left for a narrower follow-up
 * issue instead of folding an open-ended import-syntax surface into
 * this fix. Destructuring declarators (`const { a, b } = obj;`) stay a
 * separate, documented, out-of-scope limitation for the same reason --
 * see `scanBareConstDeclarators`'s own doc comment. */
function hasSelfReference(strippedText, name, excludeOffsets) {
  const wordPattern = new RegExp(`\\b${name}\\b`, 'g');
  const excludeSet = new Set(excludeOffsets);
  for (const match of strippedText.matchAll(wordPattern)) {
    const index = match.index ?? 0;
    if (!excludeSet.has(index)) {
      return true;
    }
  }
  return false;
}
/**
 * Runs the full dead-export audit against a directory tree that contains
 * `src/scripts`, `src/bin`, and `tests` (an actual checkout, or a fixture
 * tree built for a test). Pure filesystem read, no network or git calls.
 */
export function collectDeadExportAuditResult(root) {
  const productionFiles = [
    ...listMtsFilesRecursive(join(root, 'src', 'scripts')),
    ...listMtsFilesRecursive(join(root, 'src', 'bin')),
  ];
  const testFiles = listMtsFilesRecursive(join(root, 'tests'));
  const allFiles = [...productionFiles, ...testFiles];
  const productionFileSet = new Set(productionFiles);
  const parsedByFile = new Map();
  const textByFile = new Map();
  for (const file of allFiles) {
    const text = readFileSync(file, 'utf8');
    textByFile.set(file, text);
    parsedByFile.set(file, parseFile(file, text));
  }
  /** Resolves (file, name) to the file that actually DECLARES the export
   * reached by following `*`/named re-export edges to any depth (with a
   * cycle guard), AND the name it is declared under there -- which can
   * differ from the `name` this function was called with when an `as`
   * alias renamed it partway along the chain (crediting an importer under
   * the WRONG name is a distinct bug from losing the alias outright: the
   * importer's own requested name never matches the origin file's
   * `declared` key, so the credit silently misses even once the edge
   * itself resolves -- #3478 review). Returns `null` when unresolvable
   * (dangling specifier, or a re-export chain that never reaches a real
   * declaration). */
  function resolveDeclaringFile(file, name, visited) {
    const parsed = parsedByFile.get(file);
    if (!parsed) {
      return null;
    }
    if (parsed.declared.has(name)) {
      return { file, name };
    }
    const key = `${file}\u0000${name}`;
    if (visited.has(key)) {
      return null;
    }
    visited.add(key);
    for (const edge of parsed.reExports) {
      if (edge.name !== name && edge.name !== '*') {
        continue;
      }
      // A barrel (`edge.name === '*'`) always forwards the SAME name the
      // caller asked for -- there is no fixed source identifier. A named
      // edge may have renamed the export via `as`, so `sourceName` (not
      // this file's own exposed `edge.name`) is what `targetFile` itself
      // declares or re-exports it under.
      const lookupName = edge.name === '*' ? name : edge.sourceName;
      const resolved = resolveDeclaringFile(
        edge.targetFile,
        lookupName,
        visited,
      );
      if (resolved) {
        return resolved;
      }
    }
    return null;
  }
  /** Every name reachable by importing `file`'s own module namespace,
   * mapped to the file that actually declares it AND the name it is
   * declared under there (which can differ from the reachable/exposed key
   * when an `as` alias renamed it along the way -- the same
   * name-vs-file distinction `resolveDeclaringFile` returns, and for the
   * same reason: crediting under the exposed name here would key the
   * credit under a name the declaring file's own `declared` map never
   * uses, losing it silently, exactly as the direct-import path did
   * before `resolveDeclaringFile` started returning the resolved name
   * -- #3478 review, namespace-import path) -- `file`'s own direct
   * declarations, plus (recursively, with a cycle guard on `file` itself)
   * every name reachable through a `*` barrel or named re-export edge.
   * Used for a namespace import (`import * as x from './file.mts'`),
   * which reaches every one of `file`'s re-exports transitively, not just
   * its own direct declarations -- a barrel re-exporting another barrel
   * (`export * from './b.mts'` in a file with no declarations of its
   * own) must still credit `b.mts`'s own declarations. */
  function collectAllReachableExports(file, visitedFiles) {
    const result = new Map();
    if (visitedFiles.has(file)) {
      return result;
    }
    visitedFiles.add(file);
    const parsed = parsedByFile.get(file);
    if (!parsed) {
      return result;
    }
    for (const name of parsed.declared.keys()) {
      result.set(name, { file, name });
    }
    for (const edge of parsed.reExports) {
      if (edge.name === '*') {
        for (const [name, declaration] of collectAllReachableExports(
          edge.targetFile,
          visitedFiles,
        )) {
          if (!result.has(name)) {
            result.set(name, declaration);
          }
        }
        continue;
      }
      if (result.has(edge.name)) {
        continue;
      }
      // `edge.sourceName`, not `edge.name`: `targetFile` declares (or
      // re-exports) the export under its ORIGIN identifier, which may
      // differ from the alias this file exposes it as.
      const resolved = resolveDeclaringFile(
        edge.targetFile,
        edge.sourceName,
        new Set(),
      );
      if (resolved) {
        result.set(edge.name, resolved);
      }
    }
    return result;
  }
  // (declaringFile, name) -> Set(importerFile), crediting a re-export
  // chain's importer back to the file that actually declares the export.
  const importersByExport = new Map();
  function creditImporter(declaringFile, name, importer) {
    const key = `${declaringFile}\u0000${name}`;
    let set = importersByExport.get(key);
    if (!set) {
      set = new Set();
      importersByExport.set(key, set);
    }
    set.add(importer);
  }
  for (const file of allFiles) {
    const parsed = parsedByFile.get(file);
    if (!parsed) {
      continue;
    }
    for (const rawImport of parsed.imports) {
      if (rawImport.name === '*') {
        // A namespace import reaches every name the target module (or its
        // own re-export chain, transitively -- see
        // `collectAllReachableExports`) ultimately declares. Credit the
        // resolved declaration's own name, not the map's exposed-name key
        // -- an aliased chain makes the two differ (see
        // `collectAllReachableExports`'s doc comment).
        for (const [, declaration] of collectAllReachableExports(
          rawImport.targetFile,
          new Set(),
        )) {
          creditImporter(
            declaration.file,
            declaration.name,
            rawImport.importerFile,
          );
        }
        continue;
      }
      // Credit the RESOLVED origin name (`resolved.name`), not
      // `rawImport.name` (what this importer wrote) -- an aliased
      // re-export chain makes the two differ, and crediting the
      // requested name would key this credit under a name the
      // declaring file's own `declared` map never uses, silently
      // losing the credit (#3478 review).
      const resolved = resolveDeclaringFile(
        rawImport.targetFile,
        rawImport.name,
        new Set(),
      );
      if (resolved) {
        creditImporter(resolved.file, resolved.name, rawImport.importerFile);
      }
    }
  }
  const all = [];
  for (const file of productionFiles) {
    const parsed = parsedByFile.get(file);
    if (!parsed) {
      continue;
    }
    const strippedText = blankOutComments(textByFile.get(file) ?? '');
    for (const [name, info] of parsed.declared) {
      const key = `${file}\u0000${name}`;
      const importers = [...(importersByExport.get(key) ?? [])].filter(
        (importer) => importer !== file,
      );
      // `info.localName`, not `name` (the map key): a no-`from`
      // `export { a as b };` list item keys `declared` by the EXPOSED
      // name `b` (what an importer must match), but this file's own
      // other code -- what self-reference detection scans for -- still
      // reads the local binding `a`.
      const selfReferenced = hasSelfReference(
        strippedText,
        info.localName,
        info.selfReferenceExcludeOffsets,
      );
      // Every importer is drawn from `allFiles` (productionFiles ++
      // testFiles, a partition), so "not every importer is a test file"
      // and "at least one importer is a production file" are the same
      // condition -- there is no fourth, "mixed but no production
      // importer" case to handle.
      let category;
      if (
        selfReferenced ||
        importers.some((importer) => productionFileSet.has(importer))
      ) {
        category = 'production';
      } else if (importers.length > 0) {
        category = 'test-only';
      } else {
        category = 'unused';
      }
      all.push({
        name,
        file: toPosixRelative(root, file),
        line: info.line,
        category,
        suppressed: info.suppressed,
        suppressionReason: info.reason,
      });
    }
  }
  all.sort(
    (a, b) => a.file.localeCompare(b.file) || a.name.localeCompare(b.name),
  );
  const findings = all.filter(
    (entry) => !entry.suppressed && entry.category !== 'production',
  );
  return { all, findings };
}
function renderFindingsTable(findings) {
  const header = ['export', 'declaring file', 'category'];
  const rows = findings.map((f) => [f.name, `${f.file}:${f.line}`, f.category]);
  const widths = header.map((title, columnIndex) =>
    Math.max(title.length, ...rows.map((row) => row[columnIndex].length)),
  );
  const renderRow = (cells) =>
    cells.map((cell, index) => cell.padEnd(widths[index])).join('  ');
  return [
    renderRow(header),
    renderRow(widths.map((w) => '-'.repeat(w))),
    ...rows.map(renderRow),
  ].join('\n');
}
if (import.meta.main) {
  const args = new Set(process.argv.slice(2));
  if (!args.has('--check')) {
    console.error('usage: node scripts/audit-dead-exports.mjs --check');
    process.exit(2);
  }
  const root = process.cwd();
  const { findings } = collectDeadExportAuditResult(root);
  if (findings.length > 0) {
    console.error(
      'audit-dead-exports: production export(s) covered only by their own test file, or with no caller at all:',
    );
    console.error('');
    console.error(renderFindingsTable(findings));
    console.error(
      '\nFix by wiring the export into real production code, removing it, or ' +
        'suppressing it with a `// audit:ignore-dead-export: <reason>` comment ' +
        'on its declaration line.',
    );
    process.exit(1);
  }
  console.log(
    'audit-dead-exports: no unsuppressed test-only or unused exports found.',
  );
}
