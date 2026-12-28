---
type: guide
title: Local Linux CI with nektos/act
description: Explains how this repository runs three of its Linux pull-request CI jobs locally through nektos/act, and what that run needs and skips.
tags: [ci, nektos-act, dogfood]
---

# Local Linux CI with nektos/act

`pnpm run ci:act` runs three of this repository's Linux pull-request CI
jobs locally through [nektos/act](https://github.com/nektos/act), so a
problem can be caught before a push. It is opt-in and repository-local:
it is not part of `commands.pre-push-validate` or any other command set,
and it is not distributed through `idd-template/`.

```sh
pnpm run ci:act
```

Run it from a clone or from a linked worktree. The script tests the
working tree as it stands: act copies the tree into the container, so
uncommitted changes and untracked files that are not ignored are tested
too, not only the commit.

Prerequisites:

- act (tested with act 0.2.99) and a running Docker daemon.
- A clone whose git common directory is owned by uid and gid 1000:1000.
  The script checks this and stops with a message otherwise. The jobs run
  as the image's `node` user, which has a writable HOME. The script uses
  GNU `stat -c`, so it needs Linux or WSL.
- Network access for the first build of the runner image, to pull the base
  image from Docker Hub and to fetch packages from `deb.debian.org`, and
  when an action is not yet cached, to fetch it. The two `pnpm-boundary`
  jobs install pnpm and Node at run time, so they need network on every
  run.
- A warm pnpm store or network access for the config-dependency install
  that the first `pnpm run` in a fresh clone or worktree performs.
- A local `origin/main` ref. `node scripts/audit-docs.mjs` diffs against
  it, because act's default event carries no base. Fetch it first with
  `git fetch origin main`.

Each job runs in the image `idd-act-runner:local`, which the script builds
from `.github/act/Dockerfile` before the jobs; later builds reuse the Docker
cache. It is `node:24.21.0-trixie`, selected by tag rather than by digest,
plus `jq` and, from trixie-backports, git, the tools that GitHub's
`ubuntu-latest` runner ships and these jobs need. Without them, observed
2026-12-20 (issue `#5649`), 25 tests in
`tests/copilot-human-review-workflow.test.mts` failed because `jq` was
missing, and a test in `tests/b1-leftover-preserve.test.mts` failed under
the image's git 2.47.3 and passes with git 2.53.0. `--pull=false` is kept
because the image exists only locally. Runs from two checkouts on one Docker
daemon share the tag `idd-act-runner:local`, so do not overlap them when
their `.github/act/Dockerfile` files differ: the later build replaces the
tag that the earlier run still uses for its remaining shards (preventive;
no observed incident yet). The full `node:24.21.0-trixie` tag is the base
rather than the `-slim` variant, because the slim image has no `git`; a local
2026-10-27 check found `git` missing from the slim image and present in the
full tag. The script runs these jobs in order and stops at the first failure,
and it runs the shards of both `pnpm-boundary` workflows one at a time:

- `lint`: the bare-Node lane. It runs the static audits with no dependency
  installed and no longer runs the test suite (issue `#5182`).
- `pnpm-boundary`: the aggregate job (issue `#4993`). The script runs each
  `pnpm-boundary-group` shard alone with `--matrix shard:<name>`, in the
  order `typecheck`, `test-1`, `test-2`, `test-3`, `distribution`, and then
  `lint` (Node 22 only), and act runs the aggregate summary job after each
  shard. That job passes when `pnpm-boundary-group` succeeded and
  `pnpm-boundary-full` was skipped, and also in the full-suite fallback
  described below (group skipped, full succeeded), so check that its printed
  lines read `pnpm-boundary-group: success` and `pnpm-boundary-full: skipped`.
  Each shard runs
  `pnpm install --frozen-lockfile --prefer-offline` with `HUSKY=0`, then
  its own `pnpm run check` groups (a test part runs its own list of test
  files with `pnpm exec node --test`), and the `distribution` shard also
  runs `node scripts/check-pnpm-boundary.mjs`. When act does not resolve the
  repository as `kurone-kito/idd-skill`, the `pnpm-boundary-full` job runs
  the whole suite instead. Because the script calls act once per shard,
  each of those calls would then run the whole suite, six times per
  workflow. By the summary job's accepted result pairs the script should
  still exit 0 when that suite passes. That path has not been run under
  act: an act 0.2.99 dry run on 2026-12-21 (issue `#5649`) with
  `--remote-name` naming no remote only planned `pnpm-boundary-full` for
  a `--matrix shard:distribution` call. The printed summary lines above
  show which mode ran. Before the first push of PR `#5018`, the shard path
  (`pnpm-boundary.yml` with `-j pnpm-boundary`) was replayed locally with
  act 0.2.94. That replay exposed lint and test content failures, both
  fixed before the push.
- `pnpm-boundary-node22-floor`: the same reusable workflow on the Node
  version that its `node-version-file: .node-version` input selects, which
  is Node 22. Under act the `pnpm-boundary` job takes the `node-version`
  fallback lane, Node 24.x, for its typecheck, test, and distribution shards
  (an act 0.2.97 dry run of `-j pnpm-boundary` on 2026-11-17 listed no other
  version for those shards), so the floor job is the only one of the three
  jobs that runs those shards on Node 22. The lint shard of the
  `pnpm-boundary` job always runs on Node 22 (issue `#5263`), and so does
  the lint shard of the floor workflow. On GitHub, the
  `pull_request` matrix runs every shard but lint on Node 22, 24.x, and
  26.x.

Compared with `commands.pre-push-validate`, the script adds the
bare-Node run with no installed dependency, the frozen-lockfile install
with the pnpm boundary check, and the Node 22 floor run. The pre-push
command set performs none of those.

The shards run one after another because, observed 2026-12-20 (issue
`#5649`), act ran the matrix entries of one job at the same time even with
`--concurrent-jobs 1`. On the first run after an action pin changed,
several shards cloned the same uncached action at once and `Setup pnpm`
failed with a missing `.gitignore`. With every shard running, the host load
average reached about 17 on 24 cores and wall-clock tests failed.

The test suite can fail when the host is under heavy load, because some
tests use wall-clock limits: a 2000 ms limit in
`tests/resume-route-selection.test.mts` and a 700 ms read budget in
`tests/provider-outage-park-read-runtime.test.mts`. Local act runs of this
change on 2026-10-27 hit this failure in the lint job's bare-Node test suite
step, as recorded in pull request `#4773`. Issue `#5182` removed that step,
and the same test files still run in the `test` parts of the
`pnpm-boundary` job. Rerun the job on a quieter host before treating such a
failure as a code defect.

A linked worktree mounts the git common directory read-only at the same
path, so the checkout inside the container can read the worktree's git
metadata. The 2026-10-27 probe recorded in issue `#4756` found that the
worktree's git directory path is absent in the container without the
mount. A clone needs no extra mount. The job uid matches the owner of the
common directory, so git accepts the mounted repository without a
`safe.directory` setting. For a linked worktree, the common directory's
path must contain no spaces or colons, because the mount is passed to act
and docker inside an option string.

The container runs with `--init`. Without an init process, the container
that act starts keeps a killed child process as a zombie, so a liveness
check still sees the process. On 2026-10-27, in local runs of this change
recorded in pull request `#4773`, two tests in
`tests/idd-critique-telemetry-hook.test.mts` failed in two runs without the
flag: one waits for a hung hook to be killed, the other for a backgrounded
descendant to be killed. They passed in a third run with the flag. A
container whose PID 1 was a plain `tail -f` process reproduced the same two
failures on the same day, and `--init` cleared them.

The jobs the script does not run, and why:

- `idd-doctor`: its checkout pins the commit under test. A 2026-10-27
  probe showed act downloading that commit from GitHub, so the job checks
  the pushed commit, not the local tree. `commands.pre-push-validate`
  runs the same check on the local tree through `pnpm run doctor:github`.
- `lint-windows`: act's Docker containers cannot provide a Windows
  runner (preventive; no observed incident yet).
- `analyze`: CodeQL uploads its results to code scanning with
  `security-events: write` (preventive; no observed incident yet).
- `idd-advisory-convergence` and the workflows that review, comment,
  label, or merge: they read or write GitHub state, so
  a local run would act on that state (preventive; no observed incident
  yet).

The image sets no user, so a container would run the jobs as root, and
root ignores the POSIX permission bits that some tests rely on. The
script therefore passes `--user 1000:1000`. In the 2026-10-27 probe, the
grok test in `tests/token-cost-adapter-grok.test.mts`, which reads a file
with mode `000`, failed as root in `node:24.21.0-trixie-slim` with
`2 !== 1`, and passed as uid 1000. Other test files, such as
`tests/idd-config.test.mts` and
`tests/token-cost-event.test.mts`, depend on the same bits. Some of them
skip rather than fail as root, so a root run would lose their coverage
without any failure. The uid is part of the design, not a convenience.

## Posting local results as commit statuses

While GitHub Actions cannot run (roadmap `#5647`), the required checks of
a pull request have no producer on GitHub. `node scripts/local-ci-status.mjs`
runs the two local commands that stand in for them on one pull request's
head and, with `--apply`, posts the results as commit statuses. It is
repository-local and Linux-only, and it is not distributed through
`idd-template/`.

```sh
node scripts/local-ci-status.mjs --pr <number> [--apply] [--lock-wait <minutes>]
```

Without `--apply` the helper runs both commands, reports what it would
post, and posts nothing. With `--apply` it posts these two contexts on
the tested commit, each `success` on exit code 0 and `failure` otherwise:

- `local/ci`: the result of `pnpm run ci:act`, which covers the jobs
  described above. It does not cover Node 26.x: under act the
  `pnpm-boundary` job runs its typecheck, test, and distribution shards on
  Node 24.x and the floor job runs them on Node 22, while the GitHub
  `pull_request` matrix also runs Node 26.x.
- `local/idd-doctor`: the result of `pnpm run doctor:github` on the host,
  the check that act cannot run (see "The jobs the script does not run"
  above). It is also `failure` when the output contains
  `github checks skipped`, the line `idd-doctor` prints when it could not
  use `gh`, because a run that skipped the GitHub checks proves nothing.

Each description names the act version and the run time, for example
`act version 0.2.99, 37m12s`.

The helper refuses to start, and posts nothing, unless the pull request
is open and comes from this repository (a fork's code is never run here),
the platform is Linux, Docker answers, act runs, `gh` is authenticated,
and the checkout is clean with `HEAD` equal to the pull request head.
Clean means that `git status --porcelain --untracked-files=all` prints
nothing, whatever the operator's `status.showUntrackedFiles` setting says,
because act copies untracked files too. Check out the pull request head in
a clean clone or linked worktree first: act tests the working tree, so the
statuses are only about the commit that tree holds. The helper checks
again that the tree is still clean, `HEAD` is still the tested commit, and
the pull request head has not moved, after the lock wait and after each
command; otherwise it posts nothing, because a status must never vouch for
a commit that was not the one tested.

Both commands run through `node scripts/idd-local-admission.mjs --`, so
they take one of the host's validation slots, and the helper first takes
an exclusive host lock on `idd-skill/local-ci-status/run.lock` under the
state directory. The lock keeps two runs from using act and the shared
Docker tag `idd-act-runner:local` together (see the tag note above). It is
released when the helper exits, so a second run waits for `--lock-wait`
minutes (default 120) and then stops with `lock-timeout`. The release
follows the helper's own exit, not the end of every command: after SIGKILL,
or after the admission helper reports that a command may have started
(its exit code 3), the admitted command can still be running when the next
run takes the lock. The operator accepts that risk; look at the validation
queue first when a run ends that way. On SIGINT or SIGTERM the helper
stops the running command, waits for it to exit, and exits without posting;
a signal sent to the helper alone while the statuses are being posted
lets the posting finish, but a Ctrl-C from the terminal also stops the
running `gh`, and the run then ends as `post-failed`. The output of both
commands goes to stderr; stdout is one JSON object with `pr`, `tested`,
`mode`, `reason`, `detail`, `statuses`, `posted`, and `notPosted`.
`statuses` lists the result of each command that finished, and a refusal
that comes after one of them still lists it; only `posted` names what
reached GitHub.

The exit code is 0 when both commands passed and, with `--apply`, both
statuses were posted. It is 1 when a command failed, or when a status
could not be posted (`reason: post-failed`; run the helper again on the
same head). It is 2 for an invalid argument, which prints a message to
stderr and nothing to stdout, or for a refusal that posts nothing, with
one of these `reason` values:

- `precondition`: the pull request is not open (or closes during the
  run), comes from a fork, the platform is not Linux, or the checkout is
  dirty or not at the pull request head.
- `infrastructure`: `gh`, Docker, act, `flock`, or the lock directory
  cannot be used, the admission helper refused or lost a command, or the
  run was interrupted.
- `lock-timeout`: another run held the host lock for the whole wait.
- `tree-changed`: the checkout changed after the run began.
- `head-moved`: the pull request head moved after the run began.
