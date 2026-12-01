import { execFile as nodeExecFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { redactSshSecrets } from './ssh-store.js';
import type { SshTestCode } from './ssh-types.js';

export const DEFAULT_SSH_COMMAND_TIMEOUT_MS = 30_000;
export const MIN_SSH_COMMAND_TIMEOUT_MS = 1_000;
export const MAX_SSH_COMMAND_TIMEOUT_MS = 120_000;
export const DEFAULT_SSH_MAX_OUTPUT_BYTES = 65_536;

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: {
    encoding?: BufferEncoding;
    timeout?: number;
    maxBuffer?: number;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    windowsHide?: boolean;
  },
  callback: (error: (Error & { code?: string | number | null; killed?: boolean; signal?: string | null }) | null, stdout: string, stderr: string) => void,
) => unknown;

export interface ScannedHostKey {
  algorithm: string;
  publicKey: string;
  fingerprint: string;
  knownHostLine: string;
}

export interface HostKeyProbeResult {
  ok: boolean;
  code: Extract<SshTestCode, 'OK' | 'DNS_FAILED' | 'TCP_TIMEOUT' | 'TIMEOUT'>;
  keys: ScannedHostKey[];
  banner: string | null;
  diagnostic: string | null;
}

export interface ExtractedPublicKey {
  algorithm: string;
  publicKey: string;
  fingerprint: string;
}

export interface GeneratedKeyPair {
  privateKeyPem: string;
  publicKey: string;
  fingerprint: string;
}

export interface RunSshCommandInput {
  host: string;
  port: number;
  user: string;
  knownHostLine: string;
  privateKeyPem: string;
  passphrase?: string;
  command: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
}

export interface RunSshCommandOutput {
  ok: boolean;
  code: SshTestCode | null;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  durationMs: number;
  diagnostic: string | null;
}

export interface SshTransport {
  probeHostKey(host: string, port: number, signal?: AbortSignal): Promise<HostKeyProbeResult>;
  extractPublicKeyAndFingerprint(
    privateKeyPem: string,
    passphrase: string | undefined,
    signal?: AbortSignal,
  ): Promise<ExtractedPublicKey>;
  generateEd25519KeyPair(comment: string, signal?: AbortSignal): Promise<GeneratedKeyPair>;
  runSshCommand(input: RunSshCommandInput): Promise<RunSshCommandOutput>;
}

export interface SshTransportDeps {
  execFile?: ExecFileFn;
  now?: () => number;
  tempRoot?: () => string;
}

const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';
const KEY_ALG_PREFERENCE = new Map<string, number>([
  ['ssh-ed25519', 0],
  ['sk-ssh-ed25519@openssh.com', 1],
  ['ecdsa-sha2-nistp256', 2],
  ['ecdsa-sha2-nistp384', 3],
  ['ecdsa-sha2-nistp521', 4],
  ['rsa-sha2-512', 5],
  ['rsa-sha2-256', 6],
  ['ssh-rsa', 7],
]);

export function fingerprintFromPublicKeyBase64(base64Key: string): string {
  const blob = Buffer.from(base64Key, 'base64');
  if (blob.length === 0) throw new Error('empty public key blob');
  return 'SHA256:' + createHash('sha256').update(blob).digest('base64').replace(/=+$/, '');
}

export function parsePublicKeyLine(line: string): ExtractedPublicKey {
  const trimmed = line.trim();
  const parts = trimmed.split(/\s+/);
  if (parts.length < 2 || !/^[A-Za-z0-9._@-]+$/.test(parts[0]!) || !/^[A-Za-z0-9+/]+=*$/.test(parts[1]!)) {
    throw new Error('invalid OpenSSH public key line');
  }
  const algorithm = parts[0]!;
  const fingerprint = fingerprintFromPublicKeyBase64(parts[1]!);
  return { algorithm, publicKey: trimmed, fingerprint };
}

export function formatKnownHostTarget(host: string, port: number): string {
  return port === 22 ? host : `[${host}]:${String(port)}`;
}

export function pickPreferredHostKey(keys: readonly ScannedHostKey[]): ScannedHostKey | null {
  if (keys.length === 0) return null;
  const sorted = [...keys].sort((a, b) => {
    const rankA = KEY_ALG_PREFERENCE.get(a.algorithm) ?? 99;
    const rankB = KEY_ALG_PREFERENCE.get(b.algorithm) ?? 99;
    return rankA - rankB;
  });
  return sorted[0]!;
}

function minimalChildEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/local/bin',
    LANG: 'C.UTF-8',
    LC_ALL: 'C',
  };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  if (process.env.COMSPEC) env.COMSPEC = process.env.COMSPEC;
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function classifyExecSshFailure(
  error: (Error & { code?: string | number | null; killed?: boolean; signal?: string | null }) | null,
  stderr: string,
  aborted: boolean,
  forRemoteCommand = false,
): SshTestCode {
  if (aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
    return 'TIMEOUT';
  }
  if (error?.killed && (error.signal === 'SIGTERM' || error.signal === 'SIGKILL')) {
    return 'TIMEOUT';
  }
  // OpenSSH ssh(1) exits 255 for transport/host-key/auth failures; 1..254 come from the remote command itself.
  // Non-ssh tools like ssh-keyscan exit 1 on failures and must still classify from stderr.
  if (forRemoteCommand && typeof error?.code === 'number' && error.code !== 255) {
    return 'REMOTE_COMMAND_FAILED';
  }
  const text = `${stderr}\n${error?.message ?? ''}`;
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed/i.test(text)) {
    return 'HOST_KEY_MISMATCH';
  }
  if (
    /Could not resolve hostname|nodename nor servname|Name or service not known|Temporary failure in name resolution|no address associated|getaddrinfo/i.test(
      text,
    )
  ) {
    return 'DNS_FAILED';
  }
  if (
    /Connection timed out|Operation timed out|Connection refused|Network is unreachable|No route to host|Host is down|Broken pipe|Connection reset|Connection closed by remote host|ssh_exchange_identification|kex_exchange_identification|banner exchange/i.test(
      text,
    )
  ) {
    return 'TCP_TIMEOUT';
  }
  if (/No more authentication methods to continue|Authentication method.*not supported|Unsupported authentication/i.test(text)) {
    return 'AUTH_METHOD_UNSUPPORTED';
  }
  if (
    /Permission denied|incorrect passphrase|Load key.*bad decrypt|Load key.*error in libcrypto|publickey/i.test(text)
  ) {
    return 'AUTH_FAILED';
  }
  return 'REMOTE_COMMAND_FAILED';
}

function truncateUtf8(text: string, maxBytes: number): { value: string; truncated: boolean } {
  if (maxBytes <= 0) return { value: '', truncated: Buffer.byteLength(text, 'utf8') > 0 };
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return { value: text, truncated: false };
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return { value: buf.subarray(0, end).toString('utf8'), truncated: true };
}

function boundCapturedOutput(
  rawStdout: string,
  rawStderr: string,
  maxOutputBytes: number,
  secrets: readonly (string | undefined | null)[],
): { stdout: string; stderr: string; truncated: boolean } {
  const cleanOut = redactSshSecrets(rawStdout, secrets);
  const cleanErr = redactSshSecrets(rawStderr, secrets);
  const outBytes = Buffer.byteLength(cleanOut, 'utf8');
  const errBytes = Buffer.byteLength(cleanErr, 'utf8');
  if (outBytes + errBytes <= maxOutputBytes) {
    return { stdout: cleanOut, stderr: cleanErr, truncated: false };
  }
  const outSlice = truncateUtf8(cleanOut, maxOutputBytes);
  const remaining = Math.max(0, maxOutputBytes - Buffer.byteLength(outSlice.value, 'utf8'));
  const errSlice = truncateUtf8(cleanErr, remaining);
  return {
    stdout: outSlice.value,
    stderr: errSlice.value,
    truncated: true,
  };
}

async function wipeAndRemoveDir(dir: string, files: readonly string[]): Promise<void> {
  for (const file of files) {
    try {
      const info = await stat(file);
      if (info.isFile() && info.size > 0) {
        await writeFile(file, Buffer.alloc(info.size, 0), { mode: 0o600 });
      }
    } catch {
      // File may never have been created; ignore and proceed to rm.
    }
  }
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);
}

async function createAskpassHelper(
  tempDir: string,
  passphrase: string | undefined,
): Promise<{ envExtra: Record<string, string>; createdFiles: string[] }> {
  const hasPass = typeof passphrase === 'string' && passphrase.length > 0;
  if (process.platform === 'win32') {
    const askpassPath = join(tempDir, 'askpass.cmd');
    if (hasPass) {
      const passFile = join(tempDir, 'pass.txt');
      await writeFile(passFile, passphrase, { encoding: 'utf8', mode: 0o600 });
      await writeFile(
        askpassPath,
        '@echo off\r\n"%OMNISURGE_NODE%" -e "process.stdout.write(require(\'fs\').readFileSync(process.env.OMNISURGE_SSH_PASS_FILE,\'utf8\'))"\r\n',
        { encoding: 'utf8', mode: 0o700 },
      );
      return {
        envExtra: {
          DISPLAY: 'none',
          SSH_ASKPASS: askpassPath,
          SSH_ASKPASS_REQUIRE: 'force',
          OMNISURGE_SSH_PASS_FILE: passFile,
          OMNISURGE_NODE: process.execPath,
          ELECTRON_RUN_AS_NODE: '1',
        },
        createdFiles: [passFile, askpassPath],
      };
    }
    await writeFile(askpassPath, '@echo off\r\nexit /b 1\r\n', { encoding: 'utf8', mode: 0o700 });
    return {
      envExtra: {
        DISPLAY: 'none',
        SSH_ASKPASS: askpassPath,
        SSH_ASKPASS_REQUIRE: 'force',
      },
      createdFiles: [askpassPath],
    };
  }

  const askpassPath = join(tempDir, 'askpass.sh');
  if (hasPass) {
    const passFile = join(tempDir, 'pass.txt');
    await writeFile(passFile, passphrase, { encoding: 'utf8', mode: 0o600 });
    await chmod(passFile, 0o600);
    await writeFile(askpassPath, '#!/bin/sh\nexec /bin/cat "$OMNISURGE_SSH_PASS_FILE"\n', {
      encoding: 'utf8',
      mode: 0o700,
    });
    await chmod(askpassPath, 0o700);
    return {
      envExtra: {
        DISPLAY: 'none',
        SSH_ASKPASS: askpassPath,
        SSH_ASKPASS_REQUIRE: 'force',
        OMNISURGE_SSH_PASS_FILE: passFile,
      },
      createdFiles: [passFile, askpassPath],
    };
  }

  await writeFile(askpassPath, '#!/bin/sh\nexit 1\n', { encoding: 'utf8', mode: 0o700 });
  await chmod(askpassPath, 0o700);
  return {
    envExtra: {
      DISPLAY: 'none',
      SSH_ASKPASS: askpassPath,
      SSH_ASKPASS_REQUIRE: 'force',
    },
    createdFiles: [askpassPath],
  };
}

function runExecFile(
  execFileFn: ExecFileFn,
  file: string,
  args: readonly string[],
  options: {
    timeout?: number;
    maxBuffer?: number;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
  },
): Promise<{
  error: (Error & { code?: string | number | null; killed?: boolean; signal?: string | null }) | null;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolve) => {
    if (options.signal?.aborted) {
      const err = Object.assign(new Error('Aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
      resolve({ error: err, stdout: '', stderr: '' });
      return;
    }
    execFileFn(
      file,
      args,
      {
        encoding: 'utf8',
        timeout: options.timeout,
        maxBuffer: options.maxBuffer,
        env: options.env,
        signal: options.signal,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        resolve({
          error: error ?? null,
          stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
          stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
        });
      },
    );
  });
}

export function createSshTransport(deps: SshTransportDeps = {}): SshTransport {
  const execFileFn: ExecFileFn = deps.execFile ?? (nodeExecFile as unknown as ExecFileFn);
  const now = deps.now ?? (() => Date.now());
  const tempRoot = deps.tempRoot ?? tmpdir;

  const makePrivateTempDir = async (): Promise<string> => {
    const dir = await mkdtemp(join(tempRoot(), 'omnisurge-ssh-'));
    if (process.platform !== 'win32') {
      await chmod(dir, 0o700);
    }
    return dir;
  };

  return {
    async probeHostKey(host, port, signal): Promise<HostKeyProbeResult> {
      const args = ['-p', String(port), '-T', '8', '--', host];
      const { error, stdout, stderr } = await runExecFile(execFileFn, 'ssh-keyscan', args, {
        timeout: 12_000,
        maxBuffer: 512 * 1024,
        env: minimalChildEnv(),
        signal,
      });
      const combinedText = `${stdout}\n${stderr}`;
      const bannerMatch = /^#\s+\S+\s+(SSH-\d+\.\d+-[^\r\n]+)/m.exec(combinedText);
      const banner = bannerMatch ? bannerMatch[1]!.trim() : null;

      const keys: ScannedHostKey[] = [];
      const hostTarget = formatKnownHostTarget(host, port);
      for (const rawLine of stdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (line.length === 0 || line.startsWith('#')) continue;
        const parts = line.split(/\s+/);
        if (parts.length < 3) continue;
        const algorithm = parts[1]!;
        const base64Key = parts[2]!;
        if (!/^[A-Za-z0-9._@-]+$/.test(algorithm) || !/^[A-Za-z0-9+/]+=*$/.test(base64Key)) continue;
        try {
          const fingerprint = fingerprintFromPublicKeyBase64(base64Key);
          keys.push({
            algorithm,
            publicKey: `${algorithm} ${base64Key}`,
            fingerprint,
            knownHostLine: `${hostTarget} ${algorithm} ${base64Key}`,
          });
        } catch {
          // Ignore malformed key lines from keyscan.
        }
      }

      if (keys.length > 0) {
        return { ok: true, code: 'OK', keys, banner, diagnostic: null };
      }
      if (signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
        return { ok: false, code: 'TIMEOUT', keys: [], banner, diagnostic: 'host key scan timed out or was aborted' };
      }
      const classified = classifyExecSshFailure(error, stderr, false);
      const code = classified === 'DNS_FAILED' ? 'DNS_FAILED' : 'TCP_TIMEOUT';
      return {
        ok: false,
        code,
        keys: [],
        banner,
        diagnostic: redactSshSecrets(stderr.trim() || error?.message || 'ssh-keyscan failed'),
      };
    },

    async extractPublicKeyAndFingerprint(privateKeyPem, passphrase, signal): Promise<ExtractedPublicKey> {
      const normalizedPem = privateKeyPem.endsWith('\n') ? privateKeyPem : `${privateKeyPem}\n`;
      const tempDir = await makePrivateTempDir();
      const keyFile = join(tempDir, 'id_key');
      const pubFile = join(tempDir, 'id_key.pub');
      const createdFiles = [keyFile, pubFile];
      try {
        await writeFile(keyFile, normalizedPem, { encoding: 'utf8', mode: 0o600 });
        if (process.platform !== 'win32') await chmod(keyFile, 0o600);
        const askpass = await createAskpassHelper(tempDir, passphrase);
        createdFiles.push(...askpass.createdFiles);

        const yRes = await runExecFile(execFileFn, 'ssh-keygen', ['-y', '-f', keyFile], {
          timeout: 10_000,
          maxBuffer: 256 * 1024,
          env: minimalChildEnv(askpass.envExtra),
          signal,
        });
        if (yRes.error !== null || yRes.stdout.trim().length === 0) {
          const detail = redactSshSecrets(
            yRes.stderr.trim() || yRes.error?.message || 'failed to read private key',
            [privateKeyPem, passphrase],
          );
          throw new Error(detail);
        }
        const publicKeyLine = yRes.stdout.trim().split(/\r?\n/)[0]!.trim();
        await writeFile(pubFile, `${publicKeyLine}\n`, { encoding: 'utf8', mode: 0o600 });

        const lfRes = await runExecFile(execFileFn, 'ssh-keygen', ['-lf', pubFile], {
          timeout: 10_000,
          maxBuffer: 64 * 1024,
          env: minimalChildEnv(),
          signal,
        });
        const parsed = parsePublicKeyLine(publicKeyLine);
        if (lfRes.error === null) {
          const match = /\b(SHA256:[A-Za-z0-9+/=]+)/.exec(lfRes.stdout);
          if (match && match[1] !== parsed.fingerprint) {
            throw new Error('fingerprint verification mismatch');
          }
        }
        return parsed;
      } finally {
        await wipeAndRemoveDir(tempDir, createdFiles);
      }
    },

    async generateEd25519KeyPair(comment, signal): Promise<GeneratedKeyPair> {
      const safeComment = comment.replace(/[^A-Za-z0-9._@:-]/g, '_').slice(0, 64) || 'omnisurge';
      const tempDir = await makePrivateTempDir();
      const keyFile = join(tempDir, 'id_ed25519');
      const pubFile = `${keyFile}.pub`;
      try {
        const genRes = await runExecFile(
          execFileFn,
          ['ssh-keygen', '-t', 'ed25519', '-N', '', '-C', safeComment, '-f', keyFile][0]!,
          ['-t', 'ed25519', '-N', '', '-C', safeComment, '-f', keyFile],
          {
            timeout: 15_000,
            maxBuffer: 256 * 1024,
            env: minimalChildEnv(),
            signal,
          },
        );
        if (genRes.error !== null) {
          throw new Error(redactSshSecrets(genRes.stderr.trim() || genRes.error.message || 'ssh-keygen failed'));
        }
        const privateKeyPem = await readFile(keyFile, 'utf8');
        const publicKey = (await readFile(pubFile, 'utf8')).trim();
        const parsed = parsePublicKeyLine(publicKey);

        const lfRes = await runExecFile(execFileFn, 'ssh-keygen', ['-lf', pubFile], {
          timeout: 10_000,
          maxBuffer: 64 * 1024,
          env: minimalChildEnv(),
          signal,
        });
        if (lfRes.error !== null) {
          throw new Error(redactSshSecrets(lfRes.stderr.trim() || lfRes.error.message || 'ssh-keygen -lf failed'));
        }
        const match = /\b(SHA256:[A-Za-z0-9+/=]+)/.exec(lfRes.stdout);
        const fingerprint = match ? match[1]! : parsed.fingerprint;
        return { privateKeyPem, publicKey, fingerprint };
      } finally {
        await wipeAndRemoveDir(tempDir, [keyFile, pubFile]);
      }
    },

    async runSshCommand(input): Promise<RunSshCommandOutput> {
      const startedAt = now();
      const timeoutMs =
        typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs)
          ? Math.min(MAX_SSH_COMMAND_TIMEOUT_MS, Math.max(MIN_SSH_COMMAND_TIMEOUT_MS, Math.trunc(input.timeoutMs)))
          : DEFAULT_SSH_COMMAND_TIMEOUT_MS;
      const maxOutputBytes =
        typeof input.maxOutputBytes === 'number' && Number.isFinite(input.maxOutputBytes) && input.maxOutputBytes > 0
          ? Math.trunc(input.maxOutputBytes)
          : DEFAULT_SSH_MAX_OUTPUT_BYTES;
      const hasPassphrase = typeof input.passphrase === 'string' && input.passphrase.length > 0;
      const normalizedPem = input.privateKeyPem.endsWith('\n') ? input.privateKeyPem : `${input.privateKeyPem}\n`;

      const tempDir = await makePrivateTempDir();
      const keyFile = join(tempDir, 'id_key');
      const knownHostsFile = join(tempDir, 'known_hosts');
      const createdFiles = [keyFile, knownHostsFile];

      try {
        await writeFile(keyFile, normalizedPem, { encoding: 'utf8', mode: 0o600 });
        await writeFile(knownHostsFile, `${input.knownHostLine.trim()}\n`, { encoding: 'utf8', mode: 0o600 });
        if (process.platform !== 'win32') {
          await chmod(keyFile, 0o600);
          await chmod(knownHostsFile, 0o600);
        }

        const askpass = await createAskpassHelper(tempDir, input.passphrase);
        createdFiles.push(...askpass.createdFiles);

        const args = [
          '-F',
          NULL_DEVICE,
          '-p',
          String(input.port),
          '-l',
          input.user,
          '-i',
          keyFile,
          '-o',
          'StrictHostKeyChecking=yes',
          '-o',
          `UserKnownHostsFile="${knownHostsFile.replace(/%/g, '%%')}"`,
          '-o',
          `GlobalKnownHostsFile=${NULL_DEVICE}`,
          '-o',
          'IdentitiesOnly=yes',
          '-o',
          'PreferredAuthentications=publickey',
          '-o',
          'PubkeyAuthentication=yes',
          '-o',
          'PasswordAuthentication=no',
          '-o',
          'KbdInteractiveAuthentication=no',
          '-o',
          'NumberOfPasswordPrompts=0',
          '-o',
          'ConnectTimeout=10',
          '-o',
          `BatchMode=${hasPassphrase ? 'no' : 'yes'}`,
          '--',
          input.host,
          input.command,
        ];

        const secrets = [input.privateKeyPem, input.passphrase];
        const { error, stdout, stderr } = await runExecFile(execFileFn, 'ssh', args, {
          timeout: timeoutMs,
          maxBuffer: Math.max(maxOutputBytes * 16, 4 * 1024 * 1024),
          env: minimalChildEnv(hasPassphrase ? askpass.envExtra : { ...askpass.envExtra, SSH_ASKPASS_REQUIRE: 'never' }),
          signal: input.signal,
        });

        const durationMs = Math.max(0, now() - startedAt);
        const bounded = boundCapturedOutput(stdout, stderr, maxOutputBytes, secrets);
        const aborted = Boolean(input.signal?.aborted);

        if (error === null) {
          return {
            ok: true,
            code: null,
            exitCode: 0,
            stdout: bounded.stdout,
            stderr: bounded.stderr,
            truncated: bounded.truncated,
            durationMs,
            diagnostic: null,
          };
        }

        if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || error.code === 'ERR_CHILD_PROCESS_MAX_BUFFER') {
          return {
            ok: false,
            code: 'REMOTE_COMMAND_FAILED',
            exitCode: null,
            stdout: bounded.stdout,
            stderr: bounded.stderr,
            truncated: true,
            durationMs,
            diagnostic: 'output exceeded capture buffer limit',
          };
        }

        const exitCode = typeof error.code === 'number' ? error.code : null;
        const classified = classifyExecSshFailure(error, bounded.stderr, aborted, true);
        return {
          ok: false,
          code: classified,
          exitCode,
          stdout: bounded.stdout,
          stderr: bounded.stderr,
          truncated: bounded.truncated,
          durationMs,
          diagnostic: redactSshSecrets(
            bounded.stderr.trim() || error.message || 'ssh command failed',
            secrets,
          ),
        };
      } finally {
        await wipeAndRemoveDir(tempDir, createdFiles);
      }
    },
  };
}
