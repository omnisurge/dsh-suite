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

export interface SkeletonProps { lines?: number; }
/** Decorative placeholder. The owning region supplies aria-busy and its accessible name. */
export function Skeleton({ lines = 3 }: SkeletonProps) {
  const count = Number.isFinite(lines) ? Math.max(1, Math.min(10, Math.floor(lines))) : 3;
  return <div className="omni-ui-skeleton" aria-hidden="true">{Array.from({ length: count }, (_, i) =>
    <span key={i} style={{ width: i === count - 1 && count > 1 ? "65%" : "100%" } as CSSProperties} />)}</div>;
}
