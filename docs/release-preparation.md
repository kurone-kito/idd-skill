---
type: guide
title: Preparing a release
description: Explains how a session authors and publishes the held issue set for the next release of this source repository, and what stays with the operator.
tags: [release, authoring, dogfood]
---

# Preparing a release

This page is the runbook behind one sentence: "prepare the next release". It
is for this source repository only. It is not distributed through
`idd-template/` or `skills/`, because it describes how this repository is
released.

Two pages already own the rules, and this page links them instead of
restating them. Both ship to adopters.

- [Template Version and Staleness](customization.md#template-version-and-staleness)
  owns the version policy.
- [Signed annotated release tags](idd-helper-scripts.md#signed-annotated-release-tags-idd-release-tag)
  owns the tag command, its preconditions, and its refusals.

Neither says how this repository's maintainers author and sequence the
release issues. This page covers that. Each cut so far rebuilt its set by hand
from the previous cut's issues: `#5398` to `#5400` for `v0.19.0`, then `#5499`
to `#5501` for `v0.20.0`.

## Trigger and boundary

The sentence asks a session to author and publish the issue set for the next
release: a roadmap and three children, all held under the authoring hold (the
`status:authoring` label by default). The session stops there. It does not
release the set, open the bump pull request, or cut the tag. Release is a
separate operator request that follows
[Authoring hold and release](../skills/issue-authoring/references/contract.md#authoring-hold-and-release).
Once the operator releases the set, the bump runs through the IDD loop, and
the tag stays outside it.

## Preflight

Run these from the primary checkout before drafting anything.

```sh
git fetch origin --tags
git tag --list 'v*' --sort=-version:refname
git cat-file -t <tag>
TZ=UTC git log -1 --date=format-local:%F --format='%s %cd' '<tag>^{commit}'
git show origin/main:package.json | grep '"version"'
git rev-parse origin/main
git log --merges --first-parent --format=%s <tag>..<base> | wc -l
gh issue list --state open --search 'roadmap: in:title' --json number,title
gh issue list --state closed --limit 200 \
  --search 'roadmap: in:title closed:>=<tag date>' --json number,title
gh issue list --state all --search '"<version>" in:title' --json number,title
gh issue list --state all --search '"v<version>" in:title' --json number,title
```

1. Take the newest tag from the second command. The third prints `tag` when it
   is annotated; a lightweight tag prints `commit`.
2. The fourth prints the tag commit's subject and its committer date in UTC,
   which is the `<tag date>` of the ninth command. The subject must be the
   merge of the previous bump pull request: it starts with "Merge pull
   request" and names that pull request's branch.
3. The fifth prints the version at `origin/main`. When it equals the tag
   without the `v`, no cut is in progress. A higher version means that a bump
   has merged and its tag is pending, so the set exists: report that instead
   of authoring a second one. Observed 2026-12-28 (pull request `#5807`):
   `main` carried `0.21.0` while the newest tag was still `v0.20.0`.
4. Record the base commit that the sixth command prints, and the range count
   that the seventh prints. The count grows while the set is authored.
   Observed 2026-12-28 (issue `#5798`): the range held 121 merges when the
   `v0.21.0` set was authored and 128 at the bump issue's claim base. Put the
   base and the count in the bump issue as "at authoring time", and tell the
   executing session to run the command again at its own base.
5. The eighth and ninth commands list the open roadmaps and the roadmaps that
   closed since the tag. The closed ones are the likely trigger of the cut
   (roadmap `#5797` names `#5654` and `#5655` for `v0.21.0`); the open ones
   are what the cut may wait for. Record what the request says the cut waits
   for or leaves out, in the roadmap and the bump issue. The `v0.20.0` cut
   waited for roadmap `#5494`; for `v0.21.0` the operator decided not to wait
   for roadmap `#5620`. When the request is silent and an open roadmap is
   still merging children, ask the operator before you draft.
6. Settle the target version before the last two commands: the request names
   it, and when it names none, the next section's version rule and tree search
   decide it. The last two commands search open and closed issues for that
   version, so that a set that already exists is found; when one is, report it
   instead of authoring a second one. Run both: the bump issue's title carries
   the number without a `v`, and the other titles of the `v0.21.0` set carry it
   with one.

## Version and default changes

The version rule, including when a release is a patch and what the "Default
changes" listing must hold, is in the policy section linked above. Name that
section in the issues you author and do not copy it. Three things are specific
to this repository.

- Search the recorded base commit, not the working tree, which can be behind
  `origin/main`, for texts that already pin a number, and read the versions
  they print:

  ```sh
  git grep -h -o -i -E 'since v?[0-9]+\.[0-9]+\.[0-9]+' <base> \
    -- . ':!CHANGELOG.md' | sort | uniq -c
  ```

  A number above the last tag is already pinned by the tree. The `v0.21.0` cut
  found "Deprecated since 0.21.0" in `schemas/policy.schema.json`, both
  `config.example.jsonc` files, and several guides, so a different number
  would have made them wrong. Pin the number in the bump issue and say that
  only the operator may change it.
- Survey the user-visible surface between the tag and the base. The previous
  bump issue lists it; re-check that the list is still complete. Read each
  merged pull request's "IDD impact" boxes, from
  `.github/pull_request_template.md`, as a first hint only: they name the kind
  of change, by path or by judgment, not reliably whether an adopter
  receives it.
  Observed 2026-12-28 (pull requests `#5693` and `#5539`): each ticks boxes
  for a change that stays local to this repository. Decide adopter reach from
  the changed paths and the diff, for example whether the change ships through
  `idd-template/`, `skills/`, or the helper sources behind the `bin` entries.
- Pin a default change only with a verified fact and one `Migration:`
  sentence. Check the fact against the code and instruction text at the base,
  for the old behavior and the new, and not against a pull request title.
  Observed 2026-12-28 (issue `#5798`): review of the bump pull request found
  two pinned entries with a wrong fact or migration sentence, and each
  correction was reported on the issue before the change.

## The set

The set is a roadmap and three children. The roadmap lists the children in its
`## Tracks`. The tag issue names the bump issue, and the link follow-up names
the tag issue, each on a `Blocked by` line. The bump issue has such a line
only when the cut waits for another roadmap, as the `v0.19.0` and `v0.20.0`
bump issues did.

- **The roadmap** is the anchor. It holds the release goal, why this version,
  and what the operator ruled out of this cut. Its success criteria state the
  end state of the three tracks.
- **The bump issue** pins the version, the baseline (base commit and range
  count, as authoring-time facts), the default-change candidates with their
  `Migration:` sentences, the CHANGELOG placement and heading-date rule, the
  five version fields, and the first-line format of the single `Release cut:`
  comment that the bump session posts after the merge. It leaves the grouping
  and wording of the other entries, and any pull request that merges after
  authoring, to the executing session.
- **The tag issue** carries `status:blocked-by-human`. It says that it does
  not run through the IDD loop, which comment it reads as its input, and which
  two inputs the operator supplies. It also tells the session to record the
  result on the issue and to close it only when the checks that the issue
  names pass, so the link follow-up that it blocks can start. The command,
  its preconditions, and its refusals are described in the helper guide
  linked above.
- **The link follow-up** lists the files whose pinned links and latest-tag
  statements move to the new tag, and pins both a grep that must print nothing
  and the count of links and statements at authoring time, so that deleting
  every pin cannot pass as success (preventive; no observed incident yet). It
  leaves the check for an open pull request on those files to the executing
  session.

The previous cuts' issues are the model. The `v0.19.0` and `v0.20.0` cuts had
no release roadmap of their own, so read the newest one, `#5797` for `v0.21.0`,
and the latest two sets of children, which the bump issues lead:

```sh
gh issue list --state all --search '"chore(release): bump to" in:title' \
  --json number,title
```

Quote the phrase. Observed 2026-12-27 (issue `#5801`): with `gh issue list`,
the unquoted phrase returns nothing.

## Authoring and publishing

Use the issue-authoring skill from the process source that
[User-global isolation](../AGENTS.md#user-global-isolation) names, not an
installed copy. Publish the roadmap shell first, then the children in
dependency order, then edit `## Tracks`. Every issue is held with the
authoring label, and the session leaves them held.

Audit each body before publishing with `node scripts/audit-authored-issue.mjs`.
Every audit takes `--body-file <body>`. Choose the shape for the issue:

- `--shape roadmap` for the roadmap.
- `--shape child --title '<title>'` for each track. The audit fails without
  the title. For the tag issue, add
  `--expect-bucket blocked-by-human --label status:blocked-by-human`; the
  issue also carries the matching bucket marker in its body.

For the `child` shape, the audit also runs the
autonomous-completion check that Discover runs later. That check reads a word
such as "key", "token", or "credential" near words that name a person who must
supply it, as a hand-off. Observed 2026-12-28 (issue `#5801`): the sentence
"Each key must be set by the operator before the release." fails it, while
"Read the iddVersion key in the config." passes. Write setting, field, entry,
or file when you mean a configuration key or a signing input.

## After the operator releases

1. The operator releases the set. The bump issue is then ordinary IDD work.
   After its pull request merges, its session posts the one `Release cut:`
   comment and closes the issue. The tag issue keeps `status:blocked-by-human`.
2. The operator removes that label from the tag issue and directs a session
   with the signing inputs the issue names. The session runs the helper from
   the guide linked above, does not use the IDD loop, records the result on
   the tag issue, and closes it only when the checks that issue names pass.
3. The link follow-up is blocked by the tag issue, so it runs through the IDD
   loop once the tag exists and the tag issue is closed.
