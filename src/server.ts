import { randomBytes, randomUUID } from 'node:crypto';
import {
  acceptedContent,
  createRequestStateCodec,
  inputRequired,
  McpServer,
  type CallToolResult,
} from '@modelcontextprotocol/server';
import { z } from 'zod';
import { resolveGwscliBinary, type GwscliConfig } from './config.js';
import { parseGwscliOutput } from './output.js';
import {
  GwscliRunner,
  PendingHitlStore,
  type ProcessSpawner,
  type RunResult,
} from './runner.js';
import { resolveInstallTarget, resolvePlatformAsset, updateGwscli } from './updater.js';

export const SERVER_NAME = 'gwscli-mcp';
export const SERVER_VERSION = '0.1.0';

export const READ_ONLY_ACTIONS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [
    'gmail',
    new Set([
      'search_threads',
      'get_thread',
      'get_message',
      'list_drafts',
      'get_draft',
      'list_labels',
      'list_filters',
    ]),
  ],
  [
    'calendar',
    new Set(['list_calendars', 'list_events', 'get_event', 'search_events', 'suggest_time']),
  ],
  [
    'drive',
    new Set([
      'search_files',
      'list_recent_files',
      'list_shared_drives',
      'get_file_metadata',
      'get_file_permissions',
      'get_shared_drive_metadata',
      'list_file_revisions',
      'read_file_content',
      'download_file_content',
    ]),
  ],
  ['docs', new Set(['read_doc'])],
  ['sheets', new Set(['get_spreadsheet', 'get_values'])],
  ['slides', new Set(['read_presentation', 'read_slide_page', 'read_slide_page_thumbnail'])],
  ['tasks', new Set(['list_task_lists', 'list_tasks', 'get_task'])],
  [
    'chat',
    new Set([
      'search_conversations',
      'search_messages',
      'list_messages',
      'list_memberships',
      'get_notification_settings',
    ]),
  ],
  ['people', new Set(['get_user_profile', 'search_contacts', 'search_directory_people'])],
]);

export const isReadOnlyAction = (service: string, action: string): boolean =>
  READ_ONLY_ACTIONS.get(service)?.has(action) ?? false;

const PERSONAL_AUTH_OVERVIEW_URL =
  'https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=desktop&isAgent=true';

const IDENTIFIER_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const OAUTH_TOKEN_FLAG_PATTERN = /^--?oauth_token(?:=|$)/;

const DEFAULT_REQUEST_STATE_KEY = randomBytes(32).toString('base64url');

const APPROVAL_RESPONSE_SCHEMA = z.object({
  decision: z.enum(['allow', 'deny']),
});

const APPROVAL_REQUESTED_SCHEMA = {
  type: 'object' as const,
  properties: {
    decision: {
      type: 'string' as const,
      enum: ['allow', 'deny'],
      description: 'Choose "allow" to approve once or "deny" to reject.',
    },
  },
  required: ['decision'],
};

type RequestStatePayload =
  | {
      readonly kind: 'hitl';
      readonly sessionId: string;
      readonly toolName: string;
    }
  | {
      readonly kind: 'update';
      readonly nonce: string;
      readonly downloadUrl: string;
      readonly targetPath: string;
      readonly expiresAt: number;
    };

export interface CreateServerOptions {
  readonly config: GwscliConfig;
  readonly spawner?: ProcessSpawner;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly hitlStore?: PendingHitlStore;
  readonly fetchFn?: typeof fetch;
  readonly requestStateKey?: string;
  readonly platform?: NodeJS.Platform | string;
  readonly arch?: NodeJS.Architecture | string;
  readonly homeDir?: string;
}

// Tracks consumed update nonces across per-request server instances to prevent token replay.
const consumedUpdateNonces = new Map<string, number>();

const pruneConsumedUpdateNonces = (now: number): void => {
  for (const [nonce, expiresAt] of consumedUpdateNonces.entries()) {
    if (expiresAt <= now) {
      consumedUpdateNonces.delete(nonce);
    }
  }
};

const toolText = (text: string): CallToolResult => ({
  content: [{ type: 'text', text }],
});

const toolError = (message: string): CallToolResult => ({
  isError: true,
  content: [{ type: 'text', text: message }],
});

const isValidIdentifier = (value: string): boolean => IDENTIFIER_PATTERN.test(value);

const hasOauthTokenFlag = (args: readonly string[]): boolean =>
  args.some((arg) => OAUTH_TOKEN_FLAG_PATTERN.test(arg));

const supportsFormElicitation = (server: McpServer): boolean => {
  const elicitation = server.server.getClientCapabilities()?.elicitation;
  return elicitation !== undefined && (elicitation.form !== undefined || elicitation.url === undefined);
};

const buildServerInstructions = (config: GwscliConfig): string => {
  const accountScope = config.accountLabel
    ? `This MCP server is dedicated to the "${config.accountLabel}" Google Workspace account.`
    : 'This MCP server is dedicated to a single Google Workspace account.';
  return [
    accountScope,
    'Use gws_status to inspect gwscli version and authentication status.',
    'Use gws_discover to inspect services, actions, flags, required OAuth scopes, and output schemas.',
    'Use gws_run to execute Google Workspace CLI actions; sensitive writes require interactive user approval.',
    'Use gws_update to install or update the local gwscli binary after explicit user approval.',
  ].join(' ');
};

const buildAuthGuidance = (configHome: string | undefined, binaryMissing: boolean): string => {
  const envPrefix = configHome !== undefined ? `XDG_CONFIG_HOME="${configHome}" ` : '';
  const steps: string[] = [];

  if (binaryMissing) {
    steps.push('gwscli binary is missing. Run gws_update to install it, or install gwscli manually.');
  }

  steps.push(
    `1. Configure a Personal Mode OAuth client in Google Cloud Console: ${PERSONAL_AUTH_OVERVIEW_URL}`,
    `2. Run setup in your terminal: ${envPrefix}gwscli auth setup`,
    `3. Authenticate with least-privilege scopes: ${envPrefix}gwscli auth login --bundle=readonly`,
  );

  return steps.join('\n');
};

const formatRunResult = (result: RunResult): CallToolResult => {
  if (result.kind === 'error') {
    return toolError(result.message);
  }
  if (result.kind === 'hitl_required') {
    return toolError(`Unexpected Human-in-the-Loop prompt for "${result.prompt.toolName}".`);
  }

  const parsed = parseGwscliOutput(result.stdout, result.stderr, result.exitCode);
  if (parsed.isError) {
    return toolError(parsed.text);
  }
  return toolText(parsed.text);
};

export const createServer = (options: CreateServerOptions): McpServer => {
  const { config } = options;
  const baseEnv = options.baseEnv ?? process.env;
  const hitlStore = options.hitlStore ?? new PendingHitlStore();
  const runner = new GwscliRunner({
    config,
    baseEnv,
    hitlStore,
    ...(options.spawner !== undefined ? { spawner: options.spawner } : {}),
  });

  const codec = createRequestStateCodec<RequestStatePayload>({
    key: options.requestStateKey ?? DEFAULT_REQUEST_STATE_KEY,
  });

  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      capabilities: { tools: {} },
      instructions: buildServerInstructions(config),
      requestState: { verify: codec.verify },
    },
  );

  server.registerTool(
    'gws_status',
    {
      title: 'Google Workspace CLI Status',
      description:
        'Check gwscli binary version, configured account label, config directory, and authentication status without triggering interactive login.',
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const binaryPath = resolveGwscliBinary(config, baseEnv);
      const versionResult = await runner.run(['version']);

      if (versionResult.kind === 'error' && versionResult.code === 'ENOENT') {
        const payload = {
          accountLabel: config.accountLabel ?? null,
          configHome: config.configHome ?? null,
          binaryPath,
          version: null,
          authenticated: false,
          authStatusText: versionResult.message,
          guidance: buildAuthGuidance(config.configHome, true),
        };
        return toolText(JSON.stringify(payload));
      }

      const version =
        versionResult.kind === 'completed' && versionResult.exitCode === 0
          ? versionResult.stdout.trim() || null
          : null;

      const authResult = await runner.run(['auth', 'status']);
      let authenticated = false;
      let authStatusText = '';
      let binaryMissing = false;

      if (authResult.kind === 'error') {
        binaryMissing = authResult.code === 'ENOENT';
        authStatusText = authResult.message;
      } else if (authResult.kind === 'completed') {
        authStatusText = [authResult.stdout.trim(), authResult.stderr.trim()]
          .filter((part) => part.length > 0)
          .join('\n');
        const unauthenticatedPattern =
          /no logged in user found|no valid cached token found|not logged in|\bunauthenticated\b/i;
        authenticated =
          authResult.exitCode === 0 &&
          authStatusText.length > 0 &&
          !unauthenticatedPattern.test(authStatusText);
      }

      const payload = {
        accountLabel: config.accountLabel ?? null,
        configHome: config.configHome ?? null,
        binaryPath,
        version,
        authenticated,
        authStatusText,
        ...(authenticated ? {} : { guidance: buildAuthGuidance(config.configHome, binaryMissing) }),
      };

      return toolText(JSON.stringify(payload));
    },
  );

  server.registerTool(
    'gws_discover',
    {
      title: 'Discover Google Workspace CLI Commands',
      description:
        'Dynamically inspect available gwscli services, actions, flags, required OAuth scopes, and output schemas without executing actions.',
      inputSchema: z.object({
        service: z.string().optional(),
        action: z.string().optional(),
        includeSchema: z.boolean().optional(),
        showScopes: z.boolean().optional(),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ service, action, includeSchema, showScopes }) => {
      if (action !== undefined && service === undefined) {
        return toolError('Invalid parameters: "action" requires "service" to be specified.');
      }
      if (service !== undefined && !isValidIdentifier(service)) {
        return toolError(`Invalid service identifier: "${service}".`);
      }
      if (action !== undefined && !isValidIdentifier(action)) {
        return toolError(`Invalid action identifier: "${action}".`);
      }

      const helpArgs: string[] = [];
      if (service !== undefined) {
        helpArgs.push(service);
      }
      if (action !== undefined) {
        helpArgs.push(action);
      }
      helpArgs.push('--help');
      if (showScopes === true) {
        helpArgs.push('--show-scopes');
      }

      const helpResult = await runner.run(helpArgs);
      if (helpResult.kind !== 'completed') {
        return formatRunResult(helpResult);
      }
      const parsedHelp = parseGwscliOutput(helpResult.stdout, helpResult.stderr, helpResult.exitCode);
      if (parsedHelp.isError) {
        return toolError(parsedHelp.text);
      }

      if (includeSchema === true && service !== undefined && action !== undefined) {
        const schemaResult = await runner.run([service, action, '--schema']);
        if (schemaResult.kind !== 'completed') {
          return formatRunResult(schemaResult);
        }
        const parsedSchema = parseGwscliOutput(
          schemaResult.stdout,
          schemaResult.stderr,
          schemaResult.exitCode,
        );
        if (parsedSchema.isError) {
          return toolError(parsedSchema.text);
        }

        return toolText(
          JSON.stringify({
            service,
            action,
            help: parsedHelp.text,
            schema: parsedSchema.data ?? parsedSchema.text,
          }),
        );
      }

      return toolText(parsedHelp.text);
    },
  );

  server.registerTool(
    'gws_run',
    {
      title: 'Run Google Workspace CLI Action',
      description:
        'Execute a gwscli service action for this account. Bridges Human-in-the-Loop prompts to MCP form elicitation and fails closed when unapproved.',
      inputSchema: z.object({
        service: z.string(),
        action: z.string(),
        args: z.array(z.string()).optional(),
        timeoutMs: z.number().int().positive().optional(),
      }),
      annotations: {
        readOnlyHint: false,
        openWorldHint: true,
      },
    },
    async ({ service, action, args, timeoutMs }, ctx) => {
      const state = ctx.mcpReq.requestState<RequestStatePayload>();
      if (state !== undefined) {
        if (state.kind !== 'hitl') {
          return toolError('Invalid approval state for gws_run.');
        }
        const accepted = acceptedContent(
          ctx.mcpReq.inputResponses,
          'approval',
          APPROVAL_RESPONSE_SCHEMA,
        );
        const decision: 'allow' | 'deny' = accepted?.decision === 'allow' ? 'allow' : 'deny';
        const resumed = await runner.resumeHitl(state.sessionId, decision);
        return formatRunResult(resumed);
      }

      if (!isValidIdentifier(service)) {
        return toolError(`Invalid service identifier: "${service}".`);
      }
      if (!isValidIdentifier(action)) {
        return toolError(`Invalid action identifier: "${action}".`);
      }
      if (service === 'auth') {
        return toolError(
          'Interactive "auth" commands are blocked in gws_run. Run `gwscli auth setup` or `gwscli auth login` in your terminal instead.',
        );
      }
      if (args !== undefined && hasOauthTokenFlag(args)) {
        return toolError('Passing --oauth_token in tool arguments is not permitted.');
      }

      const canElicit = supportsFormElicitation(server);
      const cliArgs = [service, action, ...(args ?? [])];
      const result = await runner.run(cliArgs, {
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        allowHitl: canElicit,
        autoAllowExternalReadHitl: config.autoAllowReadHitl && isReadOnlyAction(service, action),
      });

      if (result.kind === 'hitl_required') {
        const requestState = await codec.mint({
          kind: 'hitl',
          sessionId: result.sessionId,
          toolName: result.prompt.toolName,
        });

        return inputRequired({
          inputRequests: {
            approval: inputRequired.elicit({
              message: result.prompt.promptText,
              requestedSchema: APPROVAL_REQUESTED_SCHEMA,
            }),
          },
          requestState,
        });
      }

      return formatRunResult(result);
    },
  );

  server.registerTool(
    'gws_update',
    {
      title: 'Install or Update gwscli Binary',
      description:
        'Download and atomically install or update the official prebuilt gwscli binary after explicit user approval via form elicitation.',
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (_args, ctx) => {
      const state = ctx.mcpReq.requestState<RequestStatePayload>();
      if (state !== undefined) {
        if (state.kind !== 'update') {
          return toolError('Invalid approval state for gws_update.');
        }

        const now = Date.now();
        pruneConsumedUpdateNonces(now);

        if (now > state.expiresAt) {
          return toolError('gws_update approval request has expired. Please retry.');
        }
        if (consumedUpdateNonces.has(state.nonce)) {
          return toolError('gws_update approval request has already been used.');
        }
        consumedUpdateNonces.set(state.nonce, state.expiresAt);

        const accepted = acceptedContent(
          ctx.mcpReq.inputResponses,
          'approval',
          APPROVAL_RESPONSE_SCHEMA,
        );
        if (accepted?.decision !== 'allow') {
          return toolError(
            'gwscli binary update was declined or cancelled. No binary was downloaded or modified.',
          );
        }

        try {
          const updateResult = await updateGwscli({
            config,
            baseEnv,
            ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
            ...(options.spawner !== undefined ? { spawner: options.spawner } : {}),
            ...(options.platform !== undefined ? { platform: options.platform } : {}),
            ...(options.arch !== undefined ? { arch: options.arch } : {}),
            ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
          });
          return toolText(JSON.stringify(updateResult));
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return toolError(`gwscli update failed: ${message}`);
        }
      }

      if (!supportsFormElicitation(server)) {
        return toolError(
          'Cannot run gws_update because this MCP client does not support form elicitation. Install or update gwscli manually in your terminal.',
        );
      }

      let downloadUrl: string;
      let targetPath: string;
      try {
        const asset = resolvePlatformAsset(options.platform, options.arch);
        downloadUrl = asset.downloadUrl;
        targetPath = resolveInstallTarget(config, options.platform, options.homeDir);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return toolError(message);
      }

      const requestState = await codec.mint({
        kind: 'update',
        nonce: randomUUID(),
        downloadUrl,
        targetPath,
        expiresAt: Date.now() + config.hitlTtlMs,
      });

      return inputRequired({
        inputRequests: {
          approval: inputRequired.elicit({
            message: `Approve downloading and installing/updating gwscli from ${downloadUrl} to ${targetPath}?`,
            requestedSchema: APPROVAL_REQUESTED_SCHEMA,
          }),
        },
        requestState,
      });
    },
  );

  return server;
};
