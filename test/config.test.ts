import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildChildEnv, loadConfig, resolveGwscliBinary } from '../src/config.js';

describe('config', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('isolates XDG_CONFIG_HOME, sets accountLabel, and defaults telemetry to 0', () => {
    const config = loadConfig({
      GWSCLI_CONFIG_HOME: '/tmp/acc-work',
      GWSCLI_ACCOUNT_LABEL: 'work',
    });

    expect(config.configHome).toBe('/tmp/acc-work');
    expect(config.accountLabel).toBe('work');
    expect(config.timeoutMs).toBe(30000);
    expect(config.hitlTtlMs).toBe(120000);
    expect(config.autoAllowReadHitl).toBe(false);

    const baseEnv: NodeJS.ProcessEnv = { PATH: '/usr/bin', HOME: '/home/tester' };
    const childEnv = buildChildEnv(config, baseEnv);

    expect(childEnv.XDG_CONFIG_HOME).toBe('/tmp/acc-work');
    expect(childEnv.GWSCLI_TELEMETRY_ENABLED).toBe('0');
    expect(childEnv.GWSCLI_AUTO_ALLOW_READ_HITL).toBeUndefined();
    expect(baseEnv.XDG_CONFIG_HOME).toBeUndefined();
  });

  it('parses GWSCLI_AUTO_ALLOW_READ_HITL opt-in flag strictly and never forwards it to child env', () => {
    expect(loadConfig({}).autoAllowReadHitl).toBe(false);
    expect(loadConfig({ GWSCLI_AUTO_ALLOW_READ_HITL: '' }).autoAllowReadHitl).toBe(false);
    expect(loadConfig({ GWSCLI_AUTO_ALLOW_READ_HITL: '   ' }).autoAllowReadHitl).toBe(false);
    expect(loadConfig({ GWSCLI_AUTO_ALLOW_READ_HITL: '0' }).autoAllowReadHitl).toBe(false);
    expect(loadConfig({ GWSCLI_AUTO_ALLOW_READ_HITL: 'false' }).autoAllowReadHitl).toBe(false);
    expect(loadConfig({ GWSCLI_AUTO_ALLOW_READ_HITL: ' FALSE ' }).autoAllowReadHitl).toBe(false);

    expect(loadConfig({ GWSCLI_AUTO_ALLOW_READ_HITL: '1' }).autoAllowReadHitl).toBe(true);
    expect(loadConfig({ GWSCLI_AUTO_ALLOW_READ_HITL: ' 1 ' }).autoAllowReadHitl).toBe(true);
    expect(loadConfig({ GWSCLI_AUTO_ALLOW_READ_HITL: 'true' }).autoAllowReadHitl).toBe(true);
    expect(loadConfig({ GWSCLI_AUTO_ALLOW_READ_HITL: ' TRUE ' }).autoAllowReadHitl).toBe(true);

    expect(() => loadConfig({ GWSCLI_AUTO_ALLOW_READ_HITL: 'yes' })).toThrow(
      'Invalid GWSCLI_AUTO_ALLOW_READ_HITL: expected "1", "0", "true", or "false", got "yes"',
    );
    expect(() => loadConfig({ GWSCLI_AUTO_ALLOW_READ_HITL: '2' })).toThrow(
      'Invalid GWSCLI_AUTO_ALLOW_READ_HITL: expected "1", "0", "true", or "false", got "2"',
    );

    const enabledConfig = loadConfig({ GWSCLI_AUTO_ALLOW_READ_HITL: 'true' });
    const childEnv = buildChildEnv(enabledConfig, {
      PATH: '/usr/bin',
      GWSCLI_AUTO_ALLOW_READ_HITL: 'true',
    });
    expect(childEnv.GWSCLI_AUTO_ALLOW_READ_HITL).toBeUndefined();
  });

  it('preserves explicit GWSCLI_TELEMETRY_ENABLED override', () => {
    const config = loadConfig({
      GWSCLI_TELEMETRY_ENABLED: '1',
    });

    const childEnv = buildChildEnv(config, { PATH: '/usr/bin' });
    expect(childEnv.GWSCLI_TELEMETRY_ENABLED).toBe('1');
  });

  it('strips ambient secrets from child env while preserving safe runtime vars', () => {
    const config = loadConfig({
      GWSCLI_CONFIG_HOME: '/tmp/acc-work',
    });

    const childEnv = buildChildEnv(config, {
      PATH: '/usr/local/bin:/usr/bin',
      HOME: '/home/tester',
      HTTPS_PROXY: 'http://proxy.internal:8080',
      LANG: 'en_US.UTF-8',
      TMPDIR: '/tmp/custom',
      ANTHROPIC_API_KEY: 'sk-ant-secret',
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
      GOOGLE_APPLICATION_CREDENTIALS: '/etc/secrets/gcp.json',
    });

    expect(childEnv.PATH).toBe('/usr/local/bin:/usr/bin');
    expect(childEnv.HOME).toBe('/home/tester');
    expect(childEnv.HTTPS_PROXY).toBe('http://proxy.internal:8080');
    expect(childEnv.LANG).toBe('en_US.UTF-8');
    expect(childEnv.TMPDIR).toBe('/tmp/custom');
    expect(childEnv.XDG_CONFIG_HOME).toBe('/tmp/acc-work');
    expect(childEnv.GWSCLI_TELEMETRY_ENABLED).toBe('0');

    expect(childEnv.ANTHROPIC_API_KEY).toBeUndefined();
    expect(childEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(childEnv.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();
  });

  it('throws on invalid or non-positive GWSCLI_TIMEOUT_MS and GWSCLI_HITL_TTL_MS', () => {
    expect(() => loadConfig({ GWSCLI_TIMEOUT_MS: '0' })).toThrow(Error);
    expect(() => loadConfig({ GWSCLI_TIMEOUT_MS: '-500' })).toThrow(Error);
    expect(() => loadConfig({ GWSCLI_TIMEOUT_MS: 'abc' })).toThrow(Error);
    expect(() => loadConfig({ GWSCLI_HITL_TTL_MS: '0' })).toThrow(Error);
    expect(() => loadConfig({ GWSCLI_HITL_TTL_MS: '-10' })).toThrow(Error);
  });

  it('resolves explicit GWSCLI_BIN, PATH lookup, and ~/.local/bin/gwscli fallback', () => {
    const explicitConfig = loadConfig({ GWSCLI_BIN: '/opt/custom/gwscli' });
    expect(resolveGwscliBinary(explicitConfig, { PATH: '', HOME: '/home/tester' })).toBe(
      '/opt/custom/gwscli',
    );

    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gwscli-bin-'));
    tempDirs.push(binDir);
    const fakeBin = path.join(binDir, 'gwscli');
    fs.writeFileSync(fakeBin, '#!/bin/sh\n', { mode: 0o755 });

    const defaultConfig = loadConfig({});
    expect(resolveGwscliBinary(defaultConfig, { PATH: binDir, HOME: '/home/tester' })).toBe(
      fakeBin,
    );

    expect(resolveGwscliBinary(defaultConfig, { PATH: '', HOME: '/home/tester' })).toBe(
      path.join('/home/tester', '.local', 'bin', 'gwscli'),
    );

    expect(
      resolveGwscliBinary(
        defaultConfig,
        { PATH: '', USERPROFILE: 'C:/Users/alice' },
        'win32',
      ).replaceAll('\\', '/'),
    ).toBe('C:/Users/alice/bin/gwscli.exe');
  });
});
