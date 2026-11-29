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
import { performance } from 'node:perf_hooks';
import { StringDecoder } from 'node:string_decoder';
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

/** How long `taskkill` may run before the shell alone is killed instead. */
const TASKKILL_TIMEOUT_MS = 15_000;

/** Longest diagnostic text kept, in characters, so the envelope stays small. */
const MAX_DIAGNOSTIC_CHARS = 4_096;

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
  /** The last complete line of output, possibly empty. */
  lastOutputLine: string;
  /** Output after the last newline, reported separately as incomplete. */
  pendingLine: string;
  elapsedMs: number;
  /** Why the gate did not start, when `kind` is `refused`. */
  refusal?: 'local-origin' | 'invalid';
  error?: string;
}

export type PreflightResult =
  | { ok: true; env: NodeJS.ProcessEnv }
  | { ok: false; reason: string };

/**
 * Whether a git remote URL names a path on this machine rather than a network
 * host. A local path is a mirror the repository does not publish to, and a gate
 * run from a clone of it would read the wrong origin. Network forms are URLs
 * with a scheme (`https://`, `ssh://`, `git://`) and scp-like `host:path`
 * remotes. Drive-letter paths, UNC paths, absolute paths, and bare relative
 * paths such as `mirrors/repo.git` are local.
 */
export function isLocalPathRemote(url: string): boolean {
  const value = url.trim();
  if (/^file:/i.test(value)) return true;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return false;
  // A drive letter, with or without a separator, is a Windows path: `C:/x`
  // and the drive-relative `C:x` both name a local directory.
  if (/^[A-Za-z]:/.test(value)) return true;
  if (value.startsWith('\\\\') || value.startsWith('//')) return true;
  if (/^[^\\/]*:/.test(value)) return false;
  return true;
}

/**
 * The fetch and push URLs of `origin`. An empty list means there is no origin,
 * no git, or no repository, which the preflight accepts.
 */
function readOriginUrls(cwd: string): string[] {
  const urls: string[] = [];
  const fetch = spawnSync('git', ['remote', 'get-url', '--all', 'origin'], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  });
  // The push URLs are read even when the fetch URLs cannot be read, so a
  // local push URL is refused whatever the fetch lookup did.
  if (fetch.error === undefined && fetch.status === 0) {
    urls.push(...String(fetch.stdout).split(/\r?\n/));
  }
  const push = spawnSync(
    'git',
    ['remote', 'get-url', '--all', '--push', 'origin'],
    { cwd, encoding: 'utf8', windowsHide: true },
  );
  if (push.error === undefined && push.status === 0) {
    urls.push(...String(push.stdout).split(/\r?\n/));
  }
  return urls.map((url) => url.trim()).filter((url) => url !== '');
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
 * no origin, with no git, or outside a repository passes. The fetch URL and
 * every push URL of `origin` are checked, because `git push origin` uses the
 * push URL when one is configured.
 */
export function preflight(
  cwd: string,
  env: NodeJS.ProcessEnv,
): PreflightResult {
  const local = readOriginUrls(cwd).find((url) => isLocalPathRemote(url));
  if (local !== undefined) {
    return {
      ok: false,
      reason:
        `origin URL "${local}" is a local path, so the gate would run against a mirror; ` +
        'run: git remote set-url origin <github-url> (and git remote set-url --push origin <github-url> if a push URL is set)',
    };
  }
  const temp = longTempDirectory();
  return { ok: true, env: { ...env, TEMP: temp, TMP: temp } };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function refused(
  error: string,
  startedAt: number,
  refusal?: WatchdogEnvelope['refusal'],
): WatchdogEnvelope {
  return {
    kind: 'refused',
    status: null,
    signal: null,
    stalled: false,
    lastOutputAt: null,
    lastOutputLine: '',
    pendingLine: '',
    elapsedMs: Date.now() - startedAt,
    ...(refusal === undefined ? {} : { refusal }),
    error,
  };
}

function capped(text: string): string {
  return text.length <= MAX_DIAGNOSTIC_CHARS
    ? text
    : text.slice(text.length - MAX_DIAGNOSTIC_CHARS);
}

/**
 * End the child's whole process tree. On win32 `taskkill /T` reaches the
 * descendants of a shell-spawned gate, and a failed or unavailable `taskkill`
 * falls back to killing the shell alone. On POSIX the child is a process-group
 * leader (`detached`), so a negative pid targets the group.
 */
function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (typeof pid !== 'number' || pid <= 0) {
    safeKill(child);
    return;
  }
  if (process.platform === 'win32') {
    let result: ReturnType<typeof spawnSync> | undefined;
    try {
      // Bounded: a hung taskkill must not hold the watchdog's event loop. A
      // timeout is an error result, so the fallback below still runs.
      result = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: TASKKILL_TIMEOUT_MS,
      });
    } catch {
      result = undefined;
    }
    if (
      result === undefined ||
      result.error !== undefined ||
      result.status !== 0
    ) {
      safeKill(child);
    }
    return;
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
 * Run one gate command and watch its output. The idle clock starts when the
 * child is spawned and restarts with every chunk from stdout or stderr. It uses
 * a monotonic clock, so a wall-clock change cannot shorten or extend it. When
 * the clock passes the window, the tree is ended and the result is `stalled`,
 * with the time, the last complete line, and any incomplete output. Settles on
 * the child's exit after a bounded drain. The output pipes are then released,
 * so a descendant that inherited them cannot hold the watchdog open.
 */
export function runWatchdog(
  request: WatchdogRequest,
): Promise<WatchdogEnvelope> {
  const startedAt = Date.now();
  const stallWindowMs = request.stallWindowMs ?? DEFAULT_STALL_WINDOW_MS;
  if (!Number.isFinite(stallWindowMs) || stallWindowMs <= 0) {
    return Promise.resolve(
      refused(
        'the stall window must be a finite, positive number of milliseconds',
        startedAt,
        'invalid',
      ),
    );
  }
  const pre = preflight(request.cwd, request.env ?? process.env);
  if (!pre.ok) {
    return Promise.resolve(refused(pre.reason, startedAt, 'local-origin'));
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
      settle(refused(errorText(error), startedAt, 'invalid'));
      return;
    }

    let lastActivity = performance.now();
    let lastOutputAt: number | null = null;
    let lastLine = '';
    let pendingLine = '';
    let stalled = false;
    let exited = false;
    let done = false;
    let drainTimer: NodeJS.Timeout | undefined;
    let graceTimer: NodeJS.Timeout | undefined;

    // One decoder and one unfinished-line buffer per pipe, so a multi-byte
    // character split across chunks decodes correctly and the two streams
    // never join their fragments.
    const streams = [
      { stream: child.stdout, decoder: new StringDecoder('utf8'), partial: '' },
      { stream: child.stderr, decoder: new StringDecoder('utf8'), partial: '' },
    ];

    const releasePipes = (): void => {
      for (const entry of streams) {
        entry.stream?.destroy();
      }
      child.unref();
    };

    const finish = (envelope: WatchdogEnvelope): void => {
      if (done) return;
      done = true;
      clearInterval(poll);
      if (drainTimer !== undefined) clearTimeout(drainTimer);
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
      releasePipes();
      settle(envelope);
    };

    const onSignal = (signal: NodeJS.Signals): void => {
      killTree(child);
      finish({
        kind: 'refused',
        status: null,
        signal,
        stalled: false,
        lastOutputAt,
        lastOutputLine: lastLine,
        pendingLine,
        elapsedMs: Date.now() - startedAt,
        error: `pre-push gate interrupted by ${signal}`,
      });
    };

    const onChunk = (entry: (typeof streams)[number], chunk: Buffer): void => {
      lastActivity = performance.now();
      lastOutputAt = Date.now();
      process.stderr.write(chunk);
      entry.partial += entry.decoder.write(chunk);
      const lines = entry.partial.split(/\r?\n/);
      entry.partial = capped(lines.pop() ?? '');
      for (const line of lines) {
        if (line.trim() !== '') lastLine = capped(line);
      }
      // The incomplete output is the fragment this chunk left, or else the
      // other stream's fragment; a fragment that a newline has since finished
      // is no longer incomplete, so it is cleared here.
      if (entry.partial.trim() !== '') {
        pendingLine = entry.partial;
      } else {
        const other = streams.find((candidate) => candidate !== entry);
        pendingLine =
          other !== undefined && other.partial.trim() !== ''
            ? other.partial
            : '';
      }
    };
    for (const entry of streams) {
      entry.stream?.on('data', (chunk: Buffer) => onChunk(entry, chunk));
    }

    const poll = setInterval(
      () => {
        // After the child exits, its pid may be reused, so nothing is killed.
        if (done || stalled || exited) return;
        if (performance.now() - lastActivity < stallWindowMs) return;
        stalled = true;
        killTree(child);
        graceTimer = setTimeout(
          () =>
            finish(
              stalledEnvelope(lastOutputAt, lastLine, pendingLine, startedAt),
            ),
          KILL_GRACE_MS,
        );
      },
      Math.min(1000, Math.max(20, Math.floor(stallWindowMs / 10))),
    );

    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);

    child.on('error', (error) => {
      finish(refused(errorText(error), startedAt, 'invalid'));
    });
    child.on('exit', (code, signal) => {
      exited = true;
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      drainTimer = setTimeout(() => {
        if (stalled) {
          finish(
            stalledEnvelope(lastOutputAt, lastLine, pendingLine, startedAt),
          );
          return;
        }
        finish({
          kind: 'completed',
          status: code,
          signal: signal ?? null,
          stalled: false,
          lastOutputAt,
          lastOutputLine: lastLine,
          pendingLine,
          elapsedMs: Date.now() - startedAt,
        });
      }, DRAIN_MS);
    });
  });
}

function stalledEnvelope(
  lastOutputAt: number | null,
  lastOutputLine: string,
  pendingLine: string,
  startedAt: number,
): WatchdogEnvelope {
  return {
    kind: 'stalled',
    status: null,
    signal: null,
    stalled: true,
    lastOutputAt,
    lastOutputLine,
    pendingLine,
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
    typeof (parsed as { cwd?: unknown }).cwd !== 'string' ||
    ((parsed as { stallWindowMs?: unknown }).stallWindowMs !== undefined &&
      typeof (parsed as { stallWindowMs?: unknown }).stallWindowMs !== 'number')
  ) {
    throw new Error(
      'the request needs a string command, a string cwd, and an optional numeric stallWindowMs',
    );
  }
  return parsed as WatchdogRequest;
}

/**
 * The command-line entry: request on stdin, one envelope on stdout. The process
 * exits only after the envelope has been flushed, so nothing it started can
 * keep it alive.
 */
async function main(): Promise<void> {
  const startedAt = Date.now();
  let envelope: WatchdogEnvelope;
  try {
    envelope = await runWatchdog(parseRequest(await readStdin()));
  } catch (error) {
    envelope = refused(errorText(error), startedAt, 'invalid');
  }
  process.stdout.write(`${JSON.stringify(envelope)}\n`, () => {
    process.exit(0);
  });
}

const isDirectRun =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  void main();
}
