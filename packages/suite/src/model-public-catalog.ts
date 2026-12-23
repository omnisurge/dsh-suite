type PublicCatalogSource = 'models.dev' | 'openrouter';

type CacheEntry = { value: unknown; expiresAt: number };

type Flight = {
  controller: AbortController;
  promise: Promise<unknown | null>;
  consumers: number;
  done: boolean;
  timer?: ReturnType<typeof setTimeout>;
};

const URLS: Record<PublicCatalogSource, string> = {
  'models.dev': 'https://models.dev/api.json',
  openrouter: 'https://openrouter.ai/api/v1/models',
};

const FAILED = Symbol('public-catalog-failed');
const DEFAULT_TIMEOUT_MS = 4500;
const MAX_TIMEOUT_MS = 30_000;
const DEFAULT_TTL_MS = 5 * 60_000;
const MAX_BODY_BYTES = 32 * 1024 * 1024;

async function readPublicJson(response: Response): Promise<unknown> {
  const declaredLength = Number(response.headers.get('content-length'));
  if (declaredLength > MAX_BODY_BYTES) {
    await response.body?.cancel();
    throw new Error('public catalog response too large');
  }
  if (response.body === null) return await response.json();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        throw new Error('public catalog response too large');
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(text + decoder.decode());
}

export class PublicModelCatalog {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly ttlMs: number;
  private readonly closeController = new AbortController();
  private readonly cache = new Map<PublicCatalogSource, CacheEntry>();
  private readonly flights = new Map<PublicCatalogSource, Flight>();
  private closed = false;

  constructor(options: {
    fetch?: typeof fetch;
    now?: () => number;
    timeoutMs?: number;
    ttlMs?: number;
  } = {}) {
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.timeoutMs = typeof options.timeoutMs === 'number'
      && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.min(options.timeoutMs, MAX_TIMEOUT_MS)
      : DEFAULT_TIMEOUT_MS;
    this.ttlMs = typeof options.ttlMs === 'number'
      && Number.isFinite(options.ttlMs) && options.ttlMs >= 0
      ? options.ttlMs
      : DEFAULT_TTL_MS;
  }

  private async request(source: PublicCatalogSource, signal: AbortSignal): Promise<unknown> {
    try {
      const fetchImpl = this.fetchImpl;
      const response = await fetchImpl(URLS[source], {
        method: 'GET',
        redirect: 'error',
        credentials: 'omit',
        headers: { accept: 'application/json' },
        signal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        return FAILED;
      }
      return await readPublicJson(response);
    } catch {
      return FAILED;
    }
  }

  private start(source: PublicCatalogSource): Flight {
    const controller = new AbortController();
    const flight: Flight = { controller, consumers: 0, done: false, promise: Promise.resolve(null) };
    let aborted!: (value: typeof FAILED) => void;
    const abandonment = new Promise<typeof FAILED>(resolve => { aborted = resolve; });
    const onAbort = () => aborted(FAILED);
    controller.signal.addEventListener('abort', onAbort, { once: true });
    flight.timer = setTimeout(() => controller.abort(), this.timeoutMs);
    flight.promise = Promise.race([this.request(source, controller.signal), abandonment]).then(result => {
      flight.done = true;
      if (flight.timer !== undefined) clearTimeout(flight.timer);
      controller.signal.removeEventListener('abort', onAbort);
      if (this.flights.get(source) === flight) this.flights.delete(source);
      if (result !== FAILED && !this.closed && !controller.signal.aborted && this.ttlMs > 0) {
        this.cache.set(source, { value: result, expiresAt: this.now() + this.ttlMs });
      }
      return result === FAILED ? null : result;
    });
    this.flights.set(source, flight);
    return flight;
  }

  async load(source: PublicCatalogSource, signal: AbortSignal): Promise<unknown | null> {
    if (this.closed || signal.aborted || !Object.hasOwn(URLS, source)) return null;
    const cached = this.cache.get(source);
    if (cached !== undefined) {
      if (cached.expiresAt > this.now()) return cached.value;
      this.cache.delete(source);
    }
    let flight = this.flights.get(source);
    if (flight === undefined || flight.controller.signal.aborted) flight = this.start(source);
    flight.consumers += 1;
    const closeSignal = this.closeController.signal;
    return await new Promise(resolve => {
      let settled = false;
      const finish = (value: unknown | null) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', abandon);
        closeSignal.removeEventListener('abort', abandon);
        flight.consumers -= 1;
        if (!flight.done && flight.consumers === 0) flight.controller.abort();
        resolve(value);
      };
      const abandon = () => finish(null);
      signal.addEventListener('abort', abandon, { once: true });
      closeSignal.addEventListener('abort', abandon, { once: true });
      void flight.promise.then(
        value => finish(this.closed || signal.aborted ? null : value),
        () => finish(null),
      );
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.cache.clear();
    for (const flight of this.flights.values()) {
      if (flight.timer !== undefined) clearTimeout(flight.timer);
      flight.controller.abort();
    }
    this.flights.clear();
    this.closeController.abort();
  }
}
