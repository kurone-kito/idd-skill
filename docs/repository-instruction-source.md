---
type: reference
title: Repository Instruction Source
description: States which copy of the IDD process files and shipped skills a session in this source repository follows, and how it checks that copy with node scripts/repository-instructions-check.mjs.
tags: [policy, dogfood, instructions]
---

# Repository Instruction Source

Sessions in this repository do not use the user-global IDD install (see
[User-global isolation](../AGENTS.md#user-global-isolation)), so the
activation gate's comparison of the process files with a reviewed tree does
not run for them. The repository-local helper
`node scripts/repository-instructions-check.mjs` (issue `#5585`) runs that
comparison. These rules say when a session runs the helper and which copy of
the process files and skills it follows afterwards.

## 1. Scope

These rules apply to a session in this repository that follows the IDD
process or opens a skill this repository ships (`issue-authoring` or
`idd-spec-audit`). For a delegated worker, "stop and ask the operator" means
ending with a `held` report to its orchestrator.

## 2. Start check

Run `node scripts/repository-instructions-check.mjs` with the top level of
the checkout the session starts in as the working directory, and record that
folder.

- The helper compares the checkout's `.github/instructions/`,
  `.claude/skills/`, and `skills/` files with the commit that
  `refs/remotes/origin/HEAD` resolves to, and else with the branch point under
  the gate's conditions. It never fetches, writes nothing, and reads no IDD
  user-global state.
- It prints one JSON object on stdout with `verdict` (`match`, `mismatch`,
  or `unknown`), `commit` (the accepted commit, else `null`), and
  `defaultCommit` (the commit that `refs/remotes/origin/HEAD` resolved to,
  else `null`). It exits 0 for `match`, 1 for `mismatch`, and 2 for
  `unknown`.
- The verdict counts only when stdout is exactly one JSON object whose
  `verdict` agrees with the exit code. Any other stdout counts as `unknown`,
  the help text included, which exits 0. Read stdout alone, because stderr
  can carry an extra error line.
- At the start, `unknown` stops the session to ask the operator.
- The comparison counts every regular file under the three folders, files
  that git ignores included, so an editor's swap file there gives `mismatch`,
  and a symlink or another non-regular entry there gives `unknown`
  (preventive; no observed incident yet).

## 3. Process source

- After `match`, the process source is the files under the recorded folder,
  opened by absolute path and never by a path relative to the session's
  current directory. A session that started elsewhere can work in an issue
  worktree, for example after B1, the step that creates the issue's worktree
  and branch when they do not exist yet and moves the session into that
  worktree. There a relative path reads that branch's unreviewed copy
  (preventive; no observed incident yet).
- After `mismatch`, the process source is `git show <defaultCommit>:<path>`,
  using the `defaultCommit` of that run, or of the last run that reported
  one. If this page or another file the session needs is absent from that
  commit, the session stops and asks the operator rather than reading the
  checkout's copy (preventive; no observed incident yet).
- A `git show` read from the commit that `refs/remotes/origin/HEAD` resolves
  to is always an accepted process source, so the orchestrator's re-read rule
  in the [IDD workflow guide](idd-workflow.md)
  (`git show <instructionsTip>:<path>`) keeps its form. This repository sets
  no `developmentBranch`, so `instructionsTip` is that commit.
- The session reads this page from its process source too.

## 4. Re-check

Run the helper again, with the recorded folder as the working directory:

- after any write under `.github/instructions/`, `skills/`, or
  `.claude/skills/` in the recorded folder, such as the session's own edits,
  git operations, generators such as `node scripts/sync-docs.mjs --apply`, and
  formatters;
- before the session opens a skill.

A new `match` keeps the files under the recorded folder as the process
source. Any other result switches to `git show` for the rest of the session.
Once the process source is `git show`, it stays `git show` for the rest of
the session, even after a later `match`. A re-check never stops the session.

## 5. Process and content

The process source governs only which files the session follows as its
process. Reading, editing, and reviewing those files as an issue's content,
for example in that issue's worktree, are unaffected, and such edits outside
the recorded folder do not change the process source.

## 6. Copies outside the process source

The session does not follow a process file from outside its process source,
or a skill from anywhere other than `skills/<name>/` in it, even one the host
loads on its own:

- an installed copy under `~/.claude/skills/` or `~/.agents/skills/`, which a
  host can load in place of the repository's skill (observed 2026-12-04,
  roadmap `#5494`);
- a skill copy under any checkout's `.agents/skills/`, the recorded folder's
  included, because a shipped skill is read only from
  `skills/<name>/SKILL.md` in the process source (preventive; no observed
  incident yet);
- once the process source is `git show`, the start checkout's own
  `.github/instructions/`, `.claude/skills/`, and `skills/` files, including
  the `.github/instructions/idd-overview-core.instructions.md` that GitHub
  Copilot loads on its own (preventive; no observed incident yet).

## 7. No forced match

A session does not fetch, merge, rebase, or reset a checkout only to make the
check pass (preventive; no observed incident yet).

## 8. Helper skew

If a process file read from a commit calls a helper or an option that the
session's checkout does not have, the session stops and asks the operator.
This takes precedence over a phase file's written fallback for a failed
helper (preventive; no observed incident yet).

## 9. Limits

- The check compares `.github/instructions/`, `.claude/skills/`, and
  `skills/`, while the gate compared only the first two. Neither compares the
  `docs/` guides or this page, so a branch that edits them changes the rules
  for a session that starts in its worktree and gets `match` (preventive; no
  observed incident yet).
- The harness loads the entry files `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`,
  and `.github/copilot-instructions.md` from the checkout the session starts
  in, and the check never compares them, so a branch that edits them changes
  these rules for a session that starts in its worktree (preventive; no
  observed incident yet).
- The helper runs from the checkout, so a branch that changes the helper or
  the comparison it reuses can defeat it (preventive; no observed incident
  yet).
- A checkout older than this change does not carry these rules (preventive;
  no observed incident yet).
