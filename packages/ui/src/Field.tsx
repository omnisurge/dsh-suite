import { useId, useLayoutEffect, useRef, useState, type InputHTMLAttributes, type ReactNode, type Ref, type TextareaHTMLAttributes } from "react";

export interface FieldProps {
  readonly id?: string;
  readonly label: string;
  readonly hint?: string;
  /** Marks the control as required: a marker on the label plus aria-required on the control. */
  readonly required?: boolean;
  /** Weak optional tag rendered on the label when not required (localized by caller). */
  readonly optionalLabel?: string;
  readonly error?: string;
  /** Extra control on the label row (manual/catalog toggle, clear, …). */
  readonly action?: ReactNode;
  /** Trailing footer metadata / character counter (tabular-nums). */
  readonly counter?: ReactNode;
  readonly disabled?: boolean;
  readonly className?: string;
  readonly children?: ReactNode;
}

/** Label + control + hint. Pass children, or use TextInput / TextArea beside it. */
export function Field(props: FieldProps) {
  const generated = useId();
  const labelId = `${generated}-label`;
  const messageId = `${generated}-message`;
  const field = useRef<HTMLDivElement>(null);
  const hasError = props.error !== undefined && props.error !== "";
  const hasHint = props.hint !== undefined && props.hint !== "";
  const hasMessage = hasError || hasHint;
  const hasCounter = props.counter !== undefined && props.counter !== null && props.counter !== false && props.counter !== "";
  const showOptional = props.required !== true && props.optionalLabel !== undefined && props.optionalLabel !== "";
  // Associate composite children too; their controls may appear after an async load.
  useLayoutEffect(() => {
    const root = field.current;
    if (!root) return;
    const owned: (() => void)[] = [];
    const connect = () => {
      while (owned.length) owned.pop()!();
      const controls = [...root.querySelectorAll<HTMLElement>("input:not([type=hidden]),textarea,select")]
        .filter((control) => control.closest(".omni-ui-field") === root);
      const set = (el: HTMLElement, name: string, value: string) => {
        const before = el.getAttribute(name);
        el.setAttribute(name, value);
        owned.push(() => { if (el.getAttribute(name) === value) { if (before === null) el.removeAttribute(name); else el.setAttribute(name, before); } });
      };
      controls.forEach((control, i) => {
        if (!control.id) set(control, "id", controls.length === 1 && props.id ? props.id : `${generated}-control-${i}`);
        if (!control.hasAttribute("aria-label") && !control.hasAttribute("aria-labelledby")) set(control, "aria-labelledby", labelId);
        if (props.required === true && !control.hasAttribute("aria-required")) set(control, "aria-required", "true");
        if (hasMessage) set(control, "aria-describedby", [control.getAttribute("aria-describedby"), messageId].filter(Boolean).join(" "));
        if (hasError && !control.hasAttribute("aria-invalid")) set(control, "aria-invalid", "true");
      });
      const label = root.querySelector<HTMLLabelElement>(`label[data-field-label]`);
      if (label && controls[0]) set(label, "for", controls[0].id);
    };
    connect();
    // 观察器只是"异步挂进来的控件也要被关联"的补强，不是正确性前提：没有它时首次 connect()
    // 仍然完成关联。非浏览器环境（jsdom 夹具、SSR 预渲染）没有裸的 MutationObserver 全局，
    // 不守卫会让整张卡的渲染直接抛错、连带 Host 条目激活失败。
    const observer = typeof MutationObserver === "function" ? new MutationObserver(connect) : null;
    observer?.observe(root, { childList: true, subtree: true });
    return () => { observer?.disconnect(); while (owned.length) owned.pop()!(); };
  }, [props.id, generated, labelId, messageId, hasMessage, hasError, props.required]);

  const classes = ["omni-ui-field"];
  if (hasError) classes.push("omni-ui-field--error");
  if (props.disabled === true) classes.push("omni-ui-field--disabled");
  if (props.className !== undefined && props.className !== "") classes.push(props.className);

  const label = (
    <label id={labelId} data-field-label className="omni-ui-label" htmlFor={props.id}>
      {props.label}
      {props.required === true ? <span className="omni-ui-req" aria-hidden="true">*</span> : null}
    </label>
  );
  const labelRow = showOptional ? (
    <span className="omni-ui-labelRow">
      {label}
      <span className="omni-ui-labelOpt" aria-hidden="true">{props.optionalLabel}</span>
    </span>
  ) : label;

  return (
    <div className={classes.join(" ")} ref={field}>
      {props.action !== undefined
        ? <div className="omni-ui-fieldHead">{labelRow}<span className="omni-ui-badgeRow">{props.action}</span></div>
        : labelRow}
      {props.children}
      {hasMessage || hasCounter ? (
        <div className="omni-ui-fieldFoot">
          {hasError ? (
            <p id={messageId} className="omni-ui-hint omni-ui-hintError" role="alert">{props.error}</p>
          ) : hasHint ? (
            <p id={messageId} className="omni-ui-hint">{props.hint}</p>
          ) : null}
          {hasCounter ? <span className="omni-ui-fieldCounter">{props.counter}</span> : null}
        </div>
      ) : null}
    </div>
  );
}

export type TextInputProps = InputHTMLAttributes<HTMLInputElement>;

/** Single-line field control. */
export function TextInput(props: TextInputProps) {
  const { className, ...rest } = props;
  const extra = className !== undefined && className !== "" ? ` ${className}` : "";
  return <input className={"omni-ui-input" + extra} {...rest} />;
}

export interface PasswordInputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "type"> {
  readonly showLabel: string;
  readonly hideLabel: string;
  readonly revealed?: boolean;
  readonly defaultRevealed?: boolean;
  readonly onRevealedChange?: (revealed: boolean) => void;
  readonly inputRef?: Ref<HTMLInputElement>;
}

/** Secret single-line input with an accessible reveal/hide toggle button. */
export function PasswordInput(props: PasswordInputProps) {
  const {
    className,
    showLabel,
    hideLabel,
    revealed,
    defaultRevealed = false,
    onRevealedChange,
    inputRef,
    autoComplete,
    spellCheck,
    disabled,
    ...rest
  } = props;
  const [internalRevealed, setInternalRevealed] = useState(defaultRevealed);
  const isRevealed = revealed !== undefined ? revealed : internalRevealed;
  const extra = className !== undefined && className !== "" ? ` ${className}` : "";
  const toggle = () => {
    if (disabled) return;
    const next = !isRevealed;
    if (revealed === undefined) setInternalRevealed(next);
    onRevealedChange?.(next);
  };
  return (
    <div className={"omni-ui-pwControl" + extra}>
      <input
        {...rest}
        ref={inputRef}
        disabled={disabled}
        type={isRevealed ? "text" : "password"}
        autoComplete={autoComplete ?? "off"}
        spellCheck={spellCheck ?? false}
        className="omni-ui-pwInput"
      />
      <button
        type="button"
        className="omni-ui-pwToggle"
        disabled={disabled}
        aria-label={isRevealed ? hideLabel : showLabel}
        aria-pressed={isRevealed}
        title={isRevealed ? hideLabel : showLabel}
        onClick={toggle}
      >
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          {isRevealed ? (
            <>
              <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94" />
              <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19" />
              <path d="M14.12 14.12a3 3 0 1 1-4.24-4.24" />
              <path d="M1 1l22 22" />
            </>
          ) : (
            <>
              <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
              <circle cx="12" cy="12" r="3" />
            </>
          )}
        </svg>
      </button>
    </div>
  );
}

export type TextAreaProps = TextareaHTMLAttributes<HTMLTextAreaElement> & {
  /** `notes` = long pad (environment notes). Default is a form field. */
  readonly variant?: "field" | "notes";
};

/** Multi-line field control. Use `variant="notes"` for a long notes pad. */
export function TextArea(props: TextAreaProps) {
  const { className, variant = "field", ...rest } = props;
  const notes = variant === "notes" ? " omni-ui-textareaNotes" : "";
  const extra = className !== undefined && className !== "" ? ` ${className}` : "";
  return <textarea className={"omni-ui-textarea" + notes + extra} {...rest} />;
}
