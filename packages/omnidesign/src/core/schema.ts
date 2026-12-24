function randomHex(byteCount: number): string {
  const bytes = new Uint8Array(byteCount);
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export const SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
export const MAX_FRAME_HEIGHT = 12000;
export const VALID_WIDTHS = ['375', '440', '580', '720', 'fluid'] as const;
export const VALID_THEMES = ['host', 'light', 'dark'] as const;
export const VALID_LAYOUTS = ['stream', 'side-by-side', 'focus'] as const;
export const VALID_EDIT_KINDS = ['style', 'visibility', 'reorder', 'moveZone', 'text'] as const;
export const VALID_STYLE_PROPS = ['padding', 'gap', 'borderRadius', 'fontSize'] as const;

export type ViewportWidthPreset = (typeof VALID_WIDTHS)[number];
export type ThemeMode = (typeof VALID_THEMES)[number];
export type LayoutMode = (typeof VALID_LAYOUTS)[number];
export type DesignEditKind = (typeof VALID_EDIT_KINDS)[number];
export type DesignStyleProp = (typeof VALID_STYLE_PROPS)[number];

export class OmniDesignValidationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'OmniDesignValidationError';
    this.code = code;
  }
}

export interface DesignControlOption {
  value: string;
  label: string;
}

export interface DesignControl {
  id: string;
  label: string;
  type: 'segmented' | 'toggle';
  options?: DesignControlOption[];
  defaultValue: string | boolean;
}

export interface DesignVariant {
  id: string;
  label: string;
  badge?: string;
  description?: string;
  html: string;
  css?: string;
  script?: string;
  scriptPath?: string;
  sourceHtmlPath?: string;
  entryPath?: string;
  storyPath?: string;
  storyExport?: string;
  resolveDir?: string;
  compiledFrom?: 'tsx' | 'entry' | 'story';
}

export interface DesignContextSnapshot {
  width: ViewportWidthPreset;
  theme: ThemeMode;
  controls: Record<string, string | boolean>;
}

export interface DesignEdit {
  id: string;
  variantId: string;
  slot?: string;
  selector: string;
  label?: string;
  kind: DesignEditKind;
  prop?: DesignStyleProp;
  from: string;
  to: string;
  timestamp: string;
  context?: DesignContextSnapshot;
}

export interface DesignComment {
  id: string;
  variantId: string;
  slot?: string;
  selector?: string;
  x: number;
  y: number;
  text: string;
  resolved: boolean;
  createdAt: string;
  updatedAt: string;
  context?: DesignContextSnapshot;
}

export interface VariantMetrics {
  variantId: string;
  label: string;
  widthPx: number;
  heightPx: number;
  deltaPct: number | null;
  textWidthPx: number | null;
  anchorDriftY: number | null;
  horizontalOverflowPx: number;
  measuredAt: string;
}

export interface DesignPatch {
  sessionId: string;
  revision: number;
  updatedAt: string;
  selectedVariantId: string | null;
  activeWidth: ViewportWidthPreset;
  activeTheme: ThemeMode;
  activeControls: Record<string, string | boolean>;
  edits: DesignEdit[];
  comments: DesignComment[];
  metrics: VariantMetrics[];
}

export interface DesignSession {
  id: string;
  title: string;
  description?: string;
  createdAt: string;
  updatedAt: string;
  revision: number;
  baselineVariantId: string | null;
  defaultLayout: LayoutMode;
  defaultWidth: ViewportWidthPreset;
  defaultTheme: ThemeMode;
  resolveDir?: string;
  kitEntryPath?: string;
  kitExternals?: string[];
  kitJs?: string;
  kitCss?: string;
  kitCacheKey?: string;
  storyPath?: string;
  sharedCss?: string;
  inlineSharedCss?: string;
  sharedCssPaths?: string[];
  sharedJs?: string;
  inlineSharedJs?: string;
  sharedJsPaths?: string[];
  controls: DesignControl[];
  variants: DesignVariant[];
  patch: DesignPatch;
}

export interface DesignSessionSummary {
  id: string;
  title: string;
  variantCount: number;
  editCount: number;
  unresolvedCommentCount: number;
  selectedVariantId: string | null;
  updatedAt: string;
  revision: number;
}

export interface RawVariantInput {
  id: string;
  label?: string;
  badge?: string;
  description?: string;
  html?: string;
  css?: string;
  script?: string;
  scriptPath?: string;
  sourceHtmlPath?: string;
  tsx?: string;
  entryPath?: string;
  storyPath?: string;
  storyExport?: string;
  resolveDir?: string;
}

export interface OpenSessionInput {
  sessionId?: string;
  title?: string;
  description?: string;
  baselineVariantId?: string | null;
  defaultLayout?: LayoutMode;
  defaultWidth?: ViewportWidthPreset;
  defaultTheme?: ThemeMode;
  resolveDir?: string;
  kitEntryPath?: string;
  kitExternals?: string[];
  storyPath?: string;
  storyNames?: string[];
  sharedCss?: string;
  sharedCssPaths?: string[];
  sharedJs?: string;
  sharedJsPaths?: string[];
  controls?: DesignControl[];
  variants?: RawVariantInput[];
  sourceHtmlPath?: string;
}

export interface UpdateSessionInput {
  sessionId: string;
  title?: string;
  description?: string;
  baselineVariantId?: string | null;
  defaultLayout?: LayoutMode;
  defaultWidth?: ViewportWidthPreset;
  defaultTheme?: ThemeMode;
  resolveDir?: string;
  kitEntryPath?: string;
  kitExternals?: string[];
  storyPath?: string;
  storyNames?: string[];
  sharedCss?: string;
  sharedCssPaths?: string[];
  sharedJs?: string;
  sharedJsPaths?: string[];
  controls?: DesignControl[];
  variants?: RawVariantInput[];
  replaceVariants?: boolean;
  removeVariantIds?: string[];
  resolveCommentIds?: string[];
  clearEditsForUpdatedVariants?: boolean;
}

export interface PatchInput {
  expectedRevision?: number;
  selectedVariantId?: string | null;
  activeWidth?: ViewportWidthPreset;
  activeTheme?: ThemeMode;
  activeControls?: Record<string, string | boolean>;
  edits?: DesignEdit[];
  comments?: DesignComment[];
  metrics?: VariantMetrics[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertNonEmptyString(value: unknown, field: string, maxLen = 256): string {
  if (typeof value !== 'string') {
    throw new OmniDesignValidationError('INVALID_INPUT', `${field} must be a string`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new OmniDesignValidationError('INVALID_INPUT', `${field} must not be empty`);
  }
  if (trimmed.length > maxLen) {
    throw new OmniDesignValidationError('INVALID_INPUT', `${field} exceeds max length (${maxLen})`);
  }
  return trimmed;
}

export function validateSessionId(id: unknown): string {
  if (typeof id !== 'string') {
    throw new OmniDesignValidationError('INVALID_SESSION_ID', 'sessionId must be a string');
  }
  const trimmed = id.trim();
  if (!SESSION_ID_RE.test(trimmed)) {
    throw new OmniDesignValidationError(
      'INVALID_SESSION_ID',
      'sessionId must match ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$',
    );
  }
  return trimmed;
}

export function createSessionId(): string {
  return `od-${randomHex(4)}`;
}

const JS_SCRIPT_TYPES = new Set([
  '',
  'text/javascript',
  'application/javascript',
  'module',
  'text/ecmascript',
  'application/ecmascript',
  'application/x-javascript',
]);

function isTagBoundaryChar(ch: string | undefined): boolean {
  return ch === undefined || ch === '>' || ch === '/' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

function findTagEnd(input: string, from: number): number {
  let quote: string | null = null;
  for (let i = from; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

function findClosingTag(lower: string, tagName: string, from: number): { start: number; end: number } | null {
  const needle = `</${tagName}`;
  let searchFrom = from;
  while (searchFrom < lower.length) {
    const idx = lower.indexOf(needle, searchFrom);
    if (idx < 0) return null;
    let cur = idx + needle.length;
    while (cur < lower.length && (lower[cur] === ' ' || lower[cur] === '\t' || lower[cur] === '\n' || lower[cur] === '\r' || lower[cur] === '\f')) {
      cur += 1;
    }
    if (lower[cur] === '>') {
      return { start: idx, end: cur };
    }
    searchFrom = idx + needle.length;
  }
  return null;
}

function extractScriptType(attrs: string): string {
  const m = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
  if (!m) return '';
  return (m[1] ?? m[2] ?? m[3] ?? '').trim().toLowerCase();
}

export function extractHtmlDocumentParts(rawHtml: string): {
  html: string;
  css: string;
  script: string;
} {
  const input = String(rawHtml ?? '');
  // ASCII-only lowercasing guarantees 1:1 string index correspondence with `input`.
  const lower = input.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
  const styles: string[] = [];
  const scripts: string[] = [];

  const allOut: string[] = [];
  const bodyOut: string[] = [];
  const preservedHeadStyles: string[] = [];
  let inHead = false;
  let inBody = false;
  let hasBody = false;
  let looksLikeDocument = false;
  let pos = 0;

  const pushText = (chunk: string) => {
    if (!chunk) return;
    allOut.push(chunk);
    if (inBody) bodyOut.push(chunk);
  };

  while (pos < input.length) {
    const lt = lower.indexOf('<', pos);
    if (lt < 0) {
      pushText(input.slice(pos));
      break;
    }
    if (lt > pos) {
      pushText(input.slice(pos, lt));
    }

    if (lower.startsWith('<!--', lt)) {
      const endComment = lower.indexOf('-->', lt + 4);
      if (endComment < 0) {
        pushText(input.slice(lt));
        break;
      }
      pushText(input.slice(lt, endComment + 3));
      pos = endComment + 3;
      continue;
    }

    if (lower.startsWith('<script', lt) && isTagBoundaryChar(lower[lt + 7])) {
      const gt = findTagEnd(input, lt + 7);
      if (gt < 0) {
        pushText(input.slice(lt));
        break;
      }
      const close = findClosingTag(lower, 'script', gt + 1);
      if (!close) {
        // Unclosed tag: emit literally once without quadratic backtracking.
        pushText(input.slice(lt));
        break;
      }
      const attrs = input.slice(lt + 7, gt);
      const body = input.slice(gt + 1, close.start);
      if (/\bsrc\s*=/i.test(attrs)) {
        pos = close.end + 1;
        continue;
      }
      const scriptType = extractScriptType(attrs);
      if (JS_SCRIPT_TYPES.has(scriptType)) {
        const jsText = body.trim();
        if (jsText) scripts.push(jsText);
        pos = close.end + 1;
        continue;
      }
      // Keep non-JS data scripts (<script type="application/json">, etc.) verbatim in HTML.
      pushText(input.slice(lt, close.end + 1));
      pos = close.end + 1;
      continue;
    }

    if (lower.startsWith('<style', lt) && isTagBoundaryChar(lower[lt + 6])) {
      const gt = findTagEnd(input, lt + 6);
      if (gt < 0) {
        pushText(input.slice(lt));
        break;
      }
      const close = findClosingTag(lower, 'style', gt + 1);
      if (!close) {
        pushText(input.slice(lt));
        break;
      }
      const attrs = input.slice(lt + 6, gt);
      if (/\b(?:id|data-[a-z0-9_-]+)\s*=/i.test(attrs)) {
        const rawTag = input.slice(lt, close.end + 1);
        pushText(rawTag);
        if (!inBody) preservedHeadStyles.push(rawTag);
        pos = close.end + 1;
        continue;
      }
      const cssText = input.slice(gt + 1, close.start).trim();
      if (cssText) styles.push(cssText);
      pos = close.end + 1;
      continue;
    }

    if (lower.startsWith('<title', lt) && isTagBoundaryChar(lower[lt + 6])) {
      const gt = findTagEnd(input, lt + 6);
      const close = gt >= 0 ? findClosingTag(lower, 'title', gt + 1) : null;
      if (close && inHead) {
        pos = close.end + 1;
        continue;
      }
    }

    const gt = findTagEnd(input, lt + 1);
    if (gt < 0) {
      pushText(input.slice(lt));
      break;
    }

    if (lower.startsWith('<!doctype', lt) && isTagBoundaryChar(lower[lt + 9])) {
      looksLikeDocument = true;
      pos = gt + 1;
      continue;
    }
    if (lower.startsWith('<html', lt) && isTagBoundaryChar(lower[lt + 5])) {
      looksLikeDocument = true;
      pos = gt + 1;
      continue;
    }
    if (lower.startsWith('</html', lt) && isTagBoundaryChar(lower[lt + 6])) {
      looksLikeDocument = true;
      pos = gt + 1;
      continue;
    }
    if (lower.startsWith('<head', lt) && isTagBoundaryChar(lower[lt + 5])) {
      inHead = true;
      pos = gt + 1;
      continue;
    }
    if (lower.startsWith('</head', lt) && isTagBoundaryChar(lower[lt + 6])) {
      inHead = false;
      pos = gt + 1;
      continue;
    }
    if (lower.startsWith('<meta', lt) && isTagBoundaryChar(lower[lt + 5]) && inHead) {
      pos = gt + 1;
      continue;
    }
    if (lower.startsWith('<body', lt) && isTagBoundaryChar(lower[lt + 5])) {
      looksLikeDocument = true;
      hasBody = true;
      inHead = false;
      inBody = true;
      pos = gt + 1;
      continue;
    }
    if (lower.startsWith('</body', lt) && isTagBoundaryChar(lower[lt + 6])) {
      looksLikeDocument = true;
      inBody = false;
      pos = gt + 1;
      continue;
    }

    pushText(input.slice(lt, gt + 1));
    pos = gt + 1;
  }

  const finalHtml = hasBody
    ? (preservedHeadStyles.length > 0 ? `${preservedHeadStyles.join('\n')}\n` : '') + bodyOut.join('')
    : allOut.join('');
  return {
    html: (looksLikeDocument ? finalHtml : finalHtml).trim(),
    css: styles.join('\n\n'),
    script: scripts.join('\n\n'),
  };
}

export function normalizeControls(raw: unknown): DesignControl[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new OmniDesignValidationError('INVALID_CONTROL', 'controls must be an array');
  }
  const seen = new Set<string>();
  const out: DesignControl[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!isPlainObject(item)) {
      throw new OmniDesignValidationError('INVALID_CONTROL', `controls[${i}] must be an object`);
    }
    const id = validateSessionId(item.id);
    if (seen.has(id)) {
      throw new OmniDesignValidationError('INVALID_CONTROL', `Duplicate control id "${id}"`);
    }
    seen.add(id);
    const label = assertNonEmptyString(item.label, `controls[${i}].label`, 80);
    const type = item.type;
    if (type !== 'segmented' && type !== 'toggle') {
      throw new OmniDesignValidationError('INVALID_CONTROL', `controls[${i}].type must be "segmented" or "toggle"`);
    }
    if (type === 'segmented') {
      if (!Array.isArray(item.options) || item.options.length === 0) {
        throw new OmniDesignValidationError(
          'INVALID_CONTROL',
          `controls[${i}].options must be a non-empty array for segmented control`,
        );
      }
      const options: DesignControlOption[] = item.options.map((opt, idx) => {
        if (!isPlainObject(opt)) {
          throw new OmniDesignValidationError('INVALID_CONTROL', `controls[${i}].options[${idx}] must be an object`);
        }
        return {
          value: assertNonEmptyString(opt.value, `controls[${i}].options[${idx}].value`, 64),
          label: assertNonEmptyString(opt.label, `controls[${i}].options[${idx}].label`, 64),
        };
      });
      const defaultValue =
        typeof item.defaultValue === 'string' && options.some((o) => o.value === item.defaultValue)
          ? item.defaultValue
          : options[0].value;
      out.push({ id, label, type, options, defaultValue });
    } else {
      const defaultValue = typeof item.defaultValue === 'boolean' ? item.defaultValue : false;
      out.push({ id, label, type, defaultValue });
    }
  }
  return out;
}

export function normalizeEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T,
  field: string,
): T {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new OmniDesignValidationError('INVALID_INPUT', `${field} must be one of: ${allowed.join(', ')}`);
  }
  return value as T;
}

export function defaultActiveControls(
  controls: readonly DesignControl[],
  existing?: Record<string, string | boolean>,
): Record<string, string | boolean> {
  const result: Record<string, string | boolean> = {};
  for (const ctrl of controls) {
    const prev = existing?.[ctrl.id];
    if (ctrl.type === 'toggle' && typeof prev === 'boolean') {
      result[ctrl.id] = prev;
    } else if (
      ctrl.type === 'segmented' &&
      typeof prev === 'string' &&
      ctrl.options?.some((o) => o.value === prev)
    ) {
      result[ctrl.id] = prev;
    } else {
      result[ctrl.id] = ctrl.defaultValue;
    }
  }
  return result;
}

export function normalizePatchInput(
  input: unknown,
  current: DesignPatch,
  validVariantIds: Set<string>,
  controls: readonly DesignControl[],
  nowIso: string,
): DesignPatch {
  if (!isPlainObject(input)) {
    throw new OmniDesignValidationError('INVALID_PATCH', 'patch input must be an object');
  }

  let selectedVariantId = current.selectedVariantId;
  if (Object.hasOwn(input, 'selectedVariantId')) {
    if (input.selectedVariantId === null) {
      selectedVariantId = null;
    } else if (typeof input.selectedVariantId === 'string') {
      const candidate = input.selectedVariantId.trim();
      selectedVariantId = validVariantIds.has(candidate) ? candidate : current.selectedVariantId;
    } else {
      throw new OmniDesignValidationError('INVALID_PATCH', 'selectedVariantId must be string or null');
    }
  }

  const activeWidth = normalizeEnum(input.activeWidth, VALID_WIDTHS, current.activeWidth, 'activeWidth');
  const activeTheme = normalizeEnum(input.activeTheme, VALID_THEMES, current.activeTheme, 'activeTheme');

  let activeControls = defaultActiveControls(controls, current.activeControls);
  if (Object.hasOwn(input, 'activeControls')) {
    if (!isPlainObject(input.activeControls)) {
      throw new OmniDesignValidationError('INVALID_PATCH', 'activeControls must be an object');
    }
    const merged: Record<string, string | boolean> = { ...activeControls };
    for (const [k, v] of Object.entries(input.activeControls)) {
      if (typeof v === 'string' || typeof v === 'boolean') {
        merged[k] = v;
      }
    }
    activeControls = defaultActiveControls(controls, merged);
  }

  let edits = current.edits.filter((edit) => validVariantIds.has(edit.variantId));
  if (Object.hasOwn(input, 'edits')) {
    if (!Array.isArray(input.edits)) {
      throw new OmniDesignValidationError('INVALID_PATCH', 'edits must be an array');
    }
    edits = input.edits
      .map((rawEdit, idx) => normalizeEdit(rawEdit, idx, nowIso))
      .filter((edit) => validVariantIds.has(edit.variantId));
  }

  let comments = current.comments;
  if (Object.hasOwn(input, 'comments')) {
    if (!Array.isArray(input.comments)) {
      throw new OmniDesignValidationError('INVALID_PATCH', 'comments must be an array');
    }
    comments = input.comments.map((rawComment, idx) => normalizeComment(rawComment, idx, nowIso));
  }

  let metrics = current.metrics.filter((metric) => validVariantIds.has(metric.variantId));
  if (Object.hasOwn(input, 'metrics')) {
    if (!Array.isArray(input.metrics)) {
      throw new OmniDesignValidationError('INVALID_PATCH', 'metrics must be an array');
    }
    metrics = input.metrics
      .map((rawMetric, idx) => normalizeMetric(rawMetric, idx, nowIso))
      .filter((metric) => validVariantIds.has(metric.variantId));
  }

  return {
    sessionId: current.sessionId,
    revision: current.revision + 1,
    updatedAt: nowIso,
    selectedVariantId,
    activeWidth,
    activeTheme,
    activeControls,
    edits,
    comments,
    metrics,
  };
}

function normalizeContextSnapshot(raw: unknown): DesignContextSnapshot | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) {
    throw new OmniDesignValidationError('INVALID_PATCH', 'context must be an object');
  }
  const width = normalizeEnum(raw.width, VALID_WIDTHS, '580', 'context.width');
  const theme = normalizeEnum(raw.theme, VALID_THEMES, 'host', 'context.theme');
  const controls: Record<string, string | boolean> = {};
  if (raw.controls !== undefined) {
    if (!isPlainObject(raw.controls)) {
      throw new OmniDesignValidationError('INVALID_PATCH', 'context.controls must be an object');
    }
    let count = 0;
    for (const [k, v] of Object.entries(raw.controls)) {
      if (count >= 32) break;
      const key = k.trim();
      if (!key || key.length > 64) continue;
      if (typeof v === 'boolean') {
        controls[key] = v;
        count += 1;
      } else if (typeof v === 'string') {
        controls[key] = v.trim().slice(0, 128);
        count += 1;
      }
    }
  }
  return { width, theme, controls };
}

function normalizeEdit(raw: unknown, idx: number, nowIso: string): DesignEdit {
  if (!isPlainObject(raw)) {
    throw new OmniDesignValidationError('INVALID_PATCH', `edits[${idx}] must be an object`);
  }
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `edit-${idx}-${randomHex(2)}`;
  const variantId = assertNonEmptyString(raw.variantId, `edits[${idx}].variantId`, 80);
  const selector = assertNonEmptyString(raw.selector, `edits[${idx}].selector`, 256);
  const kind = normalizeEnum(raw.kind, VALID_EDIT_KINDS, 'style', `edits[${idx}].kind`);
  let prop: DesignStyleProp | undefined;
  if (raw.prop !== undefined) {
    prop = normalizeEnum(raw.prop, VALID_STYLE_PROPS, 'padding', `edits[${idx}].prop`);
  } else if (kind === 'style') {
    throw new OmniDesignValidationError('INVALID_PATCH', `edits[${idx}].prop is required for kind="style"`);
  }
  const from = typeof raw.from === 'string' ? raw.from : String(raw.from ?? '');
  const to = typeof raw.to === 'string' ? raw.to : String(raw.to ?? '');
  const timestamp = typeof raw.timestamp === 'string' && raw.timestamp.trim() ? raw.timestamp.trim() : nowIso;
  const context = normalizeContextSnapshot(raw.context);
  const out: DesignEdit = { id, variantId, selector, kind, from, to, timestamp };
  if (typeof raw.slot === 'string' && raw.slot.trim()) out.slot = raw.slot.trim();
  if (typeof raw.label === 'string' && raw.label.trim()) out.label = raw.label.trim();
  if (prop) out.prop = prop;
  if (context) out.context = context;
  return out;
}

function normalizeComment(raw: unknown, idx: number, nowIso: string): DesignComment {
  if (!isPlainObject(raw)) {
    throw new OmniDesignValidationError('INVALID_PATCH', `comments[${idx}] must be an object`);
  }
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `cmt-${idx}-${randomHex(2)}`;
  const variantId = assertNonEmptyString(raw.variantId, `comments[${idx}].variantId`, 80);
  const text = assertNonEmptyString(raw.text, `comments[${idx}].text`, 2000);
  const x = typeof raw.x === 'number' && Number.isFinite(raw.x) ? Math.max(0, Math.min(100, raw.x)) : 0;
  const y = typeof raw.y === 'number' && Number.isFinite(raw.y) ? Math.max(0, Math.min(100, raw.y)) : 0;
  const resolved = raw.resolved === true;
  const createdAt = typeof raw.createdAt === 'string' && raw.createdAt.trim() ? raw.createdAt.trim() : nowIso;
  const updatedAt = typeof raw.updatedAt === 'string' && raw.updatedAt.trim() ? raw.updatedAt.trim() : nowIso;
  const context = normalizeContextSnapshot(raw.context);
  const out: DesignComment = { id, variantId, x, y, text, resolved, createdAt, updatedAt };
  if (typeof raw.slot === 'string' && raw.slot.trim()) out.slot = raw.slot.trim();
  if (typeof raw.selector === 'string' && raw.selector.trim()) out.selector = raw.selector.trim();
  if (context) out.context = context;
  return out;
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function normalizeMetric(raw: unknown, idx: number, nowIso: string): VariantMetrics {
  if (!isPlainObject(raw)) {
    throw new OmniDesignValidationError('INVALID_PATCH', `metrics[${idx}] must be an object`);
  }
  return {
    variantId: assertNonEmptyString(raw.variantId, `metrics[${idx}].variantId`, 80),
    label: typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : String(raw.variantId),
    widthPx: typeof raw.widthPx === 'number' && Number.isFinite(raw.widthPx) ? raw.widthPx : 0,
    heightPx: typeof raw.heightPx === 'number' && Number.isFinite(raw.heightPx) ? raw.heightPx : 0,
    deltaPct: finiteOrNull(raw.deltaPct),
    textWidthPx: finiteOrNull(raw.textWidthPx),
    anchorDriftY: finiteOrNull(raw.anchorDriftY),
    horizontalOverflowPx:
      typeof raw.horizontalOverflowPx === 'number' && Number.isFinite(raw.horizontalOverflowPx)
        ? Math.max(0, raw.horizontalOverflowPx)
        : 0,
    measuredAt: typeof raw.measuredAt === 'string' && raw.measuredAt.trim() ? raw.measuredAt.trim() : nowIso,
  };
}

export function summarizeSession(session: DesignSession): DesignSessionSummary {
  return {
    id: session.id,
    title: session.title,
    variantCount: session.variants.length,
    editCount: session.patch.edits.length,
    unresolvedCommentCount: session.patch.comments.filter((c) => !c.resolved).length,
    selectedVariantId: session.patch.selectedVariantId,
    updatedAt: session.updatedAt,
    revision: session.revision,
  };
}

function formatContextTag(ctx?: DesignContextSnapshot): string {
  if (!ctx) return '';
  const widthLabel = ctx.width === 'fluid' ? '自适应' : `${ctx.width}px`;
  const parts: string[] = [widthLabel, ctx.theme];
  for (const [k, v] of Object.entries(ctx.controls)) {
    parts.push(`${k}=${String(v)}`);
  }
  return ` [${parts.join(', ')}]`;
}

export function formatPatchSummary(session: DesignSession, patch: DesignPatch): string {
  const lines: string[] = [];
  lines.push(`## OmniDesign 变更反馈 — ${session.title} (${session.id})`);
  const selectedVariant = session.variants.find((v) => v.id === patch.selectedVariantId);
  lines.push(
    `- 采纳方案: ${selectedVariant ? `${selectedVariant.label} (${selectedVariant.id})` : '未指定'}` +
      ` | 视口: ${patch.activeWidth === 'fluid' ? '自适应' : `${patch.activeWidth}px`}` +
      ` | 主题: ${patch.activeTheme}` +
      ` | 修订: r${session.revision}/p${patch.revision}`,
  );
  const controlEntries = Object.entries(patch.activeControls);
  if (controlEntries.length > 0) {
    lines.push(`- 控件状态: ${controlEntries.map(([k, v]) => `${k}=${String(v)}`).join(', ')}`);
  }

  if (patch.metrics.length > 0) {
    lines.push('');
    lines.push('### 实测 px 指标');
    for (const m of patch.metrics) {
      const delta = m.deltaPct === null ? '' : `, Δ高 ${m.deltaPct > 0 ? `+${m.deltaPct}` : m.deltaPct}%`;
      const textW = m.textWidthPx === null ? '' : `, 文本宽 ${m.textWidthPx}px`;
      const drift = m.anchorDriftY === null ? '' : `, 锚点ΔY ${m.anchorDriftY}px`;
      const overflow = m.horizontalOverflowPx > 0 ? `, ⚠ 横向溢出 +${m.horizontalOverflowPx}px` : ', 无横向溢出';
      lines.push(`- ${m.label} (${m.variantId}): ${m.widthPx}×${m.heightPx}px${delta}${textW}${drift}${overflow}`);
    }
  }

  if (patch.edits.length > 0) {
    lines.push('');
    lines.push(`### 结构化微调 (${patch.edits.length})`);
    for (const edit of patch.edits) {
      const target = edit.slot ? `[data-slot="${edit.slot}"]` : edit.selector;
      const detail = edit.prop ? `${edit.kind}.${edit.prop}` : edit.kind;
      lines.push(
        `- [${edit.variantId}] ${target} (${detail}): ${JSON.stringify(edit.from)} -> ${JSON.stringify(edit.to)}${formatContextTag(edit.context)}`,
      );
    }
  }

  const openComments = patch.comments.filter((c) => !c.resolved);
  const resolvedComments = patch.comments.filter((c) => c.resolved);
  if (openComments.length > 0) {
    lines.push('');
    lines.push(`### 待处理批注 (${openComments.length})`);
    for (const c of openComments) {
      const target = c.slot ? `[data-slot="${c.slot}"]` : (c.selector ?? 'canvas');
      lines.push(
        `- (${c.id}) [${c.variantId}] ${target} @ (${Math.round(c.x)}%, ${Math.round(c.y)}%): ${c.text}${formatContextTag(c.context)}`,
      );
    }
  }
  if (resolvedComments.length > 0) {
    lines.push('');
    lines.push(`### 已解决批注 (${resolvedComments.length})`);
    for (const c of resolvedComments) {
      lines.push(`- [resolved] (${c.id}) ${c.text}`);
    }
  }

  if (patch.edits.length === 0 && patch.comments.length === 0 && !selectedVariant) {
    lines.push('');
    lines.push('- 暂无交互微调或批注。');
  }

  return lines.join('\n');
}

export interface SessionWarning {
  code: 'VH_HEIGHT_CSS' | 'RAW_HTML_IN_KIT_WORKSPACE' | 'TSX_WITHOUT_KIT';
  message: string;
  variantId?: string;
}

export interface AnalyzeSessionWarningsOptions {
  workspaceHasKitConfig?: boolean;
}

const RAW_HTML_KIT_WARN_BYTES = 8 * 1024;
const VH_PROP_RE = /(?:^|[\s;{"'])(?:min-|max-)?height\s*:\s*([^;{}\r\n"']{1,64})/gi;
const VH_UNIT_RE = /\b\d+(?:\.\d+)?(?:dvh|svh|lvh|vh)\b/i;

function stripCssComments(css: string): string {
  if (!css.includes('/*')) return css;
  let out = '';
  let pos = 0;
  while (pos < css.length) {
    const start = css.indexOf('/*', pos);
    if (start === -1) {
      out += css.slice(pos);
      break;
    }
    out += css.slice(pos, start);
    const end = css.indexOf('*/', start + 2);
    if (end === -1) break;
    pos = end + 2;
  }
  return out;
}

function hasViewportHeightUnitInCss(css: string | undefined): boolean {
  if (!css) return false;
  const cleaned = stripCssComments(css);
  VH_PROP_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = VH_PROP_RE.exec(cleaned)) !== null) {
    if (VH_UNIT_RE.test(match[1])) {
      return true;
    }
  }
  return false;
}

function hasViewportHeightUnitInHtml(html: string | undefined): boolean {
  if (!html) return false;
  // Scan preserved <style ...> blocks linearly.
  const lower = html.toLowerCase();
  let pos = 0;
  while (pos < lower.length) {
    const openIdx = lower.indexOf('<style', pos);
    if (openIdx === -1) break;
    const tagEnd = lower.indexOf('>', openIdx + 6);
    if (tagEnd === -1) break;
    const closeIdx = lower.indexOf('</style', tagEnd + 1);
    if (closeIdx === -1) break;
    if (hasViewportHeightUnitInCss(html.slice(tagEnd + 1, closeIdx))) {
      return true;
    }
    pos = closeIdx + 7;
  }
  // Scan inline style="..." attributes linearly.
  const inlineStyleRe = /\bstyle\s*=\s*(?:"([^"]{1,512})"|'([^']{1,512})')/gi;
  let attrMatch: RegExpExecArray | null;
  while ((attrMatch = inlineStyleRe.exec(html)) !== null) {
    const styleVal = attrMatch[1] ?? attrMatch[2] ?? '';
    if (hasViewportHeightUnitInCss(styleVal)) {
      return true;
    }
  }
  return false;
}

function utf8ByteLength(value: string): number {
  if (!value) return 0;
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(value).byteLength;
  }
  return value.length;
}

export function analyzeSessionWarnings(
  session: DesignSession,
  options: AnalyzeSessionWarningsOptions = {},
): SessionWarning[] {
  const warnings: SessionWarning[] = [];

  if (hasViewportHeightUnitInCss(session.sharedCss)) {
    warnings.push({
      code: 'VH_HEIGHT_CSS',
      message:
        'sharedCss uses vh/dvh/svh/lvh height units inside auto-resized variant iframes, which can trigger ResizeObserver height growth; use content height or fixed px instead.',
    });
  }

  for (const v of session.variants) {
    if (hasViewportHeightUnitInCss(v.css) || hasViewportHeightUnitInHtml(v.html)) {
      warnings.push({
        code: 'VH_HEIGHT_CSS',
        variantId: v.id,
        message: `Variant "${v.id}" uses vh/dvh/svh/lvh height CSS inside an auto-resized iframe; replace with natural content height or fixed px to prevent height runaway.`,
      });
    }
  }

  const hasCompiledVariant = session.variants.some((v) => Boolean(v.compiledFrom));
  if (options.workspaceHasKitConfig) {
    if (!hasCompiledVariant && session.variants.length > 0) {
      let totalRawBytes = utf8ByteLength(session.sharedCss ?? '');
      for (const v of session.variants) {
        totalRawBytes += utf8ByteLength(v.html ?? '') + utf8ByteLength(v.css ?? '');
      }
      if (totalRawBytes > RAW_HTML_KIT_WARN_BYTES) {
        warnings.push({
          code: 'RAW_HTML_IN_KIT_WORKSPACE',
          message: `Workspace has .omnidesign.json UI Kit configured, but this session uses ${Math.round(totalRawBytes / 1024)}KB of raw HTML/CSS without TSX compilation. Prefer tsx/entryPath/storyPath to reuse real UI Kit components instead of hand-coding mockups.`,
        });
      }
    } else if (hasCompiledVariant && !session.kitJs && !session.kitCss) {
      warnings.push({
        code: 'TSX_WITHOUT_KIT',
        message:
          'Workspace has .omnidesign.json configured, but TSX variants compiled without loading a shared UI Kit. Pass resolveDir (or kitEntryPath) unless Kit was intentionally disabled.',
      });
    }
  }

  return warnings;
}
