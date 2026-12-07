/** Pure magic-bytes MIME sniffer and canonicalizer for image & attachment inputs. */

export type SniffedImageMediaType =
  | 'image/png'
  | 'image/jpeg'
  | 'image/webp'
  | 'image/gif'
  | 'image/bmp';

const MEDIA_TYPE_ALIASES: Readonly<Record<string, string>> = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'image/x-png': 'image/png',
  'image/x-ms-bmp': 'image/bmp',
};

function asciiAt(bytes: Uint8Array, offset: number, text: string): boolean {
  if (bytes.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

/** Normalize a declared MIME type string (strip parameters, lowercase, resolve common aliases). */
export function normalizeDeclaredMediaType(mediaType: string | undefined): string | null {
  if (typeof mediaType !== 'string') return null;
  const base = mediaType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (!base || !base.includes('/')) return null;
  return MEDIA_TYPE_ALIASES[base] ?? base;
}

/** Detect common raster image formats from magic bytes. */
export function sniffImageMediaType(bytes: Uint8Array): SniffedImageMediaType | null {
  if (bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.length >= 12 && asciiAt(bytes, 0, 'RIFF') && asciiAt(bytes, 8, 'WEBP')) {
    return 'image/webp';
  }
  if (bytes.length >= 6 && (asciiAt(bytes, 0, 'GIF87a') || asciiAt(bytes, 0, 'GIF89a'))) {
    return 'image/gif';
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return 'image/bmp';
  }
  return null;
}

/** Detect image, PDF, archive, audio, or container MIME types from leading magic bytes. */
export function sniffBinaryMediaType(bytes: Uint8Array): string | null {
  const image = sniffImageMediaType(bytes);
  if (image) return image;
  if (asciiAt(bytes, 0, '%PDF-')) return 'application/pdf';
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b &&
    ((bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06))) {
    return 'application/zip';
  }
  if (bytes.length >= 12 && asciiAt(bytes, 0, 'RIFF') && asciiAt(bytes, 8, 'WAVE')) {
    return 'audio/wav';
  }
  if (asciiAt(bytes, 0, 'OggS')) return 'audio/ogg';
  if (asciiAt(bytes, 0, 'fLaC')) return 'audio/flac';
  if (asciiAt(bytes, 0, 'ID3') || (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] === 0xfb || bytes[1] === 0xf3 || bytes[1] === 0xf2))) {
    return 'audio/mpeg';
  }
  if (bytes.length >= 12 && asciiAt(bytes, 4, 'ftyp')) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
    if (brand === 'heic' || brand === 'heix') return 'image/heic';
    if (brand === 'mif1') {
      const declaredBoxSize = ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
      const boxEnd = declaredBoxSize >= 16 ? Math.min(bytes.length, declaredBoxSize) : bytes.length;
      for (let off = 16; off + 4 <= boxEnd; off += 4) {
        const compat = String.fromCharCode(bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]);
        if (compat === 'avif' || compat === 'avis') return 'image/avif';
        if (compat === 'heic' || compat === 'heix') return 'image/heic';
      }
      return 'image/heif';
    }
    if (brand === 'M4A ') return 'audio/mp4';
    if (brand === 'isom' || brand === 'mp41' || brand === 'mp42') return 'video/mp4';
  }
  return null;
}

/**
 * Resolve the effective image MIME type: sniffed magic bytes always override stale/mismatched
 * declared metadata (e.g. a PNG saved with a `.jpg` extension).
 */
export function resolveImageMediaType(
  bytes: Uint8Array,
  declared?: string,
  fallback = 'image/png',
): string {
  const sniffed = sniffBinaryMediaType(bytes);
  if (sniffed && sniffed.startsWith('image/')) return sniffed;
  const normalized = normalizeDeclaredMediaType(declared);
  if (normalized && normalized.startsWith('image/')) return normalized;
  return fallback;
}

/** Decode only the leading bytes of a base64 image payload to sniff its real MIME type. */
export function resolveImageMediaTypeFromBase64(
  base64: string,
  declared?: string,
  fallback = 'image/png',
): string {
  const head = base64.replace(/\s+/g, '').slice(0, 96);
  if (head.length >= 4) {
    const usableLen = head.length - (head.length % 4);
    if (usableLen >= 4) {
      try {
        const bytes = Buffer.from(head.slice(0, usableLen), 'base64');
        const sniffed = sniffBinaryMediaType(bytes);
        if (sniffed && sniffed.startsWith('image/')) return sniffed;
      } catch {
        // Fall through to declared MIME type.
      }
    }
  }
  const normalized = normalizeDeclaredMediaType(declared);
  if (normalized && normalized.startsWith('image/')) return normalized;
  return fallback;
}

const ATTACHMENT_NORMALIZER_STATE = Symbol.for('omnisurge.attachmentMimeNormalizer.v1');
const DEFAULT_OFFICIAL_IMAGE_MEDIA_TYPES: readonly string[] = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
];

export interface AttachmentsImageLimitsLike {
  readonly mediaTypes?: readonly string[];
}

export interface AttachmentsServiceLike {
  readonly imageLimits?: AttachmentsImageLimitsLike;
  validateImage?: (...args: unknown[]) => unknown;
  saveImage?: (...args: unknown[]) => unknown;
  saveImages?: (...args: unknown[]) => unknown;
  [key: string]: unknown;
}

export interface AttachmentNormalizerContextLike {
  readonly get?: (name: string) => unknown;
  readonly inject?: Function;
  readonly effect?: Function;
}

interface SharedWrapperState {
  active: boolean;
  readonly owners: Set<symbol>;
  readonly restoreDescriptor: (target: object) => void;
}

interface MarkedWrapper extends Function {
  [ATTACHMENT_NORMALIZER_STATE]?: SharedWrapperState;
}

function asByteView(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (
    ArrayBuffer.isView(value)
    && (value instanceof Uint8ClampedArray
      || Object.prototype.toString.call(value) === '[object Uint8Array]')
  ) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
}

function allowedMediaTypeMapFor(target: AttachmentsServiceLike | undefined): Map<string, string> {
  const raw = target?.imageLimits?.mediaTypes;
  const list = Array.isArray(raw) ? raw : DEFAULT_OFFICIAL_IMAGE_MEDIA_TYPES;
  const allowed = new Map<string, string>();
  for (const entry of list) {
    if (typeof entry !== 'string') continue;
    const normalized = normalizeDeclaredMediaType(entry);
    if (normalized && !allowed.has(normalized)) {
      allowed.set(normalized, entry);
    }
  }
  return allowed;
}

function normalizeAttachmentImageInput<T>(input: T, allowed: ReadonlyMap<string, string>): T {
  if (!input || typeof input !== 'object') return input;
  const record = input as Record<string, unknown>;
  const declared = record.mediaType;
  if (typeof declared !== 'string') return input;
  const normalizedDeclared = normalizeDeclaredMediaType(declared);
  if (!normalizedDeclared || !normalizedDeclared.startsWith('image/')) return input;
  const bytes = asByteView(record.data);
  if (!bytes || bytes.byteLength === 0) return input;
  const sniffed = sniffImageMediaType(bytes);
  if (!sniffed) return input;
  const targetMediaType = allowed.get(sniffed);
  if (!targetMediaType || targetMediaType === declared) return input;
  return { ...input, mediaType: targetMediaType };
}

function resolveUnderlyingMethod(
  target: object,
  key: string,
): { original: Function; ownDesc: PropertyDescriptor | undefined } | null {
  const ownDesc = Object.getOwnPropertyDescriptor(target, key);
  if (ownDesc) {
    if (!ownDesc.configurable || !ownDesc.writable || typeof ownDesc.value !== 'function') {
      return null;
    }
    return { original: ownDesc.value, ownDesc };
  }
  if (!Object.isExtensible(target)) return null;
  let proto: object | null = Object.getPrototypeOf(target);
  while (proto) {
    const desc = Object.getOwnPropertyDescriptor(proto, key);
    if (desc) {
      return typeof desc.value === 'function' ? { original: desc.value, ownDesc: undefined } : null;
    }
    proto = Object.getPrototypeOf(proto);
  }
  return null;
}

interface InstalledAttachmentBinding {
  readonly restore: () => void;
  readonly matches: (candidate: unknown) => boolean;
}

function installAttachmentsMimeNormalizer(target: AttachmentsServiceLike): InstalledAttachmentBinding {
  const owner = Symbol('omnisurge.attachmentMimeNormalizer.owner');
  const installed: Array<{
    readonly key: 'validateImage' | 'saveImage' | 'saveImages';
    readonly wrapper: MarkedWrapper;
    readonly state: SharedWrapperState;
  }> = [];

  const methodSpecs: ReadonlyArray<{
    readonly key: 'validateImage' | 'saveImage' | 'saveImages';
    readonly batch: boolean;
  }> = [
    { key: 'validateImage', batch: false },
    { key: 'saveImage', batch: false },
    { key: 'saveImages', batch: true },
  ];

  for (const { key, batch } of methodSpecs) {
    const resolved = resolveUnderlyingMethod(target, key);
    if (!resolved) continue;
    const { original, ownDesc } = resolved;
    const existingState = ownDesc
      ? (original as MarkedWrapper)[ATTACHMENT_NORMALIZER_STATE]
      : undefined;
    if (existingState) {
      existingState.owners.add(owner);
      existingState.active = true;
      installed.push({ key, wrapper: original as MarkedWrapper, state: existingState });
      continue;
    }

    const state: SharedWrapperState = {
      active: true,
      owners: new Set([owner]),
      restoreDescriptor: (restoreTarget: object) => {
        const current = Object.getOwnPropertyDescriptor(restoreTarget, key);
        if (current?.value !== wrapper) return;
        if (ownDesc) {
          Object.defineProperty(restoreTarget, key, ownDesc);
        } else {
          delete (restoreTarget as Record<string, unknown>)[key];
        }
      },
    };

    const wrapper: MarkedWrapper = batch
      ? function (this: unknown, ...args: unknown[]): unknown {
        if (state.active && Array.isArray(args[0])) {
          const self = (this && typeof this === 'object' ? this : target) as AttachmentsServiceLike;
          const allowed = allowedMediaTypeMapFor(self);
          const inputs = args[0];
          let changed = false;
          const normalized = inputs.map((item) => {
            const next = normalizeAttachmentImageInput(item, allowed);
            if (next !== item) changed = true;
            return next;
          });
          if (changed) {
            return original.apply(this, [normalized, ...args.slice(1)]);
          }
        }
        return original.apply(this, args);
      }
      : function (this: unknown, ...args: unknown[]): unknown {
        if (state.active && args.length > 0) {
          const self = (this && typeof this === 'object' ? this : target) as AttachmentsServiceLike;
          const allowed = allowedMediaTypeMapFor(self);
          const next = normalizeAttachmentImageInput(args[0], allowed);
          if (next !== args[0]) {
            return original.apply(this, [next, ...args.slice(1)]);
          }
        }
        return original.apply(this, args);
      };

    wrapper[ATTACHMENT_NORMALIZER_STATE] = state;
    Object.defineProperty(target, key, ownDesc
      ? { ...ownDesc, value: wrapper }
      : { value: wrapper, writable: true, enumerable: false, configurable: true });
    installed.push({ key, wrapper, state });
  }

  let restored = false;
  return {
    matches: (candidate: unknown): boolean => {
      if (!candidate || typeof candidate !== 'object' || installed.length === 0) return false;
      return installed.some(
        ({ key, wrapper }) => Object.getOwnPropertyDescriptor(candidate, key)?.value === wrapper,
      );
    },
    restore: (): void => {
      if (restored) return;
      restored = true;
      for (const { state } of installed) {
        state.owners.delete(owner);
        if (state.owners.size > 0) continue;
        state.active = false;
        state.restoreDescriptor(target);
      }
    },
  };
}

/**
 * Wrap an official `attachments` service so mislabeled allowlisted images (e.g. a PNG saved with a
 * `.jpg` extension declared as `image/jpeg`) are normalized from magic bytes before official
 * `validateImage` / `saveImage` / `saveImages` admission runs. Unsupported or corrupt bytes pass
 * through untouched so official admission still rejects them. Returns a CAS-safe restore function.
 */
export function wrapAttachmentsMimeNormalizer(
  target: AttachmentsServiceLike | null | undefined,
): () => void {
  if (!target || typeof target !== 'object') return () => {};
  return installAttachmentsMimeNormalizer(target).restore;
}

/**
 * Attach the attachment MIME normalizer to a Cordis Host context. Wraps any already-mounted
 * `attachments` service immediately and tracks late mounts / hot reloads via `ctx.inject`.
 */
export function attachAttachmentMimeNormalizer(
  ctx: AttachmentNormalizerContextLike | null | undefined,
): () => void {
  if (!ctx || typeof ctx !== 'object') return () => {};

  let disposed = false;
  let active: InstalledAttachmentBinding | null = null;

  const bind = (candidate: unknown): void => {
    if (disposed || !candidate || typeof candidate !== 'object') return;
    if (active?.matches(candidate)) return;
    const previous = active;
    active = null;
    previous?.restore();
    active = installAttachmentsMimeNormalizer(candidate as AttachmentsServiceLike);
  };

  const unbind = (candidate?: unknown): void => {
    if (!active) return;
    if (candidate !== undefined && !active.matches(candidate)) return;
    const current = active;
    active = null;
    current.restore();
  };

  if (typeof ctx.get === 'function') {
    bind(ctx.get('attachments'));
  }

  let fork: { readonly dispose?: () => void } | undefined;
  if (typeof ctx.inject === 'function') {
    fork = (ctx.inject as (
      deps: readonly string[],
      callback: (scope: AttachmentNormalizerContextLike) => void,
    ) => { readonly dispose?: () => void } | undefined)(['attachments'], (scope) => {
      if (disposed) return;
      const target = typeof scope.get === 'function' ? scope.get('attachments') : undefined;
      bind(target);
      if (typeof scope.effect === 'function') {
        (scope.effect as (callback: () => () => void, description?: string) => unknown)(() => () => {
          unbind(target);
        }, 'omnisurge:attachment-mime-normalizer: restore wrapped attachments service');
      }
    });
  }

  return () => {
    if (disposed) return;
    disposed = true;
    fork?.dispose?.();
    unbind();
  };
}
