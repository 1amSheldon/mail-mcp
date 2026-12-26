import { copyFile, lstat, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parse } from 'smol-toml';
import { writeTextFileAtomic } from '../utils/atomic-write.js';

export const CODEX_MCP_SERVER_NAME = 'mail';
const CODEX_HTTP_REQUIREMENT_COMMENT = '# Set required to true to make Mail MCP a prerequisite for starting or resuming Codex.';

export interface CodexInstallResult {
  configPath: string;
  backupPath?: string;
  changed: boolean;
}

export interface CodexSkillInstallResult {
  skillPath: string;
  backupPath?: string;
  changed: boolean;
  skipped?: string;
  rollback?: () => Promise<void>;
}

export interface CodexHttpServerOptions {
  url: string;
  bearerTokenEnvVar: string;
}

export type CodexBundleServer =
  | {
      transport: 'stdio';
      skipSkill?: boolean;
      replaceSkill?: boolean;
      npxArgs: readonly string[];
      serverName?: string;
    }
  | {
      transport: 'http';
      skipSkill?: boolean;
      replaceSkill?: boolean;
      options: CodexHttpServerOptions;
      serverName?: string;
    };

export interface CodexBundleInstallResult {
  config: CodexInstallResult;
  skill: CodexSkillInstallResult;
  rollback: () => Promise<void>;
}

interface TextFileSnapshot {
  path: string;
  content?: string;
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function serverTable(line: string, serverName: string): boolean | undefined {
  if (!/^\s*\[/.test(line)) return undefined;
  try {
    // Let the TOML parser interpret quoted keys, escapes and table arrays.
    const parsed = parse(`${line}\n__mail_mcp_table_marker = true`);
    return Object.hasOwn((parsed.mcp_servers ?? {}) as object, serverName);
  } catch {
    return undefined;
  }
}

function advanceStringState(line: string, state: string | undefined): string | undefined {
  for (let index = 0; index < line.length; index++) {
    const character = line[index];
    if (!state) {
      if (character === '#') break;
      if (character !== '"' && character !== "'") continue;
      state = line.slice(index, index + 3) === character.repeat(3) ? character.repeat(3) : character;
      index += state.length - 1;
    } else {
      if (state[0] === '"' && character === '\\') { index++; continue; }
      if (state.length === 1 && character === state) { state = undefined; continue; }
      if (state.length === 3 && line.slice(index, index + 3) === state) {
        // TOML allows one or two literal quote characters immediately before
        // the closing delimiter (runs of four or five quotes).
        while (line[index + 1] === state[0]) index++;
        state = undefined;
      }
    }
  }
  return state;
}

function withoutTarget(source: string, serverName: string): unknown {
  const result = parse(source.replace(/^\uFEFF/, ''));
  const servers = result.mcp_servers;
  if (servers && typeof servers === 'object' && !Array.isArray(servers)) {
    delete (servers as Record<string, unknown>)[serverName];
    if (Object.keys(servers).length === 0) delete result.mcp_servers;
  }
  return result;
}

export function buildCodexServerSection(
  npxArgs: readonly string[],
  serverName: string = CODEX_MCP_SERVER_NAME
): string {
  if (!/^[A-Za-z0-9_-]+$/.test(serverName)) {
    throw new Error(`Invalid Codex MCP server name: ${serverName}`);
  }
  if (npxArgs.length === 0) {
    throw new Error('The npx argument list must not be empty.');
  }

  const args = npxArgs.map(tomlString).join(', ');
  return [
    `[mcp_servers.${serverName}]`,
    'command = "npx"',
    `args = [${args}]`,
    'enabled = true',
    'startup_timeout_sec = 30.0',
    'tool_timeout_sec = 300.0',
  ].join('\n');
}

export function buildCodexHttpServerSection(
  options: CodexHttpServerOptions,
  serverName: string = CODEX_MCP_SERVER_NAME,
  required = false
): string {
  if (!/^[A-Za-z0-9_-]+$/.test(serverName)) {
    throw new Error(`Invalid Codex MCP server name: ${serverName}`);
  }
  const url = new URL(options.url);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Invalid Codex MCP server URL: ${options.url}`);
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(options.bearerTokenEnvVar)) {
    throw new Error(`Invalid bearer token environment variable: ${options.bearerTokenEnvVar}`);
  }

  return [
    `[mcp_servers.${serverName}]`,
    `url = ${tomlString(url.toString())}`,
    `bearer_token_env_var = ${tomlString(options.bearerTokenEnvVar)}`,
    'enabled = true',
    CODEX_HTTP_REQUIREMENT_COMMENT,
    `required = ${required}`,
    'startup_timeout_sec = 15.0',
    'tool_timeout_sec = 300.0',
  ].join('\n');
}

function codexServer(config: Record<string, unknown>, serverName: string): Record<string, unknown> | undefined {
  return (config.mcp_servers as Record<string, Record<string, unknown>> | undefined)?.[serverName];
}

function updateLegacyCodexHttpSection(
  source: string,
  options: CodexHttpServerOptions,
  serverName: string
): string {
  const optionalSection = buildCodexHttpServerSection(options, serverName);
  const legacySection = optionalSection.replace(`${CODEX_HTTP_REQUIREMENT_COMMENT}\nrequired = false`, 'required = true');
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  const legacyBlock = legacySection.replace(/\n/g, newline);
  const blockStart = source.indexOf(legacyBlock);
  const blockEnd = blockStart + legacyBlock.length;
  if (blockStart < 0 || !['', '\n', '\uFEFF'].includes(source.charAt(blockStart - 1))) return source;
  if (blockEnd !== source.length && !source.startsWith(newline, blockEnd)) return source;
  const updated = source.slice(0, blockStart) + optionalSection.replace(/\n/g, newline) + source.slice(blockEnd);

  const config = parse(source.replace(/^\uFEFF/, ''));
  const server = codexServer(config, serverName);
  if (!server) return source;
  const managedOptions = { ...server };
  // Codex can add per-tool approval settings below the installer-managed connection table.
  if (typeof managedOptions.tools === 'object' && !Array.isArray(managedOptions.tools)) delete managedOptions.tools;
  if (!isDeepStrictEqual(managedOptions, { ...codexServer(parse(legacySection), serverName) })) return source;

  // Verify that the literal replacement changed exactly the target key, even if a multiline string
  // elsewhere in the file happens to contain a copy of the old block.
  server.required = false;
  return isDeepStrictEqual(parse(updated.replace(/^\uFEFF/, '')), config) ? updated : source;
}

export async function migrateLegacyCodexHttpRequirement(
  configPath: string,
  options: CodexHttpServerOptions
): Promise<boolean> {
  let source: string;
  try {
    if (!(await lstat(dirname(configPath))).isDirectory() || !(await lstat(configPath)).isFile()) return false;
    source = await readFile(configPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  const updated = updateLegacyCodexHttpSection(source, options, CODEX_MCP_SERVER_NAME);
  if (updated === source) return false;

  await copyFile(configPath, `${configPath}.mail-mcp-optional.bak`, constants.COPYFILE_EXCL).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  });
  if (await readFile(configPath, 'utf8') !== source) return false;
  await writeTextFileAtomic(configPath, updated);
  return true;
}

function upsertCodexServerSection(
  source: string,
  section: string,
  serverName: string
): string {
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  const kept: string[] = [];
  let skippingTarget = false;
  let stringState: string | undefined;
  const bom = source.startsWith('\uFEFF') ? '\uFEFF' : '';

  for (const line of source.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const header = stringState ? undefined : serverTable(line, serverName);
    if (header !== undefined) {
      skippingTarget = header;
    }
    stringState = advanceStringState(line, stringState);
    if (!skippingTarget) {
      kept.push(line);
    }
  }

  const base = kept.join(newline).trimEnd();
  const normalizedSection = section.replace(/\n/g, newline);
  const updated = `${bom}${base}${base === '' ? '' : `${newline}${newline}`}${normalizedSection}${newline}`;
  if (!isDeepStrictEqual(withoutTarget(source, serverName), withoutTarget(updated, serverName))) {
    throw new Error('Refusing to change Codex settings outside the requested MCP server.');
  }
  return updated;
}

export function upsertCodexServer(
  source: string,
  npxArgs: readonly string[],
  serverName: string = CODEX_MCP_SERVER_NAME
): string {
  return upsertCodexServerSection(
    source,
    buildCodexServerSection(npxArgs, serverName),
    serverName
  );
}

export function upsertCodexHttpServer(
  source: string,
  options: CodexHttpServerOptions,
  serverName: string = CODEX_MCP_SERVER_NAME
): string {
  const migrated = updateLegacyCodexHttpSection(source, options, serverName);
  if (migrated !== source) return migrated;
  const existing = codexServer(parse(source.replace(/^\uFEFF/, '')), serverName);
  const explicitlyRequired = existing?.required === true
    && existing.url === new URL(options.url).toString()
    && existing.bearer_token_env_var === options.bearerTokenEnvVar;
  return upsertCodexServerSection(
    source,
    buildCodexHttpServerSection(options, serverName, explicitlyRequired),
    serverName
  );
}

async function installCodexSection(
  configPath: string,
  update: (source: string) => string
): Promise<CodexInstallResult> {
  await mkdir(dirname(configPath), { recursive: true });

  let source = '';
  let fileExists = false;
  try {
    source = await readFile(configPath, 'utf8');
    fileExists = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }

  if (source.trim() !== '') {
    try {
      parse(source.replace(/^\uFEFF/, ''));
    } catch (error) {
      throw new Error(`Invalid existing Codex config at ${configPath}: ${(error as Error).message}`);
    }
  }

  const updated = update(source);
  try {
    parse(updated.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`Generated Codex config is invalid: ${(error as Error).message}`);
  }
  if (updated === source) {
    return { configPath, changed: false };
  }

  let backupPath: string | undefined;
  if (fileExists) {
    backupPath = `${configPath}.mail-mcp.bak`;
    await copyFile(configPath, backupPath);
  }

  await writeTextFileAtomic(configPath, updated);
  return { configPath, backupPath, changed: true };
}

export async function installCodex(
  configPath: string,
  npxArgs: readonly string[],
  serverName: string = CODEX_MCP_SERVER_NAME
): Promise<CodexInstallResult> {
  return installCodexSection(
    configPath,
    source => upsertCodexServer(source, npxArgs, serverName)
  );
}

export async function installCodexHttp(
  configPath: string,
  options: CodexHttpServerOptions,
  serverName: string = CODEX_MCP_SERVER_NAME
): Promise<CodexInstallResult> {
  return installCodexSection(
    configPath,
    source => upsertCodexHttpServer(source, options, serverName)
  );
}

export async function installCodexSkill(codexHome: string, options: { skip?: boolean; replaceExisting?: boolean } = {}): Promise<CodexSkillInstallResult> {
  const skillPath = getCodexSkillPath(codexHome);
  if (options.skip) return { skillPath, changed: false, skipped: 'Skill installation disabled' };
  // Check every managed path component, including dangling links. Never follow
  // a junction into a separately managed skill repository during installation.
  for (const path of [join(codexHome, 'skills'), dirname(skillPath), skillPath]) {
    try {
      if ((await lstat(path)).isSymbolicLink()) return { skillPath, changed: false, skipped: 'Externally managed linked skill' };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  const source = new URL('../../skills/mail-mcp/', import.meta.url);
  const references = (await readdir(new URL('references/', source), { withFileTypes: true }))
    .filter(entry => entry.isFile() && entry.name.endsWith('.md'))
    .map(entry => `references/${entry.name}`).sort();
  // Install the entrypoint last, after every linked reference is available.
  const files = [...references, 'SKILL.md'];
  const paths = files.map(file => join(dirname(skillPath), file));
  for (const path of [join(dirname(skillPath), 'references'), ...paths, ...paths.map(path => `${path}.mail-mcp.bak`)]) {
    try {
      if ((await lstat(path)).isSymbolicLink()) return { skillPath, changed: false, skipped: 'Externally managed linked skill' };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  const contents = await Promise.all(files.map(file => readFile(new URL(file, source), 'utf8')));
  const snapshots = await Promise.all(paths.map(snapshotTextFile));
  if (snapshots.every((snapshot, index) => snapshot.content === contents[index])) {
    return { skillPath, changed: false };
  }
  if (snapshots.some(snapshot => snapshot.content !== undefined) && !options.replaceExisting) {
    return { skillPath, changed: false, skipped: 'Existing skill preserved; update it through its source repository or explicitly replace it' };
  }
  const written: Array<{ before: TextFileSnapshot; installed: string }> = [];
  let rolledBack = false;
  const rollback = async () => {
    if (rolledBack) return;
    // Do not erase edits made after installation, or follow a newly linked path.
    for (const { before, installed } of written) {
      for (const path of [join(codexHome, 'skills'), dirname(skillPath), dirname(before.path), before.path]) {
        if ((await lstat(path)).isSymbolicLink()) throw new Error(`Skill rollback preserved a linked path: ${path}`);
      }
      if (await readFile(before.path, 'utf8') !== installed) throw new Error(`Skill rollback preserved a changed file: ${before.path}`);
    }
    for (const { before } of [...written].reverse()) await restoreTextFile(before);
    rolledBack = true;
  };
  let backupPath: string | undefined;
  try {
    for (const [index, snapshot] of snapshots.entries()) {
      if (snapshot.content === contents[index]) continue;
      await mkdir(dirname(snapshot.path), { recursive: true });
      if (snapshot.content !== undefined) {
        const backup = await snapshotTextFile(`${snapshot.path}.mail-mcp.bak`);
        await writeTextFileAtomic(backup.path, snapshot.content);
        written.push({ before: backup, installed: snapshot.content });
        if (snapshot.path === skillPath) backupPath = backup.path;
      }
      await writeTextFileAtomic(snapshot.path, contents[index]);
      written.push({ before: snapshot, installed: contents[index] });
    }
  } catch (error) {
    try { await rollback(); }
    catch (rollbackError) { throw new AggregateError([error, rollbackError], 'Skill installation and rollback failed'); }
    throw error;
  }
  return { skillPath, backupPath, changed: true, rollback };
}

export function getCodexSkillPath(codexHome: string): string {
  return join(codexHome, 'skills', 'mail-mcp', 'SKILL.md');
}

async function snapshotTextFile(path: string): Promise<TextFileSnapshot> {
  try {
    return { path, content: await readFile(path, 'utf8') };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { path };
    }
    throw error;
  }
}

async function restoreTextFile(snapshot: TextFileSnapshot): Promise<void> {
  if (snapshot.content === undefined) {
    await rm(snapshot.path, { force: true });
    return;
  }
  await writeTextFileAtomic(snapshot.path, snapshot.content);
}

async function restoreCodexBundle(snapshots: readonly TextFileSnapshot[]): Promise<void> {
  const failures: Error[] = [];
  for (const snapshot of snapshots) {
    try {
      await restoreTextFile(snapshot);
    } catch (error) {
      failures.push(error as Error);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, 'Failed to restore the previous Codex installation');
  }
}

export async function installCodexBundle(
  configPath: string,
  codexHome: string,
  server: CodexBundleServer
): Promise<CodexBundleInstallResult> {
  const snapshots = await Promise.all([
    configPath,
    `${configPath}.mail-mcp.bak`,
  ].map(snapshotTextFile));

  let skillRollback: (() => Promise<void>) | undefined;
  const rollback = async () => {
    const results = await Promise.allSettled([restoreCodexBundle(snapshots), skillRollback?.()]);
    const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (errors.length) throw new AggregateError(errors.map(result => result.reason), 'Installation rollback failed');
  };

  try {
    const skill = await installCodexSkill(codexHome, {
      skip: server.skipSkill,
      replaceExisting: server.replaceSkill,
    });
    // Default policy creates only absent skills. Existing/linked/skipped files
    // are never read for rollback or written by it.
    skillRollback = skill.rollback;
    const config = server.transport === 'http'
      ? await installCodexHttp(configPath, server.options, server.serverName)
      : await installCodex(configPath, server.npxArgs, server.serverName);

    return {
      config,
      skill,
      rollback,
    };
  } catch (error) {
    try {
      await rollback();
    } catch (rollbackError) {
      throw new AggregateError(
        [error as Error, rollbackError as Error],
        'Codex installation failed and the previous files could not be fully restored'
      );
    }
    throw error;
  }
}
