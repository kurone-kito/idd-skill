# Changelog

All notable changes to the distributed IDD workflow template are
documented in this file.

The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the
version values follow the semantic-versioning intent described in
[Customizing IDD](docs/customization.md#template-version-and-staleness)
(`iddVersion` in `.github/idd/config.json`). Each released version
from 0.2.0 onward is also published as an annotated `v<iddVersion>`
git tag once its release pull request merges; 0.1.0 predates the tag
discipline and has no tag.

## [Unreleased]

## [0.21.0] - 2026-12-28

Release cut after the `quiet-window` review policy, the evidence-based and
capped self-review, and the plan-limited CI settings. The distributed review
policy is now `quiet-window` and several gates are stricter, so read the default
changes before re-syncing. The signed tag is the separate operator-gated
follow-up issue #5799.

### Added

- Add the `quiet-window` review policy and its `reviewWait` settings. Any bot or
  person may review under it: the session requests the logins in
  `reviewWait.requestReviewers`, and the review wait ends when no review
  activity has appeared for `reviewWait.quietWindow` (default `PT30M`), when a
  counted review is on the head, every known reviewer has reviewed it, and no
  review request or thread is pending or unresolved, or when the operator skips
  the wait for that head. `reviewWait` is a repository-owned policy field
  (#5694, #5702).
- Add the `review-wait-skip` marker, which records the operator's decision to
  skip the review wait for one head. It is an operational marker, and the
  review-activity read of E1 does not count it (#5686, #5690, #5692).
- Report the quiet-window outcome from `advisory-wait-state` and gate pre-merge
  readiness on it. Under `quiet-window`, advisory convergence reports not
  applicable and review triage counts the reviews of every reviewer
  (#5685, #5689, #5695, #5703, #5704, #5707).
- Describe the `quiet-window` procedures, including a wait that needs no helper,
  and route the advisory-wait, F2, F3, D4, E1, E12, E14, triage, and Lite review
  phases to them. The guides and the README name `quiet-window` as the
  distributed review policy (#5706, #5711, #5712, #5714, #5717, #5777;
  follow-ups #5718, #5725, #5727, #5728, #5730, #5755, #5762, #5763, #5766,
  plus #5768, #5773, #5781, #5784, #5787).
- Add the `ciGate.substituteRequiredChecks` setting for a repository whose plan
  removed server-side required checks. `ci-wait-state`, pre-merge readiness, and
  `idd-doctor` handle a plan-limited protection read, and the CI instructions
  say what to do on one. With the setting unset, such a read is still held.
  `ci-wait-state` reports it as `plan-limited` and the manual path posts the
  hold `cannot determine required checks: protection/ruleset reads are
  plan-limited (no server-side gate)`, where the `v0.20.0` helpers ended with an
  error and the manual path posted the hold `cannot determine required checks:
  protection/ruleset unreadable` (#5741, #5743, #5746, #5747).
- Name the check behind a refused distribution selection: each refused
  `idd-onboard --distribution inspect` report carries a `cause` with a closed
  `code` (#5571).
- Document how to create the activation launchers and how to migrate a
  copy-managed home, where the installer owns the receipt, in the user-global
  install guide (#5570, #5590).

### Changed

- Default changes, read these before re-syncing:
  - The distributed review policy is now `quiet-window`.
    `idd-template/.github/idd/config.json` sets `"reviewPolicy": "quiet-window"`
    and no longer carries the `advisoryWait` object, whose only setting was the
    default value. The onboarding hearing offers `quiet-window` as its default.
    Under `quiet-window` any bot or person may review: the session requests the
    logins in `reviewWait.requestReviewers` (none by default), and the review
    wait ends when no review activity has appeared for `reviewWait.quietWindow`
    (default `PT30M`), when a counted review is on the head, every known
    reviewer has reviewed it, and no review request or thread is pending or
    unresolved, or when the operator skips the wait for that head. The
    advisory-convergence check reports not applicable. A repository that already
    has `.github/idd/config.json` keeps its own `reviewPolicy`, and
    `copilot-advisory` and `external-bot` keep their behavior (#5720, #5723).
    Migration: a new import now starts on `quiet-window`; to keep the Copilot
    review wait, set `reviewPolicy` to `copilot-advisory` (deprecated since
    0.21.0), and to shorten or drop the quiet-window wait, set
    `reviewWait.quietWindow` (`PT0M` means no wait).
  - `idd-doctor` now warns about deprecated policy settings. The deprecated
    values and fields are `reviewPolicy` values `copilot-advisory` and
    `external-bot`, `externalAdvisoryBot`, `advisoryWait`, and
    `advisoryConvergence`; the schema marks each `deprecated`, and roadmap
    `#5654` plans their removal no earlier than the third later minor release,
    or at the next major release. A `v0.20.0` template config
    (`copilot-advisory` plus `advisoryWait`) now gets two `WARN` lines. The exit
    code does not change, because the warnings never count as errors
    (#5688, #5722). Migration: none is required, because the warnings never fail
    `idd-doctor`; to clear them, set `reviewPolicy` to `quiet-window` and drop
    the deprecated settings you do not need, or keep them and accept the
    warnings until they are removed.
  - Under `copilot-advisory` with the default Copilot primary bot, a pull
    request whose complete changed-file list is under `docs/` or `tests/`, with
    no renamed file and no safety path (`src/`, `scripts/`, `bin/`,
    `.github/workflows/`, `.github/idd/`, `.github/instructions/`,
    `idd-template/`, `package.json`, `pnpm-lock.yaml`), that has no Copilot
    review at all and no pending Copilot request, is now settled without one.
    The advisory-convergence check passes, the advisory-wait outcome is
    `SATISFIED`, and E14 does not request a review; at `v0.20.0` such a head
    stayed pending, and the session requested Copilot and waited. No policy
    setting turns this off, and `quiet-window` ignores it (#5517, #5538, #5558,
    plus #5584, #5593, #5754; documented in #5521 and #5594). Migration: no IDD
    setting turns the tier off; a repository that wants Copilot to review every
    head keeps GitHub's automatic Copilot review on (the `copilot_code_review`
    ruleset rule or the user setting), because the tier never settles a head
    that has a pending Copilot request or an earlier Copilot review.
  - Under `copilot-advisory`, a Copilot review request that exists only as a
    GraphQL `reviewRequests` entry now holds the merge when its same-head marker
    is at or past the pending window. The advisory-wait helper reports
    `f3Outcome` `WAIT` where `v0.20.0` reported `SATISFIED`, and the pre-merge
    readiness report now reads that list too. The shell fallback adds a GraphQL
    read to AW1, which exits with status 2 when the read fails, is malformed, or
    is truncated, and a non-boolean paging flag counts as malformed. On the
    shell fallback, the E14 polling-loop text also names
    `COPILOT_PENDING_GRAPHQL_ONLY` `true` with a same-head marker as an entry
    condition and in its refresh list; the helper profile is unchanged by that
    text. A waiver does not clear the hold (#5584, #5592, #5604, #5609, #5616).
    Migration: the hold lasts while the GraphQL list names Copilot as a
    requested reviewer and the REST list does not, and it ends when Copilot
    reviews the head or the request is removed.
  - `advisory-wait-state` and the manual advisory-wait procedure now read the
    policy from the pull request's base branch, not from the working tree and
    the user-global layers. A pull request that edits `.github/idd/config.json`
    is no longer judged by its own values, and a failed non-404 read or a
    malformed base file stops the helper with an `internal` failure
    (#5757, #5759). Migration: merge changes to `.github/idd/config.json` into
    the base branch before relying on them in a pull request's review wait, and
    make sure `gh` can read repository contents.
  - A review thread whose newest IDD reply says "Awaiting maintainer decision"
    no longer counts as settled when it is resolved by an untrusted account. At
    `v0.20.0` any resolved thread counted. Only an IDD agent login, a trusted
    marker login, or an account with admin or maintain permission settles it
    now; an advisory bot, a write-only collaborator, and an account whose lookup
    fails do not. F2 and advisory-convergence hold, and the instructions tell
    the session to reopen the thread (#5572, #5574, #5577). Migration: reopen
    any Awaiting thread that an untrusted account resolved, wait for the
    maintainer's decision, and then post a new settled reply.
  - When `markerPrefix` is not `idd-skill`, `idd-doctor` warns about a
    `commands` value that names a tool of this repository's own lint chain in
    other than the documented form for that command name. The tools are now
    `biome`, `dprint`, `markdownlint-cli2`, and `cspell`, where `biome` is new,
    and the documented `fix-validate`, `pre-push-validate`, and
    `post-fix-validate` forms now use Biome instead of `dprint`. An exact old
    `dprint` form is therefore no longer exempt, and a `biome` command that
    differs from the documented form for its command name is newly flagged. The
    finding is a warning, and the exit code does not change (#5750). Migration:
    none is required, and the warning is the only effect. The check compares
    each `&&`-separated segment of a `commands` value. The segments exempt from
    the warning are, for `fix-validate` and `post-fix-validate`, `npx biome
    check --write --error-on-warnings`, `npx markdownlint-cli2 --fix "**/*.md"`,
    `npx markdownlint-cli2 "**/*.md"`, and `npx cspell lint "**" --no-progress`;
    and for `pre-push-validate`, `npx biome check --error-on-warnings`, `npx
    markdownlint-cli2 "**/*.md"`, and `npx cspell lint "**" --no-progress`. Any
    other command that names one of the four tools warns, and an adopter accepts
    that warning.
  - The C phase, in the standard and Lite profiles, now Rejects each critique
    finding that names no evidence (a quoted line with its path and line, a
    command and its output, a live GitHub record, or a concrete input whose
    result contradicts an acceptance criterion) unless a quick check reproduces
    it, and runs at most two critique passes (C6 returns to C1 only after the
    first pass). The review-fix phase's E10 applies the same evidence rule. At
    `v0.20.0` the loop repeated until a pass accepted no finding, or until only
    Low findings remained once the loop count passed
    `critiqueLoop.cPhaseLowSeveritySkipAfter` (default `2`).
    `critiqueLoop.cPhaseLowSeveritySkipAfter` now has an effect only at the
    value `1` (#5724, #5735, #5760, #5764). Migration: no setting restores the
    longer loop; a repository that wants more critique passes edits C6 in its
    copy of the standard and Lite work instructions.
  - The completed-draft adversarial review in the issue-authoring skill is now
    one round plus at most two scoped verification reviews, a finding counts
    only with evidence, and the session stops and asks the operator whether one
    more scoped verification review runs when a finding that breaks an
    acceptance criterion or a safety invariant remains after the cap, or when a
    late revision other than writing child numbers into a roadmap's `## Tracks`
    changes more than wording. At `v0.20.0` the review repeated after every
    substantive revision (#5731, #5761, #5765). Migration: no setting changes
    the cap; after the cap, a session asks the operator before publishing only
    when a finding that breaks an acceptance criterion or a safety invariant
    remains or a late revision other than writing child numbers into a roadmap's
    `## Tracks` changes more than wording, and the operator's answer decides
    whether one more scoped verification review runs. Every other remaining
    finding becomes a follow-up issue or a needs-decision item.
- Document which consumers accept each helper-runtime `packageSpec` form,
  qualify the pin verdict and the lowercase hex rule, and condition the
  repository-local pin exemption (#5569, #5578, #5579).
- Describe Biome, not dprint, as the Markdown formatter in the table-alignment
  section of the policy constants guide, which now names the `biome-ignore
  format: compact` comment (#5790).
- Format the Markdown files under `idd-template/` with Biome. Their
  `dprint-ignore` comments are replaced by `biome-ignore` comments where a
  compact table remains, and many of the files were laid out again, so a
  repository that formats imported IDD files with dprint may see formatting
  differences after re-syncing and can exclude those files from dprint
  (#5790, #5791, #5792, #5793, #5794, #5795, #5796, #5802, #5803, #5806).
- Add guide text for the helper and review flows: which pull requests Resume
  relates to an issue, how to recover a stale `idd-advisory-convergence` rollup
  after the rerun budget is spent and how the companion refresh timing works,
  the operator-question checklist in the issue-authoring copies, and the reasons
  for evidence-grounded self-review with a round cap (#5560, #5617, #5618,
  plus #5644, #5742, #5748).

### Fixed

- `idd-activation` no longer reports `binding-required` when `idd-onboard
  --distribution bind` would refuse for the same session. It reports `not-ready`
  with the recovery `migrate` or `none` instead, so the entry text no longer
  loops on the refusal. This is a fix and not a default change: it applies only
  where bind would refuse, where the old route looped on the refusal, and a
  checkout whose bind can succeed still reports `binding-required` (#5565).
- On Windows, `idd-onboard --distribution prepare` no longer exits with status 1
  after it wrote the prepared set, because the prepared manifest is now read
  through the no-follow helper (#5568).
- The install plan names the kept unowned files, and the printed helper commands
  use the commit-archive install spec instead of the unpublished package name
  (#5566).
- Refusal hints name the value each flag expects: a full commit SHA passed as
  `--prior-base-ref` gets its own refusal, and the unclaim recovery hint gives
  the full command (#5559).
- Name `--allow-root` in the `idd-onboard --distribution` help and in the helper
  docs (#5561).
- `idd-doctor` no longer crashes on a `commands` entry named `constructor`
  (#5772).

## [0.20.0] - 2026-12-06

Release cut for the repository-local instruction opt-in. The opt-in is off by
default, so a repository that does not set `instructionsSource` keeps today's
behavior, except for the Node.js floor and the Windows policy refusal listed
below. Read the default changes before re-syncing. The signed tag is the
separate operator-gated step that follows.

### Added

- Add the `instructionsSource` repository setting. Its `repository-local` value
  lets a checkout use its own instruction files. Only the default branch's
  configuration can opt in, and a user-global value is ignored (#5474, #5477,
  #5482).
- Let an opted-in checkout accept the instruction tree of its branch point, and
  name a remaining mismatch as `repository-instructions-mismatch` with the
  `use-matching-checkout` recovery. A failed read keeps today's output (#5503).
- Report a verified repository skill root for an opted-in checkout (#5511).
- The installed skill dispatcher states its stop for an opted-in `ready`
  response that carries no report. It loads a verified repository skill copy
  only when the verified skills root and the skill file are available (#5491,
  #5514).
- Document the opt-in and its trust rule, and the dispatcher behavior for an
  opted-in checkout (#5488, #5493).

### Changed

- Default changes, read these before re-syncing:
  - The Node.js 22 floor in `package.json` rises from `22.23.2` to `22.23.5`.
    pnpm refuses an older Node.js 22 when `engineStrict` is enabled, as this
    repository's `pnpm-workspace.yaml` does. Another installation of the
    package may not reject an older Node.js 22, depending on the installing
    tool (#5476). Migration: use Node.js `22.23.5` or later on the 22 line.
  - On Windows, the layered repository-policy loader refuses a regular-file
    `.github` instead of reading it as absent. POSIX already refused it, and a
    dangling canonical link still falls through on both platforms. The `0.19.0`
    refusal covered the other repository-policy readers but not this loader
    (#5478). Migration: replace a regular file named `.github` with the
    directory that holds the policy, or remove it, before running the helpers
    on Windows.
- Document the receipt ownership decision on chezmoi-managed homes (#5486).

### Fixed

- The merged-PR feedback sweep no longer counts Dependabot's labels note, which
  carries no finding (#5471).

## [0.19.0] - 2026-12-03

Release cut after the Windows hardening of the merge, recovery, and pre-push
gate paths. Several of these changes alter behavior on Windows, and one
refusal also applies to POSIX, so read the default changes below before
re-syncing. The signed tag is the separate operator-gated step that follows.

### Added

- Add the optional `commands.pre-push-validate-windows` entry for the win32
  pre-push gate. The gate reads it only on Windows, runs it in place of
  `pre-push-validate` when its value is usable, and falls back to
  `pre-push-validate` when the value is not usable (#5421, #5423).

### Changed

- Default changes, read these before re-syncing:
  - Merge readiness reads repository files through the raw route. A repository
    file above 104,857,600 bytes (100 MiB) that the readiness audit reads
    becomes a `repository-file-too-large` blocker. A file whose raw bytes do not
    match its listed blob sha raises an error, and a file that a listing of 1000
    or more entries omits, but that its path request still returns, raises an
    error because the listing may be truncated. A failed raw read names the
    repository path (#5348, #5354, #5383). Migration: keep the audited files under
    the limit, out of Git LFS, and out of directories with 1000 or more entries,
    and resolve any named blocker before merging.
  - On win32, the worktree remnant check decides condition 5 from process
    records, so condition 5 can now be met on Windows, where it was always unmet
    before. A live 32-bit process, or a record that cannot be resolved or read,
    keeps it unmet with a printed reason (#5356, #5357, #5371). Migration: a
    Windows recovery that always stopped at condition 5 can now pass it, so
    review the printed reason on each recovery before relying on the result.
  - On win32, the merged-PR cleanup of F4 stops before any mutation when a live
    64-bit process has its working directory inside the merged worktree, or when
    the check cannot decide (#5377). Migration: close the holding process and
    rerun the cleanup; for an absent worktree or any other `worktree-unknown`
    report, the report names the cause, and the operator decides how to clear it.
  - On win32, a timed-out hook waits for its tree kill, and on the descendant
    fallback it ends the hook's descendant processes, which the previous version
    left running. The critique telemetry watchdog no longer opens terminal
    windows or runs with `NODE_OPTIONS` in its environment, and a hook timeout
    above the Node timer limit is clamped to that limit (#5350, #5376, #5385).
    Migration: a descendant of a timed-out win32 hook now ends on the fallback
    path, a timeout may settle later by a bounded wait, and any local
    `NODE_OPTIONS` setting that the watchdog relied on needs a re-check.
  - An `iddVersion`-only change to `.github/idd/config.json` passes the F2.5
    check in the standard merge handoff and in the lite tier-object branch, and
    on the lite path a file-mode change alongside it passes as well (#5370).
    Migration: none, because that value grants no merge authority.
  - On both platforms, local admission refuses a `.github` that is a regular
    file. On win32, the repository-policy readers and primary worktree recovery
    refuse it too, where they previously read the policy as absent and applied
    the defaults (#5407, #5409, #5412, #5443). Migration: replace the regular
    file with the `.github` directory that holds the policy, or remove it when no
    repository policy is intended, because the refusal names the path.
  - On win32, the direct pre-push gate runs under a stall watchdog. A gate that
    prints nothing for sixty minutes is ended with its process tree, and the
    result names the time and the last line of output. The gate's output is now
    shown on the terminal (#5414). Migration: a gate that is silent for sixty
    minutes now stops, so rerun it or find the step that hangs.
  - A populated submodule's worktree-private `modules/` directory no longer holds
    F4 step 5. The helper renames only that directory under `f4-preserved`,
    removes the worktree without `--force`, and never touches the common
    `.git/modules` directory (#5436). Migration: the preserved directory stays
    under `f4-preserved`, and the run no longer stops at this step.
- Document the per-host split of the pre-push gate in the PR-submit, overview,
  customization, and design-rationale guidance, and say that the win32 entry is
  read from the repository's own config (#5425, #5430, #5431, #5437, #5439).
- Cap the completed-draft review of issue authoring at two rounds with a
  follow-up route, add a premise check that reproduces test results, and stop
  before drafting a change that spans several call sites or modules (#5415).
- Add the iddVersion exception to the lite config-match and onboarding text, add
  the repository file size blockers to the readiness docs, and document
  per-process SSH signing for the tag helper (#5366, #5372, #5374, #5375).

### Fixed

- Keep an operator-set `commands.pre-push-validate-windows` value on a forced
  re-import of `.github/idd/config.json` (#5424).
- Ship `claim-orchestrator.instructions.md` in the core import. The template
  had the file, but no core import path carried it, so a re-sync did not
  install it for orchestrator sessions. Its opening paragraph also said that
  the claim instructions linked to it, which they did not, and that sentence is
  removed (#5451).

## [0.18.0] - 2026-11-23

Release cut after the auto-decide, provisional-decision, standing-approval,
distribution, and session-identity tracks. Compatibility changes remain within
the pre-1.0 release policy described in
[Customizing IDD](docs/customization.md#template-version-and-staleness): four
helper changes are breaking for direct callers and several stops are stricter,
so read the default changes below before re-syncing. The signed tag remains the
separate operator-gated follow-up #5336.

### Added

- Add the opt-in auto-decide and provisional-decision feature set. Every class
  stays off until `dangerouslyAutoDecide` and the class switch are both enabled.
  It adds the `autoDecide` policy object (class switches, caps, and a
  confirmation label), the `idd-provisional-decision` and
  `idd-auto-decision-records` commands, GitHub-backed decision storage, and a
  command result schema (#4633, #4829, #4986, #5007, #5011, #5083,
  plus #5088, #5119, #5125, #5142, #5247, #5260, plus #5264, #5279).
- Route stops through the auto-decide classes when they are switched on:
  authoring choices without a hearing, B1 leftovers through `claim-issue
  --preserve-b1-leftovers`, and `--mechanical-evidence` in place of the local
  worktree recovery attestation (#5144, #5168, #5193, #5194, #5195).
- Let discovery, suitability, dependency, and merge checks use provisional work.
  Discover never selects an issue that awaits an auto-decide confirmation and,
  with the class on, offers eligible needs-decision work and reports pending
  confirmations. Verified provisional work can unblock matching dependencies,
  merge keeps an unconfirmed source open, and a retained decision source can
  become its rework roadmap (#5010, #5120, #5245, #5256, #5257, #5258,
  plus #5273, #5278).
- Add the confirmation issue shape to authoring: an `audit-authored-issue`
  confirmation lint, `publish-authoring-hold --shape confirmation`, and a
  confirmation-label guard against untrusted labelers (#5004, #5009, #5024).
- Add opt-in standing approvals: approval classes with ceilings, budget raises,
  release of a single held set, a standing split of an overrun issue, and the
  read-only `standing-approval-report`
  helper (#4912, #4930, #4938, #4941, #5031).
- Add scope-overrun evidence handling: persisted records with exact-head owner
  decisions, a machine-readable commit inventory, an F2 and F3 readiness
  blocker, a PR-submit route that finalizes a verified held split, and the
  `idd-pull-request-draft-state`
  command (#4688, #4975, #4983, #5104, #5197, #5231, plus #5241, #5301).
- Add the distribution schemas and runtime: manifest and resolved-selection
  schemas, immutable prepared sets through `idd-onboard`, binding of a coherent
  distribution to a repository session, and a user-global entry that routes
  through the session-selected
  distribution (#4839, #4842, #4881, #4892, #4926, #4935, #4947).
- Accept a per-tier object for `mergePolicy` and `mergePolicyAck` (`frontier`,
  `middle-tier`, and `lightweight`) with a resolver that the merge handoff
  follows. The string form keeps its meaning (#5226, #5230, #5274).
- Add review-loop settings: the review-count cap
  `critiqueLoop.deferAllAfterRounds` (its default is listed below), the opt-in
  `critiqueLoop.e10SkipOnAdvisoryConvergence` and
  `advisoryWait.firstFixPushSecondaryWait`, and an optional seventh base-ref
  token on review watermarks (#4770, #4772, #5046, #5312).
- Add helper surfaces: the `idd-release-tag` signed-tag command (dry-run by
  default), `audit-authored-issue --dependency-inventory`, an advisory
  `required-edit-candidate-files` finding, the `sharedNonHighContention`
  Discover field, a released and stale claim mode for F4 worktree cleanup,
  retired authoring journals, and an orchestrator single-agent mode chosen from
  live capabilities (#4613, #4645, #4660, #4771, #4811, #5163, #5244).
- Make the user-global install and related helpers work on native Windows: a
  no-follow open helper bound to held directory handles, Windows receipt paths,
  a processor-queue host signal for the worker budget, a tightened
  state-directory ACL, a streamed recovery copy that binds the copied file's
  identity, and a state-directory check that reports an unusable owner or inode
  as unverified (#5291, #5293, #5294, #5295, #5296, #5325, plus #5328, #5330).

### Changed

- Default changes, read these before re-syncing:
  - **BREAKING**: `post-idd-marker --type watermark --from-pr` now requires
    `--prior-base-ref <Step 1 base ref>` on every invocation, and a recorded
    base that differs from the live base returns the review to E1. Pass the base
    ref that E1 Step 1 recorded, as the distributed review instructions now do;
    six-field legacy watermarks stay valid (#4808, #5046, #5049, #5050).
  - **BREAKING**: `claim-lock --record-tokens` refuses an agent id that is not
    session-qualified (`<family>-<suffix>`, at least 8 letters or digits after
    the first hyphen, such as `claude-48429e70`) when it runs without `--nonce`.
    Pass the session's persisted qualified id; claims made before the upgrade
    keep their recovery routes (#4954).
  - **BREAKING**: `claimed-push` requires `--agent-id` for both claim
    assertions, and a session-qualified claim asserted without it follows the
    non-owner route. Pass the persisted session-qualified id, as `claim-issue`
    now does (#5041).
  - **BREAKING**: `force-handoff` refuses a bare successor id, including with
    `--plan`, before it renders a marker. Pass a session-qualified successor id
    instead of a bare number (#5089).
  - An adopter that omits `critiqueLoop` now gets `deferByUrgency:
    severity-tiered`, `triageRecord: record`, `deferRelaxAtRounds: [4]`, and
    `deferAllAfterRounds: 5`. Findings defer under the severity matrix from the
    first review, every non-safety finding defers from the fifth Copilot review,
    and an applied Accepted or Rejected PATH A reply needs `--tier` and
    `--urgency`. To restore the previous behavior, set `deferByUrgency` and
    `triageRecord` to `off` and the two round settings to
    `null` (#4997, #4770, #5084).
  - When `mergePolicy` resolves to `fully_autonomous_merge`, a lite session no
    longer releases its claim at the F2.5 handoff: it runs F2 and continues at
    the standard handoff, which decides for itself. At v0.17.0 the lite profile
    never reached F3 to F5. To keep lite sessions at the handoff, set
    `mergePolicy` to `human_merge` or `separate_merge_agent`, or give the
    `lightweight` tier its own value in a per-tier object (#5236, #5226).
  - A commit-signing failure no longer stops the loop. Full E11, lite E11, and
    lite D1 move to the configured fallback signer and then to an unsigned
    commit, and the non-default outcome is recorded. No setting restores the
    stop, so read the recorded outcome when signatures matter; release tags are
    unchanged (#4991).
  - A path count over a worker's S or M effort estimate is advisory drift at B3
    and D2, not a runtime stop: it triggers one evidence-backed plan
    reassessment and the claim continues. F2 and F3 still hold a count-only
    overrun with a `scope-overrun` blocker, so expect that hold until a trusted
    owner posts `Scope decision: accept head <full SHA>`. Unusable effort
    evidence keeps its refusals (#5170, #5113, #5104).
  - Merge readiness, and so merge, blocks when a real `--claim-id` is supplied
    without `--agent-id`, whether or not Copilot reviewed the current head. Pass
    both, as the distributed instructions do, or run claimless (#4911).
  - The post-merge cleanup workflow template pins the remote helper to a
    reviewed full commit instead of the mutable `main` archive, so the default
    no longer follows `main`. To track a newer helper, set
    `helperRuntime.packageSpec` or refresh the pinned commit with the procedure
    in `docs/idd-helper-scripts.md` (#4732).
  - A failure before the pre-marker A4.5 or A5 step keeps the pre-created
    worktree, branch, and lock, and Claim Abort and the needs-decision release
    run the released-claim cleanup route. Remove a kept worktree through that
    route (a dry run, then `--apply --attest-no-live-session`), never by
    hand (#5169).
  - E1 takes substantive, unsettled human `COMMENTED` review-body findings as
    PATH A items. Answer each one with an Accepted or Rejected disposition like
    any other PATH A item (#4651).
  - Conflict-free merges proceed while accepted review threads remain open, and
    E11 merges the live target into a behind branch just before each E12 fix
    push, without a standalone push. Expect the target's merge commit in that
    push; predicted conflicts keep the confirmation route (#4774).
  - `resolve-review-thread --claimless` is refused for an unclaimed `issue/<n>-`
    branch that has no valid out-of-loop marker, and an active claim refuses it
    even when the closing-reference set is empty. Use `--claim-issue <n>
    --claim-id <claim-id>` on a claimed branch (#4790).
  - Merge readiness and the AW1 and F3 instructions require schema-valid,
    claim-bound stale-request recovery evidence before recovery or merge
    routing. Pass both `--claim-id` and `--agent-id` to `pre-merge-readiness`; a
    claimless run is unchanged (#4709, #4741, #4982).
  - With the optional Pueue admission backend, a failed or unreachable status
    probe exits 69 instead of falling back to `flock`. Start the daemon or
    select the `flock` backend; an exit 69 means the command did not start, so
    report it and do not rerun (#5153).
  - Installed skill entries dispatch through the selected immutable set, and an
    upgrade migrates receipt-owned legacy skill files while keeping unowned or
    changed files. Re-run the user-global install to replace copied skill
    contracts with the dispatch entries (#5212).
  - Each read-only `provider-outage-park` invocation has a 120-second default
    deadline and reports progress on stderr. Pass `--budget-ms` when a larger
    scan needs more time (#4620).
  - With the `package-manager` helper runtime profile, the shared template
    workflows (advisory convergence, its comment trigger, and post-merge
    cleanup) fail before install when package-manager evidence is absent,
    ambiguous, or unusable, instead of defaulting to npm. An unsupported
    `packageManager` declaration such as `bun` now fails instead of falling back
    to lockfile detection. Declare npm, pnpm, or yarn and commit its frozen
    lockfile (#4719).
  - F4 cleanup moves a lone ignored `node_modules/` directory intact to the
    per-user state directory instead of holding on it, and every apply verifies
    that directory: owner-owned and mode `0700` on POSIX, a private ACL on
    Windows. Remove the preserved directory when you no longer need it, because
    nothing cleans it up (#4606).
  - E12 review-fix pushes go through `claimed-push` when the helper runtime is
    available: commit validation or formatter output first, run its dry run,
    then `--apply` with `--issue` and `--claim-id`, plus `--nonce` when one is
    recorded. `instructions-only` keeps the normal push after pre-push
    validation (#4813).
  - Discover and an explicit target skip an issue that carries the auto-decide
    confirmation label (`status:needs-confirmation` by default), whatever the
    auto-decide switches say. If your repository already uses that label for
    another meaning, set `autoDecide.confirmationLabelName` to another
    name (#5010).
  - Claim takeover checks the active claim's session identity first: before
    `claim-lock --acquire --takeover` the session reads the active claim with
    `resume-claim-routing` and requires a matching `agent_id`, `claim_id`,
    recorded nonce winner, and tokens. Pass the session-qualified `--agent-id`
    to the routing and cleanup helpers (#5053, #5047, #5051).
  - B1 binds its repository lookups to `origin`: it stops when the repository or
    host that `gh` resolves differs from `origin`, or when `GH_HOST` names
    another host. Unset `GH_REPO` before a fresh `claim-issue`, and leave
    `GH_HOST` unset or equal to the host of `origin` (#5066, #5123).
  - A fresh claim stops before any claim marker when a local `issue/<n>-*`
    branch exists that no worktree holds and `origin` lacks
    (`local-branch-present`). Inspect the branch and reuse or remove it; the
    exact branch of the latest released claim is claimed first and then attached
    to a new worktree (#5246, #5259).
  - A startup failure of the `idd-advisory-convergence` check is recovered once
    by closing and reopening the pull request on the same head, with no new
    commit, where v0.17.0 held. If the new run does not succeed the loop still
    holds, so expect one close and reopen and do not loop reruns (#5243).
  - Orchestrator sessions resolve a parent-owned scratchpad before Discover,
    claims, or dispatch from the harness session id and a complete live worker
    listing, and hold when either is missing or uncertain. They run single-agent
    only when no launch tool is callable and no launch was attempted, and
    otherwise recover and hold. The parent may continue after a verified pre-B1
    worker stop. Make sure the harness supplies a session id and a worker
    listing (#4690, #4811, #4832, #4868).
  - The instructions-only F2 shell fallback follows the canonical helper:
    advisory-bot regular comments stay outstanding until an IDD disposition
    answers them, a review-thread read that fails or comes back empty exits 2
    (not converged), and a human thread with no IDD reply is presence-only.
    Dispose of advisory-bot comments with a one-to-one reply (#4729).
  - The manual E1 watermark path posts only when HEAD, base, item count, and the
    newest activity time still match Step 1, and its CI read covers every
    context page. When anything moved, repeat Step 1 instead of
    posting (#4733, #4882).
  - Lite B1 resolves the development branch and stops when the policy reports a
    diagnostic or `origin` does not list that branch, and lite D3 and D3.5 stop
    on an unreadable base. Keep `developmentBranch` valid on
    `origin` (#4784, #4726).
- Update the orchestrator guidance: provision and recover one parent-owned
  session scratchpad before fan-out, define the parent-continuation role, and
  scope foreign scratchpad records (#4690, #4851, #4868).
- Update the issue-authoring skill: an evidence-backed reason for each hard
  dependency, a `Question:` line in decision issues, a consumer inventory before
  a path change, private ledger storage, and verified carrier recovery with
  mapping budgets and child-intent
  replacement (#4662, #4728, #4863, #5074, #5100, #5140, plus #5145, #5228).
- Move the B1 worktree setup details into the new on-demand guide
  `idd-template/docs/idd-worktree-setup.md`; re-syncing adopters should copy
  it (#5101). Resolve the default branch from `origin` through a credential-free
  procedure, and preflight an inherited branch before the claim
  markers (#5103, #4921).
- Refine other phase guidance: F2 reads CI freshness the way E1 does,
  scope-overrun cleanup inventories reusable commits first, a down Pueue daemon
  is reported without a rerun, a forced-handoff successor may adopt an attached
  ancestor worktree lock in a verified handoff chain, and the operator-question
  baseline explains IDD terms (#4931, #5205, #5126, #5111, #4747).
- Reduce provider reads in `provider-outage-park` and in roadmap
  audits (#4619, #5176).
- Update the policy, onboarding, review, claim, authoring, scope-overrun, and
  helper-reference documentation to match shipped behavior. This covers
  PRs #4611, #4653, #4656, #4657, #4661, #4682, #4691, #4740, #4776, #4778,
  plus #4814, #4816, #4844, #4856, #4876, #4882, #4944, #4965, #4984, #5015,
  and #5025, #5039, #5105, #5130, #5137, #5139, #5162, #5164, #5174, #5190,
  plus #5196, #5202, #5204, #5249, #5250, #5252, #5253, #5254, #5255, #5259,
  plus #5282, #5284, #5304, #5310, #5313, #5314, #5322.

### Fixed

- Keep claim, resume, and handoff routing consistent: fresh claims continue B1
  in their created worktree, verified handoff successors can continue an
  interrupted rebase, the claim reports a dirty primary worktree before it
  stops, and the default-branch lookup in B1 is
  explicit (#4663, #4870, #5048, #5064, #5096).
- Harden suitability triage: recognize the user as the actor of a manual step,
  fail closed on ambiguous user and agent assignments, accept singular human
  recipients, and scan strikethrough delimiters in linear
  time (#4577, #4604, #4628, #4632).
- Fix review and advisory evidence handling: neutral CodeRabbit skip notices and
  wrapped summaries, an idempotent Codex receipt, completed-review recovery
  routing, workflow-aware CI snapshots, `StatusContext` completion times,
  unsupported `CheckRun` conclusions, and an E11 pinned to its captured target
  SHA (#4650, #4652, #4727, #4731, #4806, #4873, plus #4934, #5099).
- Recognize `npm-shrinkwrap.json` as npm lockfile evidence in the helper runtime
  and the advisory self-waiver trigger list (#4780, #4785).
- Fix F4, recovery, and admission edge cases: F4 names a remaining submodule
  directory, keeps a matching claim after worktree removal, and reports live
  holders beside an unreadable occupancy record. Recovery stays target-scoped,
  preserves executable bits under a restrictive umask, and bounds `git clean`
  arguments and read buffers. Validation slots no longer stay held by detached
  daemons, and `claimed-push` does not rerun after an unknown admission
  outcome (#4655, #4689, #4730, #5033, #5038, #5132,
  plus #5172, #5175, #5232, #5233, #5302, #5309, plus #5311).
- Read closing references through the pinned GraphQL adapter instead of `gh
  --json` fields (#4725, #4807, #5023).
- Fix authoring and marker helpers: closed authoring sets are not reused, anchor
  release sessions are validated, takeover markers are selected by exact claim
  id, the merged-PR sweep checks issue-branch PRs with their claim, the
  `post-idd-marker` schema lists every marker type, and the needs-decision
  publish lint receives
  `--origin-issue` (#4677, #4782, #4788, #4815, #4823, #5211).
- Smaller fixes: runtime guard messages no longer copy the Node range and report
  `unknown` engines when metadata is missing, adopter workflow templates check
  the installed Node runtime, the user-global entry shows the user-local
  launcher on Command Prompt, activation compares concreted local instructions,
  the lite advisory-wait F3 exclusion follows the resolved merge policy, claimed
  identity is kept when a PR targets a non-default base, `claimed-push` respects
  sync-pair modes in scope checks, and the policy schema names the Rule 14
  verdict `pin-preserved` (#4922, #5107, #5167, #5235, #5028, #5323,
  plus #4726, #4680, #4850).

### Security

- Refuse `resolve-review-thread --claimless` on a claimed issue branch, and bind
  claim ownership to a session (#4790, #4954, #5041).
- Pin the post-merge cleanup workflow's default remote helper, and recommend a
  reviewed full commit in executable onboarding examples (#4732, #4658).
- Bind host and read safety in the manual advisory marker examples, and reject
  execution directives for human-supplied installers, extensions, and
  executables in suitability triage (#4654, #4687).
- Bind Windows no-follow reads to held directory handles and tighten a
  permissive Windows state directory's ACL (#5295, #5325).

## [0.17.0] - 2026-10-21

Release cut after the policy-documentation and pinned-link tracks.
Compatibility changes remain within the pre-1.0 release policy described
below; the signed tag remains the separate operator-gated follow-up #4522.

### Added

- Add the read-only A5 claim pre-check, its fresh-claim route, and a
  closed-issue guard. Malformed provider rows now stop the pre-check instead
  of appearing to be a clean scan (#4390, #4416, #4443).
- Add the scoped D2 push helper and the host-local load gate. The push helper
  checks the claimed issue branch and candidate-file scope before publishing
  (#4399, #4448, #4514).
- Add `localExec.admission` and its command helper for host-local validation;
  the optional Pueue backend can coordinate validation across repositories
  (#4450, #4473, #4558).
- Add F4 head-proof markers and the cleanup helpers for review-comment,
  worktree, and branch cleanup (#4403, #4449, #4452, #4455).
- Add the `--comment-id` route for disposing one non-review notice, an
  advisory-wait state helper, and worker reports that accept unfiled follow-up
  text (#4445, #4388, #4487).
- Add the repository-only `dangerouslyAutoDecide` opt-in and the closed
  provisional-decision record schema. The opt-in defaults to false and does
  not select a decision or bypass another gate (#4548, #4572).
- Add the annotated policy configuration example and document the first
  durable journal for standalone issue authoring (#4568, #4504).

### Changed

- Default changes, read these before re-syncing:
  - Local validation admission is enabled by default with one command at a
    time per OS user, a `PT2H` wait, and the `flock` backend. An expired wait
    returns 75 and proves that the command did not start. To keep immediate
    execution, set `localExec.admission.enabled` to `false`; otherwise adjust
    this repository setting as needed. Pueue remains an optional backend
    (#4450, #4473, #4558).
  - Claimed F4 cleanup requires a verified head proof and the helper runtime.
    A claimed instructions-only run holds instead of taking the former
    GraphQL fallback. For claimed cleanup, use the helper runtime. When a
    worktree has a populated submodule, preserve its contents and have an
    operator deinitialize it or handle the hold. See the related
    PRs #4403, #4449, #4452, #4455, and #4457.
  - At the configured review-round threshold, only wording or formatting
    changes to Low findings are mandatory deferrals. Factual and correctness
    findings keep the normal judgment (#4385).
  - The orphan fallback excludes roadmap leaves, so roadmap issues are not
    routed through orphan-only checks (#4497, #4501).
  - A complete, consistent no-finding Codex review for an older head no
    longer blocks readiness. Finding-bearing, malformed, mismatched,
    incomplete, and current-head reviews remain blocking (#4503).
  - S/M orphan issue drafts must include a non-empty `Candidate files`
    section within the effort limit (3 paths for S, 8 for M). Update drafts
    with their actual bounded paths or route them to a person; child work
    issues are unchanged (#4451).
- When the helper runtime is enabled, `claimed-push` admits the configured D2
  validation command through local admission. The distributed runtime default
  remains `instructions-only` (#4549).
- Under `deferByUrgency: severity-tiered`, apply the adopt-now rule and
  allow the supported `--adopt-now` plus `--lite` combination. When
  configured, the secondary quiet window covers every non-primary advisory
  bot (#4513, #4547, #4557). Keep the quiet-window setting unset to retain
  its previous no-wait default.
- Clarify pre-1.0 compatibility and phase-alias safeguards: `0.y.0` releases
  may change supported behavior when the impact and migration are documented;
  `1.0.0` remains a separate stability decision (#4597).
- Require material factual claims in completed issue drafts to be checked
  against current sources. Update review, claim, worker-budget, worker-report,
  signing, onboarding, and full/lite validation guidance to match shipped
  helper behavior. This covers PRs #4301, #4329, #4389, #4391, #4400, #4407,
  plus #4408, #4419, #4422, #4423, #4447, #4459, #4484, #4485, #4488, #4489,
  and #4491, #4499, #4504, #4505, #4516, #4545, #4551, #4561, #4579, #4587.
- Update the remaining template onboarding and profile links to `v0.17.0`
  (#4601).

### Fixed

- Read Copilot's current “Previously missed” heading so those items enter
  normal review disposition (#4546). Exclude a valid published draft carrier
  from suitability duplicate findings (#4576), and avoid false declaration
  findings for dotted-name prose and wrapped declarations (#4591, #4602).
- Recognize token-continuing delimiters in code-span audits, and preserve
  standard exclusions when the ignored-path audit reruns (#4582, #4607).
- Keep quoted issue text from changing suitability matching, share review
  snapshot and CI state evidence, and settle acknowledgement-only activity
  consistently (#4397, #4410, #4415, #4421, #4500).
- Keep branch-state route values tied to their shared contract (#4420).

## [0.16.0] - 2026-10-15

Release cut after the user-global installer, the draft-carrier publish and
Discover routes, and the orchestrator host-load wait landed. No setting that
existed at v0.15.0 changes its default. The behavior changes are listed
first under Changed so that a re-sync reader sees them before the rest.

### Added

- User-global installer: install edits the harness entry files (`CLAUDE.md`,
  `AGENTS.md`, `opencode.json`) by changing only a managed block or one
  `instructions` entry (#4271), `idd-onboard` installs and uninstalls the
  user-global payload from the command line (#4320), and the installation and
  layered-policy documentation covers the installer and the layered policy
  (#4331).
- Authoring-hold publish routes: `publish-authoring-hold` gains a `--shape
  carrier` route for a draft carrier (#4298), releases carrier holds
  automatically (#4317), and publishes roadmap shells and set children (#4357).
- Discover lists draft carriers by release state, and the internal hint-cache
  format becomes `5` (#4295). Discover also re-authors one ready draft carrier
  at entry (#4363).
- The orchestrator waits for host load to clear before it stops. The two
  optional settings `orchestrator.hostLoadClearStreak` (default `3`) and
  `orchestrator.hostLoadWaitCeiling` (default `PT30M`) tune the wait (#4290).
- The `idd-hold` marker type and its trusted-hold parser let a worker post the
  hold marker that an orchestrator reads when it renews a held claim (#4337).
- The worker-report store accepts and counts a `scope-stopped` outcome for a
  worker that an operator or coordinator told to stop at an earlier phase
  (#4354).

### Changed

- Default changes, read these before re-syncing. No setting that existed at
  v0.15.0 changes its default and no key or option is removed, but these
  behaviors differ:
  - The orchestrator waits for host load to clear. At v0.15.0 it stopped at the
    first `host-load` reading with no free slot; now it re-reads
    `idd-worker-budget` every minute for up to `PT30M` by default (#4290).
    `orchestrator.hostLoadWaitCeiling` bounds the wait; there is no off switch.
  - A living orchestrator re-posts the `claimed-by` heartbeat of a worker that
    posted an `idd-hold` marker every 12 hours for at most 72 hours from the
    hold start, then posts `unclaimed-by`. A session with no living orchestrator
    is unchanged (#4285, #4338).
  - A reply with a top-level `**Awaiting maintainer decision**` keeps its review
    thread blocking, and `resolve-review-thread --apply` refuses a body that
    carries it (#4325). A marker hidden in an HTML comment or block does not
    count (#4342).
  - F1 holds less often on a queued non-required external app (#4323). F2 holds
    less often on a non-required `action_required` run when no required check is
    configured (#4353). F4 fast-forwards with `merge.autoStash` forced off every
    time (#4355).
  - A roadmap audit refuses to write to a roadmap that is not open, and a dry
    run on a closed roadmap exits 1 with a `roadmap-closed` blocker (#4300). A
    merged pull request reference counts as resolved; an open or closed-unmerged
    one is reported as `pull_request_not_merged` instead of `issue_not_found`
    (#4299).
  - `audit-authored-issue` fails its effort `L` check closed on an unreadable
    `--config`; its other fallbacks still warn and continue (#4307).
- The internal discover hint-cache format moves from `3` to `4` (#4299) and then
  to `5` (#4295). A helper discards a hint cache written under an older format.
- Helper output schemas gain values that a strict consumer must accept: the
  `scope-stopped` worker-report outcome (#4354), `pending-decision` and
  `pendingDecisionIds` in the advisory and readiness output (#4325), the
  `idd-hold` marker type (#4337), `roadmap-closed` in the roadmap-audit output
  (#4300), and `nothingSent` on an apply failure (#4289).
- Orchestrator documentation: the run report that the renewal rule writes to is
  defined (#4338), the worker handle is the harness start id (#4356), each run
  end names its worker report outcome (#4360), and the Grok Build worker start
  identifier is named (#4362).
- Review, merge and Discover documentation: with `critiqueLoop.triageRecord` on
  (default `off`), PATH A dispositions record triage (#4297); the `triageRecord`
  and `effortL` settings are documented (#4294, #4321 and #4296); a tooling
  change withholds the trial-merge verdict (#4352); F4 posts the head proof
  before cleanup (#4288); the A4.5 autonomy failure and its triggers are
  explained (#4343); branch rules are cited instead of restated (#4330); and
  claim recovery names the default branch by role (#4279).
- Issue-authoring documentation: ask before parking a choice the operator can
  answer (#4291), publish every reviewed draft as a held issue or a draft
  carrier (#4351, #4361, #4364), and a per-target Stage 2 release checklist
  (#4328).
- Other documentation: the receipt provenance decision for entry edits (#4311),
  the weekly feedback footer and label (#4318), the Claude Code subagent wait
  model (#4293), bundle headroom shown in B1 in the source repository (#4286),
  and the 2026-10-13 review-loop audit in the design rationale (#4235).

### Fixed

- Installer fixes, which apply to the install and uninstall commands that #4320
  adds: pull request #4322 removes skill files a newer package no longer
  ships, #4324 compares the `AGENTS.md` block text on uninstall, #4326 refuses a
  user-owned symbolic link above the install roots, and #4335 refuses a
  reinstall rewrite of a whole-file record that is not install output.
- Advisory, readiness and merge fixes: #4325 stops counting a pending-decision
  reply as settled and #4342 finishes its reader and refusal follow-ups. #4353
  makes F2 ignore a non-required `action_required` run when no required check is
  configured, and read a still-running commit status as pending, #4323 lets F1
  see a queued non-required external app, and #4355 forces `merge.autoStash` off
  on the F4 fast-forward.
- Roadmap and helper fixes: #4289 reports which apply step failed and what was
  sent, #4300 refuses to audit a roadmap that is not open, #4346 catches
  pre-close read failures, #4299 treats a merged pull request reference as
  resolved, #4307 fails the effort `L` check closed on an unreadable `--config`,
  and #4292 marks the weekly feedback report as not autopilot work.

## [0.15.0] - 2026-10-14

Release cut after the user-global policy layer, the review-defer route,
and the orchestrator worker cap landed. The default changes are listed
first under Changed so that a re-sync reader sees them before the rest.

### Added

- Layered user-global policy: every loader reads the layered user-global
  policy (#3842, #3969), and the `user-global` helper runtime profile
  dispatches helpers through the pinned archive (#3844, #3892). A
  read-only activation gate helper (#3968), a global-only profile check
  (#3997), and an opt-in global-only run that passes with no required
  checks (#4047) complete the layer. Onboarding payload placeholders map
  to policy fields (#4062).
- `helperRuntime.launcher` accepts `pnpm-dlx` and `auto` (#3896), with
  its documentation and benchmark (#3912).
- Review-defer route: the needs-decision defer source (#3786), a defer
  follow-up bundle that renders and lints its body (#4236), the
  `idd-review-defer-bundle` command (#4241), the defer tier, urgency, and
  relax step record (#4240), the wave-gradient relax setting
  `critiqueLoop.deferRelaxAtRounds` (#3810), and one relax step once
  advisory review has converged (#3815). `critiqueLoop.triageRecord` is
  an opt-in setting (#4221).
- Review-body findings with a file citation can be fixed or deferred
  (#4000), and their dispositions are posted (#4028).
- Scope overrun returns to authoring instead of asking (#4160), and the
  lite work profile gains the same route (#4173).
- Publish helper for held issue drafts (#4159). Its `--apply` write path,
  restored by #4229, publishes a held orphan issue.
- Trial-merge audit: a push-free audit helper (#4030), and an audit of
  the trial merge when a branch is behind main, before push (#4074).
- Effort `L` routing: an opt-in `autopilotSuitability.effortL` setting
  (#4219), refusal of effort `L` bodies as `ready` on opt-in (#4227), and
  routing of effort `L` orphans to humans on opt-in (#4230).
- Worker and handoff guards: a local store for each worker's final report
  (#3843), candidates that do not overlap are batched (#3849), orchestrated
  sessions route to a phase file (#3971), a handoff the trusted copies
  cannot honor is refused (#3915), owner markers that contradict the set
  are refused (#3936), a refused forced handoff marker names why (#3938),
  the stray closing-reference check runs before push (#3940), and an owner
  post is checked against the latest marker (#4023).
- Reporting: the post-merge cleanup evidence shows skipped counts by reason
  (#3920), completion evidence records a criteria note (#4040), E1 reports
  the primary bot review ack state (#3928), the Copilot overview labels are
  reported (#3902), a row reports which attempt superseded it (#4158),
  ready open pull requests that no session has merged are listed (#4176),
  the merged-PR sweep publishes a summary issue (#4179), and
  `--report` prints bundle bytes and headroom (#3980).
- Tooling: an in-repo workflow YAML subset parser (#4133), the F4
  head-proof renderer (#4134), a readiness hint for merge conflicts behind
  missing required checks (#4103), and a warning when the advisory workflow
  ref is not the default branch (#4096).

### Changed

- Default changes, read these before re-syncing:
  - `critiqueLoop.deferNeedsDecision` is a new switch that defaults to
    `on` (#3784). A needs-decision item that v0.14.0 held now defers by
    default. `off` restores the hold.
  - The C-phase low-severity guard `critiqueLoop.cPhaseLowSeveritySkipAfter`
    defaults to `2` instead of `3` (#4048). An explicit value still applies.
  - The E10 per-issue pass cap `critiqueLoop.e10MaxPasses` defaults to `2`
    (#4048). Residual Low findings then move to one follow-up issue instead
    of extending the loop.
  - `orchestrator.maxWorkers` defaults to `2` for each orchestrator session,
    and `idd-worker-budget` applies it at dispatch (#3965).
  - Discover skips issues that carry an authoring-only label (#4147).
  - `prepare` no longer runs on install. Contributors run
    `pnpm run setup:hooks` once per clone and once per new worktree (#3846).
- Check pipeline: validation runs as five ordered groups (#3976), the
  generated artifacts are verified without rewriting the checkout (#3765),
  `pnpm run check` is the default CI gate (#3990), and the project check
  runs before the GitHub diagnosis (#3989).
- Internal ownership refactors that keep helper outputs the same: #3761,
  #3762, #3766, #3770, #3771, #3772, #3851, #3977, #4016, #4091, #4135.
- Helper output and wording: a profile-selected pointer is required before
  helper commands (#3811), a mirror re-import reports reverted overlay
  lines (#3805), structure pairs compare listed sections exactly (#4041),
  dry runs print a note on stderr (#4141), and a forced handoff refusal
  is named (#3938).
- Phase bundles were trimmed to stay under their budgets: #4039, #4055,
  #4076, #4206, #4217, #4237.
- Documentation that tracks these behaviors: #3741, #3785, #3790, #3807,
  #3808, #3813, #3848, #3895, #3904, #3905, #3906, #3911, #3914, #3918,
  #3919, #3922, #3935, #3937, #3979, #3981, #3988, #3991, #3992, #4002,
  #4004, #4018, #4024, #4026, #4029, #4038, #4045, #4046, #4057, #4058,
  #4077, #4078, #4102, #4125, #4126, #4131, #4137, #4140, #4143, #4169,
  #4178, #4226.
- Test harness: #4017 passes the fixture environment to source helpers and
  CLI runs, and #4172 forbids `main` in the six lite files.

### Fixed

- Claim, worktree and handoff fixes: #3963 creates the worktree first and
  verifies it after the lock, #3986 adopts the claim-phase worktree on a
  fresh claim, #4043 stops a new worktree from blocking a released-claim
  gate, #4069 accepts a pushed pull request branch tip in the own-worktree
  gate, #3921 judges an issue-only handoff by the pull request's first
  commit, #3933 detects a recreated git-admin directory with a reused inode,
  and #3909 allows pushes of other refs from the base worktree.
- Advisory and review fixes: #4056 waits for a Copilot re-review of a new
  head, #4092 fails closed when same-head reviews disagree, #4151 names every
  stale-head advisory-wait outcome, #4231 ends the wait on a Copilot
  no-reviewable-files notice, #4222 parses the current Copilot overview
  format, #4207 skips superseded live-coverage rows, #4155 prefers the
  actions repository variable, #3930 recognizes the current Codex
  usage-limit trailer, #3812 verifies cosmetic review-thread edits,
  #3913 codes every skip and names superseded threads, and #4174 names the
  E6 command for bot summary dispositions.
- Readiness and disposition fixes: #4214 flags watermark-dependent
  disposition blockers, #4223 corrects readiness comments and tests BEHIND
  mergeable, #4146 plans or skips each bot comment in readiness counts,
  #4148 drops issue-comment dispositions from the quiet anchor, #4205 does
  not count bot notices that a trusted rejection already names, #4020
  names the stamped disposition for cited suppressed items, #4072 names the
  body-item helper in the stamped-disposition pointer, #4068 blocks orphan
  defer follow-ups with an open origin, and #3962 names the watermark step
  when it is missing.
- Authoring and discovery fixes: #4149 splits an over-scope issue at
  authoring instead of mid-loop, #4144 excludes the configured authoring
  journal from discovery, #4105 audits zero-leaf roadmap roots before the
  orphan fallback, #3993 bounds the sole-member search by target, #3994
  reads policy config from the pull request base ref, #3908 fails closed on a
  hidden sole marker, and #4145 restores the adopt-verbatim rule in the
  claim file.
- Policy and gate fixes: #4044 requires approval for decision-rule changes
  in the waiver, #4061 honors the global-only zero-check opt-in on the
  watermark, #4154 proceeds on a ready decision-rule pull request, #4152
  settles bundle-ceiling breaches by a fixed remedy order, #4153 hints the
  next step for same-timestamp count growth, #4157 computes same-family
  recurrence instead of judging it, #4100 and #4156 name default and base
  branches by role, #3809 requires the exact PR head in the F2 and F3 local
  checks, #3903 fails the F4 submodule probe when any leg fails, #3925 fails
  closed in the shell fallback checks, and #3999 keeps the `gh` tag on a
  rebuilt comment-read error.
- Sweep, audit and parser fixes: #3781 lists each file once during an
  unresolved merge, #3783 keeps comment stripping from hiding bare imports,
  #3884 corrects import-scan misreads of division and postfix signs, #3804
  counts closers after padded list-item code, #3816 treats text after a task
  checkbox as prose, #3764 ignores incidental issue mentions, #3760 accepts
  wrapped cleanup evidence, #3917 reads closing keywords only from standalone
  lines, #3897 accepts the colon form of GitHub links, #3932 accepts config
  prose such as "key needs a", #3934 and #4005 stop flagging `std*` option
  values (the second only in inline code spans), #3788 stops `process.exit`
  from truncating the failure report, #3924 reads search and index-lag pages
  past 1 MiB, #3927 checks date-time as an RFC 3339 instant, and #3894 notes
  the workflow definition a rerun reuses.
- Verification fix: #3806 makes the same-second tie-break a verification.

## [0.14.0] - 2026-10-03

### Added

- GitHub helper requests can share a host-local cooldown and bounded
  admission policy. Safe request-cost and GraphQL throttle observations
  expose load details for diagnostics; the distributed load-control default
  stays off (#3585, #3586, #3619).
- On Windows the host-local read cache now verifies that a configured
  `githubApi.readCache.directory` grants access only to the current user,
  `SYSTEM`, and Administrators (read by SID with `whoami` and `icacls`), and
  degrades to a live read otherwise or when the ACL cannot be read; the
  default `LOCALAPPDATA` location stays trusted (#3623).
- An opt-in authenticated host-local cache can reuse eligible REST reads,
  partitioning entries by an opaque hash of the effective credential context
  without storing raw tokens. If the cache is unavailable, requests continue
  live (#3587).
- `discover-roadmap-graph` and `discover-orphan-filter` can serve their whole
  output from a short-lived hint when `githubApi.readCache.enabled` is true,
  so an unchanged repeat within `maxAge` starts no discovery request (#3588).
  A hint only ranks: the selected candidate's live A3-A5 gates, the claim
  post, and roadmap-closure authority never read from it. Both helpers gain
  `--no-cache`, `--refresh-cache`, and `--purge-cache` plus an additive
  optional `cache` object; a hint with no startable candidate is recomputed
  once before exhaustion is believed, an incomplete read is never stored, and
  claim, unclaim, merge, and closure helpers drop the hints. The distributed
  default stays off (#3588).
- `pre-merge-readiness` reports `deferFollowUps`, and F3 now blocks on
  `deferred-followup-unreconciled` when an open follow-up deferred from the
  pull request's origin issue is never named on the pull request, and on
  `deferred-followup-unverified` when that follow-up search cannot be
  completed (#3624). It adds one search read per invocation when a claim
  issue is given, and needs no configuration.
- `critiqueLoop.deferByUrgency` accepts `severity-tiered`, so a PATH A
  finding can be deferred by an urgency score. High defers only at
  `very-low`. `low` and `low-and-medium` are unchanged, except that in
  those two modes an unassessed E4 tier never defers (#3589).
- `discover-roadmap-graph --all-roadmaps` gains an opt-in `--with-progress`
  (#3598). It prints bounded JSON progress lines on stderr (phase plus
  completed and known counts) while an annotated scan runs. When a rate
  limit, a timeout, or an admission deadline interrupts the scan, stdout
  carries an `incomplete` result instead of a crash and the exit code is
  `75`. The result names the phase, the counts, the retry time when the
  admission contract or the failure headers give one, and the same
  arguments to rerun. It has no leaves or summary, so it is never read as
  candidates or as exhaustion, and the hint cache never stores it. A
  complete report is unchanged, and so is a run without the flag.
- `idd-merge-execute --apply` prints one stderr line per phase (collecting
  readiness, re-validating claim and head, merging, and admin fallback when
  it is entered), so a slow run under load can be told apart from a hung
  one; stdout stays one JSON document and dry-run is unchanged. After a
  failed merge attempt it reads the pull request back once, adds an optional
  `postFailureState` (`state`, `mergedAt`, `headRefOid`) to the verdict, and
  appends a read-before-retrying sentence to `mergeResult`. `merged`,
  `adminFallbackUsed` and the exit code are unchanged (#3681).
- `local-worktree-recovery` consolidates manual local-worktree recovery into
  one dry-run-first CLI. Mutating recovery still requires an explicit
  operator confirmation that no live session owns the worktree (#3550).
- An opt-in, read-only probe checks the full self-waiver query using the
  default-branch workflow after a trusted collaborator comments
  `/idd-probe-token-scopes` on a pull request. It uses six read-only token
  scopes, including `issues: read` for `closingIssuesReferences`, and never
  checks out pull-request code, posts a waiver, or otherwise mutates repository
  state (#3720, #3735).
- Review activity snapshots surface Copilot review-body remarks as non-gating
  evidence, and `resume-claim-routing` adds `--assert` with the owner proof
  used by its routing decision (#3667, #3672).
- Before audit and publication, issue-authoring reviews completed roadmap,
  child, and orphan drafts. It can use a dedicated or user-global
  draft-review delegate, which receives a bounded JSON draft and evidence
  packet; the native reviewer remains available when no delegate is usable
  (#3599, #3600, #3625, #3631).
- Template-mirror onboarding requires a clean target and a retained
  checkpoint commit before substitution, so verification can compare the
  result with the actual pre-import state (#3571).
- The IDD workflow guide adds a host-capacity preflight for parallel workers
  and bounded, read-only critique guidance with a Claude Code recipe
  (#3677, #3713, #3714).

### Changed

- Recovery verifies that a new Copilot review request registered after the
  new HEAD commit before counting another recovery cycle. E1 triage can start
  while CI is pending; required checks still gate the watermark and merge
  (#3500, #3577).
- The PR authoring guide waits for GitHub's asynchronous
  `closingIssuesReferences` registration for PRs created within four hours
  before treating a missing closing link as a body defect (#3656).
- Review snapshots date advisory-bot thread edits after disposition using the
  same history evidence as merge readiness (#3655).
- CI-wait guidance warns that `--watch --required` may return immediately
  when no required checks are configured and directs agents to wait on all
  visible checks instead (#3673).
- CI guidance documents REST alternatives for the specific GraphQL reads
  observed hitting GitHub's secondary rate limit; it does not claim a
  universal REST fallback (#3560).
- Merge-readiness output now explains why an unconfigured required-check set
  deferred watermarking, names blocking runs, and gives the next step (#3670).
- Private-repository guidance explains why a self-waiver permission change
  can remain red until the updated workflow is on the target branch (#3722).
- Release tags must be signed annotated tags created by a maintainer
  for the exact version-bump pull request's merge commit (#3567).
- A failed `gh api` call while `discover-roadmap-graph` reads a descendant
  issue now reports its exit status, its signal and whether the process was
  killed: the error message ends with `[exit status: ...; signal: ...;
  killed: ...]` on a line of its own, and the error carries `status`,
  `signal` and `killed`. The call already made three attempts before the
  error surfaced, and retry, backoff and the not-found handling are
  unchanged; only the diagnosis was missing (#3682).

### Fixed

- `rerun-advisory-convergence` can reconcile an ordinary
  `rerun-budget-held` check only when a distinct later workflow run for the
  same check and HEAD has a verified passing result; ambiguous or stale
  evidence remains held (#3539).
- Worktree-cleanup guidance no longer mistakes tag-only detached submodule
  refs for unpushed commits (#3540).
- `discover-roadmap-graph` treats a task-list entry and a matching native
  sub-issue link for the same child as one membership, while still reporting
  other duplicate relationships (#3668).
- Merge execution passes recorded activation nonces through its final check,
  and F4's fast-forward command overrides `merge.autoStash` so Git cannot
  stash away a dirty-primary blocker (#3669, #3678).
- `advisory-convergence`, `advisory-wait-state`,
  `rerun-advisory-convergence`, `idd-merge-execute`, and
  `pre-merge-readiness` accept numeric-offset ISO 8601 `--now` values
  and normalize them to UTC (#3551).
- A failed fetch in the roadmap traversal's concurrent crawl now stops the
  other workers from starting new items, so an interrupted scan no longer
  keeps sending requests into a throttled API (#3598).
- The `idd-advisory-convergence-self-waiver` job now holds `actions: read`,
  in the dogfooded workflow and in its `idd-template/` copy. A private
  adopter repository reported that its `gh pr view --json statusCheckRollup`
  read failed with `Resource not accessible by integration` on every pull
  request that touched an allowlisted path, so the bootstrap waiver could
  not be posted.
  The likely cause is that this request also selects each check suite's
  workflow run, an Actions resource; it is not proven, because no A/B probe
  was run. Adopters who copied the workflow should add the scope to their
  own copy (#3683).
- A4's `autonomous_completion` criterion no longer fails ordinary
  configuration or data prose that uses the bare noun `key` or `token`, such
  as `Leave every other key alone.`; it reads the noun as ordinary vocabulary
  unless the surrounding text carries a security-status word, a dependency cue
  (need, wait, obtain, send, provide, missing, and the other inflected cues the
  rule lists), an external-actor word, or a forward requirement. The change
  only adds a pass: no text that passed before fails now. It is a shape rule
  that fails open, so a dependency worded with a cue the rule lacks (for
  example `Get a deploy key from ops.`) now passes where it failed before.
  `credential` handling, the other A4 criteria and the A4.5 checks are
  unchanged. The authoring audit keeps its own rules (it never passes
  structural evidence, so it never demotes) and simply inherits the new A4
  verdict (#3721).
- Markdown audit patterns for inline code spans and custom HTML block
  openers run in linear time on long input (#3707, #3712).
- `sync-docs` can safely re-apply generated output, while cache leases,
  Windows clone locks, claim handoffs, merge guards, and review watermarks
  handle the edge cases covered by this release (#3620, #3622, #3627, #3664,
  #3645, #3675, #3700, #3699, #3651, #3703, #3717).
- `idd-onboard --verify` detects schema drift against the pre-import Git
  baseline and allows intentionally held import entries to remain absent,
  while unheld missing targets still block verification (#3574, #3578).
- Before releasing its claim, F4 verifies that each issue in the merged
  pull request's closing set is closed; a failed state read or close keeps
  the claim held (#3650).

## [0.13.0] - 2026-09-27

Shared helper execution, authoring-time safety checks, and claim,
discover, review, and recovery hardening since the 0.12.2 cut.

### Added

- `critiqueLoop.deferByUrgency` adds an independent E4/E5
  "adopt-now urgency" defer trigger, active from round 1, alongside
  the existing round-count `deferAfterRounds` cutoff (#3222, #3306).
- A shared CLI runner and opt-in JSON error envelope now provide a
  consistent execution path for helper families including discover,
  claim, review, merge, marker, provider, and miscellaneous CLIs
  (#3432, #3442, #3446, #3483).
- Advisory-wait accepts a configured list of secondary advisory bots,
  while review settlement remains tied to recognized current-HEAD
  evidence (#3196, #3380, #3406, #3412, #3422).
- Onboarding can selectively hold import entries and verify held schema
  drift; verify-import-mirror checks whether a vendoring commit is a
  pure upstream mirror and preserves list nesting during reflow
  (#3224, #3225, #3417, #3455).
- Review tooling gains a Copilot review-wave/severity audit, and review
  triage gains the opt-in low/medium adopt-now urgency defer path
  (#3245, #3306).
- Authoring and audit tooling can run A4/A4.5 triage before publication,
  enforce a shared dependency grammar, enumerate set members, and
  reject malformed `Blocked by` declarations (#3383, #3431, #3474).
- Force-handoff and out-of-loop workflows gain explicit successor/release
  and authorization markers, while protocol helpers centralize PR-loop
  and IDD-comment classification (#3197, #3421, #3437, #3452).
- Audit tooling detects lite safety-gate drift and production exports
  covered only by their own test file (#3428, #3487).
- Delegated C1/E10 critique passes have an optional positive ISO 8601 wait
  ceiling, `critiqueLoop.subagentWaitCeiling`, defaulting to `PT20M` (#3546).
- `pre-merge-readiness` blocks a pull request whose closing references do not
  match its deliberate closing set (#3353).
- `resume-claim-routing` accepts `--format json`, ownership-provenance
  failures include evidence, and vendored-Node adopters can invoke the
  advisory-comment debounce helper (#3203, #3219, #3247).

### Changed

- Helper execution now has explicit package-manager and vendored-Node
  behavior, clearer unsupported-runtime failures, and bounded error
  output; the migration is covered by platform-aware helper tests
  (#3303, #3305, #3432, #3457, #3460, #3461).
- Advisory-wait settlement uses current-HEAD observation, recognized
  completion evidence, secondary-bot quiet-window details, and bounded
  recovery paths for the current CI state (#3200, #3220, #3404, #3422,
  #3490, #3491, #3515).
- Onboarding, lite instructions, issue-authoring, resume, review, merge,
  and CI documentation now describe the corresponding recovery and
  parity rules, including local-worktree recovery and the tool's own
  execution timeout (#3210, #3234, #3242, #3348, #3354, #3356, #3456,
  #3458, #3475, #3505, #3511, #3512, #3513, #3516, #3517).
- Safety evidence is more explicitly tied to trusted actors, unedited
  marker comments, current claims, and actual workflow/check identity;
  generated helper mirrors and lite bundles are checked for structural
  parity (#3333, #3355, #3363, #3365, #3367, #3369, #3370, #3397,
  #3403, #3428, #3438, #3440, #3447, #3518, #3519).
- D3.5 scripted rebase recovery now guards abbreviated todo commands
  and `rebase.updateRefs`, verifies rewritten messages, and records a
  hold before D4 if a stray close remains (#3555).
- Cleanup audit apply passes reuse one report snapshot and support a time
  budget; claim-lock acquisition avoids repeated Git subprocesses on
  concurrent Windows workers. Linked-issue trust configuration is also
  loaded once per resolution (#3499, #3530, #3464).
- Issue-authoring reuse checks include issues closed as not planned and
  rejected pull requests, and deferred review-fix follow-ups use the narrow
  auto-release path (#3377, #3451).
- Helper and adopter documentation now identify the `isRoadmap` and
  `suppressedCount` output fields, explain digest-comment exclusion
  accurately, distinguish source-only pnpm examples, correct resume routing,
  and document literal-brace placeholders (#3489, #3445, #3439, #3329,
  #3392, #3235).

### Fixed

- Claim, worktree, resume, and merge recovery now reject primary or
  detached-worktree collisions, stale or edited ownership evidence,
  unsafe claim-lock races, and incomplete F4 cleanup instead of
  silently continuing (#3206, #3358, #3371, #3375, #3376, #3395,
  #3396, #3401, #3411, #3444, #3469, #3471, #3502, #3509, #3514,
  #3523).
- Discover and roadmap audit now agree on dependency parsing, masking,
  parked-issue eligibility, roadmap identity, nested-roadmap state, and
  cross-repository references (#3357, #3362, #3378, #3379, #3393,
  #3399, #3413, #3415, #3423, #3524).
- Review and advisory gates now classify inline and thread-less findings,
  rate-limit and no-find notices, external primary bots, waiver
  membership, and rerun/refresh recovery without treating non-review
  activity as coverage (#3199, #3200, #3304, #3381, #3390, #3407,
  #3416, #3420, #3430, #3438, #3453, #3467, #3470, #3476, #3477,
  #3493, #3504, #3510, #3515, #3525).
- Authoring, suitability, viability, and audit checks now fail closed on
  empty child candidate files, unsupported dependency spellings,
  misleading security vocabulary, fixture-boundary false positives,
  and configured needs-decision semantics (#3198, #3305, #3349,
  #3384, #3424, #3487, #3498, #3528, #3529, #3544, #3548).
- Windows, GHES, generated-source, and documentation validation paths
  are more reliable, including CommonMark fence handling,
  generated-from banners, template-link audits, and CI timeout evidence
  (#3204, #3232, #3236, #3303, #3352, #3356, #3424, #3477, #3481).
- E10 now requires the critique pass after every fix and defines recovery if
  a session discovers that it skipped the pass (#3534).
- Discover skips issues parked during a provider outage, and roadmap claims
  post the required activation nonce (#3418, #3410).
- Onboarding confines policy-document writes to safe destinations and limits
  placeholder scans to imported files (#3408, #3389).
- Resume routing fails closed when linked pull-request lookup is unavailable;
  GitHub CLI status parsing and CI protection-read errors preserve the
  difference between unavailable evidence and a successful result (#3386,
  #3382, #3350).
- Lite submission runs validation before every push, while pre-merge guidance
  covers the closing-set gate and code-caused CI recovery route (#3414, #3409,
  #3385).
- Review handling keeps comments awaiting a maintainer decision active,
  recognizes configured primary-bot identities across REST and GraphQL,
  checks classifier wording against a real bot corpus, and removes the
  editable pull-request trigger from the advisory workflow (#3388, #3345,
  #3433, #3425).
- Marker identity encoding is collision-safe, helper keys avoid raw NUL bytes,
  and marker minimization accepts a leading `--` (#3387, #3359, #3360).
- Lite merge handoff releases the worker claim for a separate merge agent,
  B1 setup is exempt from the sibling-worktree guard, and F4 guidance handles
  removed working directories and dirty primary worktrees (#3366, #3364,
  #3202, #3201).

## [0.12.2] - 2026-09-22

Advisory-wait docs no longer read the Copilot-only window as the
whole non-Copilot merge wait.

### Fixed

- Advisory-wait instructions name the configured F2
  `secondaryQuietWindow` for `secondaryBotLogin` beside the
  Copilot-only window, so that window is not read as "F2 never
  waits for any non-Copilot bot." The quiet window still waits
  until elapsed time since the last substantive review, not until
  the secondary bot reviews HEAD. Helpers, schema, and distributed
  defaults are unchanged (#3179).

## [0.12.1] - 2026-09-22

Claim and worktree takeover fixes, review and marker-family
fixes, and instruction-precision patch since the 0.12.0 cut.

### Added

- `live-status-digest` gains a maintainer-gated repair path for
  duplicate live-status digest comments (#3158).

### Changed

- README banner and production metrics (3,000+ issues / 1,400+
  merged pull requests) (PR `#3123`).
- The Biome lint gate now fails on new warnings (#3124).
- Lite instruction files close remaining critique-loop mirroring
  gaps: resolve `critiqueLoop.delegate` during E10, and invoke the
  C2/C4 critique telemetry hook (#3129, #3127).
- Documentation precision across merge (F2/F3 dirty-HEAD
  `reset --hard` guard, F4 cwd-before-worktree-removal, cleanup
  evidence re-check before POST), work (WorkTrunk `-x` noop `cd`,
  preserve test exit status), claim (refuse new claims during
  context-pressure exit), resume (inherited-commit scope audit
  before sections W7/W8/FH), review-triage (paginate E4
  `userContentEdits`), CI (`gh api` jq argument boundaries), and
  issue-authoring (`|set|==1` self-anchor fast-path).

### Fixed

- Claim, worktree, and discover: skip live local worktrees during
  stale takeover, close unattended worktree takeover gaps, and
  require local ownership evidence before resume (#3141).
- Resume: route empty required-check sets through present-run CI
  (#3145).
- Discover: accept canonical issue-number flags across candidate
  helpers (#3143).
- Review: classify CodeRabbit already-reviewed acknowledgements,
  and count Copilot reviews rather than watermark posts for
  `deferAfterRounds` (#3146, #3162).
- Marker helpers: register `zero-accepted-path-a-gate` as
  operational, and scope authoring-marker supersede classification
  to (family, target identity) rather than family alone (issues
  `#3159`, `#3167`).
- `resolved-decision`: tolerate a hard-wrapped line break after
  the inline Maintainer-decision colon (#3165).
- `authoring-owner-provenance`: detect body edits via GraphQL
  `lastEditedAt` rather than REST `updatedAt`, so a
  hide-on-supersede minimize no longer fails a Stage 1 acquire as
  edited (issue `#3173`, PR `#3174`).
- Source-repo `token-cost` harvest reports unclosed phase-event
  windows (#3155).

## [0.12.0] - 2026-09-18

Discover A0-O human-input stop, critique-loop configuration and
telemetry harvest, onboarding policy recording, and claim-scope
hardening release.

### Added

- Discover A0-O trigger (d): an A1.5 human-input stop can now promote
  a named orphan into the Discover set without waiting for a later
  A0-T prompt (#3096).
- `claim-lock`'s cwd-vs-claim gate widens from C-phase-only to B2 and
  C5, so a worktree already on a different issue's branch is refused
  before work or PR-submit proceeds (#2950).
- `critiqueLoop.deferAfterRounds` becomes first-class configuration
  rather than a hardcoded recalibration, so a repository can set the
  Low-severity defer cutoff without a helper edit (#3046).
- `idd-onboard` records issue-mediated policy choices and warns when
  a remote helper profile omits `packageSpec` (#3021, #3052).
- Critique-loop telemetry harvest/report/aggregation pipeline, so an
  operator can collect C1 effectiveness data instead of only invoking
  the fire-and-forget hook (#3005).
- `audit-docs` extends the near-ceiling ratchet to per-file
  instruction-byte budgets, not only the global bundle (#3042).

### Changed

- Cursor CLI is registered on the `AGENTS.md` operator entry and the
  adopter onboarding path, without adding a `CURSOR.md` or Cursor-only
  skill mirrors (#3114, #3115).
- F2 `ciGate` bootstrap is documented as preload-first plus a one-off
  owner/maintainer merge, rather than generalizing the
  self-referential-bootstrap-auto waiver (#3116).
- Lite instruction files gain the ephemeral-npx form and close
  remaining lite/standard mirroring gaps (wake-up timeout, outage
  park, cold-start reconstruction) (#3054, #3058, #3068, #3083).
- pnpm configuration is tightened and `engines.pnpm` no longer leaks
  to package-manager consumers (#2974, #3053).
- This source repository dogfoods `critiqueLoop.telemetryHook`
  (#3003).
- Documentation precision across onboarding, helpers, policy
  constants, issue-authoring, discover, merge, CI, and APM lockfile
  re-import signals.

### Fixed

- Advisory-convergence: grant the self-waiver job the token scopes it
  needs, treat an active self-referential-bootstrap-auto waiver as
  fresh-review evidence, skip Copilot error reviews as evidence, and
  wait instead of crashing when a rerun is already running (issues
  `#2954`, `#3040`, `#3007`, `#3045`, `#3117`).
- Claim/lock/merge: correct the stale cwd-vs-claim phase-list
  comment, refuse claim-less F3 continuation, and finalize the
  claimed issue's own digest at F4 (#2953, #3051, #3088).
- `branch-conflict-state`: bound `git fetch`, disable credential
  prompts, keep tests off the live network, and run them on Windows
  CI (#2998, #2997, #3019).
- `gh-exec`: stop leaking `gh` stderr on handled failures, and honor
  `GH_HOST` for GHES in `ghText` (#3092, #3108).
- Review and submit: make D2's first publication push literal, carve
  AMD regular comments out of E1 Step 3, persist the
  zero-accepted-PATH-A gate, and verify E13 commit citations touch
  the cited files (#3091, #3095, #3098, #3097).
- Doctor, schemas, and CI: narrow the placeholder scanner, extend the
  branch-protection-unreadable remedy, canonicalize phase-graph node
  IDs, close `workflow_dispatch` trust gaps in post-merge-cleanup,
  and stop githooks branch-pattern glob expansion (issues `#3093`,
  `#3089`, `#3038`, `#3037`, `#3020`).
- Authoring, audit, and resume: gate auto-release on single-target
  scope, resolve spec-audit contract-authority overclaims, stop
  suitability Check 3 from incorrectly flagging validation prose, and
  close lite resume routing gaps (#3049, #3034, #3087, #3018).

## [0.11.0] - 2026-09-12

CI-check-identity spoofing closures, claim generated-token integrity,
and issue-authoring marker canonicalization release.

### Added

- `post-idd-marker` posts the issue-authoring skill's `authoring-owner`
  / `authoring-publication-intent` markers through the same reliable,
  byte-exact JSON path as every other operational marker, closing a
  bad hand-computed `body-sha256` and a non-canonical blank-line
  separator that left acquire markers permanently invisible to the
  hide-on-supersede sweep (#2931).
- `sweep-authoring-markers`: a single fetch-driven command performs
  the issue-authoring contract's mandatory hide-on-supersede sweep for
  `authoring-owner`/`authoring-publication-intent` markers, replacing
  an eight-step manual procedure (#2935).
- `claim-lock` gains a `--backfill-tokens` recovery route that
  reconstructs a missing generated-tokens record from an existing
  lock file for a claim made before the record feature existed
  (#2884).

### Changed

- Documentation precision across `AGENTS.md`, `idd-ci`, `idd-merge`,
  and `idd-advisory-convergence` guidance: a commitlint
  footer-misparse warning for bare `token:` commit-body lines, an
  execution-timeout-override extension to heavy local commands, the
  `#2547` secondary-bot decline path, the primary-worktree
  generated-tokens accumulation tradeoff, and a documented GHES
  `upload-artifact` version limitation (#2918, #2933, #2939, #2943,
  #2944).

### Fixed

- `acquireClaimLock` and the `instructions-only` helper-free fallback
  recipe both close the same torn-read false-collision class: a
  concurrent `--acquire` racing the same `claim-id` against an absent
  lock could misread a mid-write file as malformed and report a
  spurious collision (#2920, #2934).
- `claim-lock` serializes generated-tokens record writes so a
  concurrent backfill-then-write no longer clobbers a fresher
  activation nonce (#2922).
- `protocol-helpers` binds CI check identity to the producing
  workflow's file path, not only its display name, and
  `pre-merge-readiness` resolves a check-run's `workflowPath` via its
  check suite instead of trusting the run's own free-text
  `detailsUrl` -- closing two ways a same-repository, PR-controlled
  workflow could forge or mask `idd-advisory-convergence`'s own
  check-run instances (#2919, #2926).
- `pre-merge-readiness` gains trustworthy stale-self-waiver detection,
  and `advisory-convergence` binds an auto-waiver marker to the run
  that actually posted it rather than only checking the cited run's
  path/SHA/repository/event shape, closing a forgeable-marker gap
  (#2911, #2912).
- `protocol-helpers` recognizes a fourth CodeRabbit courtesy-ack
  closure shape as an exact literal match (#2927).
- `idd-critique-telemetry-hook` delivers stdin through a relay hop on
  native Windows, where a detached `cmd.exe` wrapper could not
  otherwise relay piped stdin to its child process, and stops
  orphaned processes on Windows using `taskkill` instead of a POSIX
  process-group signal (#2892, #2910).
- `discover-orphan-filter`'s `blocked_references_closed` orphan reason
  is renamed to `references_non_blocking`: the old name read as
  "currently blocked" even though it fires once every blocking/
  dependency reference is closed or exempt (an open parent epic), which
  was especially misleading for an entry also routed to
  `routed_to_human` for an unrelated sub-floor autopilot-suitability
  score (#2932).

## [0.10.0] - 2026-09-11

Structural-evidence precision, self-service advisory-convergence
waivers, and issue-authoring/token-cost maturation release.

### Added

- Structural-evidence signal (#2767): a shared helper recognizes
  acceptance-criteria-checklist, verification-command, and
  candidate-files structural evidence and demotes an otherwise-lexical
  Check 6/7 failure to `warn` in `suitability-triage`,
  `discover-viability-gate`, and `discover-orphan-filter`.
- Self-referential advisory-convergence bootstrap waiver (#2657): a
  new `idd-advisory-convergence-self-waiver` CI job auto-posts a
  scoped waiver -- via `external-check-waiver`'s new
  `--auto-bootstrap` posting mode and an optional run-id marker field
  -- specifically when a same-repository PR edits the checker's own
  trigger-file allowlist, breaking the deadlock where the checker
  can't validate a change to itself.
- Token-cost turn/tool-call percentile tracking end to end: extended
  schemas and types, per-stage harvest allocation, per-adapter
  aggregation, and percentile rendering in the report.
- Issue-authoring: an authoring-owner-provenance helper, a
  `--deadline-ms` sweep bound, a mechanical minimization-backlog
  count, coalesced same-owner heartbeats, and narrowed auto-release
  for defer-cutoff issues.
- Operational-marker hide policy: a shared hide-policy guard
  (`marker-helpers`), `post-idd-marker` hiding superseded
  review-ack/copilot-unavailable markers at post time, and generated
  claim tokens now persist to disk (`claim`, `claim-lite`) for later
  on-disk revalidation.
- `idd-review-triage` defers Low-severity findings after a
  configurable round-count cutoff; `idd-spec-audit` graduates from a
  repo-local, dogfood-only skill to a fully distributed bundle
  (mirrored the same way as `issue-authoring`).
- `idd-onboard` generates a `strip-untrusted-labels.yml` guard
  workflow from config, backed by a new
  `labels.untrustedLabelerLogins` schema field and an
  `idd-suggest-untrusted-labelers` full-history sweep helper.
- `idd-work` (B2.2) verifies an issue's cited example field/config
  names actually exist before implementation starts.
- `worktree-guard` gains an opt-in `refuseBaseBranchCommits`
  base-branch-commit refusal; `audit-docs` detects a near-ceiling
  `limitBytes` ratchet raise.
- `audit-authored-issue` verifies upstream-candidate pairing behind a
  new opt-in `upstreamEscalation.enabled` toggle;
  `discover-readiness-check` now blocks on a deferred follow-up's own
  `Refs` line.
- `critique-telemetry-hook` gains a resolve+invoke CLI helper wired to
  a new `critiqueLoop.telemetryHook` schema field.
- `verify-install-deps` hints at a missing corepack binary, and the
  GitHub provider port fetches `userContentEdits` editor identity for
  other checks to reuse.
- A new `issueAuthoring.journalIssue` policy field designates a
  durable repository-level location for a standalone authoring set's
  pre-create publication-intent record when no existing issue or
  anchor is available.
- `audit-authored-issue` gains a `roadmap-tracks-parse` check that
  flags a roadmap's `## Tracks` checkbox lines that don't actually
  resolve to a child-issue reference, instead of only checking that
  the heading exists.

### Changed

- Extensive instruction and documentation precision across
  `idd-workflow`, `idd-pre-merge`, `idd-pr-submit`, `idd-review-fix`,
  `idd-review-triage`, `idd-work`, `idd-ci`, `idd-suitability`,
  `idd-discover`, `idd-claim`, `idd-helper-scripts`, and
  `customization` guidance (the Grok critique brief's
  scope/checklist generalization, F2/F3 wording and retry-clause
  fixes, delegate consultation routing, WorkTrunk approval-hang
  documentation, the signed-commit-wrapper's PID/index-lock recovery
  hardening, and related docs-only work).
- pnpm bumped from v11 to v12 (corepack-pinned), with a new
  `engines.pnpm` safety net in `package.json`.
- Policy bundle files reorganized: `bundle-merge`, `bundle-review`,
  and the near-ceiling bundles split into core-plus-phase-specific
  parts to keep each bundle under its byte ceiling.
- `discover-viability-gate`'s collaborator-permission lookup is now
  cached and shared across issues in one pass, and
  `suitability-triage`'s either/or escape-hatch search short-circuits
  per acceptance-criteria item.

### Fixed

- Suitability-triage and structural-evidence Markdown scanning
  hardened against dozens of edge cases across acceptance-criteria
  checklists, HTML/Setext block boundaries, code-span and
  link-bracket masking, list-continuation tracking, and the Check 7
  either/or escape-hatch detector -- closing ten-plus review-round
  gaps each in `suitability-triage`, `triage-structural-evidence`,
  `markdown-code`, `discover-shared-file-overlap`,
  `discover-viability-gate`, and `discover-orphan-filter`.
- Advisory-convergence and `external-check-waiver` now fail closed on
  ambiguous or malformed auto-waiver/claim input, scope the trigger
  and template allowlists per adopter profile, bound
  self-referential bootstrap-auto lookups, and correctly
  restrict/clamp auto-bootstrap waiver reuse and expiry.
- `protocol-helpers` narrows CodeRabbit ack-closure detection
  (hedge/negation/epistemic-adverb exclusions, a cross-sentence gap
  closure, a third ack shape) and resolves a lone `CANCELLED` check
  run to pending instead of leaving it unresolved.
- `rerun-advisory-convergence` and the `idd-advisory-convergence`/
  `idd-advisory-convergence-comment` workflows no longer rerun a live
  run from a stale check-run row, call `success()` so a classifier
  failure can't silently skip a review, merge duplicate check-run
  IDs, and fix several rerun-eligibility and debounce edge cases
  (`pull_request_target` recognition, in-flight-run waits, stale-HEAD
  races).
- `idd-pr-submit`, `idd-review-fix`, and `idd-review-triage` fix
  several routing and disposition gaps: simplified CI-job guidance,
  corrected guard direction and trigger-flip sequencing, routed
  pending `REQUEST_NEEDED` through AW3-S, and anchored the E-phase
  scope fence to the actual B2 plan snapshot via `userContentEdits`
  instead of `updatedAt`.
- `provider-adapter-github` recognizes renamed files by their old
  path, sorts user-content edits ascending, fails closed on absent
  edit history, and keeps real GraphQL thread IDs.
- `marker-helpers` and `post-idd-marker` close a hide-policy
  `valueOf` leak, require a trusted poster before hiding markers,
  guard the hide step against HEAD drift, and never hide a comment
  newer than the one just posted.
- `idd-comment-minimization` hardens its workflow-run ownership check
  and simplifies the in-flight cleanup-run wait; `idd-onboard`
  validates the guard workflow's plan path and skips an unchanged
  guard-workflow write.
- `idd-claim` records generated tokens before posting the claim
  marker rather than after, closing a window where a crash mid-post
  could leave no on-disk evidence.
- `audit-authored-issue` no longer fails on Tracks references missing
  repository context and rejects duplicate upstream markers;
  `token-cost` schema descriptions and per-stage count types
  corrected.

## [0.9.0] - 2026-09-06

Suitability-triage precision, cross-platform test hardening, and
review/merge-pipeline reliability release.

### Added

- `idd-doctor` now warns (or, under `--strict`, errors) when a
  repository's branch protection is enforced only via GitHub Rulesets
  and the classic protection read genuinely 404s without
  `ciGate.trustEmptyProtectionReads` set — closing a blind spot where
  the F2/F3 merge gate could still fail on the first attempt despite a
  clean doctor report.
- Declaration-scoped `advisoryWait.providerOutage.terminalWindow`
  override that shortens the terminal-unavailability window only
  while a live provider-outage declaration is active, wired
  consistently into the CI-gate verdict, the F2 readiness check, and
  the active advisory-wait loop.
- `resolve-review-thread --claimless` mode, mirroring
  `pre-merge-readiness`'s flag, for operator-authorized reply-and-
  resolve on a PR with no closing issue references.
- `idd-pr-submit` mechanically derives the PR body's IDD impact
  checklist from the actual diff at submission and re-verifies it
  against the final HEAD immediately before merge, instead of trusting
  a checklist drafted once from memory.
- Issue-authoring: a `needs-decision` authoring-bucket marker
  (mirroring the existing `blocked-by-human` one) so downstream
  mechanical checks no longer need to re-derive the bucket from prose.

### Changed

- Extensive instruction and documentation precision across work,
  claim, pre-merge, advisory-wait, review-fix, review-snapshot,
  discover, and orchestration-delegation guidance (the B1/F4 path
  inside a host-isolated worktree, same-agent live-claim branch
  correction, third-party bot skip-review notices in F2
  review-currency, non-inheriting delegation for workers, REST-id-to-
  node-id conversion notes, and related docs-only work).

### Fixed

- Suitability-triage precision: Check 3 no longer flags a freestanding
  protocol-name mention, a `process.platform`-style code mention, or a
  "not a directive to `<verb>`" negation as a policy override; Check 7
  now accepts a substantive acceptance-criteria checklist without a
  trigger keyword and recognizes the grooming pass's inline
  `Maintainer decision (…, Groom hearing, …)` resolved-decision
  convention alongside the existing heading form.
- Cross-platform hardening across the test suite and build tooling for
  native Windows: `tsc`/`biome` bin resolution, null-device and
  PATH-stubbed `gh` CLI fixtures, POSIX-executable-bit and
  `chmodSync`-based fault-injection assumptions, `idd-roadmap-audit`
  git-path joins, the fake install command, `markdownlint-cli2`/
  `cspell` `node_modules/.bin` spawning, and per-platform config-path
  roots.
- Review and merge pipeline: review-triage now captures CodeRabbit's
  embedded findings; marker-helpers truncates fractional-second
  timestamps; the advisory-convergence-comment workflow debounces
  redundant rerun `--apply` calls; `audit-pr-cleanup`'s ack-only
  post-disposition carve-out now extends to F4; the ack-only
  classifier now checks for CodeRabbit's own closure-decision template
  instead of author and shape alone; and `idd-pr-submit` confirms
  Copilot's review actually landed before re-requesting it.
- `discover-shared-file-overlap` degrades quietly instead of erroring
  when the shared-file manifest is missing, and `audit-authored-issue`
  verifies the owner-marker/publication trail before treating an issue
  as fully published.

## [0.8.0] - 2026-09-04

Outage-resilience release: sustain the IDD loop while the Copilot
advisory review is rate-limited, plus orphan hardening that keeps
review quality sound without the primary advisory bot.

### Added

- Provider-health classification that distinguishes advisory-review
  and GitHub Actions service degradation from a real CI or review
  failure, so the loop can park, reroute, or wait instead of treating
  an outage as a code defect.
- Outage-scoped advisory relief declaration: a repository-level
  declaration that removes the per-pull-request waiver-authoring cost
  during a declared provider outage, without bypassing the
  per-pull-request terminal advisory-unavailable state.
- Outage-park: park and reroute work that is blocked only by an
  unavailable service, then resume when the service recovers.
- Local validation evidence that a session can record when GitHub
  Actions is unavailable, so merge-readiness is not solely hosted-CI
  dependent during an outage.
- Advisory-wait terminal state when a review request never registers,
  plus a configurable Copilot-review poll ceiling so a hung request
  cannot block forever.
- Opt-in secondary-bot quiet window before advisory convergence,
  later conditioned on whether that bot has already posted a genuine
  current-HEAD review, and handling for a secondary bot that declines
  to review.
- The advisory-convergence comment workflow also refreshes the
  required HEAD check when an IDD-originated regular PR comment
  lands, not only on inline review-thread replies.
- `critiqueLoop.delegate.mode` gains `on-success` and `never`,
  completing the answer to "when does the per-agent critique pass also
  run": always (`combined`), only on delegate failure (`fallback`, the
  unchanged default), only on delegate success (`on-success`), or not
  at all (`never`). `on-success` suits a reviewer whose non-zero exit
  means _findings exist_ rather than _the tool broke_. Under the two
  new values a failed delegate can leave C1 with no findings, so C1
  records a fail-closed hold instead of a clean zero-issues verdict.
  Both existing values keep their current name and meaning. A
  user-global delegate default can now be inherited, the critique
  lenses reach lite and configured-delegate passes, and lite helpers
  can read the effective critique-delegate resolution.
- Clone-scoped lock that serializes `git fetch`, `git worktree add`,
  and `git worktree remove` against a shared primary clone under
  concurrent sessions.
- Configured `developmentBranch` as a first-class branch-flow setting:
  onboarding, helpers, and workflows target that branch instead of
  hard-coding `main`.
- Provider-adapter contract and staged non-GitHub adoption docs as a
  foundation for future adapters (GitHub remains the only shipped
  provider), including a CODEOWNERS port for the adapter path.
- Discover: an explicit non-blocking reference form alongside
  `Blocked by`; milestone-scope ranking; a prose
  runtime/production-observation precondition filter; a
  machine-readable A4.5 triage-verdict skip for previously rejected
  candidates; autonomous close of high-confidence duplicates; and
  `--swarm-floor` readiness for "is any startable work left?".
- Structured onboarding hearing with a hear-propose-apply TTY flow,
  transcript apply, Linguist `generated=true` for imported instruction
  files, and a thinner default onboarding path.
- Issue-authoring now actually emits the `## Candidate files` section
  on roadmap-child drafts so Discover's shared-file overlap check has
  something to parse.

### Changed

- **BREAKING**: the distributed merge-policy default flips from
  `fully_autonomous_merge` to `human_merge`. An unrecorded merge policy
  and a fresh template `.github/idd/config.json` no longer grant F3
  merge authority to a worker session — both now stop at the F2.5
  handoff gate for a human maintainer. A repository that already
  recorded `fully_autonomous_merge` explicitly is unaffected.
  `idd-doctor` now warns when `fully_autonomous_merge` is recorded
  without `mergePolicyAck`.
- Context-ceiling budget raised from 126,000 to 196,000 bytes
  (`maxBundleLimitBytes` and the bundles sitting against the previous
  ceiling).
- GitHub Actions consumption cut for the shipped workflows, with an
  adopter billing-exposure note.
- Both advisory-wait waiver clocks are per-HEAD and restart on every
  push; waiting is only viable after review has converged on the
  current HEAD.
- Template apply is profile-conditional and no longer ships a literal
  helper-runtime profile value.
- D2 change-class scoping extended so a docs-only or generated-mirror
  change is classified before the heavier pre-push command set.
- `audit-pr-cleanup` can process multiple PRs in one invocation.
- Extensive instruction, policy-constants, helper-contract, and
  issue-authoring documentation precision: gist-feedback instruction
  gaps, WorkTrunk cwd-after-create diagnostic, grooming pass, hold-
  state and branch-state taxonomies, external-signal entry, F4
  `unclaimed-by` requirement, B3 retroactive-disclosure as a repair
  path, and related docs-only work.

### Fixed

- Advisory-convergence stops reruns that cannot change the verdict,
  treats bot check-run status as liveness-only, and refuses a waiver
  the gate cannot honor yet.
- Suitability-triage: trust-safety narrowing, autonomy-check
  broadening, policy-override handling, proximity gate, and
  outcome-signal inflections.
- Claim A5(e) branch-collision detection, marker-parsing residual
  cases, `post-idd-marker` post-write verification, CLI required-flag
  marking, and leading `--` stripping on custom flags.
- Discover viability-gate limited-scope / bare-topic false positives,
  and `Blocked by` references that wrap across a line.
- F4 cleanup reorder, post-merge duplicate-evidence skip, `idd-doctor`
  GHES-host support and toolchain-residue narrowing, and B1
  WorkTrunk cwd self-check after create.
- `pre-merge-readiness` resolves every policy gate from a trusted
  ref rather than the PR worktree's own possibly-edited config.
- Helper and template edge cases: split `--owner`/`--repo` on five
  scripts, template shell resolvers ignoring a full-path helper
  runtime, `workflow_dispatch` getting its own concurrency group, a
  B3 generated-from banner check, and a warning for self-regenerating
  follow-up chains.

## [0.7.0] - 2026-08-20

Issue-mediated onboarding bootstrap, orchestrator-delegation and
advisory-convergence hardening, and suitability-triage false-positive
closures release.

### Added

- Issue-mediated bootstrap: an alternate onboarding path that drafts a
  welcome issue after the bootstrap PR merges instead of requiring a
  live interactive hearing, with its own execution-mode tracking
  through Steps 1B/2/6, a Step 0 `gh` CLI prerequisite check, and a
  gated welcome-issue prompt that checks actual companion state before
  firing.
- `critiqueLoop.delegate`: an optional policy field letting a
  repository point the C1 self-review pass at a configured external
  command (for example a local CLI reviewer) instead of the hardcoded
  per-agent critique table, with a `fallback`/`combined` mode and
  validation against whitespace/unknown-key configs.
- `authoringLanguage` policy field: drafted issue and PR body prose
  follows a configured BCP-47 tag or the operator's live conversational
  language, applied consistently by issue-authoring and PR-submit.
- Prefix-aware review-reply identity stamp
  (`<!-- {markerPrefix}-review-reply -->`) for IDD-originated E6/E13
  replies, with helper injection and a shared recognizer, alongside
  the present-tense hybrid review-reply identity contract: unmarked
  human replies on human threads are presence-only, Copilot threads
  still need an IDD disposition, and the required
  `idd-advisory-convergence` job is not created by unmarked human
  review chatter.
- `advisory-convergence` verdicts carry structured `nextActions`
  diagnostics, printed on assert failure, and a disposition-aware
  review-ack marker.
- `suitability-triage --body-file`/`--stdin`: a local, offline dry-run
  mode that runs six of the seven A4.5 checks against a drafted issue's
  text before publication, without a live search index.
- `pre-merge-readiness --claimless` for PRs with no
  `closingIssuesReferences`: skips claim fetch/revalidation and reports
  the not-applicable/unclaimed ownership shape; combining the flag with
  `--claim-issue`/`--claim-id` is rejected, and a PR that still closes
  an issue fails closed.
- `ci-wait-policy` derives `--rerun-count` from `run_attempt` via a new
  `--run-id` input, and one evidence-gated extra rerun is allowed after
  the `rerun-once` budget is spent.
- `audit-docs` guards `bin/*.mjs` executable mode against drift, and
  `consistency`'s mirror guard supports an N-clause `engines.node`
  range.
- The shipped `idd-advisory-convergence.yml` workflow's CI runner is
  overridable via a `runner` input (`workflow_call`/`workflow_dispatch`)
  or the `CI_RUNNER_LABEL` repository variable, defaulting to
  `ubuntu-slim`.

### Changed

- Orchestrator fan-out delegation hardened: a delegation brief must
  state the delegate's sole-worker role explicitly when the delegate
  inherits the orchestrator's full conversation context (closing an
  observed context-inheritance confusion), and must carry the
  CI/advisory-wait wake-up-discipline topology-safety condition so a
  worker never assumes an unconfirmed background wait resumes its own
  turn. Claim approval also falls back to a live issue
  `author_association` of `OWNER`/`MEMBER` when the collaborator
  permission API returns 5xx, and the claim-lock helper documents the
  already-claimed-by-self takeover case.
- `advisory-convergence` honors `reviewPolicy` (`human-required`/
  `no-advisory` make the check `not_applicable`), no longer runs on
  `pull_request_review_comment` so ordinary human review chatter can't
  create or cancel the required check, requires full thread coverage
  of `itemCount`, validates the review-ack embedded timestamp and
  reroll eligibility, widens its GraphQL reviewer page, and
  `rerun-advisory-convergence --check-name` can override the check
  search.
- Suitability-triage hardening: excludes hyphenated-token matches from
  Check 7's subjective-approval patterns (`needs-decision`,
  `blocked-by-human`, and similar no longer self-trip the gate),
  closes several Check 3 negation-bypass and unsafe-directive-verb
  gaps, skips markdown-wrapped noun-clause gerunds and abbreviation
  periods inside the directive window, and masks Markdown code
  regions.
- `discover-roadmap-graph`'s dependency-negation detection closes
  several review-found gaps (a residual quadratic re-scan path,
  not-only negation generalization, negated keyword mentions
  incorrectly treated as edges) and no longer re-scans quadratically.
- `idd-doctor` governance reads honor GitHub Rulesets and
  `trustEmptyProtectionReads`, pin an explicit `--hostname` for the
  target repository (including GHES), and recognize a chained
  hook-manager setup as wired; `worktree-guard` detects CRLF-broken
  hooks without overclaiming active blocking for inert ones, and cuts
  common-path forks for a documented Windows-risk performance gain.
- F4 merge/cleanup hardened: worktree cleanup inspection and submodule
  ref checks are bounded and re-scoped to the target worktree,
  `audit-pr-cleanup` retries `--apply` internally until convergence
  with backoff and surfaces retry fields in its table output, and
  bundle-merge's byte-budget headroom was widened twice after a second
  ceiling breach.
- CLI/helper error handling hardened: shaped CLI errors print instead
  of a raw stack trace, `run-helper` streams subprocess stderr live via
  a temp file instead of a pipe, the ambiguous `--token` GitHub-auth
  flag was renamed to `--gh-token` (`--token` kept one release as a
  deprecated alias), and a declared flag's own alias is reserved before
  disambiguation so a pnpm-forwarded leading `--` is stripped correctly.
- `engines.node` bumped to `^22.23.2 || ^24.2.0 || >=26.0.0`: the 22.x
  floor moves to the 2026-07-29 emergency security release (fixes 11
  CVEs including the CVE-2026-56846/CVE-2026-56848 HTTP/2
  header-memory issues and the CVE-2026-58043 Permission Model
  over-grant), the previously-unbounded `>=24.2.0` tail is now capped
  below the already-end-of-life 25.x line, and a new `>=26.0.0` clause
  opens the new Current line (enters Active LTS 2026-10-28); the 24.x
  floor itself is unchanged (still feature-motivated by
  `import.meta.main`).
- Context-ceiling budget management: `bundle-review`'s `limitBytes` was
  raised from 120,000 to 126,000 (and `maxBundleLimitBytes` raised to
  match), the other seven bundles sitting in the 95%+ notice band were
  raised too, `bundle-discovery`'s own limit was widened after a second
  ceiling breach, and this source repository's own
  `idd-advisory-convergence` maintainer-waiver deadline was shortened
  to `PT9H` to fit its higher-concurrency dogfooding setup.
- Adopted the shared `@kurone-kito/markdownlint-config` and
  `@kurone-kito/cspell-config` packages as the lint/spell-check base,
  keeping `idd-template`'s own cspell config self-contained.
- Extensive onboarding and customization-doc precision fixes: hook-
  manager/`shellEmulator` coexistence gaps closed, resync
  baseline-diff correctness improved (token-filter binding, forward
  rather than reverse tree comparison, dropped an unreliable
  content-match fallback), `blockedOverwrites` qualified for a
  `--force` import, `GH_TOKEN`/`GH_ENTERPRISE_TOKEN` scoped correctly
  across `gh auth`/`gh api` call sites (including CI), and the
  Corepack/pnpm-version notes made version-agnostic.
- Review-triage, advisory-wait, and resume protocol docs tightened:
  review-ack trust gating and its Clause 1 escape-hatch role
  clarified, the AMD marker's inconclusive-routing scope narrowed, the
  operator-present release path's cold-recovery, pause-evidence, and
  no-later-activity handling closed several review-found gaps, and
  hold-release/digest wording plus needs-decision claim-release
  routing were generalized.
- Misc docs: the lite phase map gained its shipped E1-E3 row, the
  commit-signing note realigned with the tiered SSH fallback and its
  actual blocking condition (a non-default outcome, including
  `--no-gpg-sign`, must now be recorded like other material progress),
  `policy-constants`' token range aligned with the real 126,000-byte
  bundle limit, shipped workflow run steps pinned to bash, and small
  precision fixes across `docs/idd-comment-minimization.md`,
  permissions (`per_page` default is 30, not page), the bundle-review
  split-feasibility investigation, and repo dev-experience defaults
  (`.gitattributes`, VS Code settings).

### Fixed

- 32 of the 41 `bin/*.mjs` CLI entry-point scripts were tracked in git
  as non-executable (`100644`) despite their `#!/usr/bin/env node`
  shebang and `package.json` `bin` listing, which could break
  `npx idd-*` resolution for a package manager that trusts the
  execute bit over the shebang; all are now tracked executable.
- `pre-merge-readiness` requires an exact selector for a convergence
  waiver, gates `coveredByWaiver` on both `waivers.mode` and a fresh
  rerun against the deadline/terminal precondition, and corrects its
  waiver-freshness wording.
- `protocol-helpers` scopes rejection-confirmed recognition to actual
  threads, anchors an edited rejection marker by activity, keeps a
  waiver valid after a one-hop claim takeover, and honors bot-suffix
  and reopened-thread cases for skip-review markers.
- `resume-claim-routing` tightens the forced-handoff evidence contract,
  stops misattributing forced-handoff evidence, and fails closed
  (`disputed`/`stop`) on a cold-recovery activation-nonce collision
  when 2+ trusted nonce markers exist for the active claim and no
  local nonce is held.
- `merge-execute` treats BLOCKED discarded check siblings as a gate and
  fails closed on garbled ack-only evidence; `post-merge-cleanup` adds
  a status-aware duplicate-evidence guard.
- Review-reply markers: a valid stamp is found after a lookalike, and
  hyphen-extended stamps are rejected.
- `external-check-waiver` trims actor candidates and fixes an
  empty-string `--actor` fallback; `helper-runtime-manifest` never
  coerces a non-string version and scopes its `--package-spec`/build-
  command help text accurately.
- `idd-advisory-convergence`'s poll loop uses a wall-clock deadline and
  stops re-checking past it.
- `merged-pr-feedback-sweep` flags `COMMENTED`-state review findings
  outside the diff, closing a detection gap; `resolve-review-thread`
  tolerates a missing `--body` in dry-run; `roadmap-audit` no longer
  blocks A1.5 on a closed-descendant cycle.

## [0.6.0] - 2026-08-07

Markdown-code tokenizer hardening, advisory-convergence claimless
waivers, and schema-documentation completeness release.

### Added

- `idd-advisory-convergence.yml`'s CI runner made overridable via a
  `CI_RUNNER_LABEL` repository variable, and the `post-merge-cleanup.yml`
  workflow mirrored into `idd-template/`.
- Claimless external-check-waiver support: a claim-id `none` sentinel
  recognized by the protocol helpers plus an authoring-CLI
  `--claimless` flag, and an opt-in advisory-convergence applicability
  exemption for bot-authored PRs with no claim history.
- `--from-pr` live head-SHA derivation added to the `post-idd-marker`
  helper for advisory marker types.
- The pre-merge gate now hints at the missing-disposition phrase and a
  stale-watermark case when it blocks.

### Changed

- Markdown-code fence/list/HTML-block-boundary tracking hardened
  across a series of edge cases — nested container boundaries, opaque
  fence state, an inline code span's enclosing-block context across
  raw-text HTML elements and spaced thematic breaks, list-content
  indentation inside block boundaries, multiple candidate enclosing
  HTML block types, a fence opener under wide list padding, code
  spans stopping inside an open HTML block, and opened-tag matching
  when closing a raw-text block. Suitability-triage's Check 3
  code-region masking depends on this shared tokenizer.
- Suitability-triage hardening: masks Markdown code regions in Check
  3, requires the PR to reference the candidate issue, and surfaces
  existing A4.5 rejection comments instead of missing them.
- Schema documentation completeness: per-property descriptions added
  across the compact-contract, pre-merge-readiness, and
  advisory/discovery-evidence published schemas, with a new test
  enforcing that invariant repo-wide; a missing
  `activation-nonce-mismatch` enum value added to
  `pre-merge-readiness`'s `claim.reason`.
- Onboarding hardening: package-manager/ephemeral-npx CI and
  `allowBuilds` guidance completed, a hook-manager/`shellEmulator`
  coexistence warning added, runtime-native issue-authoring paths
  honored, doc-lint config shipped with the imported template, and a
  recommendation to disable the ruleset's up-to-date-head requirement
  for adopters who hit it.
- `idd-doctor` fixes: granted GitHub API read scopes and `GH_TOKEN` in
  CI, matches the hyphenated `copilot-advisory` literal, and scopes
  its cleanup-backlog scan to IDD branches only.
- `protocol-helpers` fixes: gates the `reviewDecision` `APPROVED`
  bypass on data instead of trusting the label alone, and recognizes a
  third Codex usage-limit notice trailer wording.
- Misc docs: literal `npx` invocation forms shown per manifest-key, a
  recommendation to prefer Codex reviewer subagents, a warning against
  advisory job-name overrides, and a corrected `ubuntu-slim` ownership
  claim.

### Fixed

- `rerun-advisory-convergence` recovers a stuck rollup when a live
  review already covers HEAD.
- `advisory-convergence` detects suppressed Copilot review findings.
- `supersession-detection` requires an actual closing keyword next to
  a PR reference, not just a bare reference, before treating it as a
  superseding PR.

## [0.5.0] - 2026-08-02

Weak-model "lite" profile, 128k context-budget ceiling, and
advisory-convergence hardening release.

### Added

- Weak-model "lite" instruction profile: a condensed, opt-in
  instruction set spanning claim, work, PR-submit, review-snapshot,
  review-fix, pre-merge, and merge-handoff, with helper-first
  resume/stall guidance and documented model-capability tiers guiding
  when to opt in.
- A 128k-context-derived absolute ceiling on instruction-bundle
  budgets, with a repository-wide diet pass across the overview,
  discover/claim/work/merge, and review-path bundles (`idd-template`
  copies included) to fit under it.
- Advisory-convergence hardening: promoted to a required-check CI
  workflow backed by a policy-engine helper, a bounded same-HEAD
  reroll to converge all-rejected reviews, a Copilot stall-recovery
  state contract with bounded stale-request recovery, terminal
  Copilot-unavailability routed into the merge gate, and a
  maintainer-waiver backstop policy field.
- New evidence/recovery helpers: `ci-wait-state` (a D-phase CI-poll
  snapshot), `rerun-advisory-convergence` (a read-only rerun plan
  plus an `--apply` sequential mode), and `audit-authored-issue` (a
  drafted-issue-body linter wired into the issue-authoring skill).
- Claim-protocol hardening: activation-nonce collision detection at
  claim and merge gates, a worktree-local lock file guarding
  same-machine collisions, and orchestrator delegation as a third
  activation path.
- Discovery upgrades: `--with-claim-state` and desync-band CLI
  options for the orphan filter, a heartbeat-overdue diagnostic, a
  high-confidence duplicate tier in A4.5, `discover.legacyRoots` for
  retro-labeled A1 roots, and an A0-O trigger for the zero-roadmap
  case.
- Issue-authoring skill hardening: broadened prose-only dependency
  detection across more reference shapes, a just-discovered-duplicate
  pre-publish scan, an executability-gate recommendation for code
  spec-units, and collapse of the release step to a single approval.
- An OKF (Open Knowledge Format) frontmatter profile for docs pages
  with an audit guard, plus a generated docs-index table built from
  that frontmatter.
- Onboarding automation waves 2-3: manifest-driven fetch/copy of
  distributed files, and a `--verify` post-import check mode for the
  `idd-onboard` CLI.
- `labels.*` adopter configurability completed with a migration
  guide.
- OpenCode and Antigravity CLI recognized as shared `agents.md`
  runtimes alongside the existing agent integrations.
- A shared `node:util` `parseArgs` wrapper adopted across the helper
  CLI bundle, and a curated Claude Code permission allow/deny
  baseline shipped for adopters.
- New repository guards: an `audit-docs` check that resolves every
  relative markdown link (and `#fragment`, against GitHub's own
  heading-slug algorithm) under the docs and instruction corpus, and
  a workflow-hardening pass across `.github/workflows/` (Node-floor
  guard parity, a forkable-PR label-strip trigger fix, and quoted
  `env:` routing for numeric `workflow_dispatch` inputs) with its
  `idd-template/` mirrors kept in sync.

### Changed

- `README.md` / `README.ja.md` restructured as a benefit-led landing
  page, with a refreshed production-evidence section.
- CI check-run classification hardened: same-name instances are
  deduplicated, same-name checks from different producers are no
  longer conflated, and failure-family states are ranked above a
  stale `SUCCESS` in tie-breaks.
- Pre-merge/merge gate refinements: a branch-currency
  (up-to-date-head) gate, a broadened F2 own-agent-comment carve-out,
  and a retry path for solo-CODEOWNER merge deadlocks.
- Helper internals consolidated onto `node:` builtins
  (`import.meta.main` / `dirname` / `filename` and friends), a
  default `gh` subprocess timeout routed through the shared
  `gh-exec` module, and a fix for a template marker-prefix leak into
  helper output.
- `engines.node`'s `>=24` branch narrowed to `>=24.2.0` (Node 24.0.0
  and 24.1.0 lacked `import.meta.main`, which several helpers now
  rely on); the `^22.22.2` floor is unchanged.
- An auto-labeler guard recipe documented for adopters, and pinned
  `packageSpec` support added for npx-based helper invocation text.
- Dependency bumps: TypeScript 7.0.2, pnpm v11, `actions/setup-node`,
  `actions/stale`.

### Removed

- `skills/issue-authoring/agents/openai.yaml` is no longer part of the
  distributed issue-authoring skill bundle: the file, its references in
  `audit/sync-manifest.json`, and its mentions in `ONBOARDING.md`,
  `README.md`, and the onboarding verification checklist have all been
  removed. No repository doc named a consumer runtime for its
  `$issue-authoring` macro syntax, and it had gone untouched since the
  skill's scaffold commit. Adopters who already installed a copy of this
  file may remove it manually; it is safe to delete.

### Fixed

- Claim/discovery race fixes: A0-T fast-fails on an already-claimed
  target instead of falling back to Discover, code-quoted
  autopilot-suitability markers are masked from detection, and
  concurrent-selection desync tokens are now per-session-unique. A
  same-second claim race could livelock an issue forever (the losing
  session never released, and resume-routing checked the competing
  claim before staleness); staleness is now evaluated first, so the
  24h stale-takeover path clears the dispute.
- Merge-gate correctness: a required check backed by a source-pinned
  (`app_id`/`integration_id`) ruleset entry — reachable through
  GitHub's own suggested-check picker — was unconditionally
  downgraded to `unknown`, permanently livelocking merge even with CI
  green; a new opt-in `ciGate.trustSourcePinnedRequiredChecks` policy
  knob lets an operator who has verified the producer trust it. A
  configured `advisoryWait.primaryBotLogin` could be silently counted
  as a human/CODEOWNER approval in the reviewer-approval gate — a
  fail-open on a check meant to require a human — because only
  `advisoryBotLogins` was excluded, not the primary bot too.
- Advisory-convergence correctness: fails closed on IDD-shaped PRs
  with broken claim linkage and tightened reviewer identity, and
  requires claim-evidence input fields before proceeding.
- gh-API robustness: fails closed on a masked 404 from
  protection/ruleset reads, repairs multi-page `gh` output parsing
  in three helpers, and applies a shared subprocess timeout to every
  `gh` call.
- Review-triage fixes: loosened and shape-gated the Codex
  usage-limit/notice detector, added a resolved-thread duplicate
  pre-check, and gated PATH A bot-finding acceptance on evidence and
  commenter permission.
- The F4 cleanup-evidence marker was forgeable (any commenter could
  pre-post one to suppress the genuine evidence and plant forged
  counts); `idd-doctor` and `idd-merge.instructions.md` now scope
  marker consumption to trusted authors, matching every other IDD
  operational marker.
- Lite-profile fixes from post-merge review triage: activation-nonce
  recheck restored in work/review-fix lite files, E3-empty routing
  corrected, and fail-closed recovery bounds and A5 pre-checks
  restored.
- `.gitignore` re-includes `.claude/agents/` and `.claude/commands/`.

## [0.4.0] - 2026-07-04

TypeScript helper toolchain, autopilot-discovery, and merge-gate
hardening release. From this release on, the cadence is
milestone-based: a release is cut after each merged roadmap.

### Added

- TypeScript helper toolchain: every helper script now builds from a
  typed `.mts` source into a committed, generated `.mjs` artifact
  (`pnpm run build`), with a `build:check` drift gate, schema-to-type
  reconciliation tests, type-suppression budget guards, an
  auto-maintained `.gitattributes` generated block, and generated-from
  banners on generated instruction files; the test suite moved to
  typed `.mts` as well (run natively, never emitted).
- Write-side merge-flow helpers that render and post the canonical
  bodies through the reliable JSON path: `idd-merge-execute` (F3 gate
  plus merge commit bound to the validated head), `post-idd-marker`
  (claim/unclaim/watermark/baseline/advisory markers, including a
  one-step watermark derived from the live snapshot and pinned to the
  E1 head), `resolve-review-thread` (E13 reply-and-resolve),
  `idd-roadmap-audit-execute` (A1.5 completion audit and close), and
  auto-disposition helpers for advisory non-review notices and the
  CodeRabbit summary walkthrough.
- Autopilot discovery upgrades: a cross-roadmap ranked-union mode with
  opt-in claim-state, readiness, and startable annotations on
  `discover-roadmap-graph`; a mechanical A5 fresh-claim gate; a B2
  supersession re-check before implementation; an A0-O orphan fallback
  on A4 viability/claim exhaustion; and softer selection controls —
  author-recorded effort hints, concurrent-selection desync,
  high-contention shared-file overlap advisories, and a
  `--swarm-floor` eligibility sweep.
- Advisory review generalization: the advisory-wait protocol now names
  a configurable primary advisory bot, can request a secondary
  advisory bot once per head, carries non-review-notice dispositions
  across head changes, and surfaces the `ack-only-post-disposition`
  override signal in the merge gate.
- New repository guards: `idd-doctor` warnings for config-to-prose
  policy drift, an inert worktree guard, main drifting far from the
  latest release tag, and node_modules/lockfile version drift; a
  scheduled fresh-install typecheck workflow; a CI workflow hygiene
  pass (job timeouts, stale concurrency); an install-deps
  verify-and-retry wrapper for under-installed worktrees; and a CI
  strip of CodeRabbit-applied reserved IDD labels.
- Adopter label configurability: the `labels.*` policy namespace with
  helper support and instruction references.
- Onboarding automation wave 1: the `idd-onboard`
  placeholder-substitution CLI with `--dry-run`, site-aware JSON
  escaping, and fail-closed apply.
- Smaller evidence helpers: `branch-name` (canonical issue branch
  slug), `emit-marker` (per-cycle marker bodies), and
  `merged-pr-feedback-sweep` (read-only post-merge feedback detector).

### Changed

- Instruction-set hardening across the phase files: a D1 no-op-rebase
  skip and detached-HEAD recovery, watermark-after-CI ordering with
  refreshes after dispositions, a copy-paste-safe F3 head-SHA gate
  checklist, a CI/advisory wake-up discipline, the
  one-issue-per-session operating model with F4/F5 as the safe exit
  boundary, E9 fix-side convergence rules, an ask-first gate for
  dependency and CI-workflow changes, and a strict-resume versus
  lenient-merge forced-handoff split.
- Documentation footprint governance: bundle byte budgets are
  de-hardcoded and guarded against the sync manifest, with recovered
  headroom on the review and work bundles.
- `pre-merge-readiness` now emits a ready/blockers rollup, requires
  `waiverEvidence`, and records `trustedMarkerActors` provenance.
- `discover-roadmap-graph` traversal parallelizes its I/O and narrows
  `--all-roadmaps` root discovery with server-side search.
- Helper internals consolidated: shared `gh-exec` / config-loader
  modules, marker helpers carved out of `protocol-helpers`, CLI bodies
  guarded behind `isCliExecution()` so imports are side-effect free,
  and the test suites consolidated onto a shared typed test-utility
  module.
- Issue-authoring skill hardening: codebase-fidelity pre-publish
  guards with a deliberate-divergence check, a required
  autopilot-suitability footer in the draft schemas, `Blocked by`
  encoding on finalize-track siblings, and close-not-delete draft
  recovery.

### Fixed

- Merge-gate correctness: resolved AMD-rejection threads and
  out-of-snapshot threads are recognized, disposition markers pair 1:1
  with items, trusted-actor dispositions satisfy the
  unreplied-comments gate, write-side helpers honor forced handoff,
  `fully_autonomous_merge` reaches its handoff step without an active
  claim, and asynchronous mergeability is classified as computing
  rather than a terminal unknown.
- Claim-phase races: A5 same-second tie-break and refs/heads
  normalization, an A0-T race loss stops instead of silently falling
  back to Discover, forced-handoff evidence must be PR-scoped for
  PR-backed claims, and competing-claim searches baseline on the
  original claim.
- Discovery and triage read the right signals: gh lookup errors fail
  closed instead of masquerading as missing issues, code-quoted marker
  and reference text is ignored, every same-line blocked-by reference
  is captured, authoring labels match case-insensitively, the
  protocol-mandated `Refs` provenance breadcrumbs from closed leaves
  are no longer misclassified as blocking cycles, and
  suitability-triage pattern-matching precision was tightened twice.
- An `idd-doctor` robustness cluster (workshop back-link scanning,
  CRLF/null-safe worktree parsing, overview-table resolution,
  suitability-floor contradiction checks) and assorted helper
  hardening (fail-closed forced-handoff authorization, allowed gh
  HTTP statuses yielding empty results, waiver-marker matching and
  consume-side gating).

## [0.3.0] - 2026-06-11

Structural ack-only review-currency evidence release.

### Added

- Structural classification of post-disposition advisory-bot
  acknowledgements in the helper evidence layer: the activity snapshot
  and `pre-merge-readiness` emit `ackOnly` (configured bots, trust
  source, per-item list) and `effective` activity values, and the
  review-currency comparison proceeds with reason
  `ack-only-post-disposition` when the only newer activity is that
  evidence. The semantic residual stays with the agent, and the
  disposition-evidence and unreplied-comment gates are unchanged.
- Optional `advisoryBotLogins` policy field
  (`schemas/policy.schema.json`) plus the
  `--advisory-bot-logins` flag / `IDD_ADVISORY_BOT_LOGINS` environment
  ladder for `review-activity-snapshot` and `pre-merge-readiness`;
  absence keeps the classification disabled (fail-closed).
- Structural ack-only carve-out paragraphs in the F2 review-currency
  bullet, the F3 final-fetch list, and the advisory courtesy-ack
  convergence section of the distributed instructions.

### Changed

- `schemas/pre-merge-readiness.schema.json` now requires the `ackOnly`
  and `effective` evidence under `reviewCurrency.live`; validating
  output from older helper copies against the published schema fails
  until the helpers are re-synced.

## [0.2.0] - 2026-06-07

Worktree-guard enforcement release.

### Added

- Opt-in mechanical enforcement of the B1 sibling-worktree contract:
  `idd-doctor --strict` CI gate plus a `core.hooksPath`-based
  pre-commit guard, with adopter opt-in (`worktreeGuard.enabled`) and
  dogfooding enabled in this repository.
- Stale-import detector in `idd-doctor` that warns when imported
  instruction files lack the current worktree-hardening sections.
- `iddVersion` bump rule documented in
  [Customizing IDD](docs/customization.md#template-version-and-staleness).
- `scripts/branch-conflict-state.mjs` read-only branch conflict and
  synchronization state classifier for D/E/F routing.
- `scripts/external-check-waiver.mjs` maintainer dry-run/apply facade
  for canonical external-check waiver comments.

### Changed

- `iddVersion` bumped from `0.1.0` to `0.2.0` across the shipped and
  template policy configs.

## [0.1.0] - 2026-05-07

Initial release of the distributed IDD workflow template
(retroactive entry).

### Added

- The portable `idd-template/` package: phase instruction files
  (Discover → Claim → Work → PR → Review → Merge), policy schema,
  onboarding guide, and review-policy profiles.
- Optional helper scripts for evidence collection (claim routing,
  review snapshots, advisory wait, pre-merge readiness, cleanup).
- The issue-authoring skill bundle and workflow documentation.

This entry is a retroactive summary of the template at the start of
versioning, added later. It is not the original loop. That loop landed
in the [initial pull request](https://github.com/kurone-kito/idd-skill/pull/2),
which added the phase instruction files and no helper runtime.

[0.2.0]: https://github.com/kurone-kito/idd-skill/releases/tag/v0.2.0
[0.1.0]: https://github.com/kurone-kito/idd-skill/commit/f90a198f1750d674b9df452c35439806fb835dcd
