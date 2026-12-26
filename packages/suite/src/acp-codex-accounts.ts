import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { AcpStoreError, assertNoSymlinkEscape } from './acp-store.js';
import type { AcpAgentConfig, CodexSlot } from './acp-types.js';

// Only the preference belongs to Suite. Codex owns both login stores and all their contents.
function preferencePath(profileDir: string, create = false) {
  return assertNoSymlinkEscape(join(profileDir, 'omnisurge', 'codex-default'), create);
}

export function supportsCodexAccounts(agent: AcpAgentConfig): boolean {
  return agent.id === 'codex' && agent.builtIn && !agent.credentialBindings.length &&
    !Object.keys(agent.env).some(key => ['CODEX_HOME', 'DEFAULT_AUTH_REQUEST', 'MODEL_PROVIDER'].includes(key.toUpperCase()));
}

export async function readCodexDefault(profileDir: string): Promise<CodexSlot> {
  const path = await preferencePath(profileDir);
  try {
    const value = (await readFile(path, 'utf8')).trim();
    if (value === 'local' || value === 'second') return value;
    throw new AcpStoreError('ACP_STORE_CORRUPT', 'Invalid Codex account selection.');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'local';
    throw error;
  }
}

export async function setCodexDefault(profileDir: string, slot: CodexSlot): Promise<void> {
  const path = await preferencePath(profileDir, true);
  const tmp = path + '.' + randomUUID();
  try {
    await writeFile(tmp, slot + '\n', {flag:'wx', mode:0o600});
    await rename(tmp, path);
  } finally {
    await rm(tmp, {force:true});
  }
}

export async function codexSecondHome(profileDir: string, create = false): Promise<string | null> {
  const home = join(dirname(await preferencePath(profileDir, create)), 'codex-second');
  if (create) await mkdir(home, {recursive:true, mode:0o700});
  const info = await lstat(home).catch(error => {
    if (error.code === 'ENOENT' && !create) return null;
    throw error;
  });
  if (!info) return null;
  if (!info.isDirectory() || (process.platform !== 'win32' && (info.mode & 0o777) !== 0o700)) {
    throw new AcpStoreError('ACP_PROFILE_PATH_UNSAFE', 'Codex requires a private directory.');
  }
  return home;
}

export async function prepareCodexHome(profileDir: string): Promise<string> {
  const home = await codexSecondHome(profileDir, true);
  if (!home) throw new AcpStoreError('ACP_STORE_IO_FAILED', 'Cannot prepare Codex account.');
  return home;
}

/** Omit the slot only for a new task. A continuation must never inherit a later default. */
export async function resolveCodexAccount(
  agent: AcpAgentConfig, profileDir: string | null, slot?: CodexSlot,
): Promise<{agent:AcpAgentConfig; slot:CodexSlot}> {
  if (slot === 'local' || agent.id !== 'codex') return {agent, slot:'local'};
  if (supportsCodexAccounts(agent) && profileDir) {
    const selected = slot ?? await readCodexDefault(profileDir);
    if (selected === 'local') return {agent, slot:selected};
    const home = await codexSecondHome(profileDir);
    if (home) return {agent:{...agent, env:{...agent.env, CODEX_HOME:home}}, slot:'second'};
  } else if (!slot) {
    return {agent, slot:'local'};
  }
  throw new AcpStoreError('ACP_ACCOUNT_UNSUPPORTED', 'Codex account is unavailable.');
}
