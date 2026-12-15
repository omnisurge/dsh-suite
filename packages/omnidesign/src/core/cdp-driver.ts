import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

export interface PlaywrightFrameLike {
  evaluate<T>(fn: () => T): Promise<T>;
}

export interface PlaywrightLocatorLike {
  count(): Promise<number>;
  first(): PlaywrightLocatorLike;
  waitFor(opts?: { state?: 'attached' | 'visible' | 'hidden' | 'detached'; timeout?: number }): Promise<void>;
  click(): Promise<void>;
}

export interface PlaywrightPageLike {
  on(event: 'console', cb: (msg: { type(): string; text(): string }) => void): void;
  on(event: 'pageerror', cb: (err: Error) => void): void;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  goto(url: string, opts?: { waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' }): Promise<void>;
  waitForFunction(fn: (arg?: unknown) => unknown, arg?: unknown, opts?: { timeout?: number }): Promise<void>;
  waitForTimeout(ms: number): Promise<void>;
  locator(selector: string): PlaywrightLocatorLike;
  evaluate<T, A = unknown>(fn: (arg: A) => T, arg?: A): Promise<T>;
  frames(): PlaywrightFrameLike[];
  close(): Promise<void>;
}

export interface PlaywrightBrowserLike {
  newPage(opts?: { viewport?: { width: number; height: number } }): Promise<PlaywrightPageLike>;
  close(): Promise<void>;
}

export interface PlaywrightChromiumLike {
  launch(opts?: { headless?: boolean }): Promise<PlaywrightBrowserLike>;
}

function playwrightCacheRoots(): string[] {
  const roots: string[] = [];
  const envCache = process.env.PLAYWRIGHT_BROWSERS_PATH?.trim();
  if (envCache && envCache !== '0') {
    roots.push(resolve(envCache));
  }
  if (process.platform === 'darwin') {
    roots.push(join(homedir(), 'Library', 'Caches', 'ms-playwright'));
  } else if (process.platform === 'win32') {
    roots.push(join(process.env.LOCALAPPDATA?.trim() || join(homedir(), 'AppData', 'Local'), 'ms-playwright'));
  } else {
    roots.push(join(process.env.XDG_CACHE_HOME?.trim() || join(homedir(), '.cache'), 'ms-playwright'));
  }
  return [...new Set(roots)];
}

function headlessShellRelativeCandidates(): string[] {
  if (process.platform === 'darwin') {
    return process.arch === 'arm64'
      ? [
          'chrome-headless-shell-mac-arm64/chrome-headless-shell',
          'chrome-headless-shell-mac-x64/chrome-headless-shell',
          'chrome-headless-shell-mac/chrome-headless-shell',
        ]
      : [
          'chrome-headless-shell-mac-x64/chrome-headless-shell',
          'chrome-headless-shell-mac/chrome-headless-shell',
        ];
  }
  if (process.platform === 'win32') {
    return [
      'chrome-headless-shell-win64/chrome-headless-shell.exe',
      'chrome-headless-shell-win32/chrome-headless-shell.exe',
    ];
  }
  return process.arch === 'arm64'
    ? [
        'chrome-headless-shell-linux-arm64/chrome-headless-shell',
        'chrome-headless-shell-linux64/chrome-headless-shell',
        'chrome-linux/headless_shell',
      ]
    : [
        'chrome-headless-shell-linux64/chrome-headless-shell',
        'chrome-linux/headless_shell',
      ];
}

function fullChromiumRelativeCandidates(): string[] {
  if (process.platform === 'darwin') {
    return process.arch === 'arm64'
      ? [
          'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
          'chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium',
          'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
          'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
        ]
      : [
          'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
          'chrome-mac-x64/Chromium.app/Contents/MacOS/Chromium',
          'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
        ];
  }
  if (process.platform === 'win32') {
    return ['chrome-win64/chrome.exe', 'chrome-win/chrome.exe'];
  }
  return ['chrome-linux64/chrome', 'chrome-linux/chrome'];
}

function systemBrowserPaths(): string[] {
  if (process.platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    ];
  }
  if (process.platform === 'win32') {
    return [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    ];
  }
  return [
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
    '/snap/bin/chromium',
  ];
}

function parseTrailingRevision(name: string): number {
  const m = /(\d+)$/.exec(name);
  return m ? Number.parseInt(m[1], 10) : 0;
}

export async function findChromiumExecutable(): Promise<string | null> {
  const envChrome = process.env.OMNIDESIGN_CHROME_PATH?.trim();
  if (envChrome) {
    const resolved = resolve(envChrome);
    if (existsSync(resolved)) return resolved;
  }

  for (const cacheRoot of playwrightCacheRoots()) {
    if (!existsSync(cacheRoot)) continue;
    let entries: string[];
    try {
      entries = await readdir(cacheRoot);
    } catch {
      continue;
    }

    const shellDirs = entries
      .filter((name) => name.startsWith('chromium_headless_shell-'))
      .sort((a, b) => parseTrailingRevision(b) - parseTrailingRevision(a));
    for (const dir of shellDirs) {
      for (const rel of headlessShellRelativeCandidates()) {
        const candidate = join(cacheRoot, dir, rel);
        if (existsSync(candidate)) return candidate;
      }
    }

    const fullDirs = entries
      .filter((name) => name.startsWith('chromium-'))
      .sort((a, b) => parseTrailingRevision(b) - parseTrailingRevision(a));
    for (const dir of fullDirs) {
      for (const rel of fullChromiumRelativeCandidates()) {
        const candidate = join(cacheRoot, dir, rel);
        if (existsSync(candidate)) return candidate;
      }
    }
  }

  for (const sysPath of systemBrowserPaths()) {
    if (existsSync(sysPath)) return sysPath;
  }

  return null;
}

interface CdpMessage {
  id?: number;
  method?: string;
  sessionId?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string };
}

interface ExecutionContextRecord {
  key: string;
  contextId: number;
  sessionId?: string;
  frameId?: string;
  isDefault: boolean;
}

interface RemoteObjectLike {
  type?: string;
  value?: unknown;
  description?: string;
}

function formatRemoteObject(obj: RemoteObjectLike | undefined): string {
  if (!obj) return '';
  if (Object.hasOwn(obj, 'value') && obj.value !== undefined) {
    return typeof obj.value === 'string' ? obj.value : String(obj.value);
  }
  return obj.description ?? obj.type ?? '';
}

function formatExceptionDetails(details: Record<string, unknown> | undefined): string {
  if (!details) return 'Evaluation error';
  const exc = details.exception as RemoteObjectLike | undefined;
  const excText = exc?.description ?? (typeof exc?.value === 'string' ? exc.value : undefined);
  const text = typeof details.text === 'string' ? details.text : 'Evaluation error';
  return excText ? `${text}: ${excText}` : text;
}

async function waitForDevToolsWsUrl(child: ChildProcess, stderrLog: string[]): Promise<string> {
  return new Promise<string>((resolveUrl, rejectUrl) => {
    let settled = false;
    let buf = '';
    const finish = (err: Error | null, url?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stderr?.off('data', onData);
      child.off('exit', onExit);
      child.off('error', onError);
      if (err) rejectUrl(err);
      else resolveUrl(url!);
    };

    const timer = setTimeout(() => {
      finish(new Error(`Timed out waiting for DevTools WS URL. stderr: ${stderrLog.join('')}`));
    }, 10_000);

    const onData = (chunk: Buffer | string) => {
      const str = String(chunk);
      stderrLog.push(str);
      buf += str;
      const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(buf);
      if (m) {
        finish(null, m[1]);
      }
    };

    const onExit = (code: number | null, signal: string | null) => {
      finish(
        new Error(
          `Chromium exited before DevTools ready (code=${code}, signal=${signal}): ${stderrLog.join('')}`,
        ),
      );
    };

    const onError = (err: Error) => {
      finish(err);
    };

    child.stderr?.on('data', onData);
    child.once('exit', onExit);
    child.once('error', onError);
  });
}

async function resolvePageTargetWsUrl(browserWsUrl: string): Promise<string> {
  const parsed = new URL(browserWsUrl);
  const httpBase = `http://${parsed.hostname}:${parsed.port}`;

  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      const res = await fetch(`${httpBase}/json/list`);
      if (res.ok) {
        const list = (await res.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
        const pageTarget = list.find((t) => t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string');
        if (pageTarget?.webSocketDebuggerUrl) {
          return pageTarget.webSocketDebuggerUrl;
        }
      }
    } catch {
      // Retry briefly while target list populates.
    }
    await new Promise((r) => setTimeout(r, 50));
  }

  for (const method of ['PUT', 'GET'] as const) {
    try {
      const res = await fetch(`${httpBase}/json/new?about:blank`, { method });
      if (res.ok) {
        const created = (await res.json()) as { webSocketDebuggerUrl?: string };
        if (created?.webSocketDebuggerUrl) return created.webSocketDebuggerUrl;
      }
    } catch {
      // Try next method.
    }
  }

  throw new Error(`Unable to obtain CDP page target from ${httpBase}`);
}

class CdpPage implements PlaywrightPageLike {
  private readonly ws: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void }
  >();
  private readonly consoleListeners: Array<(msg: { type(): string; text(): string }) => void> = [];
  private readonly pageErrorListeners: Array<(err: Error) => void> = [];
  private readonly eventWaiters = new Map<string, Array<() => void>>();
  private readonly contexts = new Map<string, ExecutionContextRecord>();
  private rootFrameId: string | undefined;
  private closed = false;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    this.ws.addEventListener('message', (ev) => {
      this.handleMessage(String(ev.data));
    });
    this.ws.addEventListener('close', () => {
      this.closed = true;
      for (const [, waiter] of this.pending) {
        waiter.reject(new Error('CDP WebSocket closed'));
      }
      this.pending.clear();
    });
  }

  static async connect(wsUrl: string, initialViewport?: { width: number; height: number }): Promise<CdpPage> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolveOpen, rejectOpen) => {
      const timer = setTimeout(() => rejectOpen(new Error('CDP WebSocket connect timeout')), 8000);
      ws.addEventListener(
        'open',
        () => {
          clearTimeout(timer);
          resolveOpen();
        },
        { once: true },
      );
      ws.addEventListener(
        'error',
        () => {
          clearTimeout(timer);
          rejectOpen(new Error('CDP WebSocket connection error'));
        },
        { once: true },
      );
    });

    const page = new CdpPage(ws);
    await page.init(initialViewport);
    return page;
  }

  private async init(initialViewport?: { width: number; height: number }): Promise<void> {
    await this.send('Page.enable');
    await this.send('Runtime.enable');
    await this.send('DOM.enable').catch(() => undefined);
    const frameTree = (await this.send('Page.getFrameTree').catch(() => null)) as {
      frameTree?: { frame?: { id?: string } };
    } | null;
    this.rootFrameId = frameTree?.frameTree?.frame?.id;

    await this.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    }).catch(() => undefined);

    if (initialViewport) {
      await this.setViewportSize(initialViewport);
    }
  }

  private handleMessage(raw: string): void {
    let msg: CdpMessage;
    try {
      msg = JSON.parse(raw) as CdpMessage;
    } catch {
      return;
    }

    if (typeof msg.id === 'number') {
      const entry = this.pending.get(msg.id);
      if (entry) {
        this.pending.delete(msg.id);
        if (msg.error) {
          entry.reject(new Error(`CDP error ${msg.error.code ?? ''}: ${msg.error.message ?? 'unknown'}`));
        } else {
          entry.resolve(msg.result);
        }
      }
      return;
    }

    if (!msg.method) return;
    const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : undefined;
    const params = msg.params ?? {};

    if (msg.method === 'Target.attachedToTarget') {
      const childSessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined;
      if (childSessionId) {
        void this.send('Runtime.enable', undefined, childSessionId).catch(() => undefined);
      }
      return;
    }

    if (msg.method === 'Target.detachedFromTarget') {
      const deadSessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined;
      if (deadSessionId) {
        for (const [k, rec] of this.contexts) {
          if (rec.sessionId === deadSessionId) this.contexts.delete(k);
        }
      }
      return;
    }

    if (msg.method === 'Runtime.executionContextCreated') {
      const ctx = params.context as
        | { id?: number; auxData?: { isDefault?: boolean; frameId?: string; type?: string } }
        | undefined;
      if (ctx && typeof ctx.id === 'number') {
        const isDefault =
          ctx.auxData?.isDefault !== false &&
          (ctx.auxData?.type === undefined || ctx.auxData.type === 'default');
        const key = `${sessionId ?? ''}:${ctx.id}`;
        this.contexts.set(key, {
          key,
          contextId: ctx.id,
          sessionId,
          frameId: ctx.auxData?.frameId,
          isDefault,
        });
      }
      return;
    }

    if (msg.method === 'Runtime.executionContextDestroyed') {
      const ctxId = params.executionContextId;
      if (typeof ctxId === 'number') {
        this.contexts.delete(`${sessionId ?? ''}:${ctxId}`);
      }
      return;
    }

    if (msg.method === 'Runtime.executionContextsCleared') {
      for (const [k, rec] of this.contexts) {
        if (rec.sessionId === sessionId) this.contexts.delete(k);
      }
      return;
    }

    if (msg.method === 'Runtime.consoleAPICalled') {
      const callType = typeof params.type === 'string' ? params.type : 'log';
      const args = Array.isArray(params.args) ? (params.args as RemoteObjectLike[]) : [];
      const text = args.map((a) => formatRemoteObject(a)).join(' ');
      const payload = {
        type: () => callType,
        text: () => text,
      };
      for (const cb of [...this.consoleListeners]) {
        cb(payload);
      }
      return;
    }

    if (msg.method === 'Runtime.exceptionThrown') {
      const details = params.exceptionDetails as Record<string, unknown> | undefined;
      const err = new Error(formatExceptionDetails(details));
      for (const cb of [...this.pageErrorListeners]) {
        cb(err);
      }
      return;
    }

    if (!sessionId) {
      const waiters = this.eventWaiters.get(msg.method);
      if (waiters && waiters.length > 0) {
        this.eventWaiters.delete(msg.method);
        for (const w of waiters) w();
      }
    }
  }

  private send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<unknown> {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP socket not open for ${method}`));
    }
    const id = this.nextId++;
    const payload: Record<string, unknown> = { id, method };
    if (params) payload.params = params;
    if (sessionId) payload.sessionId = sessionId;

    return new Promise<unknown>((resolveSend, rejectSend) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          rejectSend(new Error(`CDP timeout waiting for ${method}`));
        }
      }, 15_000);
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolveSend(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          rejectSend(err);
        },
      });
      this.ws.send(JSON.stringify(payload));
    });
  }

  private waitForEvent(method: string, timeoutMs = 15_000): Promise<void> {
    return new Promise<void>((resolveEvt, rejectEvt) => {
      const timer = setTimeout(() => {
        const list = this.eventWaiters.get(method);
        if (list) {
          const next = list.filter((fn) => fn !== onFire);
          if (next.length > 0) this.eventWaiters.set(method, next);
          else this.eventWaiters.delete(method);
        }
        rejectEvt(new Error(`Timed out waiting for CDP event ${method}`));
      }, timeoutMs);

      const onFire = () => {
        clearTimeout(timer);
        resolveEvt();
      };

      const existing = this.eventWaiters.get(method);
      if (existing) existing.push(onFire);
      else this.eventWaiters.set(method, [onFire]);
    });
  }

  private mainContextId(): number | undefined {
    let fallback: number | undefined;
    for (const rec of this.contexts.values()) {
      if (rec.sessionId || !rec.isDefault) continue;
      if (this.rootFrameId && rec.frameId === this.rootFrameId) return rec.contextId;
      if (fallback === undefined) fallback = rec.contextId;
    }
    return fallback;
  }

  private async evaluateInContext<T, A>(
    fn: (arg: A) => T,
    arg: A,
    contextId?: number,
    sessionId?: string,
  ): Promise<T> {
    const serializedArg = arg === undefined ? '' : JSON.stringify(arg);
    const expression = `(${fn.toString()})(${serializedArg})`;
    const params: Record<string, unknown> = {
      expression,
      returnByValue: true,
      awaitPromise: true,
    };
    if (typeof contextId === 'number') {
      params.contextId = contextId;
    }
    const res = (await this.send('Runtime.evaluate', params, sessionId)) as {
      result?: { value?: T };
      exceptionDetails?: Record<string, unknown>;
    };
    if (res?.exceptionDetails) {
      throw new Error(formatExceptionDetails(res.exceptionDetails));
    }
    return res?.result?.value as T;
  }

  on(event: 'console', cb: (msg: { type(): string; text(): string }) => void): void;
  on(event: 'pageerror', cb: (err: Error) => void): void;
  on(
    event: 'console' | 'pageerror',
    cb: ((msg: { type(): string; text(): string }) => void) | ((err: Error) => void),
  ): void {
    if (event === 'console') {
      this.consoleListeners.push(cb as (msg: { type(): string; text(): string }) => void);
    } else {
      this.pageErrorListeners.push(cb as (err: Error) => void);
    }
  }

  async setViewportSize(size: { width: number; height: number }): Promise<void> {
    await this.send('Emulation.setDeviceMetricsOverride', {
      width: Math.max(1, Math.round(size.width)),
      height: Math.max(1, Math.round(size.height)),
      deviceScaleFactor: 1,
      mobile: false,
    });
  }

  async goto(url: string, opts?: { waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' }): Promise<void> {
    const eventName = opts?.waitUntil === 'domcontentloaded' ? 'Page.domContentEventFired' : 'Page.loadEventFired';
    const readyPromise = this.waitForEvent(eventName, 15_000);
    await this.send('Page.navigate', { url });
    await readyPromise;
  }

  async evaluate<T, A = unknown>(fn: (arg: A) => T, arg?: A): Promise<T> {
    return this.evaluateInContext(fn, arg as A, this.mainContextId(), undefined);
  }

  async waitForFunction(
    fn: (arg?: unknown) => unknown,
    arg?: unknown,
    opts?: { timeout?: number },
  ): Promise<void> {
    const timeout = typeof opts?.timeout === 'number' && opts.timeout > 0 ? opts.timeout : 5000;
    const deadline = Date.now() + timeout;
    for (;;) {
      try {
        const val = await this.evaluate(fn, arg);
        if (val) return;
      } catch {
        // Retry until timeout during navigation/boot transitions.
      }
      if (Date.now() >= deadline) {
        throw new Error(`waitForFunction timed out after ${timeout}ms`);
      }
      await this.waitForTimeout(30);
    }
  }

  async waitForTimeout(ms: number): Promise<void> {
    await new Promise((r) => setTimeout(r, ms));
  }

  locator(selector: string): PlaywrightLocatorLike {
    const page = this;
    const makeLocator = (): PlaywrightLocatorLike => ({
      count: async () =>
        page.evaluate((sel) => document.querySelectorAll(sel).length, selector),
      first: () => makeLocator(),
      waitFor: async (opts) => {
        const state = opts?.state ?? 'visible';
        const timeout = typeof opts?.timeout === 'number' && opts.timeout > 0 ? opts.timeout : 5000;
        const deadline = Date.now() + timeout;
        for (;;) {
          const matched = await page.evaluate(
            ({ sel, targetState }: { sel: string; targetState: string }) => {
              const el = document.querySelector(sel);
              if (targetState === 'detached') return el === null;
              if (targetState === 'attached') return el !== null;
              const visible = (() => {
                if (!(el instanceof Element)) return false;
                const st = window.getComputedStyle(el);
                if (st.display === 'none' || st.visibility === 'hidden') return false;
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              })();
              return targetState === 'hidden' ? !visible : visible;
            },
            { sel: selector, targetState: state },
          );
          if (matched) return;
          if (Date.now() >= deadline) {
            throw new Error(`locator(${selector}).waitFor(${state}) timed out after ${timeout}ms`);
          }
          await page.waitForTimeout(30);
        }
      },
      click: async () => {
        const box = await page.evaluate((sel) => {
          const el = document.querySelector(sel);
          if (!(el instanceof HTMLElement)) return null;
          el.scrollIntoView({ block: 'center', inline: 'center' });
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) {
            el.click();
            return { directClicked: true, x: 0, y: 0 };
          }
          return { directClicked: false, x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }, selector);
        if (!box) {
          throw new Error(`locator(${selector}).click(): element not found`);
        }
        if (box.directClicked) return;
        await page.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: box.x,
          y: box.y,
          button: 'none',
          clickCount: 0,
        });
        await page.send('Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x: box.x,
          y: box.y,
          button: 'left',
          clickCount: 1,
        });
        await page.send('Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x: box.x,
          y: box.y,
          button: 'left',
          clickCount: 1,
        });
      },
    });
    return makeLocator();
  }

  frames(): PlaywrightFrameLike[] {
    const list: PlaywrightFrameLike[] = [];
    for (const rec of this.contexts.values()) {
      if (!rec.isDefault) continue;
      const contextId = rec.contextId;
      const sessionId = rec.sessionId;
      list.push({
        evaluate: <T>(fn: () => T) => this.evaluateInContext(fn, undefined, contextId, sessionId),
      });
    }
    return list;
  }

  async close(): Promise<void> {
    if (!this.closed && this.ws.readyState === WebSocket.OPEN) {
      this.ws.close();
    }
    this.closed = true;
  }
}

export function createCdpChromiumDriver(executablePath: string): PlaywrightChromiumLike {
  return {
    async launch(): Promise<PlaywrightBrowserLike> {
      const userDataDir = await mkdtemp(join(tmpdir(), 'od-cdp-profile-'));
      const stderrLog: string[] = [];
      const isHeadlessShell = basename(executablePath).toLowerCase().includes('headless');
      const args = [
        isHeadlessShell ? '--headless' : '--headless=new',
        '--remote-debugging-port=0',
        '--remote-debugging-address=127.0.0.1',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-gpu',
        '--disable-extensions',
        '--disable-background-networking',
        '--disable-sync',
        '--metrics-recording-only',
        '--mute-audio',
        ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
        `--user-data-dir=${userDataDir}`,
        'about:blank',
      ];

      const child = spawn(executablePath, args, {
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      const onProcessExit = () => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
        }
      };
      process.once('exit', onProcessExit);
      const pages = new Set<CdpPage>();

      const cleanupChild = async () => {
        process.off('exit', onProcessExit);
        if (child.exitCode === null && child.signalCode === null) {
          const exitPromise = new Promise<void>((res) => {
            child.once('exit', () => res());
          });
          child.kill('SIGTERM');
          const killTimer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
              child.kill('SIGKILL');
            }
          }, 1500);
          await Promise.race([exitPromise, new Promise((res) => setTimeout(res, 2500))]);
          clearTimeout(killTimer);
        }
        await rm(userDataDir, { recursive: true, force: true }).catch(() => undefined);
      };

      let pageWsUrl: string;
      try {
        const browserWsUrl = await waitForDevToolsWsUrl(child, stderrLog);
        pageWsUrl = await resolvePageTargetWsUrl(browserWsUrl);
      } catch (err) {
        await cleanupChild();
        throw err;
      }

      let primaryUsed = false;
      return {
        async newPage(opts) {
          if (primaryUsed) {
            throw new Error('CDP fallback driver supports one active verification page per browser instance');
          }
          primaryUsed = true;
          const page = await CdpPage.connect(pageWsUrl, opts?.viewport);
          pages.add(page);
          return page;
        },
        async close() {
          for (const p of pages) {
            await p.close().catch(() => undefined);
          }
          pages.clear();
          await cleanupChild();
        },
      };
    },
  };
}
