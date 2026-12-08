---
type: guide
title: User-global installation
description: Installs IDD and its skills for the current user, explains how user-global policy layers and overrides resolve, and states the activation gate and the CI off switches.
tags: [user-global, install, policy, activation]
---

# User-global installation

The user-global installer places the IDD instruction payload and stable
dispatch entries for `issue-authoring` and `idd-spec-audit` into the current
user's own directories. Complete skill bundles are stored in immutable prepared
sets and loaded only after the repository/session selection is verified. It
also wires the gated entry text into each selected harness's entry file. How
the text is wired differs by harness, as the What gets written section
explains. A separate command removes what its receipt records. Paths
that a failed receipt write leaves unlisted need manual cleanup, as described
under [Failure outcome](#failure-outcome).

The installer supports Claude Code, Codex CLI, and OpenCode. The other
harnesses are deferred; see [Deferred harnesses](#deferred-harnesses).

## Relationship to earlier verdicts

This page does not reverse any recorded no-go verdict. Three documents decided
other questions:

- [Claude Code skill strategy](claude-skill-strategy.md) decided against
  packaging the IDD execution loop as a Claude Code skill.
- [Skills-based on-demand delivery](skills-delivery-investigation.md) concluded
  no-go on delivering IDD phase instructions as skill bundles.
- [APM distribution strategy](apm-distribution-strategy.md) recommended No-Go on
  adopting Microsoft APM as an additional distribution channel.

Those verdicts cover how phase instructions are delivered. The installer
decides only where the already-shipped payload is placed for each harness. No
phase file becomes a skill.

The rule in `AGENTS.md` against checked-in `.agents/skills/` mirrors covers
repository files. An installed copy under `~/.agents/skills/` lives in the
operator's home directory, outside every repository, so it is not a mirror and
the rule does not apply to it.

## Commands

Run the installer with `node scripts/idd-onboard.mjs` from a checkout of
`kurone-kito/idd-skill`. The package `@kurone-kito/idd-skill` is private in this
checkout, so this page does not assume a registry install. After a successful
install the installer prints `npm install -g` and `pnpm add -g` commands that
name the commit archive below. It never runs them itself. Replace `<commit>`
with the full 40-character commit of the reviewed checkout, which is the
`sourceCommit` that `--distribution prepare` reports.

```text
npm install -g https://codeload.github.com/kurone-kito/idd-skill/tar.gz/<commit>
pnpm add -g https://codeload.github.com/kurone-kito/idd-skill/tar.gz/<commit>
```

```sh
node scripts/idd-onboard.mjs --install-user-global [--harness <list>] [--dry-run]
node scripts/idd-onboard.mjs --uninstall [--dry-run]
```

- `--install-user-global` installs the payload, both skill dispatch
  entries, and the receipt, then edits the selected entry files.
- `--harness <list>` takes a comma-separated list of `claude`, `codex`, and
  `opencode`. The default is all three. Duplicates are ignored. An empty or
  unknown name is a usage error (exit 2). The flag chooses only which entry
  files are edited. The skill dispatch entries go to both skill roots
  whichever harnesses are chosen.
- `--uninstall` removes what the receipt lists. It takes no `--harness`.
- `--dry-run` prints the plan without writing anything.

Both modes take no `--target`, `--source`, `--profile`, `--hold`, `--force`,
`--apply`, or `--allow-root`. Any of these is a usage error (exit 2), and
nothing is written.

Each path is reported on stdout as `create`, `change`, `keep`, or `remove`. A
refusal or a failure goes to stderr as `idd-onboard: refuse: ...` or
`idd-onboard: fail: ...`, and names the path or variable it stopped at. An
invalid `HOME` or data root can fail before any path exists. The message then
names the unresolved root or variable instead.

A file or `current` link that install keeps without recording it is shown with
`(not recorded)` in its plan line. A version directory has no plan line, so it
appears only in the list after the plan. Each listed path names the selection
routes it blocks. The recovery is to move the skill directory that holds each
named `SKILL.md`, or the named version directory, aside (rename it; do not
delete it), rename each named payload file aside the same way, remove a
`current` link that the receipt does not list or that points at a moved
directory, and rerun `--install-user-global`.

Exit codes: 0 means done, or planned with `--dry-run`. 1 means the run refused
before writing anything, or failed after a clean plan. 2 means a usage error.

## Preconditions

- `HOME` must be a qualified root: an absolute path that does not start with
  `//` on POSIX. The installer refuses otherwise. `XDG_DATA_HOME`,
  `XDG_CONFIG_HOME`, and `CODEX_HOME` are used only when they are qualified
  roots. Otherwise the defaults under `HOME` apply.
- The installer never creates the directory above a root it installs into.
  These parents must already exist, and a missing one refuses the whole run
  before any write:
  - the parent of the data root, for example `~/.local/share` or
    `$XDG_DATA_HOME`;
  - `~/.claude` and `~/.agents`, the parents of the two skill roots. Both are
    required even when `--harness` selects only Codex CLI;
  - when OpenCode is selected, `~/.config` or `$XDG_CONFIG_HOME`, the parent of
    the OpenCode directory;
  - when Codex CLI is selected and `CODEX_HOME` is set to a qualified path, the
    parent of that path.

  The installer creates a harness directory itself, such as `~/.codex` or
  `~/.config/opencode`, when its parent exists and it is missing.
- On Windows, `HOME` (and every other declared root) must be a drive-letter or
  UNC qualified path, and the account must be allowed to create directory
  symbolic links (Developer Mode or an elevated token) because install
  publishes `current` with `symlinkSync`. The installer uses a Windows
  no-follow open for exclusive creates and for ordinary single-link reads.
  An interrupted publication that leaves a two-link name is hashed only after
  a containment walk and a matching `lstat`, because the helper refuses
  `nlink>1` (preventive; no observed incident yet). A missing helper, or a
  symlink or junction on an existing component, still refuses before any
  write (preventive; no observed incident yet).

## What gets written

| Item           | Location                                                                                                                   | Written when        |
| -------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| Payload        | `$XDG_DATA_HOME/idd-skill/<version>/` when `XDG_DATA_HOME` is a qualified root, else `~/.local/share/idd-skill/<version>/` | Always              |
| Current link   | `current` in the data root, pointing at the version directory                                                              | Always              |
| Receipt        | `receipt.json` in the data root                                                                                            | Always              |
| Claude skills  | `~/.claude/skills/issue-authoring/SKILL.md`, `~/.claude/skills/idd-spec-audit/SKILL.md`                                    | Always              |
| Agent skills   | `~/.agents/skills/issue-authoring/SKILL.md`, `~/.agents/skills/idd-spec-audit/SKILL.md`                                    | Always              |
| Claude entry   | `~/.claude/CLAUDE.md`                                                                                                      | `claude` selected   |
| Codex entry    | `$CODEX_HOME/AGENTS.md` when `CODEX_HOME` is a qualified root, else `~/.codex/AGENTS.md`                                   | `codex` selected    |
| OpenCode entry | `opencode.json` under `$XDG_CONFIG_HOME/opencode/` when `XDG_CONFIG_HOME` is a qualified root, else `~/.config/opencode/`  | `opencode` selected |

The gated entry text lives at `<data root>/current/user-global/entry.md`. Each
harness reaches it differently. Claude Code's `CLAUDE.md` gets an `@` import of
that file. `AGENTS.md` for Codex gets the entry text in a managed block between
two marker lines. `opencode.json` gets one string in its `instructions` array.
The installer edits an existing entry file in place. For a Markdown file it adds
or replaces only its own managed block. For `opencode.json` it adds one string
to the `instructions` array. The rest of the file stays as it was. When an entry
file does not exist, the installer creates it as a whole file that the receipt
lists.

## Receipt ownership on chezmoi-managed homes

The installer writes `receipt.json` in the data root when it runs
`--install-user-global`. Chezmoi does not deploy that file by default. A home
whose payload chezmoi applies therefore has no receipt, and activation reports
`migration-required` with receipt status `absent`.

Decision (operator decision Q5, recorded 2026-12-07 in the authoring session of
roadmap `#5547`; issue `#5552`): the installer owns `receipt.json` and the data
root on each machine, and chezmoi manages neither. A script that chezmoi runs on
a pin change reruns install and prepare. A plain chezmoi-managed receipt is
unsupported, because bind writes a `.idd-selection-<key>.json` file under the
version directory and appends one receipt entry for it for each bound session,
so a managed copy stops matching what chezmoi wrote. This supersedes the half of
option 1 in issue `#5469` in which chezmoi deploys the receipt (that option's
text: "chezmoi deploys `receipt.json`, and each re-import regenerates it"), and
it keeps installer ownership.

The receipt records absolute paths, so it describes the machine that wrote it.
The parser checks the `current` link entry and the OpenCode instruction target
against the data root. Other entries, such as the skill dispatch files and the
harness entry files, are absolute paths under the user's home. A receipt can
therefore parse while listing another home's paths. Do not copy, template, or
manage a receipt (preventive; no observed incident yet).

Chezmoi holds at most one `run_onchange_` script, keyed on the pin so that it
runs again when the pin changes. Consumer steps for each machine, as part of the
re-import procedure:

0. Start from destinations the installer can own. The installer does not adopt
   existing files. It keeps an existing file whose bytes match what it would
   write, without listing it in the receipt, and it refuses an existing file
   that differs. Chezmoi therefore manages none of the data root, the receipt,
   the four skill directories, and the entry files that install edits
   (`~/.claude/CLAUDE.md`, the Codex `AGENTS.md`, and `opencode.json`): remove
   them from its source state, because a file rewritten to differ from what
   install recorded makes the next install refuse it (preventive; no observed
   incident yet). On a home that chezmoi has already written to, the first run
   on that machine follows
   [Migrate a copy-managed home](#migrate-a-copy-managed-home). Observed
   2026-12-03 in issue `#5469`: the install refused an existing skill file that
   no receipt owned.
1. The script first creates the parents that the installer does not create: the
   data root's parent, `~/.claude`, `~/.agents`, and `~/.config` when OpenCode
   is selected, plus any other parent that [Preconditions](#preconditions)
   names.
2. From a checkout at the pinned commit, it runs
   `node <checkout>/scripts/idd-onboard.mjs --install-user-global`. That writes
   the payload, the `current` link, and `receipt.json`. It does not prepare a
   selection.
3. From the same checkout, it runs
   `node <checkout>/scripts/idd-onboard.mjs --distribution prepare` with
   `--session-id <id>`, `--source <checkout>`, and `--allow-root <checkout>`, as
   described in [Distribution selection](#distribution-selection). The confined
   root is the working directory plus each `--allow-root`, so the flag is needed
   unless the checkout is under the working directory. A bound session without
   preparation reports `preparation-missing`, not `ready`.
4. A change of the pin runs the script again. A same-version rerun keeps the
   existing bindings: in the replay of 2026-12-07, `receipt.json` and the
   binding file stayed byte-identical, the bound session stayed `session-bound`,
   and a new session was unbound until it bound. A rerun after a pin move is not
   yet verified.
5. Binds stay per session, outside the script. In each repository session, when
   activation reports `binding-required`, run
   `node <checkout>/scripts/idd-onboard.mjs --distribution bind --session-id <id>`
   from the repository, or `idd-onboard` once it is on `PATH`, then rerun
   activation. An adopter repository does not ship `scripts/idd-onboard.mjs`, so
   the checkout path is needed (observed 2026-12-08, issue `#5552`). It reports
   `ready` only after step 3 has succeeded.

The verification below was measured on the released tag `v0.19.0` under the
earlier receipt-restore flow of issue `#5469`, in which chezmoi captured the
receipt after preparation. Q5 replaced that flow. The results still show how the
receipt changes the verdicts. With the receipt present, activation reports
`binding-required` (unpinned route: `coherent-candidate`; pinned route:
`pin-preserved`). With the receipt absent it reports `migration-required`. After
the receipt was restored and bind ran, both routes reported `ready` with verdict
`session-bound`. The run used an isolated `HOME` and `XDG_DATA_HOME`, WSL, and no
real home. The pinned route used the `ephemeral-npx` helper runtime with
`packageSpec` set to the `v0.19.0` commit.

## Skill dispatch and migration

Each installed skill's `SKILL.md` keeps its original `name` and `description`
frontmatter, then uses the stable dispatcher body from
`idd-template/user-global/skill-entry.md`, and ends with an
`<!-- idd-skill-bundle: sha256:... -->` marker. The marker names the skill
bundle's component digest, computed the same way a prepared manifest records
it. The installer does not place the
full skill contracts or their references in the global skill roots. The
complete `skills/<name>/` trees live in each immutable set that
`idd-onboard --distribution prepare` creates under
`<data root>/prepared/<source commit>/`. `--install-user-global` prepares no
set.

Before reading a full contract, the host-owned wrapper must preserve
repository-local skill precedence, supply the stable session ID, and resolve
the active IDD selection with `idd-activation` or the standalone read-only
`idd-onboard --distribution inspect` route. The standalone route accepts any
report `source` whose report is verified, prepared, and compatible, with a
`coherent-candidate`, `pin-preserved`, or `session-bound` verdict. The
dispatcher checks that the prepared manifest names the selected commit and
matches the reported component digests, verifies the selected skill's
`SKILL.md` and each reference against the manifest hashes, then reads that
skill from the same prepared set. The one exception is an opted-in checkout:
its `ready` response without `selection.report` names a verified repository
copy in `selection.repositorySkillsRoot`, and the dispatcher reads the skill
from that root under the rules of the opt-in paragraph below.

The recorded `components.helper.invocation` names the set's entry helper; for
a set that `idd-onboard --distribution prepare` creates, it is the activation
command. The dispatcher does not run that command and does not pass it to the
contract, so this build only records it. Callers must not rebuild the
invocation from a mutable package (preventive; no observed incident yet).
Every helper the contract names resolves
through the repository's own `helperRuntime` profile, as the contract says.
The contract and its entry helper therefore come from one set, and an older
coherent build needs no newer publisher or selector. Those other helpers stay
with the selected build across a global update only when the repository pins
its `helperRuntime` package or vendors its helpers; a profile that runs the
commands on `PATH` uses whatever build is installed there.

The source repository records these installer-only payload files in
`audit/sync-manifest.json` under `userGlobalInstallerPayloads`. They are
included in the installed payload and prepared instruction component, but are
not added to the portable adopter import block. Resolve
`prepared/<source-commit>` under the qualified data root using the selected
report's commit;
`instructionsRoot` may name the checkout root for repository-local
instructions, so it is not always the prepared-set parent.

The selection resolver ties `global-current` and `installed-bundle` to a
prepared set through these entries. For a set whose instructions include
`user-global/skill-entry.md`, each global `SKILL.md` must be receipt-owned and
equal that set's skill frontmatter followed by the set's dispatcher body and
its bundle digest marker, so builds whose instructions and frontmatter are
identical still match only their own set. An older set without that template
still matches only through full copied bundles.

To migrate from copied skills or from a copied data root, follow
[Migrate a copy-managed home](#migrate-a-copy-managed-home).

Until a matching set is prepared, the dispatcher stops and reports the
inspection `verdict` and `recovery`; it never loads a copied global contract
instead. After an install with no matching prepared set, an unpinned
repository or a run outside Git reports `migration-required` with recovery
`migrate`, and a pinned repository reports `not-verified-usable` with
recovery `reselect`. Recovery `prepare` appears only when a matching set
exists but has lost files. For an unpinned repository or a run outside Git,
prepare the installed build, then rerun activation. For a pinned repository,
prepare the pinned commit instead; a pin that is not a full 40-character commit,
or one at v0.17.0 or older, must move first. Preparation reads
`schemas/distribution-manifest.schema.json` from the source commit, so a commit
without that file cannot be prepared. That covers every release through
v0.17.0. The global dispatcher has no set to load for such a build and stops;
on a host that gives project skills precedence over personal ones, a
repository-local skill copy still takes precedence over it.

An upgrade replaces each receipt-owned global `SKILL.md` with the dispatcher
and prunes unchanged receipt-owned files from the former full skill copies.
Their former subdirectories stay listed in the receipt, and on disk, until
uninstall. Edited files, unowned collisions, or unsafe parents stop the
migration. The installer does not change any prepared set or
repository/session binding, so those remain available. An incomplete
receipt-owned prepared set, such as one left without `manifest.json` by an
interrupted preparation, stops the install (preventive; no observed incident
yet). It does not rewrite external host wrappers or silently fall back to a
copied global contract.
External wrappers remain operator-owned and must be diagnosed or updated by
their owner.

## Migrate a copy-managed home

A copy-managed home is one where a copy tool, such as `cp -a`, `rsync -a`, or
chezmoi, deployed the data root, the skill directories, or the managed entry
blocks instead of the installer. The installer never adopts such files. It keeps
one whose bytes match without recording it, so that uninstall never removes a
file the installer did not write (issue `#4243`, rule S1), and it refuses one
that differs. The route is therefore to move each copy aside and let install and
prepare write it again. Operator decision Q3, recorded 2026-12-07 in the
authoring session of roadmap `#5547`, chose move-aside over adopting. Adopters
hit the refusals below in the reports of 2026-12-01 and 2026-12-03 and in the
replays of 2026-12-07 (issue `#5552`), and the rerun of 2026-12-08 reproduced
each of them.

First stop the copy tool from deploying the data root and the four skill
directories (`~/.claude/skills/issue-authoring`, `~/.claude/skills/idd-spec-audit`,
`~/.agents/skills/issue-authoring`, and `~/.agents/skills/idd-spec-audit`), or it
puts the copies back. It must not rewrite the entry files either: install edits
`~/.claude/CLAUDE.md`, the Codex `AGENTS.md`, and `opencode.json` in place, and
a tool that later rewrites one of them so that it no longer matches what
install recorded makes the next install refuse it. A file that already carries
the matching block is the exception, and entry 7 describes it. To move a copy
aside, rename it with `mv` into a backup directory outside both skill roots,
because a moved copy left in a skill root can still be read as a skill. Never
delete a copy. These warnings are preventive; no observed incident yet.

In the checklist, `<data root>` is the `idd-skill` directory that the Payload
row of [What gets written](#what-gets-written) names, and `<checkout>` is the
checkout that install runs from. Each entry says how to recognize the piece, what
to compare with the checkout first, the action, and what happens if you skip it.

1. **Data root without `receipt.json`.**
   - Recognize: `<data root>` exists and `<data root>/receipt.json` does not. A
     home that chezmoi, `rsync`, or `cp` filled looks like this, and so does a
     home whose receipt was deleted in place. A `receipt.json` that exists but
     was copied from another home is treated the same way, because it describes
     that home.
   - Compare: the version directory name with `version` in
     `<checkout>/package.json`, and each `prepared/<commit>` name with
     `git -C <checkout> rev-parse HEAD`. A different name is a different build.
   - Action: move the whole data root aside. That also covers entries 2 to 5
     whenever they sit inside it. Its prepared sets and session bindings go with
     it, and prepare and bind write them again.
   - If skipped: prepare refuses with "already exists without an installer
     receipt". Install keeps identical files without recording them and, with
     nothing left to create, writes no `receipt.json`, so an unpinned run or a
     run outside Git reports `migration-required`. A copied receipt whose
     `current` link or OpenCode instruction names another data root makes
     install and prepare refuse it as "corrupt", and inspect reports
     `not-verified-usable` with recovery `reselect` (observed 2026-12-08, issue
     `#5552`). The corrupt check does not refuse one copied from a home with the
     same data-root path, although it lists files this installer never wrote,
     and a later check, such as a hash mismatch on a listed file, may refuse it.
2. **`current` is a directory.**
   - Recognize: `ls -ld <data root>/current` starts with `d`, not `l`. A copy
     made with `cp -rL` has this shape.
   - Compare: it holds a second copy of a version directory, and nothing links
     to it.
   - Action: move the whole data root aside (entry 1).
   - If skipped: install refuses with "is a directory, not a link; refusing to
     replace it".
3. **`current` is a link.**
   - Recognize: `readlink <data root>/current` prints a target. A copy made
     with `cp -a` or `rsync -a`, a chezmoi `symlink_` entry, and a home whose
     `receipt.json` was removed in place all leave a link.
   - Compare: the target with this home's `<data root>/<version>`. Check for a
     missing `receipt.json` first, because a link to this home's own version
     directory draws no refusal.
   - Action: move the whole data root aside (entry 1).
   - If skipped: a link to this home's own version directory is kept
     (`keep ... (already points at ...)`), recorded only if the receipt already
     lists it. With nothing else for install to create, prepare then refuses as
     in entry 1; if install wrote a receipt for another piece, the result is the
     missing receipt-owned `current` of entry 5. A link whose target is not a
     version directory directly under this home's data root makes install refuse
     with "not a version directory directly under the data root; refusing to
     replace it".
4. **Copied `prepared/`.**
   - Recognize: `<data root>/prepared` exists beside a receipt that has no
     matching directory entry for it.
   - Compare: each `prepared/<commit>` name with
     `git -C <checkout> rev-parse HEAD`. A set for another commit belongs to
     another build.
   - Action: move `prepared` aside, or the whole data root (entry 1); prepare
     writes it again.
   - If skipped: prepare refuses with "exists without a matching directory entry
     in the receipt; refusing to adopt it".
5. **Copied or pre-existing version directory.**
   - Recognize: `<data root>/<version>` existed before the first install, even
     if it holds a single file such as `user-global/entry.md`.
   - Compare: its name with `version` in `<checkout>/package.json`. A copy from
     an older release is a different build.
   - Action: move the version directory aside, or the whole data root (entry 1).
     If `current` then dangles, install refuses it as "a dangling link"; remove
     that one link and run install again.
   - If skipped: install keeps the files that already match without recording
     them, so there is no receipt-owned `current` version directory. Unpinned
     routes report `migration-required` even after prepare, and no route can
     bind.
6. **Identical skill copies.**
   - Recognize: the four `SKILL.md` files exist before the first install.
   - Compare: the `--dry-run` of sequence step 3, once the other entries are
     done, because a dry run prints no plan lines while any refusal remains. A
     `keep` line for a `SKILL.md` means its bytes match what install would
     write, and a refusal that names it means they differ.
   - Action: move the four skill directories aside.
   - If skipped: identical copies are kept without being recorded, so the
     unpinned and outside-Git routes report `migration-required`. A differing
     copy is refused with "exists with different bytes and is not listed by the
     receipt; refusing to overwrite it".
7. **Managed entry block from another home.**
   - Recognize: `~/.claude/CLAUDE.md` holds a block between
     `<!-- idd-skill:user-global:begin -->` and
     `<!-- idd-skill:user-global:end -->` whose `@` import names an absolute
     path.
   - Compare: that path with this home's
     `<data root>/current/user-global/entry.md`.
   - Action: back up the file, then remove only the lines between the two
     markers, the markers included, and leave the rest of the file as it is.
   - If skipped: install refuses with "holds a managed block that install did
     not record and that differs from the entry text; refusing; remove the stale
     block and rerun install". A block that already matches is kept without
     being recorded, so uninstall leaves it. The block in the Codex `AGENTS.md`
     carries the entry text instead of a path, so it matches across homes on one
     release, and a block from another release is refused with the same message
     and handled the same way. A copied
     `opencode.json` that names another home's `entry.md` is not refused:
     install adds this home's string next to the old one (observed 2026-12-08
     in the rerun for issue `#5552`), so delete the stale string by hand.

Then run this sequence. It was verified on Linux (WSL) in the replays of
2026-12-07 and rerun on 2026-12-08, from a non-Git directory, in a sandbox
`HOME` with no `XDG_DATA_HOME`, `XDG_CONFIG_HOME`, or `CODEX_HOME`.

1. Create the missing parents that [Preconditions](#preconditions) names: the
   data root's parent, `~/.claude`, `~/.agents`, `~/.config` when OpenCode is
   selected, and the parent of a qualified `CODEX_HOME` when Codex CLI is
   selected. Install refuses before any write while one is missing (observed on
   a fresh home, 2026-12-07, issue `#5552`).
2. Work through the checklist.
3. Run `node <checkout>/scripts/idd-onboard.mjs --install-user-global`, with
   `--dry-run` first. Without `--harness`, install selects all three harnesses
   (Claude Code, Codex CLI, and OpenCode), so the parents of step 1 for all
   three must exist.
4. Prepare the build:

   ```sh
   node <checkout>/scripts/idd-onboard.mjs --distribution prepare \
     --session-id <id> --source <checkout> --allow-root <checkout>
   ```

   Prepare confines `--source` to the working directory plus each `--allow-root`
   value. Run from anywhere else without the flag, it exits 2 with "--source
   resolves outside the confined root(s)". It also exits 2 without a non-empty
   `--session-id`. Both were observed 2026-12-07 (issue `#5552`). For an
   unpinned repository or a run outside Git, use the same clean checkout, at one
   commit, for install and prepare: prepare fails on a checkout whose files
   differ from its commit, and a set prepared from another commit than the
   installed payload leaves `migration-required` (observed 2026-12-08, issue
   `#5552`). A pinned repository needs the set for its pin; see the paragraph on
   pins below.
5. From a directory outside Git, run this once step 4 has prepared the installed
   build. It reports `coherent-candidate`, while a set prepared only for another
   commit, such as a pinned repository's, leaves `migration-required` there
   (observed 2026-12-08, issue `#5552`):

   ```sh
   node <checkout>/scripts/idd-onboard.mjs --distribution inspect \
     --session-id <id>
   ```

6. In each repository session, rerun activation, and bind only when it reports
   `binding-required`. Both commands need the helper commands on `PATH`; see the
   paragraph on them below.

On native Windows, in a release or checkout without the fix of issue `#5548`,
prepare writes the set and then exits 1 with "no-follow manifest read", and a
retry fails the same way (observed in the native Windows replay of 2026-12-07).
The next step there is `--distribution inspect`, not a retry.

`--install-user-global` writes nothing under `~/.local/bin`, although the entry
text names `idd-onboard` and `idd-activation`. Until those are on `PATH`, run
`node <checkout>/scripts/idd-onboard.mjs`, or install the `user-global` profile
from a commit archive, as the `user-global` bullet of
[Profile Wiring Surface](idd-helper-scripts.md#profile-wiring-surface)
describes.

A repository pin uses the commit form: a full 40-character commit after `#` or
`/`, such as a codeload archive URL ending in the commit. Activation then needs
the set prepared for exactly that commit, so run prepare from a clean checkout
at the pinned commit instead of from the installed build. An unpinned
repository, or a run outside Git, still uses the set that step 4 prepares. A
pin at v0.17.0 or older cannot be prepared, because those releases ship no
`schemas/distribution-manifest.schema.json`, so the pin must move to a later
commit. A pin that is not in the commit form stays `reselect`.

A repository whose committed instruction files differ from the prepared set
stays `migration-required` by design. A repository that keeps its own
instruction tree opts in with `instructionsSource` set to `repository-local`,
which needs an installed gate of v0.20.0 or later (pull request `#5482`); see
[Activation gate and context cost](#activation-gate-and-context-cost).

## Uninstall

`--uninstall` removes what the receipt lists and what still matches it. Run
uninstall with the same `HOME`, `XDG_DATA_HOME`, `XDG_CONFIG_HOME`, and
`CODEX_HOME` values that install used. Uninstall derives the receipt location
and the entry-file paths from those values, so different values can report no
receipt, or refuse recorded entries as outside its roots. Each removal is
reported as `remove`. Before any removal, the run refuses the whole run when a
listed file or link no longer matches its receipt entry, such as a skill file
edited after install. An entry file the installer created is a whole file in the
receipt. Uninstall removes it when its bytes still match, and refuses it as
edited when they do not. An entry file that already existed is different. The
installer rewrites it in place, so uninstall removes only the managed block, or
only the one `opencode.json` string, and keeps the rest of the file. The CLI
reports that rewrite as `change`.

If the run stops partway, it does not roll back. A receipt-listed directory that
is not empty at its turn is kept, and the CLI reports `keep <path> (not empty)`,
so uninstall can finish with that directory still present. Two rewrite failures
need a note. If the receipt rewrite fails after a removal, the receipt can still
list the removed path. A retry reconciles that stale entry, so the receipt does
not match the disk until a run completes. If the receipt rewrite fails after an
entry file was rewritten, uninstall attempts to restore that file's prior bytes.
The restore is best-effort. If it also fails, the edited file stays while the
receipt still lists it, so the entry file and the receipt can disagree until you
check the file or retry the removal. If no receipt exists, the run reports that
there is nothing to remove.

## Failure outcome

Install applies its steps in order and rewrites the receipt after each step.
Two failure cases follow from that.

1. A failure before the receipt rewrite rolls back this run's steps in reverse
   order. If a rollback step itself fails, the message names the path it left in
   place, and that path stays listed. The exception is `current` when an earlier
   run left it unlisted. A later repoint is not recorded, so a rollback error
   can name `current` while the receipt still does not list it, and uninstall
   cannot remove that link. Check it by hand. A later persistence failure can
   make the message name a path that the undo had already removed. Check both
   the path and the receipt before you act.
2. A failed receipt rewrite does not roll back. The message names the path of
   the step whose receipt write failed. Each earlier step was already recorded,
   so that path is normally the only one the receipt does not list. Uninstall
   cannot remove an unlisted path, so the paths stay on disk until you handle
   them. Three cases need more care.
   - If the run created the named path, check it and remove it by hand.
   - If the step only edited an entry file, remove only the installer's
     addition. In a Markdown file that is the managed block between its marker
     lines. In `opencode.json` it is the one string in the `instructions` array.
     Keep the rest of the file.
   - If the step replaced a file, or repointed `current`, that an earlier run
     had listed, the receipt still holds the old hash or target. Uninstall then
     refuses that path as edited. This page gives no automated recovery for that
     case, so check the path by hand before you change anything.

The message says "created" for every path it names. That wording is not accurate
when the step edited or replaced an existing path. A later failure also does not
name a `current` link that an earlier run left unlisted. If an earlier run
left `current` unlisted and a later run repointed it, check that link by hand as
well.

This is the outcome chosen in issue `#4304`: the installer keeps the current
behavior, and the documentation states it.

## Policy layers and overrides

Policy resolves from four layers, lowest to highest:

1. Defaults.
2. The user-global file, `$XDG_CONFIG_HOME/idd-skill/config.json`, or
   `~/.config/idd-skill/config.json` when `XDG_CONFIG_HOME` is not qualified.
3. The one `overrides[]` entry that matches this repository, if any.
4. The repository policy file, `.github/idd/config.json`. The effective loader
   never reads the legacy root `idd-policy.json` as policy. When
   `.github/idd/config.json` is absent, the legacy file's presence alone blocks
   user-global values for the repository-owned fields described below.

Resolution works leaf by leaf. A higher layer replaces a lower layer's leaf
value, and objects merge. A repository-local delegate object, such as
`critiqueLoop.delegate`, replaces the whole object instead of merging into it.
The schema for the user-global file is `schemas/user-global-config.schema.json`.

Each `overrides[]` entry has a `match` and a partial `config`. The `match` holds
exactly one of these keys:

- `repo`: an `owner/repo` slug, compared case-insensitively with the GitHub
  origin.
- `path`: segments that match the end of the main worktree's path. The
  value may be relative or in Windows drive form, such as `C:\...`. This applies
  only when the origin is not `github.com`, so a GitHub Enterprise origin can
  match `path`.

A `repo` entry matches only a repository whose `github.com` origin has that
slug. A `path` entry matches only a repository whose origin is not `github.com`.
The two kinds therefore never compete. Among `path` entries, the one with more
matching segments wins. If two or more entries tie for the highest rank, none
applies, and the run records a diagnostic. An entry with a missing or invalid
`match` key, or a non-object `config`, is ignored with a diagnostic. The loader
does not check unknown keys inside an entry; the user-global schema defines
them. Only one override applies, and its `config` sits above the user-global
values.

To see which layer supplied a key, run `node scripts/idd-effective-config.mjs
--key <dotted.path>` from a checkout of this repository. The installer does not
copy `scripts/` helpers, so an adopter repository uses the package's
`idd-effective-config` command instead, once the package is installed. That
prints the key's value and its source layer. Run it without `--key` to also see
the selected override index and the layering diagnostics. It is read-only.

Phase instructions use these layered values only when `idd-effective-config`
output is available. Without that output they read `.github/idd/config.json` and
no user-global layers. The installer does not copy the helper scripts, so an
install alone does not apply the layers to the phases.

### Repository-policy field class

Some keys belong to the repository itself. They decide merge authority, trusted
markers, CI and waiver decisions, and handoff. Examples are `mergePolicy`,
`trustedMarkerActors`, `ciGate`, `advisoryWait`, `helperRuntime`, and
`forcedHandoff`. When the repository has `.github/idd/config.json`, or only the
legacy root `idd-policy.json`, user-global and override values for these keys
are dropped. The legacy file blocks them by its presence alone. Without any such
file they apply as usual. The full list is `REPOSITORY_POLICY_FIELDS` in
`src/scripts/layered-policy.mts`. `instructionsSource` is a further exception:
its user-global and override values are dropped in every case, even when the
repository has no configuration file, as `dangerouslyAutoDecide`,
`standingApprovals`, and `autoDecide` are. One exception applies to
`issueAuthoring.adversarialReview`. The user-global fragment is retained when
the repository leaves that fragment absent, so its `delegate` and `waitCeiling`
keys both reach the resolver. Only the issue-authoring delegate reads the
delegate, and a user-global `waitCeiling` is ignored, as the workflow guide
states. A repository-local `adversarialReview` object with an unknown key blocks
the fragment. A present local `delegate`, including `null` or a malformed value,
blocks the delegate.

## Global-only profile

The installed payload alone does not activate IDD in a repository. Without the
core instruction file, a repository policy file, or a matching user-global
override, the gate returns `no-activation-rule`. A repository with a policy file
or a matching override can run IDD from the installed payload, without copying
the instruction files, when the gate reports `repository-policy-minimal-import`
or `user-global-override-match`, and the repository has neither the advisory
workflow nor the cleanup workflow. The conditions and the trust rule are in
[Global-only profile](global-only-profile.md).

The profile has local substitutes. The post-merge cleanup run is replaced by the
local cleanup path, and the IDD labels are created through the GitHub API, for
example with `gh label create`, instead of a committed file. The advisory check
leaves the required list only when `pre-merge-readiness` runs with
`--global-only` and both conditions hold on the trusted base ref and the PR
head. An unavailable read keeps the check required.

### Initial journal and policy bootstrap

An installed payload alone does not activate a repository. When there is no
core instruction file, repository policy, or matching user-global override,
`idd-activation` reports `no-activation-rule`; the user-global entry then does
nothing IDD-specific. Do not run another IDD helper or change repository state
while that result is inactive. This missing first-journal sequence was observed
on 2026-10-17 in [PR 3](https://github.com/kurone-kito/DDMMHBC/pull/3) and
rechecked on 2026-10-17 after
[PR 20](https://github.com/kurone-kito/DDMMHBC/pull/20).

Only a maintainer/operator using the ordinary, human-controlled repository
process performs the bounded setup below, outside the gated agent session. An
agent session that read `active: false` remains a no-op and makes no repository
changes until the activation gate reports `active: true`.

For a policy-only first activation, a maintainer completes one bounded setup
outside normal IDD authoring and execution:

Before creating either issue below, put a unique, stable marker in its intended
body. If an issue-creation result is uncertain, do not retry until both reads
below are complete. Search all issue states in the target repository for the
intended title and marker, then verify the result with the
[paginated repository issues API](https://docs.github.com/en/rest/issues/issues#list-repository-issues)
using `state=all` and following pagination through every page. Treat the API
read as unavailable if any page cannot be read. If both reads identify the same
single suitable issue, record its canonical `owner/repo#number` and do not
retry. Retry only when both complete, successful reads find no match. If the
reads disagree, either read is unavailable, multiple matches exist, or a match
is unsuitable to continue, stop and reconcile manually.

1. Create a durable, comment-only journal issue first. Record its canonical
   `owner/repo#number`; it is infrastructure for authoring records, not an IDD
   work item. Apply the issue-creation reconciliation rule above if the result
   is uncertain.
2. Prepare the first issue for the repository policy outside the
   normal held-issue publisher. Point
   `issueAuthoring.journalIssue` to the journal that already exists.
   Apply the issue-creation reconciliation rule above if the result is
   uncertain.
   If the issue cannot be published, keep the journal and continue
   preparation outside normal IDD.
3. Review and land the first policy through the repository's ordinary
   change process, linking its PR with a closing keyword for the first policy
   issue (for example, `Closes #<issue-number>`). If landing is uncertain,
   inspect the policy PR state and merge commit, then read the policy from the
   current trusted base. Treat it as landed only when the PR is merged and that
   policy is present on the base. Verify that the first policy issue is closed
   before returning to normal IDD. Otherwise keep the journal and preparation
   outside the IDD loop. Do not make the policy PR depend on a new
   `ciGate.*` value that only its own head contains; follow [ciGate F2 bootstrap](customization.md#cigate-f2-bootstrap).
4. Before returning to normal IDD, verify that `idd-activation` reports
   `active: true` through the repository-policy or matching-override route. For
   `repository-policy-minimal-import`, put the first policy in the canonical
   `.github/idd/config.json` and inspect `idd-doctor --repo-root
   "<repository-root>" --json`. Require its `passes` array to include
   `.github/idd/config.json validates against policy.schema.json`. The command
   may still exit nonzero because a policy-only repository lacks the full-core
   instruction and reference files; that overall exit status does not replace
   the schema-specific pass. If the pass is absent or the report identifies the
   canonical policy as invalid, stop. A legacy root `idd-policy.json` can
   activate the gate, but it is not loaded as effective policy. Inspect the
   effective `issueAuthoring.journalIssue` value and its source, using
   `idd-effective-config` when available, and confirm it resolves to the
   existing durable journal. Also verify that the selected helper runtime can
   use the capability-checked held-publication flow. That flow must apply the
   configured `issueAuthoring.authoringLabelName`, publish the exact
   publication token, and use an actor with the required trusted write
   authority. An explicit `--policy` path selects configuration but does not
   create or replace the journal. If any result is missing or unverifiable,
   stop and name the prerequisite to repair. The installed payload, an issue
   body, and a GitHub hold label do not establish activation or publisher
   readiness.

This exception covers only the initial journal and first policy issue. It does
not authorize later direct issue creation, bypass the normal authoring-owner
protocol, or permit an automatic merge. A repository-match user-global
override remains a supported activation route, and policy-only adoption does
not require the optional full-core import. See the
[Global-only profile](global-only-profile.md) for the reusable boundary and the
[issue-mediated bootstrap guide](../idd-template/docs/onboarding/issue-mediated-bootstrap.md).

## Activation gate and context cost

The entry text tells the agent to run the launcher from the repository
directory and to read its JSON output. If `active` is `false`, the agent does
nothing IDD-specific. If `active` is `true` and `selection.status` is `ready`
with a non-null `instructionsRoot`, the agent opens
`.github/instructions/idd-overview-core.instructions.md` under that root and
follows the phase routing from there. At `binding-required` the agent binds
first. In every other state it stops and follows `selection.recovery`.

Activation reports `binding-required` only when two preconditions of bind hold
that the selection report does not show: a GitHub repository identity and a
receipt-owned `current` version directory. Bind can still refuse afterwards,
with its own reason, when another process holds the receipt lock or the
selection changes between activation and bind (preventive; no observed incident
yet). Before activation made this check, the drafting replay of 2026-12-07 for
issue `#5549` showed the entry text looping on bind's refusal in both cases,
because activation sent the agent to bind anyway. When one precondition fails,
activation reports `not-ready` and names it in `selection.reason`. The entry
text needs no change: its `migrate` rule and its stop rule cover both states.

- `bind-needs-receipt-owned-current` has recovery `migrate`. The cause is in
  `selection.reason` only, because the inspect report that the `migrate` route
  forwards still reads `pin-preserved` with recovery `none` and names no cause.
  The repair is a receipt-owned `current` link and version directory on that
  machine, and only an install creates them, because install records a
  directory or link only when it creates it. When `current` or its version
  directory existed before install, move the version directory aside (rename it,
  do not delete it), then move `current` aside, or remove it when it is a link.
  Then run `idd-onboard --install-user-global` and rerun activation.
- `bind-needs-repository-identity` has recovery `none`. The repair is an
  `origin` remote whose URL is on `github.com`, because GitHub is the only
  functional provider ([provider boundary](provider-boundary.md)). An SSH host
  alias such as `git@github-work:o/r.git` does not count.

A repository can opt in to its own instruction files with `instructionsSource`
set to `repository-local` in `.github/idd/config.json`. The default is
`distribution`, which means no opt-in. The setting is read only from the default
branch, through the local object of `refs/remotes/origin/HEAD`, with no network
call. The value and the instruction-file tree come from that commit, and the
working tree is compared with it, never trusted as is. A default branch that has
not been fetched is seen as it was at the last fetch. Any unresolved read means
no opt-in; this fail-closed rule is a precaution (preventive; no observed
incident yet).
An opted-in checkout whose instruction files match the default-branch tree by
Git object ID, or the tree of its branch point, and whose session ID is
non-empty, reports `ready` with `instructionsRoot` set to the checkout root and
`selection.reason` set to `repository-instructions-opt-in`. It needs no bind and
no prepare. Such a checkout skips distribution selection, including repository
pins and session bindings. The branch point is the only merge base of `HEAD` and
the default-branch commit, when that merge base lies on the default-branch
commit's first-parent history and its own `.github/idd/config.json` opts in. A
commit reached only through a second parent of a default-branch merge, or one
that predates the opt-in, is never a branch point (preventive; no observed
incident yet). A checkout that matches neither tree, whose receipt is verified
or absent with no policy diagnostic, and whose routing would return
`migration-required` with recovery `migrate`, reports `not-ready` with
`selection.reason` `repository-instructions-mismatch` and `selection.recovery`
`use-matching-checkout`. That mismatch was observed on 2026-12-04 in a checkout
that had edited an instruction file (issue `#5494`). Its remedy depends on the
cause. A checkout with locally edited instruction files should be replaced by a
checkout whose instruction files match an accepted tree, because a fast-forward
does not remove local edits. A checkout that is behind the default branch, and
whose instruction files match after the update, can instead be fast-forwarded.
Then rerun `idd-activation --cwd <checkout> --session-id <id>`, with the session
ID of the original run. Every other routing outcome, including a `ready` or
`binding-required` one, is returned unchanged. A receipt whose status is
`conflict` or `unsupported-legacy`, and a policy diagnostic, still return
today's output. Every other case keeps today's output, and the stop rule in the
paragraph above applies to its non-ready states.

An opted-in `ready` response has no `selection.report`, because the opt-in
skips distribution selection. When it carries `selection.repositorySkillsRoot`,
the installed skill dispatcher reads the skill contract from
`<repositorySkillsRoot>/<name>/SKILL.md`, provided that file is a regular file
and not a symbolic link, and it reads a referenced file only when that file
resolves inside `<name>/`, is a regular file, and is not a symbolic link. A
reference that fails these checks is skipped. Without the field, the dispatcher
loads no skill contract from `instructionsRoot` and stops the skill dispatch.
The IDD instruction route in `user-global/entry.md` still applies. Claude Code
gives a personal skill precedence over a project skill of the same name
([Claude Code skills](https://code.claude.com/docs/en/skills), "Resolve skills
that share a name"; observed 2026-12-04, issue `#5494`), so the host never
selects a repository copy through step 1 there; the opt-in route reaches it
instead.

The gate is only half the check. A session-aware run that is `active` but has
no session ID reports `selection.status` as not ready and `instructionsRoot` as
`null`. That is a deliberate stop: without a session ID, the gate neither
prepares a set nor binds one. A consumer must open the instructions only when
`selection.status` is `ready` and `instructionsRoot` is not `null`. After a
repair, the session reruns activation with the same session ID. It continues
when the status is `ready`, and it binds only when the status is
`binding-required`.

The context cost is the entry text itself, kept under 1240 bytes by a test, and
each session of an installed harness loads it. The IDD overview and the phase
files load only after the gate reports `active`. The gate is read-only and makes
no network calls.

The command takes `--cwd <path>` to classify another directory. On Command
Prompt, run `"%USERPROFILE%\.local\bin\idd-activation.cmd" --session-id <id>`
from the repository directory. On POSIX and PowerShell, run
`idd-activation --session-id <id>` from the repository directory. If it is
absent from `PATH`, use `~/.local/bin/idd-activation --session-id <id>` on
POSIX, or `& "$HOME\.local\bin\idd-activation.cmd" --session-id <id>` in
PowerShell. These paths name two user-local launchers,
`~/.local/bin/idd-activation` and `%USERPROFILE%\.local\bin\idd-activation.cmd`;
PowerShell's `$HOME` is `%USERPROFILE%` by default. `--install-user-global`
installs the payload and neither creates nor removes these launchers;
[Create the activation launchers](#create-the-activation-launchers) below shows
how to create them. The onboarding output prints separate `npm install -g` and
`pnpm add -g` commands for installing the package CLI from its commit archive,
with `<commit>` as the reviewed checkout's full commit:

```text
npm install -g https://codeload.github.com/kurone-kito/idd-skill/tar.gz/<commit>
pnpm add -g https://codeload.github.com/kurone-kito/idd-skill/tar.gz/<commit>
```

From a checkout of this repository, run `node scripts/idd-activation.mjs
[--cwd <path>]`.

The gate checks these rules in order and stops at the first match:

| Reason                             | Tier                 | Result                                                                                                   |
| ---------------------------------- | -------------------- | -------------------------------------------------------------------------------------------------------- |
| `not-a-git-work-tree`              | none                 | Inactive. The directory is not inside a Git work tree.                                                   |
| `repository-instruction-files`     | repository-local     | Active. The repository has the core instruction file.                                                    |
| `repository-policy-minimal-import` | repository-local     | Active. The repository has `.github/idd/config.json` or `idd-policy.json`, and the payload is installed. |
| `user-global-override-match`       | user-global-override | Active. A user-global override matches, and the payload is installed.                                    |
| `no-activation-rule`               | none                 | Inactive. No rule matched, so the entry text does nothing.                                               |

The gate counts the legacy root `idd-policy.json` as a repository policy signal,
as the table shows. The effective loader does not read it as policy. The two
checks are separate.

The two rules that need the installed payload,
`repository-policy-minimal-import` and `user-global-override-match`, stay
inactive when it is unavailable. They report `payload-root-unresolved` (no
qualified data root) or `payload-not-installed` (the core instruction file is
missing from the payload, is not a regular file, or cannot be checked). The
`repository-instruction-files` rule does not check the payload.

### Create the activation launchers

A launcher runs the package CLI that the `npm install -g` or `pnpm add -g`
command above installed. It names `node` and the CLI's entry file by absolute
path, resolved once when the launcher is created. The entry file is the
package's own `bin/idd-activation.mjs`. A launcher never runs a bare
`idd-activation` or `node` name. That way it cannot call itself through `PATH`
and still works when a version manager's bin directory is off `PATH` (both
preventive; no observed incident yet), and the current-directory lookup of
Command Prompt cannot supply its target (issue `#5227`). Do not point a launcher
at a file in the package manager's global bin directory. Those files are shims,
and pnpm on every platform and npm on Windows generate shims that run a bare
`node` (preventive; no observed incident yet).

The steps below use the npm form, where the entry file is
`@kurone-kito/idd-skill/bin/idd-activation.mjs` under the directory that
`npm root -g` prints. pnpm installs each global package in its own directory.
With pnpm, point the launcher at the same `bin/idd-activation.mjs` inside pnpm's
global install; this guide gives no pnpm path.

Each step checks the launcher path before it writes anything. A launcher can
already be there: on the maintainer's host, a host-provided wrapper was at
`~/.local/bin/idd-activation` (observed 2026-12-08 while authoring issue
`#5582`).

- When a file or link is already at the launcher path, the step does not
  overwrite it. It keeps it when its `--help` prints the usage line
  `idd-activation.mjs [--cwd <path>] [--session-id <id>]`. That includes a
  package manager's own link or shim at that path and a host launcher that runs
  another build of the package; the gate version is then the host's choice. A
  build whose usage line lacks `--session-id` cannot run the entry's command, so
  it is not kept (preventive; no observed incident yet).
- Otherwise the step renames it aside to a name that does not exist yet, and
  never deletes it. This follows operator decision Q3 of issue `#5552` ("Move
  aside by renaming, never delete"). On POSIX the name also carries the process
  ID of the shell the step is pasted into, because `mv` replaces an existing
  file and two runs started in the same second from different shells would
  otherwise pick the same name; PowerShell's `Move-Item` refuses an existing
  name (preventive; no observed incident yet).
- A kept link or shim that a package manager made finds `node` through `PATH`.
  npm's link on POSIX starts the entry file through its `#!/usr/bin/env node`
  line, and a pnpm shim, or an npm shim on Windows, runs a bare `node`, which
  Command Prompt looks up in the current directory first (issue `#5227`). Such
  a link or shim is at the launcher path only when that package manager's global
  bin directory is the launcher directory. To replace it, reinstall the package
  CLI with that global bin directory moved elsewhere, rename the old link or
  shim aside, and run the step again. Renaming it aside without moving the bin
  directory does not last, because npm puts its link back on each reinstall
  (reproduced 2026-12-08 in the review of issue `#5582`).
- The step does not write through a link at the launcher directory or the
  launcher path (preventive; no observed incident yet). When `~/.local/bin` or
  `%USERPROFILE%\.local\bin` is itself a link, the step stops and says so
  instead of writing into the link's target. It creates that directory only
  when it is missing. It does not check the directories above it, such as
  `~/.local`.

On POSIX, paste this into `sh`, `bash`, or `zsh`. It runs in a subshell, so a
stop does not close the shell:

```sh
(
  set -euC
  usage='idd-activation.mjs [--cwd <path>] [--session-id <id>]'
  dir="$HOME/.local/bin"
  launcher="$dir/idd-activation"
  node_bin="$(node -p 'process.execPath')"
  entry="$(npm root -g)/@kurone-kito/idd-skill/bin/idd-activation.mjs"
  if [ ! -f "$entry" ]; then
    echo "stop: no package CLI at $entry" >&2; exit 1
  fi
  nl='
'
  case "$node_bin$entry" in
    *"'"* | *"$nl"*)
      echo "stop: a path contains a quote or a newline" >&2; exit 1 ;;
  esac
  if [ -L "$dir" ]; then
    echo "stop: $dir is a link; not writing into its target" >&2; exit 1
  fi
  [ -d "$dir" ] || mkdir -p "$dir"
  if [ -e "$launcher" ] || [ -L "$launcher" ]; then
    if "$launcher" --help 2>/dev/null | grep -Fq "$usage"; then
      echo "kept: $launcher"; exit 0
    fi
    aside="$launcher.aside-$(date +%Y%m%d%H%M%S)-$$"
    if [ -e "$aside" ] || [ -L "$aside" ]; then
      echo "stop: $aside already exists" >&2; exit 1
    fi
    mv "$launcher" "$aside"
    echo "moved aside: $aside"
  fi
  {
    echo '#!/bin/sh'
    printf "exec '%s' '%s' \"\$@\"\n" "$node_bin" "$entry"
  } > "$launcher"
  chmod 755 "$launcher"
  if "$launcher" --help | grep -Fq "$usage"; then
    echo "created: $launcher"
  else
    echo "stop: $launcher does not print the usage line" >&2; exit 1
  fi
)
```

On Windows, paste this into PowerShell. It writes the file that both the
Command Prompt and the PowerShell forms of the entry run. PowerShell decodes
what `node` and `npm` print with the console's code page, which garbles a path
outside ASCII unless that code page is UTF-8, so the step switches the console
to UTF-8 while it reads them and then restores it (reproduced 2026-12-08 with
code pages 932 and 437 in the review of issue `#5582`). The `.cmd` file turns
off delayed expansion on its first line, so a `!` in a path survives a Command
Prompt that turns it on, such as `cmd /V:ON` (reproduced
2026-12-08 in the review of PR `#5590`). The part of a path under
`%USERPROFILE%` is written as `%USERPROFILE%`, so a user name outside ASCII
still works. Any other character outside ASCII, a `%`, or a `"` stops the
step, because a `.cmd` line cannot carry it safely (preventive; no observed
incident yet):

```powershell
& {
  $usage = 'idd-activation.mjs [--cwd <path>] [--session-id <id>]'
  $dir = Join-Path $env:USERPROFILE '.local\bin'
  $launcher = Join-Path $dir 'idd-activation.cmd'
  $npm = (Get-Command npm -CommandType Application -ErrorAction Stop)[0].Source
  $consoleEncoding = [Console]::OutputEncoding
  try {
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $nodeBin = & node -p 'process.execPath'
    $root = & $npm root -g
  } finally { [Console]::OutputEncoding = $consoleEncoding }
  if (-not $nodeBin -or -not $root) {
    Write-Error 'stop: node or npm printed no path'; return
  }
  $entry = Join-Path $root '@kurone-kito\idd-skill\bin\idd-activation.mjs'
  if (-not (Test-Path -LiteralPath $entry -PathType Leaf)) {
    Write-Error "stop: no package CLI at $entry"; return
  }
  if ("$nodeBin$entry" -match '[%"]') {
    Write-Error 'stop: a path contains % or "'; return
  }
  $profileDir = $env:USERPROFILE.TrimEnd('\') + '\'
  $paths = foreach ($path in $nodeBin, $entry) {
    if ($path.StartsWith($profileDir, [StringComparison]::OrdinalIgnoreCase)) {
      '%USERPROFILE%\' + $path.Substring($profileDir.Length)
    } else { $path }
  }
  if ("$paths" -cmatch '[^ -~]') {
    Write-Error 'stop: a path outside %USERPROFILE% is not ASCII'; return
  }
  $dirItem = Get-Item -LiteralPath $dir -Force -ErrorAction SilentlyContinue
  if ($dirItem -and ($dirItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    Write-Error "stop: $dir is a link; not writing into its target"; return
  }
  if (-not $dirItem) { New-Item -ItemType Directory -Path $dir -ErrorAction Stop | Out-Null }
  if (Get-ChildItem -LiteralPath $dir -Force -Filter 'idd-activation.cmd') {
    try { $help = & $launcher --help 2>&1 | Out-String } catch { $help = '' }
    if ($help.Contains($usage)) { "kept: $launcher"; return }
    $aside = "$launcher.aside-$(Get-Date -Format 'yyyyMMddHHmmss')"
    if (Get-ChildItem -LiteralPath $dir -Force -Filter (Split-Path -Leaf $aside)) {
      Write-Error "stop: $aside already exists"; return
    }
    Move-Item -LiteralPath $launcher -Destination $aside -ErrorAction Stop
    "moved aside: $aside"
  }
  $line = '@"{0}" "{1}" %*' -f $paths[0], $paths[1]
  $lines = '@setlocal DisableDelayedExpansion', $line
  Set-Content -LiteralPath $launcher -Encoding ascii -Value $lines -ErrorAction Stop
  $out = & $launcher --help | Out-String
  if ($out.Contains($usage)) { "created: $launcher" }
  else { Write-Error "stop: $launcher does not print the usage line" }
}
```

`--install-user-global` does not track these launchers, and a host may provide
them another way, as long as the file at that path runs the package CLI. Run the
step again after `node` or the package CLI moves: after a Node.js upgrade, after
a Node.js version change under a version manager, which also moves npm's global
prefix, or after the package CLI is reinstalled to another place or with another
package manager. A launcher whose target is missing makes activation fail, so
the entry's stop rule applies (preventive; no observed incident yet). The step
keeps a launcher that still prints the usage line, even one that runs an older
install; rename it aside first to point it at the new install.

## Distribution selection

The rules here are contract text. Storage and resolver implementations own
run-time enforcement. Today, the installer keys payload storage by version, as
the Payload row above shows.

### Read-only selection and preparation

Activation is a read-only opt-in decision, separate from preparation and
downloads. Inspection also makes no mutation. Preparation and session binding
are explicit steps; activation and inspection never prepare or bind
(preventive; no observed incident yet).

`global-current` is the set selected by the current global link or default
when no repository pin or session binding applies. An explicit repository pin
takes precedence over `global-current`, even when a newer global default
exists. This preserves a known pin when a global default changes, as observed
in adopter feedback finding 12. If the pinned set is verified and prepared,
the report uses `pin-preserved` with source `repository-pin`. If its required
preparation is missing, the report uses `preparation-missing` and leaves the
pin unchanged.

A verified and prepared session binding keeps its set when the current link
moves; the report uses `session-bound`. Equal version strings do not make
builds identical. When compared `packageVersion` strings are equal but source
commits differ, the report uses `distinct-builds`. Different source commits
alone do not establish that verdict. A package version or matching bin name
alone is insufficient to establish compatibility. Components from mixed
commits are `not-verified-usable` and
are never treated as compatible. A coherent older build continues to work
through its own manifest; it does not need a new selector. These examples
reflect finding 12, where the global IDD skill needed a publisher that an older
helper pin did not include.

### Standalone routes and recovery

There are three standalone routes:

1. Outside Git or in an inactive repository, the installed spec-audit
   dispatcher uses the immutable bundle recorded by its own verified
   installation. Outside Git the report names it `installed-bundle`; in an
   inactive repository the same set is reported as `global-current`, or as
   `repository-pin` when the repository pins one. This route is read-only and
   starts no IDD loop or workflow mutation.
2. Authoring requires the target repository's existing activation and
   publication prerequisites. An inactive target keeps the existing
   activation or publication diagnosis. If only preparation of the selected
   set is missing, the report uses `preparation-missing` with recovery
   `prepare`.
3. A repository-local skill invocation keeps local precedence, reported as
   `repository-local`. Unknown or mismatched provenance gets an explicit
   migration diagnosis before any authoring mutation.

A failed manifest fact or a conflicting receipt is `not-verified-usable`.
Unknown provenance for installed instructions, or installed bytes that
differ from the manifest, requires `migration-required` with recovery
`migrate`. When an identity is absent only because instruction provenance is
unknown or mismatched, the result is `migration-required`, not
`not-verified-usable`. If a manifest fact fails or `receipt.status` is
`conflict` at the same time as a migration condition, `not-verified-usable`
takes precedence. Unknown,
mismatched, or locally modified instruction provenance, and an unsupported
legacy receipt,
must never cause an identity to be invented (preventive; no observed incident
yet). Repository-local instructions are not silently replaced (preventive; no
observed incident yet).

A refused verdict carries a `cause` object that names the check behind it.
Its `code` is one of the codes in the table below. Only the two path causes
carry `paths`: `current-not-receipt-owned` lists data-root-relative paths, and
`unowned-skill-copy` lists HOME-relative paths, both with `/` separators. A
ready verdict carries no `cause` (#5550).

| Code                              | Verdict and recovery                                                                                                 | Meaning and next step                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `receipt-conflict`                | `not-verified-usable`, `reselect`                                                                                    | The receipt is unreadable or corrupt. Send the `idd-onboard --distribution inspect` report to the maintainer; do not edit the receipt by hand.                                                                                                                                                                                                                                                   |
| `policy-diagnostic`               | `not-verified-usable`, `reselect`                                                                                    | The repository policy or helper runtime config is unreadable or invalid. Fix that file, then rerun `idd-onboard --distribution inspect`.                                                                                                                                                                                                                                                         |
| `receipt-unsupported-legacy`      | `migration-required`, `migrate`                                                                                      | The receipt uses a legacy format this version cannot read. Send the inspect report to the maintainer for migration; do not edit the receipt by hand.                                                                                                                                                                                                                                             |
| `binding-conflict`                | `not-verified-usable`, `reselect`                                                                                    | The session binding disagrees with the receipt. Send the inspect report to the maintainer; do not edit the binding file.                                                                                                                                                                                                                                                                         |
| `binding-stale`                   | `migration-required`, `migrate`                                                                                      | The bound set no longer matches: its pin changed, or its set is gone. Restore the bound pin or migrate, then rerun inspect.                                                                                                                                                                                                                                                                      |
| `repository-identity-unavailable` | `not-verified-usable`, `reselect`                                                                                    | A pin needs the repository's GitHub identity, but no GitHub `origin` remote names it. Add that remote, then rerun inspect.                                                                                                                                                                                                                                                                       |
| `pin-not-commit`                  | `not-verified-usable`, `reselect`                                                                                    | The pin names a tag or range, not a full commit. Pin a full 40-character commit SHA.                                                                                                                                                                                                                                                                                                             |
| `receipt-absent`                  | `migration-required`, `migrate`; `not-verified-usable`, `reselect` when pinned on the global route                   | No receipt exists. Run `--install-user-global` from a prepared build. When `source` is `repository-local`, the `instructionsSource: repository-local` opt-in (see "A repository can opt in") skips selection instead.                                                                                                                                                                            |
| `pinned-commit-not-prepared`      | `not-verified-usable`, `reselect` on the global route; `migration-required`, `migrate` on the repository-local route | The pinned commit has no prepared set. Run `idd-onboard --distribution prepare` for that commit. When `source` is `repository-local`, the `instructionsSource: repository-local` opt-in is the alternative.                                                                                                                                                                                      |
| `current-not-receipt-owned`       | `migration-required`, `migrate`                                                                                      | `current`, or the version directory it points to, is not owned by the receipt; `paths` lists them. As in #5551, move the listed version directory aside, then move `current` aside (remove it when it is a link), then rerun `--install-user-global`. When `source` is `repository-local`, the `instructionsSource: repository-local` opt-in is the alternative.                                 |
| `unowned-skill-copy`              | `migration-required`, `migrate`                                                                                      | Each listed skill copy is a regular file that the receipt does not own. Install does not adopt an identical file it did not create (#4243 Case 1). Move the listed skill directories aside (rename, do not delete), then rerun `--install-user-global`. When `source` is `repository-local`, the `instructionsSource: repository-local` opt-in is the alternative.                               |
| `no-matching-prepared-set`        | `migration-required`, `migrate`                                                                                      | The installed build matches no prepared set, or an owned file changed or was removed. Prepare the installed build. Rerun install from the same build when an owned file was removed. Move an edited owned file aside first, because install refuses a listed file whose hash changed. When `source` is `repository-local`, the `instructionsSource: repository-local` opt-in is the alternative. |
| `ambiguous-match`                 | `not-verified-usable`, `reselect`                                                                                    | Several prepared sets match the installed build. Pin one commit so the choice is explicit, then rerun inspect.                                                                                                                                                                                                                                                                                   |
| `candidate-error`                 | `not-verified-usable`, `reselect`                                                                                    | A prepared set fails its manifest checks. Run `idd-onboard --distribution prepare` for that commit again.                                                                                                                                                                                                                                                                                        |
| `local-instructions-differ`       | `migration-required`, `migrate`                                                                                      | The repository's local instruction tree differs from the selected set. When the difference is intentional, use the `instructionsSource: repository-local` opt-in; otherwise migrate the local tree to the selected set.                                                                                                                                                                          |
| `prepared-files-missing`          | `preparation-missing`, `prepare`                                                                                     | The selected set lost prepared files. Run `idd-onboard --distribution prepare` for the selected commit.                                                                                                                                                                                                                                                                                          |

Source values are `repository-pin`, `repository-local`, `global-current`,
`installed-bundle`, `legacy-receipt`, and `unknown`. The unsupported sources
are `legacy-receipt` and `unknown`. Recovery values are `none`, `prepare`,
`migrate`, and `reselect`. `reselect` means a bound, pinned, or
`global-current` set is no longer verified and the verdict is
`not-verified-usable`. Preparation
`not-applicable` means that no set is selected.

Persisted state uses the existing no-follow read guard and the receipt guard
in `readReceipt` and `writeReceipt`. Repository matching is exact, so a
report for one repository never applies to another (preventive; no observed
incident yet). When compatibility is `unknown`, stop before any workflow
mutation and keep the last verified set, if one exists, in
`previousVerifiedSet` (preventive; no observed incident yet). There is no
automatic state rewrite (preventive; no observed incident yet), and no global
latest upgrade, which keeps a global default from overriding a pin as in
finding 12. A state-format change requires an explicit migration and restart.

The pin-precedence and distinct-build examples cite adopter feedback
[finding 12](https://gist.github.com/kurone-kito/9f2d7871542cb2f7a255f92a7c1232d0),
dated 2026-10-25 and tracked in issue `#4694`. The rules marked preventive
have no observed incident yet.

## CI off switches

- `GITHUB_ACTIONS=true` skips the user-global layers for the policy loader and
  for the user-global fragment readers of the four helpers below. A CI helper
  sees the repository policy and the defaults only.
- `--no-user-global` skips the same layers for one run. It is accepted by
  `idd-effective-config`, `idd-issue-authoring-delegate`,
  `idd-critique-delegate`, and `idd-critique-telemetry-hook`.

The activation gate has neither switch. It reads the user-global file directly.
A runner without an installed payload reports `payload-not-installed` or
`payload-root-unresolved` only when the repository has a policy file or a
matching override. Otherwise the gate returns `no-activation-rule`. A repository
with its own core instruction file stays active without the payload. The helper
behavior is described in [IDD helper scripts](idd-helper-scripts.md).

## Deferred harnesses

The installer does not install entry wiring for Antigravity or Gemini CLI,
GitHub Copilot CLI, Cursor CLI, or Grok Build. Issue `#3817` recorded that
Cursor CLI documents no file-based global instruction file, and that Copilot CLI
does not load imports from home paths. These four harnesses need their own
investigation.

Selecting the lite instruction bundle per operator through a user-global
`instructionProfile` is also deferred until the policy schema carries that
field.
