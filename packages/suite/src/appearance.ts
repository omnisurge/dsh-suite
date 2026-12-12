import type { Context } from '@deepseek-ai/cordis';
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import { AppearanceThemeStore } from './appearance-store.js';
import type { AppearanceThemeImportRequest, AppearanceThemePatch, AppearanceThemeSnapshot, AppearanceThemeStreamFrame, AppearanceThemeUpdateResult } from './types.js';

export const name = 'omnisurge-appearance';
export const inject: string[] = [];
declare module '@deepseek-ai/cordis' { interface Context { omnisurgeAppearance: AppearanceHost; } }
export function apply(ctx: Context) { new AppearanceHost(ctx); }

export class AppearanceHost extends TypertRemoteService {
  readonly version: string = '__OMNISURGE_PACKAGE_VERSION__';
  private readonly lifetimeAbort = new AbortController();
  private readonly store: AppearanceThemeStore;

  constructor(ctx: Context) {
    super(ctx, 'omnisurgeAppearance');
    this.store = new AppearanceThemeStore(() => {
      const profile = (ctx as unknown as { get(name: string): unknown }).get('profileContext') as { dir?: unknown } | undefined;
      return typeof profile?.dir === 'string' && profile.dir.length > 0 ? profile.dir : null;
    });
    ctx.effect(() => () => {
      this.lifetimeAbort.abort();
      return this.store.close();
    }, 'omnisurge appearance: close theme streams and drain persistence');
  }

  @Remote
  async readAppearanceTheme(): Promise<AppearanceThemeSnapshot> { return this.store.read(); }

  @Remote
  async updateAppearanceTheme(patch: AppearanceThemePatch): Promise<AppearanceThemeUpdateResult> { return this.store.update(patch); }

  @Remote
  async importAppearanceTheme(request: AppearanceThemeImportRequest): Promise<AppearanceThemeUpdateResult> { return this.store.importJson(request?.json); }

  @Remote
  async resetAppearanceTheme(): Promise<AppearanceThemeUpdateResult> { return this.store.reset(); }

  @Remote({ mode: 'stream' })
  async *followAppearanceTheme(signal?: AbortSignal): AsyncIterable<AppearanceThemeStreamFrame> {
    const lifetime = this.lifetimeAbort.signal;
    yield* this.store.follow(signal ? AbortSignal.any([signal, lifetime]) : lifetime);
  }
}
