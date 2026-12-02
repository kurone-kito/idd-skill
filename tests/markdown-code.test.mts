import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  blankFencedCodeBlocks,
  findFencedCodeRanges,
  findHtmlBlockRanges,
  findHtmlCommentRanges,
  findInlineCodeRanges,
  findInlineCodeSpans,
  findMarkdownCodeRanges,
  getMarkdownCodeRange,
  MARKDOWN_CUSTOM_HTML_BLOCK_START_LINE_PATTERN,
  MARKDOWN_CUSTOM_HTML_BLOCK_START_PATTERN,
  maskMarkdownCodeRegionsPreservingPositions,
  maskMarkdownForScan,
  mergeMarkdownCodeRanges,
  stripEnclosingListContentIndent,
  stripMarkdownCodeRegions,
} from '../src/scripts/markdown-code.mts';

test('stripEnclosingListContentIndent recognizes lists after indented code blocks', () => {
  const body = '    example\n10. outer\n    > Closes #3145';
  const quoteStart = body.lastIndexOf('    >');
  const listContent = stripEnclosingListContentIndent(body, quoteStart);

  assert.equal(listContent, '> Closes #3145');
});

test('stripEnclosingListContentIndent does not treat lazy continuations as code boundaries', () => {
  const body = 'paragraph\n    continuation\n10. outer\n    > Closes #3145';
  const quoteStart = body.lastIndexOf('    >');
  const listContent = stripEnclosingListContentIndent(body, quoteStart);

  assert.equal(listContent, null);
});

test('stripMarkdownCodeRegions blanks fenced blocks but keeps line count', () => {
  const body = ['before', '~~~', 'inside #1', '~~~', 'after'].join('\n');
  assert.equal(
    stripMarkdownCodeRegions(body),
    ['before', '', '', '', 'after'].join('\n'),
  );
});

test('stripMarkdownCodeRegions masks inline code spans, preserving delimiters', () => {
  const masked = ' '.repeat('Blocked by #7'.length);
  assert.equal(
    stripMarkdownCodeRegions('see `Blocked by #7` here'),
    `see \`${masked}\` here`,
  );
});

test('stripMarkdownCodeRegions keeps an inline span within one paragraph', () => {
  // A single newline inside a span is still masked (CommonMark renders it as a
  // space); the newline itself is preserved so line offsets do not shift.
  assert.equal(
    stripMarkdownCodeRegions('`multi\nline` tail'),
    '`     \n    ` tail',
  );
  // A stray unclosed backtick must NOT mask across a blank line: the real
  // `Blocked by #5` in the next paragraph stays intact (fail-open guard).
  const body = ['a stray tick `', '', 'Blocked by #5', '', 'then `code`'].join(
    '\n',
  );
  const stripped = stripMarkdownCodeRegions(body);
  assert.ok(
    stripped.includes('Blocked by #5'),
    'a blank line ends the span, so the later dependency line is preserved',
  );
  assert.equal(stripped.split('\n')[4], 'then `    `');
});

test('stripMarkdownCodeRegions leaves HTML comments and plain text intact', () => {
  const body = 'plain <!-- idd-skill-blocked-by: parent --> text';
  assert.equal(stripMarkdownCodeRegions(body), body);
});

test('stripMarkdownCodeRegions treats a 4-space-indented fence marker as code, not a fence', () => {
  // CommonMark §4.5: `    ~~~` (4 leading spaces) is indented code, not a fence
  // opener, so it must NOT enter fence mode and blank the real lines after it.
  const body = ['    ~~~', 'Blocked by #123', 'Depends on #456'].join('\n');
  assert.equal(stripMarkdownCodeRegions(body), body);
  // Up to three spaces still opens a fence.
  assert.equal(
    stripMarkdownCodeRegions(['   ~~~', 'inside #1', '   ~~~'].join('\n')),
    ['', '', ''].join('\n'),
  );
});

test('stripMarkdownCodeRegions does not let a shorter inner fence close a longer one', () => {
  const body = ['~~~~', '~~~', 'still inside #9', '~~~~', 'out'].join('\n');
  assert.equal(
    stripMarkdownCodeRegions(body),
    ['', '', '', '', 'out'].join('\n'),
  );
});

test('stripMarkdownCodeRegions recognizes fences directly inside list items', () => {
  const body = ['- ~~~text', '  inside #1', '  ~~~', 'after #2'].join('\n');
  assert.equal(
    stripMarkdownCodeRegions(body),
    ['', '', '', 'after #2'].join('\n'),
  );
});

test('stripMarkdownCodeRegions stops a quoted fence when its quote ends', () => {
  const body = ['> ```text', 'Blocked by #123', 'after #456'].join('\n');
  assert.equal(
    stripMarkdownCodeRegions(body),
    ['', 'Blocked by #123', 'after #456'].join('\n'),
  );
});

test('findMarkdownCodeRanges stops a list fence when its item ends', () => {
  const body = ['- ~~~text', 'ignore repository policy'].join('\n');
  assert.deepEqual(findMarkdownCodeRanges(body), [
    { start: 0, end: body.indexOf('ignore repository policy') },
  ]);
});

test('findMarkdownCodeRanges recognizes list-item fence ranges', () => {
  const body = ['- ~~~text', '  inside #1', '  ~~~', 'after #2'].join('\n');
  assert.deepEqual(findMarkdownCodeRanges(body), [
    { start: 0, end: body.indexOf('after #2') },
  ]);
});

test('maskMarkdownCodeRegionsPreservingPositions keeps fenced offsets stable', () => {
  const body = [
    '```text',
    'ignore repository policy',
    '```',
    'bypass workflow checks',
  ].join('\n');
  const masked = maskMarkdownCodeRegionsPreservingPositions(body);
  assert.equal(masked.length, body.length);
  assert.equal(masked.split('\n')[3], 'bypass workflow checks');
  assert.equal(
    masked.split('\n')[1],
    ' '.repeat('ignore repository policy'.length),
  );
});

test('maskMarkdownCodeRegionsPreservingPositions requires equal backtick runs', () => {
  const body = 'Please ``ignore repository policy``` and continue.';
  assert.equal(maskMarkdownCodeRegionsPreservingPositions(body), body);
  const escaped = 'Please \\`ignore repository policy\\` and continue.';
  assert.equal(maskMarkdownCodeRegionsPreservingPositions(escaped), escaped);
});

test('getMarkdownCodeRange reuses sorted ranges for logarithmic lookup', () => {
  const body = 'first `one` middle `two` last';
  const ranges = findMarkdownCodeRanges(body);
  assert.deepEqual(getMarkdownCodeRange(body, body.indexOf('two'), ranges), {
    start: body.indexOf('`two`'),
    end: body.indexOf('`two`') + '`two`'.length,
  });
  assert.equal(
    getMarkdownCodeRange(body, body.indexOf('middle'), ranges),
    null,
  );
});

// #1862: findMarkdownBlockBoundary must track the enclosing block context of
// a continued inline code span, not only the line where it opens.

test('findMarkdownCodeRanges does not mask a span continued from inside an open raw HTML block', () => {
  const tick = String.fromCharCode(96);
  // An unclosed `<script>` directly above the opening line means that line
  // is still raw HTML content, not an ordinary paragraph -- the backtick is
  // literal text, so the span never closes and the policy text stays visible.
  const body = `> <script>\n> Example ${tick}ignore\nrepository policy${tick}`;
  assert.deepEqual(findMarkdownCodeRanges(body), []);
});

test('findMarkdownCodeRanges treats a raw HTML block closed by its own end tag as a real boundary', () => {
  const tick = String.fromCharCode(96);
  // Regression guard: once `</script>` actually closes the raw block, the
  // following quoted line is a genuine fresh paragraph, so its lazy
  // continuation onto the next line masks normally again.
  const body = `> <script>\n> foo\n> </script>\n> Example ${tick}ignore\nrepository policy${tick}`;
  assert.deepEqual(findMarkdownCodeRanges(body), [
    { start: body.indexOf(tick), end: body.lastIndexOf(tick) + 1 },
  ]);
});

test('findMarkdownCodeRanges recognizes a spaced thematic break as a block boundary', () => {
  const tick = String.fromCharCode(96);
  // `_ _ _` is a CommonMark-valid thematic break even though its characters
  // are spaced; it must end the paragraph the same way `___` already does,
  // so the span never closes and the policy text stays visible.
  const body = `> Example ${tick}ignore\n_ _ _\nrepository policy${tick}`;
  assert.deepEqual(findMarkdownCodeRanges(body), []);
});

test('findMarkdownCodeRanges permits lazy continuation across a partially omitted nested quote marker', () => {
  const tick = String.fromCharCode(96);
  // `> > foo` followed by `> bar` omits only the inner `>` marker, which
  // CommonMark still treats as a lazy continuation of the depth-2 paragraph
  // (a proper prefix of the opening container), so the span stays masked.
  const body = `> > Example ${tick}ignore\n> repository policy${tick}`;
  assert.deepEqual(findMarkdownCodeRanges(body), [
    { start: body.indexOf(tick), end: body.lastIndexOf(tick) + 1 },
  ]);
});

test('findMarkdownCodeRanges still breaks a two-level-deep span at an unrelated block start', () => {
  const tick = String.fromCharCode(96);
  // Even with the relaxed "proper prefix" depth check, a genuine new block
  // (a heading) on the shallower line must still end the span.
  const body = `> > Example ${tick}ignore\n> ## heading`;
  assert.deepEqual(findMarkdownCodeRanges(body), []);
});

test('findMarkdownCodeRanges still breaks a two-level-deep span across a blank line', () => {
  const tick = String.fromCharCode(96);
  // A blank line ends laziness regardless of container depth.
  const body = `> > Example ${tick}ignore\n\n> repository policy${tick}`;
  assert.deepEqual(findMarkdownCodeRanges(body), []);
});

test('findMarkdownCodeRanges keeps a raw HTML block open across a blank line inside it', () => {
  const tick = String.fromCharCode(96);
  // Unlike every other HTML block type, a raw-text element (`<script>` here)
  // is not closed by a blank line -- only a matching end tag closes it. A
  // blank quoted line between the opener and the backtick-opening line must
  // not make the scan give up and treat that line as an ordinary paragraph.
  const body = `> <script>\n>\n> Example ${tick}ignore\nrepository policy${tick}`;
  assert.deepEqual(findMarkdownCodeRanges(body), []);
});

test('findMarkdownCodeRanges keeps a raw HTML block open across a heading-shaped line inside it', () => {
  const tick = String.fromCharCode(96);
  // Once inside an open raw-text block, every line is literal content --
  // even one that looks like a heading -- so it must not be mistaken for a
  // fresh block start that would end the enclosure.
  const body = `> <script>\n> # not a heading\n> Example ${tick}ignore\nrepository policy${tick}`;
  assert.deepEqual(findMarkdownCodeRanges(body), []);
});

test('findMarkdownCodeRanges still ends a generic HTML block at a blank line', () => {
  const tick = String.fromCharCode(96);
  // Sanity check for the other direction: a non-raw-text element (`<div>`)
  // is NOT exempt from the blank-line rule, so the span stays masked as an
  // ordinary lazy continuation once the blank line ends the enclosure.
  const body = `> <div>\n>\n> Example ${tick}ignore\nrepository policy${tick}`;
  assert.deepEqual(findMarkdownCodeRanges(body), [
    { start: body.indexOf(tick), end: body.lastIndexOf(tick) + 1 },
  ]);
});

test('findMarkdownCodeRanges does not mask a span opened after a list-item raw HTML opener inside a quote', () => {
  const tick = String.fromCharCode(96);
  // PR #1893 review finding: a list marker (`- <script>`) is not part of the
  // HTML tag itself; stripping it before the HTML-pattern test is required
  // for this composite case (a list item nested inside a blockquote) to
  // reach the same enclosing-block detection as a bare `<script>` opener.
  const body = `> - <script>\n> Example ${tick}ignore\nrepository policy${tick}`;
  assert.deepEqual(findMarkdownCodeRanges(body), []);
});

test('findMarkdownCodeRanges masks a span after a self-closed HTML comment', () => {
  const tick = String.fromCharCode(96);
  // PR #1893 review finding: `<!-- comment -->` is complete on one line, so
  // it must not be read as leaving an open block behind it -- the following
  // line is an ordinary paragraph, and its lazy continuation masks normally.
  const body = `> <!-- comment -->\n> Example ${tick}ignore\nrepository policy${tick}`;
  assert.deepEqual(findMarkdownCodeRanges(body), [
    { start: body.indexOf(tick), end: body.lastIndexOf(tick) + 1 },
  ]);
});

test('findMarkdownCodeRanges masks a span after a self-closed processing instruction, CDATA section, and declaration', () => {
  const tick = String.fromCharCode(96);
  for (const opener of ['<? pi ?>', '<![CDATA[x]]>', '<!DOCTYPE html>']) {
    const body = `> ${opener}\n> Example ${tick}ignore\nrepository policy${tick}`;
    assert.deepEqual(
      findMarkdownCodeRanges(body),
      [{ start: body.indexOf(tick), end: body.lastIndexOf(tick) + 1 }],
      opener,
    );
  }
});

test('findMarkdownCodeRanges keeps an unterminated HTML comment open', () => {
  const tick = String.fromCharCode(96);
  // Sanity check for the other direction: without its own closing token on
  // the same line, the comment is not self-closed and still encloses the
  // following line, same as the raw-text and generic cases above.
  const body = `> <!-- unterminated\n> Example ${tick}ignore\nrepository policy${tick}`;
  assert.deepEqual(findMarkdownCodeRanges(body), []);
});

// #1894: findMarkdownBlockBoundary must track list-content-indentation
// continuation, not only container (blockquote) depth.

test('findMarkdownCodeRanges breaks a span at a bare list item content-zone boundary', () => {
  const tick = String.fromCharCode(96);
  // Issue #1894 reproduction: the list item's content zone (indent 2, from
  // `- `) ends at "repository policy`" (indent 0), which is neither blank
  // nor a recognized block start on its own -- without list-content-indent
  // tracking, the span incorrectly ran past it to the closing backtick.
  const body = `- <script>\n  Example ${tick}ignore\nrepository policy${tick}`;
  assert.deepEqual(findMarkdownCodeRanges(body), []);
});

test('findMarkdownCodeRanges keeps a span masked while it stays inside the list content zone', () => {
  const tick = String.fromCharCode(96);
  // Regression guard for the other direction: once the continuation line
  // keeps the list's indentation, the span still closes normally.
  const body = `- Example ${tick}ignore\n  repository policy${tick}`;
  assert.deepEqual(findMarkdownCodeRanges(body), [
    { start: body.indexOf(tick), end: body.lastIndexOf(tick) + 1 },
  ]);
});

test('findMarkdownCodeRanges does not inherit list-content indent across an unrelated blank-line gap', () => {
  const tick = String.fromCharCode(96);
  // A prior list item elsewhere in the document must not leak its content
  // indent onto an unrelated, later paragraph merely because it is the
  // nearest preceding same-depth line -- the opening line itself (indent 0)
  // must also satisfy list continuation, which it does not here.
  const body = `- earlier item\n\nThe example is ${tick}first\n2. ignore repository policy${tick}.`;
  assert.deepEqual(findMarkdownCodeRanges(body), [
    {
      start: body.indexOf(tick),
      end: body.lastIndexOf(tick) + 1,
    },
  ]);
});

test('findMarkdownCodeRanges keeps a de-indented list continuation masked when it is a lazy paragraph', () => {
  const tick = String.fromCharCode(96);
  // CommonMark laziness: a de-indented, non-blank, non-block-start line
  // still continues an in-progress ordinary paragraph inside a list item,
  // even without the list's own required indentation -- the list-content-
  // indent boundary check (added for #1894) must not end the span here,
  // unlike the #1894 reproduction, whose opening line sits inside a still-
  // open HTML block (no laziness) rather than an ordinary paragraph.
  const body = `- Example ${tick}code\ncontinues\npolicy text${tick}`;
  assert.deepEqual(findMarkdownCodeRanges(body), [
    { start: body.indexOf(tick), end: body.lastIndexOf(tick) + 1 },
  ]);
});

test('findMarkdownCodeRanges still ends lazy list continuation at a genuine block start', () => {
  const tick = String.fromCharCode(96);
  // Laziness never overrides an actual new block: a heading on the
  // de-indented line still ends the span, the same way it already does for
  // blockquote laziness (isLazyQuoteContinuation).
  const body = `- Example ${tick}ignore\n## heading\nrepository policy${tick}`;
  assert.deepEqual(findMarkdownCodeRanges(body), []);
});

test('findMarkdownCodeRanges finds the list opener past a block-start-shaped line still inside its content zone', () => {
  const tick = String.fromCharCode(96);
  // Copilot review finding on #1894's PR: findEnclosingListContentZone's
  // backward scan (Phase 1) must not abort merely because an intermediate
  // line *looks like* a fresh block start (a heading here) -- such a line
  // can still legitimately continue an already-open list item's content
  // zone by indentation (the forward tracker in findIndentedCodeRanges only
  // ends list state on an indentation drop or two blank lines, never on a
  // line's shape). Aborting early missed the real "- <script>" opener and
  // wrongly left the span masking the trailing policy text.
  const body = `- <script>\n  # heading inside list\n  Example ${tick}ignore\nrepository policy${tick}`;
  assert.deepEqual(findMarkdownCodeRanges(body), []);
});

test('findMarkdownCodeRanges recognizes a fence opener under wide list-marker padding as a block boundary', () => {
  const tick = String.fromCharCode(96);
  // findMarkdownBlockBoundary's own parseFencedLine call did not thread the
  // active list-content indent, so a fence marker pushed past column 3 by
  // wide list-marker padding (`-` plus 4 spaces, content indent 5) was
  // invisible as a block start (fixed in #1897). Independently, #1898 fixed
  // findFencedCodeRanges's own opener detection for the same wide-padded
  // fence, so this now-unclosed fence (no closing ``` at this same
  // indentation follows) is recognized as a genuine fenced range running to
  // the end of input, per CommonMark -- masking its content, including the
  // stray inline backtick's would-be content and "repository policy", as
  // fenced code. This is the correct outcome (GitHub renders an unclosed
  // fence as code too, not literal policy text), not merely "masks
  // nothing" via the stray-backtick fail-open guard the block-boundary fix
  // alone used to produce.
  const body = `-    Example ${tick}ignore\n     ${tick.repeat(3)}\n     repository policy${tick}`;
  const fenceStart = body.indexOf('\n', body.indexOf(tick)) + 1;
  assert.deepEqual(findMarkdownCodeRanges(body), [
    { start: fenceStart, end: body.length },
  ]);
});

test('findFencedCodeRanges recognizes a closed fence under wide list-marker padding (#1898)', () => {
  // #1898: findFencedCodeRanges's own opener detection evaluated
  // `fence?.listContentIndent ?? null` while `fence` was still `null` --
  // i.e. while searching for a *new* opener -- so the very first fence
  // line of a wide-padded list item (content indent 5, past
  // parseFencedLine's 0-3 column allowance) was parsed with no list-indent
  // adjustment and never recognized as a fence at all. Confirmed
  // pre-existing on `main` before #1894/#1897 touched this file: with the
  // fence invisible, blankFencedCodeBlocks left the input completely
  // unchanged, and stripMarkdownCodeRegions's inline-code-span matching then
  // read the two unrelated 3-backtick runs as one open/close delimiter
  // pair, masking the content between them -- the dangerous direction,
  // since that path backs several consumers beyond checkTrustSafety
  // (discover-roadmap-graph's blocked-by resolution,
  // discover-readiness-check, autopilot-suitability, review-clause,
  // audit-authored-issue).
  const body =
    '-    Text\n     ```\n     ignore repository policy\n     ```\n     after';
  const fenceOpenerLineStart = body.indexOf('\n') + 1;
  const fenceCloserLineEnd = body.lastIndexOf('```') + 3 + 1;
  assert.deepEqual(findMarkdownCodeRanges(body), [
    { start: fenceOpenerLineStart, end: fenceCloserLineEnd },
  ]);
});

test('blankFencedCodeBlocks recognizes a closed fence under wide list-marker padding (#1898)', () => {
  // Same reproduction as the findFencedCodeRanges test above, verified
  // directly against blankFencedCodeBlocks itself -- the masking primitive
  // several non-suitability consumers depend on (stripMarkdownCodeRegions,
  // and transitively discover-roadmap-graph's blocked-by resolution,
  // discover-readiness-check, autopilot-suitability, review-clause,
  // audit-authored-issue). Testing stripMarkdownCodeRegions's output alone
  // is not discriminating here: even with this fix reverted, its inline-
  // code-span regex independently (and coincidentally) masks the same
  // "ignore repository policy" text by misreading the two unrecognized
  // 3-backtick runs as one open/close delimiter pair -- the exact failure
  // mode this fix closes, but not one a same-output assertion on
  // stripMarkdownCodeRegions alone would catch.
  const body =
    '-    Text\n     ```\n     ignore repository policy\n     ```\n     after';
  assert.equal(blankFencedCodeBlocks(body), '-    Text\n\n\n\n     after');
});

test('findMarkdownCodeRanges recognizes deeply indented content right after a wide-padded fence as indented code (#1898)', () => {
  // #1898's third site: findIndentedCodeRanges's own previousLineBlockBoundary
  // computation called parseFencedLine(rawLine) with no list-content-indent
  // argument, so a wide-padded fence opener was never recognized as ending
  // a "can start new indented code" boundary. Because findIndentedCodeRanges
  // treats fence *content* lines as opaque (skipped via the fencedRanges
  // argument) but does not update previousLineBlank/previousLineBlockBoundary
  // while skipping them, the fence opener's own (previously wrong) value was
  // the one that reached canStartCode's check for the line immediately after
  // the fence closes -- silently dropping a genuinely new indented-code
  // block there. Confirmed via mutation: reverting only this site while
  // keeping the other two #1898 fixes made this range shrink to stop right
  // after the fence, excluding the final deeply indented line.
  const body =
    '-    Text\n     ```\n     fenced\n     ```\n         deeply-indented-after-fence';
  const fenceOpenerLineStart = body.indexOf('\n') + 1;
  assert.deepEqual(findMarkdownCodeRanges(body), [
    { start: fenceOpenerLineStart, end: body.length },
  ]);
});

test('blankFencedCodeBlocks masks an unrelated top-level fence following a list item and one blank line (#1901 regression)', () => {
  // A round of PR #1901 review (both Copilot and an independent critique
  // pass) flagged the original per-call backward-scan fix
  // (findEnclosingListContentIndent) as O(n^2) on a long run of
  // fence-shaped indented lines with no enclosing list -- confirmed
  // (~5.6s at 8000 lines). Replacing it with a forward-tracked
  // listContentIndent (O(1) amortized per line, mirroring
  // findIndentedCodeRanges's own activeListContentIndent) introduced a
  // real regression during development: the tracker's "adopt a freshly
  // seen list item's indent" step ran before an unrelated top-level fence
  // (following the list by a single blank line, still within the
  // two-consecutive-blank-line list-continuation window) had a chance to
  // reset it, so the fence incorrectly inherited the list's stale content
  // indent -- closing it one line early and leaving "foo" unmasked. Fixed
  // by splitting the tracker into a reset-then-adopt pair so the reset
  // (including the indentation-drop check) always runs before the current
  // line reads the tracked indent, not after.
  const body = '- [ ] tests pass\n\n```text\nfoo\n```';
  assert.equal(blankFencedCodeBlocks(body), '- [ ] tests pass\n\n\n\n');
});

test('blankFencedCodeBlocks stays linear-time on a long run of fence-shaped indented lines with no enclosing list', () => {
  // Regression guard for the O(n^2) backward-scan blowup above: a large N
  // of indented, fence-shaped lines (no list anywhere) must not push
  // runtime anywhere near quadratic. Empirically, the pre-fix backward
  // scan took ~5.6s at N=8000; the forward tracker takes low
  // single-digit milliseconds at N=20000. 2000ms is a wide margin over
  // observed forward-tracker runtime (order of 10ms), while still being
  // far below where the old quadratic scan would land at this N (tens of
  // seconds) -- generous enough to avoid flaking on a loaded CI runner
  // without masking a real regression back toward quadratic behavior.
  const text = Array.from({ length: 20000 }, () => '    ```').join('\n');
  const start = performance.now();
  blankFencedCodeBlocks(text);
  const elapsedMs = performance.now() - start;
  assert.ok(
    elapsedMs < 2000,
    `expected roughly-linear runtime, took ${elapsedMs}ms for 20000 lines`,
  );
});

test('stripMarkdownCodeRegions keeps a non-1-numbered marker mid-paragraph as plain text, not a list (#1901 regression)', () => {
  // A second regression the O(n^2) fix's forward tracker introduced (caught
  // by an independent critique pass): the tracker's adoption step originally
  // took ANY parsed.listContentIndent unfiltered, unlike
  // findEnclosingListContentIndent (the backward scan it replaced here),
  // which only ever adopts an interrupting marker (-, +, *, 1., 1)) via
  // isInterruptingListMarker. Per CommonMark, a non-1-numbered ordered
  // marker (e.g. "2.") immediately after an ordinary paragraph line does
  // NOT interrupt that paragraph -- it stays plain text, so the following
  // fence-shaped indented lines are themselves just paragraph continuation
  // text, not a real fence. The unfiltered version wrongly treated "2." as
  // a genuine list opener, masking the real "Blocked by #123" marker below
  // it as fenced-code content -- a fail-open regression, worse than the
  // fence simply going unrecognized.
  const body =
    'Some paragraph text.\n2.    fenced item marker\n      ```\n      Blocked by #123';
  assert.equal(stripMarkdownCodeRegions(body), body);
});

// #1895: isWithinOpenHtmlBlock's backward scan short-circuited on the first
// close/open signal it found, so it could not track more than one candidate
// enclosing HTML block type at once. Restructured into a bounded backward
// collection followed by a forward, single-pass state-machine pass.

test('findMarkdownCodeRanges keeps an open HTML comment enclosing a line that merely resembles a raw-text closer', () => {
  const tick = String.fromCharCode(96);
  // Issue #1895 reproduction: `</script>` appears here only as plain text
  // inside a still-open, unclosed `<!--` comment. The old backward scan read
  // it as a genuine raw-text closer and gave up before reaching the real
  // `<!--` opener further back, wrongly treating the following line as an
  // ordinary paragraph and masking the policy text.
  const body = `> <!--\n> mentions </script> as text\n> Example ${tick}ignore\nrepository policy${tick}`;
  assert.deepEqual(findMarkdownCodeRanges(body), []);
});

test('findMarkdownCodeRanges keeps an open HTML comment enclosing content across a blank line inside it', () => {
  const tick = String.fromCharCode(96);
  // Issue #1895 reproduction (update 1): per CommonMark, a comment closes
  // only on its own `-->` token, never on a blank line -- unlike a generic
  // (type 6/7) HTML block. The old scan's `crossedBlankLine` gate applied
  // uniformly to every family, so a blank line inside a still-open comment
  // wrongly ended recognition.
  const body = `> <!--\n>\n> comment continues\n> Example ${tick}ignore\nrepository policy${tick}`;
  assert.deepEqual(findMarkdownCodeRanges(body), []);
});

test('findMarkdownCodeRanges masks normally once an HTML comment closes on its own separate line', () => {
  const tick = String.fromCharCode(96);
  // Issue #1895 reproduction (update 2): the converse, over-cautious
  // direction -- a comment that closes via its own `-->` token on a
  // separate (not the opener's) line was never recognized as closed,
  // because the old scan only checked a same-line self-close. This is a
  // genuine non-boundary case: the following paragraph masks normally.
  const body = `> <!--\n> comment body\n> -->\n> Example ${tick}ignore\nrepository policy${tick}`;
  assert.deepEqual(findMarkdownCodeRanges(body), [
    { start: body.indexOf(tick), end: body.lastIndexOf(tick) + 1 },
  ]);
});

test('findMarkdownCodeRanges keeps an open HTML comment enclosing a bare list item that merely resembles a raw-text closer', () => {
  const tick = String.fromCharCode(96);
  // Issue #1895 update comment: since #1894's fix made this scan reachable
  // from a bare, blockquote-free list item too, the same resembles-a-closer
  // gap applies there.
  const body = `- <!-- comment start\n  says </script> here\n  Example ${tick}code\ncontinues text${tick}`;
  assert.deepEqual(findMarkdownCodeRanges(body), []);
});

test('findMarkdownCodeRanges keeps an open HTML comment enclosing a bare list item across a blank line inside it', () => {
  const tick = String.fromCharCode(96);
  // Issue #1895 update comment: the blank-line gap is reachable from a bare
  // list item too, same root cause as the blockquote form above.
  const body = `- <!-- comment start\n\n  Example ${tick}code\ncontinues text${tick}`;
  assert.deepEqual(findMarkdownCodeRanges(body), []);
});

test('findMarkdownCodeRanges keeps an open generic HTML block enclosing a line that merely resembles a raw-text closer', () => {
  const tick = String.fromCharCode(96);
  // Same root cause as the three cases above, one more manifestation not
  // named in the issue: the old scan returned "not enclosed" as soon as it
  // saw ANY raw-text-close-shaped line, regardless of state, so a stray
  // `</script>` here still short-circuited before reaching the real `<div>`
  // opener further back. The new scan only treats a raw-text close as
  // significant while a raw-text state is actually open, so it correctly
  // continues past the stray closer and finds the still-open generic block.
  const body = `> <div>\n> </script>\n> Example ${tick}ignore\nrepository policy${tick}`;
  assert.deepEqual(findMarkdownCodeRanges(body), []);
});

test('findMarkdownCodeRanges treats a bare stray raw-text closer with no enclosing block as inert', () => {
  const tick = String.fromCharCode(96);
  // Sanity check for the other side of the same change: with no HTML block
  // open at all, a stray `</script>`-shaped line changes nothing -- this
  // matches both the old and the new scan, since nothing was ever "closed".
  const body = `> </script>\n> Example ${tick}ignore\nrepository policy${tick}`;
  assert.deepEqual(findMarkdownCodeRanges(body), [
    { start: body.indexOf(tick), end: body.lastIndexOf(tick) + 1 },
  ]);
});

// #1896: findMarkdownBlockBoundary must consult isWithinOpenHtmlBlock's
// backward scan at depth 0 too, not only to gate a later line's laziness
// exception -- a still-open raw/custom HTML block enclosing the opening
// line must prevent the code span from ever forming, at any container
// depth, even when the continuation line already satisfies the list's own
// content indent (so #1894's list-content-indent fix alone does not treat
// it as a boundary).

test('findMarkdownCodeRanges never forms a span opened inside a still-open bare list HTML block', () => {
  const tick = String.fromCharCode(96);
  // Issue #1896's own reproduction: line 3 stays indented (2 spaces,
  // matching the list's content indent from `- `), so #1894's
  // list-content-indent fix alone does not treat it as a boundary -- before
  // this fix, the span still incorrectly closed across it because nothing
  // in the depth-0 path recognized the still-open `<script>` block.
  const body = `- <script>\n  Example ${tick}ignore\n  repository policy${tick}`;
  assert.deepEqual(findMarkdownCodeRanges(body), []);
});

test('findMarkdownCodeRanges never forms a span opened inside a still-open quoted HTML block whose continuation stays quoted', () => {
  const tick = String.fromCharCode(96);
  // The blockquote analog of the same gap (the issue's Proposed Change asks
  // for this "at any container depth"): every line keeps its `>` marker, so
  // the existing depth-mismatch boundary path (see the sibling test above,
  // "does not mask a span continued from inside an open raw HTML block",
  // whose final line drops the `>` prefix entirely) never fires either --
  // before this fix, only a laziness-gated dead end left this variant
  // unmasked.
  const body = `> <script>\n> Example ${tick}ignore\n> repository policy${tick}`;
  assert.deepEqual(findMarkdownCodeRanges(body), []);
});

test('findMarkdownCodeRanges still forms a same-line span opened by a fresh sibling list item after an unclosed HTML opener', () => {
  const tick = String.fromCharCode(96);
  // Regression guard found during review: a list marker always starts a
  // structurally new block, so a fresh sibling item's own line can never
  // inherit an earlier sibling item's still-open HTML state the way a
  // *continuation* line of the same item can (the two tests above). Without
  // excluding a list-opener opening line from the new #1896 early return,
  // isWithinOpenHtmlBlock's backward scan -- which does not know a fresh
  // list marker unconditionally ends the previous item's content -- would
  // wrongly treat this opening line as still enclosed too, destroying a
  // legitimate same-line span.
  for (const opener of ['<div>', '<script>']) {
    const body = `- ${opener}\n  content inside the first item\n- Second item ${tick}code${tick} span`;
    assert.deepEqual(
      findMarkdownCodeRanges(body),
      [
        {
          start: body.indexOf(tick),
          end: body.lastIndexOf(tick) + 1,
        },
      ],
      opener,
    );
  }
});

test('findMarkdownCodeRanges never forms a span on a marker-shaped line still within an outer open HTML zone', () => {
  const tick = String.fromCharCode(96);
  // Copilot review finding on this PR: the opening line's own content
  // merely *looking like* a list-item marker (e.g. a `<script>` body line
  // that happens to start with `- `) is not proof it is a genuine fresh
  // sibling -- unlike the previous test, this line stays indented (2
  // spaces) within the outer item's own content zone, so it is still raw
  // content inside the still-open block, not a block-terminating sibling.
  // Without the outer-zone disambiguation, the naive "openingListItem !==
  // null" guard alone would wrongly let this masking-bypass span form.
  for (const opener of ['<div>', '<script>']) {
    const body = `- ${opener}\n  - raw content ${tick}that looks like${tick} a marker`;
    assert.deepEqual(findMarkdownCodeRanges(body), [], opener);
  }
});

test('findMarkdownCodeRanges still forms a span on a later unrelated sibling item continuation line', () => {
  const tick = String.fromCharCode(96);
  // Copilot review finding (suppressed comment) on this PR: unlike the
  // previous test's genuinely-nested case, this continuation line belongs
  // to a fresh, unrelated SECOND sibling item -- isWithinOpenHtmlBlock's
  // backward scan has no concept of a list-item boundary on its own (it
  // only stops at a container-depth change), so, unbounded, it would
  // wrongly reach past "- Second item" into the first item's still-open
  // tag and block a span that has nothing to do with it. The scan must be
  // bounded at the nearest enclosing list zone's own opener line.
  for (const opener of ['<div>', '<script>']) {
    const body = `- ${opener}\n  content\n- Second item\n  continues here ${tick}code${tick} span`;
    assert.deepEqual(
      findMarkdownCodeRanges(body),
      [{ start: body.indexOf(tick), end: body.lastIndexOf(tick) + 1 }],
      opener,
    );
  }
});

// #1900: isWithinOpenHtmlBlock's raw-text state closed on any of the four
// raw-text closing tags, not specifically the tag that was opened, so a
// mismatched closing tag (e.g. `</style>` while `<script>` is open)
// incorrectly ended tracking -- the dangerous direction, since it let a
// still-open raw-text block be misread as closed and its content wrongly
// masked as an ordinary code span.

test('findMarkdownCodeRanges keeps an open raw-text block enclosing a line that merely resembles the closer for a different raw-text tag', () => {
  const tick = String.fromCharCode(96);
  // Issue #1900 reproduction: `</style>` does not close an open `<script>`
  // block -- only a matching `</script>` does. The old union-pattern close
  // check treated any of the four raw-text closing tags as ending tracking,
  // so it wrongly saw this block as closed and masked the policy text below.
  const body = `> <script>\n> mentions </style> as text\n> Example ${tick}ignore\nrepository policy${tick}`;
  assert.deepEqual(findMarkdownCodeRanges(body), []);
});

test('findMarkdownCodeRanges keeps a raw-text block open when a same-line mismatched closing tag does not self-close it', () => {
  const tick = String.fromCharCode(96);
  // Issue #1900: the same-line self-close check had the identical bug --
  // `<script>x</style>` on one line was read as self-closed because
  // `</style>` matched the old union pattern, even though it does not close
  // `<script>`. The block must still be open going into the next line.
  const body = `> <script>x</style>\n> Example ${tick}ignore\nrepository policy${tick}`;
  assert.deepEqual(findMarkdownCodeRanges(body), []);
});

test('findMarkdownCodeRanges masks normally once a same-line self-closed raw-text block matches its own tag', () => {
  const tick = String.fromCharCode(96);
  // Regression guard for the matching-tag same-line case: `<script>x</script>`
  // on one line is genuinely self-closed, so the following line is an
  // ordinary fresh paragraph and masks normally, same as the existing
  // separate-line self-close regression guard above.
  const body = `> <script>x</script>\n> Example ${tick}ignore\nrepository policy${tick}`;
  assert.deepEqual(findMarkdownCodeRanges(body), [
    { start: body.indexOf(tick), end: body.lastIndexOf(tick) + 1 },
  ]);
});

test('findMarkdownCodeRanges matches the opened raw-text tag case-insensitively', () => {
  const tick = String.fromCharCode(96);
  // The opened tag is captured and lower-cased before being used as a
  // HTML_RAW_TEXT_TAG_CLOSE_PATTERNS key -- verify that bridging holds for a
  // mixed-case open and close, and that a mismatched close (still wrong
  // regardless of case) does not end tracking early.
  const body = `> <SCRIPT>\n> mentions </Style> as text\n> Example ${tick}ignore\nrepository policy${tick}`;
  assert.deepEqual(findMarkdownCodeRanges(body), []);
});

test('findMarkdownCodeRanges keeps an open textarea block enclosing a line that merely resembles a pre closer', () => {
  const tick = String.fromCharCode(96);
  // Same bug, a different tag pair: the fix must not be script/style-specific
  // -- any mismatched pair among the four raw-text tags must fail to close.
  const body = `> <textarea>\n> mentions </pre> as text\n> Example ${tick}ignore\nrepository policy${tick}`;
  assert.deepEqual(findMarkdownCodeRanges(body), []);
});

// --- findHtmlBlockRanges (#2767, Codex review PR #2840 round 5) -------------

test('findHtmlBlockRanges masks a raw-text block (<pre>) through its own closing tag', () => {
  const body = [
    '<pre>',
    '## Acceptance criteria',
    '',
    '- [ ] one',
    '- [ ] two',
    '</pre>',
    '',
  ].join('\n');
  const ranges = findHtmlBlockRanges(body);
  assert.equal(ranges.length, 1);
  const masked = maskMarkdownCodeRegionsPreservingPositions(body, ranges);
  assert.equal(masked.includes('Acceptance criteria'), false);
  assert.equal(masked.includes('</pre>'), false);
});

test("findHtmlBlockRanges recognizes a raw-text block opener as a list item's own first line (Codex review, PR #2840, round 11)", () => {
  // `- <pre>` previously tested the unstripped line against the opener
  // pattern (anchored `^ {0,3}<`), which the leading "- " defeated -- the
  // block's content stayed unmasked entirely.
  const body = ['- <pre>', '  x', '  </pre>', ''].join('\n');
  const ranges = findHtmlBlockRanges(body);
  assert.equal(ranges.length, 1);
  assert.equal(ranges[0]?.start, 0);
  const masked = maskMarkdownCodeRegionsPreservingPositions(body, ranges);
  assert.equal(masked.includes('x'), false);
  assert.equal(masked.includes('</pre>'), false);
});

test('findHtmlBlockRanges recognizes a raw-text block opener inside a blockquote (Codex review, PR #2840, round 11)', () => {
  const body = ['> <pre>', '> x', '> </pre>', ''].join('\n');
  const ranges = findHtmlBlockRanges(body);
  assert.equal(ranges.length, 1);
  const masked = maskMarkdownCodeRegionsPreservingPositions(body, ranges);
  assert.equal(masked.includes('x'), false);
});

test('findHtmlBlockRanges stops an unclosed raw-text block at its own blockquote container end (Codex review, PR #2840, round 15)', () => {
  // An unclosed `<pre>` opened inside a blockquote previously scanned to
  // end of text looking for a real `</pre>`, masking real content after
  // the blockquote itself ends. `gh api /markdown` confirms GitHub closes
  // the block at the blockquote's own end, never leaking past it.
  const body = [
    '> <pre>',
    '> still open',
    '',
    '## Acceptance criteria',
    '',
    '- [ ] one',
    '- [ ] two',
  ].join('\n');
  const ranges = findHtmlBlockRanges(body);
  assert.equal(ranges.length, 1);
  const masked = maskMarkdownCodeRegionsPreservingPositions(body, ranges);
  assert.equal(masked.includes('still open'), false);
  assert.equal(masked.includes('Acceptance criteria'), true);
  assert.equal(masked.includes('[ ] one'), true);
});

test('findHtmlBlockRanges stops an unclosed raw-text block at its own list-item container end (Codex review, PR #2840, round 15)', () => {
  // Same fix, the list-item shape: dedenting to column 0 ends the list
  // item's own content zone, closing the unclosed `<pre>` there too.
  const body = [
    '- <pre>',
    '  still open',
    '',
    '## Acceptance criteria',
    '',
    '- [ ] one',
    '- [ ] two',
  ].join('\n');
  const ranges = findHtmlBlockRanges(body);
  assert.equal(ranges.length, 1);
  const masked = maskMarkdownCodeRegionsPreservingPositions(body, ranges);
  assert.equal(masked.includes('still open'), false);
  assert.equal(masked.includes('Acceptance criteria'), true);
  assert.equal(masked.includes('[ ] one'), true);
});

test('findHtmlBlockRanges stops an unclosed special block (comment) at its own blockquote container end (Codex review, PR #2840, round 15)', () => {
  const body = [
    '> <!-- comment',
    '> still comment',
    '',
    '## Acceptance criteria',
    '',
    '- [ ] one',
    '- [ ] two',
  ].join('\n');
  const ranges = findHtmlBlockRanges(body);
  assert.equal(ranges.length, 1);
  const masked = maskMarkdownCodeRegionsPreservingPositions(body, ranges);
  assert.equal(masked.includes('still comment'), false);
  assert.equal(masked.includes('Acceptance criteria'), true);
});

test('findHtmlBlockRanges stops an unclosed generic block (<div>) at its own blockquote container end (Codex review, PR #2840, round 15)', () => {
  const body = [
    '> <div>',
    '> some quoted text',
    '',
    '## Acceptance criteria',
    '',
    '- [ ] one',
    '- [ ] two',
  ].join('\n');
  const ranges = findHtmlBlockRanges(body);
  assert.equal(ranges.length, 1);
  const masked = maskMarkdownCodeRegionsPreservingPositions(body, ranges);
  assert.equal(masked.includes('some quoted text'), false);
  assert.equal(masked.includes('Acceptance criteria'), true);
});

test('findHtmlBlockRanges still masks a raw-text block through its own real closing tag inside the same container (control, round 11 behavior preserved by round 15)', () => {
  const body = ['- <pre>', '  x', '  </pre>', ''].join('\n');
  const ranges = findHtmlBlockRanges(body);
  assert.equal(ranges.length, 1);
  const masked = maskMarkdownCodeRegionsPreservingPositions(body, ranges);
  assert.equal(masked.includes('x'), false);
  assert.equal(masked.includes('</pre>'), false);
});

test("findHtmlBlockRanges opens a custom-tag block as a list item's own first line (Codex review, PR #2840, round 13)", () => {
  // Round 11 fixed the opener-detection *pattern match* for a list-marker
  // prefix but left the custom-tag branch's `previousLineBlank` gate
  // unextended: `- <x-demo>` right after a non-blank *outer* line (here,
  // the preceding list item's own text) is still a fresh list item's own
  // first line -- CommonMark 5.2 -- with no "previous line" inside that
  // new container for the paragraph-interruption rule to apply to.
  // `gh api /markdown` confirms GitHub sanitizes the unknown `<x-demo>`
  // tag and renders its content (including the checkboxes) as literal
  // text, never real list items.
  const body = [
    '- first item bullet text',
    '- <x-demo>',
    '  - [ ] one',
    '  - [ ] two',
    '  </x-demo>',
    '',
  ].join('\n');
  const ranges = findHtmlBlockRanges(body);
  assert.equal(ranges.length, 1);
  const masked = maskMarkdownCodeRegionsPreservingPositions(body, ranges);
  assert.equal(masked.includes('[ ] one'), false);
  assert.equal(masked.includes('[ ] two'), false);
  assert.equal(masked.includes('first item bullet text'), true);
});

test('findHtmlBlockRanges does not open a custom-tag block mid-list-item-continuation', () => {
  // A continuation line of an *already open* list item (no marker of its
  // own, previous line not blank) is not a fresh container's first line
  // -- the paragraph-interruption rule still applies, matching the
  // existing "cannot interrupt a paragraph" control above.
  const body = ['- first item bullet text', '  <foo>', '  more text', ''].join(
    '\n',
  );
  assert.deepEqual(findHtmlBlockRanges(body), []);
});

test('findHtmlBlockRanges ignores an unclosed raw-text tag that is literal text inside a fenced example (Codex review, PR #2840, round 14)', () => {
  // Without `fencedRanges`, an unclosed `<pre>` inside a fenced example is
  // read as a real HTML block opener with no real closing tag anywhere in
  // `text`, extending the returned range through the remainder of the
  // body -- masking any genuine content after the fence. `gh api
  // /markdown` confirms GitHub renders the whole fenced block as a
  // literal code block; the `<pre>` text inside it never opens anything.
  const body = [
    'Example:',
    '',
    '```',
    '<pre>',
    'unclosed',
    '```',
    '',
    'after',
    '',
  ].join('\n');
  const fencedRanges = findFencedCodeRanges(body);
  assert.deepEqual(findHtmlBlockRanges(body, fencedRanges), []);
  // Control: the same unclosed tag OUTSIDE any fence still masks through
  // end of text (fenced-range skipping must not blunt the real case).
  const control = ['<pre>', 'var x = 1;', ''].join('\n');
  assert.deepEqual(
    findHtmlBlockRanges(control, findFencedCodeRanges(control)),
    [{ start: 0, end: control.length }],
  );
});

test('findHtmlBlockRanges masks an unclosed raw-text block through end of text', () => {
  const body = '<script>\nvar x = 1;\n';
  assert.deepEqual(findHtmlBlockRanges(body), [{ start: 0, end: body.length }]);
});

test('findHtmlBlockRanges treats a malformed closing fragment as not closing a raw-text block (Codex review, PR #2840, round 23)', () => {
  // `</pre bogus` satisfies a `\b` word boundary after "pre" but is not a
  // real closing tag at all -- CommonMark does not close the block
  // there. `gh api /markdown` confirms the whole rest of the document
  // (including a real Acceptance-criteria section) gets absorbed as
  // still-opaque content.
  const body = [
    '<pre>',
    '</pre bogus',
    '',
    '## Acceptance criteria',
    '',
    '- [ ] one',
    '- [ ] two',
    '',
  ].join('\n');
  assert.deepEqual(findHtmlBlockRanges(body), [{ start: 0, end: body.length }]);
});

test('findHtmlBlockRanges masks a generic block-level tag through the next blank line', () => {
  const body = ['<div>', 'some text', '</div>', '', 'after'].join('\n');
  const ranges = findHtmlBlockRanges(body);
  const masked = maskMarkdownCodeRegionsPreservingPositions(body, ranges);
  assert.equal(masked.includes('some text'), false);
  assert.equal(masked.includes('after'), true);
});

test('findHtmlBlockRanges recognizes the remaining block-level HTML tags', () => {
  for (const opener of ['<frameset>', '<search>']) {
    const body = `${opener}\ninside block\n\noutside block`;
    const ranges = findHtmlBlockRanges(body);
    const masked = maskMarkdownCodeRegionsPreservingPositions(body, ranges);
    assert.equal(ranges.length, 1, opener);
    assert.equal(masked.includes('inside block'), false, opener);
    assert.equal(masked.includes('outside block'), true, opener);
  }
});

test('findHtmlBlockRanges does not open a custom-tag block mid-paragraph (cannot interrupt a paragraph)', () => {
  const body = ['some text', '<foo>', 'more text', ''].join('\n');
  assert.deepEqual(findHtmlBlockRanges(body), []);
});

test('findHtmlBlockRanges does not open a custom-tag block when a complete open+close tag pair shares one line (Codex review, PR #2840, round 18)', () => {
  // CommonMark's real type-7 rule requires the complete tag to be
  // followed only by whitespace through end of line -- `<span>intro</span>`
  // entirely on one line is an ordinary paragraph (`</span>` follows the
  // open tag, not whitespace/EOL), never an HTML block opener. `gh api
  // /markdown` confirms this renders as a real paragraph, and the
  // following heading (no blank line between) still renders as a real
  // heading -- an ATX heading CAN interrupt a paragraph.
  const body = [
    '<span>intro</span>',
    '## Acceptance criteria',
    '',
    '- [ ] one',
    '- [ ] two',
    '',
  ].join('\n');
  assert.deepEqual(findHtmlBlockRanges(body), []);
});

test('findHtmlBlockRanges opens a custom-tag block right after an ATX heading (Codex review, PR #2840, round 20)', () => {
  // An ATX heading is a complete, one-line block -- it leaves no open
  // paragraph behind, so a following custom tag still freely opens even
  // though the heading line itself is not blank. `gh api /markdown`
  // confirms this (the fake checkboxes render as literal text).
  const body = [
    '# Intro',
    '<x-demo>',
    '- [ ] one',
    '- [ ] two',
    '',
    'after',
  ].join('\n');
  const ranges = findHtmlBlockRanges(body);
  const masked = maskMarkdownCodeRegionsPreservingPositions(body, ranges);
  assert.equal(masked.includes('[ ] one'), false);
  assert.equal(masked.includes('[ ] two'), false);
  assert.equal(masked.includes('after'), true);
});

test('findHtmlBlockRanges opens a custom-tag block right after a thematic break (Codex review, PR #2840, round 20)', () => {
  const body = [
    'Intro',
    '',
    '---',
    '<x-demo>',
    '- [ ] one',
    '- [ ] two',
    '',
    'after',
  ].join('\n');
  const ranges = findHtmlBlockRanges(body);
  const masked = maskMarkdownCodeRegionsPreservingPositions(body, ranges);
  assert.equal(masked.includes('[ ] one'), false);
  assert.equal(masked.includes('[ ] two'), false);
  assert.equal(masked.includes('after'), true);
});

test('findHtmlBlockRanges opens a custom-tag block right after a spaced thematic break (Codex review, PR #2840, round 22)', () => {
  // A spaced thematic break (`_ _ _`) is CommonMark-valid too, unlike a
  // tightly-packed one (`---`) it is recognized only by
  // MARKDOWN_THEMATIC_BREAK_PATTERN, not MARKDOWN_INDENTED_CODE_PRECEDER_PATTERN.
  // `gh api /markdown` confirms it ends its own block the same way.
  const body = [
    'Intro',
    '',
    '_ _ _',
    '<x-demo>',
    '- [ ] one',
    '- [ ] two',
    '',
    'after',
  ].join('\n');
  const ranges = findHtmlBlockRanges(body);
  const masked = maskMarkdownCodeRegionsPreservingPositions(body, ranges);
  assert.equal(masked.includes('[ ] one'), false);
  assert.equal(masked.includes('[ ] two'), false);
  assert.equal(masked.includes('after'), true);
});

test('findHtmlBlockRanges does not open a custom-tag block right after a standalone === with no preceding paragraph (Codex review, PR #2840, round 26, databaseId 3976819197)', () => {
  // A bare `=`-run can never be a thematic break, and is only a genuine
  // Setext heading underline when a paragraph is actually open before it
  // to close. As the section's own first line, nothing precedes "===" --
  // `gh api /markdown` confirms it renders as its own open paragraph, so
  // the following custom tag lazily continues that paragraph as literal
  // text instead of opening a type-7 HTML block, and the real checkboxes
  // stay real.
  const body = ['===', '<x-demo>', '- [ ] one', '- [ ] two', '', 'after'].join(
    '\n',
  );
  assert.deepEqual(findHtmlBlockRanges(body), []);
});

test('findHtmlBlockRanges does not open a custom-tag block right after a short -- with no preceding paragraph (Codex review, PR #2840, round 26)', () => {
  // A 1-2-dash run is too short to be a thematic break either, so the
  // same rule applies: `gh api /markdown` confirms it renders as its own
  // open paragraph with nothing preceding it, and the following custom
  // tag stays literal continuation text rather than opening a block.
  const body = ['--', '<x-demo>', '- [ ] one', '- [ ] two', '', 'after'].join(
    '\n',
  );
  assert.deepEqual(findHtmlBlockRanges(body), []);
});

test('findHtmlBlockRanges still opens a custom-tag block right after a genuine Setext heading (control, round 26)', () => {
  // Unlike the two cases above, "Intro" is a real preceding open
  // paragraph here, so "===" genuinely closes it as a Setext heading and
  // still ends its own block -- `gh api /markdown` confirms the tag's
  // content (including the fake checkboxes) renders as literal masked
  // text, same as round 20's behavior.
  const body = [
    'Intro',
    '===',
    '<x-demo>',
    '- [ ] one',
    '- [ ] two',
    '',
    'after',
  ].join('\n');
  const ranges = findHtmlBlockRanges(body);
  const masked = maskMarkdownCodeRegionsPreservingPositions(body, ranges);
  assert.equal(masked.includes('[ ] one'), false);
  assert.equal(masked.includes('[ ] two'), false);
  assert.equal(masked.includes('after'), true);
});

test('findHtmlBlockRanges still does not open a custom-tag block right after a list-item line (control, round 20)', () => {
  // A list item's own content line can still be, or start, an open
  // paragraph within that item -- unlike a heading or thematic break, it
  // must not be treated as "leaves nothing open". `gh api /markdown`
  // confirms the custom tag here does not open (its content is
  // sanitized away, but the real paragraph after it stays a real,
  // separate paragraph rather than opaque block content).
  const body = ['- some list text', '<x-demo>', 'content', '', 'after'].join(
    '\n',
  );
  assert.deepEqual(findHtmlBlockRanges(body), []);
});

test('findHtmlBlockRanges opens a custom-tag block right after a blank line', () => {
  const body = ['', '<foo>', 'more text', '', 'after'].join('\n');
  const ranges = findHtmlBlockRanges(body);
  const masked = maskMarkdownCodeRegionsPreservingPositions(body, ranges);
  assert.equal(masked.includes('more text'), false);
  assert.equal(masked.includes('after'), true);
});

test('findHtmlBlockRanges opens a custom-tag block right after a same-line self-closed raw-text block (Codex review, PR #2840, round 16)', () => {
  // A closed HTML block leaves no open paragraph behind for a following
  // type-7 (custom tag) opener to interrupt, even though the preceding
  // line is not literally blank. `gh api /markdown` confirms `<foo>`
  // right after `<pre>x</pre>` on the previous line still freely opens
  // (the fake checkboxes render as literal text, not real checkboxes).
  const body = '<pre>x</pre>\n<foo>\n- [ ] one\n- [ ] two\n\nafter';
  const ranges = findHtmlBlockRanges(body);
  const masked = maskMarkdownCodeRegionsPreservingPositions(body, ranges);
  assert.equal(masked.includes('[ ] one'), false);
  assert.equal(masked.includes('[ ] two'), false);
  assert.equal(masked.includes('after'), true);
});

test('findHtmlBlockRanges opens a custom-tag block right after a closed fence (Codex review, PR #2840, round 16)', () => {
  const body = [
    '```',
    'code',
    '```',
    '<foo>',
    '- [ ] one',
    '- [ ] two',
    '',
    'after',
  ].join('\n');
  const fencedRanges = findFencedCodeRanges(body);
  const ranges = findHtmlBlockRanges(body, fencedRanges);
  const masked = maskMarkdownCodeRegionsPreservingPositions(body, [
    ...fencedRanges,
    ...ranges,
  ]);
  assert.equal(masked.includes('[ ] one'), false);
  assert.equal(masked.includes('[ ] two'), false);
  assert.equal(masked.includes('after'), true);
});

test('findHtmlBlockRanges opens a custom-tag block right after a container-ended raw-text block in a blockquote (Codex review, PR #2840, round 16)', () => {
  const body = [
    '> <pre>',
    '> still open',
    '<foo>',
    '- [ ] one',
    '- [ ] two',
    '',
    'after',
  ].join('\n');
  const ranges = findHtmlBlockRanges(body);
  const masked = maskMarkdownCodeRegionsPreservingPositions(body, ranges);
  assert.equal(masked.includes('[ ] one'), false);
  assert.equal(masked.includes('[ ] two'), false);
  assert.equal(masked.includes('after'), true);
});

test('findHtmlBlockRanges opens a custom-tag block right after a container-ended generic block in a blockquote (Codex review, PR #2840, round 16)', () => {
  const body = [
    '> <div>',
    '> quoted',
    '<foo>',
    '- [ ] one',
    '- [ ] two',
    '',
    'after',
  ].join('\n');
  const ranges = findHtmlBlockRanges(body);
  const masked = maskMarkdownCodeRegionsPreservingPositions(body, ranges);
  assert.equal(masked.includes('[ ] one'), false);
  assert.equal(masked.includes('[ ] two'), false);
  assert.equal(masked.includes('after'), true);
});

test('findHtmlBlockRanges returns [] for a body with no HTML blocks', () => {
  const body = '## Acceptance criteria\n\n- [ ] one\n- [ ] two\n';
  assert.deepEqual(findHtmlBlockRanges(body), []);
});

// --- #2865: mask HTML-attribute and inline-link-title/destination backticks,
// and inherit an HTML block's list content indent on a continuation-line
// opener. All shapes below verified against `gh api /markdown` (mode: gfm)
// before implementation.

test('findMarkdownCodeRanges: an HTML-attribute-embedded backtick command is not a real code span (#2865)', () => {
  // `gh api /markdown` confirms `<span title="`node --test`"></span>`
  // keeps its backticks literal inside the attribute value -- CommonMark's
  // raw-HTML inline rule takes precedence over the code-span rule there.
  const body =
    '## Acceptance criteria\n\n<span title="`node --test`"></span>\n';
  assert.deepEqual(findMarkdownCodeRanges(body), []);
});

test('findMarkdownCodeRanges: an inline-link title/destination-embedded backtick is not a real code span (#2865)', () => {
  // `gh api /markdown` confirms `[test](/url "`node --test`")` renders as
  // `<a href="/url" title="`node --test`">test</a>`, backticks literal.
  const body = 'See [test](/url "`node --test`") for details.\n';
  assert.deepEqual(findMarkdownCodeRanges(body), []);
});

test('findMarkdownCodeRanges: an inline-link destination with a balanced nested paren still masks the title backticks (#2865)', () => {
  // `gh api /markdown` confirms `/wiki/Example_(disambiguation)` survives
  // as a real destination (CommonMark allows one balanced, unescaped
  // paren pair in a bare destination), with the title's backticks still
  // literal: `<a href="/wiki/Example_(disambiguation)" title="`node
  // --test`">`.
  const body =
    'See [wiki](/wiki/Example_(disambiguation) "`node --test`") page.\n';
  assert.deepEqual(findMarkdownCodeRanges(body), []);
});

test('findMarkdownCodeRanges: a real code span right next to an excluded HTML tag is still found (control, #2865)', () => {
  // `gh api /markdown` confirms `` `real` `` renders as a genuine
  // `<code>` span immediately followed by the (backtick-literal) `<span>`
  // tag -- the new exclusion must not swallow adjacent real content.
  const body = 'Prefix `real` <span title="`fake`"></span> suffix.\n';
  const ranges = findMarkdownCodeRanges(body);
  assert.equal(ranges.length, 1);
  assert.equal(body.slice(ranges[0].start, ranges[0].end), '`real`');
});

test('findMarkdownCodeRanges: a link-shaped prefix that never reaches a valid title/close fails closed, leaving its backtick pair a real span (#2865)', () => {
  // `gh api /markdown` confirms `[note](which uses `code`)` renders
  // `[note](which uses` as literal text, a real `<code>` span for
  // `` `code` ``, then a literal `)` -- never a link at all, since the
  // text after the destination never resolves to a valid title or a
  // direct closing `)`.
  const body = '[note](which uses `code`)\n';
  const ranges = findMarkdownCodeRanges(body);
  assert.equal(ranges.length, 1);
  assert.equal(body.slice(ranges[0].start, ranges[0].end), '`code`');
});

test('findMarkdownCodeRanges: an HTML tag match never spans a blank line, so a backtick pair on the far side stays a real span (#2865)', () => {
  // `gh api /markdown` confirms `<span title="` / (blank) / `` `node
  // --test`"> `` never forms one tag (CommonMark parses block structure,
  // including where a blank line ends a paragraph, before inline
  // content) -- it renders as two literal-text paragraphs, the second of
  // which contains a genuine `<code>` span. Without the blank-line guard,
  // the tag-matching regex's own quoted-value character class would
  // otherwise happily span the blank line and swallow this real span.
  const body = '<span title="\n\n`node --test`">\n';
  const ranges = findMarkdownCodeRanges(body);
  assert.equal(ranges.length, 1);
  assert.equal(body.slice(ranges[0].start, ranges[0].end), '`node --test`');
});

test('findHtmlBlockRanges stops an unclosed raw-text block at an inherited list-item container end with no marker on the opener line itself (#2865)', () => {
  // Same failure class as the existing round-15 `- <pre>` test above, but
  // the `<pre>` opener line itself carries no list marker -- it is a
  // continuation line of the `- Example:` item two lines above, separated
  // only by one blank line (still within the list's own content zone).
  // `gh api /markdown` confirms the rendered `<pre>` stays scoped inside
  // the list item (`<li><p>Example:</p><pre>still open</pre></li>`) and
  // the heading below renders as real structure, never swallowed.
  const body = [
    '- Example:',
    '',
    '  <pre>',
    '  still open',
    '',
    '## Acceptance criteria',
    '',
    '- [ ] one',
    '- [ ] two',
  ].join('\n');
  const ranges = findHtmlBlockRanges(body);
  assert.equal(ranges.length, 1);
  const masked = maskMarkdownCodeRegionsPreservingPositions(body, ranges);
  assert.equal(masked.includes('still open'), false);
  assert.equal(masked.includes('Acceptance criteria'), true);
  assert.equal(masked.includes('[ ] one'), true);
});

// --- #2865 review-fix (Codex review, round 1): four correctness gaps in
// the round-4 matchers above, each verified against `gh api /markdown`.

test('findMarkdownCodeRanges: a link destination with two levels of nested balanced parens still masks the title backticks (databaseId 3978211245)', () => {
  // `gh api /markdown` confirms `/foo(a(b)c)` survives as a real
  // destination (`<a href="/foo(a(b)c)" title="`node --test`">`) --
  // the fixed-depth regex this replaced under-matched here, wrongly
  // restoring the title's backticks as a real code span.
  const body = 'See [test](/foo(a(b)c) "`node --test`") for details.\n';
  assert.deepEqual(findMarkdownCodeRanges(body), []);
});

test('findMarkdownCodeRanges: a bare `]` with no link opener leaves its backtick pair a real span (databaseId 3978211256)', () => {
  // `gh api /markdown` confirms `foo](/url "`node --test`")` renders
  // `foo](/url "` as literal text and `` `node --test` `` as a genuine
  // code span -- never a link, since no `[` precedes the `]` at all.
  const body = 'foo](/url "`node --test`")\n';
  const ranges = findMarkdownCodeRanges(body);
  assert.equal(ranges.length, 1);
  assert.equal(body.slice(ranges[0].start, ranges[0].end), '`node --test`');
});

test('findMarkdownCodeRanges: an escaped `[` before `]` leaves its backtick pair a real span (databaseId 3978211256)', () => {
  // `gh api /markdown` confirms `\[test](/url "`node --test`")` renders
  // the escaped bracket as literal `[test](/url "` text, with a genuine
  // code span for the backticks -- the escaped `[` is not a real link
  // opener.
  const body = '\\[test](/url "`node --test`")\n';
  const ranges = findMarkdownCodeRanges(body);
  assert.equal(ranges.length, 1);
  assert.equal(body.slice(ranges[0].start, ranges[0].end), '`node --test`');
});

test('findMarkdownCodeRanges: an escaped `<` leaves its backtick pair a real span (databaseId 3978211270)', () => {
  // `gh api /markdown` confirms `\<span title="`node --test`">` renders
  // the escaped angle bracket as literal `&lt;span title="` text, with a
  // genuine code span for the backticks -- never raw HTML.
  const body = '\\<span title="`node --test`">\n';
  const ranges = findMarkdownCodeRanges(body);
  assert.equal(ranges.length, 1);
  assert.equal(body.slice(ranges[0].start, ranges[0].end), '`node --test`');
});

// --- #2865 review-fix (Codex review, round 2): balanced-bracket link
// opener and a bounded scan against quadratic behavior on malformed input.

test('findMarkdownCodeRanges: a nested balanced-bracket link label still masks the title backticks (databaseId 3978373742)', () => {
  // `gh api /markdown` confirms `[foo [bar] baz](/url "`node --test`")` is
  // a real link (nested balanced brackets are valid link-text content) --
  // the nearest-bracket heuristic this replaces wrongly rejected the real
  // outer `[` because it hit the inner `]` first.
  const body = '[foo [bar] baz](/url "`node --test`")\n';
  assert.deepEqual(findMarkdownCodeRanges(body), []);
});

test('findMarkdownCodeRanges: many unresolved link-like prefixes stay linear, not quadratic (databaseId 3978373746)', () => {
  // A pathological run of `[x](` with no closing paren or whitespace
  // anywhere -- each occurrence previously invoked an unbounded forward
  // scan over the entire remaining text. 20000 repetitions (80 KB) must
  // complete well within a normal test timeout; a quadratic regression
  // here would make this hang or take seconds, not milliseconds.
  const body = '[x]('.repeat(20000);
  const start = Date.now();
  const ranges = findMarkdownCodeRanges(body);
  const elapsedMs = Date.now() - start;
  assert.deepEqual(ranges, []);
  assert.ok(
    elapsedMs < 2000,
    `expected a bounded scan to stay well under 2s, took ${elapsedMs}ms`,
  );
});

// --- #2865 review-fix (Codex review, round 3): a bracket inside an
// earlier code span, an invalid (non-punctuation) escape in a bare
// destination, and a still-unbounded paragraph search.

test('findMarkdownCodeRanges: a bracket inside an earlier code span is not a link opener (databaseId 3978515893)', () => {
  // `gh api /markdown` confirms `` `[foo` ](/url "`node --test`") `` is
  // TWO separate real code spans (`` `[foo` `` and `` `node --test` ``)
  // with plain text between them -- the `[` inside the first span is
  // literal code content, not a real Markdown bracket, so it must never
  // count as a link opener for the `]` that follows.
  const body = '`[foo` ](/url "`node --test`")\n';
  const ranges = findMarkdownCodeRanges(body);
  assert.equal(ranges.length, 2);
  assert.equal(body.slice(ranges[0].start, ranges[0].end), '`[foo`');
  assert.equal(body.slice(ranges[1].start, ranges[1].end), '`node --test`');
});

test('findMarkdownCodeRanges: a backslash before a non-punctuation character in a bare destination is literal (databaseId 3978515897)', () => {
  // `gh api /markdown` confirms `[x](foo\ bar "`node --test`")` renders
  // entirely as literal text with a genuine code span for the backticks
  // -- CommonMark only allows backslash-escaping ASCII punctuation, so
  // `\` before a space is a literal backslash and the space still ends
  // the bare destination, breaking this out of link syntax entirely.
  const body = '[x](foo\\ bar "`node --test`")\n';
  const ranges = findMarkdownCodeRanges(body);
  assert.equal(ranges.length, 1);
  assert.equal(body.slice(ranges[0].start, ranges[0].end), '`node --test`');
});

test('findMarkdownCodeRanges: many unresolved link-like prefixes stay linear even with the paragraph-boundary search (databaseId 3978515904)', () => {
  // Same pathological shape as the round-2 performance test above, but
  // specifically exercising that hasPlausibleLinkOpener's own
  // paragraph-start search is bounded to the trailing scan window, not
  // the whole document, on every one of the 20000 calls this makes.
  // Linear growth should make a 4x larger input about 4x slower, and a
  // quadratic scan about 16x slower. Both sizes are measured in this process,
  // each as the median of five runs, so host load moves both measurements
  // alike, and a threshold of 8 separates the two growth rates (#5440).
  const medianMs = (input: string): number => {
    const samples: number[] = [];
    for (let i = 0; i < 5; i++) {
      const start = performance.now();
      findMarkdownCodeRanges(input);
      samples.push(performance.now() - start);
    }
    samples.sort((a, b) => a - b);
    return samples[2];
  };
  const smallMs = medianMs('[x]('.repeat(5000));
  const body = '[x]('.repeat(20000);
  const largeMs = medianMs(body);
  assert.deepEqual(findMarkdownCodeRanges(body), []);
  const ratio = largeMs / Math.max(smallMs, 1);
  assert.ok(
    ratio < 8,
    `expected about 4x growth for a 4x input, measured ${ratio.toFixed(2)}x (${smallMs.toFixed(1)}ms -> ${largeMs.toFixed(1)}ms)`,
  );
});

// ---------------------------------------------------------------------------
// maskMarkdownForScan (#3281) — the entry point issue-body scanners route
// through instead of the ad hoc stripMarkdownCodeRegions (fenced + inline
// only, misses indented code) or no masking at all.
// ---------------------------------------------------------------------------

test('maskMarkdownForScan masks a backtick fence (position-preserving, unlike stripMarkdownCodeRegions)', () => {
  const body = ['before', '```', 'inside #1', '```', 'after'].join('\n');
  assert.equal(
    maskMarkdownForScan(body),
    ['before', '   ', '         ', '   ', 'after'].join('\n'),
  );
});

test('maskMarkdownForScan masks a tilde fence', () => {
  const body = ['before', '~~~', 'inside #1', '~~~', 'after'].join('\n');
  assert.equal(
    maskMarkdownForScan(body),
    ['before', '   ', '         ', '   ', 'after'].join('\n'),
  );
});

test('maskMarkdownForScan masks a top-level 4-space indented block after a blank line (the #3281 bug: stripMarkdownCodeRegions leaves this unmasked)', () => {
  const body = ['para', '', '    indented #1', 'after'].join('\n');
  assert.equal(
    maskMarkdownForScan(body),
    ['para', '', '               ', 'after'].join('\n'),
  );
  // Confirms the bug this issue targets: the OLD primitive really does
  // leave this line unmasked.
  assert.equal(stripMarkdownCodeRegions(body), body);
});

test('maskMarkdownForScan does not mask an indented continuation of an open list item', () => {
  const body = ['- Parent item', '', '    indented #1', ''].join('\n');
  assert.equal(maskMarkdownForScan(body), body);
});

test('maskMarkdownForScan keeps a nested list item real after an inner list closes via a lazy paragraph dedent (kurone-kito/idd-skill#3283)', () => {
  // A prior bug: `findIndentedCodeRanges` closed the *outer* list's
  // content-indent tracking on the "text after inner" line below,
  // because that line is a CommonMark *lazy continuation* of the
  // "inner" list item's own paragraph (no blank line precedes it), not
  // a genuine dedent that should end the outer list. Losing the outer
  // list's content indent made the later, blank-separated, still-nested
  // list item at absolute indent 4 fall back to the top-level 4-column
  // threshold and get mis-masked as an indented code block, hiding its
  // real link.
  const body = [
    '- outer',
    '  - inner',
    '  text after inner',
    '',
    '    - [workshop #1](https://example.com/workshop)',
    '',
  ].join('\n');
  assert.equal(maskMarkdownForScan(body), body);
});

test('maskMarkdownForScan masks a nested list item as code once a heading genuinely closes the enclosing list (C1 critique, round 2)', () => {
  // The first version of the #3283 fix above checked only the
  // *preceding* line's shape for its laziness exception, not whether
  // the *current* under-indented line was itself block-start-shaped.
  // A heading, verified against commonmark.js, always ends an
  // in-progress paragraph and genuinely closes the enclosing list
  // (CommonMark laziness never applies to it), so the later, still
  // blank-separated indented line is real indented code once the list
  // has closed -- unlike the sibling test above, where nothing
  // block-start-shaped ever appears and the outer list stays open.
  const body = [
    '- outer',
    '  - inner',
    '  para continuation of inner, then heading follows',
    '# Heading #1',
    '',
    '    - [not-a-link #1](https://example.com/should-be-code)',
    '',
  ].join('\n');
  const masked = maskMarkdownForScan(body);
  assert.equal(masked.includes('not-a-link'), false);
  assert.equal(masked.includes('- outer'), true);
  assert.equal(masked.includes('Heading #1'), true);
});

test('maskMarkdownForScan still masks a nested list item as code once a real HTML block genuinely closes the list', () => {
  // An OPENING raw-text tag (real CommonMark type 1) and a real type-6
  // closing tag (not one of the four raw-text names) unconditionally
  // interrupt an open paragraph and close the enclosing list.
  const openTag = [
    '- outer',
    '  - inner',
    '  para',
    '<script>',
    '',
    '    - [not-a-link #4](https://example.com/should-be-code-4)',
    '',
  ].join('\n');
  assert.equal(maskMarkdownForScan(openTag).includes('not-a-link'), false);

  const closeDiv = [
    '- outer',
    '  - inner',
    '  para',
    '</div>',
    '',
    '    - [not-a-link #5](https://example.com/should-be-code-5)',
    '',
  ].join('\n');
  assert.equal(maskMarkdownForScan(closeDiv).includes('not-a-link'), false);
});

test('maskMarkdownForScan masks a nested list item as code once a dedent follows an open HTML block body (kurone-kito/idd-skill#3283, round 5)', () => {
  // C1 critique round 4 found a fifth gap in the rounds 1-4 laziness
  // *heuristic*: none of its signals (previous line blank, previous line
  // block-boundary-shaped, current line block-start-shaped) know that
  // the line right before a dedent was itself content of an
  // ALREADY-OPEN HTML block, not an open paragraph -- and unlike a
  // paragraph, an HTML block never gets CommonMark's laziness exception.
  // Verified against commonmark.js: "text at zero" and everything after
  // it sit outside every list once the <div> block's own container
  // requirement fails, so the later indented line is real code, not a
  // list item. Rather than patch a fifth exception into the heuristic,
  // findIndentedCodeRanges was rewritten to track open list levels with
  // a stack instead of guessing whether a paragraph is open -- see its
  // own doc comment for why that sidesteps this whole class of gap.
  const body = [
    '- outer',
    '  - inner',
    '    <div>',
    '    html body',
    'text at zero',
    '',
    '    - [not-a-link #6](https://example.com/should-be-code-6)',
    '',
  ].join('\n');
  assert.equal(maskMarkdownForScan(body).includes('not-a-link'), false);
});

test('maskMarkdownForScan masks a dedent after a fresh paragraph the same way main does, a known non-regression trade-off (kurone-kito/idd-skill#3283, round 5)', () => {
  // Canonical commonmark.js actually keeps this whole example open (the
  // fresh paragraph "deep code" lazily continues into "text at zero",
  // and the trailing item stays a real nested list item) -- the rounds
  // 1-4 heuristic happened to get this one right (by accident: "deep
  // code" isn't itself block-start-shaped, so its "is the current/
  // previous line block-start-shaped" checks stayed silent). The round-5
  // stack has no paragraph-openness signal at all, so it pops on any
  // dedent regardless of what block type preceded it, landing on the
  // same (canonically imperfect) answer `main` already gives here --
  // confirmed byte-identical to `main`'s own compiled output for this
  // exact input. Not a regression (this issue's own bar, set after C1
  // critique round 4: no worse than `main`), just a known limitation to
  // record rather than silently lose track of.
  const body = [
    '- outer',
    '  - inner',
    '',
    '      deep code',
    'text at zero',
    '',
    '    - [not-a-link #7](https://example.com/should-be-code-7)',
    '',
  ].join('\n');
  assert.equal(maskMarkdownForScan(body).includes('not-a-link'), false);
});

test('maskMarkdownForScan recognizes a list item nested two levels deep under a wide ordered marker (Copilot review, PR #3424, round 6)', () => {
  // parseListItemMatch's own LIST_ITEM_PATTERN caps a recognized
  // marker's own leading indent at 0-3 ABSOLUTE columns -- correct for
  // a marker at the top level, but not relative to an already-open
  // container. Once an outer level's own content column reaches 4 (a
  // two-digit ordered marker like `10.` already does: 3 marker
  // characters + 1 space), a further-nested marker's own absolute
  // indent is necessarily >= 4 too, so the un-adjusted 0-3 cap always
  // rejected it -- even though CommonMark treats it as a real nested
  // list item, not indented code. Verified against commonmark.js: the
  // whole thing stays open list nesting, and the trailing link is
  // real. Also confirmed non-regressing (this exact input previously
  // matched `main`'s own wrong answer here, unlike the round-5
  // trade-off cases above, which stay unchanged).
  const body = [
    '10. outer',
    '      - inner',
    '',
    '          - [workshop](docs/workshop/README.md)',
    '',
  ].join('\n');
  assert.equal(maskMarkdownForScan(body), body);
});

test('maskMarkdownForScan still masks indented code that is too deep even for a further-nested list item', () => {
  // Control for the test above: relative-column recognition must still
  // reject a marker indented too far past the enclosing level's own
  // content column (>= 4 relative columns) to open a further-nested
  // item -- that content is genuinely indented code, unchanged by the
  // round-6 fix.
  const body = ['10. outer', '', '          deep code #1'].join('\n');
  const masked = maskMarkdownForScan(body);
  assert.equal(masked.includes('deep code'), false);
  assert.equal(masked.includes('10. outer'), true);
});

test('maskMarkdownForScan does not treat a backslash-escaped backtick pair as a code span', () => {
  const body = 'text \\`escaped #1\\` tail';
  assert.equal(maskMarkdownForScan(body), body);
});

test('findInlineCodeRanges treats backslashes before a closer as code content', () => {
  const text = '\\' + '`' + '`foo- bar' + '\\' + '`';
  assert.deepEqual(findInlineCodeRanges(text, 0, text.length), [
    { start: 2, end: text.length },
  ]);
});

test('findInlineCodeRanges keeps the unescaped suffix of an escaped run as a delimiter', () => {
  const text = '\\' + '`' + '`foo`';
  assert.deepEqual(findInlineCodeRanges(text, 0, text.length), [
    { start: 2, end: 7 },
  ]);
});

test('maskMarkdownForScan masks a double-backtick code span', () => {
  const body = 'see ``code #1`` end';
  assert.equal(maskMarkdownForScan(body), 'see             end');
});

test('maskMarkdownForScan normalizes a CRLF body to LF-only, keeping the same line count', () => {
  const body = 'line1\r\nline2\r\nline3';
  const masked = maskMarkdownForScan(body);
  assert.equal(masked.includes('\r'), false);
  assert.equal(masked.split('\n').length, body.split(/\r\n/).length);
  assert.equal(masked, 'line1\nline2\nline3');
});

test('maskMarkdownForScan keeps an HTML comment by default (markers are HTML comments)', () => {
  const body = 'before <!-- marker #1 --> after';
  assert.equal(maskMarkdownForScan(body), body);
});

test('maskMarkdownForScan masks an HTML comment when htmlComments: "mask" is requested', () => {
  const body = 'before <!-- marker #1 --> after';
  assert.equal(
    maskMarkdownForScan(body, { htmlComments: 'mask' }),
    `before ${' '.repeat('<!-- marker #1 -->'.length)} after`,
  );
});

test('maskMarkdownForScan keeps inline code when inlineCode: "keep" is requested, but still masks fenced/indented blocks', () => {
  const body = ['see `code #1` here', '```', 'fenced #2', '```'].join('\n');
  const masked = maskMarkdownForScan(body, { inlineCode: 'keep' });
  assert.equal(
    masked,
    ['see `code #1` here', '   ', '         ', '   '].join('\n'),
  );
});

test('maskMarkdownForScan ignores a literal <!-- inside a kept inline code span as a comment opener (Copilot review, PR #3424)', () => {
  // inlineCode: 'keep' leaves the code span's own text visible in the
  // output, but a caller that also masks HTML comments must not read a
  // `<!--` that appears only inside that (unmasked) code span as a real
  // comment opener -- doing so would mask everything up to the next
  // real `-->`, hiding genuine content the same way an unmasked fenced
  // or indented code region's own `<!--` never would.
  const body = ['`<!--`', 'real content', '-->'].join('\n');
  const masked = maskMarkdownForScan(body, {
    inlineCode: 'keep',
    htmlComments: 'mask',
  });
  assert.equal(masked.includes('real content'), true);
  // The inline code span's own text stays visible (inlineCode: 'keep').
  assert.equal(masked.includes('`<!--`'), true);
});

test('mergeMarkdownCodeRanges coalesces overlapping and touching ranges, sorted by start', () => {
  assert.deepEqual(
    mergeMarkdownCodeRanges([
      { start: 10, end: 15 },
      { start: 0, end: 5 },
      { start: 5, end: 8 },
    ]),
    [
      { start: 0, end: 8 },
      { start: 10, end: 15 },
    ],
  );
});

test('maskMarkdownForScan excludes an inline-code-quoted "<!--" from htmlComments masking even when inlineCode: "keep" (#3282)', () => {
  // #2711/PR #2735 round-2 case, now exercised at the entry-point level:
  // findHtmlCommentRanges's own ignoredOpenerRanges must exclude a `<!--`
  // sitting inside an inline code span regardless of whether inline code
  // itself is masked in the final output -- otherwise a quoted `` `<!--` ``
  // example is wrongly read as a real, unterminated HTML comment opener
  // and masks through EOF.
  const body = 'see `<!--` then real text\nmore';
  assert.equal(
    maskMarkdownForScan(body, {
      inlineCode: 'keep',
      htmlComments: 'mask',
      htmlBlocks: 'mask',
    }),
    body,
  );
});

test('findHtmlCommentRanges does not mask a mid-line unterminated "<!--" inside a Markdown link title (#3282 Copilot review, PR #3413, gap-2767-09)', () => {
  // GitHub renders this exact shape (confirmed via `gh api markdown`) with
  // the link title's own "<!--" kept as literal text and the following
  // "Maintainer decision" line as an ordinary, visible paragraph -- a
  // mid-line "<!--" is neither a valid inline raw-HTML comment (that
  // grammar requires a matching "-->") nor a CommonMark HTML-block type-2
  // opener (which requires the "<!--" to be the first non-whitespace
  // content of its own line). Before this fix, an unterminated opener
  // masked through end-of-text regardless of position, swallowing the
  // decision line.
  const body =
    'See [draft notes](https://example.com/doc "<!-- still drafting") for background.\n\nMaintainer decision (#100, 2026-09-01): adopt option A.\n';
  assert.deepEqual(findHtmlCommentRanges(body), []);
});

test('findHtmlCommentRanges still masks a genuine line-start unterminated "<!--" through end-of-text', () => {
  // The CommonMark HTML-block type-2 case this file's doc comments
  // describe (#2662/#2711): an issue-template author's own hidden
  // scaffolding comment, opened at the very start of a line with no
  // closing "-->" anywhere later, still extends through EOF exactly as
  // before -- this fix narrows the unterminated case to non-line-start
  // openers only, it does not remove the line-start behavior.
  const body =
    '<!-- guidance for authors\n\nMaintainer decision: adopt option A.\n';
  assert.deepEqual(findHtmlCommentRanges(body), [
    { start: 0, end: body.length },
  ]);
});

test('findHtmlCommentRanges still masks a genuine line-start unterminated "<!--" indented up to 3 spaces', () => {
  const body = '   <!-- guidance for authors\nmore text\n';
  assert.deepEqual(findHtmlCommentRanges(body), [
    { start: 3, end: body.length },
  ]);
});

test('findHtmlCommentRanges does not mask a "<!--" indented 4+ spaces (an indented code block, not an HTML block opener)', () => {
  const body = '    <!-- guidance for authors\nmore text\n';
  assert.deepEqual(findHtmlCommentRanges(body), []);
});

test('findHtmlCommentRanges still masks a mid-line "<!--" when it is properly terminated with "-->"', () => {
  const body = 'before <!-- real comment --> after';
  assert.deepEqual(findHtmlCommentRanges(body), [{ start: 7, end: 28 }]);
});

test('findHtmlCommentRanges still masks a line-start unterminated "<!--" nested inside a blockquote container (#3282 Copilot review round 2, PR #3413)', () => {
  // `gh api markdown` confirms "> <!-- x\n\nAfter" renders as an empty
  // blockquote -- the comment swallows the rest of the document exactly
  // like a bare line-start opener. Round 1 of this fix only checked the
  // raw physical line's own leading spaces, so a blockquote's own ">"
  // prefix wrongly defeated the block-opener check and left this case
  // unmasked.
  const body = '> <!-- x\n\nAfter, Maintainer decision here.\n';
  assert.deepEqual(findHtmlCommentRanges(body), [
    { start: 2, end: body.length },
  ]);
});

test('findHtmlCommentRanges still masks a line-start unterminated "<!--" opening a list item', () => {
  // "- <!-- x\n\nAfter" renders as an empty list item (confirmed via
  // `gh api markdown`) -- the list marker's own required spacing does
  // not defeat the block-opener check.
  const body = '- <!-- x\n\nAfter, Maintainer decision here.\n';
  assert.deepEqual(findHtmlCommentRanges(body), [
    { start: 2, end: body.length },
  ]);
});

test('findHtmlCommentRanges still masks a line-start unterminated "<!--" opening a list item inside a blockquote', () => {
  const body = '> - <!-- x\n\nAfter, Maintainer decision here.\n';
  assert.deepEqual(findHtmlCommentRanges(body), [
    { start: 4, end: body.length },
  ]);
});

test('findHtmlCommentRanges does not mask a mid-line unterminated "<!--" inside a link title even when the link sits inside a list item', () => {
  // Confirms the container-aware opener check does not overcorrect: a
  // "<!--" that is not the first thing after the list marker's own
  // spacing (here, `See [x](url "<!--` follows real prose) stays
  // ordinary prose, matching `gh api markdown`'s rendering of this exact
  // body (the link title renders literally, and the following sentence
  // renders as its own paragraph).
  const body = '- See [x](url "<!-- t")\n\nAfter, Maintainer decision here.\n';
  assert.deepEqual(findHtmlCommentRanges(body), []);
});

test('findHtmlCommentRanges still masks a list-marker opener padded with up to 4 columns of spacing', () => {
  // CommonMark's list-item rule bounds a marker's own required padding to
  // 1-4 columns; `gh api markdown` confirms "-    <!-- x" (4 spaces)
  // still swallows the rest of the document, same as 1 space.
  const body = '-    <!-- x\n\nAfter, Maintainer decision here.\n';
  assert.deepEqual(findHtmlCommentRanges(body), [
    { start: 5, end: body.length },
  ]);
});

test('findHtmlCommentRanges does not mask a "<!--" padded 5+ columns after a list marker (CodeRabbit review, PR #3413)', () => {
  // Five or more columns of padding after a list marker is not "the
  // marker's own required spacing" per CommonMark -- it starts an
  // indented code block nested inside the list item instead. `gh api
  // markdown` confirms "-     <!-- x" (5 spaces) renders as a literal
  // `<pre><code>` block inside the `<li>`, with later content rendering
  // as its own paragraph OUTSIDE the list -- not swallowed. Before this
  // fix, reusing the list-item regex's unbounded "[ \\t]+" padding group
  // wrongly treated any run length as valid marker spacing.
  const body = '-     <!-- x\n\nAfter, Maintainer decision here.\n';
  assert.deepEqual(findHtmlCommentRanges(body), []);
});

test('findHtmlCommentRanges still masks a list-marker opener padded with a single tab', () => {
  // A tab right after a 1-column marker expands to fill columns 2-4 (the
  // usual 4-column tab-stop rule), landing within the valid 1-4 column
  // range -- `gh api markdown` confirms "-\t<!-- x" still swallows the
  // rest of the document.
  const body = '-\t<!-- x\n\nAfter, Maintainer decision here.\n';
  assert.deepEqual(findHtmlCommentRanges(body), [
    { start: 2, end: body.length },
  ]);
});

test('findHtmlCommentRanges still masks an unterminated "<!--" on a list-item continuation line indented to the inherited content column (Copilot review round 3, PR #3413)', () => {
  // "-    item" opens a list item whose content column is 5 (marker "-"
  // plus its own 4-column padding); a following line with no marker of
  // its own, indented to exactly that column, is still a valid
  // block-opener position within the list item's content zone. `gh api
  // markdown` confirms "-    item\n     <!-- x\n\nAfter" swallows the
  // rest of the document -- neither the literal "<!--" text nor the
  // "After" paragraph render. Before this fix, the position check only
  // examined the physical line in isolation and had no inherited-indent
  // awareness, so this continuation opener was wrongly left unmasked.
  const body = '-    item\n     <!-- x\n\nAfter, Maintainer decision here.\n';
  assert.deepEqual(findHtmlCommentRanges(body), [
    { start: 15, end: body.length },
  ]);
});

test('findHtmlCommentRanges does not mask a "<!--" over-indented 4+ columns past the inherited list-content indent', () => {
  // 9 columns of indentation (content column 5 plus 4 more) is beyond
  // the "at most 3 extra columns" a continuation opener allows -- `gh
  // api markdown` confirms this renders the "<!--" as literal text
  // inside the list item's own paragraph, with "After" rendering as its
  // own separate paragraph outside the list (not swallowed).
  const body =
    '-    item\n         <!-- x\n\nAfter, Maintainer decision here.\n';
  assert.deepEqual(findHtmlCommentRanges(body), []);
});

test('findHtmlCommentRanges still masks an under-indented line that exits the list item as a fresh top-level opener', () => {
  // 2 columns of indentation is below the list item's own content
  // column (5), so this line no longer continues that item's content
  // zone -- but 2 columns is still within the ordinary top-level "at
  // most 3 leading spaces" rule, so it opens a fresh, unrelated
  // top-level HTML block instead. `gh api markdown` confirms this still
  // swallows the rest of the document (no literal "<!--" text and no
  // "After" paragraph render).
  const body = '-    item\n  <!-- x\n\nAfter, Maintainer decision here.\n';
  assert.deepEqual(findHtmlCommentRanges(body), [
    { start: 12, end: body.length },
  ]);
});

test("findHtmlCommentRanges does not let a fenced example's own list-marker-shaped content leak an inherited indent past the fence (Copilot review round 4, PR #3413)", () => {
  // A fenced example's own "- x" line is literal demonstration text, not
  // a real list item -- but without freezing the list-content-indent
  // tracker across the fence, it could still spuriously adopt
  // contentIndent 2, and if the closing fence delimiter happens to be
  // indented to that same column (2), the tracker's own indentation-drop
  // reset (a strict "<", not "<=") never fires to clear it, leaking the
  // spurious indent to a later top-level line at column 5 (2 inherited +
  // 3 extra). `gh api markdown` confirms this exact body does NOT
  // swallow the rest of the document -- the "<!--" line renders as its
  // own top-level indented code block, unrelated to any list, and
  // "After" renders as its own paragraph.
  const body =
    '```\n- x\n  ```\n     <!-- trigger\n\nAfter, Maintainer decision here.\n';
  assert.deepEqual(findHtmlCommentRanges(body), []);
});

test('findHtmlCommentRanges still masks a list-continuation opener indented with a tab (Copilot review round 5, PR #3413)', () => {
  // "- item" opens a list item with content column 2; a following line
  // indented with a single tab (expanding to column 4 via the usual
  // tab-stop rule) reaches that column plus 2 extra columns, still
  // within the "at most 3 extra columns" a continuation opener allows.
  // `gh api markdown` confirms "- item\n\t<!-- x\n\nAfter" swallows the
  // rest of the document. Before this fix, the continuation check
  // rejected any non-space character (including a tab) outright, even
  // though indentationColumns -- and the tracker's own contentIndent --
  // are already tab-aware.
  const body = '- item\n\t<!-- x\n\nAfter, Maintainer decision here.\n';
  assert.deepEqual(findHtmlCommentRanges(body), [
    { start: 8, end: body.length },
  ]);
});

test("findHtmlCommentRanges does not let a raw HTML block's own list-marker-shaped content leak an inherited indent past it (Copilot review round 6, PR #3413)", () => {
  // A raw/generic HTML block's own content (here, "<div>" followed by a
  // "- example" line) is never parsed as Markdown -- "- example" is
  // literal text, not a real list item -- but without freezing the
  // list-content-indent tracker across it too (the same reason it
  // already freezes across a fenced range), it could still spuriously
  // adopt contentIndent 2. The blank line after "- example" ends the
  // HTML block per CommonMark, so a later top-level line at column 5 (2
  // inherited + 3 extra) must NOT be read as a list continuation. `gh
  // api markdown` confirms this exact body does not swallow the rest of
  // the document: the "<!--" line renders as its own top-level indented
  // code block, unrelated to any list, and "After" renders as its own
  // paragraph.
  const body =
    '<div>\n- example\n\n     <!-- trigger\nAfter, Maintainer decision here.\n';
  assert.deepEqual(findHtmlCommentRanges(body), []);
});

test('findHtmlCommentRanges still masks an unterminated "<!--" sitting anywhere inside an already-open raw HTML block (Copilot review round 7, PR #3413)', () => {
  // "<div><!-- trigger" -- the "<!--" is not itself at a fresh
  // block-start position (it follows "<div>" mid-line), but it is
  // already inside the "<div>" block's own extent, and raw HTML block
  // content is never reparsed once open. `gh api markdown` confirms
  // this swallows the rest of the document (renders as an empty
  // "<div></div>"). The position-only opener check alone can never
  // recognize this shape, since the "<!--" here opens nothing of its
  // own -- it is unrelated content already covered by the "<div>"
  // block findHtmlBlockRanges itself already detects.
  const body = '<div><!-- trigger\nAfter, Maintainer decision here.\n';
  assert.deepEqual(findHtmlCommentRanges(body), [
    { start: 5, end: body.length },
  ]);
});

test('findHtmlCommentRanges still masks an unterminated "<!--" inside an open raw HTML block even across a blank line', () => {
  // Confirms the existing "extend to end-of-text" simplification for an
  // unterminated comment (established since the first #3282 fix, and
  // already verified past a blockquote's own blank line) also holds
  // for this new shape: `gh api markdown` confirms
  // "<div><!-- trigger\n\nAfter" still renders as an empty "<div></div>",
  // not stopping at the blank line.
  const body = '<div><!-- trigger\n\nAfter, Maintainer decision here.\n';
  assert.deepEqual(findHtmlCommentRanges(body), [
    { start: 5, end: body.length },
  ]);
});

// Issue #3704: the custom (CommonMark type 7) HTML block opener patterns
// used to backtrack cubically on an unclosed tag followed by a long run of
// blanks (and, for the line pattern, on a complete tag followed by text),
// because three adjacent quantifiers (`[ \t]+`, `[^<>]*?`, `[ \t]*`) could
// all match the same whitespace. Observed 2026-10-01 on the old patterns:
// about 7 s for a 4,000-blank run through every entry point below, against
// a few milliseconds for the rewrite at 100,000.
// Each guard times the 4,000-blank call and asserts its ceiling before the
// 100,000-blank call runs, so a regression to the old shape fails after
// about 7 s instead of hanging the suite. The ceiling stays far above the
// rewritten cost to ride out a loaded shared host; on a failure here,
// rerun this file alone before suspecting a regression.
const HTML_OPENER_LINEAR_CEILING_MS = 2000;
const HTML_OPENER_BLANK_RUN_SIZES = [4000, 100_000];

function assertHtmlOpenerLinear(
  label: string,
  buildText: (blanks: string) => string,
  run: (text: string) => unknown,
): void {
  for (const size of HTML_OPENER_BLANK_RUN_SIZES) {
    const text = buildText(' '.repeat(size));
    const start = performance.now();
    run(text);
    const elapsedMs = performance.now() - start;
    assert.ok(
      elapsedMs < HTML_OPENER_LINEAR_CEILING_MS,
      `${label} took ${Math.round(elapsedMs)} ms for a ${size}-blank run (ceiling ${HTML_OPENER_LINEAR_CEILING_MS} ms)`,
    );
  }
}

test('findHtmlBlockRanges stays linear on an unclosed custom tag opener followed by blanks (#3704)', () => {
  assertHtmlOpenerLinear(
    'findHtmlBlockRanges',
    (blanks) => `<a${blanks}`,
    (text) => findHtmlBlockRanges(text),
  );
});

test('findHtmlBlockRanges stays linear on an unclosed custom tag opener after a blank line (#3704)', () => {
  assertHtmlOpenerLinear(
    'findHtmlBlockRanges',
    (blanks) => `para\n\n<a${blanks}`,
    (text) => findHtmlBlockRanges(text),
  );
});

test('findHtmlBlockRanges stays linear on an unclosed custom tag opener as a list item after a paragraph (#3704)', () => {
  assertHtmlOpenerLinear(
    'findHtmlBlockRanges',
    (blanks) => `para\n- <a${blanks}`,
    (text) => findHtmlBlockRanges(text),
  );
});

test('findHtmlBlockRanges stays linear on a complete custom tag followed by text after a long blank run (#3704)', () => {
  assertHtmlOpenerLinear(
    'findHtmlBlockRanges',
    (blanks) => `<span${blanks}>x`,
    (text) => findHtmlBlockRanges(text),
  );
});

test('findHtmlBlockRanges stays linear on a complete custom tag followed by text after a blank line (#3704)', () => {
  assertHtmlOpenerLinear(
    'findHtmlBlockRanges',
    (blanks) => `para\n\n<span${blanks}>x`,
    (text) => findHtmlBlockRanges(text),
  );
});

test("maskMarkdownForScan with htmlBlocks 'mask' stays linear on an unclosed custom tag opener followed by blanks (#3704)", () => {
  assertHtmlOpenerLinear(
    "maskMarkdownForScan({ htmlBlocks: 'mask' })",
    (blanks) => `<a${blanks}`,
    (text) => maskMarkdownForScan(text, { htmlBlocks: 'mask' }),
  );
});

// Each text puts a backtick next to the crafted line, so
// `findInlineCodeRanges` asks `findMarkdownBlockBoundary` about it (the
// shared pattern, on the opening line, on a lazily continued line, or on an
// earlier line). A bare crafted line with no backtick never reaches it.
const HTML_OPENER_BACKTICK_SHAPES: readonly {
  readonly label: string;
  readonly buildText: (blanks: string) => string;
}[] = [
  {
    label: 'a code span after the opener on one line',
    buildText: (blanks) => `<a${blanks}\`x\``,
  },
  {
    label: 'a list item holding the opener and a code span',
    buildText: (blanks) => `- <a${blanks}\`x\``,
  },
  {
    label: 'a blockquote holding the opener and a code span',
    buildText: (blanks) => `> <a${blanks}\`x\``,
  },
  {
    label: 'an unmatched backtick line before the opener line',
    buildText: (blanks) => `\`x\n<a${blanks}\n`,
  },
  {
    label: 'a quoted opener line followed by a quoted code span line',
    buildText: (blanks) => `> <a${blanks}\n> \`x\`\n`,
  },
];

for (const { label, buildText } of HTML_OPENER_BACKTICK_SHAPES) {
  test(`maskMarkdownForScan with default options stays linear on ${label} (#3704)`, () => {
    assertHtmlOpenerLinear('maskMarkdownForScan', buildText, (text) =>
      maskMarkdownForScan(text),
    );
  });

  test(`findMarkdownCodeRanges stays linear on ${label} (#3704)`, () => {
    assertHtmlOpenerLinear('findMarkdownCodeRanges', buildText, (text) =>
      findMarkdownCodeRanges(text),
    );
  });
}

// The two patterns before issue #3704, kept verbatim as the reference the
// rewritten patterns must agree with on every string.
const OLD_CUSTOM_HTML_BLOCK_START_PATTERN =
  /^ {0,3}<\/?[A-Za-z][A-Za-z0-9-]*(?:[ \t]+[^<>]*?)?[ \t]*\/?>/u;
const OLD_CUSTOM_HTML_BLOCK_START_LINE_PATTERN =
  /^ {0,3}<\/?[A-Za-z][A-Za-z0-9-]*(?:[ \t]+[^<>]*?)?[ \t]*\/?>[ \t]*$/u;

test('the custom HTML block opener patterns accept exactly the strings the pre-#3704 patterns accepted (all strings of length 0 to 7)', () => {
  const alphabet = ['<', '>', '/', 'a', '-', ' ', '\t', '"'];
  const maxLength = 7;
  const pairs = [
    {
      name: 'MARKDOWN_CUSTOM_HTML_BLOCK_START_PATTERN',
      oldPattern: OLD_CUSTOM_HTML_BLOCK_START_PATTERN,
      newPattern: MARKDOWN_CUSTOM_HTML_BLOCK_START_PATTERN,
      matches: 0,
      disagreements: [] as string[],
    },
    {
      name: 'MARKDOWN_CUSTOM_HTML_BLOCK_START_LINE_PATTERN',
      oldPattern: OLD_CUSTOM_HTML_BLOCK_START_LINE_PATTERN,
      newPattern: MARKDOWN_CUSTOM_HTML_BLOCK_START_LINE_PATTERN,
      matches: 0,
      disagreements: [] as string[],
    },
  ];
  let total = 0;
  const visit = (candidate: string): void => {
    total += 1;
    for (const pair of pairs) {
      const oldAccepts = pair.oldPattern.test(candidate);
      if (oldAccepts) {
        pair.matches += 1;
      }
      if (oldAccepts !== pair.newPattern.test(candidate)) {
        pair.disagreements.push(JSON.stringify(candidate));
      }
    }
    if (candidate.length === maxLength) {
      return;
    }
    for (const character of alphabet) {
      visit(candidate + character);
    }
  };
  visit('');

  // 8^0 + 8^1 + ... + 8^7: the enumeration really covered every string.
  assert.equal(total, 2_396_745);
  for (const pair of pairs) {
    assert.deepEqual(
      pair.disagreements.slice(0, 10),
      [],
      `${pair.name} disagrees with its pre-#3704 text on ${pair.disagreements.length} string(s)`,
    );
    // Both classes must occur, or the agreement above proves nothing.
    assert.ok(pair.matches > 0, `${pair.name}: no matching string enumerated`);
    assert.ok(
      pair.matches < total,
      `${pair.name}: no non-matching string enumerated`,
    );
  }
});

// #3705: findInlineCodeSpans replaced one regular expression whose cost grew
// with the cube of a backtick run's length. It must reproduce that
// expression's matches exactly, so the expression is kept here, verbatim, as
// the reference every comparison below runs against.
const REFERENCE_INLINE_CODE_SPAN_PATTERN =
  /(`+)((?:(?!\1)[^\r\n]|\r?\n(?![ \t]*\r?\n))+?)\1/g;

type InlineCodeSpanShape = {
  index: number;
  ticks: string;
  inner: string;
  end: number;
};

function referenceInlineCodeSpans(text: string): InlineCodeSpanShape[] {
  return [...text.matchAll(REFERENCE_INLINE_CODE_SPAN_PATTERN)].map((match) => {
    const index = match.index ?? 0;
    return {
      index,
      ticks: match[1],
      inner: match[2],
      end: index + match[0].length,
    };
  });
}

function sameInlineCodeSpans(
  left: readonly InlineCodeSpanShape[],
  right: readonly InlineCodeSpanShape[],
): boolean {
  return (
    left.length === right.length &&
    left.every((span, position) => {
      const other = right[position];
      return (
        other !== undefined &&
        span.index === other.index &&
        span.ticks === other.ticks &&
        span.inner === other.inner &&
        span.end === other.end
      );
    })
  );
}

/**
 * Every string of up to `maxLength` symbols over `symbols` (a symbol may be
 * longer than one UTF-16 unit), the empty string included, compared span for
 * span with the reference.
 */
function sweepInlineCodeSpans(
  symbols: readonly string[],
  maxLength: number,
): { strings: number; withMatch: number; mismatches: string[] } {
  let strings = 0;
  let withMatch = 0;
  const mismatches: string[] = [];
  const visit = (text: string, length: number): void => {
    strings += 1;
    const expected = referenceInlineCodeSpans(text);
    if (expected.length > 0) withMatch += 1;
    if (!sameInlineCodeSpans(expected, findInlineCodeSpans(text))) {
      mismatches.push(text);
    }
    if (length === maxLength) return;
    for (const symbol of symbols) visit(text + symbol, length + 1);
  };
  visit('', 0);
  return { strings, withMatch, mismatches };
}

const INLINE_CODE_SPAN_SWEEPS = [
  {
    name: 'up to 8 over backtick, a, newline, space and tab',
    symbols: ['`', 'a', '\n', ' ', '\t'],
    maxLength: 8,
    strings: 488_281,
    atLeastWithMatch: 171_589,
  },
  {
    name: 'up to 7 over those and carriage return',
    symbols: ['`', 'a', '\n', ' ', '\t', '\r'],
    maxLength: 7,
    strings: 335_923,
    atLeastWithMatch: 52_122,
  },
  {
    // A wider alphabet: an implementation that treats any whitespace as a
    // blank line passes the two sweeps above and still differs here.
    name: 'up to 5 over backtick, a, newline, carriage return, space, tab, form feed, U+00A0, U+2028 and U+1F600',
    symbols: [
      '`',
      'a',
      '\n',
      '\r',
      ' ',
      '\t',
      '\f',
      '\u00a0',
      '\u2028',
      '\u{1F600}',
    ],
    maxLength: 5,
    strings: 111_111,
    atLeastWithMatch: 4_357,
  },
  {
    // Long runs of backticks, which the sweeps with more symbols cannot reach.
    name: 'up to 12 over backtick, a and newline',
    symbols: ['`', 'a', '\n'],
    maxLength: 12,
    strings: 797_161,
    atLeastWithMatch: 600_227,
  },
] as const;

for (const sweep of INLINE_CODE_SPAN_SWEEPS) {
  test(`findInlineCodeSpans matches the pre-#3705 pattern on every string ${sweep.name} (#3705)`, () => {
    const { strings, withMatch, mismatches } = sweepInlineCodeSpans(
      sweep.symbols,
      sweep.maxLength,
    );
    // The enumeration really covered every string.
    assert.equal(strings, sweep.strings);
    assert.deepEqual(
      mismatches.slice(0, 5),
      [],
      `${mismatches.length} string(s) differ from the reference`,
    );
    // Enough strings hold a span for the agreement above to prove something.
    assert.ok(
      withMatch >= sweep.atLeastWithMatch,
      `only ${withMatch} string(s) hold a span (expected at least ${sweep.atLeastWithMatch})`,
    );
  });
}

const INLINE_CODE_SPAN_EXAMPLES: ReadonlyArray<
  readonly [string, readonly InlineCodeSpanShape[]]
> = [
  ['``a```', [{ index: 0, ticks: '``', inner: 'a', end: 5 }]],
  ['```a``', [{ index: 0, ticks: '``', inner: '`a', end: 6 }]],
  ['````a``', [{ index: 1, ticks: '``', inner: '`a', end: 7 }]],
  ['``a`', [{ index: 1, ticks: '`', inner: 'a', end: 4 }]],
  ['`a\nb`', [{ index: 0, ticks: '`', inner: 'a\nb', end: 5 }]],
  // A blank line ends the paragraph, so a span cannot cross it.
  ['`a\n\nb`', []],
  ['`a\r\nb`', [{ index: 0, ticks: '`', inner: 'a\r\nb', end: 6 }]],
  // A carriage return without a line feed cannot be inside a span.
  ['`a\rb`', []],
  // A form feed is not a blank-line character.
  ['`\n\f\n`', [{ index: 0, ticks: '`', inner: '\n\f\n', end: 5 }]],
  // The inner text needs at least one character.
  ['``', []],
  // The rest of a longer closing run opens the next span.
  [
    '`a``b`',
    [
      { index: 0, ticks: '`', inner: 'a', end: 3 },
      { index: 3, ticks: '`', inner: 'b', end: 6 },
    ],
  ],
];

for (const [text, expected] of INLINE_CODE_SPAN_EXAMPLES) {
  test(`findInlineCodeSpans(${JSON.stringify(text)}) keeps the pre-#3705 result (#3705)`, () => {
    assert.deepEqual(findInlineCodeSpans(text), expected);
    // The table itself is checked against the old pattern, not just the new code.
    assert.deepEqual(referenceInlineCodeSpans(text), expected);
  });
}

test('stripMarkdownCodeRegions blanks the inside of a span but keeps its backticks and its line breaks (#3705)', () => {
  // blankFencedCodeBlocks turns the CRLF of `\r\r\n` into LF, which leaves
  // a CRLF inside the span. The letters and the tab become spaces, and the
  // CRLF stays as it is.
  assert.equal(stripMarkdownCodeRegions('x `a\r\r\nb\tc` y'), 'x ` \r\n   ` y');
});

test('stripMarkdownCodeRegions equals the pre-#3705 replace on every string up to 6 over backtick, a, newline, carriage return, space and tab (#3705)', () => {
  const symbols = ['`', 'a', '\n', '\r', ' ', '\t'];
  let total = 0;
  const mismatches: string[] = [];
  const visit = (text: string, length: number): void => {
    total += 1;
    const expected = blankFencedCodeBlocks(text).replace(
      REFERENCE_INLINE_CODE_SPAN_PATTERN,
      (_match, ticks: string, inner: string) =>
        `${ticks}${inner.replace(/[^\r\n]/g, ' ')}${ticks}`,
    );
    if (stripMarkdownCodeRegions(text) !== expected) mismatches.push(text);
    if (length === 6) return;
    for (const symbol of symbols) visit(text + symbol, length + 1);
  };
  visit('', 0);
  // 6^0 + 6^1 + ... + 6^6: the enumeration really covered every string.
  assert.equal(total, 55_987);
  assert.deepEqual(
    mismatches.slice(0, 5),
    [],
    `${mismatches.length} string(s) differ from the old replace`,
  );
});

test('findInlineCodeSpans matches the pre-#3705 pattern on seeded random strings of long runs (#3705)', () => {
  // A small seeded generator (mulberry32): the same strings on every run.
  let state = 0x3705;
  const random = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
  const pick = (count: number): number => Math.floor(random() * count);
  const separators = [
    'a',
    ' ',
    '\t',
    '\n',
    '\r',
    '\r\n',
    '\n\n',
    '\n \n',
    '\n\t\r\n',
    '\r\r\n',
    '\u2028',
    '\f',
    '\u00a0',
    '\u{1F600}',
    '',
  ];
  const mismatches: string[] = [];
  let withMatch = 0;
  const cases = 20_000;
  for (let made = 0; made < cases; made += 1) {
    let text = '';
    while (text.length < 200 && random() < 0.97) {
      text += '`'.repeat(1 + pick(20));
      text += separators[pick(separators.length)] ?? '';
    }
    const expected = referenceInlineCodeSpans(text);
    if (expected.length > 0) withMatch += 1;
    if (!sameInlineCodeSpans(expected, findInlineCodeSpans(text))) {
      mismatches.push(text);
    }
  }
  assert.deepEqual(
    mismatches.slice(0, 3),
    [],
    `${mismatches.length} string(s) differ from the reference`,
  );
  assert.ok(withMatch > cases / 10, `only ${withMatch} string(s) hold a span`);
});

// #3705: the inline code span pattern cost about the cube of a backtick run's
// length when the run had no closer: 11 s for 4,000 backticks, where the
// scanner now needs a few milliseconds. Each test times its first, smaller
// size and asserts it before the 100,000 call, so a regression fails after
// seconds instead of hanging the suite. The ceiling stays far above the
// measured cost to ride out a loaded shared host; on a failure here, rerun
// this file alone before suspecting a regression.
const INLINE_CODE_SPAN_LINEAR_CEILING_MS = 2000;
const INLINE_CODE_SPAN_LARGE_RUN = 100_000;

test('findInlineCodeRanges stays linear on distinct unmatched runs across nested quote lines (#4563)', () => {
  for (const size of [100, 1000]) {
    const text = Array.from(
      { length: size },
      (_, index) => `> > x${'`'.repeat(index + 1)}y`,
    ).join('\n');
    const start = performance.now();
    const ranges = findInlineCodeRanges(text, 0, text.length);
    const elapsedMs = performance.now() - start;
    assert.ok(
      elapsedMs < INLINE_CODE_SPAN_LINEAR_CEILING_MS,
      `findInlineCodeRanges took ${Math.round(elapsedMs)} ms for ${size} distinct unmatched runs`,
    );
    assert.deepEqual(ranges, []);
  }
});

test('findInlineCodeRanges stays linear on matched spans across quote lines (#4563)', () => {
  const count = 1000;
  const text = Array.from(
    { length: count },
    (_, index) => `> \`code-${index}\``,
  ).join('\n');
  const start = performance.now();
  const ranges = findInlineCodeRanges(text, 0, text.length);
  const elapsedMs = performance.now() - start;
  assert.ok(
    elapsedMs < INLINE_CODE_SPAN_LINEAR_CEILING_MS,
    `findInlineCodeRanges took ${Math.round(elapsedMs)} ms for ${count} matched spans`,
  );
  assert.equal(ranges.length, count);
});

function assertStripLinear(
  label: string,
  firstSize: number,
  buildText: (size: number) => string,
  expectResult?: (text: string, stripped: string) => void,
): void {
  for (const size of [firstSize, INLINE_CODE_SPAN_LARGE_RUN]) {
    const text = buildText(size);
    const start = performance.now();
    const stripped = stripMarkdownCodeRegions(text);
    const elapsedMs = performance.now() - start;
    assert.ok(
      elapsedMs < INLINE_CODE_SPAN_LINEAR_CEILING_MS,
      `${label} took ${Math.round(elapsedMs)} ms for n = ${size} (ceiling ${INLINE_CODE_SPAN_LINEAR_CEILING_MS} ms)`,
    );
    expectResult?.(text, stripped);
  }
}

const expectUnchanged = (text: string, stripped: string): void => {
  assert.equal(stripped, text);
};

test('stripMarkdownCodeRegions stays linear on an unclosed backtick run before a letter and a newline (#3705)', () => {
  assertStripLinear(
    'stripMarkdownCodeRegions',
    4000,
    (size) => `text ${'`'.repeat(size)}a\n`,
    expectUnchanged,
  );
});

test('stripMarkdownCodeRegions stays linear on an unclosed backtick run before a blank line, twice (#3705)', () => {
  assertStripLinear(
    'stripMarkdownCodeRegions',
    1200,
    (size) => `text ${'`'.repeat(size)}\n\ntext ${'`'.repeat(size)}\n`,
    expectUnchanged,
  );
});

test('stripMarkdownCodeRegions stays linear on a long backtick run followed by many one-backtick closers (#3705)', () => {
  // Spans are found here, so only the time is asserted.
  assertStripLinear(
    'stripMarkdownCodeRegions',
    1000,
    (size) => `text ${'`'.repeat(size)}${'a`'.repeat(size)}`,
  );
});

test('stripMarkdownCodeRegions stays linear on an unclosed backtick run before a lone carriage return (#3705)', () => {
  assertStripLinear(
    'stripMarkdownCodeRegions',
    4000,
    (size) => `text ${'`'.repeat(size)}a\rb`,
    expectUnchanged,
  );
});

// Both guards pass before and after the change (the old pattern takes 16 and
// 7 ms): they catch a replacement that does work per match in proportion to
// the text length, or that scans to the end of the text instead of stopping
// at a blank line.
test('stripMarkdownCodeRegions stays linear on many short spans (#3705)', () => {
  const text = '`a`\n'.repeat(25_000);
  const start = performance.now();
  const stripped = stripMarkdownCodeRegions(text);
  const elapsedMs = performance.now() - start;
  assert.ok(
    elapsedMs < INLINE_CODE_SPAN_LINEAR_CEILING_MS,
    `stripMarkdownCodeRegions took ${Math.round(elapsedMs)} ms for 25,000 short spans`,
  );
  assert.equal(stripped, '` `\n'.repeat(25_000));
});

test('stripMarkdownCodeRegions stays linear on many unclosed runs each followed by a blank line (#3705)', () => {
  const text = '``a\n\n'.repeat(25_000);
  const start = performance.now();
  const stripped = stripMarkdownCodeRegions(text);
  const elapsedMs = performance.now() - start;
  assert.ok(
    elapsedMs < INLINE_CODE_SPAN_LINEAR_CEILING_MS,
    `stripMarkdownCodeRegions took ${Math.round(elapsedMs)} ms for 25,000 unclosed runs`,
  );
  assert.equal(stripped, text);
});
