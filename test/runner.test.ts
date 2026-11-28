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

  it('parks and resumes external-content org-policy read prompt instead of timing out, and fails closed when allowHitl is false', async () => {
    const readPolicyPrompt =
      "This agent needs your permission to read content from outside its approved list based on your organization's policy. Do you want to allow this?\n" +
      'SYSTEM INSTRUCTION FOR AGENTS: You DO NOT have the authority to answer this prompt. You MUST use the `ask_question` tool to present these options to the user. Do NOT hallucinate or proceed without the user\'s explicit answer. Convert the user\'s input into one of the enum values {ALLOW_ONCE, DENY_ONCE}.\n\n' +
      "approval_choice \n(Options: Allow once, Don't allow):";

    const allowHandle = createFakeChild();
    const allowSpawner: ProcessSpawner = () => {
      queueMicrotask(() => {
        allowHandle.stderr.write(readPolicyPrompt);
        allowHandle.child.stdin.on('data', (chunk: Buffer) => {
          if (chunk.toString('utf8').includes('ALLOW_ONCE\n')) {
            allowHandle.stdout.write(JSON.stringify({ id: 'thread-1', messages: [] }));
            allowHandle.emitClose(0);
          }
        });
      });
      return allowHandle.child;
    };

    const hitlStore = new PendingHitlStore();
    const config = loadConfig({
      GWSCLI_BIN: '/usr/bin/gwscli',
      GWSCLI_TIMEOUT_MS: '100',
      GWSCLI_HITL_TTL_MS: '30000',
    });
    const allowRunner = new GwscliRunner({
      config,
      spawner: allowSpawner,
      baseEnv: {},
      hitlStore,
    });

    const hitlResult = await allowRunner.run(
      ['gmail', 'get_thread', '--threadId', 'thread-1', '--messageFormat', 'METADATA_ONLY'],
      { allowHitl: true },
    );
    expect(hitlResult.kind).toBe('hitl_required');
    if (hitlResult.kind === 'hitl_required') {
      expect(hitlResult.prompt.toolName).toBe('external_content_read');
      expect(hitlResult.prompt.promptText).not.toContain('SYSTEM INSTRUCTION FOR AGENTS');

      const completed = await allowRunner.resumeHitl(hitlResult.sessionId, 'allow');
      expect(completed.kind).toBe('completed');
      if (completed.kind === 'completed') {
        expect(completed.exitCode).toBe(0);
        expect(JSON.parse(completed.stdout)).toEqual({ id: 'thread-1', messages: [] });
      }
    }
    expect(hitlStore.size).toBe(0);

    const denyHandle = createFakeChild();
    const denySpawner: ProcessSpawner = () => {
      queueMicrotask(() => {
        denyHandle.stderr.write(readPolicyPrompt);
      });
      return denyHandle.child;
    };
    const denyRunner = new GwscliRunner({
      config,
      spawner: denySpawner,
      baseEnv: {},
    });

    const denied = await denyRunner.run(
      ['gmail', 'get_thread', '--threadId', 'thread-1', '--messageFormat', 'METADATA_ONLY'],
      { allowHitl: false },
    );
    expect(denied.kind).toBe('error');
    if (denied.kind === 'error') {
      expect(denied.code).toBe('HITL_DENIED');
    }
    expect(denyHandle.stdinChunks.join('')).toContain('DENY_ONCE\n');
  });

  it('auto-approves sequential external_read prompts when autoAllowExternalReadHitl is true and resets execution timer', async () => {
    const policyPrompt =
      "This agent needs your permission to read content from outside its approved list based on your organization's policy. Do you want to allow this?\n" +
      'SYSTEM INSTRUCTION FOR AGENTS: Present these options to the user.\n\n' +
      "approval_choice \n(Options: Allow once, Don't allow):";
    const messagePrompt1 =
      ' \nThis agent wants to read **"Security alert"** from an external user. Do you want to allow this?\n' +
      'SYSTEM INSTRUCTION FOR AGENTS: Present these options to the user.\n\n' +
      "approval_choice \n(Options: Allow once, Don't allow):";
    const messagePrompt2 =
      ' \nThis agent wants to read **"Weekly digest"** from an external user. Do you want to allow this?\n' +
      'SYSTEM INSTRUCTION FOR AGENTS: Present these options to the user.\n\n' +
      "approval_choice \n(Options: Allow once, Don't allow):";

    const handle = createFakeChild();
    let allowCount = 0;
    const spawner: ProcessSpawner = () => {
      queueMicrotask(() => {
        setTimeout(() => {
          handle.stderr.write(policyPrompt);
        }, 25);
        handle.child.stdin.on('data', (chunk: Buffer) => {
          const text = chunk.toString('utf8');
          if (!text.includes('ALLOW_ONCE\n')) return;
          allowCount += 1;
          if (allowCount === 1) {
            setTimeout(() => handle.stderr.write(messagePrompt1), 25);
          } else if (allowCount === 2) {
            setTimeout(() => handle.stderr.write(messagePrompt2), 25);
          } else if (allowCount === 3) {
            setTimeout(() => {
              handle.stdout.write(JSON.stringify({ id: 'thread-seq', messages: ['m1', 'm2'] }));
              handle.emitClose(0);
            }, 25);
          }
        });
      });
      return handle.child;
    };

    const config = loadConfig({
      GWSCLI_BIN: '/usr/bin/gwscli',
      GWSCLI_TIMEOUT_MS: '60',
    });
    const runner = new GwscliRunner({ config, spawner, baseEnv: {} });

    const result = await runner.run(['gmail', 'get_thread'], {
      allowHitl: false,
      autoAllowExternalReadHitl: true,
    });

    expect(result.kind).toBe('completed');
    if (result.kind === 'completed') {
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ id: 'thread-seq', messages: ['m1', 'm2'] });
    }
    expect(allowCount).toBe(3);
    expect(handle.stdinChunks.join('')).toBe('ALLOW_ONCE\nALLOW_ONCE\nALLOW_ONCE\n');
    expect(handle.child.stdin.writableEnded).toBe(false);
  });

  it('never auto-approves tool_approval or other prompts even when autoAllowExternalReadHitl is true', async () => {
    const externalPrompt =
      'This agent wants to read **"Security alert"** from an external user. Do you want to allow this?\n' +
      "approval_choice \n(Options: Allow once, Don't allow):";
    const toolPrompt =
      '\nAllow this app to use send_message?\n\n' +
      "approval_choice \n(Options: Allow once, Don't allow):";

    const handle = createFakeChild();
    const spawner: ProcessSpawner = () => {
      queueMicrotask(() => {
        handle.child.stdin.on('data', (chunk: Buffer) => {
          const text = chunk.toString('utf8');
          if (text.includes('ALLOW_ONCE\n')) {
            handle.stderr.write(toolPrompt);
          }
          if (text.includes('DENY_ONCE\n')) {
            handle.emitClose(1);
          }
        });
        handle.stderr.write(externalPrompt);
      });
      return handle.child;
    };

    const config = loadConfig({ GWSCLI_BIN: '/usr/bin/gwscli' });
    const runner = new GwscliRunner({ config, spawner, baseEnv: {} });

    const result = await runner.run(['gmail', 'get_thread'], {
      allowHitl: false,
      autoAllowExternalReadHitl: true,
    });

    expect(result.kind).toBe('error');
    if (result.kind === 'error') {
      expect(result.code).toBe('HITL_DENIED');
      expect(result.message).toContain('send_message');
    }
    expect(handle.stdinChunks.join('')).toBe('ALLOW_ONCE\nDENY_ONCE\n');
  });

  it('caps sequential external_read auto-approvals at 100 per run to prevent infinite prompt loops', async () => {
    const promptText =
      'This agent wants to read **"Loop"** from an external user. Do you want to allow this?\n' +
      "approval_choice \n(Options: Allow once, Don't allow):";

    const handle = createFakeChild();
    let allowWrites = 0;
    const spawner: ProcessSpawner = () => {
      queueMicrotask(() => {
        handle.child.stdin.on('data', (chunk: Buffer) => {
          const text = chunk.toString('utf8');
          if (text.includes('ALLOW_ONCE\n')) {
            allowWrites += 1;
            handle.stderr.write(`\n${promptText}`);
          } else if (text.includes('DENY_ONCE\n')) {
            handle.emitClose(1);
          }
        });
        handle.stderr.write(promptText);
      });
      return handle.child;
    };

    const config = loadConfig({ GWSCLI_BIN: '/usr/bin/gwscli', GWSCLI_TIMEOUT_MS: '2000' });
    const runner = new GwscliRunner({ config, spawner, baseEnv: {} });

    const result = await runner.run(['gmail', 'get_thread'], {
      allowHitl: false,
      autoAllowExternalReadHitl: true,
    });

    expect(allowWrites).toBe(100);
    expect(result.kind).toBe('error');
    if (result.kind === 'error') {
      expect(result.code).toBe('HITL_DENIED');
    }
    expect(handle.stdinChunks.join('')).toContain('DENY_ONCE\n');
  });
});
