import * as React from 'react';
import {ActionGroup, Badge, Banner, Button, CapsuleSwitch, ChatTaskCard, Disclosure, Drawer, Field, SettingsCard, StatusLine, Switch, TextArea, TextInput, applyThemeOverrideSheet, injectStyles, removeThemeOverrideSheet, showConfirm, showToast} from '@omnisurge/dsh-ui';
import {DEFAULT_APPEARANCE_THEME, THEME_PRESET_DEFAULTS, resolveEffectiveAcpTaskCard, resolveEffectiveEffortTrack, serializeAppearanceThemeExport} from '../appearance-types.js';
import {EFFORT_SEAT_SERVICE} from '../effort-slider/shared.js';
import {CLIENT_ACTION_TIMEOUT_MS, withTimeout} from '../remote-timeout.js';
import {unwrapRemoteResult} from '../shared/client-remote.js';
import {DiagnosticDisclosure} from '../shared/DiagnosticDisclosure.js';
import {registerCapabilityOnContext} from '../suite/capability-overview.js';
import {APPEARANCE_LOCALE_NS, en, zh} from './locale.js';

export const APPEARANCE_SECTION_ID = 'omnisurge-appearance';
export const APPEARANCE_CLIENT_SERVICE = 'omnisurgeAppearance';
export const APPEARANCE_CAPABILITY = Object.freeze({id: 'appearance', order: 85, titleKey: 'capAppearanceTitle', entryKey: 'capAppearanceEntry', badgeKey: 'capBadgeReady', tone: 'ok'});

const CORRUPT = 'APPEARANCE_STORE_CORRUPT';
const BACKOFF_MS = [250, 500, 1000, 2000];
const FALLBACK_SKINS = [{id: 'chibi'}, {id: 'classic'}];
const h = React.createElement;

function AppearanceNavIcon() {
  return h('svg', {width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.25, strokeLinejoin: 'round', 'aria-hidden': 'true'},
    h('path', {d: 'M1.5 6 8 2.5 14.5 6 8 9.5 1.5 6ZM1.5 9l6.5 3.5L14.5 9M1.5 12l6.5 3 6.5-3'}));
}

function PresetCheckIcon() {
  return h('span', {className: 'omni-ui-themeCheckMark', 'aria-hidden': 'true'},
    h('svg', {width: 10, height: 10, viewBox: '0 0 12 12', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round'},
      h('path', {d: 'M2.5 6.3 5 8.8 9.5 3.6'})));
}

function MiniSkinGlyph({id}) {
  if (id === 'chibi') {
    return h('svg', {width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true'},
      h('path', {d: 'M13.3 8c0 1.88-2.15 3.4-4.8 3.4S3.7 9.88 3.7 8s2.15-3.4 4.8-3.4 4.8 1.52 4.8 3.4Zm-1.65-.7a.85.85 0 1 0-1.7 0 .85.85 0 0 0 1.7 0Z', fill: 'currentColor', fillRule: 'evenodd', clipRule: 'evenodd'}),
      h('path', {d: 'M4.2 8 1.5 5.4v5.2L4.2 8Z', fill: 'currentColor', opacity: 0.75}));
  }
  if (id === 'classic') {
    return h('svg', {width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true'},
      h('circle', {cx: 8, cy: 8, r: 5, stroke: 'currentColor', strokeWidth: 1.5, opacity: 0.45}),
      h('circle', {cx: 8, cy: 8, r: 2.6, fill: 'currentColor'}));
  }
  return h('svg', {width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true'},
    h('rect', {x: 3, y: 3, width: 10, height: 10, rx: 3, stroke: 'currentColor', strokeWidth: 1.5}),
    h('circle', {cx: 8, cy: 8, r: 2, fill: 'currentColor'}));
}

export function applyAppearanceClient(ctx, {mountError = () => null} = {}) {
  let snapshot = {loaded: false, available: false, remoteReady: false, code: null, revision: 0, config: DEFAULT_APPEARANCE_THEME, error: 'APPEARANCE_NAMESPACE_MISSING'};
  let connection = null;
  let disposed = false;
  const listeners = new Set();
  const subscribe = listener => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const publish = patch => {
    if (disposed) return;
    snapshot = {...snapshot, ...patch};
    for (const listener of listeners) listener();
  };
  const applyFrame = (frame, first = false) => {
    if (!first && frame.revision <= snapshot.revision) return;
    applyThemeOverrideSheet(frame.config);
    publish({loaded: true, remoteReady: true, available: frame.available, code: frame.code, revision: frame.revision, config: frame.config, error: null});
  };
  const failed = code => ({ok: false, code, revision: snapshot.revision, config: snapshot.config});
  const mutate = async (method, ...args) => {
    const active = connection;
    if (!active || !snapshot.remoteReady || mountError()) return failed('APPEARANCE_REMOTE_UNAVAILABLE');
    if (!snapshot.available && (snapshot.code !== CORRUPT || method === 'updateAppearanceTheme')) return failed(snapshot.code);
    try {
      const response = await withTimeout(() => active.namespace[method](...args), CLIENT_ACTION_TIMEOUT_MS, {signal: active.abort.signal});
      if (connection !== active || disposed) return failed('APPEARANCE_REMOTE_UNAVAILABLE');
      const result = unwrapRemoteResult(response);
      if (typeof result?.ok !== 'boolean' || !Number.isSafeInteger(result.revision) || !result.config) return failed('APPEARANCE_RESULT_INVALID');
      if (result.ok) applyFrame({...result, available: true});
      return result;
    } catch (issue) {
      return failed(issue?.code ?? 'APPEARANCE_REMOTE_FAILED');
    }
  };
  const service = {
    getSnapshot: () => snapshot,
    subscribe,
    update: patch => mutate('updateAppearanceTheme', patch),
    importJson: jsonText => mutate('importAppearanceTheme', {json: jsonText}),
    reset: () => mutate('resetAppearanceTheme'),
  };
  ctx.provide(APPEARANCE_CLIENT_SERVICE, service);
  ctx.effect(() => {
    injectStyles();
    applyThemeOverrideSheet(snapshot.config);
    return () => {
      disposed = true;
      listeners.clear();
      removeThemeOverrideSheet();
    };
  }, 'omnisurge appearance: theme stylesheet');

  ctx.inject(['remote', 'remote.omnisurgeAppearance'], inner => {
    const namespace = inner.remote.omnisurgeAppearance;
    if (typeof namespace?.followAppearanceTheme !== 'function') return;
    let attempt = 0;
    let timer = null;
    const stop = () => {
      clearTimeout(timer);
      const previous = connection;
      connection = null;
      previous?.abort.abort();
      previous?.stream?.dispose?.();
    };
    const start = () => {
      stop();
      const active = {namespace, abort: new AbortController(), stream: null};
      connection = active;
      publish({remoteReady: false, error: null});
      void (async () => {
        let first = true;
        let error = 'APPEARANCE_STREAM_ENDED';
        try {
          active.stream = namespace.followAppearanceTheme(active.abort.signal);
          for await (const frame of active.stream) {
            if (disposed || connection !== active) return;
            if (typeof frame?.available !== 'boolean' || !Number.isSafeInteger(frame.revision) || !frame.config) {
              error = 'APPEARANCE_RESULT_INVALID';
              break;
            }
            attempt = 0;
            applyFrame(frame, first);
            first = false;
          }
        } catch {
          error = 'APPEARANCE_STREAM_FAILED';
        } finally {
          if (connection === active) {
            stop();
            publish({remoteReady: false, error});
            if (!disposed) {
              timer = setTimeout(start, BACKOFF_MS[Math.min(attempt++, BACKOFF_MS.length - 1)]);
              timer?.unref?.();
            }
          }
        }
      })();
    };
    const unsubscribe = inner.on?.('connection/reset', () => {attempt = 0; start();});
    start();
    return () => {
      unsubscribe?.();
      stop();
      publish({remoteReady: false, error: 'APPEARANCE_NAMESPACE_MISSING'});
    };
  });

  let skins = FALLBACK_SKINS;
  ctx.inject([EFFORT_SEAT_SERVICE], inner => {
    const seat = typeof inner?.get === 'function' ? inner.get(EFFORT_SEAT_SERVICE) : inner?.[EFFORT_SEAT_SERVICE];
    if (!seat) return;
    const sync = () => {
      const next = seat.listThumbSkins();
      if (next.length === skins.length && next.every((skin, index) => skin === skins[index])) return;
      skins = next;
      publish({});
    };
    const unsubscribe = seat.subscribe(sync);
    sync();
    return () => {
      unsubscribe();
      skins = FALLBACK_SKINS;
      publish({});
    };
  });

  ctx.effect(() => ctx.locale.register(APPEARANCE_LOCALE_NS, {en, zh}), 'omnisurge appearance: locale');
  ctx.effect(() => registerCapabilityOnContext(ctx, APPEARANCE_CAPABILITY), 'omnisurge appearance: capability');
  const t = ctx.locale.bind(APPEARANCE_LOCALE_NS);

  function AppearanceSection({t: translate = t} = {}) {
    const snap = React.useSyncExternalStore(subscribe, service.getSnapshot, service.getSnapshot);
    const [sampleNote, setSampleNote] = React.useState('');
    const [archiveJson, setArchiveJson] = React.useState('');
    const [archiveFailure, setArchiveFailure] = React.useState(null);
    const [drawerOpen, setDrawerOpen] = React.useState(false);
    const [taskState, setTaskState] = React.useState('running');
    const [busy, setBusy] = React.useState(false);
    const ownerRef = React.useRef(null);
    React.useEffect(() => {
      const owner = {busy: false, confirm: null, toast: null};
      ownerRef.current = owner;
      return () => {ownerRef.current = null; owner.confirm?.close(); owner.toast?.close();};
    }, []);
    const word = translate;
    const toast = (key, tone = 'ok') => {
      const owner = ownerRef.current;
      if (disposed || !owner) return;
      owner.toast?.close();
      owner.toast = showToast({text: word(key), tone, closeLabel: word('close')});
    };
    const run = async (action, success, importing = false) => {
      const owner = ownerRef.current;
      if (!owner || owner.busy || disposed) return;
      owner.busy = true;
      setBusy(true);
      setArchiveFailure(null);
      const result = await action();
      if (ownerRef.current !== owner || disposed) return;
      owner.busy = false;
      setBusy(false);
      if (result.ok) toast(success);
      else if (importing) {
        const key = result.code === 'APPEARANCE_IMPORT_TOO_LARGE' ? 'archiveTooLarge'
          : result.code === 'APPEARANCE_IMPORT_UNSAFE_CSS' ? 'archiveUnsafe' : 'archiveInvalid';
        setArchiveFailure(key);
      } else toast('saveFailed', 'danger');
    };
    const {config} = snap;
    const corrupt = snap.code === CORRUPT;
    const carrierFailed = Boolean(mountError());
    const unavailable = carrierFailed || !snap.remoteReady || (!snap.available && !corrupt);
    const locked = unavailable || corrupt || busy;
    const recoveryLocked = unavailable || busy;
    const update = patch => void run(() => service.update(patch), 'saved');
    const updateSurface = surfaces => update({surfaces});
    const reset = event => {
      const owner = ownerRef.current;
      if (!owner || owner.confirm || recoveryLocked) return;
      owner.confirm = showConfirm({title: word('reset'), text: word('resetConfirm'), confirmLabel: word('reset'), cancelLabel: word('cancel'), tone: 'danger', returnFocusTo: event.currentTarget,
        onCancel: () => {owner.confirm = null;},
        onConfirm: () => {owner.confirm = null; void run(service.reset, 'resetDone');},
      });
    };
    const copy = async () => {
      const owner = ownerRef.current;
      let key = 'archiveCopied';
      try {await globalThis.navigator.clipboard.writeText(serializeAppearanceThemeExport(config));}
      catch {key = 'archiveCopyFailed';}
      if (ownerRef.current === owner) toast(key, key === 'archiveCopied' ? 'ok' : 'danger');
    };
    const settingRow = (label, control, {hint, top = false} = {}) => h('div', {className: top ? 'omni-ui-themeSettingRow omni-ui-themeSettingRow--top' : 'omni-ui-themeSettingRow'},
      h('div', {className: 'omni-ui-themeSettingMeta'},
        h('span', {className: 'omni-ui-themeSettingLabel'}, word(label)),
        hint && h('span', {className: 'omni-ui-themeSettingHint'}, word(hint))),
      h('div', {className: 'omni-ui-themeSettingControl'}, control));
    const capsules = (label, prefix, ids, value, onChange, hint) => settingRow(label,
      h(CapsuleSwitch, {options: ids.map(id => ({id, label: word(id === 'inherit' ? id : prefix + '_' + id)})), value, onChange, disabled: locked, 'aria-label': word(label)}),
      {hint, top: Boolean(hint)});
    const selected = active => ({'data-selected': active, 'aria-pressed': active});
    const chinese = word('sectionLabel') === zh.sectionLabel;
    const skinLabel = ({id, label}) => {
      const localized = typeof label === 'string' ? label : chinese ? label?.zh || label?.en : label?.en || label?.zh;
      const key = 'thumb_' + id;
      return localized || (Object.hasOwn(en, key) ? word(key) : id);
    };
    const effectiveTrack = resolveEffectiveEffortTrack(config);
    const activeSkin = skins.find(skin => skin.id === config.surfaces.effortSliderThumb) ?? {id: config.surfaces.effortSliderThumb};

    return h('div', {className: 'omni-ui', 'data-testid': 'appearance-section'},
      unavailable && h(React.Fragment, null,
        h(Banner, {tone: 'warn'}, word('unavailable')),
        h(DiagnosticDisclosure, {title: word('diagnostic'), text: carrierFailed ? 'APPEARANCE_REMOTE_MOUNT_FAILED' : snap.error ?? snap.code ?? 'APPEARANCE_WAITING_FOR_THEME'})),
      corrupt && h(Banner, {tone: 'warn'}, word('corrupt')),
      busy && h(StatusLine, {tone: 'loading'}, word('saving')),
      h(SettingsCard, {title: word('presetsTitle'), headerActions: h(Button, {size: 'sm', 'data-testid': 'appearance-reset-btn', disabled: recoveryLocked, onClick: reset}, word('reset'))},
        h('div', {className: 'omni-ui-themePresetGrid'}, Object.keys(THEME_PRESET_DEFAULTS).map(id => {
          const active = config.preset === id;
          return h(Button, {key: id, className: 'omni-ui-themePresetCard', 'data-preset': id, ...selected(active), 'data-testid': 'appearance-preset-' + id, disabled: locked, onClick: () => update({preset: id})},
            h('span', {className: 'omni-ui-themeSwatchBar', 'aria-hidden': 'true'}),
            h('span', {className: 'omni-ui-themePresetHead'},
              h('strong', {className: 'omni-ui-themePresetTitle'}, word(id)),
              active && h(PresetCheckIcon)),
            h('span', {className: 'omni-ui-themePresetHint'}, word(id + 'Hint')));
        }))),
      h(SettingsCard, {
        title: word('previewTitle'),
        headerActions: h('span', {className: 'omni-ui-themeHeaderActions'},
          h(Button, {size: 'sm', 'data-testid': 'appearance-preview-task-toggle', onClick: () => setTaskState(state => state === 'running' ? 'done' : 'running')}, word(taskState === 'running' ? 'previewToDone' : 'previewToRunning')),
          h(Button, {size: 'sm', 'data-testid': 'appearance-preview-drawer-open', onClick: () => setDrawerOpen(true)}, word('previewDrawer'))),
      },
        h('div', {className: 'omni-ui-themePreviewStage'},
          h('div', {className: 'omni-ui-themePreviewTop'},
            h('div', {className: 'omni-ui-themePreviewInput'}, h(TextInput, {value: sampleNote, disabled: unavailable || corrupt, 'aria-label': word('previewNote'), placeholder: word('previewNotePlaceholder'), onChange: event => setSampleNote(event.target.value), 'data-testid': 'appearance-preview-note'})),
            h('div', {className: 'omni-ui-themePreviewActions'},
              h(Button, {variant: 'primary', onClick: () => toast('previewClicked')}, word('previewButton')),
              h(Badge, {tone: 'ok'}, word('previewBadge')))),
          h('div', {className: 'omni-ui-themeSliderPreview', 'data-track': effectiveTrack, 'data-testid': 'appearance-preview-slider'},
            h('div', {className: 'omni-ui-themeSliderHead'},
              h('span', null, word('trackLabel') + ' · ' + word('track_' + effectiveTrack)),
              h('span', null, skinLabel(activeSkin))),
            h('div', {className: 'omni-ui-themeSliderRail', 'aria-hidden': 'true'},
              h('div', {className: 'omni-ui-themeSliderTrack'}, h('div', {className: 'omni-ui-themeSliderFill'})),
              h('span', {className: 'omni-ui-themeSliderThumb', 'data-thumb': activeSkin.id}, activeSkin.id === 'classic' ? null : h(MiniSkinGlyph, {id: activeSkin.id})))),
          h('div', {className: 'omni-ui-themePreviewGrid'},
            h(ChatTaskCard, {appearance: resolveEffectiveAcpTaskCard(config), state: taskState, title: word('previewTask'), statusLabel: word(taskState === 'running' ? 'previewRunning' : 'previewDone'), summary: sampleNote}),
            h('div', {className: 'omni-ui-themePreviewCanvas'},
              h('div', {className: 'omni-ui-themePreviewDrawerFrame', 'data-testid': 'appearance-preview-glass'},
                h('span', {className: 'omni-ui-themePreviewGlassTitle'}, word('previewGlassTitle')),
                h('span', {className: 'omni-ui-themePreviewGlassMeta'}, word('glass_' + config.glassIntensity) + ' · ' + word('radius_' + config.radiusScale)))))),
        h(Drawer, {open: drawerOpen, onClose: () => setDrawerOpen(false), title: word('previewDrawer'), closeLabel: word('close')}, h('p', null, word('previewDrawerText')))),
      h(SettingsCard, {title: word('tuningTitle')},
        h('div', {className: 'omni-ui-themeSettingRows'},
          capsules('glassLabel', 'glass', ['off', 'soft', 'frosted', 'vivid'], config.glassIntensity, glassIntensity => update({glassIntensity})),
          h('div', {className: 'omni-ui-themeSettingRow omni-ui-themeSettingRow--top'},
            h(Switch, {
              align: 'between',
              label: h('span', {className: 'omni-ui-themeSettingLabel'}, word('syncHostLabel')),
              description: word('syncHostHint'),
              checked: Boolean(config.syncHostOverlays),
              disabled: locked,
              'data-testid': 'appearance-sync-host-overlays',
              onChange: event => update({syncHostOverlays: event.target.checked}),
            })),
          capsules('radiusLabel', 'radius', ['sharp', 'balanced', 'rounded'], config.radiusScale, radiusScale => update({radiusScale})),
          settingRow('accentLabel',
            h('div', {className: 'omni-ui-themeAccentRow', role: 'group', 'aria-label': word('accentLabel')},
              ['host', 'cobalt', 'indigo', 'emerald', 'amber', 'rose'].map(id => h(Button, {key: id, className: 'omni-ui-themeAccentDot', 'data-accent': id, ...selected(config.accent === id), 'data-testid': 'appearance-accent-' + id, disabled: locked, onClick: () => update({accent: id})}, word('accent_' + id)))),
            {top: true}),
          capsules('motionLabel', 'motion', ['system', 'standard', 'minimal', 'off'], config.motion, motion => update({motion})))),
      h(SettingsCard, {title: word('extrasTitle')},
        h('div', {className: 'omni-ui-themeSettingRows'},
          capsules('taskLabel', 'task', ['inherit', 'satin', 'aurora'], config.surfaces.acpTaskCard, acpTaskCard => updateSurface({acpTaskCard}), 'taskHint'),
          capsules('trackLabel', 'track', ['inherit', 'nebula', 'satin', 'accent', 'minimal'], config.surfaces.effortSliderTrack, effortSliderTrack => updateSurface({effortSliderTrack})),
          settingRow('thumbLabel',
            h(React.Fragment, null,
              h('div', {className: 'omni-ui-themeThumbGrid', role: 'group', 'aria-label': word('thumbLabel')}, skins.map(skin =>
                h(Button, {key: skin.id, className: 'omni-ui-themeThumbCard', ...selected(config.surfaces.effortSliderThumb === skin.id), 'data-testid': 'appearance-thumb-' + skin.id, disabled: locked, onClick: () => updateSurface({effortSliderThumb: skin.id})},
                  h(MiniSkinGlyph, {id: skin.id}), skinLabel(skin)))),
              !skins.some(skin => skin.id === config.surfaces.effortSliderThumb) && h(StatusLine, {tone: 'warn'}, word('thumbMissing'))),
            {hint: 'thumbHint', top: true}))),
      h(SettingsCard, {title: word('archiveTitle')},
        h(Disclosure, {title: word('archiveLabel'), defaultOpen: false},
          h(ActionGroup, {align: 'start'},
            h(Button, {disabled: locked, onClick: () => setArchiveJson(serializeAppearanceThemeExport(config))}, word('archiveFill')),
            h(Button, {disabled: locked, onClick: () => void copy()}, word('archiveCopy'))),
          h(Field, {label: word('archiveText')}, h(TextArea, {className: 'omni-ui-themeJsonArea', 'data-testid': 'appearance-import-textarea', disabled: recoveryLocked, value: archiveJson, onChange: event => {setArchiveJson(event.target.value); setArchiveFailure(null);}})),
          archiveFailure && h(Banner, {tone: 'err'}, word(archiveFailure)),
          h(ActionGroup, {align: 'start'}, h(Button, {variant: 'primary', 'data-testid': 'appearance-import-submit', disabled: recoveryLocked || !archiveJson.trim(), onClick: () => void run(() => service.importJson(archiveJson), 'archiveImported', true)}, word('archiveImport'))))));
  }

  ctx.slots.inject('settings.section', () => ctx.slots.register({name: 'settings.section', id: APPEARANCE_SECTION_ID, order: 25, label: () => t('sectionLabel'), locale: APPEARANCE_LOCALE_NS}, AppearanceSection));
  ctx.slots.inject('settings.section.icon', () => ctx.slots.register({name: 'settings.section.icon', id: APPEARANCE_SECTION_ID, order: 25, label: () => t('sectionLabel')}, AppearanceNavIcon));
  // Root publishes a change when mounting the shared carrier fails before this namespace can attach.
  return () => publish({});
}
