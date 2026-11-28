#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { McpServerFactory } from '@modelcontextprotocol/server';
import { serveStdio, type StdioServerHandle } from '@modelcontextprotocol/server/stdio';
import { loadConfig } from './config.js';
import { PendingHitlStore } from './runner.js';
import { createServer } from './server.js';

export const appName = '@jommar/gwscli-mcp';

export const main = (env: NodeJS.ProcessEnv = process.env): StdioServerHandle => {
  const config = loadConfig(env);
  const hitlStore = new PendingHitlStore();

  let handle: StdioServerHandle | undefined;

  const cleanup = (): void => {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    process.stdin.off('end', cleanup);
    process.stdin.off('close', cleanup);
    hitlStore.denyAll();
  };

  const onSignal = (): void => {
    cleanup();
    void handle?.close();
  };

  const factory: McpServerFactory = () => {
    const server = createServer({
      config,
      baseEnv: env,
      hitlStore,
    });
    server.server.onclose = cleanup;
    return server;
  };

  const stdioHandle = serveStdio(factory);
  handle = stdioHandle;

  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  process.stdin.once('end', cleanup);
  process.stdin.once('close', cleanup);

  return {
    close: async (): Promise<void> => {
      cleanup();
      await stdioHandle.close();
    },
  };
};

const isInvokedDirectly = (): boolean => {
  if (process.argv[1] === undefined) {
    return false;
  }
  try {
    return (
      realpathSync(path.resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
};

if (isInvokedDirectly()) {
  main(process.env);
}
