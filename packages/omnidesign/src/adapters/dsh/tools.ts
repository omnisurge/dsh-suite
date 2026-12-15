import type { Context } from '@deepseek-ai/cordis';
import { defineTool } from '@deepseek-ai/dsh-tools';
import type { OpenSessionInput, UpdateSessionInput, ViewportWidthPreset } from '../../core/schema.js';
import { collectSessionWarnings } from '../../core/store.js';
import type { VerifyTheme } from '../../core/verify.js';
import type { OmniDesignDshService } from './service.js';

function readChatSessionId(exec: unknown): string | undefined {
  if (!exec || typeof exec !== 'object') return undefined;
  const rec = exec as { session?: unknown; agent?: { session?: unknown } };
  const session = (rec.session ?? rec.agent?.session) as
    | { id?: unknown; header?: { id?: unknown } }
    | undefined;
  if (!session || typeof session !== 'object') return undefined;
  if (typeof session.header?.id === 'string' && session.header.id.trim()) {
    return session.header.id.trim();
  }
  if (typeof session.id === 'string' && session.id.trim()) {
    return session.id.trim();
  }
  return undefined;
}

export function registerOmniDesignTools(ctx: Context, service: OmniDesignDshService): () => void {
  const tools = (ctx as unknown as { tools?: { register?: (tool: unknown) => () => void } }).tools;
  if (!tools || typeof tools.register !== 'function') {
    throw new Error('OMNIDESIGN_TOOLS_UNAVAILABLE: ctx.tools.register is missing');
  }

  const disposers: Array<() => void> = [];

  disposers.push(
    tools.register(
      defineTool({
        name: 'omnidesign_open',
        description:
          'Open or create an interactive multi-variant UI design stage in the DSH right sidebar. Prefer React TSX (tsx/entryPath) or CSF 3.0 storyPath with workspace .omnidesign.json UI Kit instead of hand-coding large raw HTML/CSS duplicates. Avoid vh/dvh heights inside variants and run omnidesign_verify before presenting. Calling with {} opens the latest design session.',
        parameters: {
          sessionId: { type: 'string', description: 'Optional session ID.' },
          title: { type: 'string', description: 'Short title for the comparison session.' },
          description: { type: 'string', description: 'Optional design review context.' },
          baselineVariantId: { type: 'string', description: 'Baseline variant ID for height delta %.' },
          defaultLayout: { type: 'string', enum: ['stream', 'side-by-side', 'focus'] },
          defaultWidth: { type: 'string', enum: ['375', '440', '580', '720', 'fluid'] },
          defaultTheme: { type: 'string', enum: ['host', 'light', 'dark'] },
          resolveDir: {
            type: 'string',
            description: 'Optional absolute workspace/package directory for TSX import resolution and .omnidesign.json Kit discovery.',
          },
          kitEntryPath: {
            type: 'string',
            description: 'Optional absolute path to a shared UI Kit entry (.ts/.tsx/.js/.mjs) pre-bundled and cached across variants.',
          },
          kitExternals: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional bare module specifiers externalized from TSX variants to the shared UI Kit.',
          },
          storyPath: {
            type: 'string',
            description: 'Optional absolute path to a CSF 3.0 .stories.tsx file expanded into comparison variants.',
          },
          storyNames: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional subset/order of named exports to render from top-level storyPath.',
          },
          sharedCss: { type: 'string', description: 'Optional stylesheet prepended to every variant iframe.' },
          sharedCssPaths: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional absolute paths to .css files loaded and prepended to every variant iframe.',
          },
          sharedJs: { type: 'string', description: 'Optional script executed before each variant script.' },
          sharedJsPaths: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional absolute paths to .js/.mjs files executed before each variant script.',
          },
          sourceHtmlPath: { type: 'string', description: 'Optional absolute path to a standalone HTML file.' },
          controls: {
            type: 'array',
            description: 'Declarative UI control switches (type must be "segmented" or "toggle").',
            items: { type: 'json' },
          },
          variants: {
            type: 'array',
            description: 'Variants to render side-by-side or in stream flow (prefer tsx/entryPath/storyPath with workspace UI Kit; also supports html/css/script/scriptPath/sourceHtmlPath/resolveDir).',
            items: { type: 'json' },
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: true,
            properties: {
              sessionId: { type: 'string' },
              title: { type: 'string' },
              revision: { type: 'integer' },
              created: { type: 'boolean' },
              variantCount: { type: 'integer' },
              sessions: { type: 'json' },
              warnings: { type: 'json' },
            },
          },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        timeoutMs: 30_000,
        isConcurrencySafe: () => true,
        execute: async (rawArgs, exec) => {
          const chatSessionId = readChatSessionId(exec);
          const input = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as OpenSessionInput;
          const res = await service.open(input, chatSessionId);
          const warnings = await collectSessionWarnings(res.session);
          return JSON.parse(
            JSON.stringify({
              sessionId: res.session?.id ?? '',
              title: res.session?.title ?? '',
              revision: res.session?.revision ?? 0,
              created: res.created,
              variantCount: res.session?.variants.length ?? 0,
              sessions: res.sessions,
              ...(warnings.length > 0 ? { warnings } : {}),
            }),
          );
        },
      }),
    ),
  );

  disposers.push(
    tools.register(
      defineTool({
        name: 'omnidesign_update',
        description:
          'Incrementally update variants (prefer TSX/entryPath/storyPath with workspace UI Kit), Kit settings, controls, or mark comments resolved in an existing OmniDesign session while preserving open comments.',
        parameters: {
          sessionId: { type: 'string', required: true, description: 'Target OmniDesign session ID.' },
          title: { type: 'string' },
          description: { type: 'string' },
          baselineVariantId: { type: 'string' },
          defaultLayout: { type: 'string', enum: ['stream', 'side-by-side', 'focus'] },
          defaultWidth: { type: 'string', enum: ['375', '440', '580', '720', 'fluid'] },
          defaultTheme: { type: 'string', enum: ['host', 'light', 'dark'] },
          resolveDir: {
            type: 'string',
            description: 'Optional absolute directory for TSX import resolution and .omnidesign.json discovery ("" clears).',
          },
          kitEntryPath: {
            type: 'string',
            description: 'Optional absolute path to a shared UI Kit entry ("" clears existing Kit).',
          },
          kitExternals: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional bare module specifiers externalized to the shared UI Kit.',
          },
          sharedCss: { type: 'string', description: 'Optional stylesheet prepended to every variant iframe.' },
          sharedCssPaths: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional absolute paths to .css files loaded and prepended to every variant iframe.',
          },
          sharedJs: { type: 'string', description: 'Optional script executed before each variant script.' },
          sharedJsPaths: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional absolute paths to .js/.mjs files executed before each variant script.',
          },
          controls: { type: 'array', items: { type: 'json' } },
          variants: { type: 'array', items: { type: 'json' } },
          replaceVariants: {
            type: 'boolean',
            description: 'Replace all variants instead of updating/adding in place.',
          },
          removeVariantIds: { type: 'array', items: { type: 'string' } },
          resolveCommentIds: { type: 'array', items: { type: 'string' } },
          clearEditsForUpdatedVariants: { type: 'boolean' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: true,
            properties: {
              sessionId: { type: 'string', required: true },
              revision: { type: 'integer', required: true },
              variantCount: { type: 'integer', required: true },
              warnings: { type: 'json' },
            },
          },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        timeoutMs: 30_000,
        isConcurrencySafe: () => true,
        execute: async (rawArgs, exec) => {
          const chatSessionId = readChatSessionId(exec);
          const session = await service.update(rawArgs as unknown as UpdateSessionInput, chatSessionId);
          const warnings = await collectSessionWarnings(session);
          return JSON.parse(
            JSON.stringify({
              sessionId: session.id,
              revision: session.revision,
              variantCount: session.variants.length,
              ...(warnings.length > 0 ? { warnings } : {}),
            }),
          );
        },
      }),
    ),
  );

  disposers.push(
    tools.register(
      defineTool({
        name: 'omnidesign_get_patch',
        description:
          'Read the latest structured DesignPatch (DOM edits, pinned comments, selected variant, and real px metrics) for an OmniDesign session.',
        parameters: {
          sessionId: { type: 'string', description: 'Optional OmniDesign session ID (defaults to active/latest).' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: true,
            properties: {
              sessionId: { type: 'string', required: true },
              title: { type: 'string', required: true },
              patch: { type: 'json', required: true },
              summary: { type: 'string', required: true },
            },
          },
          render: (_args, value) => {
            const v = value as { summary?: string; patch?: unknown };
            return [{ type: 'text', text: `${v.summary ?? ''}\n\n\`\`\`json\n${JSON.stringify(v.patch, null, 2)}\n\`\`\`` }];
          },
        },
        timeoutMs: 10_000,
        isConcurrencySafe: () => true,
        execute: async (rawArgs, exec) => {
          const chatSessionId = readChatSessionId(exec);
          const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as { sessionId?: string };
          const { session, patch, summary } = await service.getPatch(args.sessionId, chatSessionId);
          return JSON.parse(
            JSON.stringify({
              sessionId: session.id,
              title: session.title,
              patch,
              summary,
            }),
          );
        },
      }),
    ),
  );

  disposers.push(
    tools.register(
      defineTool({
        name: 'omnidesign_list',
        description: 'List saved OmniDesign sessions with variant, edit, and unresolved comment counts.',
        parameters: {},
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              sessions: { type: 'json', required: true },
            },
          },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        timeoutMs: 10_000,
        isConcurrencySafe: () => true,
        execute: async () => {
          const sessions = await service.list();
          return JSON.parse(JSON.stringify({ sessions }));
        },
      }),
    ),
  );

  disposers.push(
    tools.register(
      defineTool({
        name: 'omnidesign_verify',
        description:
          'Run a built-in headless Chromium visual smoke check across widths/themes (console errors, horizontal overflow, header wrap, dialog opacity, controls).',
        parameters: {
          sessionId: { type: 'string', description: 'Optional OmniDesign session ID (defaults to active/latest).' },
          widths: {
            type: 'array',
            description: 'Viewport width presets to check (default ["440", "580"]).',
            items: { type: 'string', enum: ['375', '440', '580', '720', 'fluid'] },
          },
          themes: {
            type: 'array',
            description: 'Themes to check (default ["light", "dark"]).',
            items: { type: 'string', enum: ['light', 'dark'] },
          },
          checkControls: { type: 'boolean', description: 'Sweep declared controls and fail on errors (default true).' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: true,
            properties: {
              ok: { type: 'boolean', required: true },
              available: { type: 'boolean', required: true },
              sessionId: { type: 'string', required: true },
              revision: { type: 'integer', required: true },
              summary: { type: 'string', required: true },
            },
          },
          render: (_args, value) => [{ type: 'text', text: (value as { summary?: string }).summary ?? JSON.stringify(value) }],
        },
        timeoutMs: 45_000,
        isConcurrencySafe: () => true,
        execute: async (rawArgs, exec) => {
          const chatSessionId = readChatSessionId(exec);
          const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as {
            sessionId?: string;
            widths?: ViewportWidthPreset[];
            themes?: VerifyTheme[];
            checkControls?: boolean;
          };
          return JSON.parse(
            JSON.stringify(
              await service.verify({
                sessionId: args.sessionId,
                chatSessionId,
                widths: args.widths,
                themes: args.themes,
                checkControls: args.checkControls,
              }),
            ),
          );
        },
      }),
    ),
  );

  disposers.push(
    tools.register(
      defineTool({
        name: 'omnidesign_wait_review',
        description:
          'Optionally wait until the user clicks "Submit Review" inside the OmniDesign right sidebar and return the submitted DesignPatch.',
        parameters: {
          sessionId: { type: 'string', description: 'Optional OmniDesign session ID.' },
          timeoutMs: { type: 'integer', description: 'Optional timeout in milliseconds (default 300000).' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: true,
            properties: {
              status: { type: 'string', enum: ['submitted', 'timeout', 'cancelled'], required: true },
              sessionId: { type: 'string', required: true },
              patch: { type: 'json', required: true },
              summary: { type: 'string', required: true },
            },
          },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        timeoutMs: 610_000,
        isConcurrencySafe: () => true,
        execute: async (rawArgs, exec) => {
          const chatSessionId = readChatSessionId(exec);
          const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as {
            sessionId?: string;
            timeoutMs?: number;
          };
          return JSON.parse(
            JSON.stringify(
              await service.waitReview({
                sessionId: args.sessionId,
                chatSessionId,
                timeoutMs: args.timeoutMs,
                signal: exec.signal,
              }),
            ),
          );
        },
      }),
    ),
  );

  return () => {
    for (const stop of disposers.splice(0)) {
      try {
        stop();
      } catch {
        // Ignore cleanup errors during plugin teardown.
      }
    }
  };
}
