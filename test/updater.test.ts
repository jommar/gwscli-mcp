import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import type { ProcessSpawner, SpawnedProcess } from '../src/runner.js';
import { resolveInstallTarget, resolvePlatformAsset, updateGwscli } from '../src/updater.js';

interface SpawnRecord {
  command: string;
  args: readonly string[];
  shell: boolean | string | undefined;
}

interface FakeProcessController {
  child: SpawnedProcess;
  stdout: PassThrough;
  stderr: PassThrough;
  finish: (code: number | null, signal?: NodeJS.Signals | null) => void;
  fail: (err: NodeJS.ErrnoException) => void;
}

const makeFakeProcess = (): FakeProcessController => {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new PassThrough();

  const child = Object.assign(emitter, {
    stdout,
    stderr,
    stdin,
    kill: vi.fn(() => true),
    killed: false,
  }) as unknown as SpawnedProcess;

  return {
    child,
    stdout,
    stderr,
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

describe('updater', () => {
  const tempDirs: string[] = [];

  const makeTempDir = async (): Promise<string> => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'gwscli-updater-'));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  describe('resolvePlatformAsset', () => {
    it.each([
      ['linux', 'x64', 'https://dl.google.com/workspace-cli/linux/gwscli', 'gwscli'],
      ['linux', 'arm64', 'https://dl.google.com/workspace-cli/linux_arm64/gwscli', 'gwscli'],
      ['darwin', 'arm64', 'https://dl.google.com/workspace-cli/macos_silicon/gwscli', 'gwscli'],
      ['darwin', 'x64', 'https://dl.google.com/workspace-cli/macos_intel/gwscli', 'gwscli'],
      ['win32', 'x64', 'https://dl.google.com/workspace-cli/windows/gwscli.exe', 'gwscli.exe'],
      [
        'win32',
        'arm64',
        'https://dl.google.com/workspace-cli/windows_arm64/gwscli.exe',
        'gwscli.exe',
      ],
    ] as const)('maps %s/%s to %s', (platform, arch, expectedUrl, expectedBinaryName) => {
      const asset = resolvePlatformAsset(platform, arch);
      expect(asset.downloadUrl).toBe(expectedUrl);
      expect(asset.binaryName).toBe(expectedBinaryName);
    });

    it('throws on unsupported platform or architecture', () => {
      expect(() => resolvePlatformAsset('freebsd', 'x64')).toThrow(/unsupported/i);
      expect(() => resolvePlatformAsset('linux', 'ia32')).toThrow(/unsupported/i);
    });
  });

  describe('resolveInstallTarget', () => {
    it('prefers explicit GWSCLI_BIN when configured', () => {
      const config = loadConfig({ GWSCLI_BIN: '/opt/custom/gwscli' });
      expect(resolveInstallTarget(config, 'linux', '/home/alice')).toBe('/opt/custom/gwscli');
    });

    it('defaults to ~/.local/bin/gwscli on POSIX and ~/bin/gwscli.exe on Windows', () => {
      const config = loadConfig({});
      expect(resolveInstallTarget(config, 'linux', '/home/alice')).toBe(
        '/home/alice/.local/bin/gwscli',
      );
      expect(resolveInstallTarget(config, 'darwin', '/Users/alice')).toBe(
        '/Users/alice/.local/bin/gwscli',
      );
      expect(resolveInstallTarget(config, 'win32', 'C:/Users/alice').replaceAll('\\', '/')).toBe(
        'C:/Users/alice/bin/gwscli.exe',
      );
    });
  });

  describe('updateGwscli', () => {
    it('stages in the target dir with 0o755, swaps atomically on version change, and preserves credentials', async () => {
      const rootDir = await makeTempDir();
      const binDir = path.join(rootDir, 'bin');
      const configHome = path.join(rootDir, 'config');
      const targetPath = path.join(binDir, 'gwscli');

      await mkdir(binDir, { recursive: true });
      await mkdir(configHome, { recursive: true });
      await writeFile(targetPath, 'old-binary-1.0.5', 'utf8');
      await writeFile(path.join(configHome, 'credentials.json'), '{"token":"keep"}', 'utf8');

      const spawns: SpawnRecord[] = [];
      const spawner: ProcessSpawner = (command, args, options) => {
        spawns.push({ command, args, shell: options.shell });
        const proc = makeFakeProcess();
        queueMicrotask(() => {
          if (command === targetPath && args[0] === 'version') {
            proc.stdout.write('gwscli version 1.0.5\n');
            proc.finish(0);
            return;
          }
          if (command !== targetPath && args[0] === 'version') {
            proc.stdout.write('gwscli version 1.0.6\n');
            proc.finish(0);
            return;
          }
          proc.finish(1);
        });
        return proc.child;
      };

      const fetchFn = vi.fn<typeof fetch>(async () => {
        return new Response(new Uint8Array(Buffer.from('new-binary-1.0.6', 'utf8')), {
          status: 200,
        });
      });

      const config = loadConfig({
        GWSCLI_BIN: targetPath,
        GWSCLI_CONFIG_HOME: configHome,
      });

      const result = await updateGwscli({
        config,
        fetchFn,
        spawner,
        platform: 'linux',
        arch: 'x64',
        baseEnv: {},
      });

      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(fetchFn).toHaveBeenCalledWith(
        'https://dl.google.com/workspace-cli/linux/gwscli',
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );

      expect(result).toEqual({
        updated: true,
        previousVersion: '1.0.5',
        newVersion: '1.0.6',
        binaryPath: targetPath,
        downloadUrl: 'https://dl.google.com/workspace-cli/linux/gwscli',
      });

      const stagedVerify = spawns.find((s) => s.command !== targetPath && s.args[0] === 'version');
      expect(stagedVerify).toBeDefined();
      expect(path.dirname(stagedVerify!.command)).toBe(binDir);
      expect(stagedVerify!.shell).toBe(false);

      expect(await readFile(targetPath, 'utf8')).toBe('new-binary-1.0.6');
      if (process.platform !== 'win32') {
        const info = await stat(targetPath);
        expect(info.mode & 0o777).toBe(0o755);
      }
      expect(await readdir(binDir)).toEqual(['gwscli']);
      expect(await readFile(path.join(configHome, 'credentials.json'), 'utf8')).toBe(
        '{"token":"keep"}',
      );
    });

    it('skips the swap and removes the temp file when newVersion matches previousVersion', async () => {
      const binDir = await makeTempDir();
      const targetPath = path.join(binDir, 'gwscli');
      await writeFile(targetPath, 'existing-binary-1.0.6', 'utf8');

      const spawner: ProcessSpawner = (_command, args) => {
        const proc = makeFakeProcess();
        queueMicrotask(() => {
          if (args[0] === 'version') {
            proc.stdout.write('gwscli version 1.0.6\n');
            proc.finish(0);
            return;
          }
          proc.finish(1);
        });
        return proc.child;
      };

      const fetchFn = vi.fn<typeof fetch>(async () => {
        return new Response(new Uint8Array(Buffer.from('redownloaded-1.0.6', 'utf8')), {
          status: 200,
        });
      });

      const config = loadConfig({ GWSCLI_BIN: targetPath });
      const result = await updateGwscli({
        config,
        fetchFn,
        spawner,
        platform: 'linux',
        arch: 'x64',
        baseEnv: {},
      });

      expect(result.updated).toBe(false);
      expect(result.previousVersion).toBe('1.0.6');
      expect(result.newVersion).toBe('1.0.6');
      expect(result.binaryPath).toBe(targetPath);
      expect(await readFile(targetPath, 'utf8')).toBe('existing-binary-1.0.6');
      expect(await readdir(binDir)).toEqual(['gwscli']);
    });

    it('preserves the existing binary and removes the temp file when staged version verification fails', async () => {
      const binDir = await makeTempDir();
      const targetPath = path.join(binDir, 'gwscli');
      await writeFile(targetPath, 'healthy-binary-1.0.5', 'utf8');

      const spawner: ProcessSpawner = (command, args) => {
        const proc = makeFakeProcess();
        queueMicrotask(() => {
          if (command === targetPath && args[0] === 'version') {
            proc.stdout.write('gwscli version 1.0.5\n');
            proc.finish(0);
            return;
          }
          proc.stderr.write('exec format error\n');
          proc.finish(1);
        });
        return proc.child;
      };

      const fetchFn = vi.fn<typeof fetch>(async () => {
        return new Response(new Uint8Array(Buffer.from('corrupt-binary', 'utf8')), {
          status: 200,
        });
      });

      const config = loadConfig({ GWSCLI_BIN: targetPath });
      await expect(
        updateGwscli({
          config,
          fetchFn,
          spawner,
          platform: 'linux',
          arch: 'x64',
          baseEnv: {},
        }),
      ).rejects.toThrow();

      expect(await readFile(targetPath, 'utf8')).toBe('healthy-binary-1.0.5');
      expect(await readdir(binDir)).toEqual(['gwscli']);
    });

    it('detects 4-part Google build version upgrades and swaps the binary', async () => {
      const binDir = await makeTempDir();
      const targetPath = path.join(binDir, 'gwscli');
      await writeFile(targetPath, 'old-build-binary', 'utf8');

      const spawner: ProcessSpawner = (command, args) => {
        const proc = makeFakeProcess();
        queueMicrotask(() => {
          if (command === targetPath && args[0] === 'version') {
            proc.stdout.write('gwscli version 1.0.6.1026726559\n');
            proc.finish(0);
            return;
          }
          if (command !== targetPath && args[0] === 'version') {
            proc.stdout.write('gwscli version 1.0.6.1027000001\n');
            proc.finish(0);
            return;
          }
          proc.finish(1);
        });
        return proc.child;
      };

      const fetchFn = vi.fn<typeof fetch>(async () => {
        return new Response(new Uint8Array(Buffer.from('new-build-binary', 'utf8')), {
          status: 200,
        });
      });

      const config = loadConfig({ GWSCLI_BIN: targetPath });
      const result = await updateGwscli({
        config,
        fetchFn,
        spawner,
        platform: 'linux',
        arch: 'x64',
        baseEnv: {},
      });

      expect(result.updated).toBe(true);
      expect(result.previousVersion).toBe('1.0.6.1026726559');
      expect(result.newVersion).toBe('1.0.6.1027000001');
      expect(await readFile(targetPath, 'utf8')).toBe('new-build-binary');
      expect(await readdir(binDir)).toEqual(['gwscli']);
    });
  });
});
