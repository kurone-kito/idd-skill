#!/usr/bin/env node
// idd-generated-from: src/scripts/repository-instructions-check.mts
//
// The scripts/repository-instructions-check.mjs copy is generated from this
// file by `pnpm run build`. Edit this source, never the generated copy.

// Repository-local check of this checkout's IDD instruction and skill files
// (#5585). It compares `.github/instructions/`, `.claude/skills/`, and
// `skills/` with a reviewed tree through `checkRepositoryInstructions`, and
// needs no installed build. It never fetches, writes nothing, and reads no IDD
// user-global state. It does not ship to adopters.

import { parseCliArgs } from './cli-args.mts';
import {
  applyHelperCliOutcomeWhenDisabled,
  type HelperCliResult,
  isHelperErrorEnvelopeEnabled,
  runHelperCli,
} from './helper-cli-runner.mts';
import {
  checkRepositoryInstructions,
  type RepositoryInstructionsCheck,
} from './idd-activation.mts';

// Declared above the import.meta.main trigger below, so the trigger never
// reads it in the temporal dead zone.
const REPOSITORY_INSTRUCTIONS_CHECK_FLAG_SPEC = {
  '--help': { type: 'boolean', short: 'h' },
} as const;

/** Exit status for each verdict; any error is reported as `unknown`. */
const EXIT_CODES = { match: 0, mismatch: 1, unknown: 2 } as const;

function printHelp(): void {
  process.stdout.write(`Usage:
  node scripts/repository-instructions-check.mjs

Repository-local check (#5585): compares this checkout's
.github/instructions/, .claude/skills/, and skills/ files with a reviewed tree.
It tries the commit refs/remotes/origin/HEAD names, then the branch point: the
only merge base of HEAD and that commit, when it lies on that commit's
first-parent history and its own .github/idd/config.json sets
instructionsSource to repository-local. The default branch's own setting is not
read. One commit must match all three directories. Run it from anywhere inside
the checkout. It never fetches, writes nothing, and reads no IDD user-global
state.

Output: one JSON object on stdout with "verdict" ("match", "mismatch", or
"unknown"), "commit" (the accepted commit, else null), and "defaultCommit"
(the commit refs/remotes/origin/HEAD resolved to, else null).

Exit status: 0 for match, 1 for mismatch, 2 for unknown, including any error
in this command's own body. Only exactly one JSON object on stdout carries a
verdict. Read any other stdout, such as no output after a load failure, as
unknown, whatever the exit status.

Options:
  -h, --help  show this help
`);
}

function writeResult(result: RepositoryInstructionsCheck): HelperCliResult {
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return EXIT_CODES[result.verdict];
}

function runCli(): HelperCliResult {
  try {
    const { help } = parseCliArgs(
      process.argv.slice(2),
      REPOSITORY_INSTRUCTIONS_CHECK_FLAG_SPEC,
    );
    if (help) {
      printHelp();
      return 0;
    }
    return writeResult(checkRepositoryInstructions(process.cwd()));
  } catch {
    // Every error, a usage error included, is unknown. The shared runner
    // would otherwise exit 1, which is the mismatch status.
    return writeResult({
      verdict: 'unknown',
      commit: null,
      defaultCommit: null,
    });
  }
}

if (import.meta.main) {
  if (isHelperErrorEnvelopeEnabled()) {
    runHelperCli('repository-instructions-check', runCli);
  } else {
    applyHelperCliOutcomeWhenDisabled(runCli());
  }
}
