import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { extractHeadingSlugs } from '../src/scripts/markdown-link-audit.mts';
import { fixtureEnv } from './test-utils.mts';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI = join(REPO_ROOT, 'scripts/repository-instruction-audit.mjs');
const AUDIT_DOCS = join(REPO_ROOT, 'scripts/audit-docs.mjs');

const specificity = [
  '## Specificity target',
  '### Three specificity bands',
  '**Under-specified** **Target** **Over-specified**',
  'frontier cloud model class middle-tier cloud model class lightweight local or compact cloud model class',
  '"ready and stable for a middle-tier model," not "maximally detailed."',
  '## Dependency minimization',
  'true correctness, availability, or ordering constraint; roadmap task-list entries; artificial serial chain; artificial sibling issues only to widen parallel execution; justify each dependency edge; natural cohesion.',
  '## Nested roadmap nodes',
  'coordination boundary, active child list, or multi-session handoff; roadmap node, not a normal execution candidate; parent roadmap task list; links the active child work it coordinates; normal A3/A4/A5 execution work; true execution dependencies or sequential roadmap dependencies; closed intermediate roadmaps with hidden open descendants.',
  '## Human-dependency isolation',
  'Treat unresolved human dependency as a side effect. **Front-load** human-dependent work. **Back-load** human-dependent work. maintainer-only action. unavailable system becomes usable again. Route unresolved choices to `needs-decision`. `blocked-by-human`. `deferred`. approval-needed hold. it is not yet `ready`. protect autonomous completion and clear verification. **Interactive choice.** The session asks in one turn, covering every such choice in the current set.',
  '## Hidden human-dependency validation',
  'routing aid, not a rigid wording linter; credentials, external access, hardware, or infrastructure; `blocked-by-human`; product, policy, or design decision; `needs-decision`; subjective human approval; objective verification; optional review or publication judgment; roadmap narrative; approval-needed hold; dependency marker; true start blockers; post-implementation code review, merge approval, or publication choice.',
  'each nested roadmap node is linked from the parent roadmap task list and links its own active child work; each nested roadmap remains identifiable as a coordination/audit node instead of a normal execution candidate; used only for true sequential dependencies, never to group nested roadmap children.',
  'acceptance criteria are locally verifiable; any dependency marker is resolvable, intentionally chosen, and the issue can be claimed independently without absorbing sibling work.',
].join('\n');

const agentSharedHeadings = [
  '## Minimum requirements',
  '## Project standards',
  '## Key workflow rules',
  '## For IDD work',
];

const discoverSection = [
  '## A3.5 — Apply issue-author approval gate',
  'approval-needed fallback bucket; skipIssueAuthorApprovalGate; maintainerApprovalActorPolicy; owners-and-maintainers-only; all-write-permission-actors; visible approval comment; IDD ready; bare organization `MEMBER` association; stop before A5; do not auto-claim from the fallback bucket.',
  '## A4 — Gate, then pick',
].join('\n');
const claimSection = [
  '**(a) Issue-author approval gate**',
  'stop without claiming; bare organization `MEMBER` association',
  '**(b) Assignee and project status**',
].join('\n');

const issueAuthorPolicySection = [
  '## Non-Configurable Safety Invariants',
  'Claim revalidation still runs before every mutating side effect. Marker-shaped comments from untrusted authors never gain authority. Forced handoff remains human-gated only. Approval-needed fallback issues remain a stop condition for unattended discovery.',
  'These rules are fixed gates, not policy knobs. Claim revalidation gate. Marker trust / authority. Forced handoff initiator. Approval-needed fallback.',
  '## Helper Runtime Profile',
  '## Forced Handoff Defaults',
].join('\n');

const onboarding = [
  'ONBOARDING entry files: `CLAUDE.md`, `AGENTS.md`, and `GEMINI.md`.',
  'The operator explicitly opts out of adding new files when requested.',
  'If `.github/copilot-instructions.md` existed before onboarding, update it.',
  'docs/onboarding/placeholders.md docs/onboarding/policy-decisions.md docs/onboarding/agent-entry-and-verification.md',
  'all seven placeholders: `{{TRUSTED_MARKER_ACTOR}}`',
  'perform a global replacement for: `{{TRUSTED_MARKER_ACTOR}}`',
  'critique-loop profile (distributed defaults, or a documented repository override)',
  'claim-timing defaults (`claim-stale-age` and `claim-heartbeat-interval`)',
  'CI wait policy defaults (`ciWait.runningTimeout`, `ciWait.generationTimeout`, `ciWait.rerunPolicy`)',
  'issue-author approval gate (`enabled-by-default` by default, or explicit config opt-out via `skipIssueAuthorApprovalGate: true`)',
  'critique-loop profile, credential scope, claim-timing defaults, CI wait policy defaults, issue-author approval gate, maintainer approval actor policy, issue-authoring companion status, helper runtime profile, IDD label names, the up-to-date-head ruleset check, and bootstrap execution mode.',
  'review-thread resolution policy and critique-loop profile are recorded.',
  'selected CI wait policy values, merge policy, credential scope, claim timing values, issue-author approval gate decision,',
  '`.github/instructions/idd-overview-core.instructions.md` keeps',
  'helper runtime profile (`instructions-only` by default, or an evidence-based helper profile recommendation that still requires explicit operator confirmation)',
  'issue-authoring companion status and selected native destination',
  '## CLI-assisted onboarding',
  'Use --import with the shared idd-template-core-files generated block.',
  '<!-- audit:generated id=idd-template-core-files -->',
  'docs/onboarding/agent-entry-and-verification.md docs/onboarding/placeholders.md docs/onboarding/policy-decisions.md',
  '<!-- /audit:generated -->',
  '<!-- audit:generated id=issue-authoring-companion-files -->',
  'skills/issue-authoring/SKILL.md skills/issue-authoring/references/contract.md skills/issue-authoring/references/draft-patterns.md skills/issue-authoring/references/workflow-boundary.md',
  '<!-- /audit:generated -->',
  '<!-- audit:generated id=idd-spec-audit-companion-files -->',
  'skills/idd-spec-audit/SKILL.md skills/idd-spec-audit/references/report-template.md',
  '<!-- /audit:generated -->',
].join('\n');

const configurationDocs = [
  '2. `npx` when available; 3. `true` when unavailable or not relevant',
  '(2) use bare `npx <tool>` when `npx` is available; (3) replace with `true` when `npx` is unavailable or the check is not relevant to the project.',
  'or the check is not relevant to the project.',
  'Auto-propose helper support only when repository evidence shows a real package-manager or Node.js helper path, keep operator confirmation explicit, prefer `package-manager` when supported package-manager evidence exists, and otherwise prefer `vendored-node` before `ephemeral-npx`.',
].join('\n');

const placeholderGuide = [
  '### `{{TRUSTED_MARKER_ACTOR}}`',
  'Use a single GitHub login string first.',
  'For extra users, add quoted array entries manually.',
  'Only the command placeholders may be set to `true`.',
  '### `{{FIX_VALIDATE_COMMANDS}}`',
  'Node.js without a relevant script but with `npx` available:',
  'no relevant auto-fix tooling: `true`',
  '### `{{PRE_PUSH_VALIDATE_COMMANDS}}`',
  'Node.js without a relevant script but with `npx` available:',
  'no relevant verification command: `true`',
  '### `{{POST_FIX_VALIDATE_COMMANDS}}`',
  'declared `packageManager` metadata or exactly one supported lockfile; bare `package.json` without those signals → do not infer `npm install` from that alone.',
].join('\n');

const overview = [
  '`npx <tool>` if Node.js and `npx` are available',
  '| **fix-validate** | `{{FIX_VALIDATE_COMMANDS}}` |',
  '| **pre-push-validate** | `{{PRE_PUSH_VALIDATE_COMMANDS}}` |',
  '| **post-fix-validate** | `{{POST_FIX_VALIDATE_COMMANDS}}` |',
  '| **install-deps** | `{{INSTALL_DEPS_COMMAND}}` |',
  'Absent values keep the gate enabled and default approval actors to `owners-and-maintainers-only`.',
  'skipIssueAuthorApprovalGate maintainerApprovalActorPolicy',
].join('\n');

const helperDocs = [
  'Use repository evidence to decide whether helper support should be proposed for operator confirmation.',
  'If supported `packageManager` metadata or exactly one supported lockfile is present, propose `package-manager`.',
  'For other profiles use the profile-selected `idd:ci-wait-policy` command.',
  'append `--rerun-count <count>` to the selected command.',
].join('\n');

const phaseMap = [
  '## IDD file map',
  'A0-T–A4 A4.5 B1-B3 + C1-C6 F2.5 Resume Step 0-3 Resume S1-S5',
  '## Next section',
].join('\n');

const workflowOnboardingSentence =
  'During onboarding, create or update `CLAUDE.md`, `AGENTS.md`, and `GEMINI.md` so each non-Copilot agent listed above has a stable first file to read. GitHub Copilot remains an update-if-present surface via `.github/copilot-instructions.md`. Skipping creation of a missing root entry file should be an explicit operator choice, not the default.';

const workflow = [
  phaseMap,
  workflowOnboardingSentence,
  'helper-backed evidence collectors first',
].join('\n');

const manifest = {
  syncPairs: [
    {
      id: 'idd-suitability-instructions',
      source:
        'idd-template/.github/instructions/idd-suitability.instructions.md',
      target: '.github/instructions/idd-suitability.instructions.md',
      mode: 'concreted',
      replacements: [{ from: '{{PROJECT_MARKER_PREFIX}}', to: 'idd-skill' }],
    },
  ],
  generatedBlocks: [
    {
      id: 'idd-template-core-files',
      file: 'idd-template/ONBOARDING.md',
      paths: [
        'idd-template/docs/onboarding/agent-entry-and-verification.md',
        'idd-template/docs/onboarding/placeholders.md',
        'idd-template/docs/onboarding/policy-decisions.md',
      ],
      sourceGlobs: ['idd-template/docs/onboarding/*.md'],
    },
  ],
};

const suitabilityTemplate = [
  '# Suitability',
  '`{{PROJECT_MARKER_PREFIX}}-autopilot-suitability`',
  'Issue-author approval is a separate pre-claim gate.',
].join('\n');
const suitabilityBanner = [
  '<!-- idd-generated-from:',
  'idd-template/.github/instructions/idd-suitability.instructions.md',
  'Generated by sync-docs. Edit the source above, then run',
  '`node scripts/sync-docs.mjs --apply`; do not edit this file.',
  '-->',
  '',
  '',
].join('\n');

const distribution = [
  '<!-- audit:shell-list id=issue-authoring-companion-gh-api-loop -->',
  '```sh',
  'gh api contents/skills/issue-authoring/$' + '{FILE}',
  'SKILL_DEST="$' + '{DEST}/.agents/skills/issue-authoring"',
  'cp "$' + '{FILE}" "$' + '{SKILL_DEST}/$' + '{FILE}"',
  '```',
  '<!-- audit:shell-list id=issue-authoring-companion-curl-loop -->',
  '```sh',
  'BASE="https://raw.githubusercontent.com/kurone-kito/idd-skill/main/skills/issue-authoring"',
  'SKILL_DEST="$' + '{DEST}/.agents/skills/issue-authoring"',
  'cp "$' + '{FILE}" "$' + '{SKILL_DEST}/$' + '{FILE}"',
  '```',
  '<!-- audit:shell-list id=idd-spec-audit-companion-gh-api-loop -->',
  '```sh',
  'gh api contents/skills/idd-spec-audit/$' + '{FILE}',
  'SKILL_DEST="$' + '{DEST}/.agents/skills/idd-spec-audit"',
  'cp "$' + '{FILE}" "$' + '{SKILL_DEST}/$' + '{FILE}"',
  '```',
  '<!-- audit:shell-list id=idd-spec-audit-companion-curl-loop -->',
  '```sh',
  'BASE="https://raw.githubusercontent.com/kurone-kito/idd-skill/main/skills/idd-spec-audit"',
  'SKILL_DEST="$' + '{DEST}/.agents/skills/idd-spec-audit"',
  'cp "$' + '{FILE}" "$' + '{SKILL_DEST}/$' + '{FILE}"',
  '```',
  '## Local-copy installs',
  'SOURCE="skills/issue-authoring"',
  'TARGET_REPO="/target"',
  'SKILL_DEST="$' + '{TARGET_REPO}/.agents/skills/issue-authoring"',
  'cp -R "$' + '{SOURCE}/." "$' + '{SKILL_DEST}/"',
  '## Maintenance checklist',
].join('\n');

const companionPolicy = [
  'selected destination alongside',
  '**Native destination**:',
  'canonical source path and the installed destination',
  'issue-authoring companion status should record the selected native destination',
  '### Credential scope',
  '### Critique-loop profile',
  'Review `docs/permissions.md` with the operator.',
  '### Credential Scope',
  '### Critique-Loop Profile',
  'single GitHub login string first; extra quoted array entries manually.',
  'Auto-propose a helper runtime profile only when repository evidence shows a supported package-manager path or another real Node.js helper path, but require explicit operator confirmation before recording anything other than `instructions-only`.',
  'npx --yes --package <reviewed-helper-spec> \\',
  '  idd-helper-bundle-manifest --profile <selected-profile>',
  'Treat `refs/heads/main` as a manual opt-in.',
].join('\n');

const companionVerification = [
  'source-versus-destination contract',
  '.agents/skills/issue-authoring/SKILL.md',
  'the native destination contains `SKILL.md`',
  '### CLAUDE.md',
  '### AGENTS.md (for Codex CLI, OpenCode, Grok Build, and Cursor CLI)',
  '### GEMINI.md',
  '## Verification details',
  'selected critique-loop profile is recorded',
  '`.github/instructions/idd-overview-core.instructions.md` has',
  '`.github/instructions/idd-discover.instructions.md` and `.github/instructions/idd-overview-core.instructions.md`',
].join('\n');

const baseFiles: Record<string, string> = {
  'AGENTS.md': [
    agentSharedHeadings[0],
    agentSharedHeadings[1],
    '**Helper sources**: the helper migration to TypeScript is complete.',
    'See [docs/typescript-sources.md](docs/typescript-sources.md).',
    agentSharedHeadings[2],
    agentSharedHeadings[3],
    '## Branch strategy',
    '## Commit rules',
    '## User-global isolation',
    '## Dogfood: token-cost events',
    '## Issue-authoring skill (dogfooded)',
    '## Codex issue-authoring route',
    'canonical issue-authoring bundle `.claude/skills/issue-authoring/` `.agents/skills/issue-authoring/`',
  ].join('\n'),
  'CLAUDE.md': [
    '@AGENTS.md',
    'In Claude Code specifically, use --vendor claude in Claude Code.',
    '.claude/skills/issue-authoring/',
  ].join('\n'),
  'GEMINI.md': ['@AGENTS.md', 'Antigravity vendor token-cost skip.'].join('\n'),
  '.github/copilot-instructions.md': [
    '## Commit rules',
    'See AGENTS.md#commit-rules.',
  ].join('\n'),
  '.github/instructions/idd-discover.instructions.md': discoverSection,
  'idd-template/.github/instructions/idd-discover.instructions.md':
    discoverSection,
  '.github/instructions/idd-claim.instructions.md': claimSection,
  'idd-template/.github/instructions/idd-claim.instructions.md': claimSection,
  '.github/instructions/idd-suitability.instructions.md':
    suitabilityBanner +
    suitabilityTemplate.replaceAll('{{PROJECT_MARKER_PREFIX}}', 'idd-skill'),
  'idd-template/.github/instructions/idd-suitability.instructions.md':
    suitabilityTemplate,
  '.github/idd/config.json': JSON.stringify({ markerPrefix: 'idd-skill' }),
  'idd-template/.github/idd/config.json': [
    '{',
    '  "trustedMarkerActors": ["{{TRUSTED_MARKER_ACTOR}}"],',
    '  "install-deps": "{{INSTALL_DEPS_COMMAND}}",',
    '  "fix-validate": "{{FIX_VALIDATE_COMMANDS}}",',
    '  "pre-push-validate": "{{PRE_PUSH_VALIDATE_COMMANDS}}",',
    '  "post-fix-validate": "{{POST_FIX_VALIDATE_COMMANDS}}"',
    '}',
  ].join('\n'),
  'audit/sync-manifest.json': JSON.stringify(manifest),
  '.github/instructions/idd-overview-core.instructions.md': overview.replace(
    '`npx <tool>` if Node.js and `npx` are available',
    '`npx <tool>` only when `npx` is available',
  ),
  'idd-template/.github/instructions/idd-overview-core.instructions.md':
    overview,
  'docs/customization.md': [issueAuthorPolicySection, configurationDocs].join(
    '\n',
  ),
  'idd-template/docs/customization.md': [
    issueAuthorPolicySection,
    configurationDocs,
  ].join('\n'),
  'docs/policy-constants.md': issueAuthorPolicySection,
  'idd-template/docs/policy-constants.md': issueAuthorPolicySection,
  'docs/issue-authoring-skill.md': specificity,
  'skills/issue-authoring/references/contract.md': specificity,
  'skills/issue-authoring/references/draft-patterns.md': [
    '## Hidden human-dependency quick check',
    'unresolved credentials, access, or unavailable infrastructure; `needs-decision`; objective verification; optional post-implementation review stays optional; approval-needed hold; true start blockers rather than grouping related work; subjective approval; grouping-only dependency markers.',
    '## Nested roadmap chooser note Parent roadmap `## Tracks` excerpt: Nested roadmap `#510` `## Tracks` excerpt: coordination/audit node normal execution issue.',
    '## Dependency minimization examples',
    '### Natural parallel decomposition',
    '### Artificial decomposition',
    'Bad serial chain:',
    'Bad split for parallelism:',
  ].join('\n'),
  'idd-template/docs/onboarding/template-distribution.md': distribution,
  'idd-template/docs/onboarding/policy-decisions.md': companionPolicy,
  'idd-template/docs/onboarding/agent-entry-and-verification.md':
    companionVerification,
  'idd-template/ONBOARDING.md': onboarding,
  'idd-template/docs/onboarding/placeholders.md': placeholderGuide,
  'idd-template/README.md':
    '| `{{TRUSTED_MARKER_ACTOR}}` | Single JSON-escaped trusted marker login',
  'docs/idd-helper-scripts.md': helperDocs,
  'idd-template/docs/idd-helper-scripts.md': helperDocs,
  '.github/instructions/idd-ci.instructions.md':
    '<profile-selected-ci-wait-policy-command> Do not hardcode node scripts/ci-wait-policy.mjs',
  'idd-template/.github/instructions/idd-ci.instructions.md':
    '<profile-selected-ci-wait-policy-command> Do not hardcode node scripts/ci-wait-policy.mjs',
  'docs/idd-workflow.md': workflow,
  'idd-template/docs/idd-workflow.md': workflow,
};

function writeFixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'idd-repository-instruction-audit-'));
  for (const [relativePath, text] of Object.entries(files)) {
    const target = join(root, relativePath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  return root;
}

function runAudit(root: string) {
  return spawnSync(process.execPath, [CLI, '--root', root], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
}

function writeAggregateFixture(
  origin: 'canonical' | 'fork' | 'missing',
  packageName = '@kurone-kito/idd-skill',
): string {
  const files = {
    ...baseFiles,
    'AGENTS.md': baseFiles['AGENTS.md'].replace('## Branch strategy\n', ''),
    'package.json': JSON.stringify({ name: packageName }),
  };
  const root = writeFixture(files);
  execFileSync('git', ['init', '--quiet'], { cwd: root, env: fixtureEnv() });
  if (origin !== 'missing') {
    const url =
      origin === 'canonical'
        ? 'git@github.com:kurone-kito/idd-skill.git'
        : 'git@github.com:example/idd-skill-fork.git';
    execFileSync('git', ['remote', 'add', 'origin', url], {
      cwd: root,
      env: fixtureEnv(),
    });
  }
  return root;
}

function copySourceArchiveFixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'idd-audit-source-archive-'));
  cpSync(REPO_ROOT, root, {
    recursive: true,
    filter: (source) => {
      const path = relative(REPO_ROOT, source);
      const pathParts = path.split(/[\\/]/u);
      return (
        path === '' ||
        (!pathParts.includes('.git') && !pathParts.includes('node_modules'))
      );
    },
  });
  execFileSync('git', ['init', '--quiet'], { cwd: root, env: fixtureEnv() });
  execFileSync('git', ['add', '-A'], { cwd: root, env: fixtureEnv() });
  return root;
}

function runAggregateAudit(root: string) {
  return spawnSync(process.execPath, [AUDIT_DOCS, '--check'], {
    cwd: root,
    env: fixtureEnv(),
    encoding: 'utf8',
  });
}

function snapshot(root: string, relative = ''): [string, string][] {
  return readdirSync(join(root, relative), { withFileTypes: true })
    .flatMap((entry) => {
      const path = join(relative, entry.name);
      if (entry.isDirectory()) return snapshot(root, path);
      return [
        [path, readFileSync(join(root, path), 'utf8')] as [string, string],
      ];
    })
    .sort(([left], [right]) => left.localeCompare(right));
}

test('repository instruction audit CLI accepts a positive read-only scratch fixture', () => {
  const root = writeFixture(baseFiles);
  try {
    const before = snapshot(root);
    const result = runAudit(root);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /no violations/u);
    assert.deepEqual(
      snapshot(root),
      before,
      'the audit CLI must not modify fixture files',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const referenceOverview = overview
  .replace(
    '| **fix-validate** | `{{FIX_VALIDATE_COMMANDS}}` |',
    '| **fix-validate** | `commands.fix-validate` |',
  )
  .replace(
    '| **pre-push-validate** | `{{PRE_PUSH_VALIDATE_COMMANDS}}` |',
    '| **pre-push-validate** | `commands.pre-push-validate` |',
  )
  .replace(
    '| **post-fix-validate** | `{{POST_FIX_VALIDATE_COMMANDS}}` |',
    '| **post-fix-validate** | `commands.post-fix-validate` |',
  )
  .replace(
    '| **install-deps** | `{{INSTALL_DEPS_COMMAND}}` |',
    '| **install-deps** | `commands.install-deps` |',
  );

test('repository instruction audit accepts command rows that reference config keys', () => {
  const root = writeFixture({
    ...baseFiles,
    'idd-template/.github/instructions/idd-overview-core.instructions.md':
      referenceOverview,
  });
  try {
    const result = runAudit(root);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('repository instruction audit rejects a command row that mixes a reference with a command', () => {
  const mixedOverview = referenceOverview.replace(
    '| **pre-push-validate** | `commands.pre-push-validate` |',
    '| **pre-push-validate** | `commands.pre-push-validate && npx cspell lint` |',
  );
  assert.notEqual(mixedOverview, referenceOverview);
  const root = writeFixture({
    ...baseFiles,
    'idd-template/.github/instructions/idd-overview-core.instructions.md':
      mixedOverview,
  });
  try {
    const result = runAudit(root);
    assert.notEqual(result.status, 0);
    const output = `${result.stdout}\n${result.stderr}`;
    assert.match(output, /non-node\.overview-fallback/u);
    assert.match(output, /pre-push-validate/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('repository instruction audit rejects an install-deps row that mixes a reference with a command', () => {
  const mixedOverview = referenceOverview.replace(
    '| **install-deps** | `commands.install-deps` |',
    '| **install-deps** | `commands.install-deps && pnpm install` |',
  );
  assert.notEqual(mixedOverview, referenceOverview);
  const root = writeFixture({
    ...baseFiles,
    'idd-template/.github/instructions/idd-overview-core.instructions.md':
      mixedOverview,
  });
  try {
    const result = runAudit(root);
    assert.notEqual(result.status, 0);
    const output = `${result.stdout}\n${result.stderr}`;
    assert.match(output, /non-node\.overview-fallback/u);
    assert.match(output, /install-deps/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('audit-docs runs source contracts for the canonical repository identity', () => {
  const root = writeAggregateFixture('canonical');
  try {
    const result = runAggregateAudit(root);
    const output = `${result.stdout}\n${result.stderr}`;
    assert.equal(result.status, 1, output);
    assert.match(
      output,
      /repository-instruction-audit\/agent-entry\.canonical-sections: AGENTS\.md/u,
    );
    assert.doesNotMatch(output, /source-origin/u);
    assert.doesNotMatch(
      output,
      /notice: repository-instruction-audit: package identity matched the source repository but origin/u,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('audit-docs runs source contracts for a fork and reports its origin', () => {
  const root = writeAggregateFixture('fork');
  try {
    const result = runAggregateAudit(root);
    const output = `${result.stdout}\n${result.stderr}`;
    assert.equal(result.status, 1, output);
    assert.match(
      output,
      /repository-instruction-audit\/agent-entry\.canonical-sections: AGENTS\.md/u,
    );
    assert.match(
      output,
      /notice: repository-instruction-audit: package identity matched the source repository but origin is non-canonical; running source checks/u,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('audit-docs reports unavailable origin and still runs source contracts', () => {
  const root = writeAggregateFixture('missing');
  try {
    const result = runAggregateAudit(root);
    const output = `${result.stdout}\n${result.stderr}`;
    assert.equal(result.status, 1, output);
    assert.match(
      output,
      /notice: repository-instruction-audit: package identity matched the source repository but origin URL is unavailable; running source checks/u,
    );
    assert.doesNotMatch(output, /repository-instruction-audit\/source-origin/u);
    assert.doesNotMatch(output, /No such remote 'origin'/u);
    assert.match(
      output,
      /repository-instruction-audit\/agent-entry\.canonical-sections: AGENTS\.md/u,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('audit-docs passes complete source contracts when origin is unavailable', () => {
  const root = copySourceArchiveFixture();
  try {
    assert.equal(
      execFileSync('git', ['remote'], {
        cwd: root,
        encoding: 'utf8',
        env: fixtureEnv(),
      }).trim(),
      '',
    );
    const result = runAggregateAudit(root);
    const output = `${result.stdout}\n${result.stderr}`;
    assert.equal(result.status, 0, output);
    assert.match(
      output,
      /notice: repository-instruction-audit: package identity matched the source repository but origin URL is unavailable; running source checks/u,
    );
    assert.doesNotMatch(output, /repository-instruction-audit\/source-origin/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('audit-docs runs source contracts from canonical origin after package rename', () => {
  const root = writeAggregateFixture('canonical', '@example/renamed-package');
  try {
    const result = runAggregateAudit(root);
    const output = `${result.stdout}\n${result.stderr}`;
    assert.equal(result.status, 1, output);
    assert.match(
      output,
      /repository-instruction-audit\/agent-entry\.canonical-sections: AGENTS\.md/u,
    );
    assert.match(
      output,
      /notice: repository-instruction-audit: canonical source origin matched but package identity differs; running source checks/u,
    );
    assert.doesNotMatch(output, /repository-instruction-audit\/source-origin/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('audit-docs runs source contracts after fork origin and package rename', () => {
  const root = writeAggregateFixture('fork', '@example/renamed-package');
  try {
    mkdirSync(join(root, 'docs'), { recursive: true });
    writeFileSync(join(root, 'docs/token-cost.md'), 'source repository marker');
    const result = runAggregateAudit(root);
    const output = `${result.stdout}\n${result.stderr}`;
    assert.equal(result.status, 1, output);
    assert.match(
      output,
      /repository-instruction-audit\/agent-entry\.canonical-sections: AGENTS\.md/u,
    );
    assert.match(
      output,
      /notice: repository-instruction-audit: source repository marker docs\/token-cost\.md is present but package identity and origin do not identify the source repository; running source checks/u,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('audit-docs rejects duplicate generated markers through the aggregate', () => {
  const root = writeAggregateFixture('canonical');
  try {
    const target = join(root, 'idd-template/ONBOARDING.md');
    const marker = '<!-- audit:generated id=idd-template-core-files -->';
    writeFileSync(target, `${readFileSync(target, 'utf8')}\n${marker}\n`);
    const result = runAggregateAudit(root);
    const output = `${result.stdout}\n${result.stderr}`;
    assert.notEqual(result.status, 0, output);
    assert.match(
      output,
      /idd-template-core-files: idd-template\/ONBOARDING\.md must contain exactly one <!-- audit:generated id=idd-template-core-files --> \(found 2\)/u,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('audit-docs reports malformed package roots and continues the audit', () => {
  const cases = [
    {
      contents: '{ invalid json',
      diagnostic: /engines-range-mirrors: package\.json could not be parsed/u,
    },
    {
      contents: 'null',
      diagnostic: /engines-range-mirrors: package\.json must be a JSON object/u,
    },
    {
      contents: '[]',
      diagnostic: /engines-range-mirrors: package\.json must be a JSON object/u,
    },
  ];

  for (const testCase of cases) {
    const root = writeAggregateFixture('canonical');
    try {
      writeFileSync(join(root, 'package.json'), testCase.contents);
      const result = runAggregateAudit(root);
      const output = `${result.stdout}\n${result.stderr}`;
      assert.equal(result.status, 1, output);
      assert.match(output, testCase.diagnostic);
      assert.doesNotMatch(
        output,
        /SyntaxError|TypeError|Cannot read properties|at main \(/u,
      );
      assert.match(output, /documentation audit failed/u);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('repository instruction audit rejects malformed JSON object shapes', () => {
  const cases = [
    {
      path: 'audit/sync-manifest.json',
      contents: JSON.stringify({ syncPairs: {} }),
      ruleId: 'approval-gate.suitability-pair',
    },
    {
      path: 'audit/sync-manifest.json',
      contents: JSON.stringify({ generatedBlocks: {} }),
      ruleId: 'non-node.generated-import-surface',
    },
    {
      path: '.github/idd/config.json',
      contents: 'null',
      ruleId: 'approval-gate.config',
    },
  ];

  for (const testCase of cases) {
    const files = { ...baseFiles, [testCase.path]: testCase.contents };
    const root = writeFixture(files);
    try {
      const result = runAudit(root);
      const output = `${result.stdout}\n${result.stderr}`;
      assert.equal(result.status, 1, output);
      assert.ok(output.includes(testCase.ruleId), output);
      assert.ok(output.includes(testCase.path), output);
      assert.doesNotMatch(output, /TypeError|Cannot read properties/u);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

const mutations: {
  name: string;
  ruleId: string;
  path: string;
  mutate: (files: Record<string, string>) => void;
}[] = [
  {
    name: 'agent-entry contract',
    ruleId: 'agent-entry.canonical-sections',
    path: 'AGENTS.md',
    mutate: (files) => {
      files['AGENTS.md'] = files['AGENTS.md'].replace(
        '## Branch strategy\n',
        '',
      );
    },
  },
  {
    name: 'agent-entry user-global isolation section',
    ruleId: 'agent-entry.canonical-sections',
    path: 'AGENTS.md',
    mutate: (files) => {
      files['AGENTS.md'] = files['AGENTS.md'].replace(
        '## User-global isolation\n',
        '',
      );
    },
  },
  {
    name: 'agent-entry top-level heading depth',
    ruleId: 'agent-entry.canonical-sections',
    path: 'AGENTS.md',
    mutate: (files) => {
      files['AGENTS.md'] = files['AGENTS.md'].replace(
        '## Project standards\n',
        '### Project standards\n',
      );
    },
  },
  {
    name: 'approval-gate contract',
    ruleId: 'approval-gate.discover',
    path: '.github/instructions/idd-discover.instructions.md',
    mutate: (files) => {
      files['.github/instructions/idd-discover.instructions.md'] = files[
        '.github/instructions/idd-discover.instructions.md'
      ].replace('IDD ready', 'ready');
    },
  },
  {
    name: 'suitability concreted pair',
    ruleId: 'approval-gate.suitability-pair',
    path: 'audit/sync-manifest.json',
    mutate: (files) => {
      files['audit/sync-manifest.json'] = files[
        'audit/sync-manifest.json'
      ].replace('"mode":"concreted"', '"mode":"exact"');
    },
  },
  {
    name: 'suitability configured marker prefix',
    ruleId: 'approval-gate.suitability-pair',
    path: '.github/instructions/idd-suitability.instructions.md',
    mutate: (files) => {
      files['audit/sync-manifest.json'] = files[
        'audit/sync-manifest.json'
      ].replace('"to":"idd-skill"', '"to":"other-project"');
    },
  },
  {
    name: 'suitability unresolved marker prefix',
    ruleId: 'approval-gate.suitability-pair',
    path: '.github/instructions/idd-suitability.instructions.md',
    mutate: (files) => {
      files['audit/sync-manifest.json'] = files[
        'audit/sync-manifest.json'
      ].replace('"to":"idd-skill"', '"to":"{{PROJECT_MARKER_PREFIX}}"');
    },
  },
  {
    name: 'specificity contract',
    ruleId: 'issue-authoring.specificity-content',
    path: 'docs/issue-authoring-skill.md',
    mutate: (files) => {
      files['docs/issue-authoring-skill.md'] = files[
        'docs/issue-authoring-skill.md'
      ].replace('frontier cloud model class', 'large model class');
      files['skills/issue-authoring/references/contract.md'] = files[
        'skills/issue-authoring/references/contract.md'
      ].replace('frontier cloud model class', 'large model class');
    },
  },
  {
    name: 'companion path contract',
    ruleId: 'onboarding.companion-paths',
    path: 'idd-template/docs/onboarding/template-distribution.md',
    mutate: (files) => {
      files['idd-template/docs/onboarding/template-distribution.md'] = files[
        'idd-template/docs/onboarding/template-distribution.md'
      ].replace(
        '$' + '{DEST}/.agents/skills/issue-authoring',
        '$' + '{DEST}/skills/issue-authoring',
      );
    },
  },
  {
    name: 'canonical companion inventory',
    ruleId: 'onboarding.companion-inventory',
    path: 'idd-template/ONBOARDING.md',
    mutate: (files) => {
      files['idd-template/ONBOARDING.md'] = files[
        'idd-template/ONBOARDING.md'
      ].replace(
        'skills/idd-spec-audit/references/report-template.md',
        'skills/idd-spec-audit/references/missing.md',
      );
    },
  },
  {
    name: 'non-Node fallback contract',
    ruleId: 'non-node.fallback-wording',
    path: 'docs/customization.md',
    mutate: (files) => {
      files['docs/customization.md'] = files['docs/customization.md'].replace(
        '2. `npx` when available',
        '2. use Node.js when available',
      );
    },
  },
  {
    name: 'workflow phase map',
    ruleId: 'workflow.phase-map',
    path: 'docs/idd-workflow.md',
    mutate: (files) => {
      files['docs/idd-workflow.md'] = files['docs/idd-workflow.md'].replace(
        'A0-T–A4 A4.5',
        'A0-T–A4',
      );
    },
  },
  {
    name: 'workflow phase map top-level heading depth',
    ruleId: 'workflow.phase-map',
    path: 'docs/idd-workflow.md',
    mutate: (files) => {
      files['docs/idd-workflow.md'] = files['docs/idd-workflow.md'].replace(
        '## IDD file map\n',
        '### IDD file map\n',
      );
    },
  },
  {
    name: 'distributed pnpm boundary',
    ruleId: 'pnpm-boundary.distributed-docs',
    path: 'docs/idd-helper-scripts.md',
    mutate: (files) => {
      files['docs/idd-helper-scripts.md'] += '\n`pnpm install`';
    },
  },
  {
    name: 'generated import anchor uniqueness',
    ruleId: 'onboarding.generated-import-anchor',
    path: 'idd-template/ONBOARDING.md',
    mutate: (files) => {
      files['idd-template/ONBOARDING.md'] +=
        '\n<!-- audit:generated id=idd-template-core-files -->';
    },
  },
  {
    name: 'generated import anchor top-level heading depth',
    ruleId: 'onboarding.generated-import-anchor',
    path: 'idd-template/ONBOARDING.md',
    mutate: (files) => {
      files['idd-template/ONBOARDING.md'] = files[
        'idd-template/ONBOARDING.md'
      ].replace(
        '## CLI-assisted onboarding\n',
        '### CLI-assisted onboarding\n',
      );
    },
  },
];

for (const mutation of mutations) {
  test(`repository instruction audit CLI reports ${mutation.name} violations`, () => {
    const files = { ...baseFiles };
    mutation.mutate(files);
    const root = writeFixture(files);
    try {
      const result = runAudit(root);
      const output = `${result.stdout}\n${result.stderr}`;
      assert.equal(result.status, 1, output);
      assert.ok(output.includes(mutation.ruleId), output);
      assert.ok(output.includes(mutation.path), output);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

// Builds the passing AGENTS.md fixture at an exact UTF-8 byte length. The
// em dash is 3 bytes but 1 UTF-16 code unit, so a rule that measured the
// string length instead of the byte length would miss the oversized case.
function agentsFixtureOfBytes(totalBytes: number): string {
  const prefix = `${baseFiles['AGENTS.md']}\nCodex CLI budget filler — `;
  const padding = totalBytes - Buffer.byteLength(prefix, 'utf8');
  assert.ok(padding >= 0, `the base fixture already exceeds ${totalBytes}`);
  const text = `${prefix}${'x'.repeat(padding)}`;
  assert.equal(Buffer.byteLength(text, 'utf8'), totalBytes);
  assert.notEqual(text.length, totalBytes);
  return text;
}

test('repository instruction audit accepts an AGENTS.md of exactly 32,768 bytes', () => {
  const root = writeFixture({
    ...baseFiles,
    'AGENTS.md': agentsFixtureOfBytes(32_768),
  });
  try {
    const result = runAudit(root);
    const output = `${result.stdout}\n${result.stderr}`;
    assert.equal(result.status, 0, output);
    assert.ok(!output.includes('agent-entry.size'), output);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('repository instruction audit reports agent-entry.size for an AGENTS.md of 32,769 bytes', () => {
  const root = writeFixture({
    ...baseFiles,
    'AGENTS.md': agentsFixtureOfBytes(32_769),
  });
  try {
    const result = runAudit(root);
    const output = `${result.stdout}\n${result.stderr}`;
    assert.equal(result.status, 1, output);
    assert.ok(
      output.includes(
        'repository-instruction-audit/agent-entry.size: AGENTS.md: is 32769 bytes',
      ),
      output,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('issue authoring dependency guidance verifies consumed outputs', () => {
  const normalize = (value: string): string =>
    value
      .split(String.fromCharCode(10))
      .map((line) => line.trim())
      .filter(Boolean)
      .join(' ');
  const contractPaths = [
    'docs/issue-authoring-skill.md',
    'skills/issue-authoring/references/contract.md',
  ];
  const contractNeedles = [
    'Common parentage, shared files, and generic correctness claims alone do not establish an edge.',
    'roadmap #4079 opened 2026-10-12',
    'the shared-file-only and generic-claim cases are preventive; no observed incident yet.',
    'To justify each dependency edge, name the predecessor output, the dependent operation or acceptance criterion it blocks, and the evidence that supports the relationship.',
    'Ask what fails without that output while keeping the other valid prerequisites.',
    'Keep the concise rationale in the issue body. For a multi-issue set, map each hard edge in `relationships` and support it with `evidence`. For a single issue, keep the rationale in the body and supporting evidence in `evidence`; `relationships` remains empty as the packet schema requires. Do not add packet fields.',
    'Review each edge against the body and packet, then review the set for independent siblings and natural cohesion.',
    'Do not impose a parallelism quota or another approval gate.',
    'each dependency edge names the consumed predecessor output, blocked operation or criterion, supporting evidence, and counterfactual with other prerequisites retained. The body and packet agree; for a multi-issue set, `relationships` maps each hard edge and `evidence` supports it, while a single-issue packet keeps `relationships` empty and uses `evidence` for support. Independent siblings stay in the roadmap task list',
    'For a multi-issue set, map each hard edge in `relationships` to its producer output and blocked work, and use `evidence` to support that relationship. For a single issue, keep `relationships` empty and put supporting evidence in `evidence`.',
    'the packet schema stays unchanged.',
  ];
  for (const path of contractPaths) {
    const content = normalize(readFileSync(join(REPO_ROOT, path), 'utf8'));
    for (const needle of contractNeedles) {
      assert.ok(content.includes(needle), `${path} is missing: ${needle}`);
    }
  }

  const contract = readFileSync(
    join(REPO_ROOT, 'skills/issue-authoring/references/contract.md'),
    'utf8',
  );
  const perEdgeExamplesLink =
    '[Per-edge rationale examples](https://github.com/kurone-kito/idd-skill/blob/main/skills/issue-authoring/references/draft-patterns.md#per-edge-rationale-examples)';
  assert.ok(
    contract.includes(perEdgeExamplesLink),
    'contract.md links to the per-edge examples',
  );
  const docs = readFileSync(
    join(REPO_ROOT, 'docs/issue-authoring-skill.md'),
    'utf8',
  );
  assert.ok(
    docs.includes(perEdgeExamplesLink),
    'issue-authoring-skill.md links to the canonical per-edge examples',
  );

  const patterns = readFileSync(
    join(REPO_ROOT, 'skills/issue-authoring/references/draft-patterns.md'),
    'utf8',
  );
  const normalizedPatterns = normalize(patterns);
  for (const needle of [
    'Good — schema consumer.',
    'Good — shared CI definition.',
    'encode an edge from the consumer to its producer',
    'consumer is blocked by #420',
    'Bad — shared parent or file.',
    'Sharing a roadmap or editing the same file, by itself, does not identify an output that one child consumes from the other.',
    'Observed comparison — roadmap #4079.',
    'Issues #4083 and #4084 waited for the doctor warning from #4081',
    'Their criteria did not consume it; PRs #4131 and #4126 also did not consume it.',
    'Issue #4084 explicitly excludes describing the warning.',
    'Remove those two edges.',
    'edge to issue #4080 consumes its concrete output: the policy-constants row defining `{default-branch}`, including its resolution command, safe-character rule, and fail-closed behavior.',
    'Issue #4083 consumes that output when it changes primary-worktree references from `main` to `{default-branch}`',
    'issue #4084 consumes it in three trusted-checkout passages in `optional-host-setup.md`.',
    'Evidence: #4080 proposed change item 1; #4083 items 7.1–7.3; #4084 items 2.1–2.3.',
    'With other prerequisites retained, without the #4080 row those children would use a placeholder with no defined branch meaning, so their role-specific documentation cannot be checked.',
    'this does not establish a measured elapsed-time penalty.',
    'For documentation, retain an edge only to an implementation output the documentation child actually describes; it still documents shipped behavior.',
    "For finalize or verify work, retain an edge only when an acceptance criterion checks that sibling's output, and wait until those inputs exist before final verification.",
  ]) {
    assert.ok(
      normalizedPatterns.includes(needle),
      `draft-patterns.md is missing: ${needle}`,
    );
  }

  const skill = normalize(
    readFileSync(join(REPO_ROOT, 'skills/issue-authoring/SKILL.md'), 'utf8'),
  );
  assert.ok(
    skill.includes(
      'For every hard dependency edge, name the consumed producer output',
    ),
    'SKILL.md is missing the per-edge workflow reminder',
  );
  assert.ok(
    skill.includes(
      'for a single issue, keep `relationships` empty and put supporting evidence in `evidence`',
    ),
    'SKILL.md is missing the single-issue packet guidance',
  );
});

test('A0-T step 1 stops without claiming on the four configured hold labels (#4233, #4960)', () => {
  const discover = readFileSync(
    join(
      REPO_ROOT,
      'idd-template/.github/instructions/idd-discover.instructions.md',
    ),
    'utf8',
  );
  const start = discover.indexOf('1. Fetch the target issue.');
  const end = discover.indexOf('2. If the target issue carries', start);
  assert.ok(start >= 0 && end > start, 'A0-T step 1 is present');
  // Collapse the line wrapping so each key and phrase is matched whole.
  const step = discover.slice(start, end).replace(/\s+/g, ' ');
  for (const key of [
    'labels.blockedByHumanLabelName',
    'labels.needsDecisionLabelName',
    'labels.authoringOnlyLabelName',
    'autoDecide.confirmationLabelName',
  ]) {
    assert.ok(step.includes(key), `A0-T step 1 names ${key}`);
  }
  assert.match(
    step,
    /also stop without claiming: report the label name and the issue number/,
  );
});

// The question rule in AGENTS.md `## Conversation` gains a checklist and a
// glossary (issue #5602). These checks read the real root file, not a fixture.
function readAgentsLines(): string[] {
  return readFileSync(join(REPO_ROOT, 'AGENTS.md'), 'utf8').split(/\r?\n/);
}

// Returns the lines of one `###` subsection that sits under `## Conversation`,
// from the line after its heading up to the next heading of any level 1-3.
function readConversationSubsection(heading: string): string[] {
  const lines = readAgentsLines();
  const conversation = lines.indexOf('## Conversation');
  assert.ok(conversation >= 0, 'AGENTS.md has a ## Conversation section');
  const sectionEnd = lines.findIndex(
    (line, index) => index > conversation && line.startsWith('## '),
  );
  const start = lines.indexOf(heading);
  assert.ok(
    start > conversation && start < sectionEnd,
    `${heading} sits under ## Conversation`,
  );
  const end = lines.findIndex(
    (line, index) => index > start && /^#{1,3} /.test(line),
  );
  return lines.slice(start + 1, end === -1 ? lines.length : end);
}

test('AGENTS.md Conversation has a mandatory five-item decision-question checklist (#5602)', () => {
  const body = readConversationSubsection('### Decision questions');
  const flat = body.join(' ').replace(/\s+/g, ' ').trim();
  const firstSentence = flat.slice(0, flat.search(/[:.]/) + 1);
  for (const phrase of ['Every question', 'decide or act', 'must follow']) {
    assert.ok(
      firstSentence.includes(phrase),
      `the first sentence makes the checklist mandatory (${phrase})`,
    );
  }
  // Group each numbered item with its indented continuation lines.
  const items: string[] = [];
  for (const line of body) {
    if (/^\d+\. /.test(line)) {
      items.push(line);
    } else if (items.length > 0 && /^ {3}\S/.test(line)) {
      items[items.length - 1] += ` ${line.trim()}`;
    }
  }
  assert.deepEqual(
    items.map((item) => item.slice(0, item.indexOf('.'))),
    ['1', '2', '3', '4', '5'],
    'the checklist has five items numbered in order',
  );
  const itemPhrases = [
    ['exact reply needed in the first line'],
    [
      'only the context the decision needs',
      'do not repeat context already present in the same message',
    ],
    ['idd-skill-specific term', 'covers only the six terms it lists'],
    ['main cost', 'one recommendation first'],
    ['Cite rules by heading, never by line number'],
  ];
  for (const [index, phrases] of itemPhrases.entries()) {
    for (const phrase of phrases) {
      assert.ok(
        items[index]?.includes(phrase),
        `checklist item ${index + 1} says: ${phrase}`,
      );
    }
  }
});

test('AGENTS.md idd-skill terms glossary has six one-line terms with resolving links (#5602)', () => {
  const contract = 'skills/issue-authoring/references/contract.md';
  const policyConstants = 'docs/policy-constants.md';
  const policyEvidence = 'docs/repository-policy-evidence.md';
  const glossary = [
    {
      term: 'Candidate files',
      path: contract,
      anchor: 'candidate-files-format',
      literals: [],
    },
    {
      term: 'Authoring hold',
      path: contract,
      anchor: 'authoring-hold-and-release',
      literals: ['status:authoring'],
    },
    {
      term: 'Needs-decision bucket',
      path: contract,
      anchor: 'readiness-buckets',
      literals: [],
    },
    {
      term: 'Primary advisory bot',
      path: policyConstants,
      anchor: 'advisory-review-defaults',
      literals: ['advisoryWait.primaryBotLogin', 'Copilot'],
    },
    {
      term: 'Non-primary advisory bot',
      path: policyConstants,
      anchor: 'advisory-review-defaults',
      literals: ['advisoryBotLogins', 'secondaryBotLogin'],
    },
    {
      term: 'Advisory-convergence waiver',
      path: policyEvidence,
      anchor: 'advisory-convergence-waiver-backstop',
      literals: ['maintainer-authorized', 'kurone-kito/idd-skill'],
    },
  ];
  const body = readConversationSubsection('### idd-skill terms');
  const bullets = body.filter((line) => line.startsWith('- '));
  assert.equal(bullets.length, glossary.length, 'exactly six glossary bullets');
  // A wrapped bullet leaves an indented continuation line after the first
  // bullet; only bullets, blank lines, and HTML comments may follow it.
  const afterFirstBullet = body
    .slice(body.findIndex((line) => line.startsWith('- ')))
    .filter((line) => {
      const text = line.trim();
      return (
        text !== '' &&
        !line.startsWith('- ') &&
        !(text.startsWith('<!--') && text.endsWith('-->'))
      );
    });
  assert.deepEqual(afterFirstBullet, [], 'each definition is one line');
  for (const [index, entry] of glossary.entries()) {
    const bullet = bullets[index] ?? '';
    assert.ok(
      bullet.startsWith(`- **${entry.term}**: `),
      `bullet ${index + 1} defines ${entry.term}`,
    );
    const links = [...bullet.matchAll(/\]\(([^)\s]+)\)/g)].map(
      (match) => match[1],
    );
    assert.deepEqual(
      links,
      [`${entry.path}#${entry.anchor}`],
      `${entry.term} links to its defining heading`,
    );
    assert.ok(existsSync(join(REPO_ROOT, entry.path)), `${entry.path} exists`);
    const linked = readFileSync(join(REPO_ROOT, entry.path), 'utf8');
    assert.ok(
      extractHeadingSlugs(linked).includes(entry.anchor),
      `${entry.path} has a heading that slugs to #${entry.anchor}`,
    );
    for (const literal of entry.literals) {
      assert.ok(linked.includes(literal), `${entry.path} contains ${literal}`);
      assert.ok(bullet.includes(literal), `${entry.term} uses ${literal}`);
    }
    // Every code span in the definition is a literal its linked file carries.
    for (const span of bullet.matchAll(/`([^`]+)`/g)) {
      assert.ok(
        linked.includes(span[1] ?? ''),
        `${entry.term}: \`${span[1]}\` occurs in ${entry.path}`,
      );
    }
  }
});

test('AGENTS.md cites no rule by line number (#5602)', () => {
  assert.doesNotMatch(readAgentsLines().join('\n'), /#L\d/);
});

// Issue #5603: the four authoring-side copies of the operator-question rule
// end with the AGENTS.md checklist. These checks compare raw lines, wrapping
// included, because the flattened #5602 check above cannot prove byte
// identity. The expected text comes from the real AGENTS.md at test time.
const OPERATOR_QUESTION_SOURCE =
  'skills/issue-authoring/references/contract.md';
const OPERATOR_QUESTION_MIRROR =
  '.claude/skills/issue-authoring/references/contract.md';
const OPERATOR_QUESTION_COPIES = [
  OPERATOR_QUESTION_SOURCE,
  OPERATOR_QUESTION_MIRROR,
  'docs/issue-authoring-skill.md',
  'docs/idd-workflow.md',
];
// The one allowed wording difference: a copy names the glossary instead of
// pointing at "below", since the glossary lives in AGENTS.md only.
const GLOSSARY_BELOW = 'the glossary below covers only the six terms it lists';
const GLOSSARY_IN_AGENTS =
  'the glossary in `AGENTS.md` covers only the six terms it lists';

// Raw lines of each numbered item under `### Decision questions`, with the
// indented continuation lines kept in place.
function readChecklistItemLines(): string[][] {
  const items: string[][] = [];
  for (const line of readConversationSubsection('### Decision questions')) {
    if (/^\d+\. /.test(line)) {
      items.push([line]);
    } else if (items.length > 0 && /^ {3}\S/.test(line)) {
      items[items.length - 1]?.push(line);
    }
  }
  return items;
}

// The lines of `## Questions for operators` after its heading, with trailing
// blank lines removed, so the last entry is the section's last content line.
function readOperatorQuestionsSection(path: string): string[] {
  const lines = readFileSync(join(REPO_ROOT, path), 'utf8').split('\n');
  const start = lines.indexOf('## Questions for operators');
  assert.ok(start >= 0, `${path} has a ## Questions for operators section`);
  const next = lines.findIndex(
    (line, index) => index > start && line.startsWith('## '),
  );
  const section = lines.slice(start + 1, next === -1 ? lines.length : next);
  while (section.length > 0 && section.at(-1)?.trim() === '') {
    section.pop();
  }
  return section;
}

test('authoring-side operator-question copies end with the AGENTS.md checklist (#5603)', () => {
  const items = readChecklistItemLines();
  assert.equal(items.length, 5, 'AGENTS.md has five checklist items');
  const item3 = (items[2] ?? []).join('\n');
  assert.equal(
    item3.split(GLOSSARY_BELOW).length,
    2,
    'AGENTS.md item 3 carries the glossary phrase exactly once',
  );
  const expectedItems = items.map((item, index) =>
    index === 2
      ? item3.replace(GLOSSARY_BELOW, GLOSSARY_IN_AGENTS).split('\n')
      : item,
  );
  const expected = expectedItems.flat();
  for (const path of OPERATOR_QUESTION_COPIES) {
    const section = readOperatorQuestionsSection(path);
    const blockStart = section.length - expected.length;
    assert.ok(
      blockStart > 1,
      `${path}: the section holds text before the block`,
    );
    assert.equal(
      section[blockStart - 1],
      '',
      `${path}: a blank line precedes the checklist block`,
    );
    assert.notEqual(
      section[blockStart - 2]?.trim(),
      '',
      `${path}: only one blank line precedes the checklist block`,
    );
    // Each item on its own, so a failure names the item that drifted.
    let offset = blockStart;
    for (const [index, item] of expectedItems.entries()) {
      assert.deepEqual(
        section.slice(offset, offset + item.length),
        item,
        `${path}: checklist item ${index + 1} matches AGENTS.md`,
      );
      offset += item.length;
    }
    assert.equal(
      section.filter((line) => line === (items[0] ?? [])[0]).length,
      1,
      `${path}: the checklist block appears once`,
    );
  }
  assert.equal(
    readFileSync(join(REPO_ROOT, OPERATOR_QUESTION_MIRROR), 'utf8'),
    readFileSync(join(REPO_ROOT, OPERATOR_QUESTION_SOURCE), 'utf8'),
    'the generated mirror equals its canonical contract.md',
  );
});
