import type { ButtonHTMLAttributes, ReactNode } from "react";

export type ButtonVariant = "default" | "primary" | "danger" | "ghost" | "danger-ghost" | "link";
export type ButtonSize = "sm" | "md";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  readonly variant?: ButtonVariant;
  readonly size?: ButtonSize;
  readonly children: ReactNode;
  readonly busy?: boolean;
  readonly orbit?: boolean;
}

function variantClass(variant: ButtonVariant | undefined): string {
  if (variant === "primary") return "omni-ui-btn omni-ui-btnPrimary";
  if (variant === "danger") return "omni-ui-btn omni-ui-btnDanger";
  if (variant === "ghost") return "omni-ui-btn omni-ui-btnGhost";
  if (variant === "danger-ghost") return "omni-ui-btn omni-ui-btnGhost omni-ui-btnDangerGhost";
  if (variant === "link") return "omni-ui-btn omni-ui-btnLink";
  return "omni-ui-btn";
}

/** Host-token button. */
export function Button(props: ButtonProps) {
  const { variant, size = "md", className, type, children, busy = false, orbit = false, disabled, ...rest } = props;
  const sizeClass = size === "sm" ? " omni-ui-btnSm" : "";
  const extra = className !== undefined && className !== "" ? ` ${className}` : "";
  const activeBusy = busy || orbit;
  return (
    <button
      {...rest}
      type={type ?? "button"}
      disabled={disabled || activeBusy}
      aria-busy={activeBusy || undefined}
      data-orbit={orbit ? "true" : undefined}
      className={variantClass(variant) + sizeClass + extra}
    >
      {children}
      {orbit ? (
        <span className="omni-ui-orbitRing" aria-hidden="true">
          <span className="omni-ui-orbitDot" />
          <span className="omni-ui-orbitDot" />
          <span className="omni-ui-orbitDot" />
          <span className="omni-ui-orbitDot" />
          <span className="omni-ui-orbitDot" />
        </span>
      ) : null}
    </button>
  );
}
