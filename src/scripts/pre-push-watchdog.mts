#!/usr/bin/env node
// idd-generated-from: src/scripts/pre-push-watchdog.mts
//
// The scripts/pre-push-watchdog.mjs copy is generated from this .mts source by
// `pnpm run build`. Edit the .mts source, never the generated .mjs. See
// docs/typescript-sources.md.
//
// Runs one pre-push gate command and ends its whole process tree when it has
// printed nothing for a stall window (issue #5413). `claimed-push` starts this
// module as a separate process with `spawnSync`, so its claim, lock, scope, and
// push steps keep their synchronous shape. The request arrives as one JSON
// object on stdin. The result is one JSON envelope on stdout. The gate's own
// stdout and stderr go to this process's stderr, so they stay visible.

import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Sixty minutes without output, the default for a silent gate. The issue
 * first proposed fifteen minutes. The Windows gate on this host printed
 * nothing for up to about fifty-five minutes while its test workers kept
 * running (issue #5413, the operator's decision on 2026-11-30), so the window
 * was widened to avoid ending a gate that was still making progress.
 */
export const DEFAULT_STALL_WINDOW_MS = 3_600_000;

/** How long the output streams may stay open after the child exits. */
const DRAIN_MS = 2_000;

/** How long a stalled child may take to exit after its tree is ended. */
const KILL_GRACE_MS = 10_000;

export interface WatchdogRequest {
  command: string;
  cwd: string;
  stallWindowMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface WatchdogEnvelope {
  kind: 'completed' | 'stalled' | 'refused';
  status: number | null;
  signal: string | null;
  stalled: boolean;
  lastOutputAt: number | null;
  lastOutputLine: string;
  elapsedMs: number;
  error?: string;
}

export type PreflightResult =
  | { ok: true; env: NodeJS.ProcessEnv }
  | { ok: false; reason: string };

/**
 * Whether a git remote URL names a path on this machine rather than a network
 * host. Such a remote is a mirror that the repository does not publish to, and
 * a gate run from a clone of it would read the wrong origin.
 */
export function isLocalPathRemote(url: string): boolean {
  const value = url.trim();
  if (/^file:/i.test(value)) return true;
  if (value.startsWith('/')) return true;
  if (/^[A-Za-z]:[\\/]/.test(value)) return true;
  if (/^\.{1,2}[\\/]/.test(value)) return true;
  return false;
}

function readOrigin(cwd: string): string | null {
  try {
    const result = spawnSync('git', ['remote', 'get-url', 'origin'], {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
    });
    if (result.error !== undefined || result.status !== 0) return null;
    const url = String(result.stdout).trim();
    return url === '' ? null : url;
  } catch {
    return null;
  }
}

function longTempDirectory(): string {
  try {
    return realpathSync.native(tmpdir());
  } catch {
    return tmpdir();
  }
}

/**
 * The environment the gate runs in, or a refusal. Both temporary-directory
 * variables are set to the long form of the temp directory. A repository with
 * no origin, with no git, or outside a repository passes. Only an origin that
 * is a local path is refused.
 */
export function preflight(
  cwd: string,
  env: NodeJS.ProcessEnv,
): PreflightResult {
  const origin = readOrigin(cwd);
  if (origin !== null && isLocalPathRemote(origin)) {
    return {
      ok: false,
      reason:
        `origin "${origin}" is a local path, so the gate would run against a mirror; ` +
        'run: git remote set-url origin <github-url>',
    };
  }
  const temp = longTempDirectory();
  return { ok: true, env: { ...env, TEMP: temp, TMP: temp } };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function refused(error: string, startedAt: number): WatchdogEnvelope {
  return {
    kind: 'refused',
    status: null,
    signal: null,
    stalled: false,
    lastOutputAt: null,
    lastOutputLine: '',
    elapsedMs: Date.now() - startedAt,
    error,
  };
}

/**
 * End the child's whole process tree. On win32 `taskkill /T` reaches the
 * descendants of a shell-spawned gate. On POSIX the child is a process-group
 * leader (`detached`), so a negative pid targets the group.
 */
function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (typeof pid !== 'number' || pid <= 0) {
    safeKill(child);
    return;
  }
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      return;
    } catch {
      safeKill(child);
      return;
    }
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    safeKill(child);
  }
}

function safeKill(child: ChildProcess): void {
  try {
    child.kill('SIGKILL');
  } catch {
    // Already exited.
  }
}

/**
 * Run one gate command and watch its output. The stall clock starts at spawn
 * and restarts with every byte from stdout or stderr. When the clock passes the
 * window, the tree is ended and the result is `stalled`, with the time and the
 * last complete line of output. Settles on the child's exit, after a bounded
 * drain of the output streams, so an inherited pipe cannot hold it open.
 */
export function runWatchdog(
  request: WatchdogRequest,
): Promise<WatchdogEnvelope> {
  const stallWindowMs = request.stallWindowMs ?? DEFAULT_STALL_WINDOW_MS;
  const startedAt = Date.now();
  const pre = preflight(request.cwd, request.env ?? process.env);
  if (!pre.ok) {
    return Promise.resolve(refused(pre.reason, startedAt));
  }
  return new Promise<WatchdogEnvelope>((settle) => {
    let child: ChildProcess;
    try {
      child = spawn(request.command, {
        cwd: request.cwd,
        shell: true,
        env: pre.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      settle(refused(errorText(error), startedAt));
      return;
    }

    let lastOutputAt: number | null = null;
    let lastLine = '';
    let partial = '';
    let stalled = false;
    let exited = false;
    let done = false;
    let drainTimer: NodeJS.Timeout | undefined;
    let graceTimer: NodeJS.Timeout | undefined;
    const onSignal = (signal: NodeJS.Signals): void => {
      killTree(child);
      finish({
        kind: 'refused',
        status: null,
        signal,
        stalled: false,
        lastOutputAt,
        lastOutputLine: lastLine,
        elapsedMs: Date.now() - startedAt,
        error: `pre-push gate interrupted by ${signal}`,
      });
    };

    const finish = (envelope: WatchdogEnvelope): void => {
      if (done) return;
      done = true;
      clearInterval(poll);
      if (drainTimer !== undefined) clearTimeout(drainTimer);
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
      settle(envelope);
    };

    const onData = (chunk: Buffer): void => {
      lastOutputAt = Date.now();
      process.stderr.write(chunk);
      partial += chunk.toString('utf8');
      const lines = partial.split(/\r?\n/);
      partial = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim() !== '') lastLine = line;
      }
      if (partial.trim() !== '') lastLine = partial;
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);

    const poll = setInterval(
      () => {
        // After the child exits, its pid may be reused, so nothing is killed.
        if (done || stalled || exited) return;
        const idleSince = lastOutputAt ?? startedAt;
        if (Date.now() - idleSince < stallWindowMs) return;
        stalled = true;
        killTree(child);
        graceTimer = setTimeout(
          () => finish(stalledEnvelope(lastOutputAt, lastLine, startedAt)),
          KILL_GRACE_MS,
        );
      },
      Math.min(1000, Math.max(20, Math.floor(stallWindowMs / 10))),
    );

    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);

    child.on('error', (error) => {
      finish(refused(errorText(error), startedAt));
    });
    child.on('exit', (code, signal) => {
      exited = true;
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      drainTimer = setTimeout(() => {
        if (stalled) {
          finish(stalledEnvelope(lastOutputAt, lastLine, startedAt));
          return;
        }
        finish({
          kind: 'completed',
          status: code,
          signal: signal ?? null,
          stalled: false,
          lastOutputAt,
          lastOutputLine: lastLine,
          elapsedMs: Date.now() - startedAt,
        });
      }, DRAIN_MS);
    });
  });
}

function stalledEnvelope(
  lastOutputAt: number | null,
  lastOutputLine: string,
  startedAt: number,
): WatchdogEnvelope {
  return {
    kind: 'stalled',
    status: null,
    signal: null,
    stalled: true,
    lastOutputAt,
    lastOutputLine,
    elapsedMs: Date.now() - startedAt,
    error:
      'pre-push gate printed nothing within the stall window and its process tree was ended',
  };
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseRequest(text: string): WatchdogRequest {
  const parsed: unknown = JSON.parse(text);
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    typeof (parsed as { command?: unknown }).command !== 'string' ||
    typeof (parsed as { cwd?: unknown }).cwd !== 'string'
  ) {
    throw new Error('the request needs a string command and a string cwd');
  }
  return parsed as WatchdogRequest;
}

/** The command-line entry: request on stdin, one envelope on stdout. */
async function main(): Promise<void> {
  const startedAt = Date.now();
  let envelope: WatchdogEnvelope;
  try {
    envelope = await runWatchdog(parseRequest(await readStdin()));
  } catch (error) {
    envelope = refused(errorText(error), startedAt);
  }
  process.stdout.write(`${JSON.stringify(envelope)}\n`);
}

const isDirectRun =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  void main();
}
