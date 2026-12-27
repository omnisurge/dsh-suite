/**
 * ADR-130: Lossless PTC `tools:sdk` TypeScript declaration deduplication.
 *
 * Parses the TS declaration fence produced by `@deepseek-ai/dsh-tool-executor-ptc`'s
 * `renderToolsSdk`, factors repeated common object properties out of `oneOf`
 * unions (`{ ...common } & (VariantA | VariantB)`), and iteratively hoists the
 * highest-savings repeated structural subtrees into `type _SdkTypeN = ...` aliases.
 * Any unrecognized structure, collision, or non-shrinking output fails closed and
 * returns the original section text untouched.
 */

import type { Session } from '@deepseek-ai/dsh-session-store';
import {SdkHistory,extendSdk,isOwnedPlaceholder,retireParts,sdkBatches} from './ptc-plus-sdk.js';

type PromptSession = Pick<Session, 'seq' | 'readEvents'>;

export interface PtcSdkDedupStats {
  readonly lastRunAt: string;
  readonly status: 'deduped' | 'unchanged' | 'skipped' | 'fallback';
  readonly originalChars: number;
  readonly finalChars: number;
  readonly savedChars: number;
  readonly hoistedTypes: number;
  readonly factoredUnions: number;
}

export interface PtcSdkDedupOutcome {
  readonly text: string;
  readonly status: PtcSdkDedupStats['status'];
  readonly originalChars: number;
  readonly finalChars: number;
  readonly savedChars: number;
  readonly hoistedTypes: number;
  readonly factoredUnions: number;
}

export interface PromptSectionLike {
  readonly name: string;
  readonly text: string;
  readonly interpolate?: boolean;
  readonly [key: string]: unknown;
}

export interface PromptAssemblyLike {
  readonly sections: readonly PromptSectionLike[];
  readonly [key: string]: unknown;
}

export interface PtcSdkDedupHookOptions {
  readonly isEnabled: () => boolean;
  readonly incremental?: (agent:{ctx:unknown}) => boolean;
  readonly onObserved?: (stats: PtcSdkDedupStats) => void;
  readonly warn?: (message: string, detail?: Record<string, unknown>) => void;
}

interface Token {
  readonly kind: 'doc' | 'string' | 'number' | 'ident' | 'punct';
  readonly raw: string;
}

interface TsProperty {
  readonly docs: readonly string[];
  readonly keyRaw: string;
  readonly keyName: string;
  readonly optional: boolean;
  readonly type: TsType;
}

type TsType =
  | { readonly kind: 'primitive'; readonly name: string; readonly canonKey: string }
  | { readonly kind: 'literal'; readonly raw: string; readonly canonKey: string }
  | { readonly kind: 'record'; readonly valueType: 'JsonValue' | 'never'; readonly canonKey: string }
  | { readonly kind: 'ref'; readonly tempId: string; readonly name?: string; readonly canonKey: string }
  | { readonly kind: 'array'; readonly element: TsType; readonly canonKey: string }
  | { readonly kind: 'object'; readonly properties: readonly TsProperty[]; readonly canonKey: string }
  | { readonly kind: 'intersection'; readonly types: readonly TsType[]; readonly canonKey: string }
  | { readonly kind: 'union'; readonly types: readonly TsType[]; readonly canonKey: string };

interface InterfaceMember {
  readonly docs: readonly string[];
  readonly keyRaw: string;
  readonly keyName: string;
  readonly optional: boolean;
  readonly type: TsType;
}

const RESERVED_DEDUP_ALIAS = /^_SdkType\d+$/;
const ALLOWED_PRIMITIVES = new Set(['null', 'boolean', 'number', 'string', 'JsonValue', 'unknown']);
const ASSEMBLE_EVENT = 'system-prompt/assemble';
const OPEN_TS_FENCE = '\n\n```ts\n';

function isIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
    || code === 95
    || code === 36
  );
}

function isIdentPart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return isIdentStart(ch) || (code >= 48 && code <= 57);
}

function isDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function isSpace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';
}

function tokenizeTs(source: string): Token[] | null {
  const tokens: Token[] = [];
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i]!;
    if (isSpace(ch)) {
      i += 1;
      continue;
    }
    if (ch === '/' && source.startsWith('/**', i)) {
      const end = source.indexOf('*/', i + 3);
      if (end < 0) return null;
      tokens.push({ kind: 'doc', raw: source.slice(i, end + 2) });
      i = end + 2;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let closed = false;
      while (j < len) {
        const cur = source[j]!;
        if (cur === '\\') {
          if (j + 1 >= len) return null;
          j += 2;
          continue;
        }
        if (cur === '"') {
          closed = true;
          j += 1;
          break;
        }
        if (cur === '\n' || cur === '\r') return null;
        j += 1;
      }
      if (!closed) return null;
      tokens.push({ kind: 'string', raw: source.slice(i, j) });
      i = j;
      continue;
    }
    if (isDigit(ch) || (ch === '-' && i + 1 < len && isDigit(source[i + 1]!))) {
      let j = ch === '-' ? i + 1 : i;
      while (j < len && isDigit(source[j]!)) j += 1;
      if (j < len && source[j] === '.') {
        j += 1;
        if (j >= len || !isDigit(source[j]!)) return null;
        while (j < len && isDigit(source[j]!)) j += 1;
      }
      if (j < len && (source[j] === 'e' || source[j] === 'E')) {
        j += 1;
        if (j < len && (source[j] === '+' || source[j] === '-')) j += 1;
        if (j >= len || !isDigit(source[j]!)) return null;
        while (j < len && isDigit(source[j]!)) j += 1;
      }
      tokens.push({ kind: 'number', raw: source.slice(i, j) });
      i = j;
      continue;
    }
    if (isIdentStart(ch)) {
      let j = i + 1;
      while (j < len && isIdentPart(source[j]!)) j += 1;
      tokens.push({ kind: 'ident', raw: source.slice(i, j) });
      i = j;
      continue;
    }
    if ('{}()[]<>:;?,|&='.includes(ch)) {
      tokens.push({ kind: 'punct', raw: ch });
      i += 1;
      continue;
    }
    return null;
  }
  return tokens;
}

let activeCanonInterner: Map<string, string> | null = null;

function internCanon(raw: string): string {
  if (activeCanonInterner === null) {
    return raw;
  }
  let id = activeCanonInterner.get(raw);
  if (id === undefined) {
    id = `k${String(activeCanonInterner.size).padStart(8, '0')}`;
    activeCanonInterner.set(raw, id);
  }
  return id;
}

function makePrimitive(name: string): TsType {
  return { kind: 'primitive', name, canonKey: internCanon(JSON.stringify(['P', name])) };
}

function makeLiteral(raw: string): TsType {
  return { kind: 'literal', raw, canonKey: internCanon(JSON.stringify(['L', raw])) };
}

function makeRecord(valueType: 'JsonValue' | 'never'): TsType {
  return { kind: 'record', valueType, canonKey: internCanon(JSON.stringify(['R', valueType])) };
}

function makeRef(tempId: string, name?: string): TsType {
  return { kind: 'ref', tempId, name, canonKey: internCanon(JSON.stringify(['@', tempId])) };
}

function makeArray(element: TsType): TsType {
  return { kind: 'array', element, canonKey: internCanon(JSON.stringify(['A', element.canonKey])) };
}

function propCanonKey(prop: TsProperty): string {
  return internCanon(JSON.stringify([prop.docs, prop.keyName, prop.optional ? 1 : 0, prop.type.canonKey]));
}

function makeObject(properties: readonly TsProperty[]): TsType {
  return {
    kind: 'object',
    properties,
    canonKey: internCanon(JSON.stringify(['O', properties.map(propCanonKey)])),
  };
}

function makeIntersection(types: readonly TsType[]): TsType {
  const flattened: TsType[] = [];
  const seen = new Set<string>();
  for (const item of types) {
    const items = item.kind === 'intersection' ? item.types : [item];
    for (const part of items) {
      if (seen.has(part.canonKey)) continue;
      seen.add(part.canonKey);
      flattened.push(part);
    }
  }
  if (flattened.length === 1) return flattened[0]!;
  return {
    kind: 'intersection',
    types: flattened,
    canonKey: internCanon(JSON.stringify(['I', flattened.map((item) => item.canonKey)])),
  };
}

function makeUnion(types: readonly TsType[]): TsType {
  const flattened: TsType[] = [];
  const seen = new Set<string>();
  for (const item of types) {
    const items = item.kind === 'union' ? item.types : [item];
    for (const branch of items) {
      if (seen.has(branch.canonKey)) continue;
      seen.add(branch.canonKey);
      flattened.push(branch);
    }
  }
  if (flattened.length === 1) return flattened[0]!;
  return {
    kind: 'union',
    types: flattened,
    canonKey: internCanon(JSON.stringify(['U', flattened.map((item) => item.canonKey)])),
  };
}

class TsParser {
  private readonly tokens: readonly Token[];
  private readonly hasImage: boolean;
  private pos = 0;

  constructor(tokens: readonly Token[], hasImage: boolean) {
    this.tokens = tokens;
    this.hasImage = hasImage;
  }

  private peek(): Token | undefined {
    return this.tokens[this.pos];
  }

  private next(): Token | undefined {
    const tok = this.tokens[this.pos];
    if (tok !== undefined) this.pos += 1;
    return tok;
  }

  expectIdent(expected: string): boolean {
    const tok = this.peek();
    if (tok?.kind !== 'ident' || tok.raw !== expected) return false;
    this.pos += 1;
    return true;
  }

  expectPunct(expected: string): boolean {
    const tok = this.peek();
    if (tok?.kind !== 'punct' || tok.raw !== expected) return false;
    this.pos += 1;
    return true;
  }

  parseInterfaceMembers(): InterfaceMember[] | null {
    const members: InterfaceMember[] = [];
    while (true) {
      const docs: string[] = [];
      while (this.peek()?.kind === 'doc') {
        docs.push(this.next()!.raw);
      }
      if (this.peek()?.kind === 'punct' && this.peek()!.raw === '}') {
        if (docs.length > 0) return null;
        this.pos += 1;
        return members;
      }
      const keyTok = this.next();
      if (keyTok === undefined) return null;
      let keyName: string;
      if (keyTok.kind === 'ident') {
        keyName = keyTok.raw;
      } else if (keyTok.kind === 'string') {
        try {
          const parsed = JSON.parse(keyTok.raw);
          if (typeof parsed !== 'string') return null;
          keyName = parsed;
        } catch {
          return null;
        }
      } else {
        return null;
      }
      const optional = this.expectPunct('?');
      if (!this.expectPunct(':')) return null;
      const type = this.parseUnion();
      if (type === null) return null;
      if (!this.expectPunct(';')) return null;
      members.push({ docs, keyRaw: keyTok.raw, keyName, optional, type });
    }
  }

  private parseUnion(): TsType | null {
    const first = this.parseIntersection();
    if (first === null) return null;
    const branches: TsType[] = [first];
    while (this.expectPunct('|')) {
      const next = this.parseIntersection();
      if (next === null) return null;
      branches.push(next);
    }
    return branches.length === 1 ? branches[0]! : makeUnion(branches);
  }

  private parseIntersection(): TsType | null {
    const first = this.parsePostfix();
    if (first === null) return null;
    const parts: TsType[] = [first];
    while (this.expectPunct('&')) {
      const next = this.parsePostfix();
      if (next === null) return null;
      parts.push(next);
    }
    return parts.length === 1 ? parts[0]! : makeIntersection(parts);
  }

  private parsePostfix(): TsType | null {
    let base = this.parsePrimary();
    if (base === null) return null;
    while (this.expectPunct('[')) {
      if (!this.expectPunct(']')) return null;
      base = makeArray(base);
    }
    return base;
  }

  private parsePrimary(): TsType | null {
    const tok = this.peek();
    if (tok === undefined) return null;
    if (tok.kind === 'punct' && tok.raw === '(') {
      this.pos += 1;
      const inner = this.parseUnion();
      if (inner === null || !this.expectPunct(')')) return null;
      return inner;
    }
    if (tok.kind === 'punct' && tok.raw === '{') {
      this.pos += 1;
      const props = this.parseInterfaceMembers();
      if (props === null) return null;
      return makeObject(props);
    }
    if (tok.kind === 'string' || tok.kind === 'number') {
      this.pos += 1;
      return makeLiteral(tok.raw);
    }
    if (tok.kind === 'ident') {
      if (tok.raw === 'Record') {
        this.pos += 1;
        if (!this.expectPunct('<') || !this.expectIdent('string') || !this.expectPunct(',')) {
          return null;
        }
        const valTok = this.next();
        if (valTok?.kind !== 'ident' || (valTok.raw !== 'JsonValue' && valTok.raw !== 'never')) {
          return null;
        }
        if (!this.expectPunct('>')) return null;
        return makeRecord(valTok.raw);
      }
      if (tok.raw === 'true' || tok.raw === 'false') {
        this.pos += 1;
        return makeLiteral(tok.raw);
      }
      if (ALLOWED_PRIMITIVES.has(tok.raw) || (this.hasImage && tok.raw === 'Image')) {
        this.pos += 1;
        return makePrimitive(tok.raw);
      }
    }
    return null;
  }

  remainingSlice(): readonly Token[] {
    return this.tokens.slice(this.pos);
  }
}

const IMAGE_SDK_DECLARATIONS = [
  'declare class Image { private constructor(); readonly attachmentId: string; readonly path: string; readonly width: number; readonly height: number; }',
  'declare function inspect(...values: unknown[]): void;',
].join('\n\n');

const FOOTER_TAIL_TOKENS: readonly (readonly [Token['kind'], string])[] = [
  ['ident', 'type'],
  ['ident', 'ToolName'],
  ['punct', '='],
  ['ident', 'keyof'],
  ['ident', 'ToolOutputMap'],
  ['ident', 'declare'],
  ['ident', 'class'],
  ['ident', 'ToolCallError'],
  ['ident', 'extends'],
  ['ident', 'Error'],
  ['punct', '{'],
  ['ident', 'readonly'],
  ['ident', 'name'],
  ['punct', ':'],
  ['string', '"ToolCallError"'],
  ['punct', ';'],
  ['ident', 'readonly'],
  ['ident', 'toolName'],
  ['punct', ':'],
  ['ident', 'ToolName'],
  ['punct', ';'],
  ['punct', '}'],
  ['ident', 'declare'],
  ['ident', 'const'],
  ['ident', 'tools'],
  ['punct', ':'],
  ['punct', '{'],
  ['punct', '['],
  ['ident', 'K'],
  ['ident', 'in'],
  ['ident', 'ToolName'],
  ['punct', ']'],
  ['punct', ':'],
  ['punct', '('],
  ['ident', 'args'],
  ['punct', ':'],
  ['ident', 'ToolArgsMap'],
  ['punct', '['],
  ['ident', 'K'],
  ['punct', ']'],
  ['punct', ')'],
  ['punct', '='],
  ['punct', '>'],
  ['ident', 'Promise'],
  ['punct', '<'],
  ['ident', 'ToolOutputMap'],
  ['punct', '['],
  ['ident', 'K'],
  ['punct', ']'],
  ['punct', '>'],
  ['punct', ';'],
  ['punct', '}'],
];

const DEFAULT_FOOTER_TEXT = [
  'type ToolName = keyof ToolOutputMap',
  '',
  'declare class ToolCallError extends Error {',
  '  readonly name: "ToolCallError";',
  '  readonly toolName: ToolName;',
  '}',
  '',
  'declare const tools: {',
  '  [K in ToolName]: (args: ToolArgsMap[K]) => Promise<ToolOutputMap[K]>;',
  '}',
].join('\n');

const JSON_VALUE_HEADER_TEXT =
  'type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }';

function checkFooterTokens(tokens: readonly Token[]): boolean {
  // Handle optional trailing semicolons in footer without accepting altered signatures.
  const withoutTrailingSemicolons = tokens.filter((tok, idx) => {
    if (tok.kind !== 'punct' || tok.raw !== ';') return true;
    const prev = tokens[idx - 1];
    return prev?.kind === 'string' || prev?.kind === 'ident' || prev?.kind === 'punct' && prev.raw === '>';
  });
  // `=>` above is tokenized as `=` then `>`, matching FOOTER_TAIL_TOKENS, unless an unknown token appears.
  const expected = FOOTER_TAIL_TOKENS;
  // Exact match ignoring optional semicolon immediately after `keyof ToolOutputMap`.
  const normalized: Token[] = [];
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const cur = tokens[idx]!;
    if (
      cur.kind === 'punct'
      && cur.raw === ';'
      && idx > 0
      && tokens[idx - 1]!.kind === 'ident'
      && tokens[idx - 1]!.raw === 'ToolOutputMap'
    ) {
      continue;
    }
    normalized.push(cur);
  }
  void withoutTrailingSemicolons;
  if (normalized.length !== expected.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    const [kind, raw] = expected[i]!;
    if (normalized[i]!.kind !== kind || normalized[i]!.raw !== raw) return false;
  }
  return true;
}

function printType(node: TsType, indent: number, refNames?: ReadonlyMap<string, string>): string {
  switch (node.kind) {
    case 'primitive':
      return node.name;
    case 'literal':
      return node.raw;
    case 'record':
      return `Record<string, ${node.valueType}>`;
    case 'ref':
      return refNames?.get(node.tempId) ?? node.name ?? node.tempId;
    case 'array': {
      const inner = printType(node.element, indent, refNames);
      if (node.element.kind === 'union' || node.element.kind === 'intersection') {
        return `(${inner})[]`;
      }
      return `${inner}[]`;
    }
    case 'union':
      return node.types.map((branch) => printType(branch, indent, refNames)).join(' | ');
    case 'intersection':
      return node.types
        .map((part) => {
          const rendered = printType(part, indent, refNames);
          return part.kind === 'union' ? `(${rendered})` : rendered;
        })
        .join(' & ');
    case 'object': {
      if (node.properties.length === 0) return '{}';
      const padMember = '  '.repeat(indent + 1);
      const padClose = '  '.repeat(indent);
      const lines: string[] = ['{'];
      for (const prop of node.properties) {
        for (const doc of prop.docs) lines.push(`${padMember}${doc}`);
        lines.push(`${padMember}${prop.keyRaw}${prop.optional ? '?' : ''}: ${printType(prop.type, indent + 1, refNames)};`);
      }
      lines.push(`${padClose}}`);
      return lines.join('\n');
    }
  }
}

function unwrapObjectBranch(
  branch: TsType,
): { readonly props: readonly TsProperty[]; readonly isOpen: boolean } | null {
  if (branch.kind === 'object') {
    return branch.properties.length > 0 ? { props: branch.properties, isOpen: false } : null;
  }
  if (
    branch.kind === 'intersection'
    && branch.types.length === 2
    && branch.types[0]!.kind === 'object'
    && branch.types[0]!.properties.length > 0
    && branch.types[1]!.kind === 'record'
    && branch.types[1]!.valueType === 'JsonValue'
  ) {
    return { props: branch.types[0]!.properties, isOpen: true };
  }
  return null;
}

function factorUnionBranches(
  branches: readonly TsType[],
  counter: { factoredUnions: number },
): TsType {
  const baseUnion = makeUnion(branches);
  if (baseUnion.kind !== 'union' || baseUnion.types.length < 2) {
    return baseUnion;
  }

  const parsedBranches = baseUnion.types.map(unwrapObjectBranch);
  if (parsedBranches.some((entry) => entry === null)) {
    return baseUnion;
  }
  const unwrapped = parsedBranches as Array<{ readonly props: readonly TsProperty[]; readonly isOpen: boolean }>;
  const firstOpen = unwrapped[0]!.isOpen;
  if (unwrapped.some((entry) => entry.isOpen !== firstOpen)) {
    return baseUnion;
  }

  const propMaps: Array<Map<string, TsProperty>> = [];
  for (const branch of unwrapped) {
    const map = new Map<string, TsProperty>();
    for (const prop of branch.props) {
      if (map.has(prop.keyName)) {
        // Repeated property key in the same object literal: bail conservatively.
        return baseUnion;
      }
      map.set(prop.keyName, prop);
    }
    propMaps.push(map);
  }

  const commonProps: TsProperty[] = [];
  const firstMap = propMaps[0]!;
  for (const candidateProp of firstMap.values()) {
    const sig = propCanonKey(candidateProp);
    let matchesAll = true;
    for (let i = 1; i < propMaps.length; i += 1) {
      const other = propMaps[i]!.get(candidateProp.keyName);
      if (other === undefined || propCanonKey(other) !== sig) {
        matchesAll = false;
        break;
      }
    }
    if (matchesAll) commonProps.push(candidateProp);
  }

  const minBranchSize = Math.min(...propMaps.map((m) => m.size));
  // Never emit an empty `{}` variant branch; shrink commonProps by shortest prop until every branch keeps >= 1 field.
  while (commonProps.length > 0 && commonProps.length >= minBranchSize) {
    let shortestIndex = 0;
    let shortestCost = Infinity;
    for (let idx = 0; idx < commonProps.length; idx += 1) {
      const p = commonProps[idx]!;
      const cost =
        p.docs.reduce((sum, d) => sum + d.length + 1, 0)
        + p.keyRaw.length
        + (p.optional ? 3 : 2)
        + printType(p.type, 1).length;
      if (cost < shortestCost) {
        shortestCost = cost;
        shortestIndex = idx;
      }
    }
    commonProps.splice(shortestIndex, 1);
  }

  if (commonProps.length === 0) {
    return baseUnion;
  }

  const commonKeys = new Set(commonProps.map((p) => p.keyName));
  const variantObjects = unwrapped.map((branch) =>
    makeObject(branch.props.filter((p) => !commonKeys.has(p.keyName))),
  );
  const variantUnion = makeUnion(variantObjects);
  const commonObject = makeObject(commonProps);
  const factored = firstOpen
    ? makeIntersection([commonObject, variantUnion, makeRecord('JsonValue')])
    : makeIntersection([commonObject, variantUnion]);

  // Apply factoring only when the inline factored expression strictly saves characters.
  if (printType(factored, 1).length >= printType(baseUnion, 1).length) {
    return baseUnion;
  }

  counter.factoredUnions += 1;
  return factored;
}

function transformBottomUp(node: TsType, counter: { factoredUnions: number }): TsType {
  switch (node.kind) {
    case 'primitive':
    case 'literal':
    case 'record':
    case 'ref':
      return node;
    case 'array':
      return makeArray(transformBottomUp(node.element, counter));
    case 'object':
      return makeObject(
        node.properties.map((prop) => ({
          ...prop,
          type: transformBottomUp(prop.type, counter),
        })),
      );
    case 'intersection':
      return makeIntersection(node.types.map((part) => transformBottomUp(part, counter)));
    case 'union': {
      const transformedBranches = node.types.map((branch) => transformBottomUp(branch, counter));
      return factorUnionBranches(transformedBranches, counter);
    }
  }
}

interface CandidateMetrics {
  readonly node: TsType;
  count: number;
  totalCurrentChars: number;
}

function measureTypeTree(
  node: TsType,
  indent: number,
  candidates: Map<string, CandidateMetrics>,
): number {
  let ownLen: number;
  switch (node.kind) {
    case 'primitive':
      ownLen = node.name.length;
      break;
    case 'literal':
      ownLen = node.raw.length;
      break;
    case 'record':
      ownLen = 15 + node.valueType.length; // `Record<string, ` + valueType + `>`
      break;
    case 'ref':
      ownLen = 10; // conservative `_SdkTypeNN` estimate during greedy planning
      break;
    case 'array': {
      const innerLen = measureTypeTree(node.element, indent, candidates);
      ownLen = node.element.kind === 'union' || node.element.kind === 'intersection'
        ? innerLen + 4
        : innerLen + 2;
      break;
    }
    case 'union': {
      let sum = 0;
      for (let i = 0; i < node.types.length; i += 1) {
        if (i > 0) sum += 3; // ` | `
        sum += measureTypeTree(node.types[i]!, indent, candidates);
      }
      ownLen = sum;
      break;
    }
    case 'intersection': {
      let sum = 0;
      for (let i = 0; i < node.types.length; i += 1) {
        if (i > 0) sum += 3; // ` & `
        const part = node.types[i]!;
        const inner = measureTypeTree(part, indent, candidates);
        sum += part.kind === 'union' ? inner + 2 : inner;
      }
      ownLen = sum;
      break;
    }
    case 'object': {
      if (node.properties.length === 0) {
        ownLen = 2;
      } else {
        const memberIndent = 2 * (indent + 1);
        const closeIndent = 2 * indent;
        let sum = 1; // `{`
        for (const prop of node.properties) {
          for (const doc of prop.docs) sum += 1 + memberIndent + doc.length;
          const valLen = measureTypeTree(prop.type, indent + 1, candidates);
          sum += 1 + memberIndent + prop.keyRaw.length + (prop.optional ? 1 : 0) + 2 + valLen + 1; // `: ` and `;`
        }
        sum += 1 + closeIndent + 1; // `\n` + indent + `}`
        ownLen = sum;
      }
      break;
    }
  }

  if (
    node.kind === 'object'
    || node.kind === 'union'
    || node.kind === 'intersection'
    || node.kind === 'array'
  ) {
    const existing = candidates.get(node.canonKey);
    if (existing !== undefined) {
      existing.count += 1;
      existing.totalCurrentChars += ownLen;
    } else {
      candidates.set(node.canonKey, {
        node,
        count: 1,
        totalCurrentChars: ownLen,
      });
    }
  }
  return ownLen;
}

function replaceSubtree(node: TsType, targetCanonKey: string, replacement: TsType): TsType {
  if (node.canonKey === targetCanonKey) return replacement;
  switch (node.kind) {
    case 'primitive':
    case 'literal':
    case 'record':
    case 'ref':
      return node;
    case 'array': {
      const nextEl = replaceSubtree(node.element, targetCanonKey, replacement);
      return nextEl === node.element ? node : makeArray(nextEl);
    }
    case 'object': {
      let changed = false;
      const nextProps = node.properties.map((prop) => {
        const nextType = replaceSubtree(prop.type, targetCanonKey, replacement);
        if (nextType !== prop.type) changed = true;
        return nextType === prop.type ? prop : { ...prop, type: nextType };
      });
      return changed ? makeObject(nextProps) : node;
    }
    case 'intersection': {
      let changed = false;
      const nextTypes = node.types.map((part) => {
        const nextPart = replaceSubtree(part, targetCanonKey, replacement);
        if (nextPart !== part) changed = true;
        return nextPart;
      });
      return changed ? makeIntersection(nextTypes) : node;
    }
    case 'union': {
      let changed = false;
      const nextTypes = node.types.map((branch) => {
        const nextBranch = replaceSubtree(branch, targetCanonKey, replacement);
        if (nextBranch !== branch) changed = true;
        return nextBranch;
      });
      return changed ? makeUnion(nextTypes) : node;
    }
  }
}

interface TempTypeDef {
  readonly tempId: string;
  node: TsType;
}

function collectRefsInOrder(node: TsType, out: string[]): void {
  switch (node.kind) {
    case 'primitive':
    case 'literal':
    case 'record':
      return;
    case 'ref':
      out.push(node.tempId);
      return;
    case 'array':
      collectRefsInOrder(node.element, out);
      return;
    case 'object':
      for (const prop of node.properties) collectRefsInOrder(prop.type, out);
      return;
    case 'intersection':
    case 'union':
      for (const item of node.types) collectRefsInOrder(item, out);
      return;
  }
}

function printInterfaceBlock(name: string, members: readonly InterfaceMember[], refNames: ReadonlyMap<string, string>): string {
  if (members.length === 0) return `interface ${name} {}`;
  const lines: string[] = [];
  for (const m of members) {
    for (const doc of m.docs) lines.push(`  ${doc}`);
    lines.push(`  ${m.keyRaw}${m.optional ? '?' : ''}: ${printType(m.type, 1, refNames)};`);
  }
  return `interface ${name} {\n${lines.join('\n')}\n}`;
}

export function dedupPtcSdkSection(text: string): PtcSdkDedupOutcome {
  const originalChars = text.length;
  const skipped: PtcSdkDedupOutcome = {
    text,
    status: 'skipped',
    originalChars,
    finalChars: originalChars,
    savedChars: 0,
    hoistedTypes: 0,
    factoredUnions: 0,
  };

  const trimmedEnd = text.trimEnd();
  if (!trimmedEnd.endsWith('\n```')) {
    return skipped;
  }
  const suffixAfterFence = text.slice(trimmedEnd.length);
  const fenceCloseIdx = trimmedEnd.length - 4; // points at `\n` before ```` ``` ````
  const fenceAnchor = `${OPEN_TS_FENCE}${JSON_VALUE_HEADER_TEXT}`;
  const fenceAnchorIdx = trimmedEnd.indexOf(fenceAnchor);
  if (fenceAnchorIdx < 0 || fenceAnchorIdx >= fenceCloseIdx) {
    return skipped;
  }
  // Keep the host declarations verbatim. Only parse the tool maps and checked footer.
  const afterJson = fenceAnchorIdx + fenceAnchor.length;
  const imageHeader = `\n\n${IMAGE_SDK_DECLARATIONS}\n\n`;
  const hasImage = trimmedEnd.startsWith(imageHeader, afterJson);
  const bodyStart = hasImage ? afterJson + imageHeader.length : afterJson;
  const prefix = trimmedEnd.slice(0, bodyStart).trimEnd();
  const tokens = tokenizeTs(trimmedEnd.slice(bodyStart, fenceCloseIdx));
  if (tokens === null) {
    return skipped;
  }
  // Fail-closed if any existing identifier collides with `_SdkType<N>` alias naming.
  for (const tok of tokens) {
    if (tok.kind === 'ident' && RESERVED_DEDUP_ALIAS.test(tok.raw)) {
      return skipped;
    }
  }

  const prevInterner = activeCanonInterner;
  activeCanonInterner = new Map<string, string>();
  try {
    const parser = new TsParser(tokens, hasImage);
    if (!parser.expectIdent('interface') || !parser.expectIdent('ToolArgsMap') || !parser.expectPunct('{')) {
      return skipped;
    }
    const parsedArgs = parser.parseInterfaceMembers();
    if (parsedArgs === null) {
      return skipped;
    }
    if (!parser.expectIdent('interface') || !parser.expectIdent('ToolOutputMap') || !parser.expectPunct('{')) {
      return skipped;
    }
    const parsedOutputs = parser.parseInterfaceMembers();
    if (parsedOutputs === null) {
      return skipped;
    }
    if (!checkFooterTokens(parser.remainingSlice())) {
      return skipped;
    }

    // Pass 1: bottom-up `oneOf` common-property factoring.
    const counter = { factoredUnions: 0 };
    let argsMembers: InterfaceMember[] = parsedArgs.map((m) => ({
      ...m,
      type: transformBottomUp(m.type, counter),
    }));
    let outputMembers: InterfaceMember[] = parsedOutputs.map((m) => ({
      ...m,
      type: transformBottomUp(m.type, counter),
    }));

    // Pass 2: iterative greedy largest-savings DAG hoisting of repeated structural subtrees.
    const tempDefs: TempTypeDef[] = [];
    let tempSeq = 0;
    while (true) {
      const candidates = new Map<string, CandidateMetrics>();
      for (const m of argsMembers) measureTypeTree(m.type, 1, candidates);
      for (const m of outputMembers) measureTypeTree(m.type, 1, candidates);
      for (const def of tempDefs) measureTypeTree(def.node, 0, candidates);

      let bestKey: string | null = null;
      let bestMetric: CandidateMetrics | null = null;
      let bestSavings = 0;
      const nextAliasLen = `_SdkType${tempSeq}`.length;

      for (const [canonKey, metric] of candidates.entries()) {
        if (metric.count < 2) continue;
        const bodyLen = printType(metric.node, 0).length;
        const defLen = 'type '.length + nextAliasLen + ' = '.length + bodyLen + 2; // `\n\n` after alias block
        const newCost = metric.count * nextAliasLen + defLen;
        const savings = metric.totalCurrentChars - newCost;
        if (savings <= 0) continue;
        if (
          bestMetric === null
          || savings > bestSavings
          || (savings === bestSavings && (metric.count > bestMetric.count || (metric.count === bestMetric.count && canonKey < bestKey!)))
        ) {
          bestKey = canonKey;
          bestMetric = metric;
          bestSavings = savings;
        }
      }

      if (bestKey === null || bestMetric === null) break;

      const tempId = `T${tempSeq}`;
      tempSeq += 1;
      const refNode = makeRef(tempId);

      argsMembers = argsMembers.map((m) => ({ ...m, type: replaceSubtree(m.type, bestKey!, refNode) }));
      outputMembers = outputMembers.map((m) => ({ ...m, type: replaceSubtree(m.type, bestKey!, refNode) }));
      for (const def of tempDefs) {
        def.node = replaceSubtree(def.node, bestKey, refNode);
      }
      tempDefs.push({ tempId, node: bestMetric.node });
    }

    // Assign deterministic dependency-first `_SdkType0..N` names via post-order traversal from roots.
    const defByTempId = new Map(tempDefs.map((def) => [def.tempId, def]));
    const orderedDefs: TempTypeDef[] = [];
    const visited = new Set<string>();
    const visiting = new Set<string>();
    const visitRef = (tempId: string): boolean => {
      if (visited.has(tempId)) return true;
      if (visiting.has(tempId)) return false;
      const def = defByTempId.get(tempId);
      if (def === undefined) return false;
      visiting.add(tempId);
      const deps: string[] = [];
      collectRefsInOrder(def.node, deps);
      for (const dep of deps) {
        if (!visitRef(dep)) return false;
      }
      visiting.delete(tempId);
      visited.add(tempId);
      orderedDefs.push(def);
      return true;
    };

    for (const m of argsMembers) {
      const refs: string[] = [];
      collectRefsInOrder(m.type, refs);
      for (const ref of refs) {
        if (!visitRef(ref)) return skipped;
      }
    }
    for (const m of outputMembers) {
      const refs: string[] = [];
      collectRefsInOrder(m.type, refs);
      for (const ref of refs) {
        if (!visitRef(ref)) return skipped;
      }
    }

    const refNames = new Map<string, string>();
    orderedDefs.forEach((def, idx) => {
      refNames.set(def.tempId, `_SdkType${idx}`);
    });

    const typeAliasLines = orderedDefs.map((def, idx) => `type _SdkType${idx} = ${printType(def.node, 0, refNames)}`);
    const rebuiltBody = [
      prefix,
      ...typeAliasLines,
      printInterfaceBlock('ToolArgsMap', argsMembers, refNames),
      printInterfaceBlock('ToolOutputMap', outputMembers, refNames),
      DEFAULT_FOOTER_TEXT,
    ].join('\n\n');

    const finalText = `${rebuiltBody}\n\`\`\`${suffixAfterFence}`;
    if (finalText.length >= originalChars) {
      return {
        text,
        status: 'unchanged',
        originalChars,
        finalChars: originalChars,
        savedChars: 0,
        hoistedTypes: 0,
        factoredUnions: 0,
      };
    }

    return {
      text: finalText,
      status: 'deduped',
      originalChars,
      finalChars: finalText.length,
      savedChars: originalChars - finalText.length,
      hoistedTypes: orderedDefs.length,
      factoredUnions: counter.factoredUnions,
    };
  } finally {
    activeCanonInterner = prevInterner;
  }
}

interface AssemblyContext {
  session?: PromptSession;
  signal?: AbortSignal;
  toolStep?: {agent: {ctx:unknown; session:PromptSession}; declarations: readonly {name:string}[]};
}

export function attachPtcSdkDedup(
  ctx: { readonly on: Function; readonly systemPrompt?: {section(block:{name:string;order:number;text:string;interpolate:false}):()=>void} },
  options: PtcSdkDedupHookOptions,
): () => void {
  const history=new SdkHistory();
  const prompt=options.incremental && ctx.systemPrompt;
  const batches=prompt?sdkBatches.map((name,i)=>prompt.section({name,order:5001+i,text:'',interpolate:false})):[];
  let live=true;
  const detach=ctx.on(ASSEMBLE_EVENT, async (assembly:PromptAssemblyLike, context:AssemblyContext, next:()=>Promise<PromptAssemblyLike>)=>{
    const captured=assembly?.sections?.find(s=>s.name==='tools:sdk')?.text;
    const response=await next();
    if (!Array.isArray(response?.sections)) return response;
    const reserved=batches.length?response.sections.filter(isOwnedPlaceholder):[];
    const sections=batches.length?response.sections.filter(s=>!isOwnedPlaceholder(s)):response.sections;
    const result=sections.length===response.sections.length?response:{...response,sections};
    if (sections.some(s=>s.complete)) return result;
    const target=sections.find(s=>s.name==='tools:sdk');
    const {session,toolStep}=context;
    const agent=toolStep?.agent;
    const eligible=()=>Boolean(live && batches.length && session && agent && agent.session===session && !context.signal?.aborted &&
      toolStep?.declarations.length===1 && toolStep.declarations[0].name==='run_code' && options.incremental?.(agent));
    const canCompact=()=>live && options.isEnabled() && target && !target.retire && typeof target.text==='string';
    // Withdrawal also applies when the tool provider itself disappears. Never infer a
    // new capability from history, even on a resumed session without a ToolStep.
    const trackParts=Boolean(options.incremental && session && target);
    // An inactive source only generates a notice if the host still has it at admission.
    // That includes another assembly committing after our read, or a failed history read.
    const withdrawals=session?retireParts(reserved):[];
    if (!target && withdrawals.length) return {...result,sections:[...sections,...withdrawals]};
    if (!canCompact() && !trackParts) return result;
    let retired:PromptSectionLike[]=withdrawals;
    const full=(text?:string)=>{
      const changed=target && text!==undefined && text!==target.text;
      if (!changed && !retired.length) return result;
      return {...result,sections:[...sections.map(s=>changed && s===target?{...target,text}:s),...retired]};
    };
    try {
      const compact=(text:string)=>session && trackParts?history.compact(session,text,dedupPtcSdkSection):dedupPtcSdkSection(text);
      const outcome=canCompact() ? compact(target.text) : undefined;
      const needsHistory=trackParts || outcome?.status==='deduped';
      let state=needsHistory && session?.readEvents ? await history.read(session) : undefined;
      if (state && session && state.seq!==session.seq) state=await history.read(session);
      const occupied=new Set<string>(sections.map(s=>s.name));
      const parts=state?[...state.parts.values()].filter(s=>!occupied.has(s.name)):[];
      const useBatches=eligible();
      retired=useBatches || !state || state.seq!==session?.seq
        ? [...withdrawals,...retireParts(parts.filter(p=>!sdkBatches.includes(p.name)))]
        : retireParts(parts);
      if (!outcome || !canCompact()) return full();
      const stable=state && session && state.seq===session.seq && !state.rebuilding;
      const verbatim=stable && state?.sdk && state.sdk.order===target.order && state.sdk.text===target.text.trim();
      const text=verbatim?target.text:outcome.text;
      const {text:_,...stats}=outcome;
      options.onObserved?.({ ...stats, lastRunAt:new Date().toISOString(), ...(verbatim && outcome.status==='deduped' ? {
        status:'unchanged' as const, finalChars:text.length, savedChars:0, hoistedTypes:0, factoredUnions:0,
      } : {}) });
      // The per-tool renderer does not shrink, so a skipped dedup is not a reason to
      // drop additive batches: extendSdk proves the committed base and every part byte
      // for byte before it substitutes anything.
      if (stable && state && state.sdk?.text!==text && captured && captured===target.text && useBatches) {
        const projected=extendSdk(captured,{...target,text},state,parts,compact,occupied);
        if (projected) {
          const active=new Set(projected.map(s=>s.name));
          const unused=retired.filter(s=>!active.has(s.name));
          return {...result,sections:[...sections.flatMap(s=>s===target?projected:[s]),...unused]};
        }
      }
      return full(text);
    } catch (error) {
      const originalChars=target?.text?.length??0;
      options.onObserved?.({lastRunAt:new Date().toISOString(),status:'fallback',originalChars,finalChars:originalChars,
        savedChars:0,hoistedTypes:0,factoredUnions:0});
      options.warn?.('PTC SDK rendering failed; using the complete current declaration',{
        error:error instanceof Error ? error.name : 'unknown',
      });
      return full();
    }
  });
  return ()=>{live=false; detach(); for (const release of batches) release();};
}
