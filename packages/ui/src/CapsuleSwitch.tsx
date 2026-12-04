import { useCallback, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from "react";
import { Field, TextInput } from "./Field.js";

export interface CapsuleOption {
  readonly id: string;
  readonly label: string;
  readonly disabled?: boolean;
}

export interface CapsuleSwitchProps {
  readonly options: readonly CapsuleOption[];
  readonly value: string;
  readonly onChange: (id: string) => void;
  readonly disabled?: boolean;
  readonly fullWidth?: boolean;
  readonly "aria-label"?: string;
  /** Optional second set of choices in the same radio group. */
  readonly secondaryOptions?: readonly CapsuleOption[];
  readonly secondaryExpanded?: boolean;
  readonly secondaryTestId?: string;
  /** When set, selecting this option reveals a free-form field. */
  readonly customOptionId?: string;
  readonly customValue?: string;
  readonly onCustomChange?: (value: string) => void;
  readonly customPlaceholder?: string;
  readonly customLabel?: string;
  readonly customHint?: string;
}

function moveRadio(event: KeyboardEvent<HTMLButtonElement>) {
  const { key, currentTarget } = event;
  const forward = key === "ArrowRight" || key === "ArrowDown";
  const back = key === "ArrowLeft" || key === "ArrowUp";
  if (!forward && !back && key !== "Home" && key !== "End") return;
  const choices = Array.from(currentTarget.closest('[role="radiogroup"]')!.querySelectorAll<HTMLButtonElement>('button[role="radio"]:not(:disabled)'));
  const n = choices.length;
  if (n === 0) return;
  const index = key === "Home" ? 0 : key === "End" ? n - 1 : (choices.indexOf(currentTarget) + (forward ? 1 : -1) + n) % n;
  event.preventDefault();
  choices[index]!.focus();
  choices[index]!.click();
}

/** Horizontal capsule switcher (segmented control). */
export function CapsuleSwitch(props: CapsuleSwitchProps): ReactNode {
  const trackRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLSpanElement>(null);
  const last = useRef<{ button: HTMLButtonElement; left: number } | null>(null);
  const secondary = props.secondaryOptions ?? [];
  const hasWing = secondary.length > 0;
  const expanded = hasWing && props.secondaryExpanded === true;
  const available = expanded ? [...props.options, ...secondary] : props.options;
  const enabled = available.filter((option) => !option.disabled);
  const tabStop = (enabled.find((option) => option.id === props.value) ?? enabled[0])?.id;
  const customId = props.customOptionId;
  const showCustom = customId !== undefined && props.value === customId && !(!expanded && secondary.some((option) => option.id === customId));

  const syncThumb = useCallback(() => {
    const track = trackRef.current;
    const thumb = thumbRef.current;
    if (!track || !thumb) return;
    const button = track.querySelector<HTMLButtonElement>('button[aria-checked="true"]');
    if (!button || button.closest('.omni-ui-capsuleWing[aria-hidden="true"]') || button.offsetParent !== track || button.offsetWidth <= 0 || button.offsetHeight <= 0) {
      thumb.hidden = true;
      delete track.dataset.measured;
      last.current = null;
      thumb.classList.remove("is-hopping");
      return;
    }
    // Offsets are relative to the track's padding box. Viewport rects include
    // host zoom/transforms and the wing entrance motion, neither belongs here.
    const { offsetLeft: left, offsetTop: top, offsetWidth: width, offsetHeight: height } = button;
    const previous = last.current;
    const distance = previous ? Math.abs(left - previous.left) : 0;
    if (previous && previous.button !== button && distance > 4 && !track.ownerDocument.defaultView?.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      const factor = Math.min(.12, .045 + distance / 1300);
      thumb.style.setProperty("--omni-capsule-stretch-x", String(1 + factor));
      thumb.style.setProperty("--omni-capsule-squash-y", String(1 - factor * .65));
      thumb.classList.remove("is-hopping");
      void thumb.offsetWidth;
      thumb.classList.add("is-hopping");
    }
    thumb.style.transform = `translate3d(${left}px, 0, 0)`;
    thumb.style.top = `${top}px`;
    thumb.style.width = `${width}px`;
    thumb.style.height = `${height}px`;
    thumb.hidden = false;
    track.dataset.measured = "true";
    last.current = { button, left };
  }, []);

  useLayoutEffect(syncThumb);
  useLayoutEffect(() => {
    const track = trackRef.current!;
    const Observer = track.ownerDocument.defaultView?.ResizeObserver;
    if (!Observer) return;
    const observer = new Observer(syncThumb);
    observer.observe(track);
    const selected = track.querySelector('button[aria-checked="true"]');
    if (selected) observer.observe(selected);
    return () => observer.disconnect();
  }, [syncThumb, props.value, expanded]);

  const renderOption = (option: CapsuleOption, concealed = false) => {
    const active = option.id === props.value;
    const disabled = concealed || props.disabled === true || option.disabled === true;
    return (
      <button
        key={option.id}
        type="button"
        role="radio"
        aria-checked={active}
        className={active ? "omni-ui-capsuleItem omni-ui-capsuleItemActive" : "omni-ui-capsuleItem"}
        disabled={disabled}
        tabIndex={!disabled && option.id === tabStop ? 0 : -1}
        onKeyDown={moveRadio}
        onClick={() => { if (!active && !disabled) props.onChange(option.id); }}
      >
        {option.label}
      </button>
    );
  };

  return (
    <div className="omni-ui-capsuleBlock">
      <div
        ref={trackRef}
        className={props.fullWidth === true ? "omni-ui-capsule omni-ui-capsule--full" : "omni-ui-capsule"}
        role="radiogroup"
        aria-label={props["aria-label"]}
        aria-disabled={props.disabled === true}
        data-secondary-expanded={hasWing ? expanded : undefined}
      >
        <span ref={thumbRef} className="omni-ui-capsuleThumb" hidden aria-hidden="true"><span className="omni-ui-capsuleThumbBody" /></span>
        {props.options.map((option) => renderOption(option))}
        {hasWing ? (
          <div className="omni-ui-capsuleWing" data-testid={props.secondaryTestId} aria-hidden={!expanded || undefined}>
            <div className="omni-ui-capsuleWingInner">
              <span className="omni-ui-capsuleWingDivider" aria-hidden="true" />
              {secondary.map((option) => renderOption(option, !expanded))}
            </div>
          </div>
        ) : null}
      </div>
      {showCustom ? (
        <Field label={props.customLabel ?? ""} hint={props.customHint}>
          <TextInput
            value={props.customValue ?? ""}
            placeholder={props.customPlaceholder}
            disabled={props.disabled === true}
            inputMode="numeric"
            onChange={(event) => props.onCustomChange?.(event.target.value)}
          />
        </Field>
      ) : null}
    </div>
  );
}
