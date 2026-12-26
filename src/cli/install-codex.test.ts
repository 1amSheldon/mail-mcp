import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import {
  buildCodexHttpServerSection,
  installCodex,
  installCodexBundle,
  installCodexHttp,
  installCodexSkill,
  migrateLegacyCodexHttpRequirement,
  upsertCodexServer,
} from './install-codex.js';
import { buildMailMcpNpxArgs } from './npm-runtime.js';

describe('installCodex', () => {
  it('does not inspect an unreadable skill path when skill installation is skipped', async () => {
    const home = join(tempDir, 'skip-home');
    const malformed = join(home, 'skills', 'mail-mcp', 'SKILL.md');
    await mkdir(malformed, { recursive: true });
    const bundle = await installCodexBundle(join(home, 'config.toml'), home, {
      transport: 'stdio', npxArgs: ['mail-mcp'], skipSkill: true,
    });
    expect(bundle.skill).toMatchObject({ changed: false, skipped: expect.any(String) });
    await bundle.rollback();
  });
  it('preserves a shared skill junction, including bundle rollback', async () => {
    const home = join(tempDir, 'linked-home');
    const target = join(tempDir, 'shared-skill');
    const link = join(home, 'skills', 'mail-mcp');
    await mkdir(target, { recursive: true });
    await mkdir(join(home, 'skills'), { recursive: true });
    await writeFile(join(target, 'SKILL.md'), 'shared instructions');
    await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      expect(await installCodexSkill(home)).toMatchObject({ changed: false, skipped: expect.stringContaining('linked') });
      const bundle = await installCodexBundle(join(home, 'config.toml'), home, { transport: 'stdio', npxArgs: ['mail-mcp'] });
      await writeFile(join(target, 'SKILL.md'), 'concurrent shared update');
      await bundle.rollback();
      expect(await readFile(join(target, 'SKILL.md'), 'utf8')).toBe('concurrent shared update');
    } finally {
      await unlink(link);
    }
  });
  let tempDir: string;
  let configPath: string;
  const runtimeArgs = ['--confirm', '--audit-log', '--redact'];
  const sharedHttpOptions = {
    url: 'http://127.0.0.1:8765/mcp',
    bearerTokenEnvVar: 'MAIL_MCP_BEARER_TOKEN',
  };
  const legacyHttpLines = [
    '[mcp_servers.mail]',
    'url = "http://127.0.0.1:8765/mcp"',
    'bearer_token_env_var = "MAIL_MCP_BEARER_TOKEN"',
    'enabled = true',
    'required = true',
    'startup_timeout_sec = 15.0',
    'tool_timeout_sec = 300.0',
  ];

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'install-codex-test-'));
    configPath = join(tempDir, '.codex', 'config.toml');
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('creates a Codex config that checks for the latest npm release', async () => {
    const result = await installCodex(
      configPath,
      buildMailMcpNpxArgs(runtimeArgs, tempDir)
    );

    expect(result).toEqual({ configPath, changed: true });
    expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({
      mcp_servers: {
        mail: {
          command: 'npx',
          args: buildMailMcpNpxArgs(runtimeArgs, tempDir),
        },
      },
    });
  });

  it('replaces only the mail server section and keeps a backup', async () => {
    const source = [
      '# existing settings',
      'model = "gpt-5"',
      '',
      '[mcp_servers.mail]',
      'command = "npx"',
      'args = ["-y", "@1amsheldon/mail-mcp@1.5.3", "--confirm"]',
      '',
      '[mcp_servers.mail.env]',
      'OLD_VALUE = "kept only in backup"',
      '',
      '[mcp_servers.context7]',
      'command = "npx"',
      'args = ["-y", "@upstash/context7-mcp"]',
      '',
    ].join('\n');
    await mkdir(join(tempDir, '.codex'), { recursive: true });
    await writeFile(configPath, source, 'utf8');

    const result = await installCodex(
      configPath,
      buildMailMcpNpxArgs(['--read-only', '--audit-log', '--redact'], tempDir)
    );

    const updated = await readFile(configPath, 'utf8');
    expect(updated).toContain('model = "gpt-5"');
    expect(updated).toContain('[mcp_servers.context7]');
    expect(updated).not.toContain('@1amsheldon/mail-mcp@1.5.3');
    expect(updated).not.toContain('OLD_VALUE');
    expect(updated).toContain('@1amsheldon/mail-mcp@latest');
    expect(updated).toContain('--prefer-online');
    expect(await readFile(result.backupPath!, 'utf8')).toBe(source);
  });

  it('installs a shared authenticated HTTP server without writing the token', async () => {
    await mkdir(join(tempDir, '.codex'), { recursive: true });
    const source = [
      'model = "gpt-5"',
      '',
      '[mcp_servers.mail]',
      'command = "npx"',
      'args = ["-y", "@1amsheldon/mail-mcp@1.5.5"]',
      '',
    ].join('\n');
    await writeFile(configPath, source, 'utf8');

    const result = await installCodexHttp(configPath, sharedHttpOptions);

    const parsed = parse(await readFile(configPath, 'utf8'));
    expect(parsed).toMatchObject({
      model: 'gpt-5',
      mcp_servers: {
        mail: {
          url: 'http://127.0.0.1:8765/mcp',
          bearer_token_env_var: 'MAIL_MCP_BEARER_TOKEN',
          enabled: true,
          required: false,
          startup_timeout_sec: 15,
          tool_timeout_sec: 300,
        },
      },
    });
    expect(JSON.stringify(parsed)).not.toContain('command');
    expect(JSON.stringify(parsed)).not.toContain('actual-secret');
    expect(await readFile(result.backupPath!, 'utf8')).toBe(source);
  });

  it('migrates the previous HTTP installer config once and preserves every other setting', async () => {
    const suffix = ['[mcp_servers.mail.tools.mail_mutate]', 'approval_mode = "prompt"', '',
      '[mcp_servers.search]', 'command = "search"', 'required = true', ''];
    const source = ['\uFEFFmodel = "gpt-5"', '', ...legacyHttpLines, '', ...suffix].join('\r\n');
    await mkdir(join(tempDir, '.codex'));
    await writeFile(configPath, source, 'utf8');

    expect(await migrateLegacyCodexHttpRequirement(configPath, sharedHttpOptions)).toBe(true);
    const updated = await readFile(configPath, 'utf8');
    expect(updated).toBe(['\uFEFFmodel = "gpt-5"', '',
      ...buildCodexHttpServerSection(sharedHttpOptions).split('\n'), '', ...suffix].join('\r\n'));
    const backupPath = `${configPath}.mail-mcp-optional.bak`;
    expect(await readFile(backupPath, 'utf8')).toBe(source);
    expect(await migrateLegacyCodexHttpRequirement(configPath, sharedHttpOptions)).toBe(false);

    const reenabled = updated.replace('required = false', 'required = true');
    await writeFile(configPath, reenabled, 'utf8');
    expect(await migrateLegacyCodexHttpRequirement(configPath, sharedHttpOptions)).toBe(false);
    expect(await readFile(configPath, 'utf8')).toBe(reenabled);
    expect(await readFile(backupPath, 'utf8')).toBe(source);
  });

  it('migrates the previous defaults when the file ends without a newline', async () => {
    await mkdir(join(tempDir, '.codex'));
    await writeFile(configPath, legacyHttpLines.join('\n'), 'utf8');
    expect(await migrateLegacyCodexHttpRequirement(configPath, sharedHttpOptions)).toBe(true);
    expect(await readFile(configPath, 'utf8')).toBe(buildCodexHttpServerSection(sharedHttpOptions));
  });

  it('migrates the previous defaults when reinstalling, and preserves a deliberate requirement policy', async () => {
    await mkdir(join(tempDir, '.codex'));
    await writeFile(configPath, [...legacyHttpLines, ''].join('\n'), 'utf8');
    await installCodexHttp(configPath, sharedHttpOptions);
    expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({ mcp_servers: { mail: { required: false } } });

    const customized = [...legacyHttpLines, 'enabled_tools = ["mail_query"]', ''].join('\n');
    await writeFile(configPath, customized, 'utf8');
    expect(await migrateLegacyCodexHttpRequirement(configPath, sharedHttpOptions)).toBe(false);
    expect(await readFile(configPath, 'utf8')).toBe(customized);
    await installCodexHttp(configPath, sharedHttpOptions);
    expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({ mcp_servers: { mail: { required: true } } });
  });

  it('does not migrate a missing config or a copy of the old block embedded in a TOML string', async () => {
    expect(await migrateLegacyCodexHttpRequirement(configPath, sharedHttpOptions)).toBe(false);
    const source = ['instructions = """', ...legacyHttpLines, '"""', ...legacyHttpLines, ''].join('\n');
    await mkdir(join(tempDir, '.codex'));
    await writeFile(configPath, source, 'utf8');
    expect(await migrateLegacyCodexHttpRequirement(configPath, sharedHttpOptions)).toBe(false);
    expect(await readFile(configPath, 'utf8')).toBe(source);
  });

  it('rejects unsafe HTTP config values', () => {
    expect(() => buildCodexHttpServerSection({
      url: 'file:///tmp/mail-mcp.sock',
      bearerTokenEnvVar: 'MAIL_MCP_BEARER_TOKEN',
    })).toThrow('Invalid Codex MCP server URL');
    expect(() => buildCodexHttpServerSection({
      url: 'http://127.0.0.1:8765/mcp',
      bearerTokenEnvVar: 'MAIL-MCP-TOKEN',
    })).toThrow('Invalid bearer token environment variable');
  });

  it('handles a quoted mail table name', () => {
    const source = '[mcp_servers."mail"]\r\ncommand = "old"\r\n\r\n[features]\r\nfoo = true\r\n';
    const updated = upsertCodexServer(source, buildMailMcpNpxArgs(['--confirm'], tempDir));

    expect(updated).not.toContain('command = "old"');
    expect(updated).toContain('[features]\r\nfoo = true');
    expect(updated).toContain('[mcp_servers.mail]\r\ncommand = "npx"');
  });

  it.each(['"""', "'''"])('preserves apparent table headers inside multiline %s strings', delimiter => {
    const source = ['instructions = ' + delimiter, '[mcp_servers.mail]', 'command = "example, not config"',
      '[features]', delimiter, '', '[mcp_servers.mail]', 'command = "old"',
      'notes = ' + delimiter, '[features.fake]', delimiter, '', '[features]', 'enabled = true', '',
    ].join('\n');
    const updated = upsertCodexServer(source, ['mail-mcp']);
    const before = parse(source), after = parse(updated);
    expect(after.instructions).toBe(before.instructions);
    expect(after.features).toEqual(before.features);
    expect((after.mcp_servers as any).mail.command).toBe('npx');
  });

  it('preserves BOM, CRLF and quoted keys with Unicode escapes', () => {
    const source = '\uFEFFinstructions = "literal \\\" text" # """\r\n["mcp_servers" . "m\\u0061il"]\r\ncommand = "old"\r\n[features]\r\nenabled = true\r\n';
    const updated = upsertCodexServer(source, ['mail-mcp']);
    expect(updated.startsWith('\uFEFF')).toBe(true);
    expect(updated).not.toContain('command = "old"');
    expect(updated).toContain('[features]\r\nenabled = true');
  });

  it('does not rewrite an unchanged config', async () => {
    const npxArgs = buildMailMcpNpxArgs(['--confirm'], tempDir);
    await installCodex(configPath, npxArgs);
    const result = await installCodex(configPath, npxArgs);

    expect(result).toEqual({ configPath, changed: false });
  });

  it('refuses to overwrite malformed TOML', async () => {
    const source = '[mcp_servers.mail\ncommand = "broken"\n';
    await mkdir(join(tempDir, '.codex'), { recursive: true });
    await writeFile(configPath, source, 'utf8');

    await expect(
      installCodex(configPath, buildMailMcpNpxArgs(['--confirm'], tempDir))
    ).rejects.toThrow(/Invalid existing Codex config/);
    expect(await readFile(configPath, 'utf8')).toBe(source);
  });

  it('installs and updates the bundled Codex skill without losing the previous file', async () => {
    const codexHome = join(tempDir, '.codex');
    const first = await installCodexSkill(codexHome);
    const installed = await readFile(first.skillPath, 'utf8');

    expect(first).toMatchObject({
      skillPath: join(codexHome, 'skills', 'mail-mcp', 'SKILL.md'),
      changed: true,
    });
    expect(installed).toContain('name: mail-mcp');
    expect(installed).toContain('do not invent offsets');

    expect(await installCodexSkill(codexHome)).toEqual({
      skillPath: first.skillPath,
      changed: false,
    });

    await writeFile(first.skillPath, 'local customization\n', 'utf8');
    expect((await installCodexSkill(codexHome)).changed).toBe(false);
    const updated = await installCodexSkill(codexHome, { replaceExisting: true });
    expect(await readFile(updated.backupPath!, 'utf8')).toBe('local customization\n');
    expect(await readFile(updated.skillPath, 'utf8')).toBe(installed);
  });

  it('restores the previous skill when config validation fails', async () => {
    const codexHome = join(tempDir, '.codex');
    const skillPath = join(codexHome, 'skills', 'mail-mcp', 'SKILL.md');
    const invalidConfig = '[mcp_servers.mail\ncommand = "broken"\n';
    await mkdir(join(codexHome, 'skills', 'mail-mcp'), { recursive: true });
    await writeFile(skillPath, 'local skill\n', 'utf8');
    await writeFile(`${skillPath}.mail-mcp.bak`, 'older skill backup\n', 'utf8');
    await writeFile(configPath, invalidConfig, 'utf8');

    await expect(installCodexBundle(configPath, codexHome, {
      transport: 'stdio',
      replaceSkill: true,
      npxArgs: buildMailMcpNpxArgs(runtimeArgs, tempDir),
    })).rejects.toThrow(/Invalid existing Codex config/);

    expect(await readFile(skillPath, 'utf8')).toBe('local skill\n');
    expect(await readFile(`${skillPath}.mail-mcp.bak`, 'utf8')).toBe('older skill backup\n');
    expect(await readFile(configPath, 'utf8')).toBe(invalidConfig);
  });

  it('can roll back config and skill after a later service failure', async () => {
    const codexHome = join(tempDir, '.codex');
    const skillPath = join(codexHome, 'skills', 'mail-mcp', 'SKILL.md');
    const originalConfig = 'model = "gpt-5"\n';
    await mkdir(join(codexHome, 'skills', 'mail-mcp'), { recursive: true });
    await writeFile(skillPath, 'local skill\n', 'utf8');
    await writeFile(`${skillPath}.mail-mcp.bak`, 'older skill backup\n', 'utf8');
    await writeFile(configPath, originalConfig, 'utf8');
    await writeFile(`${configPath}.mail-mcp.bak`, 'older config backup\n', 'utf8');

    const bundle = await installCodexBundle(configPath, codexHome, {
      transport: 'http',
      replaceSkill: true,
      options: {
        url: 'http://127.0.0.1:8765/mcp',
        bearerTokenEnvVar: 'MAIL_MCP_BEARER_TOKEN',
      },
    });
    await bundle.rollback();

    expect(await readFile(configPath, 'utf8')).toBe(originalConfig);
    expect(await readFile(`${configPath}.mail-mcp.bak`, 'utf8')).toBe('older config backup\n');
    expect(await readFile(skillPath, 'utf8')).toBe('local skill\n');
    expect(await readFile(`${skillPath}.mail-mcp.bak`, 'utf8')).toBe('older skill backup\n');
  });
});
