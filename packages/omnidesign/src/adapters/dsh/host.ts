import { stopSuiteCompiler } from '../../core/compiler.js';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Context } from '@deepseek-ai/cordis';
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import { OmniDesignDshService } from './service.js';
import { registerOmniDesignTools } from './tools.js';
import type {
  DesignSessionSummary,
  DshLoadSessionResult,
  DshSavePatchResult,
  DshStateFrame,
  DshSubmitReviewResult,
  PatchInput,
} from './types.js';

export const name = 'omnisurge-omnidesign';
export const inject = ['tools', 'typert'];
export { OmniDesignDshService } from './service.js';
export { registerOmniDesignTools } from './tools.js';

export interface OmniDesignPluginConfig {
  dataDir?: string;
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    omnisurgeOmniDesign: OmniDesignRemoteService;
  }
}

function getOptionalService<T>(ctx: Context, serviceName: string): T | undefined {
  const getter = (ctx as unknown as { get?: (name: string) => unknown }).get;
  if (typeof getter !== 'function') return undefined;
  try {
    return getter.call(ctx, serviceName) as T | undefined;
  } catch {
    return undefined;
  }
}

export class OmniDesignRemoteService extends TypertRemoteService {
  constructor(
    ctx: Context,
    readonly service: OmniDesignDshService,
  ) {
    super(ctx, 'omnisurgeOmniDesign');
  }

  @Remote
  async snapshot(sessionId?: string, chatSessionId?: string): Promise<DshStateFrame> {
    return this.service.snapshot(sessionId, chatSessionId);
  }

  @Remote
  async loadSession(sessionId?: string, chatSessionId?: string): Promise<DshLoadSessionResult> {
    return this.service.loadSession(sessionId, chatSessionId);
  }

  @Remote
  async savePatch(sessionId: string, patch: PatchInput, chatSessionId?: string): Promise<DshSavePatchResult> {
    return this.service.savePatch(sessionId, patch, chatSessionId);
  }

  @Remote
  async listSessions(): Promise<DesignSessionSummary[]> {
    return this.service.list();
  }

  @Remote
  async submitReview(
    sessionId: string,
    patch?: PatchInput,
    chatSessionId?: string,
  ): Promise<DshSubmitReviewResult> {
    return this.service.submitReview(sessionId, patch, chatSessionId);
  }

  @Remote({ mode: 'stream' })
  async *streamState(signal?: AbortSignal): AsyncIterable<DshStateFrame> {
    const queue: DshStateFrame[] = [];
    let wake: (() => void) | null = null;
    const disposeSignal = this.service.disposeSignal;
    const isStopped = () => Boolean(signal?.aborted || disposeSignal.aborted);

    const onWake = () => {
      if (wake) {
        const fn = wake;
        wake = null;
        fn();
      }
    };

    const stop = this.service.subscribe((frame) => {
      queue.push(frame);
      onWake();
    });

    signal?.addEventListener('abort', onWake, { once: true });
    disposeSignal.addEventListener('abort', onWake, { once: true });

    try {
      if (!isStopped()) {
        yield await this.service.snapshot();
      }
      while (!isStopped()) {
        if (queue.length > 0) {
          yield queue.shift()!;
          continue;
        }
        await new Promise<void>((res) => {
          wake = res;
        });
      }
    } finally {
      stop();
      signal?.removeEventListener('abort', onWake);
      disposeSignal.removeEventListener('abort', onWake);
    }
  }
}

export async function apply(ctx: Context, config: OmniDesignPluginConfig = {}, assets?: { appHtmlPath: string }): Promise<void> {
  let resolvedDir = typeof config?.dataDir === 'string' && config.dataDir.trim() ? config.dataDir.trim() : undefined;
  if (!resolvedDir) {
    const profileCtx = getOptionalService<{ dir?: string }>(ctx, 'profileContext');
    if (typeof profileCtx?.dir === 'string' && profileCtx.dir.trim()) {
      resolvedDir = join(profileCtx.dir.trim(), '.omnisurge-omnidesign', 'data');
    }
  }

  const appHtmlPath = assets?.appHtmlPath ?? resolve(dirname(fileURLToPath(import.meta.url)), '..', 'ui', 'app.html');
  const service = new OmniDesignDshService({ dataDir: resolvedDir, appHtmlPath });
  const unregisterTools = registerOmniDesignTools(ctx, service);
  let remoteService: OmniDesignRemoteService | null = new OmniDesignRemoteService(ctx, service);

  ctx.effect(() => () => {
    unregisterTools();
    service.dispose();
    remoteService = null;
    if (assets) return stopSuiteCompiler();
  });
}
