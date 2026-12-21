import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import {
  defaultCheckGroups,
  selectCheckGroups,
} from '../src/scripts/check-project.mts';
import { collectRepositoryWorkflowViolations } from '../src/scripts/repository-workflow-audit.mts';
import {
  parseWorkflowYamlSubset,
  type WorkflowYamlMapping,
  type WorkflowYamlValue,
} from '../src/scripts/workflow-yaml-subset.mts';

// Fixture roots are copies of the real inputs placed in a temporary
// directory, so each rule is exercised on a scratch tree. The enforcement
// itself never scans the real checkout.
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI_PATH = join(REPO_ROOT, 'scripts', 'repository-workflow-audit.mjs');

const ROOT_CLEANUP = '.github/workflows/post-merge-cleanup.yml';
const TEMPLATE_CLEANUP =
  'idd-template/.github/workflows/post-merge-cleanup.yml';
const ROOT_ADVISORY = '.github/workflows/idd-advisory-convergence.yml';
const TEMPLATE_ADVISORY =
  'idd-template/.github/workflows/idd-advisory-convergence.yml';
const TEMPLATE_COMMENT =
  'idd-template/.github/workflows/idd-advisory-convergence-comment.yml';
const SELF_WAIVER_CONSTANTS = 'src/scripts/advisory-convergence.mts';
const ROOT_COMMENT = '.github/workflows/idd-advisory-convergence-comment.yml';
const ROOT_PROBE = '.github/workflows/idd-advisory-convergence-probe.yml';
const TEMPLATE_PROBE =
  'idd-template/.github/workflows/idd-advisory-convergence-probe.yml';
const ONBOARDING_GUIDE = 'idd-template/docs/onboarding/optional-host-setup.md';
const EXTERNAL_CHECK_WAIVER = 'src/scripts/external-check-waiver.mts';
const PNPM_BOUNDARY = '.github/workflows/pnpm-boundary.yml';
const PNPM_BOUNDARY_FLOOR = '.github/workflows/pnpm-boundary-node22-floor.yml';
const PNPM_BOUNDARY_NODE_VERSION_MATRIX =
  // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression under test, not a forgotten template placeholder.
  "${{ fromJSON(github.repository == 'kurone-kito/idd-skill' && contains(github.workflow_ref, 'kurone-kito/idd-skill/.github/workflows/pnpm-boundary.yml@') && inputs.node-version-file == '' && '[\"22.x\",\"24.x\",\"26.x\"]' || github.repository == 'kurone-kito/idd-skill' && inputs.node-version-file == '.node-version' && '[\"22.x\"]' || github.repository == 'kurone-kito/idd-skill' && inputs.node-version-file != '' && '[\"file\"]' || format('[{0}]', toJSON(inputs.node-version || '24.x'))) }}";

// The root workflow directory is an input of the pull_request concurrency
// inventory, so a fixture root carries every root workflow file.
const ROOT_WORKFLOWS = readdirSync(join(REPO_ROOT, '.github', 'workflows'))
  .filter((name) => name.endsWith('.yml'))
  .map((name) => `.github/workflows/${name}`);

// Every input any rule reads. A fixture root always carries all of them, so a
// case that targets one rule never trips another rule's missing-input check.
const FULL_INPUTS: readonly string[] = [
  ...new Set([
    ...ROOT_WORKFLOWS,
    ROOT_CLEANUP,
    TEMPLATE_CLEANUP,
    ROOT_ADVISORY,
    TEMPLATE_ADVISORY,
    TEMPLATE_COMMENT,
    SELF_WAIVER_CONSTANTS,
    TEMPLATE_PROBE,
    ONBOARDING_GUIDE,
    EXTERNAL_CHECK_WAIVER,
  ]),
];

// A mutation rewrites one copy. `from`/`to` replace the first occurrence, or
// every occurrence when `all` is set. `truncateAfter` keeps the copy only up
// to and including its anchor. `replaceWith` substitutes the whole copy, and
// `transform` computes the new copy from the real one (for moves and inserts
// that a plain replacement cannot express).
type Mutation =
  | { from: string; to: string; all?: boolean }
  | { truncateAfter: string }
  | { replaceWith: string }
  | { transform: (text: string) => string };

function realText(relativePath: string): string {
  return readFileSync(join(REPO_ROOT, relativePath), 'utf8');
}

// A transform that moves or inserts text must find its anchors. A missing
// anchor either makes a replacement a no-op or moves an insertion to the
// wrong offset, so the helper fails the test instead.
function anchored(text: string, anchor: string): number {
  const index = text.indexOf(anchor);
  assert.notEqual(
    index,
    -1,
    `fixture anchor not found: ${JSON.stringify(anchor)}`,
  );
  return index;
}

function applyMutation(text: string, mutation: Mutation): string {
  if ('replaceWith' in mutation) {
    return mutation.replaceWith;
  }
  if ('transform' in mutation) {
    return mutation.transform(text);
  }
  if ('truncateAfter' in mutation) {
    const end = text.indexOf(mutation.truncateAfter);
    assert.notEqual(
      end,
      -1,
      `fixture anchor not found: ${JSON.stringify(mutation.truncateAfter)}`,
    );
    return text.slice(0, end + mutation.truncateAfter.length);
  }
  assert.ok(
    text.includes(mutation.from),
    `fixture anchor not found: ${JSON.stringify(mutation.from)}`,
  );
  if (mutation.all) {
    return text.split(mutation.from).join(mutation.to);
  }
  return text.replace(mutation.from, mutation.to);
}

function addPullRequestTriggerToFloorCaller(text: string): string {
  const trigger = '\n  workflow_dispatch:\n';
  assert.ok(text.includes(trigger), 'floor workflow trigger anchor not found');
  return text.replace(trigger, '\n  pull_request:\n');
}

// Builds a scratch root from the real workflow copies. An omitted path is left
// out of the root entirely, so the rule that reads it reports a missing input.
function fixtureRoot(
  mutations: Readonly<Record<string, Mutation>> = {},
  omit: readonly string[] = [],
): string {
  const root = mkdtempSync(join(tmpdir(), 'idd-repository-workflow-audit-'));
  try {
    for (const path of FULL_INPUTS) {
      if (omit.includes(path)) {
        continue;
      }
      const mutation = mutations[path];
      const text = mutation
        ? applyMutation(realText(path), mutation)
        : realText(path);
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
  } catch (error) {
    // A mutation that throws must not leave its scratch root behind. A cleanup
    // failure must not replace the mutation error the test should report.
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // Ignored: the mutation error is the one worth reporting.
    }
    throw error;
  }
  return root;
}

function withRoot<T>(root: string, check: () => T): T {
  try {
    return check();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function runCli(root: string): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const result = spawnSync(
    process.execPath,
    [CLI_PATH, '--check', '--root', root],
    { encoding: 'utf8' },
  );
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

type Expectation =
  | { message: string }
  | { prefix: string }
  | { includes: string };

function matches(message: string, expectation: Expectation): boolean {
  if ('prefix' in expectation) {
    return message.startsWith(expectation.prefix);
  }
  if ('includes' in expectation) {
    return message.includes(expectation.includes);
  }
  return message === expectation.message;
}

interface RuleCase {
  ruleId:
    | 'RWA001'
    | 'RWA002'
    | 'RWA003'
    | 'RWA004'
    | 'RWA005'
    | 'RWA006'
    | 'RWA007'
    | 'RWA008';
  name: string;
  path: string;
  // The path the rule reports against, when it differs from the copy that
  // the case mutates (a whole-set count is reported against the directory).
  violationPath?: string;
  // Without a mutation the case checks the root as built, which is how a
  // missing-input case drops inputs through `omit` instead.
  mutation?: Mutation;
  // Additional workflow copies changed to make a multi-file fixture.
  extraMutations?: Readonly<Record<string, Mutation>>;
  omit?: readonly string[];
  expected: readonly Expectation[];
}

function scenarioMutations(
  scenario: RuleCase,
): Readonly<Record<string, Mutation>> {
  return {
    ...scenario.extraMutations,
    ...(scenario.mutation === undefined
      ? {}
      : { [scenario.path]: scenario.mutation }),
  };
}

// Removes the first checkout step of one job and leaves the rest of the copy as it
// is, so a required job that loses its own checkout is the only change.
function removeJobCheckout(text: string, jobId: string): string {
  const job = anchored(text, `\n  ${jobId}:\n`);
  const step = text.indexOf('\n      - uses: actions/checkout@', job);
  assert.notEqual(step, -1, `fixture anchor not found: checkout in ${jobId}`);
  const end = text.indexOf('\n      - ', step + 1);
  assert.notEqual(
    end,
    -1,
    `fixture anchor not found: step after ${jobId}'s checkout`,
  );
  return text.slice(0, step) + text.slice(end);
}

// Replaces one line inside a single named step, so a fixture cannot touch another step.
function replaceInStep(
  text: string,
  stepName: string,
  from: string,
  to: string,
): string {
  const name = `      - name: ${stepName}\n`;
  const start = anchored(text, name);
  const next = text.indexOf('\n      - ', start + name.length);
  const end = next === -1 ? text.length : next;
  const step = text.slice(start, end);
  assert.ok(
    step.includes(from),
    `fixture anchor not found in ${stepName}: ${JSON.stringify(from)}`,
  );
  return text.slice(0, start) + step.split(from).join(to) + text.slice(end);
}

// Replaces text inside one root job only, so a fixture cannot touch a sibling
// job that carries the same line.
function replaceInJob(
  text: string,
  jobId: string,
  from: string,
  to: string,
): string {
  const header = `\n  ${jobId}:\n`;
  const start = anchored(text, header) + 1;
  const next = text.slice(start + header.length - 1).search(/\n {2}\S/);
  const end = next === -1 ? text.length : start + header.length - 1 + next;
  const job = text.slice(start, end);
  assert.ok(
    job.includes(from),
    `fixture anchor not found in job ${jobId}: ${JSON.stringify(from)}`,
  );
  return text.slice(0, start) + job.split(from).join(to) + text.slice(end);
}

// The first path listed by one test part of the real pnpm-boundary.yml, for
// fixture mutations that must touch a part without hardcoding a test file.
function testPartFirstPath(text: string, part: string): string {
  const header = `          - shard: ${part}\n            check-groups: test\n            test-files: |-\n`;
  const at = anchored(text, header) + header.length;
  const first = /^ {14}(tests\/\S+\.test\.mts)$/m.exec(text.slice(at))?.[1];
  assert.ok(first, `no test file listed by ${part}`);
  return first;
}

// Each case mutates one copy and names the messages its rule must raise, so
// every assertion of the replaced tests has a violating fixture. Every anchor
// is checked against the real file when the fixture is built.
const RULE_CASES: readonly RuleCase[] = [
  // RWA004: duplicate-evidence-skip guard (replaced post-merge test 14).
  {
    ruleId: 'RWA004',
    name: 'an EXISTING_STATUS applied check missing from the duplicate-evidence guard',
    path: ROOT_CLEANUP,
    mutation: {
      from: '[ "$EXISTING_STATUS" = "applied" ]',
      to: '[ "$EXISTING_STATUS" = "done" ]',
    },
    expected: [
      { message: "guard must still check the prior comment's EXISTING_STATUS" },
    ],
  },
  {
    ruleId: 'RWA004',
    name: 'a current-run STATUS applied check missing from the duplicate-evidence guard',
    path: ROOT_CLEANUP,
    mutation: {
      from: '{ [ "$STATUS" = "applied" ] || [ "$STATUS" = "clean" ]; }',
      to: '{ [ "$STATUS" = "clean" ]; }',
    },
    expected: [
      {
        message:
          "guard must also check the current run's own STATUS, not only EXISTING_STATUS",
      },
    ],
  },
  {
    ruleId: 'RWA004',
    name: 'a current-run STATUS clean check missing from the duplicate-evidence guard',
    path: ROOT_CLEANUP,
    mutation: {
      from: '[ "$STATUS" = "clean" ]',
      to: '[ "$STATUS" = "pending" ]',
    },
    expected: [
      {
        message:
          'guard must also check STATUS = clean, not only EXISTING_STATUS',
      },
    ],
  },
  {
    ruleId: 'RWA004',
    name: 'a duplicate-evidence guard renamed away',
    path: ROOT_CLEANUP,
    mutation: {
      from: 'if [ -n "$EXISTING" ] \\',
      to: 'if [ -n "$EXISTING_RENAMED" ] \\',
    },
    expected: [{ message: 'must keep the duplicate-evidence-skip guard' }],
  },
  {
    ruleId: 'RWA004',
    name: 'a duplicate-evidence guard truncated before its closing "; then"',
    path: ROOT_CLEANUP,
    mutation: { truncateAfter: 'if [ -n "$EXISTING" ] \\' },
    expected: [{ message: 'guard must be closed with "; then"' }],
  },
  // RWA004: duplicate-evidence skip block (replaced post-merge test 49).
  {
    ruleId: 'RWA004',
    name: 'a skip block with no $STATUS reference',
    path: ROOT_CLEANUP,
    mutation: {
      from: '{ [ "$STATUS" = "applied" ] || [ "$STATUS" = "clean" ]; }',
      to: '{ true; }',
    },
    expected: [{ prefix: 'skip block must reference $STATUS at least twice' }],
  },
  {
    ruleId: 'RWA004',
    name: 'a duplicate-evidence skip comment block renamed away',
    path: ROOT_CLEANUP,
    mutation: {
      from: '# Avoid duplicate evidence comments',
      to: '# Skip evidence comments',
    },
    expected: [
      { message: 'must keep the duplicate-evidence-skip comment block' },
    ],
  },
  {
    ruleId: 'RWA004',
    name: 'a BODY=$(printf anchor missing after the skip block',
    path: ROOT_CLEANUP,
    mutation: { from: 'BODY=$(printf', to: 'BODY=$(echo' },
    expected: [
      { message: 'must keep the BODY=$(printf anchor after the skip block' },
    ],
  },
  // RWA004: workflow_dispatch merged-PR guard (replaced post-merge test 76).
  {
    ruleId: 'RWA004',
    name: 'a merged-PR guard step renamed away',
    path: ROOT_CLEANUP,
    mutation: {
      from: 'name: Require a merged PR for workflow_dispatch',
      to: 'name: Check the PR',
    },
    expected: [
      { message: 'must define the workflow_dispatch merged-PR guard step' },
    ],
  },
  {
    ruleId: 'RWA004',
    name: 'a merged-PR guard placed after the F4 cleanup step',
    path: ROOT_CLEANUP,
    mutation: {
      from: 'name: Require a merged PR for workflow_dispatch',
      to: 'name: Run F4 cleanup (server-side fallback)\n      - name: Require a merged PR for workflow_dispatch',
    },
    expected: [{ message: 'guard step must run before the F4 cleanup step' }],
  },
  {
    ruleId: 'RWA004',
    name: 'a merged-PR guard step without its event condition',
    path: ROOT_CLEANUP,
    mutation: {
      from: "name: Require a merged PR for workflow_dispatch\n        if: github.event_name == 'workflow_dispatch'",
      to: "name: Require a merged PR for workflow_dispatch\n        if: github.event_name == 'push'",
    },
    expected: [{ message: 'guard step must be gated on workflow_dispatch' }],
  },
  {
    ruleId: 'RWA004',
    name: 'a PR_NUMBER guard that only logs before running gh',
    path: ROOT_CLEANUP,
    mutation: {
      from: 'refusing to look it up."\n              exit 1',
      to: 'refusing to look it up."\n              :',
    },
    expected: [
      {
        message:
          'guard step must reject a non-numeric PR_NUMBER with an ::error:: message and exit non-zero, not merely match the glob (#2979 review, Copilot)',
      },
    ],
  },
  {
    ruleId: 'RWA004',
    name: 'a gh pr view lookup that uses the unsupported merged field',
    path: ROOT_CLEANUP,
    mutation: {
      from: 'gh pr view "$PR_NUMBER" --json state --jq .state',
      to: 'gh pr view "$PR_NUMBER" --json merged --jq .merged',
    },
    expected: [
      {
        prefix:
          "guard step must look up the dispatched PR's state via a supported gh pr view JSON field",
      },
      {
        prefix:
          'guard step must not query the unsupported "merged" gh pr view JSON field',
      },
    ],
  },
  {
    ruleId: 'RWA004',
    name: 'a merged-state comparison removed from the guard step',
    path: ROOT_CLEANUP,
    mutation: {
      from: 'if [ "$STATE" != "MERGED" ]; then',
      to: 'if [ "$STATE" = "" ]; then',
    },
    expected: [
      { message: "guard step must fail when the PR's state is not MERGED" },
      {
        message:
          "guard step must exit non-zero when the PR's state is not MERGED",
      },
    ],
  },
  {
    ruleId: 'RWA004',
    name: 'a gh pr view lookup failure that does not exit non-zero',
    path: ROOT_CLEANUP,
    mutation: {
      from: 'refusing to run cleanup for it via workflow_dispatch."\n            exit 1',
      to: 'refusing to run cleanup for it via workflow_dispatch."\n            :',
    },
    expected: [
      {
        message:
          'guard step must exit non-zero when the gh pr view lookup itself fails',
      },
    ],
  },
  {
    ruleId: 'RWA004',
    name: 'a guard step with no clear ::error:: message',
    path: ROOT_CLEANUP,
    mutation: { from: '::error::', to: '::err::', all: true },
    expected: [
      { message: 'guard step must fail with a clear ::error:: message' },
    ],
  },
  // RWA004: checkout ref and checkout step (replaced post-merge test 149).
  {
    ruleId: 'RWA004',
    name: 'a checkout ref that is not pinned to the default branch on workflow_dispatch',
    path: ROOT_CLEANUP,
    mutation: {
      from: 'default_branch || github.sha }}',
      to: 'default_branch || github.ref }}',
    },
    expected: [{ prefix: 'checkout must pin ref:' }],
  },
  {
    ruleId: 'RWA004',
    name: 'a checkout step renamed away',
    path: ROOT_CLEANUP,
    mutation: { from: 'uses: actions/checkout', to: 'uses: actions/cache' },
    expected: [{ message: 'must keep its actions/checkout step' }],
  },
  {
    ruleId: 'RWA004',
    name: 'a checkout step without its fetch-depth input',
    path: ROOT_CLEANUP,
    mutation: { from: 'fetch-depth:', to: 'fetch-depth-removed:' },
    expected: [{ message: 'checkout step must keep its fetch-depth: input' }],
  },
  // RWA004: cleanup timeout, cleanup step, and evidence step (replaced test 174).
  {
    ruleId: 'RWA004',
    name: 'two job-level timeouts before the cleanup step',
    path: ROOT_CLEANUP,
    mutation: {
      from: '    timeout-minutes: 10\n    steps:',
      to: '    timeout-minutes: 10\n    timeout-minutes: 10\n    steps:',
    },
    expected: [
      {
        message:
          'must set exactly one job timeout-minutes before the cleanup step',
      },
    ],
  },
  {
    ruleId: 'RWA004',
    name: 'a cleanup step timeout that is not below the job timeout',
    path: ROOT_CLEANUP,
    mutation: {
      from: '    timeout-minutes: 10\n    steps:',
      to: '    timeout-minutes: 8\n    steps:',
    },
    expected: [{ message: 'cleanup timeout 8 must be below job timeout 8' }],
  },
  {
    ruleId: 'RWA004',
    name: 'a cleanup step timeout other than 8 minutes',
    path: ROOT_CLEANUP,
    mutation: { from: 'timeout-minutes: 8', to: 'timeout-minutes: 9' },
    expected: [{ message: 'cleanup step timeout must be 8 minutes' }],
  },
  {
    ruleId: 'RWA004',
    name: 'a cleanup step without any step-level timeout',
    path: ROOT_CLEANUP,
    mutation: {
      from: 'timeout-minutes: 8',
      to: 'timeout-minutes-removed: 8',
    },
    expected: [{ message: 'cleanup step must set timeout-minutes' }],
  },
  {
    ruleId: 'RWA004',
    name: 'a cleanup step renamed away',
    path: ROOT_CLEANUP,
    mutation: {
      from: 'name: Run F4 cleanup (server-side fallback)',
      to: 'name: Run cleanup',
    },
    expected: [
      { message: 'must still define the F4 cleanup step' },
      { message: 'must define the cleanup step' },
    ],
  },
  {
    ruleId: 'RWA004',
    name: 'a template cleanup step without the profile and manager guard',
    path: TEMPLATE_CLEANUP,
    mutation: {
      from: "if: steps.profile.outputs.profile != 'instructions-only' && steps.manager.outputs.manager != 'ambiguous'",
      to: 'if: true',
    },
    expected: [
      { message: 'cleanup step must keep the profile/manager skip guard' },
    ],
  },
  {
    ruleId: 'RWA004',
    name: 'an evidence step renamed away',
    path: ROOT_CLEANUP,
    mutation: {
      from: 'name: Post cleanup evidence comment',
      to: 'name: Post comment',
    },
    expected: [{ message: 'must define the evidence step after cleanup' }],
  },
  {
    ruleId: 'RWA004',
    name: 'an evidence step that does not run on always()',
    path: ROOT_CLEANUP,
    mutation: {
      from: "if: always() && steps.cleanup.outcome != 'skipped'",
      to: 'if: always()',
    },
    expected: [
      {
        message:
          'evidence step must run on always() unless cleanup was skipped',
      },
    ],
  },
  {
    ruleId: 'RWA004',
    name: 'an evidence step without a run script',
    path: ROOT_CLEANUP,
    mutation: { from: 'run: |', to: 'run: >', all: true },
    expected: [{ message: 'evidence step must have a run script' }],
  },
  {
    ruleId: 'RWA004',
    name: 'an evidence PR_NUMBER without the workflow_dispatch input fallback',
    path: ROOT_CLEANUP,
    mutation: {
      from: `PR_NUMBER: \${{ steps.cleanup.outputs.pr_number || github.event.pull_request.number || github.event.inputs.pr_number }}`,
      to: `PR_NUMBER: \${{ steps.cleanup.outputs.pr_number || github.event.pull_request.number }}`,
    },
    expected: [
      { message: 'evidence PR_NUMBER must fall back to the event expression' },
    ],
  },
  {
    ruleId: 'RWA004',
    name: 'an evidence step that calls gh api before the empty PR_NUMBER exit',
    path: ROOT_CLEANUP,
    mutation: {
      from: '          if [ -z "$PR_NUMBER" ]; then\n            echo "::notice::No PR number is available',
      to: '          if [ -z "$PR_NUMBER_EMPTY" ]; then\n            echo "::notice::No PR number is available',
    },
    expected: [{ message: 'empty PR_NUMBER exit must precede gh api' }],
  },
  {
    ruleId: 'RWA004',
    name: 'an empty-status branch that never assigns STATUS=timeout',
    path: ROOT_CLEANUP,
    mutation: { from: 'STATUS="timeout"', to: 'STATUS="unknown"' },
    expected: [
      {
        message:
          'STATUS=timeout must be assigned inside the empty-status branch, before the duplicate-evidence skip',
      },
    ],
  },
  {
    ruleId: 'RWA004',
    name: 'an empty-status branch missing its zero-count tokens',
    path: ROOT_CLEANUP,
    mutation: {
      from: '            APPLIED=0\n            FAILED=0\n            SKIPPED=0\n            BLOCKED=0\n            RETRY_ATTEMPTS=0\n            RETRY_BOUND_EXHAUSTED=false\n            NOTES_ROW="| Notes',
      to: '            NOTES_ROW="| Notes',
    },
    expected: [
      {
        message:
          'empty-status branch must include APPLIED=0 before the skip guard',
      },
      {
        message:
          'empty-status branch must include FAILED=0 before the skip guard',
      },
      {
        message:
          'empty-status branch must include SKIPPED=0 before the skip guard',
      },
      {
        message:
          'empty-status branch must include BLOCKED=0 before the skip guard',
      },
      {
        message:
          'empty-status branch must include RETRY_ATTEMPTS=0 before the skip guard',
      },
      {
        message:
          'empty-status branch must include RETRY_BOUND_EXHAUSTED=false before the skip guard',
      },
    ],
  },
  // RWA001: required status checks (replaced actions-usage test 1477).
  {
    ruleId: 'RWA001',
    name: 'a required check that stops triggering on pull_request',
    path: '.github/workflows/lint.yml',
    mutation: {
      from: '\n  pull_request:\n',
      to: '\n  pull_request_renamed:\n',
    },
    expected: [{ message: 'must trigger on pull_request' }],
  },
  {
    ruleId: 'RWA001',
    name: 'a required check whose trigger gains a path filter',
    path: '.github/workflows/lint.yml',
    mutation: {
      from: '\n  pull_request:\n',
      to: '\n  pull_request:\n    paths:\n      - "src/**"\n',
    },
    expected: [{ prefix: 'pull_request trigger must not gain a path filter' }],
  },
  {
    ruleId: 'RWA001',
    name: 'a required check whose job id changes',
    path: '.github/workflows/lint.yml',
    mutation: {
      from: '\n  lint:\n    runs-on: ubuntu-latest',
      to: '\n  lint-renamed:\n    runs-on: ubuntu-latest',
    },
    expected: [
      { message: 'must keep required job id lint' },
      { message: 'job lint not found' },
    ],
  },
  {
    ruleId: 'RWA001',
    name: 'a required check job that declares its own display name',
    path: '.github/workflows/lint.yml',
    mutation: {
      from: '\n  lint:\n    runs-on: ubuntu-latest',
      to: '\n  lint:\n    name: Lint\n    runs-on: ubuntu-latest',
    },
    expected: [{ prefix: 'job lint must not declare its own display name' }],
  },
  {
    ruleId: 'RWA001',
    name: 'a required check job that spells its display name with a space before the colon',
    path: '.github/workflows/lint.yml',
    mutation: {
      from: '\n  lint:\n    runs-on: ubuntu-latest',
      to: '\n  lint:\n    name : Lint\n    runs-on: ubuntu-latest',
    },
    expected: [{ prefix: 'job lint must not declare its own display name' }],
  },
  {
    ruleId: 'RWA001',
    name: 'the advisory check trigger renamed away from pull_request_target',
    path: ROOT_ADVISORY,
    mutation: {
      from: '\n  pull_request_target:\n',
      to: '\n  pull_request_renamed:\n',
    },
    expected: [{ message: 'must trigger on pull_request_target' }],
  },
  {
    ruleId: 'RWA001',
    name: 'a required check job id written as a quoted YAML key',
    path: '.github/workflows/lint.yml',
    mutation: {
      from: '\n  lint:\n    runs-on: ubuntu-latest',
      to: "\n  'lint':\n    runs-on: ubuntu-latest",
    },
    expected: [
      { message: 'must keep required job id lint' },
      { message: 'job lint not found' },
    ],
  },
  // RWA002: pull_request concurrency (replaced actions-usage test 1547).
  {
    ruleId: 'RWA002',
    name: 'a pull_request inventory below five workflows',
    path: '.github/workflows/lint.yml',
    violationPath: '.github/workflows',
    omit: ROOT_WORKFLOWS.filter(
      (path) => path !== '.github/workflows/lint.yml',
    ),
    expected: [
      { prefix: 'expected >= 5 pull_request-triggered workflows, found' },
    ],
  },
  {
    ruleId: 'RWA002',
    name: 'a pull_request workflow without an effective cancel-in-progress',
    path: '.github/workflows/lint.yml',
    mutation: {
      from: '  cancel-in-progress: true',
      to: '  cancel-in-progress: false',
    },
    expected: [
      {
        prefix:
          'must declare an effective cancel-in-progress concurrency setting',
      },
    ],
  },
  {
    ruleId: 'RWA002',
    name: 'a pull_request reusable-workflow caller that declares a sibling job',
    path: '.github/workflows/pnpm-boundary-node22-floor.yml',
    mutation: {
      transform: (text: string) => {
        const withPullRequest = addPullRequestTriggerToFloorCaller(text);
        const jobs = '\njobs:\n';
        assert.ok(withPullRequest.includes(jobs), 'jobs anchor not found');
        return withPullRequest.replace(
          jobs,
          `${jobs}  sibling:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo sibling\n`,
        );
      },
    },
    expected: [
      {
        prefix:
          'calls pnpm-boundary.yml as a reusable workflow, but declares 2 jobs',
      },
    ],
  },
  {
    ruleId: 'RWA002',
    name: 'a reusable-workflow callee that declares no effective cancel-in-progress',
    path: '.github/workflows/pnpm-boundary.yml',
    extraMutations: {
      [PNPM_BOUNDARY_FLOOR]: {
        from: '\n  workflow_dispatch:\n',
        to: '\n  pull_request:\n',
      },
    },
    violationPath: '.github/workflows/pnpm-boundary-node22-floor.yml',
    mutation: {
      from: `cancel-in-progress: \${{ startsWith(github.ref, 'refs/pull/') }}`,
      to: 'cancel-in-progress: false',
    },
    expected: [
      {
        message:
          'calls pnpm-boundary.yml as a reusable workflow, but pnpm-boundary.yml declares no effective cancel-in-progress for it to inherit',
      },
    ],
  },
  // RWA003: runner contracts (replaced actions-usage tests 1612, 1624, 1638, 1655).
  {
    ruleId: 'RWA003',
    name: 'a pnpm-boundary shard runner fallback that is not ubuntu-latest',
    path: '.github/workflows/pnpm-boundary.yml',
    mutation: {
      transform: (text: string) =>
        replaceInJob(
          text,
          'pnpm-boundary-group',
          "inputs.runner || 'ubuntu-latest'",
          "inputs.runner || 'ubuntu-slim'",
        ),
    },
    expected: [
      {
        prefix:
          "the pnpm-boundary-group job's runs-on fallback must be ubuntu-latest",
      },
    ],
  },
  {
    ruleId: 'RWA003',
    name: 'a pnpm-boundary full-run runner fallback that is not ubuntu-latest',
    path: '.github/workflows/pnpm-boundary.yml',
    mutation: {
      transform: (text: string) =>
        replaceInJob(
          text,
          'pnpm-boundary-full',
          "inputs.runner || 'ubuntu-latest'",
          "inputs.runner || 'ubuntu-slim'",
        ),
    },
    expected: [
      {
        prefix:
          "the pnpm-boundary-full job's runs-on fallback must be ubuntu-latest",
      },
    ],
  },
  {
    ruleId: 'RWA003',
    name: 'a pnpm-boundary suite job renamed away',
    path: '.github/workflows/pnpm-boundary.yml',
    mutation: {
      from: '\n  pnpm-boundary-full:\n',
      to: '\n  pnpm-boundary-entire:\n',
    },
    expected: [{ message: 'job pnpm-boundary-full not found' }],
  },
  {
    ruleId: 'RWA003',
    name: 'a Node 22 floor lane without its ubuntu-latest runner input',
    path: '.github/workflows/pnpm-boundary-node22-floor.yml',
    mutation: {
      from: '      runner: ubuntu-latest',
      to: '      runner: ubuntu-slim',
    },
    expected: [
      {
        prefix: "the job's with: block must pass runner: ubuntu-latest",
      },
    ],
  },
  {
    ruleId: 'RWA003',
    name: 'a declared runner default other than ubuntu-slim',
    path: '.github/workflows/pnpm-boundary.yml',
    mutation: {
      from: '        default: ubuntu-slim',
      to: '        default: ubuntu-latest',
    },
    expected: [
      {
        message:
          'inputs.runner.default must stay ubuntu-slim -- the documented default for downstream workflow_call callers in docs/customization.md (#3665)',
      },
    ],
  },
  {
    ruleId: 'RWA003',
    name: 'a lint job moved to ubuntu-slim',
    path: '.github/workflows/lint.yml',
    mutation: {
      from: '    runs-on: ubuntu-latest',
      to: '    runs-on: ubuntu-slim',
    },
    expected: [
      {
        prefix:
          'the lint job must use ubuntu-latest; ubuntu-slim has a hard 15-minute cap',
      },
    ],
  },
  // RWA005: advisory-convergence workflow contracts (replaced
  // the static tests of the advisory-convergence comment workflow).
  {
    ruleId: 'RWA005',
    name: 'a required gate job id renamed away',
    path: ROOT_ADVISORY,
    mutation: {
      from: '\n  idd-advisory-convergence:\n',
      to: '\n  idd-advisory-convergence-x:\n',
    },
    expected: [
      { message: 'must keep job id idd-advisory-convergence' },
      { message: 'must keep the required gate job' },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a required gate whose manual re-check no longer runs it',
    path: ROOT_ADVISORY,
    mutation: {
      from: `    if: \${{ !cancelled() }}`,
      to: `    if: \${{ always() }}`,
    },
    expected: [
      { message: 'manual re-checks must still run the required gate' },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe workflow renamed away',
    path: ROOT_PROBE,
    mutation: {
      from: 'name: IDD self-waiver token-scope probe',
      to: 'name: IDD probe',
    },
    expected: [{ message: 'probe must keep its workflow name' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe that triggers on something other than issue_comment',
    path: TEMPLATE_PROBE,
    mutation: { from: '  issue_comment:', to: '  pull_request:' },
    expected: [
      { message: 'probe must use only issue_comment' },
      {
        message: 'probe must not expose another trigger or selected ref',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe that also handles edited comments',
    path: ROOT_PROBE,
    mutation: { from: 'types: [created]', to: 'types: [edited]' },
    expected: [
      {
        message: 'probe must run only for newly created comments',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a required gate that also triggers on issue_comment',
    path: ROOT_ADVISORY,
    mutation: {
      from: '  pull_request_target:',
      to: '  pull_request_target:\n  issue_comment:',
    },
    expected: [{ message: 'on: must not include issue_comment' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a required gate that keeps the transitional pull_request trigger',
    path: ROOT_ADVISORY,
    mutation: {
      from: '  pull_request_target:',
      to: '  pull_request:\n  pull_request_target:',
    },
    expected: [
      {
        message:
          'on: must no longer include the transitional pull_request trigger',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a required gate that drops pull_request_target',
    path: ROOT_ADVISORY,
    mutation: {
      from: '  pull_request_target:',
      to: '  pull_request_target_removed:',
    },
    expected: [
      { message: 'on: must still include pull_request_target' },
      { message: 'on: must include pull_request_target' },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a required gate that adds pull_request_review',
    path: ROOT_ADVISORY,
    mutation: {
      from: '  pull_request_target:',
      to: '  pull_request_target:\n  pull_request_review:',
    },
    expected: [
      {
        message:
          'on: must not include pull_request_review (moved to the companion workflow)',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a required gate that adds pull_request_review_comment',
    path: ROOT_ADVISORY,
    mutation: {
      from: '  pull_request_target:',
      to: '  pull_request_target:\n  pull_request_review_comment:',
    },
    expected: [{ message: 'on: must not include pull_request_review_comment' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a required gate checkout that is not pinned to main',
    path: ROOT_ADVISORY,
    mutation: { from: 'ref: main', to: 'ref: feature', all: true },
    expected: [{ message: 'checkout must stay pinned to ref: main' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a self-waiver job that loses pull-requests: write',
    path: ROOT_ADVISORY,
    mutation: {
      from: 'pull-requests: write',
      to: 'pull-requests: read',
      all: true,
    },
    expected: [{ includes: 'must keep pull-requests: write' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a self-waiver job that loses checks: read',
    path: ROOT_ADVISORY,
    mutation: { from: 'checks: read', to: 'checks: none', all: true },
    expected: [
      {
        includes:
          'idd-advisory-convergence-self-waiver job must keep checks: read',
      },
      { includes: 'idd-advisory-convergence job must keep checks: read' },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a self-waiver job that loses statuses: read',
    path: ROOT_ADVISORY,
    mutation: { from: 'statuses: read', to: 'statuses: none', all: true },
    expected: [
      {
        includes:
          'idd-advisory-convergence-self-waiver job must keep statuses: read',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a waiver-invoking job that loses actions: read',
    path: TEMPLATE_ADVISORY,
    mutation: { from: 'actions: read', to: 'actions: none', all: true },
    expected: [{ includes: 'must keep actions: read' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe that admits any author association',
    path: TEMPLATE_PROBE,
    mutation: {
      from: "github.event.comment.author_association == 'COLLABORATOR'",
      to: "github.event.comment.author_association == 'NONE'",
    },
    expected: [
      {
        message:
          'job must require a PR, the exact command, and a trusted author association',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe whose PR number comes from a caller input',
    path: ROOT_PROBE,
    mutation: {
      from: `PR_NUMBER: \${{ github.event.issue.number }}`,
      to: `PR_NUMBER: \${{ inputs.pr }}`,
    },
    expected: [
      {
        message: 'PR number must come only from the issue_comment event',
      },
      {
        message:
          'probe must not accept caller-selected inputs or execute checked-out content',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a template probe runner without the CI_RUNNER_LABEL fallback',
    path: TEMPLATE_PROBE,
    mutation: {
      from: "vars.CI_RUNNER_LABEL || 'ubuntu-slim'",
      to: "vars.CI_RUNNER_LABEL || 'ubuntu-latest'",
    },
    expected: [
      {
        message:
          'runner must keep the CI_RUNNER_LABEL and ubuntu-slim fallback',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a root probe runner that is not ubuntu-slim',
    path: ROOT_PROBE,
    mutation: {
      from: 'runs-on: ubuntu-slim',
      to: 'runs-on: ubuntu-latest',
    },
    expected: [{ message: 'probe runner must be ubuntu-slim' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe that reads the comment body without an environment variable',
    path: ROOT_PROBE,
    mutation: {
      from: `COMMENT_BODY: \${{ github.event.comment.body }}`,
      to: 'COMMENT_BODY: static',
    },
    expected: [
      {
        message: 'comment text must be passed through an environment variable',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe that authenticates with a non-run token',
    path: ROOT_PROBE,
    mutation: {
      from: `GH_TOKEN: \${{ github.token }}`,
      to: `GH_TOKEN: \${{ secrets.TOKEN }}`,
    },
    expected: [
      {
        message: "probe must authenticate gh with this run's GITHUB_TOKEN",
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe that queries a fixed repository',
    path: ROOT_PROBE,
    mutation: {
      from: '--repo "$GITHUB_REPOSITORY"',
      to: '--repo "owner/repo"',
      all: true,
    },
    expected: [{ message: 'probe must query the current repository' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe that interpolates the comment into its shell command',
    path: ROOT_PROBE,
    mutation: {
      from: 'READ_SCOPE_EVIDENCE=$(gh pr view "$PR_NUMBER"',
      to: `READ_SCOPE_EVIDENCE=$(gh pr view "\${{ github.event.comment.body }}"`,
    },
    expected: [
      {
        message: 'comment text must not be interpolated into a shell command',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe whose exact-command guard is removed',
    path: ROOT_PROBE,
    mutation: {
      from: `if [[ "$COMMENT_BODY" != '/idd-probe-token-scopes' ]]; then`,
      to: 'if false; then',
    },
    expected: [
      {
        message:
          'shell must case-sensitively reject non-exact commands before API reads',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe that skips GH_HOST normalization',
    path: ROOT_PROBE,
    mutation: {
      from: `NORMALIZED_GH_HOST=$(printf '%s' "\${GH_HOST:-}"`,
      to: `NORMALIZED_GH_HOST=$(echo "\${GH_HOST:-}"`,
    },
    expected: [
      {
        message:
          'probe must normalize GH_HOST before gh runs without a local repository',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe that keeps a whitespace-only GH_HOST',
    path: ROOT_PROBE,
    mutation: {
      from: "sed 's/^[[:space:]]*//; s/[[:space:]]*$//'",
      to: 'cat',
    },
    expected: [
      {
        message: 'probe must treat whitespace-only GH_HOST as unset',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe that does not derive the gh host from the server URL',
    path: ROOT_PROBE,
    mutation: {
      from: 'export GH_HOST="$NORMALIZED_GH_HOST"',
      to: 'export GH_HOST="fixed.example"',
    },
    expected: [
      {
        message: 'probe must derive the gh host from the Actions server URL',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe that no longer queries gh pr view',
    path: ROOT_PROBE,
    mutation: { from: 'gh pr view', to: 'gh pr list', all: true },
    expected: [{ message: 'probe must query gh pr view' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe that drops a missing-linked-issue report',
    path: ROOT_PROBE,
    mutation: {
      from: 'has no linked closing issue',
      to: 'has no linked issue',
    },
    expected: [
      { message: 'probe must report when it has no linked closing issue' },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe without its read-only success summary',
    path: ROOT_PROBE,
    mutation: {
      from: 'Read-only self-waiver query probe succeeded for PR',
      to: 'Query succeeded for PR',
    },
    expected: [{ message: 'probe must print its read-only success summary' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe that mentions a forbidden write command',
    path: ROOT_PROBE,
    mutation: {
      from: `GH_TOKEN: \${{ github.token }}`,
      to: `GH_TOKEN: \${{ github.token }}\n          NOTE: gh api`,
    },
    expected: [
      {
        message: 'probe must use only the read-only linked-issue GraphQL query',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe that widens its read scopes',
    path: ROOT_PROBE,
    mutation: {
      from: '      pull-requests: read',
      to: '      pull-requests: write',
    },
    expected: [
      {
        message: 'probe must grant exactly the six requested read-only scopes',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe that loses its default-branch trigger note',
    path: ROOT_PROBE,
    mutation: {
      from: `# issue_comment uses the workflow definition from the repository's default branch.`,
      to: '# note removed',
    },
    expected: [{ message: 'probe must keep its default-branch trigger note' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe job id renamed away',
    path: ROOT_PROBE,
    mutation: {
      from: '  probe-self-waiver-token-scopes:',
      to: '  probe-renamed:',
    },
    expected: [
      { message: 'probe must keep its job id' },
      { message: 'workflow must contain the token-scope probe job' },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe that declares the required job id',
    path: ROOT_PROBE,
    mutation: {
      from: '  probe-self-waiver-token-scopes:',
      to: '  idd-advisory-convergence:\n  probe-self-waiver-token-scopes:',
    },
    expected: [{ message: 'probe must not declare the required job id' }],
  },
  {
    ruleId: 'RWA005',
    name: 'an onboarding guide without its waiver probe section',
    path: ONBOARDING_GUIDE,
    mutation: { from: '### Waiver probe', to: '### Probe' },
    expected: [
      { message: 'onboarding guide must explain the token-scope probe' },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'an onboarding guide table without pull-requests: read',
    path: ONBOARDING_GUIDE,
    mutation: {
      from: '`pull-requests: read`',
      to: '`pull-requests: none`',
      all: true,
    },
    expected: [
      { message: 'onboarding guide table must include pull-requests: read' },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'an onboarding guide that stops calling the probe non-required',
    path: ONBOARDING_GUIDE,
    mutation: {
      from: 'non-required',
      to: 'optional',
      all: true,
    },
    expected: [
      { message: 'onboarding guide must describe the probe as non-required' },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'an onboarding guide that drops the private-access caveat',
    path: ONBOARDING_GUIDE,
    mutation: {
      from: 'Public success does not prove private access',
      to: 'Public success is fine',
    },
    expected: [
      {
        message:
          'onboarding guide must say public success does not prove private access',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a comment-refresh job that reuses the required job id',
    path: ROOT_COMMENT,
    mutation: {
      from: '\n  refresh-if-idd-originated:\n',
      to: '\n  idd-advisory-convergence:\n',
    },
    expected: [
      { message: 'must not reuse the required job id' },
      { message: 'must keep the refresh-if-idd-originated job' },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a template comment-refresh without pull_request_review_comment',
    path: TEMPLATE_COMMENT,
    mutation: {
      from: '  pull_request_review_comment:',
      to: '  pull_request_review_comment_removed:',
    },
    expected: [
      { message: 'must keep the pull_request_review_comment trigger' },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a comment-refresh that no longer calls the rerun helper',
    path: ROOT_COMMENT,
    mutation: {
      from: 'rerun-advisory-convergence',
      to: 'rerun-removed',
      all: true,
    },
    expected: [{ message: 'must keep the rerun helper' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a comment-refresh that no longer classifies origin',
    path: ROOT_COMMENT,
    mutation: {
      from: 'review-comment-origin',
      to: 'origin-removed',
      all: true,
    },
    expected: [{ message: 'must keep the review-comment origin classifier' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a comment-refresh that cancels an in-flight refresh',
    path: ROOT_COMMENT,
    mutation: {
      from: 'cancel-in-progress: false',
      to: 'cancel-in-progress: true',
      all: true,
    },
    expected: [{ message: 'must not cancel an in-flight IDD refresh' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a comment-refresh without the issue_comment trigger',
    path: ROOT_COMMENT,
    mutation: {
      from: '  issue_comment:',
      to: '  issue_comment_removed:',
    },
    expected: [{ message: 'on: must include issue_comment' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a comment-refresh that no longer skips plain-issue comments',
    path: ROOT_COMMENT,
    mutation: {
      from: "if: github.event_name != 'issue_comment' || github.event.issue.pull_request != null",
      to: 'if: true',
    },
    expected: [{ message: 'must skip a plain-issue issue_comment event' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a comment-refresh PR number that ignores the issue event shape',
    path: ROOT_COMMENT,
    mutation: {
      from: `PR_NUMBER: \${{ github.event.pull_request.number || github.event.issue.number }}`,
      to: `PR_NUMBER: \${{ github.event.issue.number }}`,
      all: true,
    },
    expected: [{ message: 'PR_NUMBER must resolve from either event shape' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a comment-refresh without the pull_request_review trigger',
    path: ROOT_COMMENT,
    mutation: {
      from: '  pull_request_review:',
      to: '  pull_request_review_removed:',
    },
    expected: [{ message: 'on: must include pull_request_review' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a rerun step whose if: does not OR in pull_request_review',
    path: ROOT_COMMENT,
    mutation: {
      from: "if: github.event_name == 'pull_request_review' || (success()",
      to: 'if: (success()',
    },
    expected: [
      {
        message: "rerun step's if: must OR in pull_request_review explicitly",
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'an empty comment-refresh workflow file',
    path: ROOT_COMMENT,
    mutation: { replaceWith: '' },
    expected: [{ message: 'must not be empty' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a missing comment-refresh workflow file',
    path: ROOT_COMMENT,
    omit: [ROOT_COMMENT],
    expected: [{ message: 'required input is missing or unreadable' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a missing token-scope probe workflow file',
    path: ROOT_PROBE,
    omit: [ROOT_PROBE],
    expected: [{ message: 'required input is missing or unreadable' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a missing external-check-waiver helper',
    path: EXTERNAL_CHECK_WAIVER,
    omit: [EXTERNAL_CHECK_WAIVER],
    expected: [{ message: 'required input is missing or unreadable' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a comment-refresh debounce step renamed away',
    path: ROOT_COMMENT,
    mutation: {
      from: '- name: Check for newer qualifying event',
      to: '- name: Check newer',
      all: true,
    },
    expected: [
      {
        message: 'must have a "Check for newer qualifying event" debounce step',
      },
      {
        message: 'must keep the classify, debounce, and rerun steps',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a debounce step that exposes another id',
    path: ROOT_COMMENT,
    mutation: { from: 'id: debounce', to: 'id: other', all: true },
    expected: [{ message: 'debounce step must expose id: debounce' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a debounce step that no longer invokes its helper',
    path: ROOT_COMMENT,
    mutation: {
      from: 'advisory-comment-debounce',
      to: 'advisory-debounce-removed',
      all: true,
    },
    expected: [
      {
        message: 'must invoke the advisory-comment-debounce helper',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a rerun step that drops the idd_originated requirement',
    path: ROOT_COMMENT,
    mutation: {
      from: "(success() && steps.origin.outputs.idd_originated == 'true'",
      to: "(success() && steps.origin.outputs.idd_originated == 'false'",
    },
    expected: [
      {
        message: "rerun step's if: must still require idd_originated",
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a rerun step that runs even when the debounce step skipped',
    path: ROOT_COMMENT,
    mutation: {
      from: "steps.debounce.outputs.skip != 'true')",
      to: "steps.debounce.outputs.skip == 'true')",
    },
    expected: [
      {
        message: "rerun step's if: must require the debounce step did not skip",
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a debounce step that no longer excludes pull_request_review',
    path: ROOT_COMMENT,
    mutation: {
      from: "&& github.event_name != 'pull_request_review'",
      to: "&& github.event_name != 'issue_comment'",
    },
    expected: [
      {
        message:
          "debounce step's if: must explicitly exclude pull_request_review, not merely omit mentioning it",
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a rerun step without an explicit success() call',
    path: ROOT_COMMENT,
    mutation: {
      from: "if: github.event_name == 'pull_request_review' || (success() && ",
      to: "if: github.event_name == 'pull_request_review' || (",
    },
    expected: [
      {
        message:
          "rerun step's if: must call success() explicitly to suppress GitHub's implicit prepend",
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a rerun step whose review branch is gated by success()',
    path: ROOT_COMMENT,
    mutation: {
      from: "if: github.event_name == 'pull_request_review' ||",
      to: "if: success() && github.event_name == 'pull_request_review' ||",
    },
    expected: [
      {
        message:
          "rerun step's pull_request_review branch must not itself be gated by success()",
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a rerun step whose review branch is gated by debounce',
    path: ROOT_COMMENT,
    mutation: {
      from: "if: github.event_name == 'pull_request_review' ||",
      to: "if: github.event_name == 'pull_request_review' && steps.debounce.outputs.skip != 'true' ||",
    },
    expected: [
      {
        message:
          "rerun step's pull_request_review branch must not be gated by debounce.outputs.skip",
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a template comment-refresh rerun without the instructions-only exclusion',
    path: TEMPLATE_COMMENT,
    mutation: {
      from: "steps.profile.outputs.profile != 'instructions-only'",
      to: "steps.profile.outputs.profile == 'package-manager'",
      all: true,
    },
    expected: [
      {
        message: "rerun step's if: must still exclude instructions-only",
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a template self-waiver notice step renamed away',
    path: TEMPLATE_ADVISORY,
    mutation: {
      from: '- name: Notice when no helper runtime is configured',
      to: '- name: Notice renamed',
    },
    expected: [
      {
        message:
          'must keep a non-failing notice step for an unconfigured helper runtime',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a template self-waiver notice that is not gated on the allowlist',
    path: TEMPLATE_ADVISORY,
    mutation: {
      from: "if: steps.allowlist.outputs.touched == 'true' && steps.profile.outputs.profile == 'instructions-only'",
      to: "if: steps.profile.outputs.profile == 'instructions-only'",
    },
    expected: [
      {
        message:
          "notice step's if: must be gated on the allowlist touch result",
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a template self-waiver notice that fails the job',
    path: TEMPLATE_ADVISORY,
    mutation: {
      from: 'echo "::notice::helperRuntime.profile resolves to instructions-only',
      to: 'exit 1; echo "::notice::helperRuntime.profile resolves to instructions-only',
    },
    expected: [
      {
        message:
          'notice step must not fail the job (exit 1) for an unconfigured helper runtime',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a template self-waiver notice without a ::notice:: annotation',
    path: TEMPLATE_ADVISORY,
    mutation: {
      from: 'echo "::notice::helperRuntime.profile resolves to instructions-only',
      to: 'echo "::warning::helperRuntime.profile resolves to instructions-only',
    },
    expected: [
      {
        message: 'notice step must explain itself with a ::notice:: annotation',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a template self-waiver post step that does not exclude instructions-only',
    path: TEMPLATE_ADVISORY,
    mutation: {
      from: "steps.profile.outputs.profile != 'instructions-only'",
      to: "steps.profile.outputs.profile == 'package-manager'",
      all: true,
    },
    expected: [
      {
        message:
          "post step's if: must exclude instructions-only, not rely on the case statement's *) fallthrough",
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe whose query fields differ from the helper query',
    path: ROOT_PROBE,
    mutation: {
      from: ',baseRefName,statusCheckRollup',
      to: ',baseRefName,checkRuns',
    },
    expected: [
      {
        message: 'probe query fields must match fetchPullRequest exactly',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a helper query that reintroduces unsupported closing reference fields',
    path: EXTERNAL_CHECK_WAIVER,
    mutation: {
      from: "statusCheckRollup',",
      to: "statusCheckRollup,closingIssuesReferences',",
    },
    expected: [
      {
        message:
          'fetchPullRequest must request the exact supported gh pr view fields',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a helper query that invokes ghJson twice',
    path: EXTERNAL_CHECK_WAIVER,
    mutation: {
      from: 'return ghJson([',
      to: 'ghJson([]);\n  return ghJson([',
    },
    expected: [
      {
        message:
          'fetchPullRequest must make exactly one supported gh pr view query',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe that reintroduces unsupported closing reference fields',
    path: ROOT_PROBE,
    mutation: {
      from: ',baseRefName,statusCheckRollup',
      to: ',baseRefName,closingIssuesReferences,statusCheckRollup',
    },
    expected: [
      { message: 'probe must request the exact supported gh pr view fields' },
      { message: 'probe query fields must match fetchPullRequest exactly' },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe that calls gh pr view twice',
    path: ROOT_PROBE,
    mutation: {
      transform: (text: string) =>
        text.replace(
          'READ_SCOPE_EVIDENCE=$(gh pr view "$PR_NUMBER"',
          [
            'gh pr view "$PR_NUMBER" --repo "$GITHUB_REPOSITORY" --json number',
            '          READ_SCOPE_EVIDENCE=$(gh pr view "$PR_NUMBER"',
          ].join('\n'),
        ),
    },
    expected: [{ message: 'probe must query gh pr view exactly once' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe that omits the linked-issue GraphQL query',
    path: ROOT_PROBE,
    mutation: {
      from: 'closingIssuesReferences(first:1)',
      to: 'issues(first:1)',
    },
    expected: [
      {
        message: 'probe must use only the read-only linked-issue GraphQL query',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe that uses a GraphQL mutation for closing references',
    path: ROOT_PROBE,
    mutation: {
      from: 'query($owner:String!, $repo:String!, $number:Int!)',
      to: 'mutation($owner:String!, $repo:String!, $number:Int!)',
    },
    expected: [
      {
        message: 'probe must use only the read-only linked-issue GraphQL query',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe that supplies a second GraphQL query field',
    path: ROOT_PROBE,
    mutation: {
      transform: (text: string) =>
        text.replace(
          '-F number="$PR_NUMBER"); then',
          [
            '-F number="$PR_NUMBER" \\',
            "            -F query='mutation($owner:String!) { repository(owner:$owner) { id } }'); then",
          ].join('\n'),
        ),
    },
    expected: [
      {
        message: 'probe must use only the read-only linked-issue GraphQL query',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe that reads a different API endpoint',
    path: ROOT_PROBE,
    mutation: { from: 'gh api graphql', to: 'gh api repos/' },
    expected: [
      {
        message: 'probe must use only the read-only linked-issue GraphQL query',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe that accepts a malformed GraphQL errors field',
    path: ROOT_PROBE,
    mutation: {
      from: 'elif has("errors") and (.errors | type) != "array" then',
      to: 'elif false then',
    },
    expected: [
      {
        message:
          'probe must validate and derive the linked-issue result from returned nodes',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe that does not reject GraphQL errors',
    path: ROOT_PROBE,
    mutation: {
      from: 'elif ((.errors // []) | length) > 0 then',
      to: 'elif false then',
    },
    expected: [
      {
        message:
          'probe must validate and derive the linked-issue result from returned nodes',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe that accepts a linked issue without checking returned nodes',
    path: ROOT_PROBE,
    mutation: {
      from: 'any(.data.repository.pullRequest.closingIssuesReferences.nodes[]; .number > 0) | tostring',
      to: 'true | tostring',
    },
    expected: [
      {
        message:
          'probe must validate and derive the linked-issue result from returned nodes',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe whose node predicate survives only in a jq comment',
    path: ROOT_PROBE,
    mutation: {
      from: 'any(.data.repository.pullRequest.closingIssuesReferences.nodes[]; .number > 0) | tostring',
      to: [
        '# any(.data.repository.pullRequest.closingIssuesReferences.nodes[]; .number > 0) | tostring',
        '              true | tostring',
      ].join('\n'),
    },
    expected: [
      {
        message:
          'probe must validate and derive the linked-issue result from returned nodes',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe that reads a linked issue for the wrong PR number',
    path: ROOT_PROBE,
    mutation: {
      from: '-F number="$PR_NUMBER"',
      to: '-F number=9999',
    },
    expected: [
      { message: 'probe must query the current repository and PR identity' },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe that derives the GraphQL owner from a fixed repository',
    path: ROOT_PROBE,
    mutation: {
      from: `REPOSITORY_OWNER="\${GITHUB_REPOSITORY%%/*}"`,
      to: 'REPOSITORY_OWNER="fixed-owner"',
    },
    expected: [
      { message: 'probe must query the current repository and PR identity' },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe that type-converts repository identity GraphQL fields',
    path: ROOT_PROBE,
    mutation: {
      transform: (text: string) =>
        text
          .replaceAll(
            '-f owner="$REPOSITORY_OWNER"',
            '-F owner="$REPOSITORY_OWNER"',
          )
          .replaceAll(
            '-f repo="$REPOSITORY_NAME"',
            '-F repo="$REPOSITORY_NAME"',
          ),
    },
    expected: [
      { message: 'probe must query the current repository and PR identity' },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a template probe that diverges from its root copy',
    path: TEMPLATE_PROBE,
    mutation: {
      from: '          export GH_HOST="$NORMALIZED_GH_HOST"\n          READ_SCOPE_EVIDENCE=',
      to: '          export GH_HOST="$NORMALIZED_GH_HOST"\n          # The root copy has no matching comment.\n          READ_SCOPE_EVIDENCE=',
    },
    expected: [
      {
        message:
          'probe workflow must match its root copy except for the runner selector',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'an onboarding guide that no longer names the default branch',
    path: ONBOARDING_GUIDE,
    mutation: { from: 'default branch', to: 'trunk', all: true },
    expected: [{ message: 'onboarding guide must name the default branch' }],
  },
  {
    ruleId: 'RWA005',
    name: 'an onboarding guide that no longer names the issue_comment trigger',
    path: ONBOARDING_GUIDE,
    mutation: { from: 'issue_comment', to: 'comment event', all: true },
    expected: [
      {
        message: 'onboarding guide must name the issue_comment trigger',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'an onboarding guide that drops the post-on-target-PR instruction',
    path: ONBOARDING_GUIDE,
    mutation: {
      from: 'Post this on the target PR:',
      to: 'Run this somewhere:',
    },
    expected: [
      {
        message:
          'onboarding guide must say to post the command on the target PR',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'an onboarding guide that names a different probe workflow',
    path: ONBOARDING_GUIDE,
    mutation: {
      from: 'idd-advisory-convergence-probe.yml',
      to: 'probe-workflow.yml',
      all: true,
    },
    expected: [{ message: 'onboarding guide must name the probe workflow' }],
  },
  {
    ruleId: 'RWA005',
    name: 'an onboarding guide that drops the edits rule',
    path: ONBOARDING_GUIDE,
    mutation: {
      from: 'comments, edits, other text',
      to: 'comments, changes, other text',
    },
    expected: [
      {
        message: 'onboarding guide must say edits do not re-trigger the probe',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'an onboarding guide that drops the other-casing rule',
    path: ONBOARDING_GUIDE,
    mutation: {
      from: 'other casing',
      to: 'alternate letter case',
    },
    expected: [
      { message: 'onboarding guide must say other casing is rejected' },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'an onboarding guide that allows a ref input',
    path: ONBOARDING_GUIDE,
    mutation: {
      from: 'No ref input, checkout, PR code,',
      to: 'No inputs,',
    },
    expected: [
      {
        message:
          'onboarding guide must say the probe takes no ref input or checkout',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'an onboarding guide that drops the no-comment-write rule',
    path: ONBOARDING_GUIDE,
    mutation: { from: 'comment write', to: 'note write', all: true },
    expected: [
      {
        message:
          'onboarding guide must say the probe performs no comment write',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'an onboarding guide that drops the three read exercises',
    path: ONBOARDING_GUIDE,
    mutation: {
      from: 'Actions check, legacy status',
      to: 'Checks, status',
    },
    expected: [
      {
        message: 'onboarding guide must name the three read exercises',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'an onboarding guide that drops this run token-access note',
    path: ONBOARDING_GUIDE,
    mutation: {
      from: "this run's token access here",
      to: 'this token access there',
    },
    expected: [
      {
        message: "onboarding guide must describe this run's token access",
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'an onboarding guide that drops the denied-read remedy',
    path: ONBOARDING_GUIDE,
    mutation: {
      from: 'Denied reads point to token or',
      to: 'Failed reads point to token or',
    },
    expected: [
      {
        message:
          'onboarding guide must point denied reads at token or Actions settings',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'an onboarding guide without the issues: write scope',
    path: ONBOARDING_GUIDE,
    mutation: {
      from: '`issues: write`',
      to: '`issues: none`',
      all: true,
    },
    expected: [
      { message: 'onboarding guide must name the issues: write scope' },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'an onboarding guide without the pull-requests: write scope',
    path: ONBOARDING_GUIDE,
    mutation: {
      from: '`pull-requests: write`',
      to: '`pull-requests: none`',
      all: true,
    },
    expected: [
      {
        message: 'onboarding guide must name the pull-requests: write scope',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'an onboarding guide that narrows the trusted author associations',
    path: ONBOARDING_GUIDE,
    mutation: {
      from: '`OWNER`, `MEMBER`, or `COLLABORATOR`',
      to: '`OWNER` or `MEMBER`',
    },
    expected: [
      {
        message: 'onboarding guide must list the trusted author associations',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'an onboarding guide that shows a different command',
    path: ONBOARDING_GUIDE,
    mutation: {
      from: '```text\n/idd-probe-token-scopes\n```',
      to: '```text\n/probe\n```',
    },
    expected: [{ message: 'onboarding guide must show the exact command' }],
  },
  {
    ruleId: 'RWA005',
    name: 'an onboarding guide that drops the required-gate caveat',
    path: ONBOARDING_GUIDE,
    mutation: { from: 'required-gate change', to: 'gate change', all: true },
    expected: [
      {
        message: 'onboarding guide must say a required-gate change is needed',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe query whose jq filter no longer tests for a CheckRun',
    path: ROOT_PROBE,
    mutation: {
      from: '.__typename == "CheckRun"',
      to: '.__typename == "CheckRunX"',
    },
    expected: [
      {
        message:
          'probe must verify Actions and legacy status through gh pr view',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe that no longer reports a missing Actions check run',
    path: ROOT_PROBE,
    mutation: {
      from: 'has no Actions check run',
      to: 'has an Actions check run',
    },
    expected: [
      { message: 'probe must report when it has no Actions check run' },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe that no longer reports a missing legacy status context',
    path: ROOT_PROBE,
    mutation: {
      from: 'has no legacy status context',
      to: 'has a legacy status context',
    },
    expected: [
      { message: 'probe must report when it has no legacy status context' },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe without a permissions block to bound its trigger',
    path: ROOT_PROBE,
    mutation: { from: '\npermissions:', to: '\npermissions_x:' },
    expected: [{ message: 'on:/permissions: block not found' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a waiver-invoking copy whose helper is no longer named',
    path: TEMPLATE_ADVISORY,
    mutation: {
      from: 'external-check-waiver',
      to: 'external-check-renamed',
      all: true,
    },
    expected: [
      {
        includes:
          'must find idd-advisory-convergence-self-waiver as an external-check-waiver invoker',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a waiver-invoking job without checks: read (kurone-kito/idd-skill#3683)',
    path: TEMPLATE_ADVISORY,
    mutation: { from: 'checks: read', to: 'checks: none', all: true },
    expected: [
      { includes: 'must keep checks: read (kurone-kito/idd-skill#3683' },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a waiver-invoking job without statuses: read (kurone-kito/idd-skill#3683)',
    path: TEMPLATE_ADVISORY,
    mutation: { from: 'statuses: read', to: 'statuses: none', all: true },
    expected: [
      { includes: 'must keep statuses: read (kurone-kito/idd-skill#3683' },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a required gate that references the token-scope probe',
    path: ROOT_ADVISORY,
    mutation: {
      from: '  pull_request_target:',
      to: '  pull_request_target:\n  # probe_token_scopes',
    },
    expected: [{ message: 'must not reference the token-scope probe' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a template comment-refresh rerun that no longer excludes an ambiguous package manager',
    path: TEMPLATE_COMMENT,
    mutation: {
      from: "steps.manager.outputs.manager != 'ambiguous'",
      to: "steps.manager.outputs.manager != 'other'",
      all: true,
    },
    expected: [
      {
        message:
          "rerun step's if: must still exclude an ambiguous package manager",
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a rerun step whose review branch is gated by success() in the opposite order',
    path: ROOT_COMMENT,
    mutation: {
      from: "if: github.event_name == 'pull_request_review' ||",
      to: "if: github.event_name == 'pull_request_review' && success() ||",
    },
    expected: [
      {
        message:
          "rerun step's pull_request_review branch must not itself be gated by success()",
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a rerun step whose review branch is gated by the debounce skip output after it',
    path: ROOT_COMMENT,
    mutation: {
      from: "steps.debounce.outputs.skip != 'true')",
      to: "steps.debounce.outputs.skip != 'true' && github.event_name == 'pull_request_review')",
    },
    expected: [
      {
        message:
          "rerun step's pull_request_review branch must not be gated by debounce.outputs.skip",
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a comment-refresh whose debounce step runs after the rerun step',
    path: ROOT_COMMENT,
    mutation: {
      transform: (text: string) => {
        const debounce = anchored(
          text,
          '      - name: Check for newer qualifying event',
        );
        const rerun = anchored(text, '      - name: Rerun required HEAD check');
        const after = text.indexOf('\n      - ', rerun + 1);
        const end = after === -1 ? text.length : after;
        const debounceBlock = text.slice(debounce, rerun).replace(/\n$/, '');
        const rerunBlock = text.slice(rerun, end);
        return (
          text.slice(0, debounce) +
          rerunBlock +
          '\n' +
          debounceBlock +
          text.slice(end)
        );
      },
    },
    expected: [
      { message: 'steps must run in order: classify, debounce, rerun' },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a comment-refresh whose rerun step is renamed and whose review trigger is removed',
    path: ROOT_COMMENT,
    mutation: {
      transform: (text: string) => {
        anchored(text, '- name: Rerun required HEAD check');
        anchored(text, '  pull_request_review:');
        return text
          .replace('- name: Rerun required HEAD check', '- name: Rerun renamed')
          .replace('  pull_request_review:', '  pull_request_review_removed:');
      },
    },
    expected: [
      { message: 'must have a "Rerun required HEAD check" step' },
      { message: 'on: must include pull_request_review' },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a rerun step without its own PR_NUMBER while a later step has one',
    path: ROOT_COMMENT,
    mutation: {
      transform: (text: string) => {
        const rerun = anchored(text, '- name: Rerun required HEAD check');
        const after = text.indexOf('\n      - ', rerun + 1);
        const end = after === -1 ? text.length : after;
        assert.match(text.slice(rerun, end), /\n {10}PR_NUMBER: /);
        const body = text.slice(rerun, end).replace(/\n {10}PR_NUMBER: .*/, '');
        const extra = `\n      - name: Extra step\n        env:\n          PR_NUMBER: \${{ github.event.pull_request.number || github.event.issue.number }}\n        run: echo ok`;
        return text.slice(0, rerun) + body + extra + text.slice(end);
      },
    },
    expected: [
      { message: 'Rerun required HEAD check step must assign PR_NUMBER' },
    ],
  },
  {
    ruleId: 'RWA004',
    name: 'a checkout step without fetch-depth while a later step sets it',
    path: ROOT_CLEANUP,
    mutation: {
      transform: (text: string) => {
        anchored(text, '          fetch-depth: 1\n');
        const removed = text.replace('          fetch-depth: 1\n', '');
        const later = anchored(
          removed,
          '      - name: Post cleanup evidence comment',
        );
        return (
          removed.slice(0, later) +
          '      - name: Extra step\n        with:\n          fetch-depth: 1\n        run: echo ok\n' +
          removed.slice(later)
        );
      },
    },
    expected: [{ message: 'checkout step must keep its fetch-depth: input' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a missing onboarding guide',
    path: ONBOARDING_GUIDE,
    omit: [ONBOARDING_GUIDE],
    expected: [{ message: 'required input is missing or unreadable' }],
  },
  {
    ruleId: 'RWA006',
    name: 'a missing self-waiver constants source',
    path: SELF_WAIVER_CONSTANTS,
    omit: [SELF_WAIVER_CONSTANTS],
    expected: [{ message: 'required input is missing or unreadable' }],
  },
  {
    ruleId: 'RWA006',
    name: 'a missing template advisory-convergence copy',
    path: TEMPLATE_ADVISORY,
    omit: [TEMPLATE_ADVISORY],
    expected: [{ message: 'required input is missing or unreadable' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a missing template comment-refresh copy',
    path: TEMPLATE_COMMENT,
    omit: [TEMPLATE_COMMENT],
    expected: [{ message: 'required input is missing or unreadable' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a missing template token-scope probe',
    path: TEMPLATE_PROBE,
    omit: [TEMPLATE_PROBE],
    expected: [{ message: 'required input is missing or unreadable' }],
  },
  {
    ruleId: 'RWA003',
    name: 'a missing pnpm-boundary workflow',
    path: '.github/workflows/pnpm-boundary.yml',
    omit: ['.github/workflows/pnpm-boundary.yml'],
    expected: [{ message: 'required input is missing or unreadable' }],
  },
  {
    ruleId: 'RWA003',
    name: 'a missing Node 22 floor workflow',
    path: '.github/workflows/pnpm-boundary-node22-floor.yml',
    omit: ['.github/workflows/pnpm-boundary-node22-floor.yml'],
    expected: [{ message: 'required input is missing or unreadable' }],
  },
  {
    ruleId: 'RWA003',
    name: 'a missing lint workflow',
    path: '.github/workflows/lint.yml',
    omit: ['.github/workflows/lint.yml'],
    expected: [{ message: 'required input is missing or unreadable' }],
  },
  {
    ruleId: 'RWA001',
    name: 'a required check without a permissions block to bound its trigger',
    path: '.github/workflows/lint.yml',
    mutation: { from: '\npermissions:', to: '\npermissions_x:' },
    expected: [{ message: 'on:/permissions: block not found' }],
  },
  {
    ruleId: 'RWA002',
    name: 'a reusable-workflow caller without a jobs mapping',
    path: '.github/workflows/pnpm-boundary-node22-floor.yml',
    mutation: {
      transform: (text: string) => {
        const withPullRequest = addPullRequestTriggerToFloorCaller(text);
        const jobs = '\njobs:\n';
        assert.ok(withPullRequest.includes(jobs), 'jobs anchor not found');
        return withPullRequest.replace(jobs, '\njobs_x:\n');
      },
    },
    expected: [{ message: 'jobs: block not found' }],
  },
  {
    ruleId: 'RWA001',
    name: 'a required check whose job key is renamed away',
    path: '.github/workflows/pnpm-boundary.yml',
    mutation: { from: '\n  pnpm-boundary:\n', to: '\n  pnpm-boundary-x:\n' },
    expected: [
      { message: 'job pnpm-boundary not found' },
      { message: 'must keep required job id pnpm-boundary' },
    ],
  },
  {
    ruleId: 'RWA003',
    name: 'a Node 22 floor job whose key is renamed away',
    path: '.github/workflows/pnpm-boundary-node22-floor.yml',
    mutation: {
      from: '\n  pnpm-boundary-node22-floor:\n',
      to: '\n  pnpm-boundary-node22-floor-x:\n',
    },
    expected: [{ message: 'job pnpm-boundary-node22-floor not found' }],
  },
  {
    ruleId: 'RWA003',
    name: 'a Node 22 floor job without its with block',
    path: '.github/workflows/pnpm-boundary-node22-floor.yml',
    mutation: { from: '\n    with:\n', to: '\n    with_x:\n' },
    expected: [{ message: 'with: block not found at indent 4' }],
  },
  {
    ruleId: 'RWA003',
    name: 'a pnpm-boundary workflow without its workflow_call block',
    path: '.github/workflows/pnpm-boundary.yml',
    mutation: { from: '\n  workflow_call:', to: '\n  workflow_call_x:' },
    expected: [{ message: 'workflow_call: block not found at indent 2' }],
  },
  {
    ruleId: 'RWA003',
    name: 'a pnpm-boundary workflow without its inputs block',
    path: '.github/workflows/pnpm-boundary.yml',
    mutation: { from: '\n    inputs:', to: '\n    inputs_x:' },
    expected: [{ message: 'inputs: block not found at indent 4' }],
  },
  {
    ruleId: 'RWA003',
    name: 'a pnpm-boundary workflow without its runner input',
    path: '.github/workflows/pnpm-boundary.yml',
    mutation: { from: '\n      runner:\n', to: '\n      runner_x:\n' },
    expected: [{ message: 'runner: block not found at indent 6' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a debounce step without its own condition while a later step has one',
    path: ROOT_COMMENT,
    mutation: {
      transform: (text: string) => {
        const condition =
          "        if: steps.origin.outputs.idd_originated == 'true' && github.event_name != 'pull_request_review'\n";
        const rerun = '      - name: Rerun required HEAD check';
        anchored(text, condition);
        anchored(text, rerun);
        const without = text.replace(condition, '');
        const at = without.indexOf(rerun);
        return `${without.slice(0, at)}      - name: Intervening step\n        if: github.event_name != 'pull_request_review'\n        run: echo ok\n${without.slice(at)}`;
      },
    },
    expected: [{ message: 'debounce step must have an if: condition' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a required gate without a permissions block to bound its trigger',
    path: ROOT_ADVISORY,
    mutation: { from: '\npermissions:', to: '\npermissions_x:' },
    expected: [{ message: 'on:/permissions: block not found' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a comment-refresh workflow without a permissions block to bound its trigger',
    path: ROOT_COMMENT,
    mutation: { from: '\npermissions:', to: '\npermissions_x:' },
    expected: [{ message: 'on:/permissions: block not found' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a checkout whose with-level ref is PR-controlled while a decoy ref sits under env',
    path: ROOT_ADVISORY,
    mutation: {
      transform: (text: string) => {
        const checkout =
          '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n';
        anchored(text, checkout);
        const pinned = text.replace(
          '          ref: main\n',
          `          ref: \${{ github.event.pull_request.head.sha }}\n`,
        );
        const end = anchored(pinned, checkout) + checkout.length;
        return `${pinned.slice(0, end)}        env:\n          ref: main\n${pinned.slice(end)}`;
      },
    },
    expected: [{ message: 'checkout must stay pinned to ref: main' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a quoted checkout uses value that moves to a PR-controlled ref',
    path: ROOT_ADVISORY,
    mutation: {
      transform: (text: string) => {
        const checkout =
          '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n';
        anchored(text, checkout);
        const quoted = text.replace(
          checkout,
          '      - uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1" # v7.0.1\n',
        );
        return quoted.replace(
          '          ref: main\n',
          `          ref: \${{ github.event.pull_request.head.sha }}\n`,
        );
      },
    },
    expected: [
      {
        message: 'uses must name a recognized action in its canonical form',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a required gate that no longer checks out the repository',
    path: ROOT_ADVISORY,
    mutation: {
      from: '      - uses: actions/checkout@',
      to: '      - uses: actions/cache@',
      all: true,
    },
    expected: [
      { message: 'uses must name a recognized action in its canonical form' },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a checkout whose action name hides an escape the audit cannot read',
    path: ROOT_ADVISORY,
    mutation: {
      from: '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
      to: '      - uses: actions\\x2fcheckout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
    },
    expected: [
      {
        message: 'a backslash outside run: blocks cannot be read by this audit',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a checkout written as a flow mapping that splits its key across lines',
    path: ROOT_ADVISORY,
    mutation: {
      from: '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n',
      to: '      - { ? uses\n        : actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 }\n',
    },
    expected: [{ message: 'flow collections cannot be read by this audit' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a flow mapping whose run key hides a uses key on the same line',
    path: ROOT_ADVISORY,
    mutation: {
      transform: (text: string) => {
        const job = anchored(
          text,
          '\n  idd-advisory-convergence-self-waiver:\n',
        );
        return `${text.slice(0, job)}\n      - {env: {run: x}, uses: actions/checkout@v4, with: {ref: main}}${text.slice(job)}`;
      },
    },
    expected: [{ message: 'flow collections cannot be read by this audit' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a second canonical upload added to a required gate',
    path: ROOT_ADVISORY,
    mutation: {
      transform: (text: string) => {
        const job = anchored(
          text,
          '\n  idd-advisory-convergence-self-waiver:\n',
        );
        return `${text.slice(0, job)}\n      - name: extra upload\n        uses: actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a # v7.0.1\n        with:\n          name: idd-probe\n          path: /dev/null${text.slice(job)}`;
      },
    },
    expected: [
      {
        message: 'a required gate may declare only its self-waiver upload',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a required gate in which no step checks out the repository',
    path: ROOT_ADVISORY,
    mutation: {
      from: '      - uses: actions/checkout@',
      to: '      - name: no checkout at ',
      all: true,
    },
    expected: [{ message: 'no actions/checkout step to pin to ref: main' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a gate whose steps key carries a trailing comment that looks like a block header',
    path: ROOT_ADVISORY,
    mutation: {
      transform: (text: string) => {
        const steps = anchored(text, '    steps:\n');
        const pinned = text.replace(
          '          ref: main\n',
          `          ref: \${{ github.event.pull_request.head.sha }}\n`,
        );
        return `${pinned.slice(0, steps)}    steps: # note: |\n${pinned.slice(steps + '    steps:\n'.length)}`;
      },
    },
    expected: [{ message: 'checkout must stay pinned to ref: main' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a checkout written under an alias key',
    path: ROOT_ADVISORY,
    mutation: {
      transform: (text: string) => {
        const job = anchored(
          text,
          '\n  idd-advisory-convergence-self-waiver:\n',
        );
        return `${text.slice(0, job)}\n      - *probe: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1${text.slice(job)}`;
      },
    },
    expected: [
      {
        message:
          'workflow syntax outside plain keys and values cannot be read by this audit',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a trigger written as a flow mapping',
    path: ROOT_ADVISORY,
    mutation: {
      from: '  pull_request_target:\n',
      to: '  pull_request_target: {}\n',
    },
    expected: [
      {
        message:
          'workflow syntax outside plain keys and values cannot be read by this audit',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a lone carriage return inside a checkout step',
    path: ROOT_ADVISORY,
    mutation: {
      from: '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n',
      to: '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\r\n',
    },
    expected: [
      { message: 'a line break other than LF cannot be read by this audit' },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'an alias value spaced after its key so that a checkout cannot be read',
    path: ROOT_ADVISORY,
    mutation: {
      transform: (text: string) => {
        const job = anchored(
          text,
          '\n  idd-advisory-convergence-self-waiver:\n',
        );
        return `${text.slice(0, job)}\n    PROBE:  &probe uses${text.slice(job)}`;
      },
    },
    expected: [
      {
        message:
          'workflow syntax outside plain keys and values cannot be read by this audit',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'an alias key spaced after its dash so that a checkout cannot be read',
    path: ROOT_ADVISORY,
    mutation: {
      transform: (text: string) => {
        const job = anchored(
          text,
          '\n  idd-advisory-convergence-self-waiver:\n',
        );
        return `${text.slice(0, job)}\n      -  *probe: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1${text.slice(job)}`;
      },
    },
    expected: [
      {
        message:
          'workflow syntax outside plain keys and values cannot be read by this audit',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a gate trigger for the companion workflow spaced before its colon',
    path: ROOT_ADVISORY,
    mutation: {
      from: '\non:\n',
      to: '\non:\n  pull_request_review :\n',
    },
    expected: [
      {
        message:
          'on: must not include pull_request_review (moved to the companion workflow)',
      },
    ],
  },
  {
    ruleId: 'RWA001',
    name: 'a required check gaining a path filter spelled with a space before its colon',
    path: '.github/workflows/lint.yml',
    mutation: {
      from: '  pull_request:\n',
      to: '  pull_request:\n    paths :\n      - "docs/**"\n',
    },
    expected: [
      {
        message:
          'pull_request trigger must not gain a path filter -- a path-filtered required check never reports for an out-of-filter change',
      },
    ],
  },
  {
    ruleId: 'RWA001',
    name: 'a required check gaining a path filter spelled with a quoted key',
    path: '.github/workflows/lint.yml',
    mutation: {
      from: '  pull_request:\n',
      to: '  pull_request:\n    "paths":\n      - "docs/**"\n',
    },
    expected: [
      {
        message:
          'pull_request trigger must not gain a path filter -- a path-filtered required check never reports for an out-of-filter change',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a required check trigger written as a flow mapping with a path filter',
    path: '.github/workflows/lint.yml',
    mutation: {
      from: '  pull_request:\n',
      to: '  pull_request: {paths: [docs/**]}\n',
    },
    expected: [
      {
        message:
          'workflow syntax outside plain keys and values cannot be read by this audit',
      },
    ],
  },
  {
    ruleId: 'RWA001',
    name: 'a required job made conditional by a job-level if',
    path: '.github/workflows/lint.yml',
    mutation: {
      from: '  lint:\n',
      to: '  lint:\n    if: false\n',
    },
    expected: [
      {
        message:
          'lint must not be conditional, depend on another job, or continue on error',
      },
    ],
  },
  {
    ruleId: 'RWA001',
    name: 'a required job that waits on another job',
    path: '.github/workflows/lint.yml',
    mutation: {
      from: '  lint:\n',
      to: '  lint:\n    needs: lint-windows\n',
    },
    expected: [
      {
        message:
          'lint must not be conditional, depend on another job, or continue on error',
      },
    ],
  },
  {
    ruleId: 'RWA001',
    name: 'a required job step that continues on error',
    path: '.github/workflows/lint.yml',
    mutation: {
      from: '      - uses: actions/checkout@',
      to: '        continue-on-error: true\n      - uses: actions/checkout@',
    },
    expected: [
      {
        message:
          'lint must not be conditional, depend on another job, or continue on error',
      },
    ],
  },
  {
    ruleId: 'RWA001',
    name: 'a required job made conditional beneath a jobs header that carries a comment',
    path: '.github/workflows/lint.yml',
    mutation: {
      transform: (text: string) =>
        text
          .replace('\njobs:\n', '\njobs: # keep the jobs block\n')
          .replace('  lint:\n', '  lint:\n    if: false\n'),
    },
    expected: [
      {
        message:
          'lint must not be conditional, depend on another job, or continue on error',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a checkout written as a complex mapping key',
    path: ROOT_ADVISORY,
    mutation: {
      from: '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n',
      to: '      - ? uses\n        : actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n',
    },
    expected: [
      { message: 'complex mapping keys cannot be read by this audit' },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a third-party action added to a required gate',
    path: ROOT_ADVISORY,
    mutation: {
      transform: (text: string) => {
        const job = anchored(
          text,
          '\n  idd-advisory-convergence-self-waiver:\n',
        );
        return `${text.slice(0, job)}\n      - uses: someone/cloner@v1${text.slice(job)}`;
      },
    },
    expected: [
      {
        message: 'uses must name a recognized action in its canonical form',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a checkout that adds a repository key to its with block',
    path: ROOT_ADVISORY,
    mutation: {
      from: '          ref: main\n',
      to: '          ref: main\n          repository: someone/fork\n',
    },
    expected: [{ message: 'checkout must stay pinned to ref: main' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a checkout step that carries a second with block',
    path: ROOT_ADVISORY,
    mutation: {
      from: '          ref: main\n',
      to: '          ref: main\n        with:\n          ref: main\n',
    },
    expected: [{ message: 'checkout must stay pinned to ref: main' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a checkout whose uses key is quoted, which hides it from the canonical form',
    path: ROOT_ADVISORY,
    mutation: {
      from: '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
      to: '      - "uses": actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
    },
    expected: [
      {
        message: 'uses must name a recognized action in its canonical form',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a checkout whose uses key has a space before its colon',
    path: ROOT_ADVISORY,
    mutation: {
      from: '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
      to: '      - uses : actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
    },
    expected: [
      {
        message: 'uses must name a recognized action in its canonical form',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a checkout whose action name is differently cased',
    path: ROOT_ADVISORY,
    mutation: {
      from: '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
      to: '      - uses: Actions/Checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
    },
    expected: [
      {
        message: 'uses must name a recognized action in its canonical form',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a checkout whose dash stands alone on its line',
    path: ROOT_ADVISORY,
    mutation: {
      from: '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n',
      to: '      -\n        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n',
    },
    expected: [
      {
        message: 'uses must name a recognized action in its canonical form',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a checkout whose quoted ref key adds a second ref beside the pinned one',
    path: ROOT_ADVISORY,
    mutation: {
      from: '          ref: main\n',
      to: `          ref: main\n          "ref": \${{ github.event.pull_request.head.sha }}\n`,
    },
    expected: [{ message: 'checkout must stay pinned to ref: main' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a required gate checkout moved to a PR-controlled ref while the self-waiver checkout stays pinned',
    path: ROOT_ADVISORY,
    mutation: {
      from: '          ref: main',
      to: `          ref: \${{ github.event.pull_request.head.sha }}`,
    },
    expected: [{ message: 'checkout must stay pinned to ref: main' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a template required gate checkout moved to a PR-controlled ref',
    path: TEMPLATE_ADVISORY,
    mutation: {
      from: '          ref: main',
      to: `          ref: \${{ github.event.pull_request.head.sha }}`,
    },
    expected: [{ message: 'checkout must stay pinned to ref: main' }],
  },
  {
    ruleId: 'RWA006',
    name: 'a post step renamed while its old name survives in a comment',
    path: ROOT_ADVISORY,
    mutation: {
      transform: (text: string) => {
        const step = anchored(
          text,
          '      - name: Post the self-referential-bootstrap-auto waiver\n',
        );
        return `${text.slice(0, step)}      # - name: Post the self-referential-bootstrap-auto waiver\n      - name: Post the waiver\n${text.slice(step + '      - name: Post the self-referential-bootstrap-auto waiver\n'.length)}`;
      },
    },
    expected: [{ message: 'no longer declares the expected post-step name' }],
  },
  {
    ruleId: 'RWA006',
    name: 'an artifact name renamed while its prefix survives in a shell path',
    path: ROOT_ADVISORY,
    mutation: {
      transform: (text: string) => {
        anchored(text, '          name: idd-self-waiver-marker-');
        const renamed = text.replace(
          '          name: idd-self-waiver-marker-',
          '          name: renamed-marker-',
        );
        const at = anchored(
          renamed,
          '      - name: Post the self-referential-bootstrap-auto waiver\n',
        );
        return `${renamed.slice(0, at)}      - name: Show the prefix\n        run: echo idd-self-waiver-marker-\n${renamed.slice(at)}`;
      },
    },
    expected: [
      { message: 'no longer declares the expected artifact-name prefix' },
    ],
  },
  {
    ruleId: 'RWA006',
    name: 'a self-waiver post step renamed while an indented copy of the old name stays in the job',
    path: ROOT_ADVISORY,
    mutation: {
      transform: (text: string) => {
        const step =
          '      - name: Post the self-referential-bootstrap-auto waiver\n';
        anchored(text, step);
        const renamed = text.replace(step, '      - name: Post the waiver\n');
        const at = anchored(renamed, '      - name: Post the waiver\n');
        return `${renamed.slice(0, at)}        - name: Post the self-referential-bootstrap-auto waiver\n${renamed.slice(at)}`;
      },
    },
    expected: [{ message: 'no longer declares the expected post-step name' }],
  },
  {
    ruleId: 'RWA006',
    name: 'an artifact name in an upload step that also carries an env key',
    path: ROOT_ADVISORY,
    mutation: {
      transform: (text: string) => {
        const uses = anchored(text, '        uses: actions/upload-artifact@');
        const end = text.indexOf('\n', uses) + 1;
        return `${text.slice(0, end)}        env:\n          PROBE: value\n${text.slice(end)}`;
      },
    },
    expected: [
      { message: 'no longer declares the expected artifact-name prefix' },
    ],
  },
  {
    ruleId: 'RWA006',
    name: 'an artifact name renamed while an env name in its upload step keeps the prefix',
    path: ROOT_ADVISORY,
    mutation: {
      transform: (text: string) => {
        anchored(text, '          name: idd-self-waiver-marker-');
        const renamed = text.replace(
          '          name: idd-self-waiver-marker-',
          '          name: renamed-marker-',
        );
        const uses = anchored(
          renamed,
          '        uses: actions/upload-artifact@',
        );
        const end = renamed.indexOf('\n', uses) + 1;
        return `${renamed.slice(0, end)}        env:\n          name: idd-self-waiver-marker-probe\n${renamed.slice(end)}`;
      },
    },
    expected: [
      { message: 'no longer declares the expected artifact-name prefix' },
    ],
  },
  {
    ruleId: 'RWA006',
    name: 'a self-waiver post step renamed while another job declares the old name',
    path: ROOT_ADVISORY,
    mutation: {
      transform: (text: string) => {
        const step =
          '      - name: Post the self-referential-bootstrap-auto waiver\n';
        anchored(text, step);
        const renamed = text.replace(step, '      - name: Post the waiver\n');
        const job = anchored(
          renamed,
          '  idd-advisory-convergence-self-waiver:\n',
        );
        return `${renamed.slice(0, job)}${step}        run: echo ok\n${renamed.slice(job)}`;
      },
    },
    expected: [{ message: 'no longer declares the expected post-step name' }],
  },
  {
    ruleId: 'RWA006',
    name: 'a self-waiver artifact renamed while another job uploads under the prefix',
    path: ROOT_ADVISORY,
    mutation: {
      transform: (text: string) => {
        anchored(text, '          name: idd-self-waiver-marker-');
        const renamed = text.replace(
          '          name: idd-self-waiver-marker-',
          '          name: renamed-marker-',
        );
        const job = anchored(
          renamed,
          '  idd-advisory-convergence-self-waiver:\n',
        );
        return `${renamed.slice(0, job)}      - uses: actions/upload-artifact@v4\n        with:\n          name: idd-self-waiver-marker-probe\n${renamed.slice(job)}`;
      },
    },
    expected: [
      { message: 'no longer declares the expected artifact-name prefix' },
    ],
  },
  {
    ruleId: 'RWA006',
    name: 'a job id renamed while its old id survives in a comment',
    path: ROOT_ADVISORY,
    mutation: {
      transform: (text: string) => {
        const job = anchored(text, '  idd-advisory-convergence-self-waiver:\n');
        const renamed = text.replace(
          '  idd-advisory-convergence-self-waiver:\n',
          '  renamed-self-waiver:\n',
        );
        return `${renamed.slice(0, job)}  # idd-advisory-convergence-self-waiver:\n${renamed.slice(job)}`;
      },
    },
    expected: [
      { message: 'no longer declares the expected self-waiver job id' },
    ],
  },
  // RWA006: self-waiver constants across both advisory-convergence copies.
  {
    ruleId: 'RWA006',
    name: 'a self-waiver job id renamed in the root copy',
    path: ROOT_ADVISORY,
    mutation: {
      from: 'idd-advisory-convergence-self-waiver:',
      to: 'idd-advisory-convergence-self-waiver-renamed:',
      all: true,
    },
    expected: [
      { message: 'no longer declares the expected self-waiver job id' },
    ],
  },
  {
    ruleId: 'RWA006',
    name: 'a post-step name renamed in the template copy',
    path: TEMPLATE_ADVISORY,
    mutation: {
      from: 'name: Post the self-referential-bootstrap-auto waiver',
      to: 'name: Post the waiver',
      all: true,
    },
    expected: [{ message: 'no longer declares the expected post-step name' }],
  },
  {
    ruleId: 'RWA006',
    name: 'an artifact-name prefix renamed in the root copy',
    path: ROOT_ADVISORY,
    mutation: {
      from: 'idd-self-waiver-marker-',
      to: 'idd-waiver-marker-',
      all: true,
    },
    expected: [
      { message: 'no longer declares the expected artifact-name prefix' },
    ],
  },
  {
    ruleId: 'RWA006',
    name: 'a self-waiver constant declaration that no longer parses',
    path: SELF_WAIVER_CONSTANTS,
    mutation: {
      from: 'export const SELF_REFERENTIAL_WAIVER_JOB_ID =',
      to: 'export const SELF_REFERENTIAL_WAIVER_JOB_ID_RENAMED =',
    },
    expected: [
      {
        message:
          'could not read SELF_REFERENTIAL_WAIVER_JOB_ID from src/scripts/advisory-convergence.mts',
      },
    ],
  },
  {
    ruleId: 'RWA006',
    name: 'a self-waiver job id constant changed without its workflow copies',
    path: SELF_WAIVER_CONSTANTS,
    violationPath: ROOT_ADVISORY,
    mutation: {
      from: "export const SELF_REFERENTIAL_WAIVER_JOB_ID =\n  'idd-advisory-convergence-self-waiver';",
      to: "export const SELF_REFERENTIAL_WAIVER_JOB_ID =\n  'idd-self-waiver-renamed';",
    },
    expected: [
      { message: 'no longer declares the expected self-waiver job id' },
    ],
  },
  // RWA007: template detect-package-manager and setup-node contracts.
  {
    ruleId: 'RWA007',
    name: 'a Detect package manager step that drifted in one copy',
    path: TEMPLATE_ADVISORY,
    mutation: {
      from: '      - name: Detect package manager\n        id: manager',
      to: '      - name: Detect package manager\n        id: manager-renamed',
    },
    expected: [
      {
        message:
          '"Detect package manager" step body drifted from idd-template/.github/workflows/post-merge-cleanup.yml',
      },
    ],
  },
  {
    ruleId: 'RWA007',
    name: 'a Detect package manager step missing from one copy',
    path: TEMPLATE_CLEANUP,
    mutation: {
      from: 'name: Detect package manager',
      to: 'name: Detect manager',
    },
    expected: [{ message: 'expected to find a "Detect package manager" step' }],
  },
  {
    ruleId: 'RWA007',
    name: 'a Detect package manager step truncated before its step boundary',
    path: TEMPLATE_CLEANUP,
    mutation: { truncateAfter: '      - name: Detect package manager\n' },
    expected: [
      {
        message: 'expected a step boundary after "Detect package manager"',
      },
    ],
  },
  {
    ruleId: 'RWA007',
    name: 'an actions/setup-node step without check-latest',
    path: TEMPLATE_CLEANUP,
    mutation: { from: 'check-latest: true', to: 'check-latest: false' },
    expected: [{ includes: 'is missing `check-latest: true`' }],
  },
  {
    ruleId: 'RWA007',
    name: 'an actions/setup-node step not followed by the Node.js floor assertion',
    path: TEMPLATE_CLEANUP,
    mutation: {
      from: 'name: Assert Node.js floor',
      to: 'name: Assert node',
    },
    expected: [{ includes: 'must be named "Assert Node.js floor"' }],
  },
  {
    ruleId: 'RWA007',
    name: 'a Node.js floor assertion whose if: differs from its setup-node step',
    path: TEMPLATE_CLEANUP,
    mutation: {
      from: "      - name: Assert Node.js floor\n        if: steps.profile.outputs.profile != 'instructions-only'",
      to: '      - name: Assert Node.js floor\n        if: true',
    },
    expected: [{ includes: "must equal its actions/setup-node step's if:" }],
  },
  {
    ruleId: 'RWA007',
    name: 'an actions/setup-node step with no following step',
    path: TEMPLATE_CLEANUP,
    mutation: { truncateAfter: 'uses: actions/setup-node@v4' },
    expected: [
      {
        includes: 'expected a step after the actions/setup-node step at offset',
      },
    ],
  },
  {
    ruleId: 'RWA007',
    name: 'an actions/setup-node step with no enclosing step bullet',
    path: TEMPLATE_CLEANUP,
    mutation: {
      replaceWith:
        'jobs:\n  check:\n    steps:\n      uses: actions/setup-node@v4\n',
    },
    expected: [
      {
        includes:
          'could not find the step bullet enclosing the actions/setup-node use',
      },
    ],
  },
  {
    ruleId: 'RWA007',
    name: 'an actions/setup-node step removed from the total count',
    path: TEMPLATE_ADVISORY,
    violationPath: 'idd-template/.github/workflows',
    mutation: {
      from: 'uses: actions/setup-node@',
      to: 'uses: actions/setup-node-removed@',
    },
    expected: [
      {
        message:
          'expected exactly 4 actions/setup-node steps across the three idd-template workflow files (idd-skill#3240); update this count alongside a deliberate step-count change',
      },
    ],
  },
  {
    ruleId: 'RWA007',
    name: 'a template comment workflow whose setup-node floor is removed',
    path: TEMPLATE_COMMENT,
    mutation: {
      from: 'name: Assert Node.js floor',
      to: 'name: Assert node',
    },
    expected: [{ includes: 'must be named "Assert Node.js floor"' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a required gate job whose own checkout is removed',
    path: ROOT_ADVISORY,
    mutation: {
      transform: (text: string) =>
        removeJobCheckout(text, 'idd-advisory-convergence'),
    },
    expected: [
      { message: 'idd-advisory-convergence must declare its own checkout' },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a self-waiver job whose own checkout is removed',
    path: ROOT_ADVISORY,
    mutation: {
      transform: (text: string) =>
        removeJobCheckout(text, 'idd-advisory-convergence-self-waiver'),
    },
    expected: [
      {
        message:
          'idd-advisory-convergence-self-waiver must declare its own checkout',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a comment-refresh whose issue_comment trigger is commented out',
    path: ROOT_COMMENT,
    mutation: { from: '\n  issue_comment:\n', to: '\n  # issue_comment:\n' },
    expected: [{ message: 'on: must include issue_comment' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a comment-refresh whose pull_request_review_comment trigger is commented out',
    path: ROOT_COMMENT,
    mutation: {
      from: '\n  pull_request_review_comment:\n',
      to: '\n  # pull_request_review_comment:\n',
    },
    expected: [
      { message: 'must keep the pull_request_review_comment trigger' },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a comment-refresh whose rerun helper survives only in header comments',
    path: ROOT_COMMENT,
    mutation: {
      from: 'scripts/rerun-advisory-convergence.mjs',
      to: 'scripts/rerun-advisory-disabled.mjs',
      all: true,
    },
    expected: [{ message: 'must keep the rerun helper' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a comment-refresh whose real cancel-in-progress is true while a comment keeps false',
    path: ROOT_COMMENT,
    mutation: {
      from: '  cancel-in-progress: false\n',
      to: '  cancel-in-progress: true\n',
    },
    expected: [{ message: 'must not cancel an in-flight IDD refresh' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a comment-refresh whose rerun step name survives only in a comment',
    path: ROOT_COMMENT,
    mutation: {
      transform: (text: string) => {
        const old = '      - name: Rerun required HEAD check';
        const step = anchored(text, old);
        return (
          text.slice(0, step) +
          '      # - name: Rerun required HEAD check\n' +
          '      - name: Rerun disabled' +
          text.slice(step + old.length)
        );
      },
    },
    expected: [{ message: 'must have a "Rerun required HEAD check" step' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a comment-refresh whose debounce step name survives only in a comment',
    path: ROOT_COMMENT,
    mutation: {
      transform: (text: string) => {
        const old = '      - name: Check for newer qualifying event';
        const step = anchored(text, old);
        return (
          text.slice(0, step) +
          '      # - name: Check for newer qualifying event\n' +
          '      - name: Check for newer events' +
          text.slice(step + old.length)
        );
      },
    },
    expected: [
      {
        message: 'must have a "Check for newer qualifying event" debounce step',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a probe whose trigger list adds a quoted schedule key',
    path: ROOT_PROBE,
    mutation: {
      from: '\non:\n  issue_comment:\n',
      to: '\non:\n  "schedule":\n  issue_comment:\n',
    },
    expected: [{ message: 'probe must use only issue_comment' }],
  },
  {
    ruleId: 'RWA001',
    name: 'a required workflow whose pull_request trigger is commented out',
    path: '.github/workflows/lint.yml',
    mutation: { from: '\n  pull_request:\n', to: '\n  # pull_request:\n' },
    expected: [{ message: 'must trigger on pull_request' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a required gate whose pull_request_target trigger is commented out',
    path: ROOT_ADVISORY,
    mutation: {
      from: '\n  pull_request_target:\n',
      to: '\n  # pull_request_target:\n',
    },
    expected: [{ message: 'on: must include pull_request_target' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a notice step whose exit 1 follows a quoted # on the same line',
    path: TEMPLATE_ADVISORY,
    mutation: {
      from: '::notice::helperRuntime.profile',
      to: '::notice::see #1"; exit 1; echo "helperRuntime.profile',
    },
    expected: [
      {
        message:
          'notice step must not fail the job (exit 1) for an unconfigured helper runtime',
      },
    ],
  },
  {
    ruleId: 'RWA004',
    name: 'a cleanup checkout whose real ref is PR-controlled, with a commented decoy above it',
    path: ROOT_CLEANUP,
    mutation: {
      transform: (text: string) => {
        const realRef = `          ref: \${{ github.event_name == 'workflow_dispatch' && github.event.repository.default_branch || github.sha }}\n`;
        const checkout = `      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n`;
        const decoy = [
          `      # - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1`,
          `      #   with:`,
          `      #     ref: \${{ github.event_name == 'workflow_dispatch' && github.event.repository.default_branch || github.sha }}`,
          `      #     fetch-depth: 1`,
          '',
        ].join('\n');
        anchored(text, realRef);
        anchored(text, checkout);
        return text
          .split(checkout)
          .join(decoy + checkout)
          .split(realRef)
          .join(`          ref: \${{ github.event.pull_request.head.sha }}\n`);
      },
    },
    expected: [{ prefix: 'checkout must pin ref:' }],
  },
  {
    ruleId: 'RWA006',
    name: 'a waiver job id whose exported constant changes while a comment keeps the old declaration',
    path: SELF_WAIVER_CONSTANTS,
    violationPath: ROOT_ADVISORY,
    mutation: {
      transform: (text: string) => {
        const head = 'export const SELF_REFERENTIAL_WAIVER_JOB_ID =\n';
        const old = "  'idd-advisory-convergence-self-waiver';";
        anchored(text, head);
        assert.equal(
          text.split(old).length - 1,
          1,
          'fixture anchor is not unique',
        );
        return text
          .split(head)
          .join(
            `// export const SELF_REFERENTIAL_WAIVER_JOB_ID = 'idd-advisory-convergence-self-waiver';\n${head}`,
          )
          .split(old)
          .join("  'renamed-self-waiver';");
      },
    },
    expected: [
      { message: 'no longer declares the expected self-waiver job id' },
    ],
  },
  {
    ruleId: 'RWA006',
    name: 'a second self-waiver step that carries the expected post-step name',
    path: ROOT_ADVISORY,
    mutation: {
      transform: (text: string) => {
        const anchor = `      - name: Record the posted marker's provenance\n`;
        const decoy = `      - name: Post the self-referential-bootstrap-auto waiver\n        run: echo "decoy"\n`;
        anchored(text, anchor);
        return text.split(anchor).join(decoy + anchor);
      },
    },
    expected: [
      { message: 'must declare the expected post-step name exactly once' },
    ],
  },
  {
    ruleId: 'RWA006',
    name: 'a post step with the expected name that no longer runs the waiver poster',
    path: ROOT_ADVISORY,
    mutation: {
      from: 'node scripts/external-check-waiver.mjs \\\n',
      to: 'node scripts/echo-check-waiver.mjs \\\n',
    },
    expected: [
      {
        message: 'the post step must run scripts/external-check-waiver.mjs',
      },
    ],
  },
  {
    ruleId: 'RWA007',
    name: 'a commented setup-node use that keeps the count while the real action is replaced',
    path: 'idd-template/.github/workflows/idd-advisory-convergence-comment.yml',
    violationPath: 'idd-template/.github/workflows',
    mutation: {
      transform: (text: string) => {
        const real = '      - uses: actions/setup-node@v4\n';
        anchored(text, real);
        return text
          .split(real)
          .join(
            '      # - uses: actions/setup-node@v4\n      - uses: actions/setup-other@v4\n',
          );
      },
    },
    expected: [{ prefix: 'expected exactly 4 actions/setup-node steps' }],
  },
  {
    ruleId: 'RWA004',
    name: 'a name-first checkout that keeps an unpinned ref beside the pinned one',
    path: ROOT_CLEANUP,
    mutation: {
      transform: (text: string) => {
        const checkout = `      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n`;
        const legacy = [
          `      - name: Checkout legacy`,
          `        uses: actions/checkout@v4`,
          `        with:`,
          `          ref: \${{ github.event.pull_request.head.sha }}`,
          `          fetch-depth: 1`,
          '',
        ].join('\n');
        anchored(text, checkout);
        return text.split(checkout).join(legacy + checkout);
      },
    },
    expected: [
      {
        message: 'must mention actions/checkout only once, in its pinned step',
      },
    ],
  },
  {
    ruleId: 'RWA006',
    name: 'a post step that names the waiver poster in env: while its run body runs another command',
    path: ROOT_ADVISORY,
    mutation: {
      transform: (text: string) => {
        const name =
          '      - name: Post the self-referential-bootstrap-auto waiver\n';
        const start = anchored(text, name);
        const next = text.indexOf('\n      - ', start + name.length);
        const end = next === -1 ? text.length : next + 1;
        const step = text.slice(start, end);
        const run = '          node scripts/external-check-waiver.mjs \\\n';
        const env = '        env:\n';
        assert.ok(step.includes(run), 'fixture anchor not found: poster line');
        assert.ok(
          step.includes(env),
          'fixture anchor not found: post step env',
        );
        const moved = step
          .split(run)
          .join('          node scripts/echo-check-waiver.mjs \\\n')
          .split(env)
          .join(
            `${env}          WAIVER_POSTER: scripts/external-check-waiver.mjs\n`,
          );
        return text.slice(0, start) + moved + text.slice(end);
      },
    },
    expected: [
      { message: 'the post step must run scripts/external-check-waiver.mjs' },
    ],
  },
  {
    ruleId: 'RWA006',
    name: 'a post step whose poster is replaced in run: while a later key names it',
    path: ROOT_ADVISORY,
    mutation: {
      transform: (text: string) => {
        const name =
          '      - name: Post the self-referential-bootstrap-auto waiver\n';
        const start = anchored(text, name);
        const next = text.indexOf('\n      - ', start + name.length);
        assert.notEqual(
          next,
          -1,
          'fixture anchor not found: step after the post step',
        );
        const run = '          node scripts/external-check-waiver.mjs \\\n';
        const step = text.slice(start, next);
        assert.ok(step.includes(run), 'fixture anchor not found: poster line');
        const moved = step
          .split(run)
          .join('          node scripts/echo-check-waiver.mjs \\\n');
        return (
          text.slice(0, start) +
          moved +
          '\n        with:\n          poster: scripts/external-check-waiver.mjs' +
          text.slice(next)
        );
      },
    },
    expected: [
      { message: 'the post step must run scripts/external-check-waiver.mjs' },
    ],
  },
  {
    ruleId: 'RWA004',
    name: 'a merged-PR guard whose gate is commented out',
    path: ROOT_CLEANUP,
    mutation: {
      transform: (text: string) =>
        replaceInStep(
          text,
          'Require a merged PR for workflow_dispatch',
          "        if: github.event_name == 'workflow_dispatch'\n",
          "        # if: github.event_name == 'workflow_dispatch'\n",
        ),
    },
    expected: [{ message: 'guard step must be gated on workflow_dispatch' }],
  },
  {
    ruleId: 'RWA004',
    name: 'a cleanup step whose timeout is commented out',
    path: ROOT_CLEANUP,
    mutation: {
      transform: (text: string) =>
        replaceInStep(
          text,
          'Run F4 cleanup (server-side fallback)',
          '        timeout-minutes: 8\n',
          '        # timeout-minutes: 8\n',
        ),
    },
    expected: [{ message: 'cleanup step must set timeout-minutes' }],
  },
  {
    ruleId: 'RWA004',
    name: 'an evidence step whose always() gate is commented out',
    path: ROOT_CLEANUP,
    mutation: {
      transform: (text: string) =>
        replaceInStep(
          text,
          'Post cleanup evidence comment',
          "        if: always() && steps.cleanup.outcome != 'skipped'\n",
          "        # if: always() && steps.cleanup.outcome != 'skipped'\n",
        ),
    },
    expected: [
      {
        message:
          'evidence step must run on always() unless cleanup was skipped',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a comment-refresh whose rerun helper is removed while the classifier step names it',
    path: ROOT_COMMENT,
    mutation: {
      transform: (text: string) =>
        replaceInStep(
          text
            .split('scripts/rerun-advisory-convergence.mjs')
            .join('scripts/rerun-disabled.mjs'),
          'Classify review comment',
          '        run: node scripts/review-comment-origin.mjs',
          '        run: node scripts/review-comment-origin.mjs && echo rerun-advisory-convergence',
        ),
    },
    expected: [{ message: 'must keep the rerun helper' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a comment-refresh whose debounce helper is removed while the classifier step names it',
    path: ROOT_COMMENT,
    mutation: {
      transform: (text: string) =>
        replaceInStep(
          text
            .split('scripts/advisory-comment-debounce.mjs')
            .join('scripts/debounce-disabled.mjs'),
          'Classify review comment',
          '        run: node scripts/review-comment-origin.mjs',
          '        run: node scripts/review-comment-origin.mjs && echo advisory-comment-debounce',
        ),
    },
    expected: [{ message: 'must invoke the advisory-comment-debounce helper' }],
  },
  {
    ruleId: 'RWA004',
    name: 'a merged-PR guard declared twice, with the drifted copy after a compliant one',
    path: ROOT_CLEANUP,
    mutation: {
      transform: (text: string) => {
        const name = 'Require a merged PR for workflow_dispatch';
        const gate = "        if: github.event_name == 'workflow_dispatch'\n";
        const start = anchored(text, `      - name: ${name}\n`);
        const end = text.indexOf('\n      - ', start + 1);
        const compliant = text.slice(start, end === -1 ? text.length : end + 1);
        const drifted = replaceInStep(text, name, gate, '');
        const at = drifted.indexOf(`      - name: ${name}\n`);
        return drifted.slice(0, at) + compliant + drifted.slice(at);
      },
    },
    expected: [
      {
        message:
          'the "Require a merged PR for workflow_dispatch" step must be declared exactly once',
      },
    ],
  },
  {
    ruleId: 'RWA004',
    name: 'a merged-PR guard that ends its job, while the next job carries the gate',
    path: ROOT_CLEANUP,
    mutation: {
      transform: (text: string) => {
        // The guard stays before the cleanup step, and the cleanup steps move to a
        // second job whose gate follows the guard, so the guard is the last step of
        // the first job.
        const name = 'Require a merged PR for workflow_dispatch';
        const gate = "        if: github.event_name == 'workflow_dispatch'\n";
        const start = anchored(text, `      - name: ${name}\n`);
        const next = text.indexOf('\n      - ', start + 1) + 1;
        assert.ok(
          next > start,
          'fixture anchor not found: step after the guard',
        );
        const guard = text.slice(start, next).split(gate).join('');
        return (
          text.slice(0, start) +
          guard +
          "  next-job:\n    if: github.event_name == 'workflow_dispatch'\n    runs-on: ubuntu-latest\n    steps:\n" +
          text.slice(next)
        );
      },
    },
    expected: [{ message: 'guard step must be gated on workflow_dispatch' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a rerun step declared twice, with the drifted copy after a compliant one',
    path: ROOT_COMMENT,
    mutation: {
      transform: (text: string) => {
        const name = 'Rerun required HEAD check';
        const start = anchored(text, `      - name: ${name}\n`);
        const end = text.indexOf('\n      - ', start + 1);
        const compliant = text.slice(start, end === -1 ? text.length : end + 1);
        const drifted = replaceInStep(
          text,
          name,
          'scripts/rerun-advisory-convergence.mjs',
          'scripts/rerun-disabled.mjs',
        );
        const at = drifted.indexOf(`      - name: ${name}\n`);
        return drifted.slice(0, at) + compliant + drifted.slice(at);
      },
    },
    expected: [
      {
        message:
          'the "Rerun required HEAD check" step must be declared exactly once',
      },
    ],
  },
  {
    ruleId: 'RWA004',
    name: 'a second cleanup checkout whose uses key is quoted, beside the pinned one',
    path: ROOT_CLEANUP,
    mutation: {
      transform: (text: string) => {
        const checkout = `      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n`;
        const legacy = [
          `      - "uses": actions/checkout@v4`,
          `        with:`,
          `          ref: \${{ github.event.pull_request.head.sha }}`,
          `          fetch-depth: 1`,
          '',
        ].join('\n');
        anchored(text, checkout);
        return text.split(checkout).join(legacy + checkout);
      },
    },
    expected: [
      {
        message: 'must mention actions/checkout only once, in its pinned step',
      },
    ],
  },
  {
    ruleId: 'RWA004',
    name: 'a second cleanup checkout written as a flow mapping, beside the pinned one',
    path: ROOT_CLEANUP,
    mutation: {
      transform: (text: string) => {
        const checkout = `      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n`;
        const flow = `      - { uses: actions/checkout@v4, with: { fetch-depth: 1 } }\n`;
        anchored(text, checkout);
        return text.split(checkout).join(flow + checkout);
      },
    },
    expected: [
      {
        message: 'must mention actions/checkout only once, in its pinned step',
      },
    ],
  },
  {
    ruleId: 'RWA004',
    name: 'a second cleanup checkout whose action name is in another letter case',
    path: ROOT_CLEANUP,
    mutation: {
      transform: (text: string) => {
        const checkout = `      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n`;
        const cased = `      - uses: Actions/Checkout@v4\n        with:\n          fetch-depth: 1\n`;
        anchored(text, checkout);
        return text.split(checkout).join(cased + checkout);
      },
    },
    expected: [
      {
        message: 'must mention actions/checkout only once, in its pinned step',
      },
    ],
  },
  {
    ruleId: 'RWA004',
    name: 'a cleanup checkout whose ref moves from with: to env:',
    path: ROOT_CLEANUP,
    mutation: {
      transform: (text: string) => {
        const ref = `          ref: \${{ github.event_name == 'workflow_dispatch' && github.event.repository.default_branch || github.sha }}\n`;
        const uses = `      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n`;
        anchored(text, ref);
        anchored(text, uses);
        return text
          .split(ref)
          .join('')
          .split(uses)
          .join(`${uses}        env:\n${ref}`);
      },
    },
    expected: [{ prefix: 'checkout must pin ref:' }],
  },
  {
    ruleId: 'RWA004',
    name: 'a cleanup checkout whose with: block carries a second ref after the pinned one',
    path: ROOT_CLEANUP,
    mutation: {
      transform: (text: string) => {
        const ref = `          ref: \${{ github.event_name == 'workflow_dispatch' && github.event.repository.default_branch || github.sha }}\n`;
        anchored(text, ref);
        return text.split(ref).join(`${ref}          ref: main\n`);
      },
    },
    expected: [{ prefix: 'checkout must pin ref:' }],
  },
  {
    ruleId: 'RWA004',
    name: 'a cleanup checkout whose pinned value sits under a key that merely ends in ref',
    path: ROOT_CLEANUP,
    mutation: {
      transform: (text: string) => {
        const ref = `          ref: \${{ github.event_name == 'workflow_dispatch' && github.event.repository.default_branch || github.sha }}\n`;
        anchored(text, ref);
        return text
          .split(ref)
          .join(ref.replace('          ref:', '          my_ref:'));
      },
    },
    expected: [{ prefix: 'checkout must pin ref:' }],
  },
  {
    ruleId: 'RWA004',
    name: 'a cleanup checkout that declares its with: block twice',
    path: ROOT_CLEANUP,
    mutation: {
      transform: (text: string) => {
        const ref = `          ref: \${{ github.event_name == 'workflow_dispatch' && github.event.repository.default_branch || github.sha }}\n`;
        const fetch = '          fetch-depth: 1\n';
        const withLine = '        with:\n';
        anchored(text, ref + fetch);
        return text.split(ref + fetch).join(`${ref}${withLine}${fetch}`);
      },
    },
    expected: [{ prefix: 'checkout must pin ref:' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a comment-refresh whose refresh job loses its plain-issue guard while another step keeps it',
    path: ROOT_COMMENT,
    mutation: {
      transform: (text: string) => {
        const job = `    if: github.event_name != 'issue_comment' || github.event.issue.pull_request != null\n`;
        const classify = '      - name: Classify review comment\n';
        anchored(text, job);
        anchored(text, classify);
        return text
          .split(job)
          .join('')
          .split(classify)
          .join(
            `${classify}        if: github.event_name != 'issue_comment' || github.event.issue.pull_request != null\n`,
          );
      },
    },
    expected: [{ message: 'must skip a plain-issue issue_comment event' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a comment-refresh whose refresh job guard is prefixed with true ||',
    path: ROOT_COMMENT,
    mutation: {
      transform: (text: string) => {
        const job = `    if: github.event_name != 'issue_comment' || github.event.issue.pull_request != null\n`;
        anchored(text, job);
        return text
          .split(job)
          .join(`    if: true || ${job.slice('    if: '.length)}`);
      },
    },
    expected: [{ message: 'must skip a plain-issue issue_comment event' }],
  },
  {
    ruleId: 'RWA004',
    name: 'a second cleanup checkout named in a folded block scalar beside the pinned one',
    path: ROOT_CLEANUP,
    mutation: {
      transform: (text: string) => {
        const checkout = `      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n`;
        const folded = [
          '      - uses: >-',
          '          actions/checkout@v4',
          '        with:',
          '          fetch-depth: 1',
          '',
        ].join('\n');
        anchored(text, checkout);
        return text.split(checkout).join(folded + checkout);
      },
    },
    expected: [
      {
        message: 'must mention actions/checkout only once, in its pinned step',
      },
    ],
  },
  {
    ruleId: 'RWA004',
    name: 'a second cleanup checkout whose action name escapes its slash beside the pinned one',
    path: ROOT_CLEANUP,
    mutation: {
      transform: (text: string) => {
        const checkout = `      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n`;
        const escaped = `      - "uses": "actions\\/checkout@v4"\n        with:\n          fetch-depth: 1\n`;
        anchored(text, checkout);
        return text.split(checkout).join(escaped + checkout);
      },
    },
    expected: [
      {
        message: 'must mention actions/checkout only once, in its pinned step',
      },
    ],
  },
  {
    ruleId: 'RWA004',
    name: 'a cleanup step whose name mentions actions/checkout beside the pinned checkout',
    path: ROOT_CLEANUP,
    mutation: {
      transform: (text: string) => {
        const checkout = `      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n`;
        const named = `      - name: Verify actions/checkout@v4 pin\n        run: echo verified\n`;
        anchored(text, checkout);
        return text.split(checkout).join(named + checkout);
      },
    },
    expected: [
      {
        message: 'must mention actions/checkout only once, in its pinned step',
      },
    ],
  },
  {
    ruleId: 'RWA004',
    name: 'a cleanup checkout whose with: block carries a second quoted ref key beside the pinned one',
    path: ROOT_CLEANUP,
    mutation: {
      transform: (text: string) => {
        const ref = `          ref: \${{ github.event_name == 'workflow_dispatch' && github.event.repository.default_branch || github.sha }}\n`;
        anchored(text, ref);
        return text.split(ref).join(`${ref}          "ref": main\n`);
      },
    },
    expected: [{ prefix: 'checkout must pin ref:' }],
  },
  {
    ruleId: 'RWA004',
    name: 'a cleanup checkout that declares a second quoted with: block after the pinned one',
    path: ROOT_CLEANUP,
    mutation: {
      transform: (text: string) => {
        const ref = `          ref: \${{ github.event_name == 'workflow_dispatch' && github.event.repository.default_branch || github.sha }}\n`;
        const fetch = '          fetch-depth: 1\n';
        anchored(text, ref + fetch);
        return text
          .split(ref + fetch)
          .join(`${ref}${fetch}        "with":\n          ref: main\n`);
      },
    },
    expected: [{ prefix: 'checkout must pin ref:' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a refresh job guard wrapped with a true || prefix does not skip plain issues',
    path: ROOT_COMMENT,
    mutation: {
      transform: (text: string) => {
        const job = `    if: github.event_name != 'issue_comment' || github.event.issue.pull_request != null\n`;
        anchored(text, job);
        return text
          .split(job)
          .join(
            `    if: \${{ true || github.event_name != 'issue_comment' || github.event.issue.pull_request != null }}\n`,
          );
      },
    },
    expected: [{ message: 'must skip a plain-issue issue_comment event' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a refresh job that declares a second if: key after its guard',
    path: ROOT_COMMENT,
    mutation: {
      transform: (text: string) => {
        const job = `    if: github.event_name != 'issue_comment' || github.event.issue.pull_request != null\n`;
        anchored(text, job);
        return text.split(job).join(`${job}    if: true\n`);
      },
    },
    expected: [{ message: 'refresh job must declare exactly one if: key' }],
  },
  {
    ruleId: 'RWA004',
    name: 'a second checkout in a one-line flow mapping whose quoted hash hid its uses key',
    path: ROOT_CLEANUP,
    mutation: {
      transform: (text: string) => {
        const anchor =
          '      - name: Require a merged PR for workflow_dispatch\n';
        const flow = `      - { name: "x #", uses: actions/checkout@v4, with: { ref: "\${{ github.event.pull_request.head.sha }}", fetch-depth: 0 } }\n`;
        anchored(text, anchor);
        return text.split(anchor).join(flow + anchor);
      },
    },
    expected: [
      {
        message: 'must mention actions/checkout only once, in its pinned step',
      },
    ],
  },
  {
    ruleId: 'RWA004',
    name: 'a cleanup checkout whose ref input has an upper-case key beside the pinned one',
    path: ROOT_CLEANUP,
    mutation: {
      transform: (text: string) => {
        const ref = `          ref: \${{ github.event_name == 'workflow_dispatch' && github.event.repository.default_branch || github.sha }}\n`;
        anchored(text, ref);
        return text
          .split(ref)
          .join(
            `${ref}          REF: \${{ github.event.pull_request.head.sha }}\n`,
          );
      },
    },
    expected: [{ prefix: 'checkout must pin ref:' }],
  },
  {
    ruleId: 'RWA004',
    name: 'a cleanup checkout that declares an upper-case WITH block after the pinned one',
    path: ROOT_CLEANUP,
    mutation: {
      transform: (text: string) => {
        const ref = `          ref: \${{ github.event_name == 'workflow_dispatch' && github.event.repository.default_branch || github.sha }}\n`;
        const fetch = '          fetch-depth: 1\n';
        anchored(text, ref + fetch);
        return text
          .split(ref + fetch)
          .join(`${ref}${fetch}        WITH:\n          ref: main\n`);
      },
    },
    expected: [{ prefix: 'checkout must pin ref:' }],
  },
  {
    ruleId: 'RWA005',
    name: 'a refresh job that declares an upper-case IF key after its guard',
    path: ROOT_COMMENT,
    mutation: {
      transform: (text: string) => {
        const job = `    if: github.event_name != 'issue_comment' || github.event.issue.pull_request != null\n`;
        anchored(text, job);
        return text.split(job).join(`${job}    IF: true\n`);
      },
    },
    expected: [{ message: 'refresh job must declare exactly one if: key' }],
  },
  {
    ruleId: 'RWA004',
    name: 'a second checkout whose uses key sits on a flow continuation line that starts with a hash',
    path: ROOT_CLEANUP,
    mutation: {
      transform: (text: string) => {
        const anchor =
          '      - name: Require a merged PR for workflow_dispatch\n';
        const split = `      - { name: "x\n        #", uses: actions/checkout@v4, with: { ref: "\${{ github.event.pull_request.head.sha }}", fetch-depth: 0 } }\n`;
        anchored(text, anchor);
        return text.split(anchor).join(split + anchor);
      },
    },
    expected: [
      {
        message: 'must mention actions/checkout only once, in its pinned step',
      },
    ],
  },
  {
    ruleId: 'RWA004',
    name: 'a cleanup comment that names actions/checkout with a tag is reported',
    path: ROOT_CLEANUP,
    mutation: {
      transform: (text: string) => {
        const anchor =
          '      - name: Require a merged PR for workflow_dispatch\n';
        anchored(text, anchor);
        return text
          .split(anchor)
          .join(
            `      # Pinned: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\n${anchor}`,
          );
      },
    },
    expected: [
      {
        message: 'must mention actions/checkout only once, in its pinned step',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a template self-waiver notice that survives only as a same-named step in the gate job',
    path: 'idd-template/.github/workflows/idd-advisory-convergence.yml',
    mutation: {
      transform: (text: string) => {
        const real =
          '      - name: Notice when no helper runtime is configured\n';
        const decoy = [
          '      - name: Notice when no helper runtime is configured',
          "        if: steps.allowlist.outputs.touched == 'true'",
          '        run: echo "::notice::decoy"',
          '',
        ].join('\n');
        const job = '  idd-advisory-convergence-self-waiver:\n';
        anchored(text, real);
        anchored(text, job);
        return text
          .split(real)
          .join('      - name: Notice removed\n')
          .split(job)
          .join(`${decoy}${job}`);
      },
    },
    expected: [
      {
        message:
          'must keep a non-failing notice step for an unconfigured helper runtime',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a template self-waiver post step that loses its instructions-only exclusion while a same-named step in the gate job keeps it',
    path: 'idd-template/.github/workflows/idd-advisory-convergence.yml',
    mutation: {
      transform: (text: string) => {
        const exclusion =
          "steps.profile.outputs.profile != 'instructions-only' && ";
        const decoy = [
          '      - name: Post the self-referential-bootstrap-auto waiver',
          "        if: steps.profile.outputs.profile != 'instructions-only'",
          '        run: echo decoy',
          '',
        ].join('\n');
        const job = '  idd-advisory-convergence-self-waiver:\n';
        anchored(text, exclusion);
        anchored(text, job);
        return text.split(exclusion).join('').split(job).join(`${decoy}${job}`);
      },
    },
    expected: [{ prefix: "post step's if: must exclude instructions-only" }],
  },
  {
    ruleId: 'RWA005',
    name: 'a template self-waiver with a second, failing notice step of the same name',
    path: 'idd-template/.github/workflows/idd-advisory-convergence.yml',
    mutation: {
      transform: (text: string) => {
        const post =
          '      - name: Post the self-referential-bootstrap-auto waiver\n';
        const decoy = [
          '      - name: Notice when no helper runtime is configured',
          "        if: steps.allowlist.outputs.touched == 'true'",
          '        run: exit 1',
          '',
        ].join('\n');
        anchored(text, post);
        return text.split(post).join(`${decoy}${post}`);
      },
    },
    expected: [
      {
        message:
          'the "Notice when no helper runtime is configured" step must be declared exactly once',
      },
    ],
  },
  {
    ruleId: 'RWA005',
    name: 'a template self-waiver with a second post step of the same name',
    path: 'idd-template/.github/workflows/idd-advisory-convergence.yml',
    mutation: {
      transform: (text: string) => {
        const post =
          '      - name: Post the self-referential-bootstrap-auto waiver\n';
        const decoy = [
          '      - name: Post the self-referential-bootstrap-auto waiver',
          "        if: steps.allowlist.outputs.touched == 'true' && steps.profile.outputs.profile != 'instructions-only'",
          '        run: echo decoy',
          '',
        ].join('\n');
        anchored(text, post);
        return text.split(post).join(`${decoy}${post}`);
      },
    },
    expected: [
      {
        message:
          'the "Post the self-referential-bootstrap-auto waiver" step must be declared exactly once',
      },
    ],
  },
  {
    ruleId: 'RWA004',
    name: 'a cleanup checkout that adds a repository override beside the pinned ref',
    path: ROOT_CLEANUP,
    mutation: {
      transform: (text: string) => {
        const ref = `          ref: \${{ github.event_name == 'workflow_dispatch' && github.event.repository.default_branch || github.sha }}\n`;
        anchored(text, ref);
        return text
          .split(ref)
          .join(`${ref}          repository: attacker/fork\n`);
      },
    },
    expected: [
      {
        message:
          'checkout with: must declare only ref, fetch-depth, and persist-credentials',
      },
    ],
  },
  {
    ruleId: 'RWA004',
    name: 'a template cleanup checkout that adds a repository override beside the pinned ref',
    path: 'idd-template/.github/workflows/post-merge-cleanup.yml',
    mutation: {
      transform: (text: string) => {
        const ref = `          ref: \${{ github.event_name == 'workflow_dispatch' && github.event.repository.default_branch || github.sha }}\n`;
        anchored(text, ref);
        return text
          .split(ref)
          .join(`${ref}          repository: attacker/fork\n`);
      },
    },
    expected: [
      {
        message:
          'checkout with: must declare only ref, fetch-depth, and persist-credentials',
      },
    ],
  },
  {
    ruleId: 'RWA004',
    name: 'a cleanup checkout whose extra input key is escaped beside the pinned ref',
    path: ROOT_CLEANUP,
    mutation: {
      transform: (text: string) => {
        const ref = `          ref: \${{ github.event_name == 'workflow_dispatch' && github.event.repository.default_branch || github.sha }}\n`;
        anchored(text, ref);
        return text
          .split(ref)
          .join(
            `${ref}          "\\u0072\\u0065\\u0070\\u006f\\u0073\\u0069\\u0074\\u006f\\u0072\\u0079": attacker/fork\n`,
          );
      },
    },
    expected: [
      {
        message:
          'checkout with: must declare only ref, fetch-depth, and persist-credentials',
      },
    ],
  },
  {
    ruleId: 'RWA004',
    name: 'a cleanup checkout whose extra input key carries a tag beside the pinned ref',
    path: ROOT_CLEANUP,
    mutation: {
      transform: (text: string) => {
        const ref = `          ref: \${{ github.event_name == 'workflow_dispatch' && github.event.repository.default_branch || github.sha }}\n`;
        anchored(text, ref);
        return text
          .split(ref)
          .join(`${ref}          !!str repository: attacker/fork\n`);
      },
    },
    expected: [
      {
        message:
          'checkout with: must declare only ref, fetch-depth, and persist-credentials',
      },
    ],
  },
  {
    ruleId: 'RWA004',
    name: 'a cleanup checkout whose extra input follows a bare carriage return beside the pinned ref',
    path: ROOT_CLEANUP,
    mutation: {
      transform: (text: string) => {
        const ref = `          ref: \${{ github.event_name == 'workflow_dispatch' && github.event.repository.default_branch || github.sha }}\n`;
        anchored(text, ref);
        return text
          .split(ref)
          .join(`${ref.slice(0, -1)}\r          repository: attacker/fork\n`);
      },
    },
    expected: [
      {
        message: 'a line break other than LF cannot be read by this audit',
      },
    ],
  },
  {
    ruleId: 'RWA004',
    name: 'a cleanup checkout whose extra input follows a comment and a bare carriage return beside the pinned ref',
    path: ROOT_CLEANUP,
    mutation: {
      transform: (text: string) => {
        const ref = `          ref: \${{ github.event_name == 'workflow_dispatch' && github.event.repository.default_branch || github.sha }}\n`;
        anchored(text, ref);
        return text
          .split(ref)
          .join(
            `${ref}          # note\r          repository: attacker/fork\n`,
          );
      },
    },
    expected: [
      {
        message: 'a line break other than LF cannot be read by this audit',
      },
    ],
  },
  {
    ruleId: 'RWA004',
    name: 'a cleanup checkout that continues a value at step indent so that an extra input follows',
    path: ROOT_CLEANUP,
    mutation: {
      transform: (text: string) => {
        const fetch = '          fetch-depth: 1\n';
        anchored(text, fetch);
        return text
          .split(fetch)
          .join(`${fetch}        x"\n          repository: attacker/evil\n`);
      },
    },
    expected: [{ message: 'checkout step may declare only its own step keys' }],
  },
  {
    ruleId: 'RWA002',
    name: 'a pull_request workflow whose pull_request key follows a U+0085 line break',
    path: '.github/workflows/lint.yml',
    mutation: {
      from: '\n  pull_request:',
      to: '\n\u0085  pull_request:',
    },
    expected: [
      { message: 'a line break other than LF cannot be read by this audit' },
    ],
  },
  {
    ruleId: 'RWA002',
    name: 'a codeql workflow whose on: block a U+2028 break cuts before its pull_request key',
    path: '.github/workflows/codeql.yml',
    mutation: {
      from: '\n  pull_request:',
      to: '\n  pull_request_target:\u2028permissions: write-all\n  pull_request:',
    },
    expected: [
      { message: 'a line break other than LF cannot be read by this audit' },
    ],
  },
  // RWA001: the pnpm-boundary aggregate shape (#4993).
  {
    ruleId: 'RWA001',
    name: 'a pnpm-boundary aggregate that can be skipped when the run is cancelled',
    path: PNPM_BOUNDARY,
    mutation: {
      from: `    if: \${{ always() }}\n`,
      to: `    if: \${{ !cancelled() }}\n`,
    },
    expected: [
      {
        prefix:
          // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression under test, not a forgotten template placeholder.
          'pnpm-boundary must declare exactly `if: ${{ always() }}` -- a skipped required check passes',
      },
    ],
  },
  {
    ruleId: 'RWA001',
    name: 'a pnpm-boundary aggregate without its if: line',
    path: PNPM_BOUNDARY,
    mutation: { from: `    if: \${{ always() }}\n`, to: '' },
    expected: [{ prefix: 'pnpm-boundary must declare exactly `if:' }],
  },
  {
    ruleId: 'RWA001',
    name: 'a pnpm-boundary aggregate that no longer waits on the full run',
    path: PNPM_BOUNDARY,
    mutation: { from: '      - pnpm-boundary-full\n', to: '' },
    expected: [
      {
        message:
          'pnpm-boundary must declare needs: as a block list of exactly pnpm-boundary-group and pnpm-boundary-full',
      },
    ],
  },
  {
    ruleId: 'RWA001',
    name: 'a pnpm-boundary aggregate whose needs: is a single scalar',
    path: PNPM_BOUNDARY,
    mutation: {
      from: '    needs:\n      - pnpm-boundary-group\n      - pnpm-boundary-full\n',
      to: '    needs: pnpm-boundary-group\n',
    },
    expected: [{ prefix: 'pnpm-boundary must declare needs: as a block list' }],
  },
  {
    ruleId: 'RWA001',
    name: 'a pnpm-boundary aggregate that continues on error',
    path: PNPM_BOUNDARY,
    mutation: {
      from: '    timeout-minutes: 5\n',
      to: '    timeout-minutes: 5\n    continue-on-error: true\n',
    },
    expected: [{ message: 'pnpm-boundary must not continue on error' }],
  },
  // RWA008: the pnpm-boundary shards (#4993).
  {
    ruleId: 'RWA008',
    name: 'a shard selector that ignores a caller lint-command',
    path: PNPM_BOUNDARY,
    mutation: {
      from: ` && (inputs.lint-command || 'pnpm run check') == 'pnpm run check' }}`,
      to: ' }}',
    },
    expected: [{ prefix: "pnpm-boundary-group's if: must be exactly" }],
  },
  {
    ruleId: 'RWA008',
    name: 'a full-run selector that is not the negation of the shard selector',
    path: PNPM_BOUNDARY,
    mutation: {
      from: `    if: \${{ !(github.repository`,
      to: `    if: \${{ (github.repository`,
    },
    expected: [{ prefix: "pnpm-boundary-full's if: must be exactly" }],
  },
  {
    ruleId: 'RWA008',
    name: 'a shard matrix that cancels its siblings on the first failure',
    path: PNPM_BOUNDARY,
    mutation: {
      from: '      fail-fast: false\n',
      to: '      fail-fast: true\n',
    },
    expected: [
      {
        prefix:
          'pnpm-boundary-group must set strategy.fail-fast: false -- one failed shard must not cancel the others',
      },
    ],
  },
  {
    ruleId: 'RWA008',
    name: 'a shard matrix that drops required Node LTS versions',
    path: PNPM_BOUNDARY,
    mutation: {
      from: `        node-version: ${PNPM_BOUNDARY_NODE_VERSION_MATRIX}\n`,
      to: `        node-version: \${{ fromJSON('["24.x"]') }}\n`,
    },
    expected: [
      {
        prefix:
          "pnpm-boundary-group's matrix must use the supported Node version selector",
      },
    ],
  },
  {
    ruleId: 'RWA008',
    name: 'a single-version selector that treats any caller file as the local floor',
    path: PNPM_BOUNDARY,
    mutation: {
      from: "github.repository == 'kurone-kito/idd-skill' && inputs.node-version-file == '.node-version'",
      to: "inputs.node-version-file == '.node-version'",
    },
    expected: [
      {
        prefix:
          "pnpm-boundary-group's matrix must use the supported Node version selector",
      },
    ],
  },
  {
    ruleId: 'RWA008',
    name: 'a local shard matrix that interpolates node-version into JSON unsafely',
    path: PNPM_BOUNDARY,
    mutation: {
      from: "format('[{0}]', toJSON(inputs.node-version || '24.x'))",
      to: "format('[\"{0}\"]', inputs.node-version || '24.x')",
    },
    expected: [
      {
        prefix:
          "pnpm-boundary-group's matrix must use the supported Node version selector",
      },
    ],
  },
  {
    ruleId: 'RWA008',
    name: 'a shard matrix that drops the typecheck shard',
    path: PNPM_BOUNDARY,
    mutation: {
      from: '          - shard: typecheck\n            check-groups: typecheck\n',
      to: '',
    },
    expected: [
      {
        prefix:
          "pnpm-boundary-group's matrix must use the supported Node version selector",
      },
    ],
  },
  {
    ruleId: 'RWA008',
    name: 'a shard matrix entry with an unsupported key',
    path: PNPM_BOUNDARY,
    mutation: {
      from: '            shard: lint\n            check-groups: lint\n',
      to: '            shard: lint\n            check-groups: lint\n            unsupported: true\n',
    },
    expected: [
      {
        includes: 'exact check-group include list',
      },
    ],
  },
  {
    ruleId: 'RWA008',
    name: 'a distribution shard that no longer runs the audit group',
    path: PNPM_BOUNDARY,
    mutation: {
      from: '            check-groups: build:check audit\n',
      to: '            check-groups: build:check\n',
    },
    expected: [
      {
        prefix:
          "pnpm-boundary-group's matrix must use the supported Node version selector",
      },
    ],
  },
  {
    ruleId: 'RWA008',
    name: 'a shard matrix that restores a Node 26.x exclude for a test part',
    path: PNPM_BOUNDARY,
    mutation: {
      from: '            check-groups: build:check audit\n',
      to: '            check-groups: build:check audit\n        exclude:\n          - node-version: 26.x\n            shard: test-1\n',
    },
    expected: [
      {
        prefix:
          "pnpm-boundary-group's matrix must use the supported Node version selector",
      },
    ],
  },
  {
    ruleId: 'RWA008',
    name: 'a shard matrix that excludes lint from Node 24.x instead of pinning it',
    path: PNPM_BOUNDARY,
    mutation: {
      from: '            check-groups: build:check audit\n',
      to: '            check-groups: build:check audit\n        exclude:\n          - node-version: 24.x\n            shard: lint\n',
    },
    expected: [
      {
        prefix:
          "pnpm-boundary-group's matrix must use the supported Node version selector",
      },
    ],
  },
  {
    ruleId: 'RWA008',
    name: 'a lint include pinned to Node 24.x',
    path: PNPM_BOUNDARY,
    mutation: {
      from: '          - node-version: 22.x\n            shard: lint\n',
      to: '          - node-version: 24.x\n            shard: lint\n',
    },
    expected: [
      {
        prefix:
          "pnpm-boundary-group's matrix must use the supported Node version selector",
      },
    ],
  },
  {
    ruleId: 'RWA008',
    name: 'a lint include with no Node version',
    path: PNPM_BOUNDARY,
    mutation: {
      from: '          - node-version: 22.x\n            shard: lint\n',
      to: '          - shard: lint\n',
    },
    expected: [
      {
        prefix:
          "pnpm-boundary-group's matrix must use the supported Node version selector",
      },
    ],
  },
  {
    ruleId: 'RWA008',
    name: 'a lint shard on the shard axis, where it would run on every version',
    path: PNPM_BOUNDARY,
    mutation: {
      from: '        shard:\n          - typecheck\n',
      to: '        shard:\n          - lint\n          - typecheck\n',
    },
    expected: [
      {
        prefix:
          "pnpm-boundary-group's matrix must use the supported Node version selector",
      },
    ],
  },
  {
    ruleId: 'RWA008',
    name: 'a test part that drops its test-files',
    path: PNPM_BOUNDARY,
    mutation: {
      transform: (text: string) => {
        const start = anchored(text, '          - shard: test-3\n');
        const end = anchored(text, '          - shard: distribution\n');
        return `${text.slice(0, start)}          - shard: test-3\n            check-groups: test\n${text.slice(end)}`;
      },
    },
    expected: [{ includes: 'each test part also lists its test-files' }],
  },
  {
    ruleId: 'RWA008',
    name: 'a test file listed in two test parts',
    path: PNPM_BOUNDARY,
    mutation: {
      transform: (text: string) => {
        const first = testPartFirstPath(text, 'test-1');
        const header =
          '          - shard: test-2\n            check-groups: test\n            test-files: |-\n';
        const at = anchored(text, header) + header.length;
        return `${text.slice(0, at)}              ${first}\n${text.slice(at)}`;
      },
    },
    expected: [{ includes: 'is listed in more than one test part' }],
  },
  {
    ruleId: 'RWA008',
    name: 'a test part list that drops the repository test of the audit',
    path: PNPM_BOUNDARY,
    mutation: {
      transform: (text: string) => {
        const line = '              tests/repository-workflow-audit.test.mts\n';
        anchored(text, line);
        return text.replace(line, '');
      },
    },
    expected: [
      {
        message:
          'tests/repository-workflow-audit.test.mts must be listed in a test part -- that file holds the repository test that fails when any other test file is listed in no part',
      },
    ],
  },
  {
    ruleId: 'RWA008',
    name: 'a test part that lists a path outside tests/',
    path: PNPM_BOUNDARY,
    mutation: {
      transform: (text: string) =>
        text.replace(
          testPartFirstPath(text, 'test-3'),
          'scripts/repository-workflow-audit.mjs',
        ),
    },
    expected: [{ includes: 'each test part also lists its test-files' }],
  },
  {
    ruleId: 'RWA008',
    name: 'a test part step that drops the isolate-state import',
    path: PNPM_BOUNDARY,
    mutation: {
      from: 'pnpm exec node --test --import ./tests/isolate-state.mts $TEST_FILES',
      to: 'pnpm exec node --test $TEST_FILES',
    },
    expected: [{ includes: 'in exactly one step with if:' }],
  },
  {
    ruleId: 'RWA008',
    name: 'a test part step that reads its files from another matrix key',
    path: PNPM_BOUNDARY,
    mutation: {
      from: `          TEST_FILES: \${{ matrix.test-files }}\n`,
      to: `          TEST_FILES: \${{ matrix.check-groups }}\n`,
    },
    expected: [{ includes: 'in exactly one step with if:' }],
  },
  {
    ruleId: 'RWA008',
    name: 'a check-groups step that also runs for the test parts',
    path: PNPM_BOUNDARY,
    mutation: {
      from: `        if: \${{ !startsWith(matrix.shard, 'test-') }}\n`,
      to: '',
    },
    expected: [{ includes: 'in exactly one step with if:' }],
  },
  {
    ruleId: 'RWA008',
    name: 'a full run that runs a test part',
    path: PNPM_BOUNDARY,
    mutation: {
      transform: (text: string) =>
        replaceInJob(
          text,
          'pnpm-boundary-full',
          `      - name: Check distributable pnpm boundary\n`,
          `      - name: Run a test part\n        run: pnpm exec node --test $TEST_FILES\n      - name: Check distributable pnpm boundary\n`,
        ),
    },
    expected: [
      {
        message:
          'pnpm-boundary-full must not run a test part -- its lint-command step runs the whole suite once',
      },
    ],
  },
  {
    ruleId: 'RWA008',
    name: 'a shard matrix with a second axis that multiplies the shards',
    path: PNPM_BOUNDARY,
    mutation: {
      from: '      matrix:\n',
      to: '      matrix:\n        os:\n          - ubuntu-latest\n',
    },
    expected: [
      {
        prefix:
          "pnpm-boundary-group's matrix must use the supported Node version selector",
      },
    ],
  },
  {
    ruleId: 'RWA008',
    name: 'a shard job with its own concurrency group',
    path: PNPM_BOUNDARY,
    mutation: {
      transform: (text: string) =>
        replaceInJob(
          text,
          'pnpm-boundary-group',
          '    strategy:\n',
          '    concurrency:\n      group: pnpm-boundary-shard\n      cancel-in-progress: true\n    strategy:\n',
        ),
    },
    expected: [
      {
        prefix:
          'pnpm-boundary-group must not declare its own concurrency -- a job-level group could cancel a sibling shard',
      },
    ],
  },
  {
    ruleId: 'RWA008',
    name: 'a workflow concurrency group shared by both Node lanes',
    path: PNPM_BOUNDARY,
    mutation: {
      from: `  group: \${{ github.workflow }}-\${{ github.ref }}\n`,
      to: `  group: pnpm-boundary-\${{ github.ref }}\n`,
    },
    expected: [
      {
        prefix:
          // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression under test, not a forgotten template placeholder.
          'the workflow concurrency group must stay ${{ github.workflow }}-${{ github.ref }}',
      },
    ],
  },
  {
    ruleId: 'RWA008',
    name: 'a shard step that passes a literal -- to the check script',
    path: PNPM_BOUNDARY,
    mutation: {
      from: `        run: pnpm run check \${{ matrix.check-groups }}\n`,
      to: `        run: pnpm run check -- \${{ matrix.check-groups }}\n`,
    },
    expected: [
      {
        message:
          // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression under test, not a forgotten template placeholder.
          "pnpm-boundary-group must run `pnpm run check ${{ matrix.check-groups }}` in exactly one step with if: ${{ !startsWith(matrix.shard, 'test-') }}",
      },
    ],
  },
  {
    ruleId: 'RWA008',
    name: 'a boundary check that runs in every shard',
    path: PNPM_BOUNDARY,
    mutation: {
      from: `        if: \${{ matrix.shard == 'distribution' }}\n`,
      to: '',
    },
    expected: [
      {
        message:
          // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression under test, not a forgotten template placeholder.
          "pnpm-boundary-group must run `${{ inputs.boundary-command || 'node scripts/check-pnpm-boundary.mjs' }}` in exactly one step with if: ${{ matrix.shard == 'distribution' }}",
      },
    ],
  },
  {
    ruleId: 'RWA008',
    name: 'a full run that runs the suite twice',
    path: PNPM_BOUNDARY,
    mutation: {
      transform: (text: string) =>
        replaceInJob(
          text,
          'pnpm-boundary-full',
          `      - name: Check distributable pnpm boundary\n`,
          `      - name: Run project checks again\n        run: pnpm run check\n      - name: Check distributable pnpm boundary\n`,
        ),
    },
    expected: [
      {
        message:
          // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression under test, not a forgotten template placeholder.
          "pnpm-boundary-full must run `${{ inputs.lint-command || 'pnpm run check' }}` in exactly one step with no if:",
      },
    ],
  },
  {
    ruleId: 'RWA008',
    name: 'a shard step that continues on error',
    path: PNPM_BOUNDARY,
    mutation: {
      from: '      - name: Run project check groups\n',
      to: '      - name: Run project check groups\n        continue-on-error: true\n',
    },
    expected: [
      {
        prefix:
          'pnpm-boundary-group must not continue on error -- a failing check would pass the aggregate',
      },
    ],
  },
  {
    ruleId: 'RWA008',
    name: 'an aggregate step that reads only one result',
    path: PNPM_BOUNDARY,
    mutation: {
      from: `          FULL_RESULT: \${{ needs.pnpm-boundary-full.result }}\n`,
      to: '',
    },
    expected: [
      {
        prefix:
          'pnpm-boundary must have exactly one step, whose env: is exactly',
      },
    ],
  },
  {
    ruleId: 'RWA008',
    name: 'an aggregate step that passes a failed suite',
    path: PNPM_BOUNDARY,
    mutation: {
      from: '          exit 1\n',
      to: '          exit 0\n',
    },
    expected: [
      {
        prefix:
          "pnpm-boundary's step must pass only when pnpm-boundary-group succeeded and pnpm-boundary-full was skipped, or the reverse",
      },
    ],
  },
  {
    ruleId: 'RWA008',
    name: 'an aggregate echo line that carries a second command',
    path: PNPM_BOUNDARY,
    mutation: {
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal shell parameter expansion under test, not a forgotten template placeholder.
      from: '          echo "pnpm-boundary-full: ${FULL_RESULT:-<empty>}"\n',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal shell parameter expansion under test, not a forgotten template placeholder.
      to: '          echo "pnpm-boundary-full: ${FULL_RESULT:-<empty>}"; exit 0\n',
    },
    expected: [
      {
        prefix: "pnpm-boundary's step must pass only when pnpm-boundary-group",
      },
    ],
  },
  {
    ruleId: 'RWA008',
    name: 'an aggregate step that switches to another shell',
    path: PNPM_BOUNDARY,
    mutation: {
      from: '      - name: Require the check suite to pass\n',
      to: '      - name: Require the check suite to pass\n        shell: python\n',
    },
    expected: [
      {
        prefix: "pnpm-boundary's step must pass only when pnpm-boundary-group",
      },
    ],
  },
  {
    ruleId: 'RWA008',
    name: 'a pnpm-boundary workflow outside the YAML subset',
    path: PNPM_BOUNDARY,
    mutation: {
      from: '      fail-fast: false\n',
      to: '      fail-fast: &fast false\n',
    },
    expected: [{ prefix: 'cannot be read: anchor at line' }],
  },
  {
    ruleId: 'RWA008',
    name: 'a missing pnpm-boundary workflow',
    path: PNPM_BOUNDARY,
    omit: [PNPM_BOUNDARY],
    expected: [{ message: 'required input is missing or unreadable' }],
  },
  {
    ruleId: 'RWA008',
    name: 'a Node 22 floor lane that calls another workflow',
    path: PNPM_BOUNDARY_FLOOR,
    mutation: {
      from: '    uses: ./.github/workflows/pnpm-boundary.yml\n',
      to: '    uses: ./.github/workflows/lint.yml\n',
    },
    expected: [
      {
        prefix:
          'pnpm-boundary-node22-floor must call ./.github/workflows/pnpm-boundary.yml',
      },
    ],
  },
  {
    ruleId: 'RWA008',
    name: 'a Node 22 floor lane that passes its own lint-command',
    path: PNPM_BOUNDARY_FLOOR,
    mutation: {
      from: '      node-version-file: .node-version\n',
      to: '      node-version-file: .node-version\n      lint-command: pnpm run check\n',
    },
    expected: [
      {
        prefix:
          "pnpm-boundary-node22-floor must not pass lint-command -- a caller's own lint-command selects the full run",
      },
    ],
  },
  {
    ruleId: 'RWA008',
    name: 'a Node 22 floor workflow that also runs on pull_request',
    path: PNPM_BOUNDARY_FLOOR,
    mutation: {
      from: '  workflow_dispatch:\n',
      to: '  workflow_dispatch:\n  pull_request:\n',
    },
    expected: [
      {
        message:
          'the Node 22 floor workflow must use workflow_dispatch only, so it does not duplicate the pull_request matrix',
      },
    ],
  },
  {
    ruleId: 'RWA008',
    name: 'a reusable workflow that changes its Node version default',
    path: PNPM_BOUNDARY,
    mutation: {
      from: '      node-version:\n        default: 24.x\n',
      to: '      node-version:\n        default: 26.x\n',
    },
    expected: [
      {
        message:
          'workflow_call must preserve the existing input names, types, and defaults so downstream callers keep their contract',
      },
    ],
  },
  {
    ruleId: 'RWA008',
    name: 'a Node 22 floor caller that stops selecting the repository version file',
    path: PNPM_BOUNDARY_FLOOR,
    mutation: {
      from: '      node-version-file: .node-version\n',
      to: '',
    },
    expected: [
      {
        message:
          "pnpm-boundary-node22-floor must pass node-version-file: .node-version so the local floor lane uses the repository's Node 22 selector",
      },
    ],
  },
  {
    ruleId: 'RWA008',
    name: 'a same-repository workflow_call matrix that ignores node-version',
    path: PNPM_BOUNDARY,
    mutation: {
      from: "inputs.node-version || '24.x'",
      to: "inputs.node-version || '22.x'",
    },
    expected: [
      {
        prefix:
          "pnpm-boundary-group's matrix must use the supported Node version selector",
      },
    ],
  },
];

test('RWA004, RWA006, and RWA007 accept the real workflow copies', () => {
  const root = fixtureRoot();
  withRoot(root, () => {
    assert.deepEqual(collectRepositoryWorkflowViolations(root), []);
  });
});

test('the workflow audit CLI exits zero on a clean scratch root', () => {
  const root = fixtureRoot();
  withRoot(root, () => {
    const result = runCli(root);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /no violations/);
  });
});

test('the workflow audit CLI reports the rule ID and relative path of a violation', () => {
  const root = fixtureRoot({
    [ROOT_CLEANUP]: {
      from: '[ "$STATUS" = "clean" ]',
      to: '[ "$STATUS" = "pending" ]',
    },
  });
  withRoot(root, () => {
    const result = runCli(root);
    assert.equal(result.status, 1);
    assert.ok(
      result.stderr.includes(
        `repository-workflow-audit/RWA004: ${ROOT_CLEANUP}: guard must also check STATUS = clean`,
      ),
      result.stderr,
    );
  });
});

// Issue #3752: a violating fixture from each rule family must fail through the CLI
// with its rule ID and relative path, not only when the detector is called directly.
test('the workflow audit CLI reports one violation from each rule family by rule ID and path', () => {
  const ruleIds = [
    'RWA001',
    'RWA002',
    'RWA003',
    'RWA004',
    'RWA005',
    'RWA006',
    'RWA007',
    'RWA008',
  ] as const;
  for (const ruleId of ruleIds) {
    // The last violating fixture of each family, so the newest rows, which exercise
    // the checks changed in this round, are the ones that run through the CLI.
    const matching = RULE_CASES.filter(
      (candidate) =>
        candidate.ruleId === ruleId && candidate.mutation !== undefined,
    );
    const scenario = matching[matching.length - 1];
    assert.ok(scenario?.mutation, `no violating fixture for ${ruleId}`);
    const root = fixtureRoot(scenarioMutations(scenario));
    withRoot(root, () => {
      const result = runCli(root);
      const reported = scenario.violationPath ?? scenario.path;
      assert.equal(result.status, 1, `${ruleId}: ${result.stderr}`);
      assert.ok(
        result.stderr.includes(
          `repository-workflow-audit/${ruleId}: ${reported}: `,
        ),
        `${ruleId}: ${result.stderr}`,
      );
    });
  }
});

for (const scenario of RULE_CASES) {
  test(`${scenario.ruleId} flags ${scenario.name}`, () => {
    const root = fixtureRoot(scenarioMutations(scenario), scenario.omit ?? []);
    withRoot(root, () => {
      const violations = collectRepositoryWorkflowViolations(root);
      for (const expectation of scenario.expected) {
        const found = violations.some(
          (violation) =>
            violation.ruleId === scenario.ruleId &&
            violation.path === (scenario.violationPath ?? scenario.path) &&
            matches(violation.message, expectation),
        );
        assert.ok(
          found,
          `expected ${JSON.stringify(expectation)} in ${JSON.stringify(violations)}`,
        );
      }
    });
  });
}

test('a missing workflow copy is an inspection failure for every rule that reads it, never a clean result', () => {
  const root = fixtureRoot({}, [TEMPLATE_CLEANUP]);
  withRoot(root, () => {
    // The template cleanup copy is an input of both RWA004 and RWA007.
    assert.deepEqual(
      collectRepositoryWorkflowViolations(root).map(
        ({ ruleId, path, message }) => ({ ruleId, path, message }),
      ),
      [
        {
          ruleId: 'RWA004',
          path: TEMPLATE_CLEANUP,
          message: 'required input is missing or unreadable',
        },
        {
          ruleId: 'RWA007',
          path: TEMPLATE_CLEANUP,
          message: 'required input is missing or unreadable',
        },
      ],
    );
    assert.equal(runCli(root).status, 1);
  });
});

test('a missing advisory-convergence copy is an inspection failure for each rule that reads it', () => {
  const root = fixtureRoot({}, [ROOT_ADVISORY]);
  withRoot(root, () => {
    const violations = collectRepositoryWorkflowViolations(root);
    assert.deepEqual(
      violations
        .filter((violation) => violation.ruleId === 'RWA006')
        .map(({ ruleId, path, message }) => ({ ruleId, path, message })),
      [
        {
          ruleId: 'RWA006',
          path: ROOT_ADVISORY,
          message: 'required input is missing or unreadable',
        },
      ],
    );
    // The required-check rule reads the copy directly, so it reports the
    // missing input itself. The concurrency rule lists the directory instead,
    // so the absent copy shows up as a shortfall of pull_request workflows.
    assert.ok(
      violations.some(
        (violation) =>
          violation.ruleId === 'RWA001' &&
          violation.path === ROOT_ADVISORY &&
          violation.message === 'required input is missing or unreadable',
      ),
      'RWA001 must report the missing copy',
    );
    assert.ok(
      violations.some(
        (violation) =>
          violation.ruleId === 'RWA002' &&
          violation.path === '.github/workflows' &&
          violation.message.startsWith(
            'expected >= 5 pull_request-triggered workflows',
          ),
      ),
      'RWA002 must report the inventory shortfall',
    );
  });
});

test('a missing copy is recorded once per rule, however many checks read it', () => {
  const root = fixtureRoot({}, [ROOT_COMMENT]);
  withRoot(root, () => {
    const findings = collectRepositoryWorkflowViolations(root).filter(
      (violation) => violation.path === ROOT_COMMENT,
    );
    assert.deepEqual(findings, [
      {
        ruleId: 'RWA005',
        path: ROOT_COMMENT,
        message: 'required input is missing or unreadable',
      },
    ]);
  });
});

test('a top-level defaults block after jobs is not counted as a job', () => {
  // A reusable caller with one job stays a single-job workflow even when a
  // top-level defaults block follows the jobs block.
  const path = '.github/workflows/pnpm-boundary-node22-floor.yml';
  const root = fixtureRoot({
    [path]: {
      transform: (text: string) =>
        `${text}\ndefaults:\n  run:\n    shell: bash\n`,
    },
  });
  withRoot(root, () => {
    const violations = collectRepositoryWorkflowViolations(root);
    assert.equal(
      violations.some((violation) => violation.ruleId === 'RWA002'),
      false,
      JSON.stringify(violations),
    );
  });
});

test('a column-zero comment inside the jobs block does not end the job scan', () => {
  // A reusable caller's job count decides its exception, so a column-zero
  // comment right after jobs: must not end the scan before the one job.
  const path = '.github/workflows/pnpm-boundary-node22-floor.yml';
  const root = fixtureRoot({
    [path]: {
      transform: (text: string) => {
        assert.match(text, /\njobs:\n {2}[\w-]+:/);
        return text.replace(
          /\njobs:\n( {2}[\w-]+:)/,
          '\njobs:\n# A column-zero note inside the jobs block.\n$1',
        );
      },
    },
  });
  withRoot(root, () => {
    const violations = collectRepositoryWorkflowViolations(root);
    assert.equal(
      violations.some((violation) => violation.ruleId === 'RWA002'),
      false,
      JSON.stringify(violations),
    );
  });
});

test('an unnamed step after the template notice step is not part of that step', () => {
  const root = fixtureRoot({
    [TEMPLATE_ADVISORY]: {
      transform: (text: string) => {
        const notice = anchored(
          text,
          '- name: Notice when no helper runtime is configured',
        );
        const after = text.indexOf('\n      - ', notice + 1);
        assert.notEqual(
          after,
          -1,
          'fixture anchor not found: the step after the notice',
        );
        return `${text.slice(0, after)}\n      - run: exit 1${text.slice(after)}`;
      },
    },
  });
  withRoot(root, () => {
    const violations = collectRepositoryWorkflowViolations(root);
    assert.equal(
      violations.some((violation) =>
        violation.message.startsWith('notice step must not fail the job'),
      ),
      false,
      JSON.stringify(violations),
    );
  });

  // Positive control: with `exit 1` inside the notice step, the same check
  // must fire. Otherwise the clean result above could come from a check that
  // never reads the notice step.
  const control = fixtureRoot({
    [TEMPLATE_ADVISORY]: {
      from: 'echo "::notice::helperRuntime.profile resolves to instructions-only',
      to: 'exit 1; echo "::notice::helperRuntime.profile resolves to instructions-only',
    },
  });
  withRoot(control, () => {
    const violations = collectRepositoryWorkflowViolations(control);
    assert.equal(
      violations.some((violation) =>
        violation.message.startsWith('notice step must not fail the job'),
      ),
      true,
      JSON.stringify(violations),
    );
  });
});

test('a pull_request workflow saved with a .yaml extension is inventoried', () => {
  // GitHub loads .yaml workflows as well as .yml, so a pull_request .yaml file
  // without an effective cancel-in-progress setting must be reported.
  const root = fixtureRoot();
  const path = '.github/workflows/extra-pr.yaml';
  writeFileSync(
    join(root, path),
    [
      'name: Extra pull request check',
      'on:',
      '  pull_request:',
      'permissions:',
      '  contents: read',
      'jobs:',
      '  extra:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: echo ok',
      '',
    ].join('\n'),
  );
  withRoot(root, () => {
    const violations = collectRepositoryWorkflowViolations(root);
    assert.equal(
      violations.some(
        (violation) => violation.ruleId === 'RWA002' && violation.path === path,
      ),
      true,
      JSON.stringify(violations),
    );
  });
});

test('RWA007 does not count a commented-out setup-node use', () => {
  // A stray comment that names setup-node is not a step, so a healthy copy with
  // one must not fail the four-step inventory.
  const path =
    'idd-template/.github/workflows/idd-advisory-convergence-comment.yml';
  const real = '      - uses: actions/setup-node@v4\n';
  const root = fixtureRoot({
    [path]: {
      transform: (text: string) => {
        anchored(text, real);
        return text
          .split(real)
          .join(`      # - uses: actions/setup-node@v4\n${real}`);
      },
    },
  });
  withRoot(root, () => {
    const violations = collectRepositoryWorkflowViolations(root);
    assert.equal(
      violations.some((violation) => violation.ruleId === 'RWA007'),
      false,
      JSON.stringify(violations),
    );
  });
});

// #5150: the template floor steps run in adopter repositories, which ship no
// package.json from this repository. Each step checks only the runtime that
// setup-node installed for node-version 24.x, so a patch bump of this
// repository's Node 22 line never edits them.
const TEMPLATE_FLOOR_WORKFLOWS = [
  { path: TEMPLATE_ADVISORY, floorSteps: 2 },
  { path: TEMPLATE_COMMENT, floorSteps: 1 },
  { path: TEMPLATE_CLEANUP, floorSteps: 1 },
] as const;
const FLOOR_STEP_NAME = 'Assert Node.js floor';
const FLOOR_PROGRAM_OPEN = "node -e '";
const FORBIDDEN_FLOOR_TOKENS = [
  '22.23.5',
  '^22.23.5 || ^24.2.0 || >=26.0.0',
] as const;

interface TemplateFloorProgram {
  label: string;
  program: string;
}

function floorProgramSource(run: string, label: string): string {
  const lines = run.trimEnd().split('\n');
  assert.equal(
    lines[0],
    FLOOR_PROGRAM_OPEN,
    `${label}: unexpected run opening`,
  );
  assert.equal(
    lines.at(-1),
    "'",
    `${label}: the program must end the run body`,
  );
  const program = lines.slice(1, -1).join('\n');
  assert.equal(
    program.includes("'"),
    false,
    `${label}: an apostrophe would end the shell quote around the program`,
  );
  return program;
}

// Walks every job of the three live template files and returns the program of
// each "Assert Node.js floor" step, after checking that an actions/setup-node
// step comes right before it.
function templateFloorPrograms(): TemplateFloorProgram[] {
  const found: TemplateFloorProgram[] = [];
  for (const { path } of TEMPLATE_FLOOR_WORKFLOWS) {
    const jobs = yamlMapping(parsedWorkflowMapping(path).jobs, `${path} jobs`);
    for (const [jobId, job] of Object.entries(jobs)) {
      const steps = yamlMapping(job, `${path} jobs.${jobId}`).steps;
      assert.ok(
        Array.isArray(steps),
        `${path} jobs.${jobId}.steps is not a list`,
      );
      steps.forEach((step, index) => {
        const label = `${path} jobs.${jobId} step ${index}`;
        const mapping = yamlMapping(step, label);
        if (mapping.name !== FLOOR_STEP_NAME) {
          return;
        }
        const previous = yamlMapping(steps[index - 1], `${label} predecessor`);
        assert.ok(
          typeof previous.uses === 'string' &&
            previous.uses.startsWith('actions/setup-node@'),
          `${label}: the floor step must immediately follow actions/setup-node`,
        );
        assert.equal(typeof mapping.run, 'string', `${label}: run is not text`);
        found.push({
          label,
          program: floorProgramSource(mapping.run as string, label),
        });
      });
    }
  }
  return found;
}

// A runtime version and whether the floor program must accept it. The program
// runs in a context with no require, so a read of any file fails the case.
const FLOOR_RUNTIME_CASES: readonly (readonly [string, boolean])[] = [
  ['24.2.0', true],
  ['24.2.1', true],
  ['24.22.1', true],
  ['26.0.0', true],
  ['26.13.0', true],
  ['27.1.0', true],
  ['24.0.0', false],
  ['24.1.0', false],
  ['24.1.9', false],
  ['22.23.2', false],
  ['22.99.0', false],
  ['23.9.0', false],
  ['25.0.0', false],
  ['25.9.0', false],
  ['24.2.0-rc.1', false],
  ['24.3.0-nightly20261101abcdef', false],
  ['26.0.0-rc.1', false],
];

function runFloorProgram(
  program: string,
  version: string,
): { exitCode: number | undefined; diagnostics: string[] } {
  let exitCode: number | undefined;
  const diagnostics: string[] = [];
  runInNewContext(program, {
    process: {
      version: `v${version}`,
      versions: { node: version },
      exit: (code: number) => {
        exitCode = code;
      },
    },
    console: {
      error: (message: unknown) => diagnostics.push(String(message)),
    },
  });
  return { exitCode, diagnostics };
}

// Every way the program disagrees with the accept set. An empty list means the
// program accepts exactly Node 24 from 24.2 and Node 26 or later, with no
// prerelease, and names the 24.2 floor when it rejects.
function floorProgramFailures(program: string): string[] {
  const failures: string[] = [];
  for (const [version, accepted] of FLOOR_RUNTIME_CASES) {
    let result: ReturnType<typeof runFloorProgram>;
    try {
      result = runFloorProgram(program, version);
    } catch (error) {
      failures.push(`${version}: the program threw ${String(error)}`);
      continue;
    }
    if (accepted && result.exitCode !== undefined) {
      failures.push(`${version}: rejected a runtime inside the accept set`);
    }
    if (!accepted && result.exitCode !== 1) {
      failures.push(`${version}: accepted a runtime outside the accept set`);
    }
    if (!accepted && result.exitCode === 1) {
      const [message, ...rest] = result.diagnostics;
      if (
        rest.length > 0 ||
        !(message ?? '').startsWith(`Node v${version} does not satisfy`) ||
        !(message ?? '').includes('24.2')
      ) {
        failures.push(`${version}: the error must name the 24.2 floor once`);
      }
    }
  }
  return failures;
}

test('the template floor steps carry no copy of the engines.node range', () => {
  for (const { path } of TEMPLATE_FLOOR_WORKFLOWS) {
    const text = realText(path);
    for (const token of FORBIDDEN_FLOOR_TOKENS) {
      assert.equal(text.includes(token), false, `${path} contains ${token}`);
    }
  }
  const programs = templateFloorPrograms();
  for (const { label, program } of programs) {
    for (const token of FORBIDDEN_FLOOR_TOKENS) {
      assert.equal(
        program.includes(token),
        false,
        `${label} contains ${token}`,
      );
    }
  }
});

test('all four live template floor programs accept only Node 24.2 and later 24, or Node 26 and later', () => {
  const programs = templateFloorPrograms();
  // Both advisory-convergence jobs count, so a dropped step fails here.
  assert.equal(
    programs.length,
    TEMPLATE_FLOOR_WORKFLOWS.reduce(
      (sum, { floorSteps }) => sum + floorSteps,
      0,
    ),
  );
  for (const { path, floorSteps } of TEMPLATE_FLOOR_WORKFLOWS) {
    assert.equal(
      programs.filter(({ label }) => label.startsWith(`${path} `)).length,
      floorSteps,
      `${path} floor step count`,
    );
  }
  for (const { label, program } of programs) {
    assert.deepEqual(floorProgramFailures(program), [], label);
  }
});

test('the template floor check fails a program that drifts from the accept set', () => {
  const [live] = templateFloorPrograms();
  assert.ok(live, 'no live floor program found');
  const variants: readonly (readonly [string, string, string])[] = [
    ['accepts a prerelease', '!isPrerelease && ', ''],
    ['accepts Node 24.1', 'minor >= 2', 'minor >= 1'],
    ['rejects Node 24.2', 'minor >= 2', 'minor >= 3'],
    ['rejects Node 26', 'major >= 26', 'major >= 27'],
    ['rejects Node 27', 'major >= 26', 'major === 26'],
    ['accepts Node 25', 'major >= 26', 'major >= 25'],
    [
      'accepts Node 22',
      'major === 24 && minor >= 2',
      'major === 22 || (major === 24 && minor >= 2)',
    ],
  ];
  for (const [name, from, to] of variants) {
    assert.ok(live.program.includes(from), `fixture anchor not found: ${from}`);
    const drifted = live.program.replace(from, to);
    assert.notEqual(drifted, live.program, name);
    assert.notDeepEqual(
      floorProgramFailures(drifted),
      [],
      `a program that ${name}`,
    );
  }
});

test('RWA006 reads a poster whose run: value starts on the next line', () => {
  // run: may carry its value on the following line. The poster it runs still
  // counts, so that spelling must not be reported as a missing poster.
  const name =
    '      - name: Post the self-referential-bootstrap-auto waiver\n';
  const root = fixtureRoot({
    [ROOT_ADVISORY]: {
      transform: (text: string) => {
        const start = anchored(text, name);
        const run = '        run: |\n';
        const at = text.indexOf(run, start);
        assert.notEqual(at, -1, 'fixture anchor not found: post step run key');
        return `${text.slice(0, at)}        run:\n${text.slice(at + run.length)}`;
      },
    },
  });
  withRoot(root, () => {
    const violations = collectRepositoryWorkflowViolations(root);
    assert.equal(
      violations.some(
        (violation) =>
          violation.ruleId === 'RWA006' &&
          violation.message ===
            'the post step must run scripts/external-check-waiver.mjs',
      ),
      false,
      JSON.stringify(violations),
    );
  });
});

test('RWA005 accepts a refresh job guard written in the expression wrapper', () => {
  // GitHub accepts an if: expression with or without the ${{ }} wrapper, so a
  // healthy copy written with the wrapper must not fail the guard check.
  const wrapped = `    if: \${{ github.event_name != 'issue_comment' || github.event.issue.pull_request != null }}\n`;
  const root = fixtureRoot({
    [ROOT_COMMENT]: {
      transform: (text: string) => {
        const job = `    if: github.event_name != 'issue_comment' || github.event.issue.pull_request != null\n`;
        anchored(text, job);
        return text.split(job).join(wrapped);
      },
    },
  });
  withRoot(root, () => {
    const violations = collectRepositoryWorkflowViolations(root);
    assert.equal(
      violations.some((violation) => violation.ruleId === 'RWA005'),
      false,
      JSON.stringify(violations),
    );
  });
});

test('RWA005 accepts a refresh job guard written in double quotes', () => {
  // GitHub reads a double-quoted if: value as the same expression, so a healthy
  // copy quoted this way must not fail the guard check.
  const quoted = `    if: "github.event_name != 'issue_comment' || github.event.issue.pull_request != null"\n`;
  const root = fixtureRoot({
    [ROOT_COMMENT]: {
      transform: (text: string) => {
        const job = `    if: github.event_name != 'issue_comment' || github.event.issue.pull_request != null\n`;
        anchored(text, job);
        return text.split(job).join(quoted);
      },
    },
  });
  withRoot(root, () => {
    const violations = collectRepositoryWorkflowViolations(root);
    assert.equal(
      violations.some((violation) => violation.ruleId === 'RWA005'),
      false,
      JSON.stringify(violations),
    );
  });
});

// Runtime tests for the cleanup evidence step, ported from the post-merge-cleanup
// workflow test that main extended (kurone-kito/idd-skill#3857).
const CLEANUP_WORKFLOW_PATHS = [
  '.github/workflows/post-merge-cleanup.yml',
  'idd-template/.github/workflows/post-merge-cleanup.yml',
] as const;

// Fixture directories for the evidence-body tests below, removed at the end.
const evidenceTempDirs: string[] = [];
after(() => {
  for (const dir of evidenceTempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});
// kurone-kito/idd-skill#3857: the evidence comment carries the per-reason
// skip summary on a Notes row, directly after the Posted by row.
const POST_LINE = `printf '%s' "$BODY" | gh pr comment "$PR_NUMBER" --body-file -`;

/**
 * The evidence step's run block, de-indented. Returns the lines that build the
 * timeout status and the comment body, without the duplicate-evidence lookup
 * (which calls `gh api`), so the body can run in bash with no gh call.
 */
function evidenceBodyScript(text: string): string {
  const lines = text.split('\n');
  const nameIndex = lines.findIndex((line) =>
    line.includes('name: Post cleanup evidence comment'),
  );
  assert.notStrictEqual(nameIndex, -1, 'evidence step must exist');
  const runIndex = lines.findIndex(
    (line, index) => index > nameIndex && line === '        run: |',
  );
  assert.notStrictEqual(runIndex, -1, 'evidence step must have a run block');
  const block: string[] = [];
  for (let index = runIndex + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (line.trim() !== '' && !line.startsWith('          ')) {
      break;
    }
    block.push(line.slice(10));
  }
  const trimmed = block.map((line) => line.trim());
  const notesStart = trimmed.indexOf('NOTES_ROW=""');
  assert.notStrictEqual(notesStart, -1, 'run block must reset NOTES_ROW');
  const timeoutRow = trimmed.findIndex((line) =>
    line.startsWith('NOTES_ROW="| Notes              | The cleanup step ended'),
  );
  assert.notStrictEqual(timeoutRow, -1, 'run block must keep the timeout row');
  const timeoutEnd = trimmed.findIndex(
    (line, index) => index > timeoutRow && line === 'fi',
  );
  const bodyStart = trimmed.findIndex((line) =>
    line.startsWith('BODY=$(printf'),
  );
  assert.notStrictEqual(bodyStart, -1, 'run block must build BODY');
  const postLine = trimmed.indexOf(POST_LINE);
  assert.notStrictEqual(postLine, -1, 'run block must post the body');
  return [
    ...block.slice(notesStart, timeoutEnd + 1),
    ...block.slice(bodyStart, postLine + 1),
  ].join('\n');
}

/** Run the body segment in bash and return the body it would post. */
function runEvidenceBody(
  text: string,
  env: Record<string, string>,
): { status: number | null; stderr: string; body: string } {
  const workDir = mkdtempSync(join(tmpdir(), 'post-merge-body-'));
  evidenceTempDirs.push(workDir);
  const scriptPath = join(workDir, 'evidence-body.sh');
  const bodyOut = join(workDir, 'body.md');
  const script = evidenceBodyScript(text);
  // The posting line writes the body to a file instead of calling gh.
  writeFileSync(
    scriptPath,
    script.replace(POST_LINE, `printf '%s' "$BODY" > "$BODY_OUT"`),
  );
  const result = spawnSync('bash', [scriptPath], {
    cwd: workDir,
    encoding: 'utf8',
    env: { ...process.env, ...env, BODY_OUT: bodyOut },
  });
  let body = '';
  try {
    body = readFileSync(bodyOut, 'utf8');
  } catch {
    body = '';
  }
  return { status: result.status, stderr: result.stderr, body };
}

test('both workflow copies pass the per-reason summary to the evidence step (#3857)', () => {
  for (const path of CLEANUP_WORKFLOW_PATHS) {
    const text = realText(path);
    assert.match(
      text,
      /SKIP_REASON_SUMMARY=\$\(printf '%s' "\$JSON" \| jq -r '\.skipReasonSummary \/\/ ""'\)/,
      `${path} must read .skipReasonSummary with an empty fallback`,
    );
    assert.match(
      text,
      /echo "skip_reason_summary=\$SKIP_REASON_SUMMARY"/,
      `${path} must write the skip_reason_summary step output`,
    );
    assert.match(
      text,
      /SKIP_REASON_SUMMARY: \$\{\{ steps\.cleanup\.outputs\.skip_reason_summary \}\}/,
      `${path} must pass the step output as SKIP_REASON_SUMMARY`,
    );
    assert.match(
      text,
      /SKIP_REASON_SUMMARY=""\n\s*fi\n/,
      `${path} must leave the summary empty on the helper-error branch`,
    );
    assert.match(
      text,
      /<!-- idd-cleanup-evidence: \$\{STATUS\} applied:/,
      `${path} must keep the marker header line`,
    );
  }
});

const POSIX_ONLY = process.platform === 'win32' && 'needs a POSIX shell';

for (const path of CLEANUP_WORKFLOW_PATHS) {
  test(`the evidence body places the Notes row directly after Posted by in ${path} (#3857)`, {
    skip: POSIX_ONLY,
  }, () => {
    const text = realText(path);
    const base = {
      PR_NUMBER: '7',
      APPLIED: '0',
      FAILED: '0',
      SKIPPED: '2',
      BLOCKED: '0',
      RETRY_ATTEMPTS: '0',
      RETRY_BOUND_EXHAUSTED: 'false',
    };

    const withSummary = runEvidenceBody(text, {
      ...base,
      STATUS: 'applied',
      SKIP_REASON_SUMMARY: 'pr-not-merged 1, thread-superseded-by-reply 2',
    });
    assert.equal(withSummary.status, 0, withSummary.stderr);
    const summaryLines = withSummary.body.split('\n');
    const postedBy = summaryLines.findIndex((line) =>
      line.startsWith('| Posted by'),
    );
    assert.notStrictEqual(postedBy, -1);
    assert.equal(
      summaryLines[postedBy + 1],
      '| Notes              | Skipped by reason: pr-not-merged 1, thread-superseded-by-reply 2 |',
    );

    const withoutSummary = runEvidenceBody(text, {
      ...base,
      STATUS: 'clean',
      SKIP_REASON_SUMMARY: '',
    });
    assert.equal(withoutSummary.status, 0, withoutSummary.stderr);
    assert.doesNotMatch(withoutSummary.body, /\| Notes /);
  });

  test(`the timeout Notes row also sits directly after Posted by in ${path} (#3857)`, {
    skip: POSIX_ONLY,
  }, () => {
    const timeout = runEvidenceBody(realText(path), {
      PR_NUMBER: '7',
      STATUS: '',
      SKIP_REASON_SUMMARY: '',
    });
    assert.equal(timeout.status, 0, timeout.stderr);
    const lines = timeout.body.split('\n');
    const postedBy = lines.findIndex((line) => line.startsWith('| Posted by'));
    assert.notStrictEqual(postedBy, -1);
    assert.match(
      lines[postedBy + 1] ?? '',
      /^\| Notes {14}\| The cleanup step ended without reporting a status/,
    );
  });
}

test('a bare carriage return in the cleanup workflow is refused by name and leaves the pull_request count alone', () => {
  // The cleanup workflow is not pull_request-triggered, so the lister refuses it
  // under RWA002 by name, and the pull_request count is not disturbed.
  const root = fixtureRoot({
    [ROOT_CLEANUP]: {
      transform: (text: string) => {
        const fetch = '          fetch-depth: 1\n';
        anchored(text, fetch);
        return text.split(fetch).join('          fetch-depth: 1\r');
      },
    },
  });
  withRoot(root, () => {
    const violations = collectRepositoryWorkflowViolations(root);
    assert.equal(
      violations.some(
        (violation) =>
          violation.ruleId === 'RWA002' &&
          violation.path === ROOT_CLEANUP &&
          violation.message.includes('a line break other than LF'),
      ),
      true,
      JSON.stringify(violations),
    );
    assert.equal(
      violations.some((violation) =>
        violation.message.includes('pull_request-triggered workflows'),
      ),
      false,
      JSON.stringify(violations),
    );
  });
});

test('the reusable pnpm-boundary lint-command defaults to pnpm run check and an explicit caller value still overrides it', () => {
  const text = realText('.github/workflows/pnpm-boundary.yml');
  assert.match(text, /lint-command:\n\s+default: pnpm run check\n/);
  assert.match(
    text,
    /run: \$\{\{ inputs\.lint-command \|\| 'pnpm run check' \}\}/,
  );
});

test('the Node 22 floor caller inherits the pnpm run check default and sets no lint-command', () => {
  const text = realText('.github/workflows/pnpm-boundary-node22-floor.yml');
  assert.doesNotMatch(text, /lint-command/);
});

test('ci:act uses workflow_dispatch for the Node 22 floor workflow', () => {
  const manifest = JSON.parse(realText('package.json')) as {
    scripts?: Record<string, string>;
  };
  const command = manifest.scripts?.['ci:act'];
  assert.ok(command, 'package.json has no ci:act script');
  assert.ok(
    command.includes(
      'case "$WF" in pnpm-boundary-node22-floor.yml) EVENT=workflow_dispatch ;; *) EVENT=pull_request ;; esac; act "$EVENT" -W',
    ),
    command,
  );
});

// #5649: ci:act runs each pnpm-boundary shard alone, so its SHARDS list must
// follow the workflow's own shard list or a new shard would never run locally,
// and the --matrix shard filter, set for every named shard, must reach each
// pnpm-boundary act call or every call would run the whole matrix at once.
test('ci:act runs every pnpm-boundary shard, in the workflow order, in both pnpm-boundary workflows', () => {
  const manifest = JSON.parse(realText('package.json')) as {
    scripts?: Record<string, string>;
  };
  const command = manifest.scripts?.['ci:act'];
  assert.ok(command, 'package.json has no ci:act script');
  const matrix = realShardMatrix();
  const axis = matrix.shard;
  assert.ok(
    Array.isArray(axis) && axis.every((shard) => typeof shard === 'string'),
    'strategy.matrix.shard is not a list of strings',
  );
  const include = matrix.include;
  assert.ok(Array.isArray(include), 'strategy.matrix.include is not a list');
  const expected = [...(axis as string[])];
  for (const [index, entry] of include.entries()) {
    const shard = yamlMapping(entry, `include ${index}`).shard;
    assert.equal(typeof shard, 'string', `include ${index} has no shard`);
    if (!expected.includes(shard as string)) {
      expected.push(shard as string);
    }
  }
  const listed = /SHARDS="([^"]*)"/.exec(command);
  assert.ok(listed, 'ci:act has no SHARDS="..." list');
  assert.deepEqual(listed[1].trim().split(/\s+/), expected, command);
  for (const needle of [
    'pnpm-boundary:pnpm-boundary.yml',
    'pnpm-boundary-node22-floor:pnpm-boundary-node22-floor.yml',
    'MATRIX=-; [ "$WF" = lint.yml ] || MATRIX=$SHARDS',
    '[ "$SHARD" = - ] || MX="--matrix shard:$SHARD"',
    '-j "$JOB" $MX -P ubuntu-latest="$IMAGE"',
  ]) {
    assert.ok(command.includes(needle), `ci:act lacks ${needle}`);
  }
});

// #4996: the local matrix pins Node 22 through .node-version and selects
// Node 24/26 from the matrix. The reusable full-run path keeps its generic
// node-version/node-version-file input behavior for downstream callers.
function parsedWorkflowMapping(relativePath: string): WorkflowYamlMapping {
  const parsed = parseWorkflowYamlSubset(realText(relativePath));
  if (!parsed.ok) {
    assert.fail(
      `${relativePath} refused: ${parsed.violation.construct} at line ${parsed.violation.line}`,
    );
  }
  return yamlMapping(parsed.value, relativePath);
}

function yamlMapping(
  value: WorkflowYamlValue | undefined,
  label: string,
): WorkflowYamlMapping {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    assert.fail(`${label} is not a mapping`);
  }
  return value;
}

function pnpmBoundaryJob(jobId: string): WorkflowYamlMapping {
  const workflow = parsedWorkflowMapping(PNPM_BOUNDARY);
  return yamlMapping(
    yamlMapping(workflow.jobs, 'jobs')[jobId],
    `jobs.${jobId}`,
  );
}

function pnpmBoundarySteps(jobId: string): WorkflowYamlMapping[] {
  const steps = pnpmBoundaryJob(jobId).steps;
  assert.ok(Array.isArray(steps), `jobs.${jobId}.steps is not a list`);
  return steps.map((step, index) =>
    yamlMapping(step, `${jobId} step ${index}`),
  );
}

function pnpmBoundarySetupNodeSteps(jobId: string): WorkflowYamlMapping[] {
  return pnpmBoundarySteps(jobId).filter(
    (step) =>
      typeof step.uses === 'string' &&
      step.uses.startsWith('actions/setup-node@'),
  );
}

const NODE_VERSION_FILE_CONDITION =
  /^\$\{\{ inputs\.node-version-file (==|!=) '' \}\}$/;

test('the reusable pnpm-boundary node-version-file input defaults to empty so node-version keeps its 24.x default', () => {
  const workflow = parsedWorkflowMapping('.github/workflows/pnpm-boundary.yml');
  const inputs = yamlMapping(
    yamlMapping(yamlMapping(workflow.on, 'on').workflow_call, 'workflow_call')
      .inputs,
    'workflow_call.inputs',
  );
  assert.deepEqual(Object.keys(inputs).sort(), [
    'boundary-command',
    'install-command',
    'lint-command',
    'node-version',
    'node-version-file',
    'runner',
  ]);
  const nodeVersionFile = yamlMapping(
    inputs['node-version-file'],
    'inputs.node-version-file',
  );
  // A quoted '' parses to the empty string; a bare `default:` would be null.
  assert.equal(nodeVersionFile.default, '');
  assert.equal(nodeVersionFile.required, 'false');
  assert.equal(nodeVersionFile.type, 'string');
  const nodeVersion = yamlMapping(
    inputs['node-version'],
    'inputs.node-version',
  );
  assert.equal(nodeVersion.default, '24.x');
  assert.equal(nodeVersion.required, 'false');
});

test('the reusable full-run setup-node steps preserve generic version inputs', () => {
  const steps = pnpmBoundarySetupNodeSteps('pnpm-boundary-full');
  assert.equal(steps.length, 2, JSON.stringify(steps));
  const byOperator = new Map(
    steps.map((step) => {
      assert.equal(typeof step.if, 'string', JSON.stringify(step));
      const match = NODE_VERSION_FILE_CONDITION.exec(String(step.if));
      assert.ok(match, `unexpected setup-node if: ${String(step.if)}`);
      return [match[1], yamlMapping(step.with, `with of ${String(step.name)}`)];
    }),
  );
  const emptyFilePath = byOperator.get('==');
  const filePath = byOperator.get('!=');
  assert.ok(emptyFilePath, 'no setup-node step for an empty node-version-file');
  assert.ok(filePath, 'no setup-node step for a non-empty node-version-file');
  assert.equal(
    emptyFilePath['node-version'],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression under test, not a forgotten template placeholder.
    "${{ inputs.node-version || '24.x' }}",
  );
  assert.equal(Object.hasOwn(emptyFilePath, 'node-version-file'), false);
  assert.equal(
    filePath['node-version-file'],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression under test, not a forgotten template placeholder.
    '${{ inputs.node-version-file }}',
  );
  assert.equal(Object.hasOwn(filePath, 'node-version'), false);
});

test('the local shard setup-node steps use .node-version only for the floor lane', () => {
  const steps = pnpmBoundarySetupNodeSteps('pnpm-boundary-group');
  assert.equal(steps.length, 2, JSON.stringify(steps));
  const fileStep = steps.find(
    (step) =>
      step.if ===
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression under test, not a forgotten template placeholder.
      "${{ matrix.node-version == 'file' || (matrix.node-version == '22.x' && (contains(github.workflow_ref, 'kurone-kito/idd-skill/.github/workflows/pnpm-boundary.yml@') || inputs.node-version-file == '.node-version')) }}",
  );
  const matrixStep = steps.find(
    (step) =>
      step.if ===
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression under test, not a forgotten template placeholder.
      "${{ matrix.node-version != 'file' && (matrix.node-version != '22.x' || (!contains(github.workflow_ref, 'kurone-kito/idd-skill/.github/workflows/pnpm-boundary.yml@') && inputs.node-version-file != '.node-version')) }}",
  );
  assert.ok(fileStep, 'no setup-node step for the Node 22 version file');
  assert.ok(matrixStep, 'no setup-node step for matrix Node versions');
  const fileWith = yamlMapping(fileStep.with, 'Node 22 setup-node with');
  const matrixWith = yamlMapping(matrixStep.with, 'matrix setup-node with');
  assert.equal(
    fileWith['node-version-file'],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression under test, not a forgotten template placeholder.
    "${{ inputs.node-version-file || '.node-version' }}",
  );
  assert.equal(Object.hasOwn(fileWith, 'node-version'), false);
  assert.equal(
    matrixWith['node-version'],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression under test, not a forgotten template placeholder.
    '${{ matrix.node-version }}',
  );
  assert.equal(Object.hasOwn(matrixWith, 'node-version-file'), false);
});

test('the direct pull_request matrix covers Node 22, 24.x, and 26.x while reusable callers keep their selected version', () => {
  const matrix = yamlMapping(
    yamlMapping(
      pnpmBoundaryJob('pnpm-boundary-group').strategy,
      'pnpm-boundary-group.strategy',
    ).matrix,
    'pnpm-boundary-group.strategy.matrix',
  );
  assert.equal(matrix['node-version'], PNPM_BOUNDARY_NODE_VERSION_MATRIX);
  assert.match(
    String(matrix['node-version']),
    /format\('\[\{0\}\]', toJSON\(inputs\.node-version \|\| '24\.x'\)\)/,
  );
  assert.match(
    String(matrix['node-version']),
    /contains\(github\.workflow_ref, 'kurone-kito\/idd-skill\/\.github\/workflows\/pnpm-boundary\.yml@'\)/,
  );
  assert.deepEqual(matrix.shard, [
    'typecheck',
    'test-1',
    'test-2',
    'test-3',
    'distribution',
  ]);
  const floor = parsedWorkflowMapping(
    '.github/workflows/pnpm-boundary-node22-floor.yml',
  );
  assert.deepEqual(Object.keys(yamlMapping(floor.on, 'floor workflow on')), [
    'workflow_dispatch',
  ]);
});

test('the Node 22 floor caller selects .node-version through node-version-file and sets no node-version', () => {
  const workflow = parsedWorkflowMapping(
    '.github/workflows/pnpm-boundary-node22-floor.yml',
  );
  const job = yamlMapping(
    yamlMapping(workflow.jobs, 'jobs')['pnpm-boundary-node22-floor'],
    'jobs.pnpm-boundary-node22-floor',
  );
  assert.equal(job.uses, './.github/workflows/pnpm-boundary.yml');
  const callerWith = yamlMapping(
    job.with,
    'jobs.pnpm-boundary-node22-floor.with',
  );
  assert.equal(callerWith['node-version-file'], '.node-version');
  assert.equal(Object.hasOwn(callerWith, 'node-version'), false);
});

// #4993: this repository runs the suite as shards that rerun on their own
// (six since #5263, with the test group in three parts). These tests read the
// real workflow, so the partition, the required-check name, and the
// aggregate's decision are checked as they will run.
function shardEntries(): { shard: string; checkGroups: string[] }[] {
  const strategy = yamlMapping(
    pnpmBoundaryJob('pnpm-boundary-group').strategy,
    'pnpm-boundary-group.strategy',
  );
  const include = yamlMapping(strategy.matrix, 'strategy.matrix').include;
  assert.ok(Array.isArray(include), 'strategy.matrix.include is not a list');
  return include.map((entry, index) => {
    const mapping = yamlMapping(entry, `include ${index}`);
    assert.equal(typeof mapping.shard, 'string');
    assert.equal(typeof mapping['check-groups'], 'string');
    return {
      shard: String(mapping.shard),
      checkGroups: String(mapping['check-groups']).split(' '),
    };
  });
}

test('the pnpm-boundary shards run every check-project group exactly once', () => {
  const entries = shardEntries();
  assert.deepEqual(
    entries.map(({ shard }) => shard),
    ['lint', 'typecheck', 'test-1', 'test-2', 'test-3', 'distribution'],
  );
  const known = defaultCheckGroups('/fixture/pnpm.cjs').map(({ id }) => id);
  // The three test parts together are the one run of the test group.
  const ran = entries
    .filter(({ shard }) => !shard.startsWith('test-') || shard === 'test-1')
    .flatMap(({ checkGroups }) => checkGroups);
  assert.deepEqual([...ran].sort(), [...known].sort());
  assert.equal(new Set(ran).size, ran.length, 'a group runs in two shards');
  for (const { shard, checkGroups } of entries) {
    if (shard.startsWith('test-')) {
      assert.deepEqual(checkGroups, ['test'], shard);
    }
  }
  for (const { shard, checkGroups } of entries) {
    // Each shard's arguments are ones check-project accepts.
    const selected = selectCheckGroups(
      defaultCheckGroups('/fixture/pnpm.cjs'),
      checkGroups,
    );
    assert.ok(Array.isArray(selected), `${shard}: ${String(selected)}`);
    assert.deepEqual(
      selected.map(({ id }) => id),
      checkGroups,
      `${shard} runs its groups in check-project order`,
    );
  }
});

test('the pnpm-boundary boundary command runs once per lane, in the distribution shard', () => {
  const boundary = (steps: WorkflowYamlMapping[]) =>
    steps.filter(
      (step) =>
        typeof step.run === 'string' && step.run.includes('boundary-command'),
    );
  const shardSteps = boundary(pnpmBoundarySteps('pnpm-boundary-group'));
  assert.equal(shardSteps.length, 1);
  assert.equal(
    shardSteps[0].if,
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression under test, not a forgotten template placeholder.
    "${{ matrix.shard == 'distribution' }}",
  );
  const fullSteps = boundary(pnpmBoundarySteps('pnpm-boundary-full'));
  assert.equal(fullSteps.length, 1);
  assert.equal(Object.hasOwn(fullSteps[0], 'if'), false);
});

test('only the pnpm-boundary aggregate carries the required check name in either lane', () => {
  // The ruleset requires the literal context pnpm-boundary, and every
  // same-named check must pass, so no other job may report under that name.
  const jobs = yamlMapping(parsedWorkflowMapping(PNPM_BOUNDARY).jobs, 'jobs');
  assert.deepEqual(Object.keys(jobs).sort(), [
    'pnpm-boundary',
    'pnpm-boundary-full',
    'pnpm-boundary-group',
  ]);
  for (const [jobId, value] of Object.entries(jobs)) {
    const job = yamlMapping(value, jobId);
    if (jobId === 'pnpm-boundary') {
      assert.equal(Object.hasOwn(job, 'name'), false);
    } else if (Object.hasOwn(job, 'name')) {
      assert.notEqual(String(job.name).trim(), 'pnpm-boundary');
    }
  }
  const floorJobs = yamlMapping(
    parsedWorkflowMapping(PNPM_BOUNDARY_FLOOR).jobs,
    'jobs',
  );
  // The floor lane's checks are prefixed by its caller job id.
  assert.deepEqual(Object.keys(floorJobs), ['pnpm-boundary-node22-floor']);
});

test('the shard and full-run selectors name this repository and are exact negations', () => {
  const group = String(pnpmBoundaryJob('pnpm-boundary-group').if);
  const full = String(pnpmBoundaryJob('pnpm-boundary-full').if);
  const inner = /^\$\{\{ (.+) \}\}$/.exec(group)?.[1];
  assert.ok(inner, group);
  assert.equal(full, `\${{ !(${inner}) }}`);
  // A rename would make the shards fall back to the full run, which is safe
  // but loses the rerun scope, so the slug must match package.json.
  const manifest = JSON.parse(realText('package.json')) as {
    repository?: string;
  };
  const slug = manifest.repository?.replace(/^github:/, '');
  assert.ok(slug, 'package.json has no github repository');
  assert.ok(
    inner.startsWith(`github.repository == '${slug}' && `),
    `${inner} does not select ${slug}`,
  );
});

// The aggregate's run script under the options GitHub uses for a bash step
// (`bash --noprofile --norc -eo pipefail {0}`). The -eo pair is set inside the
// script, so the launch guard reads the script path, not `pipefail`.
function runAggregate(groupResult: string, fullResult: string) {
  const steps = pnpmBoundarySteps('pnpm-boundary');
  assert.equal(steps.length, 1);
  const script = steps[0].run;
  assert.equal(typeof script, 'string');
  const workDir = mkdtempSync(join(tmpdir(), 'pnpm-boundary-aggregate-'));
  evidenceTempDirs.push(workDir);
  const scriptPath = join(workDir, 'aggregate.sh');
  writeFileSync(scriptPath, `set -eo pipefail\n${String(script)}`);
  return spawnSync('bash', ['--noprofile', '--norc', scriptPath], {
    cwd: workDir,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '',
      GROUP_RESULT: groupResult,
      FULL_RESULT: fullResult,
    },
  });
}

test('the pnpm-boundary aggregate passes only when exactly one suite mode ran and passed', {
  skip: POSIX_ONLY,
}, () => {
  const results = ['success', 'failure', 'cancelled', 'skipped', ''];
  for (const group of results) {
    for (const full of results) {
      const pass =
        (group === 'success' && full === 'skipped') ||
        (group === 'skipped' && full === 'success');
      const outcome = runAggregate(group, full);
      assert.equal(
        outcome.status,
        pass ? 0 : 1,
        `group=${group} full=${full}: ${outcome.stdout}${outcome.stderr}`,
      );
    }
  }
});

// #5263: static lint runs on Node 22 only, and the test group runs as three
// parts on Node 22, 24, and 26. These tests expand the real matrix the way
// GitHub does for every lane its node-version expression can yield, so the
// jobs a pull request gets are checked as they will run.
interface ExpandedJob {
  [key: string]: WorkflowYamlValue | undefined;
  'node-version'?: string;
  shard?: string;
}

function realShardMatrix(): WorkflowYamlMapping {
  return yamlMapping(
    yamlMapping(
      pnpmBoundaryJob('pnpm-boundary-group').strategy,
      'pnpm-boundary-group.strategy',
    ).matrix,
    'strategy.matrix',
  );
}

// GitHub's expansion: the cross product of the axes, then each include entry
// merged into every combination of that original product whose axis values it
// matches. An include entry that matches none, because it names a value that
// is on no axis, becomes a combination of its own. The matrix has no exclude
// by policy, so the test fails if one appears rather than applying it.
function expandShardMatrix(nodeVersions: readonly string[]): ExpandedJob[] {
  const matrix = realShardMatrix();
  assert.equal(Object.hasOwn(matrix, 'exclude'), false, 'unexpected exclude');
  const shards = matrix.shard;
  assert.ok(
    Array.isArray(shards) && shards.every((shard) => typeof shard === 'string'),
  );
  const include = matrix.include;
  assert.ok(Array.isArray(include), 'strategy.matrix.include is not a list');
  const product: ExpandedJob[] = nodeVersions.flatMap((nodeVersion) =>
    (shards as string[]).map((shard) => ({
      'node-version': nodeVersion,
      shard,
    })),
  );
  const added: ExpandedJob[] = [];
  for (const [index, entry] of include.entries()) {
    const mapping = yamlMapping(entry, `include ${index}`);
    const targets = product.filter((combination) =>
      ['node-version', 'shard'].every(
        (axis) => !(axis in mapping) || mapping[axis] === combination[axis],
      ),
    );
    if (targets.length === 0) {
      added.push({ ...mapping } as ExpandedJob);
    }
    for (const target of targets) {
      Object.assign(target, mapping);
    }
  }
  return [...product, ...added];
}

// Every lane the node-version expression can yield: the direct pull_request
// list, the floor caller's, a version file, and the node-version fallback.
function shardMatrixLanes(): { name: string; versions: string[] }[] {
  const expression = String(realShardMatrix()['node-version']);
  const lists = [...expression.matchAll(/&& '(\[[^']*\])'/g)].map(
    (match) => JSON.parse(match[1]) as string[],
  );
  assert.deepEqual(
    lists.map((versions) => versions.length),
    [3, 1, 1],
    'the expression no longer has the three literal lanes',
  );
  assert.match(expression, /toJSON\(inputs\.node-version \|\| '24\.x'\)/);
  return [
    { name: 'pull_request', versions: lists[0] },
    { name: 'Node 22 floor caller', versions: lists[1] },
    { name: 'version file caller', versions: lists[2] },
    { name: 'node-version fallback', versions: ['24.x'] },
  ];
}

function nodeVersionsOf(jobs: readonly ExpandedJob[], shard: string) {
  return jobs
    .filter((job) => job.shard === shard)
    .map((job) => job['node-version']);
}

test('every lane runs lint once on Node 22 and the other shards on its own versions', () => {
  for (const { name, versions } of shardMatrixLanes()) {
    const jobs = expandShardMatrix(versions);
    assert.deepEqual(nodeVersionsOf(jobs, 'lint'), ['22.x'], name);
    for (const shard of [
      'typecheck',
      'test-1',
      'test-2',
      'test-3',
      'distribution',
    ]) {
      assert.deepEqual(
        nodeVersionsOf(jobs, shard),
        versions,
        `${name} ${shard}`,
      );
    }
    for (const job of jobs) {
      assert.equal(typeof job['node-version'], 'string', name);
      assert.equal(
        typeof job['check-groups'],
        'string',
        `${name} ${job.shard}`,
      );
      assert.equal(String(job['node-version']).startsWith('27'), false, name);
    }
    assert.equal(jobs.length, 1 + 5 * versions.length, name);
  }
});

test('a pull request runs lint on Node 22 only and the test parts on Node 22, 24, and 26', () => {
  const lane = shardMatrixLanes()[0];
  assert.equal(lane.name, 'pull_request');
  assert.deepEqual(lane.versions, ['22.x', '24.x', '26.x']);
  const jobs = expandShardMatrix(lane.versions);
  assert.deepEqual(nodeVersionsOf(jobs, 'lint'), ['22.x']);
  for (const part of ['test-1', 'test-2', 'test-3']) {
    assert.deepEqual(
      nodeVersionsOf(jobs, part),
      ['22.x', '24.x', '26.x'],
      part,
    );
  }
});

test('the test parts list every tests/*.test.mts file exactly once', () => {
  const parts = expandShardMatrix(['22.x']).filter((job) =>
    String(job.shard).startsWith('test-'),
  );
  assert.equal(parts.length, 3);
  const listed = new Map<string, string>();
  for (const part of parts) {
    const files = part['test-files'];
    assert.equal(
      typeof files,
      'string',
      `${String(part.shard)} has no test-files`,
    );
    for (const file of String(files).split('\n')) {
      assert.equal(
        listed.has(file),
        false,
        `${file} is in ${String(listed.get(file))} and ${String(part.shard)}`,
      );
      listed.set(file, String(part.shard));
    }
  }
  // Since #5182 these parts are the only full-suite run, so a test file that no
  // part lists would run nowhere while every check stays green. Node ignores a
  // path that matches no file, so this comparison is also the only guard
  // against a misspelled entry.
  const onDisk = readdirSync(join(REPO_ROOT, 'tests'))
    .filter((name) => name.endsWith('.test.mts'))
    .map((name) => `tests/${name}`)
    .sort();
  const unassigned = onDisk.filter((file) => !listed.has(file));
  const missing = [...listed.keys()].filter((file) => !onDisk.includes(file));
  assert.deepEqual(
    unassigned,
    [],
    `add each of these to a test part in ${PNPM_BOUNDARY}: ${unassigned.join(' ')}`,
  );
  assert.deepEqual(
    missing,
    [],
    `remove each of these from ${PNPM_BOUNDARY}, they are not test files: ${missing.join(' ')}`,
  );
  assert.equal(listed.size, onDisk.length);
});

test('the test part step runs the same command as the test:scripts script', () => {
  const manifest = JSON.parse(realText('package.json')) as {
    scripts?: Record<string, string>;
  };
  const script = manifest.scripts?.['test:scripts'];
  assert.ok(
    script?.endsWith(' tests/*.test.mts'),
    `test:scripts must end with the tests glob, so ${PNPM_BOUNDARY} can replace it with each part's files: ${String(script)}`,
  );
  const steps = pnpmBoundarySteps('pnpm-boundary-group').filter(
    (step) => typeof step.run === 'string' && step.run.includes('--test'),
  );
  assert.equal(steps.length, 1);
  // The concurrency cap is host tuning for this repository's own local runs
  // (#5440). CI test parts keep the runner default, so the step omits it.
  assert.equal(
    steps[0].run,
    `pnpm exec ${String(script)
      .replace(/ --test-concurrency=\d+/, '')
      .replace('tests/*.test.mts', '$TEST_FILES')}`,
  );
});
