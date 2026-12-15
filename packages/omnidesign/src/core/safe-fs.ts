import { constants as fsConstants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { extname, isAbsolute, relative } from 'node:path';
import { OmniDesignValidationError } from './schema.js';

export const MAX_HTML_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_SHARED_ASSET_BYTES = 2 * 1024 * 1024;
export const MAX_SOURCE_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_CONFIG_FILE_BYTES = 128 * 1024;

export const CODE_FILE_EXTS = ['.ts', '.tsx', '.js', '.jsx', '.mjs'] as const;
export const JSON_FILE_EXTS = ['.json'] as const;
export const CSS_FILE_EXTS = ['.css'] as const;
export const JS_FILE_EXTS = ['.js', '.mjs'] as const;
export const HTML_FILE_EXTS = ['.html', '.htm'] as const;

const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;

export function assertSafeAbsolutePathString(
  candidatePath: unknown,
  fieldLabel: string,
  errorCode: string,
): string {
  if (typeof candidatePath !== 'string' || !candidatePath.trim()) {
    throw new OmniDesignValidationError(errorCode, `${fieldLabel} must be a non-empty path string`);
  }
  const trimmed = candidatePath.trim();
  if (URL_SCHEME_RE.test(trimmed)) {
    throw new OmniDesignValidationError(errorCode, `${fieldLabel} must not be a URL`);
  }
  if (!isAbsolute(trimmed)) {
    throw new OmniDesignValidationError(errorCode, `${fieldLabel} must be an absolute path`);
  }
  return trimmed;
}

export interface SafeTextFileResult {
  realPath: string;
  content: string;
  bytes: number;
  mtimeMs: number;
  size: number;
}

export async function readSafeRegularTextFile(
  candidatePath: string,
  opts: {
    fieldLabel: string;
    pathErrorCode: string;
    sizeErrorCode: string;
    allowedExts: readonly string[];
    maxBytes: number;
  },
): Promise<SafeTextFileResult> {
  const trimmed = assertSafeAbsolutePathString(candidatePath, opts.fieldLabel, opts.pathErrorCode);
  const ext = extname(trimmed).toLowerCase();
  if (!opts.allowedExts.includes(ext)) {
    throw new OmniDesignValidationError(
      opts.pathErrorCode,
      `${opts.fieldLabel} must end with ${opts.allowedExts.join(' or ')}`,
    );
  }

  let handle;
  try {
    handle = await open(trimmed, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP') {
      throw new OmniDesignValidationError(opts.pathErrorCode, `${opts.fieldLabel} must not be a symlink`);
    }
    throw new OmniDesignValidationError(
      opts.pathErrorCode,
      `${opts.fieldLabel} cannot be opened (${code ?? 'ERR'})`,
    );
  }

  let content: string;
  let mtimeMs: number;
  let size: number;
  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      throw new OmniDesignValidationError(opts.pathErrorCode, `${opts.fieldLabel} must be a regular file`);
    }
    if (st.size > opts.maxBytes) {
      throw new OmniDesignValidationError(
        opts.sizeErrorCode,
        `${opts.fieldLabel} exceeds ${opts.maxBytes} bytes`,
      );
    }
    mtimeMs = st.mtimeMs;
    size = st.size;
    content = await handle.readFile('utf8');
  } finally {
    await handle.close();
  }

  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > opts.maxBytes) {
    throw new OmniDesignValidationError(
      opts.sizeErrorCode,
      `${opts.fieldLabel} exceeds ${opts.maxBytes} bytes`,
    );
  }

  const realPath = await realpath(trimmed);
  if (!opts.allowedExts.includes(extname(realPath).toLowerCase())) {
    throw new OmniDesignValidationError(
      opts.pathErrorCode,
      `${opts.fieldLabel} resolved target must end with ${opts.allowedExts.join(' or ')}`,
    );
  }

  return {
    realPath,
    content,
    bytes,
    mtimeMs,
    size,
  };
}

export async function validateSafeDirectory(
  candidatePath: unknown,
  fieldLabel: string,
  errorCode: string,
): Promise<{ realPath: string }> {
  const trimmed = assertSafeAbsolutePathString(candidatePath, fieldLabel, errorCode);
  const normalized = trimmed.length > 1 ? trimmed.replace(/[\\/]+$/, '') : trimmed;
  let st;
  try {
    st = await lstat(normalized);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    throw new OmniDesignValidationError(errorCode, `${fieldLabel} cannot be accessed (${code ?? 'ERR'})`);
  }
  if (st.isSymbolicLink()) {
    throw new OmniDesignValidationError(errorCode, `${fieldLabel} must not be a symlink`);
  }
  if (!st.isDirectory()) {
    throw new OmniDesignValidationError(errorCode, `${fieldLabel} must be a directory`);
  }
  const realPath = await realpath(normalized);
  return { realPath };
}

export function assertPathWithinRoot(
  candidateRealPath: string,
  rootRealPath: string,
  fieldLabel: string,
  errorCode: string,
): void {
  const rel = relative(rootRealPath, candidateRealPath);
  if (rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel)) {
    throw new OmniDesignValidationError(
      errorCode,
      `${fieldLabel} must stay within workspace root (${rootRealPath})`,
    );
  }
}
