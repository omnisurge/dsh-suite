import { useRef, type ChangeEvent, type ReactNode } from "react";
import { Button, type ButtonSize, type ButtonVariant } from "./Button.js";

export interface FilePickButtonProps {
  readonly accept?: string;
  readonly variant?: ButtonVariant;
  readonly size?: ButtonSize;
  readonly disabled?: boolean;
  readonly busy?: boolean;
  readonly className?: string;
  readonly children: ReactNode;
  readonly "data-testid"?: string;
  readonly inputTestId?: string;
  readonly onFile: (file: File) => void;
}

/** Button-triggered hidden file input primitive so settings panels never render bare `<input type="file">`. */
export function FilePickButton(props: FilePickButtonProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const {
    accept,
    variant = "default",
    size = "md",
    disabled = false,
    busy = false,
    className,
    children,
    inputTestId,
    onFile,
    "data-testid": testId,
  } = props;

  const handleClick = () => {
    if (disabled || busy) return;
    inputRef.current?.click();
  };

  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (file) onFile(file);
  };

  return (
    <>
      <Button
        variant={variant}
        size={size}
        disabled={disabled}
        busy={busy}
        className={className}
        data-testid={testId}
        onClick={handleClick}
      >
        {children}
      </Button>
      <input
        ref={inputRef}
        type="file"
        className="omni-ui-srOnly"
        accept={accept}
        disabled={disabled || busy}
        tabIndex={-1}
        aria-hidden="true"
        data-testid={inputTestId}
        onChange={handleChange}
      />
    </>
  );
}
