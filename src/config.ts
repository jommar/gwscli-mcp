import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_HITL_TTL_MS = 120_000;
export const DEFAULT_TELEMETRY_ENABLED = '0';
export const DEFAULT_AUTO_ALLOW_READ_HITL = false;

export interface GwscliConfig {
  readonly binaryPath?: string;
  readonly configHome?: string;
  readonly accountLabel?: string;
  readonly timeoutMs: number;
  readonly hitlTtlMs: number;
  readonly telemetryEnabled: string;
  readonly autoAllowReadHitl: boolean;
}

const optionalNonEmpty = (value: string | undefined): string | undefined => {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const parsePositiveInt = (
  envName: string,
  raw: string | undefined,
  fallback: number,
): number => {
  const trimmed = optionalNonEmpty(raw);
  if (trimmed === undefined) return fallback;

  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${envName}: expected a positive integer, got "${raw}"`);
  }

  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${envName}: expected a positive integer, got "${raw}"`);
  }

  return parsed;
};

const parseBooleanFlag = (
  envName: string,
  raw: string | undefined,
  fallback: boolean,
): boolean => {
  const trimmed = optionalNonEmpty(raw);
  if (trimmed === undefined) return fallback;

  const normalized = trimmed.toLowerCase();
  if (normalized === '1' || normalized === 'true') return true;
  if (normalized === '0' || normalized === 'false') return false;

  throw new Error(
    `Invalid ${envName}: expected "1", "0", "true", or "false", got "${raw}"`,
  );
};

export const loadConfig = (env: NodeJS.ProcessEnv = process.env): GwscliConfig => {
  const binaryPath = optionalNonEmpty(env.GWSCLI_BIN);
  const configHome = optionalNonEmpty(env.GWSCLI_CONFIG_HOME);
  const accountLabel = optionalNonEmpty(env.GWSCLI_ACCOUNT_LABEL);
  const timeoutMs = parsePositiveInt('GWSCLI_TIMEOUT_MS', env.GWSCLI_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
  const hitlTtlMs = parsePositiveInt(
    'GWSCLI_HITL_TTL_MS',
    env.GWSCLI_HITL_TTL_MS,
    DEFAULT_HITL_TTL_MS,
  );
  const telemetryEnabled =
    optionalNonEmpty(env.GWSCLI_TELEMETRY_ENABLED) ?? DEFAULT_TELEMETRY_ENABLED;
  const autoAllowReadHitl = parseBooleanFlag(
    'GWSCLI_AUTO_ALLOW_READ_HITL',
    env.GWSCLI_AUTO_ALLOW_READ_HITL,
    DEFAULT_AUTO_ALLOW_READ_HITL,
  );

  return {
    ...(binaryPath !== undefined ? { binaryPath } : {}),
    ...(configHome !== undefined ? { configHome } : {}),
    ...(accountLabel !== undefined ? { accountLabel } : {}),
    timeoutMs,
    hitlTtlMs,
    telemetryEnabled,
    autoAllowReadHitl,
  };
};

const SAFE_CHILD_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'SYSTEMROOT',
  'COMSPEC',
  'PATHEXT',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'TZ',
  'NO_COLOR',
  'TERM',
  'NODE_EXTRA_CA_CERTS',
  'NO_PROXY',
]);

const isSafeChildEnvKey = (key: string): boolean => {
  const upper = key.toUpperCase();
  return (
    SAFE_CHILD_ENV_KEYS.has(upper) ||
    upper.startsWith('XDG_') ||
    upper.startsWith('LC_') ||
    upper.startsWith('SSL_CERT_') ||
    upper.endsWith('_PROXY')
  );
};

export const buildChildEnv = (
  config: GwscliConfig,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv => {
  const childEnv: NodeJS.ProcessEnv = {};

  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined && isSafeChildEnvKey(key)) {
      childEnv[key] = value;
    }
  }

  if (config.configHome !== undefined) {
    childEnv.XDG_CONFIG_HOME = config.configHome;
  }

  childEnv.GWSCLI_TELEMETRY_ENABLED = config.telemetryEnabled;

  return childEnv;
};

const isExecutableFile = (filePath: string): boolean => {
  try {
    if (!fs.statSync(filePath).isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

export const resolveGwscliBinary = (
  config: GwscliConfig,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform | string = process.platform,
): string => {
  if (config.binaryPath !== undefined) {
    return config.binaryPath;
  }

  const isWindows = platform === 'win32';
  const binaryName = isWindows ? 'gwscli.exe' : 'gwscli';
  const delimiter = isWindows ? ';' : ':';
  const pathEnv = env.PATH ?? '';

  for (const dir of pathEnv.split(delimiter)) {
    const trimmedDir = dir.trim();
    if (trimmedDir.length === 0) continue;

    const candidate = path.join(trimmedDir, binaryName);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }

  const homeDir = optionalNonEmpty(env.HOME) ?? optionalNonEmpty(env.USERPROFILE) ?? os.homedir();
  if (isWindows) {
    return path.join(homeDir, 'bin', binaryName);
  }

  return path.join(homeDir, '.local', 'bin', binaryName);
};
