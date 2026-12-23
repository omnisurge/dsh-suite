const MARKDOWN_FILE_LINK_MAX_BUFFER = 2048;

/**
 * Convert a local `file://` URL target into a bare filesystem path that DSH Web GUI's
 * local-file Markdown parser recognizes as clickable, while preserving percent-encoding
 * and `#L10-L20` fragments and rejecting remote/UNC hosts or query strings.
 */
export function normalizeMarkdownFileUrlTarget(rawTarget: string): string | null {
  if (typeof rawTarget !== 'string' || rawTarget.length < 8) return null;
  if (rawTarget.slice(0, 7).toLowerCase() !== 'file://') return null;
  if (/&(?:#\d+|#[xX][0-9a-fA-F]+|[A-Za-z][A-Za-z0-9]+);/u.test(rawTarget)) return null;

  const hashIdx = rawTarget.indexOf('#');
  const base = hashIdx >= 0 ? rawTarget.slice(0, hashIdx) : rawTarget;
  const fragment = hashIdx >= 0 ? rawTarget.slice(hashIdx) : '';
  if (base.includes('?')) return null;

  const rest = base.slice(7);
  let pathname = '';
  if (rest.startsWith('/')) {
    pathname = rest;
  } else if (rest.length > 9 && rest.slice(0, 9).toLowerCase() === 'localhost' && rest[9] === '/') {
    pathname = rest.slice(9);
  } else {
    return null;
  }

  if (pathname.startsWith('//') || pathname.startsWith('/\\')) return null;

  for (let i = 0; i < pathname.length; i += 1) {
    const code = pathname.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return null;
  }
  for (let i = 0; i < fragment.length; i += 1) {
    const code = fragment.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return null;
  }

  let decodedPathname = '';
  try {
    decodedPathname = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decodedPathname.startsWith('//') || decodedPathname.startsWith('/\\')) return null;

  if (/^\/[A-Za-z](?:%3[Aa]|:)$/u.test(pathname)) return null;
  const winDrive = /^\/([A-Za-z])(?:%3[Aa]|:)\//u.exec(pathname);
  if (winDrive) {
    pathname = `${winDrive[1]}:/${pathname.slice(winDrive[0].length)}`;
  } else if (pathname === '/') {
    return null;
  }

  return `${pathname}${fragment}`;
}

export interface MarkdownFileLinkNormalizer {
  push(chunk: string, startsParagraph?: boolean): string;
  flush(endOfText?: boolean): string;
}

/**
 * Streaming Markdown normalizer that rewrites local `](file://...)` and `](<file://...>)`
 * link/image destinations (including across arbitrary token chunk boundaries) into bare local
 * paths so DSH Web GUI renders them as clickable local file/image links instead of inert globe icons.
 * Preserves fenced code blocks and inline code spans verbatim.
 */
export function createMarkdownFileLinkNormalizer(): MarkdownFileLinkNormalizer {
  let inFence = false;
  let fenceChar: '' | '`' | '~' = '';
  let fenceLen = 0;

  let lineStage: 'indent' | 'fence' | 'body' = 'indent';
  let lineIndent = 0;
  let lineFenceChar: '' | '`' | '~' = '';
  let lineFenceLen = 0;
  let lineHasNonWs = false;
  let lineFenceHasBacktickInInfo = false;
  let lineFenceClosingValid = true;
  let inlineCodeTicksAtLineStart = 0;
  let trailingBreaks = 2;
  let pendingIndent: string | undefined;
  const closesFence = () => lineFenceChar === fenceChar && lineFenceLen >= fenceLen && lineFenceClosingValid;

  let inlineCodeTicks = 0;
  let tickRun = 0;
  let escaped = false;

  let linkState: 'none' | 'prefix' | 'angle_target' | 'bare_target' | 'after_target' = 'none';
  let linkBuf = '';
  let linkAngle = false;
  let linkTargetStart = 0;
  let linkTargetEnd = 0;
  let linkParenDepth = 0;
  let linkTitleQuote: '' | '"' | "'" | ')' = '';
  let linkTitleEscaped = false;
  let linkSawSpaceAfterAngle = false;

  const resetLink = () => {
    linkState = 'none';
    linkBuf = '';
    linkAngle = false;
    linkTargetStart = 0;
    linkTargetEnd = 0;
    linkParenDepth = 0;
    linkTitleQuote = '';
    linkTitleEscaped = false;
    linkSawSpaceAfterAngle = false;
  };

  const advanceLineState = (ch: string) => {
    if (ch === '\r') return;
    if (ch === '\n') {
      trailingBreaks = Math.min(2, trailingBreaks + 1);
      if (!inFence) {
        if (
          inlineCodeTicksAtLineStart === 0 &&
          lineFenceLen >= 3 &&
          (lineFenceChar === '~' || !lineFenceHasBacktickInInfo)
        ) {
          inFence = true;
          fenceChar = lineFenceChar;
          fenceLen = lineFenceLen;
          inlineCodeTicks = 0;
          tickRun = 0;
        } else if (!lineHasNonWs && inlineCodeTicks > 0) {
          inlineCodeTicks = 0;
          tickRun = 0;
        }
      } else if (closesFence()) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
      lineStage = 'indent';
      lineIndent = 0;
      lineFenceChar = '';
      lineFenceLen = 0;
      lineHasNonWs = false;
      lineFenceHasBacktickInInfo = false;
      lineFenceClosingValid = true;
      inlineCodeTicksAtLineStart = inlineCodeTicks;
      escaped = false;
      return;
    }

    if (ch !== ' ' && ch !== '\t') {
      trailingBreaks = 0;
      lineHasNonWs = true;
    }

    if (lineStage === 'indent') {
      if (ch === ' ' && lineIndent < 3) {
        lineIndent += 1;
        return;
      }
      if (ch === '`' || ch === '~') {
        lineStage = 'fence';
        lineFenceChar = ch;
        lineFenceLen = 1;
        return;
      }
      lineStage = 'body';
      lineFenceClosingValid = false;
      return;
    }

    if (lineStage === 'fence') {
      if (ch === lineFenceChar) {
        lineFenceLen += 1;
        return;
      }
      lineStage = 'body';
      if (ch !== ' ' && ch !== '\t') {
        lineFenceClosingValid = false;
        if (ch === '`') lineFenceHasBacktickInInfo = true;
      }
      return;
    }

    if (ch !== ' ' && ch !== '\t') {
      lineFenceClosingValid = false;
    }
    if (ch === '`') {
      lineFenceHasBacktickInInfo = true;
    }
  };

  const processNormalChar = (ch: string, out: string[]) => {
    if (inFence) {
      out.push(ch);
      advanceLineState(ch);
      return;
    }

    if (ch === '`') {
      if (inlineCodeTicks === 0 && escaped) {
        escaped = false;
        out.push(ch);
        advanceLineState(ch);
        return;
      }
      escaped = false;
      tickRun += 1;
      out.push(ch);
      advanceLineState(ch);
      return;
    }

    if (tickRun > 0) {
      if (inlineCodeTicks === 0) {
        inlineCodeTicks = tickRun;
      } else if (inlineCodeTicks === tickRun) {
        inlineCodeTicks = 0;
      }
      tickRun = 0;
    }

    if (inlineCodeTicks > 0) {
      out.push(ch);
      advanceLineState(ch);
      return;
    }

    if (ch === ']' && !escaped) {
      advanceLineState(ch);
      linkState = 'prefix';
      linkBuf = ']';
      return;
    }

    if (ch === '\\') {
      escaped = !escaped;
    } else {
      escaped = false;
    }
    out.push(ch);
    advanceLineState(ch);
  };

  const abortLink = (ch: string, out: string[]): string => {
    // linkBuf[0] is ']' which already updated line state on entry; emit it and replay the rest + ch.
    out.push(linkBuf[0]);
    const replay = `${linkBuf.slice(1)}${ch}`;
    resetLink();
    return replay;
  };

  const processLinkChar = (ch: string, out: string[]): string | null => {
    if (linkBuf.length >= MARKDOWN_FILE_LINK_MAX_BUFFER) {
      return abortLink(ch, out);
    }

    if (linkState === 'prefix') {
      const idx = linkBuf.length;
      if (idx === 1) {
        if (ch === '(') {
          linkBuf += ch;
          return null;
        }
        return abortLink(ch, out);
      }
      if (idx === 2) {
        if (ch === '<') {
          linkAngle = true;
          linkBuf += ch;
          return null;
        }
        if (ch === 'f' || ch === 'F') {
          linkAngle = false;
          linkBuf += ch;
          return null;
        }
        return abortLink(ch, out);
      }
      const expected = linkAngle ? '](<file://' : '](file://';
      if (ch.toLowerCase() === expected[idx]) {
        linkBuf += ch;
        if (linkBuf.length === expected.length) {
          linkTargetStart = linkAngle ? 3 : 2;
          linkState = linkAngle ? 'angle_target' : 'bare_target';
          linkParenDepth = 0;
        }
        return null;
      }
      return abortLink(ch, out);
    }

    if (ch === '\n' || ch === '\r') {
      return abortLink(ch, out);
    }

    if (linkState === 'angle_target') {
      if (ch === '<') {
        return abortLink(ch, out);
      }
      if (ch === '>') {
        linkTargetEnd = linkBuf.length;
        linkBuf += '>';
        linkState = 'after_target';
        linkSawSpaceAfterAngle = false;
        return null;
      }
      linkBuf += ch;
      return null;
    }

    if (linkState === 'bare_target') {
      if (ch === '(') {
        linkParenDepth += 1;
        linkBuf += ch;
        return null;
      }
      if (ch === ')') {
        if (linkParenDepth > 0) {
          linkParenDepth -= 1;
          linkBuf += ch;
          return null;
        }
        const rawTarget = linkBuf.slice(linkTargetStart);
        const normalized = normalizeMarkdownFileUrlTarget(rawTarget);
        if (linkBuf.includes('`')) lineFenceHasBacktickInInfo = true;
        if (normalized !== null) {
          out.push(`${linkBuf.slice(0, linkTargetStart)}${normalized})`);
        } else {
          out.push(`${linkBuf})`);
        }
        resetLink();
        return null;
      }
      if (ch === ' ' || ch === '\t') {
        linkTargetEnd = linkBuf.length;
        linkBuf += ch;
        linkState = 'after_target';
        linkSawSpaceAfterAngle = true;
        return null;
      }
      linkBuf += ch;
      return null;
    }

    // linkState === 'after_target'
    if (linkTitleQuote) {
      linkBuf += ch;
      if (linkTitleEscaped) {
        linkTitleEscaped = false;
      } else if (ch === '\\') {
        linkTitleEscaped = true;
      } else if (ch === linkTitleQuote) {
        linkTitleQuote = '';
      }
      return null;
    }

    if (ch === ')') {
      const rawTarget = linkBuf.slice(linkTargetStart, linkTargetEnd);
      const normalized = normalizeMarkdownFileUrlTarget(rawTarget);
      if (linkBuf.includes('`')) lineFenceHasBacktickInInfo = true;
      if (normalized !== null) {
        out.push(`${linkBuf.slice(0, linkTargetStart)}${normalized}${linkBuf.slice(linkTargetEnd)})`);
      } else {
        out.push(`${linkBuf})`);
      }
      resetLink();
      return null;
    }
    if (ch === ' ' || ch === '\t') {
      linkSawSpaceAfterAngle = true;
      linkBuf += ch;
      return null;
    }
    if (linkSawSpaceAfterAngle && (ch === '"' || ch === "'" || ch === '(')) {
      linkTitleQuote = ch === '(' ? ')' : ch;
      linkBuf += ch;
      return null;
    }
    return abortLink(ch, out);
  };

  const runChunk = (initial: string, out: string[]) => {
    const stack: Array<{ text: string; pos: number }> = [{ text: initial, pos: 0 }];
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (top.pos >= top.text.length) {
        stack.pop();
        continue;
      }
      const ch = top.text[top.pos];
      top.pos += 1;
      if (linkState !== 'none') {
        const replay = processLinkChar(ch, out);
        if (replay !== null && replay.length > 0) {
          if (top.pos >= top.text.length) {
            stack[stack.length - 1] = { text: replay, pos: 0 };
          } else {
            stack.push({ text: replay, pos: 0 });
          }
        }
      } else {
        processNormalChar(ch, out);
      }
    }
  };

  return {
    push(chunk: string, startsParagraph = false): string {
      if (typeof chunk !== 'string' || !chunk) return '';
      const out: string[] = [];
      // A new message may start with several deltas of indentation or blank lines.
      // Delay just the indentation until it is clear how many line breaks are missing.
      if (startsParagraph && trailingBreaks < 2 && (linkState === 'none' || linkBuf === ']')
        && (inFence ? closesFence() : inlineCodeTicks === tickRun)) {
        pendingIndent ??= '';
      }
      if (pendingIndent !== undefined) {
        const first = chunk.search(/\S/u);
        const afterBreak = chunk.lastIndexOf('\n', first < 0 ? chunk.length : first) + 1;
        if (afterBreak > 0) {
          runChunk(pendingIndent + chunk.slice(0, afterBreak), out);
          pendingIndent = '';
          chunk = chunk.slice(afterBreak);
        }
        if (first < 0 && trailingBreaks < 2) {
          pendingIndent += chunk;
          return out.join('');
        }
        runChunk('\n'.repeat(2 - trailingBreaks), out);
        chunk = pendingIndent + chunk;
        pendingIndent = undefined;
      }
      runChunk(chunk, out);
      return out.join('');
    },
    flush(endOfText = true): string {
      const out: string[] = [];
      // Reasoning can interrupt a message after indentation but before its first word.
      if (endOfText) {
        if (pendingIndent) runChunk(pendingIndent, out);
        pendingIndent = undefined;
      }
      while (linkState !== 'none' && linkBuf) {
        out.push(linkBuf[0]);
        const replay = linkBuf.slice(1);
        resetLink();
        if (replay) {
          runChunk(replay, out);
        }
      }
      return out.join('');
    },
  };
}
