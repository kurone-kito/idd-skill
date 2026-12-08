# Guidelines for AI Agents (Claude Code)

This file is the Claude Code entry point. Claude Code does not read
`AGENTS.md` automatically, so the full guidelines defined there are
imported below; treat the imported content as if it were written
directly in this file.

@AGENTS.md

## Claude Code-specific notes

- In Claude Code specifically, use `--vendor claude` for the
  [Dogfood: token-cost events](AGENTS.md#dogfood-token-cost-events)
  calls above, overriding the generic `--vendor <v>` placeholder for
  this tool.
- `.claude/skills/issue-authoring/` is a generated mirror of the
  canonical [issue-authoring skill](AGENTS.md#issue-authoring-skill-dogfooded)
  bundle's Markdown files (byte-identical per file), so Claude Code
  auto-discovers the skill in this repository.
- `.claude/skills/idd-spec-audit/` is likewise a generated mirror of
  the canonical [idd-spec-audit skill](AGENTS.md#issue-authoring-skill-dogfooded)
  bundle at `skills/idd-spec-audit/`, so Claude Code auto-discovers
  that skill here too.
- See [docs/idd-workflow.md](docs/idd-workflow.md) for the cross-agent
  entry path and phase routing this loop follows.
- Claude Code runs a personal skill over a project skill of the same name
  ([skills docs](https://code.claude.com/docs/en/skills#resolve-skills-that-share-a-name);
  observed 2026-12-04, roadmap `#5494`), so a skill invocation here can load
  an installed dispatcher from `~/.claude/skills/` instead of
  `.claude/skills/`. Follow
  [User-global isolation](AGENTS.md#user-global-isolation) and read
  `skills/<name>/SKILL.md` from the process source that section names.
