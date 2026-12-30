# IDD Spec Audit Report

Fill in every bracketed placeholder. Do not omit a rule-set section
even when it has zero findings — write "No findings." instead of
deleting the heading, so a reader can tell the rule set ran rather than
was skipped. R6 is the only rule set that may not have run: in a run
without a docs target its section reads "Not run (no docs target
requested)." and never "No findings.".

## Run metadata

- **Date**: `[ISO date the audit ran]`
- **Passes (N)**: `[integer, default 3]`
- **Scope swept**: `[list every in-scope path actually read this run]`
- **Docs pages read (R6)**: `[every docs page read this run, or "none (no
  docs target requested)"]`
- **Docs pages not read (R6)**: `[each named page, or part of one, that
  this run did not read, with the reason (history, absent from this
  installation, or not reached, with the number of passes that read it),
  or "none"]`
- **Docs statements unverified (R6)**: `[each statement whose cited issue
  could not be read, with its page and location, or "none"]`
- **Aggregation**: union with overlap dedup, no quorum filter

## R1 — Leaked session context

`[repeat per finding; write "No findings." if empty]`

- **File**: `[path]`
- **Location**: `[line number or section heading]`
- **Quote**: `[short quote of the offending text]`
- **Why it is a finding**: `[one line]`
- **Appeared in**: `[K]/[N]`

## R2 — Cross-file contradictions (closed v1 concept index)

`[repeat per finding; write "No findings." if empty]`

- **Concept**: `[one entry from the closed v1 index]`
- **Files in conflict**: `[path A]` vs. `[path B]`
- **Quote A**: `[short quote]`
- **Quote B**: `[short quote]`
- **Why they conflict**: `[one line]`
- **Appeared in**: `[K]/[N]`

## R3 — Fresh-memory completability

`[repeat per finding; write "No findings." if empty]`

- **File**: `[path]`
- **Location**: `[line number or section heading]`
- **Quote**: `[short quote of the offending text]`
- **What is missing**: `[unresolved reference / implied prerequisite /
  missing exit condition / half-named cross-reference]`
- **Appeared in**: `[K]/[N]`

## R4 — Automation blockers (autonomy cross-check)

`[repeat per finding; write "No findings." if empty]`

- **File**: `[path]`
- **Location**: `[line number or section heading]`
- **Quote**: `[short quote of the confirm/escalate instruction]`
- **Autonomy Contract row**: `[matching mutation row, or "no row —
  default irreversible applies"]`
- **Classification**: `[Reversible / Irreversible]`
- **Why it is a finding**: `[one line — only Reversible rows attached
  to an unneeded confirmation gate qualify]`
- **Appeared in**: `[K]/[N]`

## R5 — Restatement discipline (closed v1 concept index)

`[repeat per finding; write "No findings." if empty]`

- **File**: `[path]`
- **Location**: `[line number or section heading of the restatement]`
- **Restatement quote**: `[short quote of the restating text]`
- **Canonical rule**: `[path#section or line the restatement diverges
  from]`
- **Canonical quote**: `[short quote of the canonical rule]`
- **Scope divergence**: `[broader / narrower / unconditional-vs-conditional
  — one line]`
- **Recommended remedy**: `[cite the canonical section instead of
  restating it inline]`
- **Appeared in**: `[K]/[N]`

## R6 — Docs statements against instructions and code

`[repeat per finding; write "No findings." if R6 ran and found none; write
"Not run (no docs target requested)." if the run had no docs target; write
"Not run (every named page was skipped)." if no named page was read]`

- **Docs file**: `[path]`
- **Location**: `[line number or section heading]`
- **Docs quote**: `[short quote of the statement]`
- **Kind**: `[who or phase / default or name / completeness claim / not
  shipped]`
- **Other side**: `[path and line or section of the instruction file or
  code, or the cited issue and its state; both paths, when code and an
  instruction file disagree with each other]`
- **Other side quote**: `[short quote from each side listed above; when
  that file does not state the point, the passage that performs the thing
  and the term it never uses, the search that found nothing, the case a
  completeness claim leaves out, or the code or text that ships it]`
- **Right side**: `[instruction file / code / issue state; "none — code and
  instruction file disagree" when they conflict]`
- **Consequence**: `[one line: what a session that follows the docs page
  does wrong]`
- **Appeared in**: `[K]/[N]`

## Summary

- **Total findings**: `[count across R1 to R5, plus R6 when it ran]`
- **Files touched by at least one finding**: `[count]`
- **Notable patterns across passes**: `[one or two lines, or "None."]`
