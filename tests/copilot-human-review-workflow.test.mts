import assert from 'node:assert/strict';
import { type SpawnSyncReturns, spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  parseWorkflowYamlSubset,
  type WorkflowYamlMapping,
} from '../src/scripts/workflow-yaml-subset.mts';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOW = join(REPO_ROOT, '.github/workflows/copilot-human-review.yml');
const WORKFLOW_TEXT = readFileSync(WORKFLOW, 'utf8');

const OWNER_REPO = 'kurone-kito/idd-skill';
const PR_NUMBER = '5';
const HEAD_SHA = 'a'.repeat(40);
const NEW_SHA = 'b'.repeat(40);
const NODE_ID = 'PR_node_1';
const BOT_REST_LOGIN = 'copilot-pull-request-reviewer[bot]';
const BOT_REST_LOGIN_BARE = 'copilot-pull-request-reviewer';
const BOT_NODE = 'BOT_node_1';

interface Step {
  readonly id?: string;
  readonly name?: string;
  readonly if?: string;
  readonly run?: string;
}

function findTool(name: string): string | null {
  const result = spawnSync('sh', ['-c', `command -v ${name}`], {
    encoding: 'utf8',
  });
  const path = result.stdout.trim();
  return result.status === 0 && path !== '' ? path : null;
}

function parseWorkflow(): WorkflowYamlMapping {
  const parsed = parseWorkflowYamlSubset(WORKFLOW_TEXT);
  assert.equal(parsed.ok, true, 'the workflow file is inside the YAML subset');
  if (!parsed.ok) throw new Error('unreachable');
  return parsed.value as WorkflowYamlMapping;
}

function steps(): Step[] {
  const workflow = parseWorkflow();
  const jobs = workflow.jobs as WorkflowYamlMapping;
  const request = jobs.request as WorkflowYamlMapping;
  return request.steps as unknown as Step[];
}

function step(id: string): Step {
  const found = steps().find((candidate) => candidate.id === id);
  assert.ok(found, `step ${id} exists`);
  return found;
}

// --- Fixtures ---------------------------------------------------------------

/** A scenario for the fake gh: sequences of responses, one per call. */
interface Scenario {
  pulls?: unknown[];
  timelines?: unknown[];
  graphql?: unknown[];
  remove?: unknown[];
  add?: unknown[];
  post?: unknown[];
  mutation?: unknown[];
  user?: unknown;
}

// The fake gh is a node script, so it runs under the same node as the test.
// It reads the scenario from GH_SANDBOX and advances one counter per response
// sequence, so a sequence of reads can change between calls.
const FAKE_GH = `const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const dir = process.env.GH_SANDBOX;
const scenario = JSON.parse(fs.readFileSync(path.join(dir, 'scenario.json'), 'utf8'));
const statePath = path.join(dir, 'state.json');
const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : {};
fs.appendFileSync(process.env.GH_CALLS, JSON.stringify(args) + '\\n');
function next(key) {
  const list = scenario[key];
  if (!Array.isArray(list) || list.length === 0) return undefined;
  const i = state[key] ?? 0;
  state[key] = i + 1;
  return list[Math.min(i, list.length - 1)];
}
function finish(code) {
  fs.writeFileSync(statePath, JSON.stringify(state));
  process.exit(code);
}
function respond(value) {
  if (value === 'error') finish(1);
  process.stdout.write(JSON.stringify(value));
  finish(0);
}
function exitWith(key) {
  const code = next(key);
  finish(typeof code === 'number' ? code : 1);
}
if (args[0] === 'api' && args[1] === 'graphql') {
  if (args.join(' ').includes('requestReviews')) {
    const code = next('mutation');
    if (typeof code === 'number' && code !== 0) finish(code);
    process.stdout.write('{"data":{"requestReviews":{"clientMutationId":null}}}');
    finish(0);
  }
  respond(next('graphql') ?? 'error');
} else if (args[0] === 'api') {
  const endpoint = args[1];
  if (endpoint.includes('/timeline')) {
    respond(next('timelines') ?? 'error');
  } else if (/\\/pulls\\/[0-9]+$/.test(endpoint) && !args.includes('-X')) {
    respond(next('pulls') ?? 'error');
  } else if (endpoint.includes('/requested_reviewers')) {
    exitWith('post');
  } else if (endpoint.startsWith('users/')) {
    respond(scenario.user ?? 'error');
  } else {
    finish(1);
  }
} else if (args[0] === 'pr' && args[1] === 'edit') {
  if (args.includes('--remove-reviewer')) exitWith('remove');
  if (args.includes('--add-reviewer')) exitWith('add');
  finish(1);
} else {
  finish(1);
}
`;

function pull(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    state: 'open',
    draft: false,
    node_id: NODE_ID,
    user: { login: 'alice', type: 'User' },
    head: {
      ref: 'feature/readme',
      sha: HEAD_SHA,
      repo: { full_name: OWNER_REPO },
    },
    base: { repo: { full_name: OWNER_REPO } },
    ...overrides,
  };
}

const committed = (sha: string) => ({ event: 'committed', sha });
const requested = (id: number, login = BOT_REST_LOGIN_BARE) => ({
  id,
  event: 'review_requested',
  requested_reviewer: { login },
});

function pendingGraphql(pendingLogin: string | null, hasNext = false): unknown {
  const nodes =
    pendingLogin === null
      ? []
      : [
          {
            id: 'RR_1',
            requestedReviewer: { __typename: 'Bot', login: pendingLogin },
          },
        ];
  return {
    data: {
      repository: {
        pullRequest: {
          reviewRequests: { pageInfo: { hasNextPage: hasNext }, nodes },
        },
      },
    },
  };
}

interface RunResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly calls: string[][];
  readonly sleeps: number;
  readonly outputs: string;
  readonly env: string;
}

/**
 * Runs one `run:` body under bash -eo pipefail with a fake gh, a stub sleep,
 * and the environment a step gets on GitHub.
 */
function runStep(
  body: string,
  scenario: Scenario,
  extraEnv: Record<string, string> = {},
): RunResult {
  const bash = findTool('bash');
  const jq = findTool('jq');
  assert.notEqual(bash, null, 'bash must be available for this test');
  assert.notEqual(jq, null, 'jq must be available for this test');
  const sandbox = mkdtempSync(join(tmpdir(), 'copilot-human-review-'));
  try {
    const bin = join(sandbox, 'bin');
    mkdirSync(bin);
    const ghPath = join(bin, 'gh');
    writeFileSync(ghPath, `#!${process.execPath}\n${FAKE_GH}`, { mode: 0o755 });
    writeFileSync(
      join(bin, 'sleep'),
      `#!/bin/sh\necho slept >> "$GH_SLEEP_LOG"\nexit 0\n`,
      {
        mode: 0o755,
      },
    );
    symlinkSync(jq as string, join(bin, 'jq'));
    writeFileSync(join(sandbox, 'scenario.json'), JSON.stringify(scenario));
    const ghCalls = join(sandbox, 'gh-calls.log');
    const sleepLog = join(sandbox, 'sleep.log');
    const outputFile = join(sandbox, 'github-output');
    const envFile = join(sandbox, 'github-env');
    writeFileSync(ghCalls, '');
    writeFileSync(sleepLog, '');
    writeFileSync(outputFile, '');
    writeFileSync(envFile, '');
    const previous = process.env.IDD_TEST_GH_GUARD_ALLOWED_STUBS;
    process.env.IDD_TEST_GH_GUARD_ALLOWED_STUBS = JSON.stringify([ghPath]);
    let result: SpawnSyncReturns<string>;
    try {
      result = spawnSync(
        bash as string,
        ['--noprofile', '--norc', '-eo', 'pipefail'],
        {
          input: body,
          cwd: sandbox,
          encoding: 'utf8',
          env: {
            PATH: bin,
            GH_SANDBOX: sandbox,
            GH_CALLS: ghCalls,
            GH_SLEEP_LOG: sleepLog,
            GH_TOKEN: 'test-token',
            GITHUB_REPOSITORY: OWNER_REPO,
            GITHUB_OUTPUT: outputFile,
            GITHUB_ENV: envFile,
            PR_NUMBER,
            PR_HEAD_SHA: HEAD_SHA,
            PR_NODE_ID: NODE_ID,
            BOT_REST_LOGIN,
            BOT_REST_LOGIN_BARE,
            BOT_ALIAS_LOGIN: 'copilot',
            ...extraEnv,
          },
        },
      );
    } finally {
      if (previous === undefined) {
        delete process.env.IDD_TEST_GH_GUARD_ALLOWED_STUBS;
      } else {
        process.env.IDD_TEST_GH_GUARD_ALLOWED_STUBS = previous;
      }
    }
    const calls = readFileSync(ghCalls, 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as string[]);
    const sleepText = readFileSync(sleepLog, 'utf8');
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      calls,
      sleeps: sleepText.split('\n').filter((line) => line === 'slept').length,
      outputs: readFileSync(outputFile, 'utf8'),
      env: readFileSync(envFile, 'utf8'),
    };
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

function isMutation(call: string[]): boolean {
  return (
    (call[0] === 'pr' && call[1] === 'edit') ||
    (call[0] === 'api' && call.includes('-X')) ||
    call.join(' ').includes('requestReviews')
  );
}

function mutations(result: RunResult): string[][] {
  return result.calls.filter(isMutation);
}

function countCalls(
  result: RunResult,
  pick: (call: string[]) => boolean,
): number {
  return result.calls.filter(pick).length;
}

const isAdd = (call: string[]) =>
  call[0] === 'pr' && call.includes('--add-reviewer');
const isRemove = (call: string[]) =>
  call[0] === 'pr' && call.includes('--remove-reviewer');
const isPost = (call: string[]) =>
  call.includes('-X') && call.join(' ').includes('requested_reviewers');
const isUserLookup = (call: string[]) =>
  call[0] === 'api' && (call[1] ?? '').startsWith('users/');
const isMutationCall = (call: string[]) =>
  call.join(' ').includes('requestReviews');

// Scenario builders for the check-and-request step.
const HEAD_ONLY = [committed(HEAD_SHA)];

function baseScenario(overrides: Scenario = {}): Scenario {
  return {
    pulls: [pull()],
    timelines: [HEAD_ONLY],
    graphql: [pendingGraphql(null)],
    remove: [0],
    add: [0],
    post: [0],
    mutation: [0],
    user: { type: 'Bot', node_id: BOT_NODE },
    ...overrides,
  };
}

const CHECK_BODY = step('check-and-request').run as string;
const DECIDE_BODY = step('decide').run as string;

// --- Structural ---------------------------------------------------------------

test('the on block is exactly pull_request (opened, ready_for_review, synchronize) plus workflow_dispatch', () => {
  const workflow = parseWorkflow();
  const on = workflow.on as WorkflowYamlMapping;
  assert.deepEqual(Object.keys(on).sort(), [
    'pull_request',
    'workflow_dispatch',
  ]);
  assert.deepEqual((on.pull_request as WorkflowYamlMapping).types, [
    'opened',
    'ready_for_review',
    'synchronize',
  ]);
  assert.deepEqual(Object.keys(on.workflow_dispatch as WorkflowYamlMapping), [
    'inputs',
  ]);
  assert.ok(!WORKFLOW_TEXT.includes('pull_request_target'));
});

test('the top-level permissions are empty and the job grants exactly issues read and pull-requests write', () => {
  const workflow = parseWorkflow();
  assert.deepEqual(workflow.permissions, {});
  const request = (workflow.jobs as WorkflowYamlMapping)
    .request as WorkflowYamlMapping;
  assert.deepEqual(request.permissions, {
    issues: 'read',
    'pull-requests': 'write',
  });
  assert.ok(!WORKFLOW_TEXT.includes('actions/checkout'));
});

test('no run body contains a template expression', () => {
  for (const candidate of steps()) {
    if (candidate.run !== undefined) {
      assert.ok(
        !candidate.run.includes('${{'),
        `step ${candidate.id} has no template`,
      );
    }
  }
});

test('the check-and-request step is gated on the decide output', () => {
  assert.equal(
    step('check-and-request').if,
    "steps.decide.outputs.proceed == 'true'",
  );
});

// --- Decide: skip rules, invalid input, and the proceed path ------------------

test('the decide step proceeds on an open human pull request and exports the head and node id', () => {
  const result = runStep(DECIDE_BODY, { pulls: [pull()] });
  assert.equal(result.status, 0);
  assert.match(result.outputs, /^proceed=true$/mu);
  assert.match(result.env, new RegExp(`PR_HEAD_SHA=${HEAD_SHA}`, 'u'));
  assert.match(result.env, new RegExp(`PR_NODE_ID=${NODE_ID}`, 'u'));
  assert.equal(mutations(result).length, 0);
});

const SKIP_CASES: Array<[string, Record<string, unknown>, string]> = [
  ['not open', { state: 'closed' }, 'skip: not open (state=closed)'],
  ['draft', { draft: true }, 'skip: draft pull request'],
  [
    'bot-typed author',
    { user: { login: 'dependabot[bot]', type: 'Bot' } },
    'skip: bot-typed author dependabot[bot] (user.type=Bot)',
  ],
  [
    'fork pull request',
    {
      head: {
        ref: 'feature/x',
        sha: HEAD_SHA,
        repo: { full_name: 'someone/fork' },
      },
    },
    'skip: fork pull request (head repo someone/fork)',
  ],
  [
    'head repo none',
    { head: { ref: 'feature/x', sha: HEAD_SHA, repo: null } },
    'skip: fork pull request (head repo none)',
  ],
  [
    'IDD-shaped branch',
    {
      head: {
        ref: 'issue/5-fix-x',
        sha: HEAD_SHA,
        repo: { full_name: OWNER_REPO },
      },
    },
    'skip: IDD-shaped branch issue/5-fix-x; no request from this job',
  ],
];

for (const [name, overrides, line] of SKIP_CASES) {
  test(`the decide step skips a ${name} pull request, logs the reason, and makes no mutation`, () => {
    const result = runStep(DECIDE_BODY, { pulls: [pull(overrides)] });
    assert.equal(result.status, 0);
    assert.match(result.outputs, /^proceed=false$/mu);
    assert.ok(result.stdout.includes(line), `the log holds: ${line}`);
    assert.equal(mutations(result).length, 0);
  });
}

test('the decide step refuses an invalid PR number before any read', () => {
  for (const bad of ['0', 'abc', '-3']) {
    const result = runStep(
      DECIDE_BODY,
      { pulls: [pull()] },
      { PR_NUMBER: bad },
    );
    assert.equal(result.status, 1, `PR number ${bad} exits 1`);
    assert.ok(result.stdout.includes('fail: invalid PR number'));
    assert.equal(result.calls.length, 0, 'no gh call is made');
  }
});

test('the decide step exits 1 on an unreadable pull request, with no mutation', () => {
  const result = runStep(DECIDE_BODY, { pulls: ['error'] });
  assert.equal(result.status, 1);
  assert.ok(result.stdout.includes('fail: pull request read failed'));
  assert.equal(mutations(result).length, 0);
});

// --- Check-and-request --------------------------------------------------------

test('a Copilot request after the head is registered: exit 0, no mutation', () => {
  const result = runStep(
    CHECK_BODY,
    baseScenario({ timelines: [[committed(HEAD_SHA), requested(9)]] }),
  );
  assert.equal(result.status, 0);
  assert.ok(
    result.stdout.includes(
      'registered: review_requested event 9 after head index 0',
    ),
  );
  assert.equal(mutations(result).length, 0);
});

test('a proof on the first read makes exactly one add call and no later rung', () => {
  const result = runStep(
    CHECK_BODY,
    baseScenario({
      timelines: [HEAD_ONLY, HEAD_ONLY, [committed(HEAD_SHA), requested(9)]],
    }),
  );
  assert.equal(result.status, 0);
  assert.ok(
    result.stdout.includes(
      'proof: review_requested event 9 index 1 after head index 0 (rung 1, attempt 1/3)',
    ),
  );
  assert.equal(countCalls(result, isAdd), 1);
  assert.equal(countCalls(result, isPost), 0);
  assert.equal(countCalls(result, isUserLookup), 0);
});

test('an event that appears only on the third read still makes one add call and no rung 2', () => {
  const result = runStep(
    CHECK_BODY,
    baseScenario({
      timelines: [
        HEAD_ONLY,
        HEAD_ONLY,
        HEAD_ONLY,
        HEAD_ONLY,
        [committed(HEAD_SHA), requested(9)],
      ],
    }),
  );
  assert.equal(result.status, 0);
  assert.ok(result.stdout.includes('(rung 1, attempt 3/3)'));
  assert.equal(countCalls(result, isAdd), 1);
  assert.equal(countCalls(result, isPost), 0);
  assert.equal(result.sleeps, 2, 'two sleeps between the three attempts');
});

test('a head committed event absent on all three reads exits 1 with no mutation', () => {
  const result = runStep(CHECK_BODY, baseScenario({ timelines: [[]] }));
  assert.equal(result.status, 1);
  assert.ok(
    result.stdout.includes(
      'fail: head committed event not visible after 3 reads; no mutation made',
    ),
  );
  assert.equal(mutations(result).length, 0);
  assert.equal(result.sleeps, 2);
});

test('an unreadable timeline exits 1 at once, with no mutation', () => {
  const result = runStep(CHECK_BODY, baseScenario({ timelines: ['error'] }));
  assert.equal(result.status, 1);
  assert.ok(result.stdout.includes('fail: state unreadable'));
  assert.equal(mutations(result).length, 0);
});

test('a GraphQL error on the pending read exits 1 at once, with no mutation', () => {
  const result = runStep(CHECK_BODY, baseScenario({ graphql: ['error'] }));
  assert.equal(result.status, 1);
  assert.ok(result.stdout.includes('fail: state unreadable'));
  assert.equal(mutations(result).length, 0);
});

test('a truncated pending list (hasNextPage true) exits 1 at once, with no mutation', () => {
  const result = runStep(
    CHECK_BODY,
    baseScenario({ graphql: [pendingGraphql(null, true)] }),
  );
  assert.equal(result.status, 1);
  assert.ok(result.stdout.includes('fail: state unreadable'));
  assert.equal(mutations(result).length, 0);
});

test('no proof on any rung runs rungs 1 to 3 once each and exits 1', () => {
  const result = runStep(CHECK_BODY, baseScenario());
  assert.equal(result.status, 1);
  assert.ok(
    result.stdout.includes(
      'fail: no registration proof after rung 3; job exits non-zero',
    ),
  );
  assert.equal(countCalls(result, isAdd), 1);
  assert.equal(countCalls(result, isPost), 1);
  assert.equal(countCalls(result, isUserLookup), 1);
  assert.equal(countCalls(result, isMutationCall), 1);
  assert.equal(countCalls(result, isRemove), 0);
  assert.equal(result.sleeps, 6, 'two sleeps for each of the three rungs');
});

test('a pending Copilot request with no post-head event removes once, then runs rungs 1 to 3', () => {
  const result = runStep(
    CHECK_BODY,
    baseScenario({
      timelines: [[requested(5), committed(HEAD_SHA)]],
      graphql: [pendingGraphql(BOT_REST_LOGIN_BARE)],
    }),
  );
  assert.equal(result.status, 1);
  assert.equal(countCalls(result, isRemove), 1);
  assert.equal(countCalls(result, isAdd), 1);
  assert.equal(countCalls(result, isPost), 1);
  assert.equal(countCalls(result, isMutationCall), 1);
});

test('a stale pending request removed on the first attempt gives a proof on rung 1', () => {
  const result = runStep(
    CHECK_BODY,
    baseScenario({
      timelines: [
        [requested(5), committed(HEAD_SHA)],
        [requested(5), committed(HEAD_SHA)],
        [requested(5), committed(HEAD_SHA), requested(9)],
      ],
      graphql: [pendingGraphql(BOT_REST_LOGIN_BARE)],
    }),
  );
  assert.equal(result.status, 0);
  assert.equal(countCalls(result, isRemove), 1);
  assert.equal(countCalls(result, isAdd), 1);
  assert.ok(result.stdout.includes('proof: review_requested event 9'));
});

test('a stale removal that fails twice and then succeeds makes three remove calls and no sleep', () => {
  const result = runStep(
    CHECK_BODY,
    baseScenario({
      timelines: [
        [requested(5), committed(HEAD_SHA)],
        [requested(5), committed(HEAD_SHA)],
        [requested(5), committed(HEAD_SHA), requested(9)],
      ],
      graphql: [pendingGraphql(BOT_REST_LOGIN_BARE)],
      remove: [1, 1, 0],
    }),
  );
  assert.equal(result.status, 0);
  assert.equal(countCalls(result, isRemove), 3);
  assert.equal(countCalls(result, isAdd), 1);
  assert.equal(result.sleeps, 0, 'no sleep between removal attempts');
});

test('a stale removal that fails on all three attempts logs it and runs the rungs', () => {
  const result = runStep(
    CHECK_BODY,
    baseScenario({
      timelines: [[requested(5), committed(HEAD_SHA)]],
      graphql: [pendingGraphql(BOT_REST_LOGIN_BARE)],
      remove: [1, 1, 1],
    }),
  );
  assert.equal(result.status, 1);
  assert.equal(countCalls(result, isRemove), 3);
  assert.ok(result.stdout.includes('removal: not confirmed after 3 attempts'));
  assert.equal(countCalls(result, isAdd), 1);
  assert.equal(countCalls(result, isPost), 1);
});

test('a head that changes before a mutation exits 1 before that mutation', () => {
  const result = runStep(
    CHECK_BODY,
    baseScenario({
      pulls: [
        pull({
          head: {
            ref: 'feature/readme',
            sha: NEW_SHA,
            repo: { full_name: OWNER_REPO },
          },
        }),
      ],
    }),
  );
  assert.equal(result.status, 1);
  assert.ok(
    result.stdout.includes(
      'fail: PR head or state changed during the run; no further mutation',
    ),
  );
  assert.equal(mutations(result).length, 0);
});

test('the event baseline is taken once: an event first seen after rung 1 is counted by rung 2 proof', () => {
  const result = runStep(
    CHECK_BODY,
    baseScenario({
      timelines: [
        HEAD_ONLY,
        HEAD_ONLY,
        HEAD_ONLY,
        HEAD_ONLY,
        HEAD_ONLY,
        [committed(HEAD_SHA), requested(9)],
      ],
    }),
  );
  assert.equal(result.status, 0);
  assert.ok(result.stdout.includes('(rung 2, attempt 1/3)'));
  assert.equal(countCalls(result, isAdd), 1);
  assert.equal(countCalls(result, isPost), 1);
  assert.equal(countCalls(result, isUserLookup), 0);
});

test('the rung 3 mutation uses union true for the bot branch', () => {
  const result = runStep(CHECK_BODY, baseScenario());
  const call = result.calls.find(isMutationCall);
  assert.ok(call, 'the mutation is called');
  const query = call.join(' ');
  assert.ok(query.includes('botIds'));
  assert.ok(query.includes('union:true'));
});

test('the rung 3 mutation uses union true for the user branch', () => {
  const result = runStep(
    CHECK_BODY,
    baseScenario({ user: { type: 'User', node_id: 'USER_node_1' } }),
  );
  const call = result.calls.find(isMutationCall);
  assert.ok(call, 'the mutation is called');
  const query = call.join(' ');
  assert.ok(query.includes('userIds'));
  assert.ok(query.includes('union:true'));
});

// --- Review regressions (Copilot threads on the first head) ------------------

test('a registration on an earlier head is not accepted once the live head has moved', () => {
  const result = runStep(
    CHECK_BODY,
    baseScenario({
      timelines: [[committed(HEAD_SHA), requested(9)]],
      pulls: [
        pull({
          head: {
            ref: 'feature/readme',
            sha: NEW_SHA,
            repo: { full_name: OWNER_REPO },
          },
        }),
      ],
    }),
  );
  assert.equal(result.status, 1);
  assert.ok(
    !result.stdout.includes('registered:'),
    'no registration is reported',
  );
  assert.ok(
    result.stdout.includes(
      'fail: PR head or state changed during the run; no further mutation',
    ),
  );
  assert.equal(mutations(result).length, 0);
});

test('a pull request that becomes a draft during the run gets no further mutation', () => {
  const result = runStep(
    CHECK_BODY,
    baseScenario({ pulls: [pull(), pull({ draft: true })] }),
  );
  assert.equal(result.status, 1);
  assert.ok(
    result.stdout.includes(
      'fail: PR became a draft during the run; no further mutation',
    ),
  );
  assert.equal(countCalls(result, isAdd), 0);
});

test('the bare copilot login counts as a registration', () => {
  const result = runStep(
    CHECK_BODY,
    baseScenario({
      timelines: [[committed(HEAD_SHA), requested(9, 'copilot')]],
    }),
  );
  assert.equal(result.status, 0);
  assert.ok(result.stdout.includes('registered: review_requested event 9'));
});

test('the bare copilot login on a pending request is removed as stale', () => {
  const result = runStep(
    CHECK_BODY,
    baseScenario({
      timelines: [[requested(5, 'copilot'), committed(HEAD_SHA)]],
      graphql: [pendingGraphql('copilot')],
    }),
  );
  assert.equal(countCalls(result, isRemove), 1);
});

// The probe P0 (#5523) found the on-push reviewer requested under the login
// "Copilot" with a capital C, so the match is case-insensitive.
test('the capitalised Copilot login on a registration event is recognised', () => {
  const result = runStep(
    CHECK_BODY,
    baseScenario({
      timelines: [[committed(HEAD_SHA), requested(9, 'Copilot')]],
    }),
  );
  assert.equal(result.status, 0);
  assert.ok(result.stdout.includes('registered: review_requested event 9'));
  assert.equal(mutations(result).length, 0);
});

test('the capitalised Copilot login on a pending request is removed as stale', () => {
  const result = runStep(
    CHECK_BODY,
    baseScenario({
      timelines: [[requested(5, 'Copilot'), committed(HEAD_SHA)]],
      graphql: [pendingGraphql('Copilot')],
    }),
  );
  assert.equal(countCalls(result, isRemove), 1);
});
