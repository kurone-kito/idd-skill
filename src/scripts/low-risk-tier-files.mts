// idd-generated-from: src/scripts/low-risk-tier-files.mts
//
// The scripts/low-risk-tier-files.mjs copy is generated from the .mts source
// named above by `pnpm run build`. Edit the .mts source, never the generated
// .mjs. See docs/typescript-sources.md.
//
// Reader for the changed files of every merged pull request in a window
// (kurone-kito/idd-skill#5461, roadmap #5459). The weekly backstop of the
// low-risk review tier (decision 6 of #5349) lists the low-risk pull requests
// with their changed paths, so a person can check them. The audit's REST
// budget is tight (about four REST requests per pull request against a shared
// limit of 1,000 an hour), so the file lists come from GraphQL in batches.
// GraphQL's changed-file type has `path` and `changeType` but no previous
// path, so only a pull request that contains a rename is read through REST as
// well. The reader returns one record per pull request, never a silent gap:
// either its complete list of changed paths or the state `files-unknown`.
//
// Each record also names the head commit its files were read at
// (kurone-kito/idd-skill#5589). A caller that decides a low-risk exemption for
// one head must check that the record was read at that head, with
// `changedFilesBoundToHead`; two matching head reads around the file reads do
// not prove it.

import { ghGraphql } from './gh-exec.mts';
import type { ChangeRequestRenameFiles } from './provider-adapter-github.mts';
import { listChangeRequestFilesForRenames } from './provider-adapter-github.mts';

/** Whether a pull request's changed files were read in full. */
export type ChangedFilesState = 'complete' | 'files-unknown';

/**
 * One pull request's changed files. `paths` are the new paths and
 * `previousPaths` holds the previous path of each renamed file. A
 * `files-unknown` record has both set to empty arrays. `headRefOid` is the
 * head commit (lowercase 40 hex digits) that every GraphQL page of the files
 * reported, or `null` for a `files-unknown` record. The rename sources of a
 * `previousPaths` come from a REST read that names no head, so they are not
 * bound to `headRefOid`.
 */
export interface ChangedFilesRecord {
  number: number;
  state: ChangedFilesState;
  paths: string[];
  previousPaths: string[];
  headRefOid: string | null;
}

/** The two reads the reader performs; a test passes stubs for each. */
export interface ChangedFilesDeps {
  /** Runs one GraphQL query with string variables; defaults to `ghGraphql`. */
  graphql: (query: string, variables: Record<string, string>) => unknown;
  /**
   * Reads one pull request's REST rows for its renames; defaults to
   * `listChangeRequestFilesForRenames`.
   */
  renamedFiles: (
    owner: string,
    repo: string,
    number: number,
  ) => ChangeRequestRenameFiles;
}

/** Pull requests per GraphQL query, one alias each. */
const BATCH_SIZE = 50;

/**
 * A bound on the pages read for one pull request, so a connection that keeps
 * reporting a next page cannot loop forever. 50 pages of 100 is 5,000 files,
 * above the 3,000 rows that the REST files endpoint returns at most.
 */
const MAX_FILE_PAGES = 50;

/**
 * The pulls/files REST endpoint returns at most 3,000 rows, so a row count of
 * 3,000 or more may be truncated, while 2,999 is complete.
 */
const REST_ROW_CAP = 3000;

/**
 * The values of GraphQL's `PatchStatus`. A file with any other change type is
 * not understood, so its pull request is `files-unknown` rather than one that
 * could hide a rename.
 */
const CHANGE_TYPES: ReadonlySet<string> = new Set([
  'ADDED',
  'CHANGED',
  'COPIED',
  'DELETED',
  'MODIFIED',
  'RENAMED',
]);

/**
 * A GitHub owner or repository name; `.` and `..` are not names. The adapter's
 * `listChangeRequestFilesForRenames` keeps the same pattern, so change both
 * together.
 */
const NAME_PATTERN = /^(?!\.{1,2}$)[A-Za-z0-9_.-]+$/;

/** A full commit object name, as GraphQL's `headRefOid` reports it. */
const HEAD_OID_PATTERN = /^[0-9a-f]{40}$/i;

interface ChangedFileNode {
  path: string;
  changeType: string;
}

/** One page of one pull request's files, as the GraphQL response gives it. */
interface FilesPage {
  headRefOid: string;
  changedFiles: number;
  files: ChangedFileNode[];
  hasNextPage: boolean;
  endCursor: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The query for one or more pull requests: one `pr<number>` alias each inside
 * `repository(owner:$owner, name:$repo)`. A continuation page adds the
 * `$after` cursor variable, and is only ever built for a single number.
 */
function buildQuery(numbers: readonly number[], continuation: boolean): string {
  const filesArguments = continuation
    ? 'first: 100, after: $after'
    : 'first: 100';
  const selection = `headRefOid changedFiles files(${filesArguments}) { pageInfo { hasNextPage endCursor } nodes { path changeType } }`;
  const aliases = numbers
    .map(
      (number) =>
        `    pr${number}: pullRequest(number: ${number}) { ${selection} }`,
    )
    .join('\n');
  const variables = continuation
    ? '$owner:String!, $repo:String!, $after:String!'
    : '$owner:String!, $repo:String!';
  return `query(${variables}) {\n  repository(owner:$owner, name:$repo) {\n${aliases}\n  }\n}`;
}

/** Parses one alias value, or returns null when it is not a well-formed page. */
function parseFilesPage(node: unknown): FilesPage | null {
  if (!isRecord(node)) {
    return null;
  }
  const { changedFiles, files, headRefOid } = node;
  if (typeof headRefOid !== 'string' || !HEAD_OID_PATTERN.test(headRefOid)) {
    return null;
  }
  if (
    typeof changedFiles !== 'number' ||
    !Number.isSafeInteger(changedFiles) ||
    changedFiles < 0
  ) {
    return null;
  }
  if (
    !isRecord(files) ||
    !isRecord(files.pageInfo) ||
    !Array.isArray(files.nodes)
  ) {
    return null;
  }
  const { hasNextPage, endCursor } = files.pageInfo;
  if (typeof hasNextPage !== 'boolean') {
    return null;
  }
  if (
    endCursor !== null &&
    endCursor !== undefined &&
    typeof endCursor !== 'string'
  ) {
    return null;
  }
  const nodes: ChangedFileNode[] = [];
  for (const entry of files.nodes as unknown[]) {
    if (
      !isRecord(entry) ||
      typeof entry.path !== 'string' ||
      entry.path === '' ||
      typeof entry.changeType !== 'string' ||
      !CHANGE_TYPES.has(entry.changeType)
    ) {
      return null;
    }
    nodes.push({ path: entry.path, changeType: entry.changeType });
  }
  return {
    headRefOid: headRefOid.toLowerCase(),
    changedFiles,
    files: nodes,
    hasNextPage,
    endCursor: typeof endCursor === 'string' ? endCursor : null,
  };
}

/**
 * Runs one query for `numbers` and returns every requested page, or null when
 * the query failed as a whole: a throw, a non-empty `errors` array, a missing
 * `data.repository`, or a missing, null, or malformed `pr<number>` entry. One
 * parser serves the batch, the one-at-a-time retry, and the page read.
 */
function queryPages(
  graphql: ChangedFilesDeps['graphql'],
  owner: string,
  repo: string,
  numbers: readonly number[],
  after: string | null,
): Map<number, FilesPage> | null {
  let response: unknown;
  try {
    response = graphql(
      buildQuery(numbers, after !== null),
      after === null ? { owner, repo } : { owner, repo, after },
    );
  } catch {
    return null;
  }
  if (!isRecord(response)) {
    return null;
  }
  const { errors, data } = response;
  if (
    errors !== undefined &&
    errors !== null &&
    !(Array.isArray(errors) && errors.length === 0)
  ) {
    return null;
  }
  if (!isRecord(data) || !isRecord(data.repository)) {
    return null;
  }
  const pages = new Map<number, FilesPage>();
  for (const number of numbers) {
    const page = parseFilesPage(data.repository[`pr${number}`]);
    if (page === null) {
      return null;
    }
    pages.set(number, page);
  }
  return pages;
}

/**
 * Reads the remaining pages of one pull request until the last one. Returns
 * null when the chain cannot be followed to its end: a page that fails or is
 * malformed, `hasNextPage` without a usable cursor, a cursor that does not
 * advance, more than {@link MAX_FILE_PAGES} pages, or a page that reports a
 * different head commit than the first page (the head moved while the pages
 * were read, so the pages describe different commits). It never returns a
 * partial list.
 */
function collectFiles(
  first: FilesPage,
  readPage: (after: string) => FilesPage | null,
): ChangedFileNode[] | null {
  const files = [...first.files];
  const cursors = new Set<string>();
  let page = first;
  let pagesRead = 1;
  while (page.hasNextPage) {
    const cursor = page.endCursor;
    if (
      cursor === null ||
      cursor === '' ||
      cursors.has(cursor) ||
      pagesRead >= MAX_FILE_PAGES
    ) {
      return null;
    }
    cursors.add(cursor);
    const next = readPage(cursor);
    if (next === null || next.headRefOid !== first.headRefOid) {
      return null;
    }
    files.push(...next.files);
    page = next;
    pagesRead += 1;
  }
  // A file appears once in a pull request's list. A repeated path means a page
  // overlapped, so a count that matches could still hide a missing file.
  const seen = new Set<string>();
  for (const file of files) {
    if (seen.has(file.path)) {
      return null;
    }
    seen.add(file.path);
  }
  return files;
}

function filesUnknown(number: number): ChangedFilesRecord {
  return {
    number,
    state: 'files-unknown',
    paths: [],
    previousPaths: [],
    headRefOid: null,
  };
}

function isRenameResult(value: unknown): value is ChangeRequestRenameFiles {
  return (
    isRecord(value) &&
    typeof value.rowCount === 'number' &&
    Number.isSafeInteger(value.rowCount) &&
    value.rowCount >= 0 &&
    Array.isArray(value.previousFilenames) &&
    value.previousFilenames.every(
      (name: unknown) => typeof name === 'string' && name !== '',
    )
  );
}

function assertReadable(
  owner: string,
  repo: string,
  pullNumbers: readonly number[],
): void {
  if (typeof owner !== 'string' || !NAME_PATTERN.test(owner)) {
    throw new TypeError('changed files: the owner is not a repository owner');
  }
  if (typeof repo !== 'string' || !NAME_PATTERN.test(repo)) {
    throw new TypeError('changed files: the repo is not a repository name');
  }
  for (const number of pullNumbers) {
    if (!Number.isSafeInteger(number) || number < 1) {
      throw new TypeError(
        `changed files: ${String(number)} is not a pull request number`,
      );
    }
  }
}

/**
 * Reads the changed files of every pull request in `pullNumbers`. The result
 * has one record per entry, in input order, so a caller can pair them by
 * index. A repeated number would collide as a GraphQL alias, so it is read
 * once, and each of its entries gets its own copy of the record. A record is
 * `complete` with its new `paths` and the `previousPaths` of its renames, or
 * `files-unknown` with both empty; no pull request is missing from the result.
 * A `complete` record carries the head commit its files were read at, and it
 * is `files-unknown` when its pages do not all report the same head.
 *
 * The GraphQL data is read 50 pull requests per query. A query that fails as
 * a whole is retried one pull request at a time, and a pull request whose own
 * query still fails is `files-unknown` without affecting the others. A pull
 * request is also `files-unknown` when its collected path count differs from
 * its `changedFiles`, when its pagination does not reach the last page, or
 * when its renames cannot be read in full: only a pull request with a
 * `RENAMED` file reads REST (through `deps.renamedFiles`), and that read is
 * unknown on any error, on 3,000 or more rows (the endpoint's cap), or when it
 * yields fewer or more previous paths than GraphQL has `RENAMED` files.
 *
 * `deps` holds the two reads and each defaults to the real function; a test
 * passes stubs. The call throws before any read when the owner, the repo, or
 * a pull request number is not well formed.
 */
export function readChangedFilesForWindow(
  owner: string,
  repo: string,
  pullNumbers: readonly number[],
  deps: Partial<ChangedFilesDeps> = {},
): ChangedFilesRecord[] {
  assertReadable(owner, repo, pullNumbers);
  const graphql = deps.graphql ?? ghGraphql;
  const renamedFiles = deps.renamedFiles ?? listChangeRequestFilesForRenames;
  const numbers = [...new Set(pullNumbers)];

  const resolveRecord = (
    number: number,
    first: FilesPage | null,
  ): ChangedFilesRecord => {
    if (first === null) {
      return filesUnknown(number);
    }
    const files = collectFiles(
      first,
      (after) =>
        queryPages(graphql, owner, repo, [number], after)?.get(number) ?? null,
    );
    if (files === null || files.length !== first.changedFiles) {
      return filesUnknown(number);
    }
    const paths = files.map((file) => file.path);
    const renamedCount = files.filter(
      (file) => file.changeType === 'RENAMED',
    ).length;
    const { headRefOid } = first;
    if (renamedCount === 0) {
      return {
        number,
        state: 'complete',
        paths,
        previousPaths: [],
        headRefOid,
      };
    }
    let renames: unknown;
    try {
      renames = renamedFiles(owner, repo, number);
    } catch {
      return filesUnknown(number);
    }
    if (
      !isRenameResult(renames) ||
      renames.rowCount >= REST_ROW_CAP ||
      renames.previousFilenames.length !== renamedCount
    ) {
      return filesUnknown(number);
    }
    return {
      number,
      state: 'complete',
      paths,
      previousPaths: [...renames.previousFilenames],
      headRefOid,
    };
  };

  const recordsByNumber = new Map<number, ChangedFilesRecord>();
  for (let start = 0; start < numbers.length; start += BATCH_SIZE) {
    const chunk = numbers.slice(start, start + BATCH_SIZE);
    const batch = queryPages(graphql, owner, repo, chunk, null);
    for (const number of chunk) {
      const first =
        batch !== null
          ? (batch.get(number) ?? null)
          : (queryPages(graphql, owner, repo, [number], null)?.get(number) ??
            null);
      recordsByNumber.set(number, resolveRecord(number, first));
    }
  }
  return pullNumbers.map((number) => {
    const record = recordsByNumber.get(number) ?? filesUnknown(number);
    return {
      ...record,
      paths: [...record.paths],
      previousPaths: [...record.previousPaths],
    };
  });
}

/**
 * kurone-kito/idd-skill#5589: whether `record` may feed a low-risk exemption
 * for the head `expectedHead`. It is true only for a `complete` record whose
 * files were read at exactly that head and that holds no renamed file. Two
 * matching head reads around the file reads do not prove the files describe
 * the head, so a caller checks the record itself.
 *
 * A record with a renamed file is refused: its `previousPaths` come from a
 * REST read that names no head, so no unbound read may feed an exemption.
 * A pull request that renames a file therefore loses the exemption, a
 * docs-only rename included. A missing record, a `files-unknown` record, a
 * record without a head, and an `expectedHead` that is not a full commit
 * object name all return false.
 */
export function changedFilesBoundToHead(
  record: ChangedFilesRecord | null,
  expectedHead: string,
): boolean {
  if (record === null || record.state !== 'complete') {
    return false;
  }
  if (typeof record.headRefOid !== 'string') {
    return false;
  }
  const expected = typeof expectedHead === 'string' ? expectedHead.trim() : '';
  if (!HEAD_OID_PATTERN.test(expected)) {
    return false;
  }
  return (
    record.headRefOid.toLowerCase() === expected.toLowerCase() &&
    record.previousPaths.length === 0
  );
}
