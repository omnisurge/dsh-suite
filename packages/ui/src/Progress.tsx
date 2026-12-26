import { useId, type CSSProperties } from "react";

export interface ProgressProps { label: string; value?: number; max?: number }

export function Progress({ label, value, max = 100 }: ProgressProps) {
  const id = useId();
  const bound = Number.isFinite(max) && max > 0 ? max : 100;
  const current = value === undefined || !Number.isFinite(value) ? undefined : Math.min(bound, Math.max(0, value));
  return <div className="omni-ui-progress"><label htmlFor={id} className="omni-ui-label">{label}</label>
    <progress id={id} max={bound} value={current} /></div>;
}

export interface QuotaDisplayItem {
  key: string;
  label: string;
  value: string;
  hint?: string;
  remaining?: number;
  muted?: boolean;
}

export interface QuotaDisplayProps { items: readonly QuotaDisplayItem[] }

export function QuotaDisplay({ items }: QuotaDisplayProps) {
  const id = useId();
  return <div className="omni-ui-quotaDisplay omni-ui-stack">{items.map((item, index) => {
    const remaining = item.remaining;
    const showMeter = item.muted !== true && typeof remaining === "number" && Number.isFinite(remaining) && remaining >= 0 && remaining <= 100;
    const level = item.muted === true ? "muted" : !showMeter ? "plain" : remaining < 5 ? "low" : remaining <= 20 ? "warn" : "normal";
    if (level === "plain") return <div key={item.key} className="omni-ui-quotaDisplayItem" data-level={level}>
      <div className="omni-ui-fieldFoot">
        <span className="omni-ui-label">{item.label}</span>
        {item.hint ? <span className="omni-ui-hint">{item.hint}</span> : null}
        <strong className="omni-ui-cardTitle omni-ui-quotaDisplayValue">{item.value}</strong>
      </div>
    </div>;
    const labelId = `${id}-${index}`;
    return <div key={item.key} className="omni-ui-quotaDisplayItem" data-level={level}>
      <div className={showMeter ? "omni-ui-progress" : undefined}>
        <span id={labelId} className="omni-ui-label omni-ui-quotaDisplayLabel"><span className="omni-ui-toolbar">
          <strong className="omni-ui-quotaDisplayName">{item.label}</strong>
          {item.hint ? <span className="omni-ui-hint">{item.hint}</span> : null}
          <strong className="omni-ui-quotaDisplayValue">{item.value}</strong>
        </span></span>
        {showMeter ? <progress aria-labelledby={labelId} max={100} value={remaining} /> : null}
      </div>
    </div>;
  })}</div>;
}

export interface QuotaRingsProps {
  /** 5-hour remaining percentage (0–100), or null for a missing reading. */
  fiveHour: number | null;
  /** Weekly remaining percentage (0–100), or null for a missing reading. */
  weekly: number | null;
  /** Stale last reading: renders gray rings plus a warning dot. */
  stale?: boolean;
  /** Optional localized accessible name; omitted keeps the glyph aria-hidden for a labeled parent control. */
  label?: string;
}

function clampRemainingPct(value: number | null): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.min(100, Math.max(0, value));
}

function quotaRingLevel(remaining: number | null): 'normal' | 'warn' | 'low' | 'muted' {
  if (remaining === null) return 'muted';
  if (remaining < 5) return 'low';
  if (remaining <= 20) return 'warn';
  return 'normal';
}

function QuotaRingGlyph({ value, level }: { value: number | null; level: string }) {
  const radius = 5.5;
  const circumference = 2 * Math.PI * radius;
  const pct = value === null ? 0 : value;
  const dash = (circumference * pct / 100).toFixed(3) + ' ' + circumference.toFixed(3);
  return (
    <svg className="omni-ui-quotaRingsRing" data-level={level} width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
      <circle className="omni-ui-quotaRingsTrack" cx="7" cy="7" r={radius} />
      {pct > 0 ? (
        <circle className="omni-ui-quotaRingsFill" cx="7" cy="7" r={radius} strokeDasharray={dash} transform="rotate(-90 7 7)" />
      ) : null}
    </svg>
  );
}

/**
 * Two 14px remaining-quota rings (5-hour left, weekly right) for compact composer and header slots.
 * Shares QuotaDisplay level thresholds (>20 brand, 5–20 warn, <5 danger); stale renders gray arcs plus a warn dot.
 * The surrounding control owns the localized accessible name unless label is passed.
 */
export function QuotaRings({ fiveHour, weekly, stale = false, label }: QuotaRingsProps) {
  const v5 = clampRemainingPct(fiveHour);
  const vw = clampRemainingPct(weekly);
  return (
    <span
      className="omni-ui-quotaRings"
      data-stale={stale ? "true" : undefined}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : "true"}
    >
      <QuotaRingGlyph value={v5} level={quotaRingLevel(v5)} />
      <QuotaRingGlyph value={vw} level={quotaRingLevel(vw)} />
      {stale ? <span className="omni-ui-quotaRingsStaleDot" aria-hidden="true" /> : null}
    </span>
  );
}

export interface SkeletonProps { lines?: number; }
/** Decorative placeholder. The owning region supplies aria-busy and its accessible name. */
export function Skeleton({ lines = 3 }: SkeletonProps) {
  const count = Number.isFinite(lines) ? Math.max(1, Math.min(10, Math.floor(lines))) : 3;
  return <div className="omni-ui-skeleton" aria-hidden="true">{Array.from({ length: count }, (_, i) =>
    <span key={i} style={{ width: i === count - 1 && count > 1 ? "65%" : "100%" } as CSSProperties} />)}</div>;
}
