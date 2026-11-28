import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { loadConfig } from '../src/config.js';
import { PendingHitlStore, type ProcessSpawner, type SpawnedProcess } from '../src/runner.js';
import { createServer, isReadOnlyAction, READ_ONLY_ACTIONS } from '../src/server.js';

const PROTOCOL_VERSION = '2026-07-28';
const REQUEST_STATE_KEY = 'test-request-state-key-0123456789abcdef0123456789';

interface SpawnRecord {
  command: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv | undefined;
}

interface FakeProcessController {
  child: SpawnedProcess;
  stdout: PassThrough;
  stderr: PassThrough;
  stdinChunks: string[];
  killSpy: ReturnType<typeof vi.fn>;
  finish: (code: number | null, signal?: NodeJS.Signals | null) => void;
  fail: (err: NodeJS.ErrnoException) => void;
}

const makeFakeProcess = (): FakeProcessController => {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new PassThrough();
  const stdinChunks: string[] = [];

  stdin.on('data', (chunk: Buffer) => {
    stdinChunks.push(chunk.toString('utf8'));
  });

  const killSpy = vi.fn((signal?: NodeJS.Signals | number) => {
    const resolved = typeof signal === 'string' ? signal : 'SIGTERM';
    queueMicrotask(() => {
      emitter.emit('close', null, resolved);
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
    finish: (code, signal = null) => {
      stdout.end();
      stderr.end();
      emitter.emit('close', code, signal);
    },
    fail: (err) => {
      emitter.emit('error', err);
    },
  };
};

interface RpcBody {
  result?: {
    resultType?: string;
    isError?: boolean;
    content?: Array<{ type: string; text?: string }>;
    requestState?: string;
    inputRequests?: Record<
      string,
      {
        method: string;
        params: {
          message: string;
          requestedSchema: {
            type: string;
            properties: Record<string, { enum?: string[] }>;
            required?: string[];
          };
        };
      }
    >;
  };
  error?: { code: number; message: string };
}

const callTool = async (
  handler: ReturnType<typeof createMcpHandler>,
  name: string,
  args: Record<string, unknown>,
  options?: {
    capabilities?: Record<string, unknown>;
    inputResponses?: Record<string, unknown>;
    requestState?: string;
  },
): Promise<RpcBody> => {
  const params: Record<string, unknown> = {
    name,
    arguments: args,
    _meta: {
      'io.modelcontextprotocol/protocolVersion': PROTOCOL_VERSION,
      'io.modelcontextprotocol/clientCapabilities': options?.capabilities ?? {},
    },
  };
  if (options?.inputResponses !== undefined) params.inputResponses = options.inputResponses;
  if (options?.requestState !== undefined) params.requestState = options.requestState;

  const response = await handler.fetch(
    new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'MCP-Protocol-Version': PROTOCOL_VERSION,
        'Mcp-Method': 'tools/call',
        'Mcp-Name': name,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }),
    }),
  );

  return (await response.json()) as RpcBody;
};

describe('gwscli-mcp server', () => {
  const stores: PendingHitlStore[] = [];
  const tempDirs: string[] = [];

  const makeTempDir = async (): Promise<string> => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'gwscli-server-'));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(async () => {
    for (const store of stores.splice(0)) {
      store.denyAll();
    }
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  const setup = (
    handlerFn: (record: SpawnRecord, proc: FakeProcessController) => void,
    envOverrides: NodeJS.ProcessEnv = {},
    extraOptions?: { fetchFn?: typeof fetch },
  ) => {
    const calls: SpawnRecord[] = [];
    const hitlStore = new PendingHitlStore();
    stores.push(hitlStore);

    const spawner: ProcessSpawner = (command, args, options) => {
      const record: SpawnRecord = { command, args, env: options.env };
      calls.push(record);
      const proc = makeFakeProcess();
      queueMicrotask(() => handlerFn(record, proc));
      return proc.child;
    };

    const config = loadConfig({
      GWSCLI_BIN: '/usr/local/bin/gwscli',
      GWSCLI_CONFIG_HOME: '/tmp/acc-work',
      GWSCLI_ACCOUNT_LABEL: 'work',
      ...envOverrides,
    });

    const handler = createMcpHandler(() =>
      createServer({
        config,
        spawner,
        baseEnv: {},
        hitlStore,
        requestStateKey: REQUEST_STATE_KEY,
        ...(extraOptions?.fetchFn !== undefined ? { fetchFn: extraOptions.fetchFn } : {}),
      }),
    );

    return { handler, calls, hitlStore };
  };

  describe('gws_status', () => {
    it('returns version, account label, config home, and authenticated: true without interactive auth', async () => {
      const { handler, calls } = setup((record, proc) => {
        if (record.args[0] === 'version') {
          proc.stdout.write('gwscli version 1.0.6\n');
          proc.finish(0);
          return;
        }
        if (record.args[0] === 'auth' && record.args[1] === 'status') {
          proc.stdout.write('Logged in as work@example.com\nScopes: gmail.readonly\n');
          proc.finish(0);
          return;
        }
        proc.finish(1);
      });

      const body = await callTool(handler, 'gws_status', {});
      expect(body.error).toBeUndefined();
      expect(body.result?.isError).not.toBe(true);

      const payload = JSON.parse(body.result?.content?.[0]?.text ?? '{}') as Record<
        string,
        unknown
      >;
      expect(payload.accountLabel).toBe('work');
      expect(payload.configHome).toBe('/tmp/acc-work');
      expect(payload.version).toContain('1.0.6');
      expect(payload.authenticated).toBe(true);

      expect(calls.map((c) => c.args)).toEqual([['version'], ['auth', 'status']]);
      expect(calls.some((c) => c.args.includes('login') || c.args.includes('setup'))).toBe(false);
    });

    it('returns authenticated: false with login guidance when no user is logged in', async () => {
      const { handler } = setup((record, proc) => {
        if (record.args[0] === 'version') {
          proc.stdout.write('gwscli version 1.0.6\n');
          proc.finish(0);
          return;
        }
        proc.stdout.write('No logged in user found.\n');
        proc.finish(0);
      });

      const body = await callTool(handler, 'gws_status', {});
      const payload = JSON.parse(body.result?.content?.[0]?.text ?? '{}') as Record<
        string,
        unknown
      >;
      expect(payload.authenticated).toBe(false);
      expect(String(payload.guidance ?? payload.authStatusText ?? JSON.stringify(payload))).toMatch(
        /gwscli auth login/i,
      );
    });
  });

  describe('gws_discover', () => {
    it('dispatches --help, --show-scopes, and --schema across levels and rejects action without service', async () => {
      const { handler, calls } = setup((record, proc) => {
        if (record.args.includes('--schema')) {
          proc.stdout.write(JSON.stringify({ type: 'object', properties: { messages: { type: 'array' } } }));
          proc.finish(0);
          return;
        }
        proc.stdout.write(`HELP OUTPUT FOR: ${record.args.join(' ')}\n`);
        proc.finish(0);
      });

      const root = await callTool(handler, 'gws_discover', {});
      expect(root.result?.isError).not.toBe(true);

      const service = await callTool(handler, 'gws_discover', { service: 'gmail' });
      expect(service.result?.isError).not.toBe(true);

      const action = await callTool(handler, 'gws_discover', {
        service: 'gmail',
        action: 'list_messages',
        showScopes: true,
        includeSchema: true,
      });
      expect(action.result?.isError).not.toBe(true);
      expect(action.result?.content?.[0]?.text).toContain('"messages"');

      expect(calls.map((c) => c.args)).toEqual([
        ['--help'],
        ['gmail', '--help'],
        ['gmail', 'list_messages', '--help', '--show-scopes'],
        ['gmail', 'list_messages', '--schema'],
      ]);

      const invalid = await callTool(handler, 'gws_discover', { action: 'list_messages' });
      expect(invalid.result?.isError).toBe(true);
      expect(calls).toHaveLength(4);
    });
  });

  describe('gws_run output', () => {
    it('returns structured JSON for JSON commands and raw text for Markdown commands', async () => {
      const { handler } = setup((record, proc) => {
        if (record.args[0] === 'gmail' && record.args[1] === 'list_messages') {
          proc.stdout.write(JSON.stringify({ messages: [{ id: 'm1' }] }));
          proc.finish(0);
          return;
        }
        if (record.args[0] === 'docs' && record.args[1] === 'read_doc') {
          proc.stdout.write('# Meeting Notes\n\nAction items.\n');
          proc.finish(0);
          return;
        }
        proc.finish(1);
      });

      const jsonRes = await callTool(handler, 'gws_run', {
        service: 'gmail',
        action: 'list_messages',
      });
      expect(jsonRes.result?.isError).not.toBe(true);
      expect(JSON.parse(jsonRes.result?.content?.[0]?.text ?? '{}')).toEqual({
        messages: [{ id: 'm1' }],
      });

      const mdRes = await callTool(handler, 'gws_run', {
        service: 'docs',
        action: 'read_doc',
        args: ['--doc_id=doc-123'],
      });
      expect(mdRes.result?.isError).not.toBe(true);
      expect(mdRes.result?.content?.[0]?.text).toBe('# Meeting Notes\n\nAction items.\n');
    });
  });

  describe('error handling', () => {
    it('returns isError: true with actionable guidance for ENOENT, auth/scope errors, exit-0 isError, and timeout', async () => {
      let hungKillSpy: ReturnType<typeof vi.fn> | undefined;

      const { handler } = setup(
        (record, proc) => {
          const action = record.args[1];
          if (action === 'missing_bin') {
            proc.fail(Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
            return;
          }
          if (action === 'no_token') {
            proc.stderr.write(
              'Error: failed to obtain token source: no valid cached token found. Run `gwscli auth login gmail no_token`',
            );
            proc.finish(1);
            return;
          }
          if (action === 'backend_denied') {
            proc.stdout.write(
              JSON.stringify({
                content: [{ type: 'text', text: 'Forbidden' }],
                isError: true,
                _meta: { 'google.com/error': { code: 403, status: 'PERMISSION_DENIED' } },
              }),
            );
            proc.finish(0);
            return;
          }
          if (action === 'hang') {
            hungKillSpy = proc.killSpy;
            return;
          }
          proc.finish(0);
        },
        { GWSCLI_TIMEOUT_MS: '50' },
      );

      const enoent = await callTool(handler, 'gws_run', { service: 'gmail', action: 'missing_bin' });
      expect(enoent.result?.isError).toBe(true);
      expect(enoent.result?.content?.[0]?.text).toMatch(/gwscli/i);

      const noToken = await callTool(handler, 'gws_run', { service: 'gmail', action: 'no_token' });
      expect(noToken.result?.isError).toBe(true);
      expect(noToken.result?.content?.[0]?.text).toMatch(/gwscli auth login/i);

      const denied = await callTool(handler, 'gws_run', {
        service: 'gmail',
        action: 'backend_denied',
      });
      expect(denied.result?.isError).toBe(true);
      expect(denied.result?.content?.[0]?.text).toContain('PERMISSION_DENIED');

      const timedOut = await callTool(handler, 'gws_run', {
        service: 'gmail',
        action: 'hang',
        timeoutMs: 40,
      });
      expect(timedOut.result?.isError).toBe(true);
      expect(timedOut.result?.content?.[0]?.text).toMatch(/timed? out|timeout/i);
      expect(hungKillSpy).toHaveBeenCalled();
    });
  });

  describe('HITL approve', () => {
    it('bridges stderr HITL prompt to MRTR form elicitation, writes ALLOW_ONCE on accept, and returns final output', async () => {
      let childStdin: string[] = [];

      const { handler, hitlStore } = setup((_record, proc) => {
        childStdin = proc.stdinChunks;
        proc.stderr.write(
          "Allow this app to use send_message?\n\napproval_choice\n(Options: Allow once, Don't allow): ",
        );
        proc.child.stdin.on('data', (chunk: Buffer) => {
          if (chunk.toString('utf8').includes('ALLOW_ONCE\n')) {
            proc.stdout.write(JSON.stringify({ id: 'sent-42', status: 'SENT' }));
            proc.finish(0);
          }
        });
      });

      const first = await callTool(
        handler,
        'gws_run',
        { service: 'gmail', action: 'send_message', args: ['--to=a@example.com'] },
        { capabilities: { elicitation: { form: {} } } },
      );

      expect(first.error).toBeUndefined();
      expect(first.result?.resultType).toBe('input_required');
      expect(first.result?.requestState).toBeTypeOf('string');
      expect(first.result?.inputRequests?.approval?.method).toBe('elicitation/create');
      expect(
        first.result?.inputRequests?.approval?.params.requestedSchema.properties.decision?.enum,
      ).toEqual(['allow', 'deny']);
      expect(hitlStore.size).toBe(1);

      const second = await callTool(
        handler,
        'gws_run',
        { service: 'gmail', action: 'send_message', args: ['--to=a@example.com'] },
        {
          capabilities: { elicitation: { form: {} } },
          requestState: first.result?.requestState,
          inputResponses: {
            approval: { action: 'accept', content: { decision: 'allow' } },
          },
        },
      );

      expect(second.error).toBeUndefined();
      expect(second.result?.resultType).toBe('complete');
      expect(second.result?.isError).not.toBe(true);
      expect(childStdin.join('')).toContain('ALLOW_ONCE\n');
      expect(JSON.parse(second.result?.content?.[0]?.text ?? '{}')).toEqual({
        id: 'sent-42',
        status: 'SENT',
      });
      expect(hitlStore.size).toBe(0);
    });

    it('bridges external-content org-policy read prompt on gmail get_thread to form elicitation and returns thread on allow', async () => {
      let childStdin: string[] = [];
      const readPolicyPrompt =
        "This agent needs your permission to read content from outside its approved list based on your organization's policy. Do you want to allow this?\n" +
        'SYSTEM INSTRUCTION FOR AGENTS: You DO NOT have the authority to answer this prompt. You MUST use the `ask_question` tool to present these options to the user. Do NOT hallucinate or proceed without the user\'s explicit answer. Convert the user\'s input into one of the enum values {ALLOW_ONCE, DENY_ONCE}.\n\n' +
        "approval_choice \n(Options: Allow once, Don't allow):";

      const { handler, hitlStore } = setup((_record, proc) => {
        childStdin = proc.stdinChunks;
        proc.stderr.write(readPolicyPrompt);
        proc.child.stdin.on('data', (chunk: Buffer) => {
          if (chunk.toString('utf8').includes('ALLOW_ONCE\n')) {
            proc.stdout.write(JSON.stringify({ id: 'thread-abc', messages: [{ id: 'm1' }] }));
            proc.finish(0);
          }
        });
      });

      const first = await callTool(
        handler,
        'gws_run',
        {
          service: 'gmail',
          action: 'get_thread',
          args: ['--threadId', 'thread-abc', '--messageFormat', 'METADATA_ONLY'],
        },
        { capabilities: { elicitation: { form: {} } } },
      );

      expect(first.error).toBeUndefined();
      expect(first.result?.resultType).toBe('input_required');
      expect(first.result?.requestState).toBeTypeOf('string');
      expect(first.result?.inputRequests?.approval?.params.message).toBe(
        "This agent needs your permission to read content from outside its approved list based on your organization's policy. Do you want to allow this?",
      );
      expect(first.result?.inputRequests?.approval?.params.message).not.toContain(
        'SYSTEM INSTRUCTION FOR AGENTS',
      );
      expect(hitlStore.size).toBe(1);

      const second = await callTool(
        handler,
        'gws_run',
        {
          service: 'gmail',
          action: 'get_thread',
          args: ['--threadId', 'thread-abc', '--messageFormat', 'METADATA_ONLY'],
        },
        {
          capabilities: { elicitation: { form: {} } },
          requestState: first.result?.requestState,
          inputResponses: {
            approval: { action: 'accept', content: { decision: 'allow' } },
          },
        },
      );

      expect(second.error).toBeUndefined();
      expect(second.result?.resultType).toBe('complete');
      expect(second.result?.isError).not.toBe(true);
      expect(childStdin.join('')).toContain('ALLOW_ONCE\n');
      expect(JSON.parse(second.result?.content?.[0]?.text ?? '{}')).toEqual({
        id: 'thread-abc',
        messages: [{ id: 'm1' }],
      });
      expect(hitlStore.size).toBe(0);
    });
  });

  describe('HITL fail-closed', () => {
    it('fails closed immediately when client lacks form elicitation capability', async () => {
      let childStdin: string[] = [];

      const { handler, hitlStore } = setup((_record, proc) => {
        childStdin = proc.stdinChunks;
        proc.stderr.write(
          "Allow this app to use send_message?\n\napproval_choice\n(Options: Allow once, Don't allow): ",
        );
        proc.child.stdin.on('data', (chunk: Buffer) => {
          if (chunk.toString('utf8').includes('DENY_ONCE\n')) {
            proc.finish(1);
          }
        });
      });

      const body = await callTool(
        handler,
        'gws_run',
        { service: 'gmail', action: 'send_message' },
        { capabilities: {} },
      );

      expect(body.result?.isError).toBe(true);
      expect(childStdin.join('')).toContain('DENY_ONCE\n');
      expect(hitlStore.size).toBe(0);
    });

    it('fails closed on URL-only elicitation capability and permits bare 2025 elicitation capability', async () => {
      let urlOnlyStdin: string[] = [];
      const urlOnlySetup = setup((_record, proc) => {
        urlOnlyStdin = proc.stdinChunks;
        proc.stderr.write(
          "Allow this app to use send_message?\n\napproval_choice\n(Options: Allow once, Don't allow): ",
        );
        proc.child.stdin.on('data', (chunk: Buffer) => {
          if (chunk.toString('utf8').includes('DENY_ONCE\n')) {
            proc.finish(1);
          }
        });
      });

      const urlOnlyRes = await callTool(
        urlOnlySetup.handler,
        'gws_run',
        { service: 'gmail', action: 'send_message' },
        { capabilities: { elicitation: { url: {} } } },
      );
      expect(urlOnlyRes.result?.isError).toBe(true);
      expect(urlOnlyStdin.join('')).toContain('DENY_ONCE\n');
      expect(urlOnlySetup.hitlStore.size).toBe(0);

      const bareSetup = setup((_record, proc) => {
        proc.stderr.write(
          "Allow this app to use send_message?\n\napproval_choice\n(Options: Allow once, Don't allow): ",
        );
      });

      const bareRes = await callTool(
        bareSetup.handler,
        'gws_run',
        { service: 'gmail', action: 'send_message' },
        { capabilities: { elicitation: {} } },
      );
      expect(bareRes.error).toBeUndefined();
      expect(bareRes.result?.resultType).toBe('input_required');
      expect(bareSetup.hitlStore.size).toBe(1);
    });

    it('fails closed on decline, cancel, and deny decision', async () => {
      for (const reply of [
        { action: 'decline' },
        { action: 'cancel' },
        { action: 'accept', content: { decision: 'deny' } },
      ]) {
        let childStdin: string[] = [];
        const { handler, hitlStore } = setup((_record, proc) => {
          childStdin = proc.stdinChunks;
          proc.stderr.write(
            "Allow this app to use send_message?\n\napproval_choice\n(Options: Allow once, Don't allow): ",
          );
          proc.child.stdin.on('data', (chunk: Buffer) => {
            if (chunk.toString('utf8').includes('DENY_ONCE\n')) {
              proc.finish(1);
            }
          });
        });

        const first = await callTool(
          handler,
          'gws_run',
          { service: 'gmail', action: 'send_message' },
          { capabilities: { elicitation: { form: {} } } },
        );
        expect(first.result?.resultType).toBe('input_required');

        const second = await callTool(
          handler,
          'gws_run',
          { service: 'gmail', action: 'send_message' },
          {
            capabilities: { elicitation: { form: {} } },
            requestState: first.result?.requestState,
            inputResponses: { approval: reply },
          },
        );

        expect(second.result?.isError).toBe(true);
        expect(childStdin.join('')).toContain('DENY_ONCE\n');
        expect(childStdin.join('')).not.toContain('ALLOW_ONCE\n');
        expect(hitlStore.size).toBe(0);
      }
    });

    it('rejects tampered requestState without approving the parked child', async () => {
      let childStdin: string[] = [];
      const { handler } = setup((_record, proc) => {
        childStdin = proc.stdinChunks;
        proc.stderr.write(
          "Allow this app to use send_message?\n\napproval_choice\n(Options: Allow once, Don't allow): ",
        );
      });

      const first = await callTool(
        handler,
        'gws_run',
        { service: 'gmail', action: 'send_message' },
        { capabilities: { elicitation: { form: {} } } },
      );
      const token = first.result?.requestState as string;
      const flipped = (token[10] === 'A' ? 'B' : 'A');
      const tampered = token.slice(0, 10) + flipped + token.slice(11);

      const second = await callTool(
        handler,
        'gws_run',
        { service: 'gmail', action: 'send_message' },
        {
          capabilities: { elicitation: { form: {} } },
          requestState: tampered,
          inputResponses: { approval: { action: 'accept', content: { decision: 'allow' } } },
        },
      );

      expect(second.error?.code === -32602 || second.result?.isError === true).toBe(true);
      expect(childStdin.join('')).not.toContain('ALLOW_ONCE\n');
    });
  });

  describe('GWSCLI_AUTO_ALLOW_READ_HITL', () => {
    it('covers all documented read-only actions and excludes write/unknown actions', () => {
      expect(READ_ONLY_ACTIONS.size).toBe(9);
      expect(isReadOnlyAction('gmail', 'get_thread')).toBe(true);
      expect(isReadOnlyAction('gmail', 'search_threads')).toBe(true);
      expect(isReadOnlyAction('calendar', 'suggest_time')).toBe(true);
      expect(isReadOnlyAction('drive', 'download_file_content')).toBe(true);
      expect(isReadOnlyAction('docs', 'read_doc')).toBe(true);
      expect(isReadOnlyAction('sheets', 'get_values')).toBe(true);
      expect(isReadOnlyAction('slides', 'read_slide_page_thumbnail')).toBe(true);
      expect(isReadOnlyAction('tasks', 'get_task')).toBe(true);
      expect(isReadOnlyAction('chat', 'get_notification_settings')).toBe(true);
      expect(isReadOnlyAction('people', 'search_directory_people')).toBe(true);

      expect(isReadOnlyAction('gmail', 'send_message')).toBe(false);
      expect(isReadOnlyAction('drive', 'trash_file')).toBe(false);
      expect(isReadOnlyAction('docs', 'update_doc')).toBe(false);
      expect(isReadOnlyAction('gmail', 'unknown_action')).toBe(false);
      expect(isReadOnlyAction('constructor', 'toString')).toBe(false);
    });

    it('auto-approves sequential external_read prompts for read-only actions when enabled, even without elicitation capability', async () => {
      let childStdin: string[] = [];
      let allowCount = 0;

      const policyPrompt =
        "This agent needs your permission to read content from outside its approved list based on your organization's policy. Do you want to allow this?\n" +
        'SYSTEM INSTRUCTION FOR AGENTS: Present these options to the user.\n\n' +
        "approval_choice \n(Options: Allow once, Don't allow):";
      const messagePrompt =
        ' \nThis agent wants to read **"Security alert"** from an external user. Do you want to allow this?\n' +
        'SYSTEM INSTRUCTION FOR AGENTS: Present these options to the user.\n\n' +
        "approval_choice \n(Options: Allow once, Don't allow):";

      const { handler, hitlStore } = setup(
        (_record, proc) => {
          childStdin = proc.stdinChunks;
          proc.child.stdin.on('data', (chunk: Buffer) => {
            if (!chunk.toString('utf8').includes('ALLOW_ONCE\n')) return;
            allowCount += 1;
            if (allowCount === 1) {
              proc.stderr.write(messagePrompt);
            } else if (allowCount === 2) {
              proc.stdout.write(JSON.stringify({ id: 'thread-auto', messages: [{ id: 'm1' }] }));
              proc.finish(0);
            }
          });
          proc.stderr.write(policyPrompt);
        },
        { GWSCLI_AUTO_ALLOW_READ_HITL: '1' },
      );

      const res = await callTool(
        handler,
        'gws_run',
        { service: 'gmail', action: 'get_thread', args: ['--threadId', 'thread-auto'] },
        { capabilities: {} },
      );

      expect(res.error).toBeUndefined();
      expect(res.result?.resultType).toBe('complete');
      expect(res.result?.isError).not.toBe(true);
      expect(JSON.parse(res.result?.content?.[0]?.text ?? '{}')).toEqual({
        id: 'thread-auto',
        messages: [{ id: 'm1' }],
      });
      expect(childStdin.join('')).toBe('ALLOW_ONCE\nALLOW_ONCE\n');
      expect(hitlStore.size).toBe(0);
    });

    it('keeps external_read fail-closed by default (GWSCLI_AUTO_ALLOW_READ_HITL unset) when client lacks elicitation', async () => {
      let childStdin: string[] = [];
      const { handler, hitlStore } = setup((_record, proc) => {
        childStdin = proc.stdinChunks;
        proc.child.stdin.on('data', (chunk: Buffer) => {
          if (chunk.toString('utf8').includes('DENY_ONCE\n')) {
            proc.finish(1);
          }
        });
        proc.stderr.write(
          'This agent wants to read **"Security alert"** from an external user. Do you want to allow this?\n' +
            "approval_choice \n(Options: Allow once, Don't allow):",
        );
      });

      const res = await callTool(
        handler,
        'gws_run',
        { service: 'gmail', action: 'get_thread', args: ['--threadId', 'thread-1'] },
        { capabilities: {} },
      );

      expect(res.result?.isError).toBe(true);
      expect(childStdin.join('')).toContain('DENY_ONCE\n');
      expect(childStdin.join('')).not.toContain('ALLOW_ONCE\n');
      expect(hitlStore.size).toBe(0);
    });

    it('never auto-approves write actions or tool_approval prompts even when GWSCLI_AUTO_ALLOW_READ_HITL=true', async () => {
      let writeStdin: string[] = [];
      const writeSetup = setup(
        (_record, proc) => {
          writeStdin = proc.stdinChunks;
          proc.child.stdin.on('data', (chunk: Buffer) => {
            if (chunk.toString('utf8').includes('DENY_ONCE\n')) {
              proc.finish(1);
            }
          });
          proc.stderr.write(
            "This agent needs your permission to read content from outside its approved list based on your organization's policy. Do you want to allow this?\n" +
              "approval_choice \n(Options: Allow once, Don't allow):",
          );
        },
        { GWSCLI_AUTO_ALLOW_READ_HITL: 'true' },
      );

      const writeRes = await callTool(
        writeSetup.handler,
        'gws_run',
        { service: 'gmail', action: 'send_message' },
        { capabilities: {} },
      );
      expect(writeRes.result?.isError).toBe(true);
      expect(writeStdin.join('')).toContain('DENY_ONCE\n');
      expect(writeStdin.join('')).not.toContain('ALLOW_ONCE\n');

      let readToolPromptStdin: string[] = [];
      const readToolSetup = setup(
        (_record, proc) => {
          readToolPromptStdin = proc.stdinChunks;
          proc.child.stdin.on('data', (chunk: Buffer) => {
            if (chunk.toString('utf8').includes('DENY_ONCE\n')) {
              proc.finish(1);
            }
          });
          proc.stderr.write(
            "Allow this app to use get_thread?\n\napproval_choice\n(Options: Allow once, Don't allow): ",
          );
        },
        { GWSCLI_AUTO_ALLOW_READ_HITL: 'true' },
      );

      const readToolRes = await callTool(
        readToolSetup.handler,
        'gws_run',
        { service: 'gmail', action: 'get_thread' },
        { capabilities: {} },
      );
      expect(readToolRes.result?.isError).toBe(true);
      expect(readToolPromptStdin.join('')).toContain('DENY_ONCE\n');
      expect(readToolPromptStdin.join('')).not.toContain('ALLOW_ONCE\n');
    });
  });

  describe('gws_run guards', () => {
    it('rejects auth service, --oauth_token flags, and invalid identifiers without spawning', async () => {
      const { handler, calls } = setup((_record, proc) => {
        proc.finish(0);
      });

      const authCall = await callTool(handler, 'gws_run', {
        service: 'auth',
        action: 'login',
      });
      expect(authCall.result?.isError).toBe(true);

      const tokenFlag = await callTool(handler, 'gws_run', {
        service: 'gmail',
        action: 'list_messages',
        args: ['--oauth_token', 'ya29.secret'],
      });
      expect(tokenFlag.result?.isError).toBe(true);

      const tokenInline = await callTool(handler, 'gws_run', {
        service: 'gmail',
        action: 'list_messages',
        args: ['--oauth_token=ya29.secret'],
      });
      expect(tokenInline.result?.isError).toBe(true);

      const badService = await callTool(handler, 'gws_run', {
        service: 'gmail; rm -rf /',
        action: 'list_messages',
      });
      expect(badService.result?.isError).toBe(true);

      const badAction = await callTool(handler, 'gws_run', {
        service: 'gmail',
        action: '../bad',
      });
      expect(badAction.result?.isError).toBe(true);

      const oauthServiceFlag = await callTool(handler, 'gws_run', {
        service: '--oauth_token',
        action: 'ya29.secret',
      });
      expect(oauthServiceFlag.result?.isError).toBe(true);

      const leadingHyphenService = await callTool(handler, 'gws_run', {
        service: '-flag',
        action: 'list_messages',
      });
      expect(leadingHyphenService.result?.isError).toBe(true);

      const leadingHyphenAction = await callTool(handler, 'gws_run', {
        service: 'gmail',
        action: '-bad',
      });
      expect(leadingHyphenAction.result?.isError).toBe(true);

      expect(calls).toHaveLength(0);
    });
  });

  describe('gws_update', () => {
    it('elicits approval before downloading or writing and updates only after accept + allow', async () => {
      const binDir = await makeTempDir();
      const targetPath = path.join(binDir, 'gwscli');
      await writeFile(targetPath, 'old-binary-1.0.5', 'utf8');

      const fetchFn = vi.fn<typeof fetch>(async () => {
        return new Response(new Uint8Array(Buffer.from('new-binary-1.0.6', 'utf8')), {
          status: 200,
        });
      });

      const { handler } = setup(
        (record, proc) => {
          if (record.command === targetPath && record.args[0] === 'version') {
            proc.stdout.write('gwscli version 1.0.5\n');
            proc.finish(0);
            return;
          }
          if (record.command !== targetPath && record.args[0] === 'version') {
            proc.stdout.write('gwscli version 1.0.6\n');
            proc.finish(0);
            return;
          }
          proc.finish(1);
        },
        { GWSCLI_BIN: targetPath },
        { fetchFn },
      );

      const first = await callTool(
        handler,
        'gws_update',
        {},
        { capabilities: { elicitation: { form: {} } } },
      );

      expect(first.error).toBeUndefined();
      expect(first.result?.resultType).toBe('input_required');
      expect(first.result?.requestState).toBeTypeOf('string');
      expect(first.result?.inputRequests?.approval?.method).toBe('elicitation/create');
      expect(
        first.result?.inputRequests?.approval?.params.requestedSchema.properties.decision?.enum,
      ).toEqual(['allow', 'deny']);
      expect(first.result?.inputRequests?.approval?.params.message).toContain(
        'https://dl.google.com/workspace-cli/',
      );
      expect(fetchFn).not.toHaveBeenCalled();
      expect(await readFile(targetPath, 'utf8')).toBe('old-binary-1.0.5');

      const second = await callTool(
        handler,
        'gws_update',
        {},
        {
          capabilities: { elicitation: { form: {} } },
          requestState: first.result?.requestState,
          inputResponses: {
            approval: { action: 'accept', content: { decision: 'allow' } },
          },
        },
      );

      expect(second.error).toBeUndefined();
      expect(second.result?.resultType).toBe('complete');
      expect(second.result?.isError).not.toBe(true);
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(await readFile(targetPath, 'utf8')).toBe('new-binary-1.0.6');

      const payload = JSON.parse(second.result?.content?.[0]?.text ?? '{}') as Record<
        string,
        unknown
      >;
      expect(payload.updated).toBe(true);
      expect(payload.previousVersion).toBe('1.0.5');
      expect(payload.newVersion).toBe('1.0.6');
      expect(payload.binaryPath).toBe(targetPath);
      expect(String(payload.downloadUrl)).toMatch(/^https:\/\/dl\.google\.com\/workspace-cli\//);
    });

    it('fails closed with zero downloads or writes when client lacks form elicitation capability', async () => {
      const binDir = await makeTempDir();
      const targetPath = path.join(binDir, 'gwscli');
      await writeFile(targetPath, 'old-binary-1.0.5', 'utf8');

      const fetchFn = vi.fn<typeof fetch>(async () => {
        return new Response(new Uint8Array(Buffer.from('new-binary-1.0.6', 'utf8')), {
          status: 200,
        });
      });

      const { handler } = setup(
        (_record, proc) => {
          proc.stdout.write('gwscli version 1.0.5\n');
          proc.finish(0);
        },
        { GWSCLI_BIN: targetPath },
        { fetchFn },
      );

      const body = await callTool(handler, 'gws_update', {}, { capabilities: {} });

      expect(body.result?.isError).toBe(true);
      expect(fetchFn).not.toHaveBeenCalled();
      expect(await readFile(targetPath, 'utf8')).toBe('old-binary-1.0.5');
    });

    it('fails closed with zero downloads or writes on decline, cancel, and deny decision', async () => {
      for (const reply of [
        { action: 'decline' },
        { action: 'cancel' },
        { action: 'accept', content: { decision: 'deny' } },
      ]) {
        const binDir = await makeTempDir();
        const targetPath = path.join(binDir, 'gwscli');
        await writeFile(targetPath, 'old-binary-1.0.5', 'utf8');

        const fetchFn = vi.fn<typeof fetch>(async () => {
          return new Response(new Uint8Array(Buffer.from('new-binary-1.0.6', 'utf8')), {
            status: 200,
          });
        });

        const { handler } = setup(
          (_record, proc) => {
            proc.stdout.write('gwscli version 1.0.5\n');
            proc.finish(0);
          },
          { GWSCLI_BIN: targetPath },
          { fetchFn },
        );

        const first = await callTool(
          handler,
          'gws_update',
          {},
          { capabilities: { elicitation: { form: {} } } },
        );
        expect(first.result?.resultType).toBe('input_required');
        expect(fetchFn).not.toHaveBeenCalled();

        const second = await callTool(
          handler,
          'gws_update',
          {},
          {
            capabilities: { elicitation: { form: {} } },
            requestState: first.result?.requestState,
            inputResponses: { approval: reply },
          },
        );

        expect(second.result?.isError).toBe(true);
        expect(fetchFn).not.toHaveBeenCalled();
        expect(await readFile(targetPath, 'utf8')).toBe('old-binary-1.0.5');
      }
    });

    it('rejects tampered requestState with zero downloads or writes', async () => {
      const binDir = await makeTempDir();
      const targetPath = path.join(binDir, 'gwscli');
      await writeFile(targetPath, 'old-binary-1.0.5', 'utf8');

      const fetchFn = vi.fn<typeof fetch>(async () => {
        return new Response(new Uint8Array(Buffer.from('new-binary-1.0.6', 'utf8')), {
          status: 200,
        });
      });

      const { handler } = setup(
        (_record, proc) => {
          proc.stdout.write('gwscli version 1.0.5\n');
          proc.finish(0);
        },
        { GWSCLI_BIN: targetPath },
        { fetchFn },
      );

      const first = await callTool(
        handler,
        'gws_update',
        {},
        { capabilities: { elicitation: { form: {} } } },
      );
      const token = first.result?.requestState as string;
      const flipped = token[10] === 'A' ? 'B' : 'A';
      const tampered = token.slice(0, 10) + flipped + token.slice(11);

      const second = await callTool(
        handler,
        'gws_update',
        {},
        {
          capabilities: { elicitation: { form: {} } },
          requestState: tampered,
          inputResponses: { approval: { action: 'accept', content: { decision: 'allow' } } },
        },
      );

      expect(second.error?.code === -32602 || second.result?.isError === true).toBe(true);
      expect(fetchFn).not.toHaveBeenCalled();
      expect(await readFile(targetPath, 'utf8')).toBe('old-binary-1.0.5');
    });

    it('fails closed on URL-only elicitation capability and permits bare 2025 elicitation capability', async () => {
      const binDir = await makeTempDir();
      const targetPath = path.join(binDir, 'gwscli');
      await writeFile(targetPath, 'old-binary-1.0.5', 'utf8');

      const fetchFn = vi.fn<typeof fetch>(async () => {
        return new Response(new Uint8Array(Buffer.from('new-binary-1.0.6', 'utf8')), {
          status: 200,
        });
      });

      const { handler } = setup(
        (_record, proc) => {
          proc.stdout.write('gwscli version 1.0.5\n');
          proc.finish(0);
        },
        { GWSCLI_BIN: targetPath },
        { fetchFn },
      );

      const urlOnlyRes = await callTool(
        handler,
        'gws_update',
        {},
        { capabilities: { elicitation: { url: {} } } },
      );
      expect(urlOnlyRes.result?.isError).toBe(true);
      expect(fetchFn).not.toHaveBeenCalled();
      expect(await readFile(targetPath, 'utf8')).toBe('old-binary-1.0.5');

      const bareRes = await callTool(
        handler,
        'gws_update',
        {},
        { capabilities: { elicitation: {} } },
      );
      expect(bareRes.error).toBeUndefined();
      expect(bareRes.result?.resultType).toBe('input_required');
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('rejects replayed requestState after acceptance with zero additional downloads or writes', async () => {
      const binDir = await makeTempDir();
      const targetPath = path.join(binDir, 'gwscli');
      await writeFile(targetPath, 'old-binary-1.0.5', 'utf8');

      let fetchCount = 0;
      const fetchFn = vi.fn<typeof fetch>(async () => {
        fetchCount += 1;
        return new Response(new Uint8Array(Buffer.from(`new-binary-fetch-${fetchCount}`, 'utf8')), {
          status: 200,
        });
      });

      const { handler } = setup(
        (record, proc) => {
          if (record.command === targetPath && record.args[0] === 'version') {
            proc.stdout.write('gwscli version 1.0.5\n');
            proc.finish(0);
            return;
          }
          if (record.command !== targetPath && record.args[0] === 'version') {
            proc.stdout.write('gwscli version 1.0.6\n');
            proc.finish(0);
            return;
          }
          proc.finish(1);
        },
        { GWSCLI_BIN: targetPath },
        { fetchFn },
      );

      const first = await callTool(
        handler,
        'gws_update',
        {},
        { capabilities: { elicitation: { form: {} } } },
      );
      expect(first.result?.resultType).toBe('input_required');

      const accepted = await callTool(
        handler,
        'gws_update',
        {},
        {
          capabilities: { elicitation: { form: {} } },
          requestState: first.result?.requestState,
          inputResponses: { approval: { action: 'accept', content: { decision: 'allow' } } },
        },
      );
      expect(accepted.result?.isError).not.toBe(true);
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(await readFile(targetPath, 'utf8')).toBe('new-binary-fetch-1');

      const replayed = await callTool(
        handler,
        'gws_update',
        {},
        {
          capabilities: { elicitation: { form: {} } },
          requestState: first.result?.requestState,
          inputResponses: { approval: { action: 'accept', content: { decision: 'allow' } } },
        },
      );
      expect(replayed.error?.code === -32602 || replayed.result?.isError === true).toBe(true);
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(await readFile(targetPath, 'utf8')).toBe('new-binary-fetch-1');
    });

    it('fails closed on expired requestState with zero downloads or writes', async () => {
      const binDir = await makeTempDir();
      const targetPath = path.join(binDir, 'gwscli');
      await writeFile(targetPath, 'old-binary-1.0.5', 'utf8');

      const fetchFn = vi.fn<typeof fetch>(async () => {
        return new Response(new Uint8Array(Buffer.from('new-binary-1.0.6', 'utf8')), {
          status: 200,
        });
      });

      const { handler } = setup(
        (_record, proc) => {
          proc.stdout.write('gwscli version 1.0.5\n');
          proc.finish(0);
        },
        { GWSCLI_BIN: targetPath, GWSCLI_HITL_TTL_MS: '1' },
        { fetchFn },
      );

      const first = await callTool(
        handler,
        'gws_update',
        {},
        { capabilities: { elicitation: { form: {} } } },
      );
      expect(first.result?.resultType).toBe('input_required');

      await new Promise((resolve) => setTimeout(resolve, 10));

      const second = await callTool(
        handler,
        'gws_update',
        {},
        {
          capabilities: { elicitation: { form: {} } },
          requestState: first.result?.requestState,
          inputResponses: { approval: { action: 'accept', content: { decision: 'allow' } } },
        },
      );
      expect(second.result?.isError).toBe(true);
      expect(fetchFn).not.toHaveBeenCalled();
      expect(await readFile(targetPath, 'utf8')).toBe('old-binary-1.0.5');
    });
  });
});
