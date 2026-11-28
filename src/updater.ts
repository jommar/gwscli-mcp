import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { buildChildEnv, type GwscliConfig } from './config.js';
import type { ProcessSpawner, SpawnedProcess } from './runner.js';

const DOWNLOAD_BASE_URL = 'https://dl.google.com/workspace-cli';

const PLATFORM_ASSET_MAP: Readonly<Record<string, { readonly dir: string; readonly binaryName: string }>> = {
  'linux/x64': { dir: 'linux', binaryName: 'gwscli' },
  'linux/arm64': { dir: 'linux_arm64', binaryName: 'gwscli' },
  'darwin/arm64': { dir: 'macos_silicon', binaryName: 'gwscli' },
  'darwin/x64': { dir: 'macos_intel', binaryName: 'gwscli' },
  'win32/x64': { dir: 'windows', binaryName: 'gwscli.exe' },
  'win32/arm64': { dir: 'windows_arm64', binaryName: 'gwscli.exe' },
};

export interface PlatformAsset {
  readonly platform: string;
  readonly arch: string;
  readonly downloadUrl: string;
  readonly binaryName: string;
}

export interface UpdateGwscliOptions {
  readonly config: GwscliConfig;
  readonly fetchFn?: typeof fetch;
  readonly spawner?: ProcessSpawner;
  readonly platform?: NodeJS.Platform | string;
  readonly arch?: NodeJS.Architecture | string;
  readonly homeDir?: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
}

export interface UpdateGwscliResult {
  readonly updated: boolean;
  readonly previousVersion: string | null;
  readonly newVersion: string;
  readonly binaryPath: string;
  readonly downloadUrl: string;
}

type VersionCheckResult =
  | { readonly ok: true; readonly version: string }
  | { readonly ok: false; readonly reason: string };

const defaultSpawner: ProcessSpawner = (command, args, options) =>
  spawn(command, args, {
    ...options,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  }) as SpawnedProcess;

export const resolvePlatformAsset = (
  platform: NodeJS.Platform | string = process.platform,
  arch: NodeJS.Architecture | string = process.arch,
): PlatformAsset => {
  const key = `${platform}/${arch}`;
  const entry = Object.hasOwn(PLATFORM_ASSET_MAP, key) ? PLATFORM_ASSET_MAP[key] : undefined;
  if (!entry) {
    throw new Error(`Unsupported platform/architecture: ${key}`);
  }

  return {
    platform,
    arch,
    downloadUrl: `${DOWNLOAD_BASE_URL}/${entry.dir}/${entry.binaryName}`,
    binaryName: entry.binaryName,
  };
};

export const resolveInstallTarget = (
  config: GwscliConfig,
  platform: NodeJS.Platform | string = process.platform,
  homeDir: string = os.homedir(),
): string => {
  if (config.binaryPath !== undefined) {
    return config.binaryPath;
  }

  if (platform === 'win32') {
    return path.join(homeDir, 'bin', 'gwscli.exe');
  }

  return path.join(homeDir, '.local', 'bin', 'gwscli');
};

const parseVersionOutput = (raw: string): string | null => {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;

  const semverMatch = /\bv?(\d+\.\d+\.\d+(?:\.\d+)*(?:[-+][^\s]+)?)\b/.exec(trimmed);
  if (semverMatch?.[1]) {
    return semverMatch[1];
  }

  const firstLine = trimmed.split(/\r?\n/, 1)[0]?.trim() ?? '';
  const tokens = firstLine.split(/\s+/).filter((token) => token.length > 0);
  return tokens.length > 0 ? tokens[tokens.length - 1] : null;
};

const runVersionCheck = (
  binaryPath: string,
  spawner: ProcessSpawner,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<VersionCheckResult> => {
  const child = spawner(binaryPath, ['version'], {
    env,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  return new Promise<VersionCheckResult>((resolve) => {
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (result: VersionCheckResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        // Process may already have exited before timeout fired.
      }
      finish({ ok: false, reason: `version check timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', (chunk: Buffer | string) => {
      stdout += typeof chunk === 'string' ? chunk : stdoutDecoder.write(chunk);
    });

    child.stderr.on('data', (chunk: Buffer | string) => {
      stderr += typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk);
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      finish({ ok: false, reason: err.message });
    });

    child.on('close', (exitCode: number | null) => {
      stdout += stdoutDecoder.end();
      stderr += stderrDecoder.end();

      if (exitCode !== 0) {
        const detail = stderr.trim() || `exit code ${String(exitCode)}`;
        finish({ ok: false, reason: detail });
        return;
      }

      const version = parseVersionOutput(stdout);
      if (version === null) {
        finish({ ok: false, reason: 'unable to parse version output' });
        return;
      }

      finish({ ok: true, version });
    });
  });
};

export const updateGwscli = async (options: UpdateGwscliOptions): Promise<UpdateGwscliResult> => {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const homeDir = options.homeDir ?? os.homedir();
  const baseEnv = options.baseEnv ?? process.env;
  const fetchFn = options.fetchFn ?? fetch;
  const spawner = options.spawner ?? defaultSpawner;

  const asset = resolvePlatformAsset(platform, arch);
  const targetPath = resolveInstallTarget(options.config, platform, homeDir);
  const env = buildChildEnv(options.config, baseEnv);

  const previousCheck = await runVersionCheck(targetPath, spawner, env, options.config.timeoutMs);
  const previousVersion = previousCheck.ok ? previousCheck.version : null;

  const response = await fetchFn(asset.downloadUrl, {
    signal: AbortSignal.timeout(options.config.timeoutMs),
  });
  if (!response.ok) {
    throw new Error(
      `Failed to download gwscli from ${asset.downloadUrl}: HTTP ${response.status} ${response.statusText}`.trim(),
    );
  }

  const bytes = new Uint8Array(await response.arrayBuffer());
  const targetDir = path.dirname(targetPath);
  await mkdir(targetDir, { recursive: true });

  const ext = platform === 'win32' ? '.exe' : '';
  const baseName = path.basename(targetPath, ext);
  const tmpPath = path.join(targetDir, `.${baseName}.tmp-${randomUUID()}${ext}`);

  try {
    await writeFile(tmpPath, bytes, {
      flag: 'wx',
      mode: platform === 'win32' ? 0o600 : 0o755,
    });
    if (platform !== 'win32') {
      await chmod(tmpPath, 0o755);
    }

    const stagedCheck = await runVersionCheck(tmpPath, spawner, env, options.config.timeoutMs);
    if (!stagedCheck.ok) {
      throw new Error(`Staged gwscli binary failed verification: ${stagedCheck.reason}`);
    }

    const newVersion = stagedCheck.version;
    if (newVersion === previousVersion) {
      return {
        updated: false,
        previousVersion,
        newVersion,
        binaryPath: targetPath,
        downloadUrl: asset.downloadUrl,
      };
    }

    await rename(tmpPath, targetPath);

    return {
      updated: true,
      previousVersion,
      newVersion,
      binaryPath: targetPath,
      downloadUrl: asset.downloadUrl,
    };
  } finally {
    await rm(tmpPath, { force: true });
  }
};
