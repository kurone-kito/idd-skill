import assert from 'node:assert/strict';
import { test } from 'node:test';

import { GhPaginatedResponseLimitError } from '../src/scripts/gh-exec.mts';
import type {
  ChangedFilesDeps,
  ChangedFilesRecord,
} from '../src/scripts/low-risk-tier-files.mts';
import {
  changedFilesBoundToHead,
  readChangedFilesForWindow,
} from '../src/scripts/low-risk-tier-files.mts';
import type { ChangeRequestRenameFiles } from '../src/scripts/provider-adapter-github.mts';
import {
  createGithubProviderAdapter,
  listChangeRequestFilesForRenames,
} from '../src/scripts/provider-adapter-github.mts';

const OWNER = 'example-owner';
const REPO = 'example-repo';

/** The head commit every fixture reports unless a test says otherwise. */
const HEAD_A = 'a'.repeat(40);
/** Another head commit, for a head that moved while the pages were read. */
const HEAD_B = 'b'.repeat(40);

interface FixtureFile {
  path: string;
  changeType?: string;
}

/** One pull request: its files, split into the pages the server returns. */
interface FixturePullRequest {
  pages: FixtureFile[][];
  /** Defaults to the total number of files across the pages. */
  changedFiles?: number;
  /** The head every page reports; defaults to {@link HEAD_A}. */
  headRefOid?: unknown;
  /** Per-page heads that override `headRefOid`, indexed by page. */
  pageHeads?: unknown[];
}

interface GraphqlCall {
  query: string;
  variables: Record<string, string>;
  numbers: number[];
}

/**
 * A fake GraphQL server. It answers from per-number fixtures, addresses a
 * page by its cursor (`c<index>` is the cursor that opens page `<index>`),
 * and answers `null` for a number with no fixture. `failQuery` makes a whole
 * query throw, the way `gh api graphql` does on a partial `errors` response.
 */
function createFakeGraphql(
  fixtures: Record<number, FixturePullRequest>,
  failQuery: (call: GraphqlCall) => boolean = () => false,
) {
  const calls: GraphqlCall[] = [];
  const graphql: ChangedFilesDeps['graphql'] = (query, variables) => {
    const numbers = [...query.matchAll(/pr(\d+): pullRequest/g)].map((match) =>
      Number(match[1]),
    );
    const call = { query, variables, numbers };
    calls.push(call);
    if (failQuery(call)) {
      throw new Error('gh: simulated GraphQL failure');
    }
    const pageIndex =
      variables.after === undefined ? 0 : Number(variables.after.slice(1));
    const repository: Record<string, unknown> = {};
    for (const number of numbers) {
      const fixture = fixtures[number];
      if (fixture === undefined) {
        repository[`pr${number}`] = null;
        continue;
      }
      const total = fixture.pages.reduce((sum, page) => sum + page.length, 0);
      repository[`pr${number}`] = {
        headRefOid:
          fixture.pageHeads?.[pageIndex] ?? fixture.headRefOid ?? HEAD_A,
        changedFiles: fixture.changedFiles ?? total,
        files: {
          pageInfo: {
            hasNextPage: pageIndex + 1 < fixture.pages.length,
            endCursor: `c${pageIndex + 1}`,
          },
          nodes: (fixture.pages[pageIndex] ?? []).map((file) => ({
            path: file.path,
            changeType: file.changeType ?? 'MODIFIED',
          })),
        },
      };
    }
    return { data: { repository } };
  };
  return { graphql, calls };
}

/** A `renamedFiles` stub that records each call and answers from a map. */
function createRenamedStub(
  answers: Record<number, ChangeRequestRenameFiles | Error> = {},
) {
  const calls: [string, string, number][] = [];
  const renamedFiles: ChangedFilesDeps['renamedFiles'] = (
    owner,
    repo,
    number,
  ) => {
    calls.push([owner, repo, number]);
    const answer = answers[number];
    if (answer === undefined) {
      throw new Error(`unexpected REST read for ${number}`);
    }
    if (answer instanceof Error) {
      throw answer;
    }
    return answer;
  };
  return { renamedFiles, calls };
}

function complete(
  number: number,
  paths: string[],
  previousPaths: string[] = [],
  headRefOid: string | null = HEAD_A,
): ChangedFilesRecord {
  return { number, state: 'complete', paths, previousPaths, headRefOid };
}

function unknown(number: number): ChangedFilesRecord {
  return {
    number,
    state: 'files-unknown',
    paths: [],
    previousPaths: [],
    headRefOid: null,
  };
}

/** `count` REST rows, the first of them a rename from `docs/old.md`. */
function restRows(count: number): unknown[] {
  return Array.from({ length: count }, (_, index) =>
    index === 0
      ? {
          filename: 'docs/new.md',
          status: 'renamed',
          previous_filename: 'docs/old.md',
        }
      : { filename: `src/file-${index}.mts`, status: 'modified' },
  );
}

const RENAME_FIXTURE: Record<number, FixturePullRequest> = {
  5001: {
    pages: [
      [{ path: 'docs/new.md', changeType: 'RENAMED' }, { path: 'src/x.mts' }],
    ],
  },
};

test('a pull request with two files is complete and reads no REST', () => {
  const server = createFakeGraphql({
    5001: { pages: [[{ path: 'docs/a.md' }, { path: 'src/b.mts' }]] },
  });
  const rest = createRenamedStub();
  const result = readChangedFilesForWindow(OWNER, REPO, [5001], {
    graphql: server.graphql,
    renamedFiles: rest.renamedFiles,
  });
  assert.deepEqual(result, [complete(5001, ['docs/a.md', 'src/b.mts'])]);
  assert.equal(server.calls.length, 1);
  assert.equal(rest.calls.length, 0);
});

test('a pull request across two pages is complete only after the second', () => {
  const server = createFakeGraphql({
    5001: {
      pages: [
        [{ path: 'docs/a.md' }, { path: 'docs/b.md' }],
        [{ path: 'src/c.mts' }],
      ],
    },
  });
  const rest = createRenamedStub();
  const result = readChangedFilesForWindow(OWNER, REPO, [5001], {
    graphql: server.graphql,
    renamedFiles: rest.renamedFiles,
  });
  assert.deepEqual(result, [
    complete(5001, ['docs/a.md', 'docs/b.md', 'src/c.mts']),
  ]);
  assert.equal(server.calls.length, 2);
  assert.deepEqual(server.calls[1]?.numbers, [5001]);
  assert.equal(server.calls[1]?.variables.after, 'c1');
  assert.match(server.calls[1]?.query ?? '', /after: \$after/);
  assert.equal(rest.calls.length, 0);
});

test('a path repeated across pages is files-unknown, not complete', () => {
  const server = createFakeGraphql({
    5001: {
      pages: [
        [{ path: 'docs/a.md' }, { path: 'docs/b.md' }],
        [{ path: 'docs/b.md' }],
      ],
      changedFiles: 3,
    },
  });
  const rest = createRenamedStub();
  const result = readChangedFilesForWindow(OWNER, REPO, [5001], {
    graphql: server.graphql,
    renamedFiles: rest.renamedFiles,
  });
  assert.equal(result.length, 1);
  assert.equal(result[0]?.number, 5001);
  assert.equal(result[0]?.state, 'files-unknown');
});

test('a changedFiles mismatch is files-unknown', () => {
  const server = createFakeGraphql({
    5001: {
      pages: [[{ path: 'docs/a.md' }, { path: 'src/b.mts' }]],
      changedFiles: 3,
    },
  });
  const rest = createRenamedStub();
  const result = readChangedFilesForWindow(OWNER, REPO, [5001], {
    graphql: server.graphql,
    renamedFiles: rest.renamedFiles,
  });
  assert.deepEqual(result, [unknown(5001)]);
});

test('a pull request with no files is complete with empty paths', () => {
  const server = createFakeGraphql({ 5001: { pages: [[]] } });
  const rest = createRenamedStub();
  const result = readChangedFilesForWindow(OWNER, REPO, [5001], {
    graphql: server.graphql,
    renamedFiles: rest.renamedFiles,
  });
  assert.deepEqual(result, [complete(5001, [])]);
});

test('a batch query that fails as a whole is retried one pull request at a time', () => {
  const server = createFakeGraphql(
    {
      5001: { pages: [[{ path: 'docs/a.md' }]] },
      5002: { pages: [[{ path: 'docs/b.md' }]] },
      5003: { pages: [[{ path: 'docs/c.md' }]] },
    },
    (call) => call.numbers.length > 1,
  );
  const rest = createRenamedStub();
  const result = readChangedFilesForWindow(OWNER, REPO, [5001, 5002, 5003], {
    graphql: server.graphql,
    renamedFiles: rest.renamedFiles,
  });
  assert.deepEqual(result, [
    complete(5001, ['docs/a.md']),
    complete(5002, ['docs/b.md']),
    complete(5003, ['docs/c.md']),
  ]);
  assert.deepEqual(
    server.calls.map((call) => call.numbers),
    [[5001, 5002, 5003], [5001], [5002], [5003]],
  );
});

test('a pull request whose own query fails is files-unknown and the others stay complete', () => {
  const server = createFakeGraphql(
    {
      5001: { pages: [[{ path: 'docs/a.md' }]] },
      5002: { pages: [[{ path: 'docs/b.md' }]] },
      5003: { pages: [[{ path: 'docs/c.md' }]] },
    },
    (call) => call.numbers.includes(5002),
  );
  const rest = createRenamedStub();
  const result = readChangedFilesForWindow(OWNER, REPO, [5001, 5002, 5003], {
    graphql: server.graphql,
    renamedFiles: rest.renamedFiles,
  });
  assert.deepEqual(result, [
    complete(5001, ['docs/a.md']),
    unknown(5002),
    complete(5003, ['docs/c.md']),
  ]);
});

test('a batch of one number that fails is retried once with the same query', () => {
  let attempts = 0;
  const server = createFakeGraphql({
    5001: { pages: [[{ path: 'docs/a.md' }]] },
  });
  const rest = createRenamedStub();
  const result = readChangedFilesForWindow(OWNER, REPO, [5001], {
    graphql: (query, variables) => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error('gh: transient failure');
      }
      return server.graphql(query, variables);
    },
    renamedFiles: rest.renamedFiles,
  });
  assert.deepEqual(result, [complete(5001, ['docs/a.md'])]);
  assert.equal(attempts, 2);
});

test('a renamed file yields its previous path in previousPaths', () => {
  const server = createFakeGraphql(RENAME_FIXTURE);
  const rest = createRenamedStub({
    5001: { rowCount: 2, previousFilenames: ['docs/old.md'] },
  });
  const result = readChangedFilesForWindow(OWNER, REPO, [5001], {
    graphql: server.graphql,
    renamedFiles: rest.renamedFiles,
  });
  assert.deepEqual(result, [
    complete(5001, ['docs/new.md', 'src/x.mts'], ['docs/old.md']),
  ]);
  assert.deepEqual(rest.calls, [[OWNER, REPO, 5001]]);
});

test('a REST read that raises GhPaginatedResponseLimitError is files-unknown', () => {
  const server = createFakeGraphql(RENAME_FIXTURE);
  const paths: string[] = [];
  const result = readChangedFilesForWindow(OWNER, REPO, [5001], {
    graphql: server.graphql,
    renamedFiles: (owner, repo, number) =>
      listChangeRequestFilesForRenames(owner, repo, number, (path) => {
        paths.push(path);
        throw new GhPaginatedResponseLimitError(
          8 * 1024 * 1024,
          9 * 1024 * 1024,
        );
      }),
  });
  assert.deepEqual(result, [unknown(5001)]);
  assert.deepEqual(paths, [
    `repos/${OWNER}/${REPO}/pulls/5001/files?per_page=100`,
  ]);
});

test('any other REST error is files-unknown', () => {
  const server = createFakeGraphql(RENAME_FIXTURE);
  const rest = createRenamedStub({ 5001: new Error('gh: HTTP 502') });
  const result = readChangedFilesForWindow(OWNER, REPO, [5001], {
    graphql: server.graphql,
    renamedFiles: rest.renamedFiles,
  });
  assert.deepEqual(result, [unknown(5001)]);
  assert.equal(rest.calls.length, 1);
});

test('a REST row count of 3000 is files-unknown and 2999 is complete', () => {
  const read = (rowCount: number) =>
    readChangedFilesForWindow(OWNER, REPO, [5001], {
      graphql: createFakeGraphql(RENAME_FIXTURE).graphql,
      renamedFiles: (owner, repo, number) =>
        listChangeRequestFilesForRenames(owner, repo, number, () =>
          restRows(rowCount),
        ),
    });
  assert.deepEqual(read(3000), [unknown(5001)]);
  assert.deepEqual(read(2999), [
    complete(5001, ['docs/new.md', 'src/x.mts'], ['docs/old.md']),
  ]);
});

test('a pull request with no rename never reads REST', () => {
  const server = createFakeGraphql({
    5001: {
      pages: [
        [
          { path: 'docs/a.md', changeType: 'ADDED' },
          { path: 'src/b.mts', changeType: 'MODIFIED' },
          { path: 'src/c.mts', changeType: 'DELETED' },
        ],
      ],
    },
    5002: { pages: [[{ path: 'docs/d.md', changeType: 'COPIED' }]] },
  });
  const rest = createRenamedStub();
  const result = readChangedFilesForWindow(OWNER, REPO, [5001, 5002], {
    graphql: server.graphql,
    renamedFiles: rest.renamedFiles,
  });
  assert.deepEqual(result, [
    complete(5001, ['docs/a.md', 'src/b.mts', 'src/c.mts']),
    complete(5002, ['docs/d.md']),
  ]);
  assert.equal(rest.calls.length, 0);
});

test('fewer previous paths than RENAMED files is files-unknown', () => {
  const server = createFakeGraphql({
    5001: {
      pages: [
        [
          { path: 'docs/new-a.md', changeType: 'RENAMED' },
          { path: 'docs/new-b.md', changeType: 'RENAMED' },
        ],
      ],
    },
  });
  const rest = createRenamedStub({
    5001: { rowCount: 2, previousFilenames: ['docs/old-a.md'] },
  });
  const result = readChangedFilesForWindow(OWNER, REPO, [5001], {
    graphql: server.graphql,
    renamedFiles: rest.renamedFiles,
  });
  assert.deepEqual(result, [unknown(5001)]);
});

test('more previous paths than RENAMED files is files-unknown', () => {
  const server = createFakeGraphql(RENAME_FIXTURE);
  const rest = createRenamedStub({
    5001: {
      rowCount: 3,
      previousFilenames: ['docs/old.md', 'docs/other-old.md'],
    },
  });
  const result = readChangedFilesForWindow(OWNER, REPO, [5001], {
    graphql: server.graphql,
    renamedFiles: rest.renamedFiles,
  });
  assert.deepEqual(result, [unknown(5001)]);
});

test('in one window only the pull request with a rename reads REST, and a rename on a later page counts', () => {
  const server = createFakeGraphql({
    5001: {
      pages: [
        [{ path: 'docs/a.md' }],
        [{ path: 'docs/new.md', changeType: 'RENAMED' }],
      ],
    },
    5002: { pages: [[{ path: 'docs/b.md' }]] },
  });
  const rest = createRenamedStub({
    5001: { rowCount: 2, previousFilenames: ['docs/old.md'] },
  });
  const result = readChangedFilesForWindow(OWNER, REPO, [5001, 5002], {
    graphql: server.graphql,
    renamedFiles: rest.renamedFiles,
  });
  assert.deepEqual(result, [
    complete(5001, ['docs/a.md', 'docs/new.md'], ['docs/old.md']),
    complete(5002, ['docs/b.md']),
  ]);
  assert.deepEqual(
    server.calls.map((call) => call.numbers),
    [[5001, 5002], [5001]],
  );
  assert.deepEqual(rest.calls, [[OWNER, REPO, 5001]]);
});

test('a malformed REST row beside intact rename rows is files-unknown through the real function', () => {
  const server = createFakeGraphql(RENAME_FIXTURE);
  const renamedRow = {
    filename: 'docs/new.md',
    status: 'renamed',
    previous_filename: 'docs/old.md',
  };
  const read = (rows: unknown[]) =>
    readChangedFilesForWindow(OWNER, REPO, [5001], {
      graphql: server.graphql,
      renamedFiles: (owner, repo, number) =>
        listChangeRequestFilesForRenames(owner, repo, number, () => rows),
    });
  // The same rows without the malformed one are complete.
  assert.deepEqual(
    read([renamedRow, { filename: 'src/x.mts', status: 'modified' }]),
    [complete(5001, ['docs/new.md', 'src/x.mts'], ['docs/old.md'])],
  );
  // A malformed row makes the whole REST read fail, so the record is unknown.
  assert.deepEqual(read([renamedRow, []]), [unknown(5001)]);
  assert.deepEqual(read([renamedRow, { filename: 'src/x.mts' }]), [
    unknown(5001),
  ]);
  assert.deepEqual(read([renamedRow, null]), [unknown(5001)]);
});

test('every GraphQL change type is understood, and only RENAMED reads REST', () => {
  const types = ['ADDED', 'CHANGED', 'COPIED', 'DELETED', 'MODIFIED'];
  const server = createFakeGraphql({
    5001: {
      pages: [
        types.map((changeType) => ({
          path: `docs/${changeType.toLowerCase()}.md`,
          changeType,
        })),
      ],
    },
  });
  const rest = createRenamedStub();
  const result = readChangedFilesForWindow(OWNER, REPO, [5001], {
    graphql: server.graphql,
    renamedFiles: rest.renamedFiles,
  });
  assert.deepEqual(result, [
    complete(
      5001,
      types.map((changeType) => `docs/${changeType.toLowerCase()}.md`),
    ),
  ]);
  assert.equal(rest.calls.length, 0);
});

test('a malformed REST result is files-unknown', () => {
  const server = createFakeGraphql(RENAME_FIXTURE);
  for (const answer of [
    { rowCount: -1, previousFilenames: ['docs/old.md'] },
    { rowCount: 2, previousFilenames: [''] },
    { rowCount: 2, previousFilenames: 'docs/old.md' },
    { previousFilenames: ['docs/old.md'] },
    null,
  ]) {
    const result = readChangedFilesForWindow(OWNER, REPO, [5001], {
      graphql: server.graphql,
      renamedFiles: () => answer as unknown as ChangeRequestRenameFiles,
    });
    assert.deepEqual(result, [unknown(5001)], JSON.stringify(answer));
  }
});

test('the batch splits at 50 pull requests and keeps the input order', () => {
  const numbers = Array.from({ length: 120 }, (_, index) => 6000 + index);
  const fixtures: Record<number, FixturePullRequest> = {};
  for (const number of numbers) {
    fixtures[number] = { pages: [[{ path: `docs/${number}.md` }]] };
  }
  const server = createFakeGraphql(fixtures);
  const rest = createRenamedStub();
  const result = readChangedFilesForWindow(OWNER, REPO, numbers, {
    graphql: server.graphql,
    renamedFiles: rest.renamedFiles,
  });
  assert.deepEqual(
    server.calls.map((call) => call.numbers.length),
    [50, 50, 20],
  );
  assert.deepEqual(
    result,
    numbers.map((number) => complete(number, [`docs/${number}.md`])),
  );
  const [first] = server.calls;
  assert.ok(first);
  assert.match(first.query, /repository\(owner:\$owner, name:\$repo\)/);
  assert.match(first.query, /pr6000: pullRequest\(number: 6000\)/);
  assert.match(first.query, /files\(first: 100\)/);
  assert.match(first.query, /pageInfo \{ hasNextPage endCursor \}/);
  assert.match(first.query, /nodes \{ path changeType \}/);
  assert.deepEqual(first.variables, { owner: OWNER, repo: REPO });
});

test('a repeated number is read once, each entry gets its own record, and an empty list reads nothing', () => {
  const server = createFakeGraphql({
    5001: { pages: [[{ path: 'docs/a.md' }]] },
    5002: { pages: [[{ path: 'docs/b.md' }]] },
  });
  const rest = createRenamedStub();
  const deps = { graphql: server.graphql, renamedFiles: rest.renamedFiles };
  const result = readChangedFilesForWindow(
    OWNER,
    REPO,
    [5002, 5001, 5002],
    deps,
  );
  assert.deepEqual(result, [
    complete(5002, ['docs/b.md']),
    complete(5001, ['docs/a.md']),
    complete(5002, ['docs/b.md']),
  ]);
  assert.deepEqual(server.calls[0]?.numbers, [5002, 5001]);
  assert.equal(server.calls.length, 1);
  // The two entries for 5002 are separate copies, not one shared object.
  assert.notEqual(result[0], result[2]);
  assert.notEqual(result[0]?.paths, result[2]?.paths);
  server.calls.length = 0;
  assert.deepEqual(readChangedFilesForWindow(OWNER, REPO, [], deps), []);
  assert.equal(server.calls.length, 0);
});

test('a failing chunk leaves the other chunks complete', () => {
  const numbers = Array.from({ length: 120 }, (_, index) => 6000 + index);
  const fixtures: Record<number, FixturePullRequest> = {};
  for (const number of numbers) {
    fixtures[number] = { pages: [[{ path: `docs/${number}.md` }]] };
  }
  const server = createFakeGraphql(fixtures, (call) =>
    call.numbers.includes(6000),
  );
  const rest = createRenamedStub();
  const result = readChangedFilesForWindow(OWNER, REPO, numbers, {
    graphql: server.graphql,
    renamedFiles: rest.renamedFiles,
  });
  assert.deepEqual(result[0], unknown(6000));
  assert.deepEqual(
    result.slice(1),
    numbers.slice(1).map((number) => complete(number, [`docs/${number}.md`])),
  );
  // Three batch queries, then the 50 retries of the failing chunk.
  assert.equal(server.calls.length, 3 + 50);
});

test('more paths than changedFiles is files-unknown', () => {
  const server = createFakeGraphql({
    5001: {
      pages: [[{ path: 'docs/a.md' }, { path: 'docs/b.md' }]],
      changedFiles: 1,
    },
  });
  const rest = createRenamedStub();
  const result = readChangedFilesForWindow(OWNER, REPO, [5001], {
    graphql: server.graphql,
    renamedFiles: rest.renamedFiles,
  });
  assert.deepEqual(result, [unknown(5001)]);
});

test('every query, continuation pages included, selects headRefOid, and the record carries it in lower case', () => {
  const upper = 'AB'.repeat(20);
  const fake = createFakeGraphql({
    5001: {
      pages: [[{ path: 'docs/a.md' }], [{ path: 'docs/b.md' }]],
      headRefOid: upper,
    },
  });
  const rest = createRenamedStub();
  const [record] = readChangedFilesForWindow(OWNER, REPO, [5001], {
    graphql: fake.graphql,
    renamedFiles: rest.renamedFiles,
  });
  // One query for the first page and one for the continuation page.
  assert.equal(fake.calls.length, 2);
  for (const call of fake.calls) {
    assert.match(
      call.query,
      /pr5001: pullRequest\(number: 5001\) \{ headRefOid changedFiles /,
    );
  }
  assert.deepEqual(
    record,
    complete(5001, ['docs/a.md', 'docs/b.md'], [], upper.toLowerCase()),
  );
});

test('a page that reports another head than the first page is files-unknown', () => {
  const fake = createFakeGraphql({
    5001: {
      pages: [[{ path: 'docs/a.md' }], [{ path: 'docs/b.md' }]],
      pageHeads: [HEAD_A, HEAD_B],
    },
  });
  const rest = createRenamedStub();
  const result = readChangedFilesForWindow(OWNER, REPO, [5001], {
    graphql: fake.graphql,
    renamedFiles: rest.renamedFiles,
  });
  assert.deepEqual(result, [unknown(5001)]);
});

test('pages that all report one head are complete with that head', () => {
  const fake = createFakeGraphql({
    5001: {
      pages: [[{ path: 'docs/a.md' }], [{ path: 'docs/b.md' }]],
      headRefOid: HEAD_B,
    },
  });
  const rest = createRenamedStub();
  const result = readChangedFilesForWindow(OWNER, REPO, [5001], {
    graphql: fake.graphql,
    renamedFiles: rest.renamedFiles,
  });
  assert.deepEqual(result, [
    complete(5001, ['docs/a.md', 'docs/b.md'], [], HEAD_B),
  ]);
});

test('changedFilesBoundToHead accepts only a complete record read at the expected head with no rename', () => {
  const record = complete(5001, ['docs/a.md']);
  assert.equal(changedFilesBoundToHead(record, HEAD_A), true);
  assert.equal(
    changedFilesBoundToHead(record, ` ${HEAD_A.toUpperCase()}\n`),
    true,
  );
  assert.equal(
    changedFilesBoundToHead(
      complete(5001, [], [], HEAD_A.toUpperCase()),
      HEAD_A,
    ),
    true,
  );
  assert.equal(changedFilesBoundToHead(record, HEAD_B), false);
  assert.equal(changedFilesBoundToHead(null, HEAD_A), false);
  assert.equal(changedFilesBoundToHead(unknown(5001), HEAD_A), false);
  assert.equal(
    changedFilesBoundToHead(complete(5001, ['docs/a.md'], [], null), HEAD_A),
    false,
  );
  assert.equal(changedFilesBoundToHead(record, ''), false);
  assert.equal(changedFilesBoundToHead(record, 'abc123'), false);
  assert.equal(changedFilesBoundToHead(record, HEAD_A.slice(1)), false);
});

test('changedFilesBoundToHead refuses a record that holds a renamed file, even a docs-only one', () => {
  const renamed = complete(5001, ['docs/new.md'], ['docs/old.md']);
  assert.equal(changedFilesBoundToHead(renamed, HEAD_A), false);
});

/** A well-formed `pr<number>` value, with `overrides` laid over it. */
function cleanPullRequestNode(
  overrides: Record<string, unknown> = {},
  filesOverrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    headRefOid: HEAD_A,
    changedFiles: 1,
    files: {
      pageInfo: { hasNextPage: false, endCursor: 'c1' },
      nodes: [{ path: 'docs/a.md', changeType: 'MODIFIED' }],
      ...filesOverrides,
    },
    ...overrides,
  };
}

test('a malformed pull request value is files-unknown, and a clean one with an empty errors array is complete', () => {
  const malformed: [string, Record<string, unknown>][] = [
    ['no headRefOid', cleanPullRequestNode({ headRefOid: undefined })],
    ['a null headRefOid', cleanPullRequestNode({ headRefOid: null })],
    ['a numeric headRefOid', cleanPullRequestNode({ headRefOid: 5 })],
    ['a short headRefOid', cleanPullRequestNode({ headRefOid: 'abc123' })],
    [
      'a headRefOid with a non-hex digit',
      cleanPullRequestNode({ headRefOid: `${'a'.repeat(39)}g` }),
    ],
    ['no changedFiles', cleanPullRequestNode({ changedFiles: undefined })],
    ['a negative changedFiles', cleanPullRequestNode({ changedFiles: -1 })],
    ['a fractional changedFiles', cleanPullRequestNode({ changedFiles: 1.5 })],
    ['a string changedFiles', cleanPullRequestNode({ changedFiles: '1' })],
    ['no files connection', cleanPullRequestNode({ files: undefined })],
    ['no pageInfo', cleanPullRequestNode({}, { pageInfo: undefined })],
    [
      'a non-boolean hasNextPage',
      cleanPullRequestNode({}, { pageInfo: { hasNextPage: 'no' } }),
    ],
    [
      'a non-string endCursor',
      cleanPullRequestNode(
        {},
        { pageInfo: { hasNextPage: false, endCursor: 5 } },
      ),
    ],
    ['a non-array nodes', cleanPullRequestNode({}, { nodes: {} })],
    ['a null file node', cleanPullRequestNode({}, { nodes: [null] })],
    [
      'an empty path',
      cleanPullRequestNode({}, { nodes: [{ path: '', changeType: 'ADDED' }] }),
    ],
    [
      'a non-string path',
      cleanPullRequestNode({}, { nodes: [{ path: 5, changeType: 'ADDED' }] }),
    ],
    [
      'no changeType',
      cleanPullRequestNode({}, { nodes: [{ path: 'docs/a.md' }] }),
    ],
    [
      'a non-string changeType',
      cleanPullRequestNode(
        {},
        { nodes: [{ path: 'docs/a.md', changeType: 5 }] },
      ),
    ],
    [
      'a changeType that GraphQL does not define',
      cleanPullRequestNode(
        {},
        { nodes: [{ path: 'docs/a.md', changeType: 'MOVED' }] },
      ),
    ],
    [
      'a lowercase changeType',
      cleanPullRequestNode(
        {},
        { nodes: [{ path: 'docs/a.md', changeType: 'renamed' }] },
      ),
    ],
  ];
  const rest = createRenamedStub();
  for (const [name, node] of malformed) {
    const result = readChangedFilesForWindow(OWNER, REPO, [5001], {
      graphql: () => ({ data: { repository: { pr5001: node } } }),
      renamedFiles: rest.renamedFiles,
    });
    assert.deepEqual(result, [unknown(5001)], name);
  }
  const tolerated = readChangedFilesForWindow(OWNER, REPO, [5001], {
    graphql: () => ({
      data: { repository: { pr5001: cleanPullRequestNode() } },
      errors: [],
    }),
    renamedFiles: rest.renamedFiles,
  });
  assert.deepEqual(tolerated, [complete(5001, ['docs/a.md'])]);
});

/**
 * Each defective batch response below is an answer that is not a clean page
 * set. The batch is retried one pull request at a time, and a pull request
 * whose retry has the same defect is files-unknown.
 */
const DEFECTS: [string, (clean: unknown) => unknown][] = [
  [
    'a thrown error',
    () => {
      throw new Error('gh: HTTP 502');
    },
  ],
  ['no data.repository', () => ({ data: {} })],
  ['a null data.repository', () => ({ data: { repository: null } })],
  ['a response that is not an object', () => 'not json'],
  [
    'an errors array beside data',
    (clean) => ({ ...(clean as object), errors: [{ message: 'partial' }] }),
  ],
  [
    'a missing pr<number> key',
    (clean) => {
      const data = (clean as { data: { repository: Record<string, unknown> } })
        .data;
      const { pr5002: _dropped, ...rest } = data.repository;
      return { data: { repository: rest } };
    },
  ],
  [
    'a null pr<number> entry',
    (clean) => {
      const data = (clean as { data: { repository: Record<string, unknown> } })
        .data;
      return { data: { repository: { ...data.repository, pr5002: null } } };
    },
  ],
  [
    'a malformed files connection',
    (clean) => {
      const data = (clean as { data: { repository: Record<string, unknown> } })
        .data;
      return {
        data: {
          repository: {
            ...data.repository,
            pr5002: { changedFiles: 1, files: {} },
          },
        },
      };
    },
  ],
];

for (const [name, defect] of DEFECTS) {
  test(`a batch response with ${name} is retried one pull request at a time`, () => {
    const server = createFakeGraphql({
      5001: { pages: [[{ path: 'docs/a.md' }]] },
      5002: { pages: [[{ path: 'docs/b.md' }]] },
    });
    const rest = createRenamedStub();
    const result = readChangedFilesForWindow(OWNER, REPO, [5001, 5002], {
      graphql: (query, variables) => {
        const clean = server.graphql(query, variables);
        return server.calls.at(-1)?.numbers.length === 2
          ? defect(clean)
          : clean;
      },
      renamedFiles: rest.renamedFiles,
    });
    assert.deepEqual(result, [
      complete(5001, ['docs/a.md']),
      complete(5002, ['docs/b.md']),
    ]);
    assert.deepEqual(
      server.calls.map((call) => call.numbers),
      [[5001, 5002], [5001], [5002]],
    );
  });
}

test('a pull request whose retry keeps the defective shape is files-unknown', () => {
  const server = createFakeGraphql({
    5001: { pages: [[{ path: 'docs/a.md' }]] },
  });
  const rest = createRenamedStub();
  const result = readChangedFilesForWindow(OWNER, REPO, [5001, 5002], {
    graphql: server.graphql,
    renamedFiles: rest.renamedFiles,
  });
  // 5002 has no fixture, so the fake answers `null` for it on every query.
  assert.deepEqual(result, [complete(5001, ['docs/a.md']), unknown(5002)]);
});

test('a batch and its retries that keep a missing repository or key are files-unknown for every pull request', () => {
  const rest = createRenamedStub();
  for (const response of [
    { data: { repository: null } },
    { data: { repository: {} } },
    { data: {} },
  ]) {
    const calls: number[][] = [];
    const result = readChangedFilesForWindow(OWNER, REPO, [5001, 5002], {
      graphql: (query) => {
        calls.push(
          [...query.matchAll(/pr(\d+): pullRequest/g)].map((m) => Number(m[1])),
        );
        return response;
      },
      renamedFiles: rest.renamedFiles,
    });
    assert.deepEqual(result, [unknown(5001), unknown(5002)]);
    assert.deepEqual(calls, [[5001, 5002], [5001], [5002]]);
  }
});

test('one pull request whose REST read fails does not affect another with a rename', () => {
  const server = createFakeGraphql({
    5001: {
      pages: [[{ path: 'docs/new-a.md', changeType: 'RENAMED' }]],
    },
    5002: {
      pages: [[{ path: 'docs/new-b.md', changeType: 'RENAMED' }]],
    },
  });
  const rest = createRenamedStub({
    5001: new Error('gh: HTTP 502'),
    5002: { rowCount: 1, previousFilenames: ['docs/old-b.md'] },
  });
  const result = readChangedFilesForWindow(OWNER, REPO, [5001, 5002], {
    graphql: server.graphql,
    renamedFiles: rest.renamedFiles,
  });
  assert.deepEqual(result, [
    unknown(5001),
    complete(5002, ['docs/new-b.md'], ['docs/old-b.md']),
  ]);
  assert.equal(rest.calls.length, 2);
});

test('a later page that fails, or a cursor that stalls, is files-unknown', () => {
  const rest = createRenamedStub();
  const twoPages: FixturePullRequest = {
    pages: [[{ path: 'docs/a.md' }], [{ path: 'docs/b.md' }]],
  };

  const failing = createFakeGraphql(
    { 5001: twoPages },
    (call) => call.variables.after !== undefined,
  );
  assert.deepEqual(
    readChangedFilesForWindow(OWNER, REPO, [5001], {
      graphql: failing.graphql,
      renamedFiles: rest.renamedFiles,
    }),
    [unknown(5001)],
  );

  const inner = createFakeGraphql({ 5001: twoPages });
  const withoutCursor = readChangedFilesForWindow(OWNER, REPO, [5001], {
    graphql: (query, variables) => {
      const response = inner.graphql(query, variables) as {
        data: {
          repository: {
            pr5001: { files: { pageInfo: { endCursor: unknown } } };
          };
        };
      };
      response.data.repository.pr5001.files.pageInfo.endCursor = null;
      return response;
    },
    renamedFiles: rest.renamedFiles,
  });
  assert.deepEqual(withoutCursor, [unknown(5001)]);

  const stalled = readChangedFilesForWindow(OWNER, REPO, [5001], {
    graphql: (query, variables) => {
      const response = inner.graphql(query, variables) as {
        data: {
          repository: {
            pr5001: {
              files: { pageInfo: { endCursor: unknown; hasNextPage: boolean } };
            };
          };
        };
      };
      const info = response.data.repository.pr5001.files.pageInfo;
      info.endCursor = 'c1';
      info.hasNextPage = true;
      return response;
    },
    renamedFiles: rest.renamedFiles,
  });
  assert.deepEqual(stalled, [unknown(5001)]);
});

test('a pagination chain longer than 50 pages is files-unknown', () => {
  const pages = Array.from({ length: 60 }, (_, index) => [
    { path: `docs/${index}.md` },
  ]);
  const server = createFakeGraphql({ 5001: { pages } });
  const rest = createRenamedStub();
  const result = readChangedFilesForWindow(OWNER, REPO, [5001], {
    graphql: server.graphql,
    renamedFiles: rest.renamedFiles,
  });
  assert.deepEqual(result, [unknown(5001)]);
  assert.equal(server.calls.length, 50);
});

test('malformed input throws before any read', () => {
  const server = createFakeGraphql({});
  const rest = createRenamedStub();
  const deps = { graphql: server.graphql, renamedFiles: rest.renamedFiles };
  assert.throws(
    () => readChangedFilesForWindow('', REPO, [5001], deps),
    TypeError,
  );
  assert.throws(
    () => readChangedFilesForWindow('a b', REPO, [5001], deps),
    TypeError,
  );
  assert.throws(
    () => readChangedFilesForWindow(OWNER, 'a/b', [5001], deps),
    TypeError,
  );
  assert.throws(
    () => readChangedFilesForWindow('..', REPO, [5001], deps),
    TypeError,
  );
  assert.throws(
    () => readChangedFilesForWindow(OWNER, '.', [5001], deps),
    TypeError,
  );
  for (const bad of [0, -1, 1.5, Number.NaN, 2 ** 53, '5001']) {
    assert.throws(
      () => readChangedFilesForWindow(OWNER, REPO, [5001, bad as number], deps),
      TypeError,
      String(bad),
    );
  }
  assert.equal(server.calls.length, 0);
  assert.equal(rest.calls.length, 0);
});

test('listChangeRequestFilesForRenames counts rows and keeps renamed previous paths in order', () => {
  const paths: string[] = [];
  const result = listChangeRequestFilesForRenames(OWNER, REPO, 5001, (path) => {
    paths.push(path);
    return [
      {
        filename: 'docs/new-a.md',
        status: 'renamed',
        previous_filename: 'docs/old-a.md',
      },
      { filename: 'src/b.mts', status: 'modified' },
      // A copy keeps a previous_filename but is not a renamed row.
      {
        filename: 'docs/copy.md',
        status: 'copied',
        previous_filename: 'docs/source.md',
      },
      {
        filename: 'docs/new-c.md',
        status: 'renamed',
        previous_filename: 'docs/old-c.md',
      },
    ];
  });
  assert.deepEqual(result, {
    rowCount: 4,
    previousFilenames: ['docs/old-a.md', 'docs/old-c.md'],
  });
  assert.deepEqual(paths, [
    `repos/${OWNER}/${REPO}/pulls/5001/files?per_page=100`,
  ]);
});

test('listChangeRequestFilesForRenames throws on a response it cannot trust', () => {
  const read = (response: unknown) => () =>
    listChangeRequestFilesForRenames(OWNER, REPO, 5001, () => response);
  assert.throws(read({ message: 'not an array' }), /not an array/);
  assert.throws(read(null), /not an array/);
  assert.throws(read(['a row']), /not an object/);
  assert.throws(read([null]), /not an object/);
  // An array is `typeof 'object'`, but it is not a row.
  assert.throws(read([[]]), /not an object/);
  assert.throws(read([[{ status: 'modified' }]]), /not an object/);
  assert.throws(read([{ filename: 'docs/a.md' }]), /no status/);
  assert.throws(read([{ filename: 'docs/a.md', status: 5 }]), /no status/);
  assert.throws(
    read([{ filename: 'docs/a.md', status: null, previous_filename: 'x' }]),
    /no status/,
  );
  assert.throws(
    read([{ filename: 'docs/new.md', status: 'renamed' }]),
    /no previous_filename/,
  );
  assert.throws(
    read([
      { filename: 'docs/new.md', status: 'renamed', previous_filename: '' },
    ]),
    /no previous_filename/,
  );
  assert.throws(
    () => listChangeRequestFilesForRenames(OWNER, REPO, 0, () => []),
    /positive/,
  );
  assert.deepEqual(
    listChangeRequestFilesForRenames(OWNER, REPO, 5001, () => []),
    { rowCount: 0, previousFilenames: [] },
  );
});

test('listChangeRequestFilesForRenames refuses a name that is not a plain owner or repository', () => {
  let fetched = 0;
  const fetchPage = () => {
    fetched += 1;
    return [];
  };
  for (const [owner, repo] of [
    ['..', REPO],
    ['.', REPO],
    [OWNER, '..'],
    [OWNER, '.'],
    ['', REPO],
    [OWNER, 'a/b'],
    ['a b', REPO],
  ]) {
    assert.throws(
      () => listChangeRequestFilesForRenames(owner, repo, 5001, fetchPage),
      /plain name/,
      `${owner}/${repo}`,
    );
  }
  // A direct caller of the shipped module may pass a non-string.
  for (const bad of [undefined, null, 5, {}, ['a']]) {
    assert.throws(
      () =>
        listChangeRequestFilesForRenames(
          bad as unknown as string,
          REPO,
          5001,
          fetchPage,
        ),
      /plain name/,
      String(bad),
    );
    assert.throws(
      () =>
        listChangeRequestFilesForRenames(
          OWNER,
          bad as unknown as string,
          5001,
          fetchPage,
        ),
      /plain name/,
      String(bad),
    );
  }
  assert.equal(fetched, 0);
  // Names that merely contain dots are fine.
  assert.deepEqual(
    listChangeRequestFilesForRenames('a.b', '.github', 5001, fetchPage),
    { rowCount: 0, previousFilenames: [] },
  );
  assert.equal(fetched, 1);
});

test('listChangeRequestFilesForRenames is not a member of the provider port', () => {
  const port = createGithubProviderAdapter(OWNER, REPO);
  assert.equal('listChangeRequestFilesForRenames' in port, false);
  assert.equal(typeof port.listChangeRequestRenamedFromPaths, 'function');
});

test('listChangeRequestFilesForRenames lets a fetch failure propagate', () => {
  const failure = new GhPaginatedResponseLimitError(8, 9);
  assert.throws(
    () =>
      listChangeRequestFilesForRenames(OWNER, REPO, 5001, () => {
        throw failure;
      }),
    (error) => error === failure,
  );
});
