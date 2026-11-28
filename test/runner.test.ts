import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { SpawnOptions } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { GwscliRunner, PendingHitlStore, type ProcessSpawner, type SpawnedProcess } from '../src/runner.js';

interface FakeChildHandle {
  child: SpawnedProcess;
  stdout: PassThrough;
  stderr: PassThrough;
  stdinChunks: string[];
  killSpy: ReturnType<typeof vi.fn>;
  emitClose: (code: number | null, signal?: NodeJS.Signals | null) => void;
  emitError: (err: NodeJS.ErrnoException) => void;
}

const createFakeChild = (): FakeChildHandle => {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new PassThrough();
  const stdinChunks: string[] = [];

  stdin.on('data', (chunk: Buffer) => {
    stdinChunks.push(chunk.toString('utf8'));
  });

  const killSpy = vi.fn((signal?: NodeJS.Signals | number) => {
    const resolvedSignal = typeof signal === 'string' ? signal : 'SIGTERM';
    queueMicrotask(() => {
      emitter.emit('close', null, resolvedSignal);
    });
    return true;
  });

  const child = Object.assign(emitter, {
    stdout,
    stderr,
    stdin,
    kill: killSpy,
    killed: false,
  }) as unknown as SpawnedProcess;

  return {
    child,
    stdout,
    stderr,
    stdinChunks,
    killSpy,
    emitClose: (code, signal = null) => {
      stdout.end();
      stderr.end();
      emitter.emit('close', code, signal);
    },
    emitError: (err) => {
      emitter.emit('error', err);
    },
  };
};

describe('error handling', () => {
  it('spawns with shell: false and maps ENOENT to a structured missing-binary error', async () => {
    const spawnCalls: Array<{ cmd: string; args: readonly string[]; options: SpawnOptions }> = [];
    const spawner: ProcessSpawner = (cmd, args, options) => {
      spawnCalls.push({ cmd, args, options });
      const handle = createFakeChild();
      queueMicrotask(() => {
        const err = Object.assign(new Error('spawn gwscli ENOENT'), { code: 'ENOENT' });
        handle.emitError(err);
      });
      return handle.child;
    };

    const config = loadConfig({ GWSCLI_BIN: '/missing/gwscli' });
    const runner = new GwscliRunner({ config, spawner, baseEnv: {} });

    const result = await runner.run(['version']);

    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]?.options.shell).toBe(false);
    expect(spawnCalls[0]?.options.stdio).toEqual(['pipe', 'pipe', 'pipe']);
    expect(result.kind).toBe('error');
    if (result.kind === 'error') {
      expect(result.code).toBe('ENOENT');
      expect(result.message).toMatch(/gwscli/i);
    }
  });

  it('kills a hanging child past timeoutMs and returns a TIMEOUT error', async () => {
    const handle = createFakeChild();
    const spawner: ProcessSpawner = () => handle.child;

    const config = loadConfig({ GWSCLI_BIN: '/usr/bin/gwscli', GWSCLI_TIMEOUT_MS: '50' });
    const runner = new GwscliRunner({ config, spawner, baseEnv: {} });

    const result = await runner.run(['gmail', 'list_messages'], { timeoutMs: 40 });

    expect(result.kind).toBe('error');
    if (result.kind === 'error') {
      expect(result.code).toBe('TIMEOUT');
    }
    expect(handle.killSpy).toHaveBeenCalled();
  });
});

describe('HITL fail-closed', () => {
  it('buffers chunked stderr HITL prompt, fails closed on TTL expiry, and removes pending handle', async () => {
    const handle = createFakeChild();
    const spawner: ProcessSpawner = () => {
      queueMicrotask(() => {
        handle.stderr.write('Allow this app to use send_message?\n\n');
        setTimeout(() => {
          handle.stderr.write("approval_choice\n(Options: Allow once, Don't allow): ");
        }, 5);
      });
      return handle.child;
    };

    const hitlStore = new PendingHitlStore();
    const config = loadConfig({
      GWSCLI_BIN: '/usr/bin/gwscli',
      GWSCLI_HITL_TTL_MS: '40',
    });
    const runner = new GwscliRunner({ config, spawner, baseEnv: {}, hitlStore });

    const result = await runner.run(['gmail', 'send_message'], { allowHitl: true });

    expect(result.kind).toBe('hitl_required');
    expect(hitlStore.size).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 90));

    expect(hitlStore.size).toBe(0);
    expect(handle.stdinChunks.join('')).toContain('DENY_ONCE\n');
  });

  it('denies and cleans up all parked HITL children on denyAll', async () => {
    const handle = createFakeChild();
    const spawner: ProcessSpawner = () => {
      queueMicrotask(() => {
        handle.stderr.write(
          "Allow this app to use trash_message?\n\napproval_choice\n(Options: Allow once, Don't allow): ",
        );
      });
      return handle.child;
    };

    const hitlStore = new PendingHitlStore();
    const config = loadConfig({
      GWSCLI_BIN: '/usr/bin/gwscli',
      GWSCLI_HITL_TTL_MS: '30000',
    });
    const runner = new GwscliRunner({ config, spawner, baseEnv: {}, hitlStore });

    const result = await runner.run(['gmail', 'trash_message'], { allowHitl: true });
    expect(result.kind).toBe('hitl_required');
    expect(hitlStore.size).toBe(1);

    hitlStore.denyAll();

    expect(hitlStore.size).toBe(0);
    expect(handle.stdinChunks.join('')).toContain('DENY_ONCE\n');
  });
});
