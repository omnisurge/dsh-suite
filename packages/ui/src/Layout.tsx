import { Children, useCallback, useEffect, useId, useMemo, useRef, useState, type HTMLAttributes, type ReactNode, type DetailsHTMLAttributes } from "react";
import { Skeleton } from "./Progress.js";

export type ActionGroupAlign = "end" | "start" | "between";

export interface ActionGroupProps extends HTMLAttributes<HTMLDivElement> {
  danger?: ReactNode;
  readonly align?: ActionGroupAlign;
  readonly stackOnMobile?: boolean;
}

/** Separate destructive commands without giving ordinary text actions danger semantics. */
export function ActionGroup({
  children,
  danger,
  align = "end",
  stackOnMobile = false,
  className = "",
  ...rest
}: ActionGroupProps) {
  const classes = ["omni-ui-actionGroup"];
  if (align !== "end") classes.push(`omni-ui-actionGroup--align-${align}`);
  if (stackOnMobile) classes.push("omni-ui-actionGroup--stackMobile");
  if (className !== "") classes.push(className);
  return <div {...rest} className={classes.join(" ")}>
    {Children.toArray(children).length > 0 && <div className="omni-ui-actionCluster">{children}</div>}
    {Children.toArray(danger).length > 0 && <div className="omni-ui-actionCluster">{danger}</div>}
  </div>;
}

export interface FormGridProps extends HTMLAttributes<HTMLDivElement> {
  readonly columns?: "auto" | "2";
}

export function FormGrid({ columns = "auto", className = "", ...props }: FormGridProps) {
  const classes = ["omni-ui-formGrid"];
  if (columns === "2") classes.push("omni-ui-formGrid--2");
  if (className !== "") classes.push(className);
  return <div {...props} className={classes.join(" ")} />;
}

export interface ListRowProps extends Omit<HTMLAttributes<HTMLLIElement>, "title"> {
  title: ReactNode;
  description?: ReactNode;
  badge?: ReactNode;
  /** Background facts (transport, protocol, tool count): one grey line, never more badges (ADR-049). */
  meta?: ReactNode;
  actions?: ReactNode;
  readonly loading?: boolean;
  readonly disabled?: boolean;
  readonly selected?: boolean;
  readonly error?: boolean;
}

export function ListRow({
  title,
  description,
  badge,
  meta,
  actions,
  loading = false,
  disabled = false,
  selected = false,
  error = false,
  children,
  className = "",
  ...rest
}: ListRowProps) {
  // ADR-052 / gaps §5.2: a row that carries actions opts into the first-line baseline rule (`--actions`), because
  // that rule only makes sense where there is a right-hand control column to align the title with.
  const classes = ["omni-ui-listRow"];
  if (actions != null) classes.push("omni-ui-listRow--actions");
  if (className !== "") classes.push(className);
  return <li
    {...rest}
    className={classes.join(" ")}
    aria-busy={loading ? "true" : rest["aria-busy"]}
    aria-disabled={disabled ? "true" : rest["aria-disabled"]}
    data-loading={loading ? "true" : undefined}
    data-selected={selected ? "true" : undefined}
    data-error={error ? "true" : rest["data-error"]}
  >
    <div className="omni-ui-listMain">
      {loading ? (
        <Skeleton lines={2} />
      ) : (
        <>
          <div className="omni-ui-badgeRow"><span className="omni-ui-listTitle">{title}</span>{badge}</div>
          {description != null && <span className="omni-ui-hint">{description}</span>}
          {meta != null && <span className="omni-ui-metaLine">{meta}</span>}
          {children}
        </>
      )}
    </div>
    {actions != null && <div className="omni-ui-listActions">{actions}</div>}
  </li>;
}

export interface DisclosureProps extends Omit<DetailsHTMLAttributes<HTMLDetailsElement>, "title"> {
  title: ReactNode;
  /** Optional right-aligned summary metadata (file size, archive status, count). */
  readonly meta?: ReactNode;
  /** Open once on mount (a failure the user has to see) without taking the control away. */
  defaultOpen?: boolean;
}

export function Disclosure({ title, meta, children, className = "", defaultOpen = false, ...rest }: DisclosureProps) {
  const id = useId();
  // `open` on <details> is a controlled attribute: passing it on every render would fight the user own
  // toggling, so a one-shot default keeps a failure visible on mount and leaves the control to the user.
  const [open, setOpen] = useState(defaultOpen);
  // The failure that mounts the disclosure earlier can arrive after it: open when asked, once.
  useEffect(() => { if (defaultOpen) setOpen(true); }, [defaultOpen]);
  const hasMeta = meta !== undefined && meta !== null && meta !== false && meta !== "";
  return <details {...rest} open={open} onToggle={event => setOpen(event.currentTarget.open)} className={`omni-ui-disclosure ${className}`}>
    {hasMeta
      ? <summary aria-controls={id} className="omni-ui-disclosureSummary">
          <span className="omni-ui-disclosureTitle">{title}</span>
          <span className="omni-ui-disclosureMeta">{meta}</span>
        </summary>
      : <summary aria-controls={id}>{title}</summary>}
    <div id={id} className="omni-ui-stack">{children}</div>
  </details>;
}

export interface ListGroupProps extends Omit<HTMLAttributes<HTMLDivElement>, "title"> {
  readonly title: ReactNode;
  readonly count?: number;
  readonly meta?: ReactNode;
  readonly collapsible?: boolean;
  readonly defaultCollapsed?: boolean;
  readonly collapsed?: boolean;
  readonly onCollapsedChange?: (collapsed: boolean) => void;
  readonly titleTestId?: string;
}

/**
 * Lightweight grouped list container (ADR-134): gives sections clear header hierarchy,
 * item count, and optional collapse without nesting `.omni-ui-card` or heading tags.
 */
export function ListGroup({
  title,
  count,
  meta,
  collapsible = false,
  defaultCollapsed = false,
  collapsed: controlledCollapsed,
  onCollapsedChange,
  titleTestId,
  children,
  className = "",
  ...rest
}: ListGroupProps) {
  const [uncontrolledCollapsed, setUncontrolledCollapsed] = useState(defaultCollapsed);
  const isCollapsed = collapsible
    ? (controlledCollapsed !== undefined ? controlledCollapsed : uncontrolledCollapsed)
    : false;
  const bodyId = useId();
  const hasMeta = meta !== undefined && meta !== null && meta !== false && meta !== "";
  const toggleCollapsed = () => {
    if (!collapsible) return;
    const next = !isCollapsed;
    if (controlledCollapsed === undefined) setUncontrolledCollapsed(next);
    onCollapsedChange?.(next);
  };
  const lead = (
    <span className="omni-ui-listGroupHeadLead">
      {collapsible && <span className="omni-ui-listGroupChevron" aria-hidden="true">▸</span>}
      <span className="omni-ui-listGroupTitle" data-testid={titleTestId}>{title}</span>
      {typeof count === "number" && <span className="omni-ui-countPill">{count}</span>}
    </span>
  );
  return (
    <div
      {...rest}
      className={className ? `omni-ui-listGroup ${className}` : "omni-ui-listGroup"}
    >
      {collapsible ? (
        <button
          type="button"
          className="omni-ui-listGroupHead"
          aria-expanded={!isCollapsed}
          aria-controls={bodyId}
          data-collapsed={isCollapsed ? "true" : "false"}
          onClick={toggleCollapsed}
        >
          {lead}
          {hasMeta ? <span className="omni-ui-hint">{meta}</span> : null}
        </button>
      ) : (
        <div className="omni-ui-listGroupHead">
          {lead}
          {hasMeta ? <span className="omni-ui-hint">{meta}</span> : null}
        </div>
      )}
      {!isCollapsed && <div id={bodyId} className="omni-ui-listGroupBody">{children}</div>}
    </div>
  );
}

export interface ListGroupCollapseOptions {
  readonly groupKeys: readonly string[];
  readonly defaultCollapsedKeys?: readonly string[];
  readonly searchActive?: boolean;
}

export interface ListGroupCollapseState {
  isCollapsed(key: string): boolean;
  setCollapsed(key: string, collapsed: boolean): void;
  toggle(key: string): void;
  expandAll(): void;
  collapseAll(): void;
  readonly allExpanded: boolean;
  readonly allCollapsed: boolean;
  readonly anyExpanded: boolean;
}

/** Resolve collapsed state for a single ListGroup: active search forces expansion without overwriting manual state. */
export function resolveListGroupCollapsed(
  key: string,
  manualState: Readonly<Record<string, boolean>>,
  defaultCollapsedSet: ReadonlySet<string>,
  searchActive: boolean,
): boolean {
  if (searchActive) return false;
  if (Object.prototype.hasOwnProperty.call(manualState, key)) {
    return manualState[key] === true;
  }
  return defaultCollapsedSet.has(key);
}

/** Shared collapsible-group state hook (ADR-135): supports default collapsed keys, search auto-expand + restore, and expand/collapse all. */
export function useListGroupCollapse(options: ListGroupCollapseOptions): ListGroupCollapseState {
  const [manual, setManual] = useState<Record<string, boolean>>({});
  const groupKeysRef = useRef(options.groupKeys);
  groupKeysRef.current = options.groupKeys;
  const searchActive = options.searchActive === true;
  const defaultCollapsedSignature = (options.defaultCollapsedKeys ?? []).join("\0");
  const defaultSet = useMemo(
    () => new Set(options.defaultCollapsedKeys ?? []),
    [defaultCollapsedSignature],
  );

  const isCollapsed = useCallback(
    (key: string) => resolveListGroupCollapsed(key, manual, defaultSet, searchActive),
    [manual, defaultSet, searchActive],
  );

  const setCollapsed = useCallback(
    (key: string, collapsed: boolean) => {
      if (searchActive) return;
      setManual((prev) => ({ ...prev, [key]: collapsed }));
    },
    [searchActive],
  );

  const toggle = useCallback(
    (key: string) => {
      if (searchActive) return;
      setManual((prev) => {
        const current = resolveListGroupCollapsed(key, prev, defaultSet, false);
        return { ...prev, [key]: !current };
      });
    },
    [defaultSet, searchActive],
  );

  const expandAll = useCallback(() => {
    setManual((prev) => {
      const next: Record<string, boolean> = { ...prev };
      for (const k of groupKeysRef.current) next[k] = false;
      return next;
    });
  }, []);

  const collapseAll = useCallback(() => {
    setManual((prev) => {
      const next: Record<string, boolean> = { ...prev };
      for (const k of groupKeysRef.current) next[k] = true;
      return next;
    });
  }, []);

  const anyExpanded = options.groupKeys.some((k) => !isCollapsed(k));
  const allExpanded = options.groupKeys.length > 0 && options.groupKeys.every((k) => !isCollapsed(k));
  const allCollapsed = options.groupKeys.length > 0 && options.groupKeys.every((k) => isCollapsed(k));

  return {
    isCollapsed,
    setCollapsed,
    toggle,
    expandAll,
    collapseAll,
    allExpanded,
    allCollapsed,
    anyExpanded,
  };
}
