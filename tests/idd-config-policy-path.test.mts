import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { test } from 'node:test';

import {
  isPolicyPathBlockedByAncestor,
  policyEntryPresent,
} from '../src/scripts/idd-config.mts';
import { trackTempDirectories } from './temp-fixtures.mts';

const makeTempDir = trackTempDirectories();

// #5403: direct tests of the policy-path presence helpers. They run on every
// platform. A directory link uses the junction type on win32, which needs no
// privilege. A file link needs a privilege some Windows runners lack, so the
// file-link cases skip when a live probe finds that the link cannot be made.
const DIRECTORY_LINK = process.platform === 'win32' ? 'junction' : 'dir';

function sandbox(): string {
  return makeTempDir(join(tmpdir(), 'idd-policy-path-'));
}

/**
 * Skip only when this host cannot create a file symbolic link. Prefer a live
 * probe over a blanket win32 skip, so a Developer Mode host still runs the
 * file-link cases (the same policy as `symlinkSkipReason` in
 * `tests/user-global-install.test.mts`, issue #5290).
 */
function fileLinkSkipReason(): string | false {
  if (process.platform !== 'win32') return false;
  const root = sandbox();
  const target = join(root, 'target.txt');
  writeFileSync(target, 'x');
  try {
    symlinkSync(target, join(root, 'probe-link'));
    return false;
  } catch {
    return 'file symbolic link creation is denied on this Windows host';
  }
}

const FILE_LINK_SKIP = fileLinkSkipReason();

test('a path below a regular file is blocked (#5403)', () => {
  const root = sandbox();
  writeFileSync(join(root, '.github'), 'not a directory\n');
  assert.equal(
    isPolicyPathBlockedByAncestor(join(root, '.github', 'idd', 'config.json')),
    true,
  );
});

test('a path whose ancestors are all absent is not blocked (#5403)', () => {
  const root = sandbox();
  assert.equal(
    isPolicyPathBlockedByAncestor(join(root, 'a', 'b', 'c.json')),
    false,
  );
});

test('a missing entry inside an existing directory is not blocked (#5403)', () => {
  const root = sandbox();
  mkdirSync(join(root, '.github', 'idd'), { recursive: true });
  assert.equal(
    isPolicyPathBlockedByAncestor(join(root, '.github', 'idd', 'config.json')),
    false,
  );
  assert.equal(
    policyEntryPresent(join(root, '.github', 'idd', 'config.json')),
    false,
  );
});

test('a dangling entry is present because lstat sees it (#5403)', {
  skip: FILE_LINK_SKIP,
}, () => {
  const root = sandbox();
  mkdirSync(join(root, '.github', 'idd'), { recursive: true });
  const link = join(root, '.github', 'idd', 'config.json');
  symlinkSync(join(root, 'missing-target.json'), link);
  assert.equal(policyEntryPresent(link), true);
});

test('a symbolic-link ancestor to a directory is followed and not blocked (#5403)', () => {
  const root = sandbox();
  const real = join(root, 'real');
  mkdirSync(real);
  const link = join(root, 'link');
  symlinkSync(real, link, DIRECTORY_LINK);
  assert.equal(isPolicyPathBlockedByAncestor(join(link, 'config.json')), false);
});

test('a symbolic-link ancestor to a regular file is blocked (#5403)', {
  skip: FILE_LINK_SKIP,
}, () => {
  const root = sandbox();
  const plain = join(root, 'plain.txt');
  writeFileSync(plain, 'not a directory\n');
  const link = join(root, 'link-to-file');
  symlinkSync(plain, link);
  assert.equal(isPolicyPathBlockedByAncestor(join(link, 'config.json')), true);
});

test('the walk reaches the filesystem root and terminates (#5403)', () => {
  const missing = join(
    parse(tmpdir()).root,
    'definitely-missing-5403',
    'x.json',
  );
  assert.equal(isPolicyPathBlockedByAncestor(missing), false);
});
