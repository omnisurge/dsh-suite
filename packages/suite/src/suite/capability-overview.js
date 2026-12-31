/**
 * Pure read-only capability overview model and dynamic Cordis registry for the Suite page
 * (ADR-117 D5, ADR-151 D3).
 *
 * Strictly derives each declared Host component's badge from live componentsStatus state
 * (and live OCR / document-parse capabilities for the multimodal entry) without inventing
 * "ready" for disabled, unconfigured, or unread capabilities. No switches or configuration inputs
 * live here; official plugin rows and per-capability settings cards remain the single write owners.
 */

export const CAPABILITY_REGISTRY_SERVICE = 'omnisurgeCapabilityRegistry';

/** Fallback internal plumbing set for snapshots that predate the explicit `internal` boolean. */
const INTERNAL_COMPONENTS = new Set(['login-gateway']);

export const MODEL_PLUS_CAPABILITY = Object.freeze({id: 'model-plus', order: 82, titleKey: 'capModelPlusTitle', entryKey: 'capModelPlusEntry'});

export const DELIVERY_CAPABILITY = Object.freeze({
  id:'deliverable-actions', order:90, titleKey:'capDeliveryTitle', entryKey:'capDeliveryEntry',
});

export const OMNIDESIGN_CAPABILITY = Object.freeze({
  id: 'omnidesign',
  order: 100,
  titleKey: 'capOmniDesignTitle',
  entry(translate, component) {
    if (component.legacyEnabled === true) return translate('capOmniDesignLegacy');
    return translate(component.state === 'ready' ? 'capOmniDesignEntry' : 'capOmniDesignEnable');
  },
});

/** Canonical user-facing Suite capability descriptors (ADR-151 D2). */
export const BUILTIN_CAPABILITIES = Object.freeze([
  Object.freeze({id: 'web-search-searxng', order: 10, titleKey: 'capSearchTitle', entryKey: 'capSearchEntry'}),
  Object.freeze({id: 'skills-mcp', order: 20, titleKey: 'capToolsTitle', entryKey: 'capToolsEntry', badgeKey: 'capBadgeReady', tone: 'ok'}),
  Object.freeze({id: 'acp', order: 30, titleKey: 'capAcpTitle', entryKey: 'capAcpEntry', badgeKey: 'capBadgeReady', tone: 'ok'}),
  Object.freeze({id: 'ssh', order: 40, titleKey: 'capSshTitle', entryKey: 'capSshEntry', badgeKey: 'capBadgeReady', tone: 'ok'}),
  Object.freeze({id: 'secret-input', order: 50, titleKey: 'capSecretInputTitle', entryKey: 'capSecretInputEntry', badgeKey: 'capBadgeReady', tone: 'ok'}),
  Object.freeze({
    id: 'multimodal',
    order: 60,
    titleKey: 'capMultimodalTitle',
    entryKey: 'capMultimodalEntry',
    resolveBadge: ({multimodal}) => multimodalBadgeForCapabilities(multimodal),
  }),
  Object.freeze({id: 'agent-teams', order: 70, titleKey: 'capTeamsTitle', entryKey: 'capTeamsEntry'}),
  Object.freeze({id: 'effort-slider', order: 80, titleKey: 'capEffortTitle', entryKey: 'capEffortEntry', badgeKey: 'capBadgeReady', tone: 'ok'}),
  MODEL_PLUS_CAPABILITY,
  Object.freeze({id: 'appearance', order: 85, titleKey: 'capAppearanceTitle', entryKey: 'capAppearanceEntry', badgeKey: 'capBadgeReady', tone: 'ok'}),
  DELIVERY_CAPABILITY,
  OMNIDESIGN_CAPABILITY,
]);

export const CAPABILITY_COUNT = BUILTIN_CAPABILITIES.length;

/**
 * Create a context-scoped `omnisurgeCapabilityRegistry` owned by one root Client `apply(ctx)`.
 * Zero global state; multiple Cordis Contexts and HMR reloads stay isolated.
 */
export function createCapabilityRegistry() {
  let revision = 0;
  let disposed = false;
  let nextSeq = 0;
  const listeners = new Set();
  const entries = new Map();

  const notify = () => {
    revision += 1;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // Isolate subscriber render errors.
      }
    }
  };

  const service = {
    registerCapability(entry) {
      if (disposed || !entry || typeof entry.id !== 'string' || entry.id.length === 0) {
        return () => {};
      }
      const record = {entry, seq: nextSeq++};
      entries.set(entry.id, record);
      notify();
      let cleaned = false;
      return () => {
        if (cleaned) return;
        cleaned = true;
        if (entries.get(entry.id) === record) {
          entries.delete(entry.id);
          notify();
        }
      };
    },
  };

  return {
    service,
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getRevision() {
      return revision;
    },
    list() {
      if (disposed || entries.size === 0) return [];
      return [...entries.values()]
        .sort((a, b) => (a.entry.order ?? 1000) - (b.entry.order ?? 1000) || a.seq - b.seq)
        .map(record => record.entry);
    },
    clear() {
      disposed = true;
      entries.clear();
      notify();
      listeners.clear();
    },
  };
}

/**
 * Register a capability descriptor into the nearest Cordis `omnisurgeCapabilityRegistry`.
 * Safe no-op when an isolated unit test mounts a feature module without the Suite shell.
 */
export function registerCapabilityOnContext(ctx, entry) {
  if (typeof ctx?.inject !== 'function') return () => {};
  const scope = ctx.inject([CAPABILITY_REGISTRY_SERVICE], inner => {
    const svc = typeof inner?.get === 'function'
      ? inner.get(CAPABILITY_REGISTRY_SERVICE)
      : inner?.[CAPABILITY_REGISTRY_SERVICE];
    if (!svc || typeof svc.registerCapability !== 'function') return undefined;
    return svc.registerCapability(entry);
  });
  return () => {
    if (typeof scope?.dispose === 'function') scope.dispose();
  };
}

export function capabilityBadgeForState(state) {
  if (state === 'ready' || state === 'covered') return {badgeKey: 'capBadgeReady', tone: 'ok'};
  // `config-only` means the official row is enabled and active (fiberPhase === 'active') for a
  // declarative settings module that has no separate Host version probe (`nextAction: 'none'`).
  // Reporting it as "Needs setup" misled users who had already enabled and configured it.
  if (state === 'config-only') return {badgeKey: 'capBadgeEnabled', tone: 'muted'};
  if (state === 'disabled' || state === 'policy-disabled' || state === 'retired') return {badgeKey: 'capBadgeDisabled', tone: 'muted'};
  if (state === 'restart-required') return {badgeKey: 'capBadgeRestart', tone: 'warn'};
  if (state === 'waiting' || state === 'partial') return {badgeKey: 'capBadgeSetup', tone: 'warn'};
  return {badgeKey: 'capBadgeAttention', tone: 'warn'};
}

/**
 * Derive the multimodal capability badge from live `ocrCapabilities()` and
 * `documentParseCapabilities()` snapshots. Never hardcodes "Needs setup" when unread or ready.
 */
export function multimodalBadgeForCapabilities(multimodal) {
  const ocr = multimodal?.ocr ?? null;
  const docParse = multimodal?.docParse ?? null;
  // OCR runs the selected provider by default; its legacy configured flag describes that same
  // provider. Document parsing has no selected provider and can use any configured one.
  const ocrConfigured = ocr?.providerStates?.[ocr.selectedProvider]?.configured ?? ocr?.configured;
  const ocrReady = ocr?.enabled === true && ocrConfigured === true;
  const docReady = docParse?.enabled === true && Object.values(docParse.providerStates ?? {}).some(item => item?.configured === true);
  if (ocrReady || docReady) return {badgeKey: 'capBadgeReady', tone: 'ok'};
  if (ocr?.enabled === true || docParse?.enabled === true) return {badgeKey: 'capBadgeSetup', tone: 'warn'};
  if (ocr?.enabled === false && docParse?.enabled === false) return {badgeKey: 'capBadgeDisabled', tone: 'muted'};
  return {badgeKey: 'capBadgeUnknown', tone: 'muted'};
}

/** Components that belong on the user-facing capability surface (internal plumbing removed). */
export function visibleCapabilityComponents(componentsList) {
  if (!Array.isArray(componentsList)) return [];
  return componentsList.filter(
    component => component && typeof component.id === 'string' && component.internal !== true && !INTERNAL_COMPONENTS.has(component.id),
  );
}

function resolveText(value, key, translate, fallback, component) {
  if (typeof key === 'string' && key.length > 0) return translate(key);
  if (typeof value === 'function') return String(value(translate, component));
  if (typeof value === 'string' && value.length > 0) return value;
  return fallback;
}

/**
 * Build the read-only capability overview rows from live `componentsStatus.components` and
 * registered `omnisurgeCapabilityRegistry` entries. Returns an empty array when the Host has not
 * reported components yet. Internal rows (`internal: true` / `login-gateway`) are hidden.
 */
export function buildCapabilityOverview(componentsList, translate, multimodal = null, registeredCapabilities = null) {
  if (!Array.isArray(componentsList) || componentsList.length === 0) return [];
  const visible = visibleCapabilityComponents(componentsList);
  const componentsById = new Map(visible.map(component => [component.id, component]));
  const hasExplicitRegistry = Array.isArray(registeredCapabilities);
  const descriptors = hasExplicitRegistry ? registeredCapabilities : BUILTIN_CAPABILITIES;
  const rows = [];
  const seen = new Set();

  for (const descriptor of descriptors) {
    if (!descriptor || typeof descriptor.id !== 'string' || descriptor.internal === true || seen.has(descriptor.id)) {
      continue;
    }
    seen.add(descriptor.id);
    const component = componentsById.get(descriptor.id);
    if (component) {
      const resolved = component.state === 'ready' && typeof descriptor.resolveBadge === 'function'
        ? descriptor.resolveBadge({multimodal, translate})
        : capabilityBadgeForState(component.state);
      const badgeKey = resolved?.badgeKey ?? 'capBadgeUnknown';
      const tone = resolved?.tone ?? 'muted';
      rows.push({
        id: component.id,
        title: resolveText(descriptor.title, descriptor.titleKey, translate, String(component.display?.en ?? component.display?.zh ?? component.id)),
        entry: resolveText(descriptor.entry, descriptor.entryKey, translate, translate('componentsWhere'), component),
        badge: translate(badgeKey),
        tone,
        description: component.state === 'config-only' ? translate('capConfigOnlyNote') : resolved?.description,
        // ADR-102: policy-disabled is actionable even with nextAction: 'none' and a muted badge.
        needsAction: component.state === 'policy-disabled' || ['capBadgeSetup', 'capBadgeRestart', 'capBadgeAttention'].includes(badgeKey),
        component,
      });
      continue;
    }
    if (!descriptor.badgeKey && typeof descriptor.resolveBadge !== 'function') {
      continue;
    }
    const resolved = typeof descriptor.resolveBadge === 'function'
      ? descriptor.resolveBadge({multimodal, translate})
      : {badgeKey: descriptor.badgeKey, tone: descriptor.tone ?? 'ok'};
    const badgeKey = resolved?.badgeKey ?? 'capBadgeUnknown';
    rows.push({
      id: descriptor.id,
      title: resolveText(descriptor.title, descriptor.titleKey, translate, descriptor.id),
      entry: resolveText(descriptor.entry, descriptor.entryKey, translate, translate('componentsWhere')),
      badge: translate(badgeKey),
      tone: resolved?.tone ?? 'muted',
      ...(resolved?.description !== undefined ? {description: resolved.description} : {}),
      needsAction: typeof resolved?.needsAction === 'boolean' ? resolved.needsAction : badgeKey === 'capBadgeSetup',
    });
  }

  if (!hasExplicitRegistry) {
    for (const component of visible) {
      if (seen.has(component.id)) continue;
      const {badgeKey, tone} = capabilityBadgeForState(component.state);
      rows.push({
        id: component.id,
        title: String(component.display?.en ?? component.display?.zh ?? component.id),
        entry: translate('componentsWhere'),
        badge: translate(badgeKey),
        tone,
        description: component.state === 'config-only' ? translate('capConfigOnlyNote') : undefined,
        needsAction: component.state === 'policy-disabled' || ['capBadgeSetup', 'capBadgeRestart', 'capBadgeAttention'].includes(badgeKey),
        component,
      });
    }
  }

  return rows;
}
