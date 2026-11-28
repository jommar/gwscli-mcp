import { randomUUID } from 'node:crypto';
import {
  spawn,
  type ChildProcessWithoutNullStreams,
  type SpawnOptions,
} from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { buildChildEnv, resolveGwscliBinary, type GwscliConfig } from './config.js';
import {
  detectHitlPrompt,
  formatMissingBinaryError,
  formatTimeoutError,
  type HitlPrompt,
} from './output.js';

export type SpawnedProcess = Pick<
  ChildProcessWithoutNullStreams,
  'stdout' | 'stderr' | 'stdin' | 'kill' | 'killed' | 'on' | 'once' | 'off'
>;

export type ProcessSpawner = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => SpawnedProcess;

export type RunErrorCode = 'ENOENT' | 'TIMEOUT' | 'SPAWN_ERROR' | 'HITL_DENIED';

export type RunResult =
  | {
      readonly kind: 'completed';
      readonly stdout: string;
      readonly stderr: string;
      readonly exitCode: number | null;
      readonly signal: NodeJS.Signals | null;
    }
  | {
      readonly kind: 'hitl_required';
      readonly sessionId: string;
      readonly prompt: HitlPrompt;
    }
  | {
      readonly kind: 'error';
      readonly code: RunErrorCode;
      readonly message: string;
      readonly stdout?: string;
      readonly stderr?: string;
    };

export interface RunOptions {
  readonly timeoutMs?: number;
  readonly allowHitl?: boolean;
  readonly autoAllowExternalReadHitl?: boolean;
}

export interface GwscliRunnerOptions {
  readonly config: GwscliConfig;
  readonly spawner?: ProcessSpawner;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly hitlStore?: PendingHitlStore;
}

export interface PendingHitlSession {
  readonly prompt: HitlPrompt;
  allow(): Promise<RunResult>;
  deny(): void;
}

interface StoredHitlEntry {
  readonly session: PendingHitlSession;
  readonly timer: ReturnType<typeof setTimeout>;
}

const DENY_GRACE_MS = 200;
const KILL_ESCALATION_MS = 500;
const MAX_AUTO_EXTERNAL_READ_APPROVALS = 100;

const defaultSpawner: ProcessSpawner = (command, args, options) =>
  spawn(command, args, {
    ...options,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  }) as SpawnedProcess;

const safeWriteStdin = (child: SpawnedProcess, text: string, endStream = false): void => {
  try {
    if (!child.stdin.destroyed && !child.stdin.writableEnded) {
      child.stdin.write(text);
      if (endStream) {
        child.stdin.end();
      }
    }
  } catch {
    // Child stdin may already be closed; process exit or kill handles cleanup.
  }
};

const terminateChild = (child: SpawnedProcess, isClosed: () => boolean): (() => void) => {
  if (isClosed()) return () => {};

  try {
    child.kill('SIGTERM');
  } catch {
    return () => {};
  }

  const killTimer = setTimeout(() => {
    if (!isClosed()) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore if process already exited between check and signal.
      }
    }
  }, KILL_ESCALATION_MS);
  killTimer.unref?.();

  return () => {
    clearTimeout(killTimer);
  };
};

export class PendingHitlStore {
  private readonly entries = new Map<string, StoredHitlEntry>();

  get size(): number {
    return this.entries.size;
  }

  park(session: PendingHitlSession, ttlMs: number): string {
    const sessionId = randomUUID();
    const timer = setTimeout(() => {
      const entry = this.entries.get(sessionId);
      if (!entry) return;
      this.entries.delete(sessionId);
      entry.session.deny();
    }, ttlMs);
    timer.unref?.();

    this.entries.set(sessionId, { session, timer });
    return sessionId;
  }

  take(sessionId: string): PendingHitlSession | undefined {
    const entry = this.entries.get(sessionId);
    if (!entry) return undefined;

    clearTimeout(entry.timer);
    this.entries.delete(sessionId);
    return entry.session;
  }

  deny(sessionId: string): boolean {
    const session = this.take(sessionId);
    if (!session) return false;
    session.deny();
    return true;
  }

  denyAll(): void {
    const entries = Array.from(this.entries.values());
    this.entries.clear();

    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.session.deny();
    }
  }
}

export class GwscliRunner {
  private readonly config: GwscliConfig;
  private readonly spawner: ProcessSpawner;
  private readonly baseEnv: NodeJS.ProcessEnv;
  readonly hitlStore: PendingHitlStore;

  constructor(options: GwscliRunnerOptions) {
    this.config = options.config;
    this.spawner = options.spawner ?? defaultSpawner;
    this.baseEnv = options.baseEnv ?? process.env;
    this.hitlStore = options.hitlStore ?? new PendingHitlStore();
  }

  run(args: readonly string[], options: RunOptions = {}): Promise<RunResult> {
    const binaryPath = resolveGwscliBinary(this.config, this.baseEnv);
    const env = buildChildEnv(this.config, this.baseEnv);
    const timeoutMs = options.timeoutMs ?? this.config.timeoutMs;
    const allowHitl = options.allowHitl ?? false;
    const autoAllowExternalReadHitl = options.autoAllowExternalReadHitl ?? false;

    const child = this.spawner(binaryPath, args, {
      env,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdin.on('error', () => {
      // Swallow late EPIPE errors after child exit; close/error events handle cleanup.
    });

    return new Promise<RunResult>((resolveInitial) => {
      const stdoutDecoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');
      let stdout = '';
      let stderr = '';
      let stderrScanOffset = 0;
      let autoApprovedCount = 0;
      let closed = false;
      let initialSettled = false;
      let hitlDetected = false;
      let denied = false;
      let finalResult: RunResult | undefined;
      let resumeResolver: ((result: RunResult) => void) | undefined;

      let executionTimer: ReturnType<typeof setTimeout> | undefined;
      let denyGraceTimer: ReturnType<typeof setTimeout> | undefined;
      let cancelKillEscalation: (() => void) | undefined;

      const clearExecutionTimer = (): void => {
        if (executionTimer !== undefined) {
          clearTimeout(executionTimer);
          executionTimer = undefined;
        }
      };

      const clearTerminationTimers = (): void => {
        if (denyGraceTimer !== undefined) {
          clearTimeout(denyGraceTimer);
          denyGraceTimer = undefined;
        }
        if (cancelKillEscalation !== undefined) {
          cancelKillEscalation();
          cancelKillEscalation = undefined;
        }
      };

      const finish = (result: RunResult): void => {
        if (finalResult !== undefined) return;
        finalResult = result;
        clearExecutionTimer();

        if (!initialSettled) {
          initialSettled = true;
          resolveInitial(result);
          return;
        }

        if (resumeResolver !== undefined) {
          const resolve = resumeResolver;
          resumeResolver = undefined;
          resolve(result);
        }
      };

      const startExecutionTimer = (): void => {
        if (executionTimer !== undefined) {
          clearTimeout(executionTimer);
        }
        executionTimer = setTimeout(() => {
          cancelKillEscalation = terminateChild(child, () => closed);
          finish({
            kind: 'error',
            code: 'TIMEOUT',
            message: formatTimeoutError(timeoutMs),
            stdout,
            stderr,
          });
        }, timeoutMs);
        executionTimer.unref?.();
      };

      const denyChild = (): void => {
        if (denied || closed) return;
        denied = true;

        if (executionTimer !== undefined) {
          clearTimeout(executionTimer);
          executionTimer = undefined;
        }

        safeWriteStdin(child, 'DENY_ONCE\n', true);

        denyGraceTimer = setTimeout(() => {
          if (!closed) {
            cancelKillEscalation = terminateChild(child, () => closed);
          }
        }, DENY_GRACE_MS);
        denyGraceTimer.unref?.();
      };

      startExecutionTimer();

      child.stdout.on('data', (chunk: Buffer | string) => {
        stdout += typeof chunk === 'string' ? chunk : stdoutDecoder.write(chunk);
      });

      child.stderr.on('data', (chunk: Buffer | string) => {
        stderr += typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk);

        while (!hitlDetected && !initialSettled && !closed) {
          const prompt = detectHitlPrompt(stderr, stderrScanOffset);
          if (!prompt) break;

          stderrScanOffset = prompt.nextOffset;

          if (
            autoAllowExternalReadHitl &&
            prompt.kind === 'external_read' &&
            autoApprovedCount < MAX_AUTO_EXTERNAL_READ_APPROVALS
          ) {
            autoApprovedCount += 1;
            startExecutionTimer();
            safeWriteStdin(child, 'ALLOW_ONCE\n');
            continue;
          }

          hitlDetected = true;
          clearExecutionTimer();

          if (!allowHitl) {
            finish({
              kind: 'error',
              code: 'HITL_DENIED',
              message: `Action "${prompt.toolName}" requires Human-in-the-Loop approval, which is unavailable for this request.`,
              stdout,
              stderr,
            });
            denyChild();
            return;
          }

          const session: PendingHitlSession = {
            prompt,
            allow: () => {
              if (finalResult !== undefined) {
                return Promise.resolve(finalResult);
              }
              return new Promise<RunResult>((resolveResume) => {
                resumeResolver = resolveResume;
                startExecutionTimer();
                safeWriteStdin(child, 'ALLOW_ONCE\n');
              });
            },
            deny: () => {
              finish({
                kind: 'error',
                code: 'HITL_DENIED',
                message: `Human-in-the-Loop approval denied for "${prompt.toolName}".`,
                stdout,
                stderr,
              });
              denyChild();
            },
          };

          const sessionId = this.hitlStore.park(session, this.config.hitlTtlMs);
          initialSettled = true;
          resolveInitial({
            kind: 'hitl_required',
            sessionId,
            prompt,
          });
          return;
        }
      });

      child.on('error', (err: NodeJS.ErrnoException) => {
        closed = true;
        clearTerminationTimers();
        if (err.code === 'ENOENT') {
          finish({
            kind: 'error',
            code: 'ENOENT',
            message: formatMissingBinaryError(binaryPath),
          });
          return;
        }

        finish({
          kind: 'error',
          code: 'SPAWN_ERROR',
          message: err.message,
        });
      });

      child.on('close', (exitCode: number | null, signal: NodeJS.Signals | null) => {
        closed = true;
        clearTerminationTimers();
        stdout += stdoutDecoder.end();
        stderr += stderrDecoder.end();
        finish({
          kind: 'completed',
          stdout,
          stderr,
          exitCode,
          signal,
        });
      });
    });
  }

  async resumeHitl(sessionId: string, decision: 'allow' | 'deny'): Promise<RunResult> {
    const session = this.hitlStore.take(sessionId);
    if (!session) {
      return {
        kind: 'error',
        code: 'HITL_DENIED',
        message: 'Approval session expired or is no longer valid.',
      };
    }

    if (decision === 'allow') {
      return session.allow();
    }

    session.deny();
    return {
      kind: 'error',
      code: 'HITL_DENIED',
      message: `Human-in-the-Loop approval denied for "${session.prompt.toolName}".`,
    };
  }
}
