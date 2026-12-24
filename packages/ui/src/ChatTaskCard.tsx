import { useEffect, useLayoutEffect, useId, useRef, useState, type KeyboardEvent, type MutableRefObject, type ReactNode } from "react";
import { prefersReducedMotion } from "./overlay-shared.js";

export type ChatTaskCardAppearance = "satin" | "aurora";
export type ChatTaskCardState = "running" | "waiting" | "done" | "error" | "stopped";
export type ChatTaskCardWaitingKind = "manual" | "assistant" | "hardguard";
export type ChatTaskCardStepStatus = "ok" | "running" | "warn" | "err" | "stopped";
export type ChatTaskCardEmblemTone =
  | "default"
  | "amber"
  | "emerald"
  | "slate"
  | "cobalt"
  | "violet"
  | "aurora"
  | "image";
export type ChatTaskCardEmblemSize = "sm" | "md";

export interface AgentEmblemProps {
  readonly tone?: ChatTaskCardEmblemTone;
  readonly size?: ChatTaskCardEmblemSize;
  readonly className?: string;
  readonly children: ReactNode;
}

/** Shared agent badge container used inside ChatTaskCard and ACP settings rows/drawers. */
export function AgentEmblem(props: AgentEmblemProps) {
  const classes = ["omni-ui-agentEmblem"];
  if (props.size === "sm") classes.push("omni-ui-agentEmblem--sm");
  if (props.className) classes.push(props.className);
  const resolvedTone = props.tone && props.tone !== "default" ? props.tone : undefined;
  return (
    <span className={classes.join(" ")} data-emblem-tone={resolvedTone} aria-hidden="true">
      {props.children}
    </span>
  );
}

export interface ChatTaskCardStep {
  readonly id?: string;
  readonly status?: ChatTaskCardStepStatus;
  readonly kind?: string;
  readonly detail: ReactNode;
  readonly meta?: ReactNode;
}

export interface ChatTaskCardApproval {
  readonly waitingKind?: ChatTaskCardWaitingKind;
  readonly badge?: ReactNode;
  readonly title: ReactNode;
  readonly detail?: ReactNode;
  readonly actions?: ReactNode;
}

export interface ChatTaskCardStopControl {
  readonly label: string;
  readonly confirmLabel: string;
  readonly confirmHint?: string;
  readonly busy?: boolean;
  readonly disabled?: boolean;
  readonly onStop: () => void;
  readonly testId?: string;
}

export interface ChatTaskCardDirectory {
  readonly path: string;
  readonly label: string;
  readonly copyLabel: string;
  readonly copiedLabel: string;
  readonly testId?: string;
  readonly copyTestId?: string;
}

export interface ChatTaskCardOutputCopy {
  readonly text?: string;
  readonly label: string;
  readonly copiedLabel: string;
  readonly testId?: string;
}

export interface ChatTaskCardProps {
  /** Visual surface preset: `'satin'` (Quiet Luxury frosted silk, default) or `'aurora'` (luminous translucent glass). */
  readonly appearance?: ChatTaskCardAppearance;
  readonly state: ChatTaskCardState;
  readonly waitingKind?: ChatTaskCardWaitingKind;
  readonly emblem?: ReactNode;
  readonly emblemTone?: ChatTaskCardEmblemTone;
  readonly title: ReactNode;
  readonly subtitle?: ReactNode;
  readonly badges?: ReactNode;
  readonly statusLabel: ReactNode;
  /** Inline light metadata rendered next to the agent name (e.g. `· 第 1 轮`). */
  readonly meta?: ReactNode;
  /** High-cost stop action. Rendered only while the card is running or waiting; the first click asks for confirmation. */
  readonly stopControl?: ChatTaskCardStopControl | null;
  /** Expanded-only working directory row with a controlled copy action. */
  readonly directory?: ChatTaskCardDirectory | null;
  /** Contextual copy control for expanded live/final output. */
  readonly outputCopy?: ChatTaskCardOutputCopy | null;
  /** Inline failure notice, rendered below the hero in every state. */
  readonly error?: ReactNode;
  /** Accessible label for the collapsed progress strip that expands the card. */
  readonly progressLabel?: string;
  /** Very light read-only step count shown at the right edge of the collapsed progress strip. */
  readonly stepCount?: ReactNode;
  /** Muted placeholder rendered instead of the summary when no summary is available. */
  readonly summaryMuted?: ReactNode;
  readonly headerActions?: ReactNode;
  readonly expanded?: boolean;
  readonly defaultExpanded?: boolean;
  /** Opt into height transitions. Called once per mount to claim a fresh running card. */
  readonly claimEntry?: () => boolean;
  readonly collapseOnDone?: boolean;
  readonly onExpandedChange?: (expanded: boolean) => void;
  readonly expandLabel?: string;
  readonly collapseLabel?: string;
  readonly summary?: ReactNode;
  readonly summaryActions?: ReactNode;
  readonly approval?: ChatTaskCardApproval | null;
  readonly stepsTitle?: ReactNode;
  readonly stepsMeta?: ReactNode;
  readonly steps?: readonly ChatTaskCardStep[];
  readonly outputTitle?: ReactNode;
  readonly outputMeta?: ReactNode;
  readonly output?: ReactNode;
  readonly diagnostic?: ReactNode;
  readonly footer?: ReactNode;
  readonly footerActions?: ReactNode;
  readonly children?: ReactNode;
  readonly className?: string;
  readonly "data-testid"?: string;
  readonly toggleTestId?: string;
}

const STOP_CONFIRM_TIMEOUT_MS = 3000;
const COPY_CONFIRM_TIMEOUT_MS = 1500;

function hasRenderable(value: ReactNode | undefined): boolean {
  return value !== undefined && value !== null && value !== false && value !== "";
}

function stepGlyph(status: ChatTaskCardStepStatus | undefined): string {
  if (status === "running") return "\u25cf";
  if (status === "warn") return "!";
  if (status === "err") return "\u2715";
  if (status === "stopped") return "\u25a0";
  return "\u2713";
}

function Chevron(props: { readonly open: boolean }) {
  return (
    <svg
      className={props.open ? "omni-ui-chevron omni-ui-chevronOpen" : "omni-ui-chevron"}
      width="14"
      height="14"
      viewBox="0 0 14 14"
      aria-hidden="true"
    >
      <path
        d="M3.5 5.25 7 8.75l3.5-3.5"
        stroke="currentColor"
        strokeWidth="1.5"
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

interface TaskMotionProps {
  readonly claimEntry: () => boolean;
  readonly expanded: boolean;
  readonly state: ChatTaskCardState;
  readonly children: ReactNode;
}

// Only a new run, a disclosure change or completion moves the card. Progress text
// can stream while the same animation continues; reversing starts at the visible height.
function TaskMotion({ claimEntry, expanded, state, children }: TaskMotionProps) {
  const frame = useRef<HTMLDivElement>(null);
  const entry = useRef<boolean | undefined>(undefined);
  const height = useRef<number | undefined>(undefined);
  const animation = useRef<Animation | undefined>(undefined);

  useLayoutEffect(() => {
    const windowEl = frame.current!;
    const card = windowEl.firstElementChild as HTMLElement;
    entry.current ??= claimEntry();
    const first = height.current === undefined;
    const running = animation.current?.playState === "running" || animation.current?.playState === "paused";
    const from = running ? windowEl.getBoundingClientRect().height : height.current ?? 0;
    animation.current?.cancel();
    const to = card.getBoundingClientRect().height;
    height.current = to;
    if (first && (!entry.current || state !== "running")) return;
    if (state !== "running" && state !== "done") return;
    if (!to || from === to || !windowEl.animate || prefersReducedMotion()) return;

    // Open an unpadded clip from zero. On collapse, keep the card background
    // filling the original space until it reaches its new natural height.
    const opening = from < to;
    const target = opening ? windowEl : card;
    const clip = opening ? { overflow: "clip", borderRadius: getComputedStyle(card).borderRadius } : {};
    animation.current = target.animate([{ ...clip, height: `${from}px` }, { ...clip, height: `${to}px` }], {
      duration: first ? 280 : 240, easing: "cubic-bezier(.28,0,.18,1)",
    });
  }, [expanded, state]);

  useLayoutEffect(() => {
    const card = frame.current!.firstElementChild!;
    // Width changes and live output can change the resting height without a toggle.
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(([entry]) => {
      const active = animation.current;
      const effect = active?.effect as KeyframeEffect | null;
      const moving = active?.playState === "running" || active?.playState === "paused";
      if (moving && effect?.target === card) return;
      const next = entry.borderBoxSize[0].blockSize;
      if (moving && effect && height.current !== next) {
        const [start, end] = effect.getKeyframes();
        effect.setKeyframes([start, { ...end, height: `${next}px` }]);
      }
      height.current = next;
    }) : null;
    observer?.observe(card);
    return () => {
      observer?.disconnect();
      animation.current?.cancel();
      height.current = undefined;
    };
  }, []);

  return <div ref={frame}>{children}</div>;
}

/**
 * In-conversation frosted-glass task card primitive (ADR-138/ADR-145).
 * Supports dual visual presets (`'satin'` default & `'aurora'`) with flowing ambient light on active states
 * and static convergence on terminal states. Collapsed cards keep one clickable progress strip and no
 * directory/footer text; destructive stop actions confirm in place before the second click.
 */
export function ChatTaskCard(props: ChatTaskCardProps) {
  const appearance: ChatTaskCardAppearance = props.appearance === "aurora" ? "aurora" : "satin";
  const [internalExpanded, setInternalExpanded] = useState(props.defaultExpanded === true);
  useLayoutEffect(() => {
    if (props.collapseOnDone && props.state === "done") setInternalExpanded(false);
  }, [props.collapseOnDone, props.state]);
  const prevDefaultExpandedRef = useRef(props.defaultExpanded === true);
  useEffect(() => {
    const wantsExpanded = props.defaultExpanded === true;
    if (wantsExpanded && !prevDefaultExpandedRef.current && props.expanded === undefined) {
      setInternalExpanded(true);
    }
    prevDefaultExpandedRef.current = wantsExpanded;
  }, [props.defaultExpanded, props.expanded]);
  const expanded = props.expanded ?? internalExpanded;
  const detailsId = useId();
  const tabBaseId = useId();
  const [detailTab, setDetailTab] = useState<"steps" | "output">("steps");
  const stepsTabRef = useRef<HTMLButtonElement | null>(null);
  const outputTabRef = useRef<HTMLButtonElement | null>(null);

  const [confirmingStop, setConfirmingStop] = useState(false);
  const stopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [copiedDirectory, setCopiedDirectory] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyGenerationRef = useRef(0);
  const [copiedOutput, setCopiedOutput] = useState(false);
  const outputCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const outputCopyGenerationRef = useRef(0);

  const clearTimerRef = (timerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>) => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const resolvedWaitingKind: ChatTaskCardWaitingKind | undefined =
    props.state === "waiting" ? (props.waitingKind ?? props.approval?.waitingKind ?? "manual") : undefined;

  const activeState = props.state === "running" || props.state === "waiting";
  const stopControl: ChatTaskCardStopControl | null = activeState ? (props.stopControl ?? null) : null;
  const hasStopControl = stopControl !== null;
  const directory: ChatTaskCardDirectory | null =
    props.directory !== undefined && props.directory !== null && props.directory.path !== ""
      ? props.directory
      : null;

  const stopBusy = stopControl?.busy === true;
  const stopDisabled = stopControl?.disabled === true;

  useEffect(() => {
    if (activeState && hasStopControl && !stopBusy && !stopDisabled) {
      return () => clearTimerRef(stopTimerRef);
    }
    clearTimerRef(stopTimerRef);
    setConfirmingStop(false);
    return undefined;
  }, [activeState, hasStopControl, stopBusy, stopDisabled]);

  const directoryPath = directory?.path ?? "";
  useEffect(() => {
    setCopiedDirectory(false);
    return () => {
      copyGenerationRef.current += 1;
      clearTimerRef(copyTimerRef);
    };
  }, [directoryPath]);

  const outputCopySpec = props.outputCopy ?? null;
  const outputCopyText = outputCopySpec
    ? (outputCopySpec.text ?? (typeof props.output === "string" ? props.output : ""))
    : "";
  useEffect(() => {
    setCopiedOutput(false);
    return () => {
      outputCopyGenerationRef.current += 1;
      clearTimerRef(outputCopyTimerRef);
    };
  }, [outputCopyText]);

  const hasEmblem = hasRenderable(props.emblem);
  const hasBadges = hasRenderable(props.badges);
  const hasSubtitle = hasRenderable(props.subtitle);
  const hasMeta = hasRenderable(props.meta);
  const hasHeaderActions = hasRenderable(props.headerActions);
  const hasApproval = props.approval !== undefined && props.approval !== null;
  const approvalKind = props.approval?.waitingKind ?? resolvedWaitingKind ?? "manual";
  const hasSummary = hasRenderable(props.summary);
  const hasSummaryMuted = hasRenderable(props.summaryMuted);
  const hasSummaryActions = hasRenderable(props.summaryActions);
  const steps = Array.isArray(props.steps) ? props.steps : [];
  const hasSteps = steps.length > 0;
  const hasOutput = hasRenderable(props.output);
  const hasDiagnostic = hasRenderable(props.diagnostic);
  const hasChildren = hasRenderable(props.children);
  const hasFooter = hasRenderable(props.footer);
  const hasFooterActions = hasRenderable(props.footerActions);
  const hasError = hasRenderable(props.error);
  const hasDirectory = directory !== null;
  const hasStepCount = hasRenderable(props.stepCount);
  const hasExpandedContent = hasSteps || hasOutput || hasDiagnostic || hasChildren;
  const showsExpandedContent = hasExpandedContent || hasDirectory || hasFooter || hasFooterActions;
  const expandable = showsExpandedContent;
  const effectiveExpanded = expandable && expanded;

  const classes = ["omni-ui-tokens", "omni-ui-chatTaskCard"];
  if (props.className !== undefined && props.className !== "") {
    classes.push(props.className);
  }

  const setExpanded = (next: boolean) => {
    if (next && !expandable) return;
    if (props.expanded === undefined) {
      setInternalExpanded(next);
    }
    props.onExpandedChange?.(next);
  };

  const toggleExpanded = () => {
    setExpanded(!effectiveExpanded);
  };

  const handleStopClick = () => {
    if (!stopControl || stopControl.disabled === true || stopControl.busy === true) return;
    if (!confirmingStop) {
      clearTimerRef(stopTimerRef);
      setConfirmingStop(true);
      stopTimerRef.current = setTimeout(() => {
        stopTimerRef.current = null;
        setConfirmingStop(false);
      }, STOP_CONFIRM_TIMEOUT_MS);
      return;
    }
    clearTimerRef(stopTimerRef);
    setConfirmingStop(false);
    stopControl.onStop();
  };

  const runCopyWithState = async (
    text: string,
    generationRef: MutableRefObject<number>,
    timerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>,
    setCopied: (copied: boolean) => void,
  ) => {
    if (!text) return;
    if (typeof navigator === "undefined" || navigator.clipboard?.writeText === undefined) return;
    const generation = generationRef.current;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      return;
    }
    if (generationRef.current !== generation) return;
    setCopied(true);
    clearTimerRef(timerRef);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      if (generationRef.current !== generation) return;
      setCopied(false);
    }, COPY_CONFIRM_TIMEOUT_MS);
  };

  const copyDirectory = () => runCopyWithState(directory?.path ?? "", copyGenerationRef, copyTimerRef, setCopiedDirectory);
  const copyOutput = () => runCopyWithState(outputCopyText, outputCopyGenerationRef, outputCopyTimerRef, setCopiedOutput);

  const renderStepList = () => (
    <ul className="omni-ui-stepList">
      {steps.map((step, index) => {
        const stepStatus = step.status ?? "ok";
        return (
          <li key={step.id ?? String(index)} className="omni-ui-stepItem">
            <span className={`omni-ui-stepIcon omni-ui-stepIcon--${stepStatus}`} aria-hidden="true">
              {stepGlyph(stepStatus)}
            </span>
            {hasRenderable(step.kind) ? <span className="omni-ui-stepKind">{step.kind}</span> : null}
            <span className="omni-ui-stepDetail">{step.detail}</span>
            {hasRenderable(step.meta) ? <span className="omni-ui-stepMeta">{step.meta}</span> : null}
          </li>
        );
      })}
    </ul>
  );

  const renderOutputCopyButton = () =>
    outputCopySpec && outputCopyText !== "" ? (
      <button
        type="button"
        className="omni-ui-chatTaskCopyBtn"
        data-testid={outputCopySpec.testId}
        data-copied={copiedOutput ? "true" : undefined}
        onClick={() => {
          void copyOutput();
        }}
      >
        {copiedOutput ? outputCopySpec.copiedLabel : outputCopySpec.label}
      </button>
    ) : null;

  const hasBothDetailViews = hasSteps && hasOutput;
  const activeDetailTab: "steps" | "output" = hasBothDetailViews ? detailTab : hasSteps ? "steps" : "output";
  const handleDetailTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    let next: "steps" | "output" | null = null;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      next = detailTab === "steps" ? "output" : "steps";
    } else if (event.key === "Home") {
      next = "steps";
    } else if (event.key === "End") {
      next = "output";
    }
    if (!next) return;
    event.preventDefault();
    setDetailTab(next);
    (next === "steps" ? stepsTabRef.current : outputTabRef.current)?.focus({ preventScroll: true });
  };

  const toggleAriaLabel = effectiveExpanded ? props.collapseLabel : props.expandLabel;
  const statusPillClass = `omni-ui-chatTaskStatusPill omni-ui-chatTaskStatusPill--${props.state}`;
  const statusDotClass = `omni-ui-chatTaskDot omni-ui-chatTaskDot--${props.state}`;
  const stopAriaLabel = confirmingStop
    ? (stopControl?.confirmHint ?? stopControl?.confirmLabel ?? "")
    : (stopControl?.label ?? "");
  const heroLeadClass = expandable
    ? "omni-ui-chatTaskHeroLead"
    : "omni-ui-chatTaskHeroLead omni-ui-chatTaskHeroLead--static";
  const summaryNode = hasSummary ? (
    <span className="omni-ui-chatTaskProgressText">{props.summary}</span>
  ) : hasSummaryMuted ? (
    <span className="omni-ui-chatTaskProgressText omni-ui-chatTaskSummaryMuted">{props.summaryMuted}</span>
  ) : null;
  const stepCountNode = hasStepCount ? (
    <span className="omni-ui-chatTaskStepCount">{props.stepCount}</span>
  ) : null;
  const hasProgressContent = hasSummary || hasSummaryMuted || hasStepCount;
  const heroLeadContent = (
    <>
      {hasEmblem ? <AgentEmblem tone={props.emblemTone}>{props.emblem}</AgentEmblem> : null}
      <span className="omni-ui-chatTaskTitleBlock">
        <span className="omni-ui-chatTaskHeroTopLine">
          <span className="omni-ui-chatTaskAgent">{props.title}</span>
          {hasBadges ? <span className="omni-ui-chatTaskBadges">{props.badges}</span> : null}
          {hasMeta ? <span className="omni-ui-chatTaskInlineMeta">{props.meta}</span> : null}
        </span>
        {hasSubtitle ? <span className="omni-ui-chatTaskTitle">{props.subtitle}</span> : null}
      </span>
    </>
  );

  const card = (
    <section
      className={classes.join(" ")}
      data-appearance={appearance}
      data-state={props.state}
      data-waiting-kind={resolvedWaitingKind}
      data-expanded={effectiveExpanded ? "true" : "false"}
      data-testid={props["data-testid"]}
    >
      <div className="omni-ui-chatTaskBackdrop" aria-hidden="true">
        <span className="omni-ui-chatTaskOrb omni-ui-chatTaskOrb--1" />
        <span className="omni-ui-chatTaskOrb omni-ui-chatTaskOrb--2" />
        <span className="omni-ui-chatTaskOrb omni-ui-chatTaskOrb--3" />
        <span className="omni-ui-chatTaskOrb omni-ui-chatTaskOrb--4" />
        <span className="omni-ui-chatTaskSheen" />
        <span className="omni-ui-chatTaskGrain" />
      </div>

      <div className="omni-ui-chatTaskForeground">
        <div className="omni-ui-chatTaskHero">
          {expandable ? (
            <button
              type="button"
              className={heroLeadClass}
              aria-expanded={effectiveExpanded}
              aria-controls={detailsId}
              aria-label={toggleAriaLabel}
              onClick={toggleExpanded}
            >
              {heroLeadContent}
            </button>
          ) : (
            <div className={heroLeadClass}>{heroLeadContent}</div>
          )}
          {hasHeaderActions ? <div className="omni-ui-chatTaskHeadActions">{props.headerActions}</div> : null}
          <div className="omni-ui-chatTaskHeroRight">
            <span className={statusPillClass}>
              <span className={statusDotClass} aria-hidden="true" />
              <span>{props.statusLabel}</span>
            </span>
            {hasStopControl && stopControl ? (
              <button
                type="button"
                className={
                  confirmingStop
                    ? "omni-ui-chatTaskStop"
                    : "omni-ui-chatTaskStop omni-ui-chatTaskStopIcon"
                }
                data-confirming={confirmingStop ? "true" : undefined}
                aria-label={stopAriaLabel}
                title={stopAriaLabel}
                aria-busy={stopControl.busy === true ? true : undefined}
                disabled={stopControl.disabled === true || stopControl.busy === true}
                data-testid={stopControl.testId}
                onClick={handleStopClick}
              >
                <span className="omni-ui-chatTaskStopGlyph" aria-hidden="true" />
                {confirmingStop ? <span>{stopControl.confirmLabel}</span> : null}
              </button>
            ) : null}
            {hasStopControl ? <span className="omni-ui-chatTaskHeroSep" aria-hidden="true" /> : null}
            <button
              type="button"
              className="omni-ui-chatTaskToggle"
              aria-expanded={effectiveExpanded}
              aria-label={toggleAriaLabel}
              data-testid={props.toggleTestId}
              disabled={!expandable}
              onClick={toggleExpanded}
            >
              <Chevron open={effectiveExpanded} />
            </button>
          </div>
        </div>

        {hasError ? (
          <div className="omni-ui-chatTaskError" role="alert">
            {props.error}
          </div>
        ) : null}

        {hasApproval && props.approval ? (
          <div className={`omni-ui-glassCard omni-ui-glassCard--${approvalKind}`}>
            <div className="omni-ui-approvalTop">
              <div className="omni-ui-approvalCopy">
                {hasRenderable(props.approval.badge) ? <div>{props.approval.badge}</div> : null}
                <div className="omni-ui-approvalTitle">{props.approval.title}</div>
                {hasRenderable(props.approval.detail) ? (
                  <div className="omni-ui-approvalDetail">{props.approval.detail}</div>
                ) : null}
              </div>
              {hasRenderable(props.approval.actions) ? (
                <div className="omni-ui-approvalActions">{props.approval.actions}</div>
              ) : null}
            </div>
          </div>
        ) : null}

        {!effectiveExpanded ? (
          <>
            {hasSummaryActions ? <div className="omni-ui-chatTaskProgressRow">{props.summaryActions}</div> : null}
            {hasProgressContent ? (
              expandable ? (
                <button
                  type="button"
                  className="omni-ui-glassCard omni-ui-chatTaskProgress"
                  aria-label={props.progressLabel}
                  onClick={() => setExpanded(true)}
                >
                  {summaryNode}
                  {stepCountNode}
                </button>
              ) : (
                <div className="omni-ui-glassCard omni-ui-chatTaskProgress omni-ui-chatTaskProgress--static">
                  {summaryNode}
                  {stepCountNode}
                </div>
              )
            ) : null}
          </>
        ) : null}

        {effectiveExpanded ? (
          <div id={detailsId} className="omni-ui-chatTaskDetails">
            {hasBothDetailViews ? (
              <div className="omni-ui-glassCard">
                <div className="omni-ui-chatTaskTabsRow">
                  <div className="omni-ui-chatTaskTabs" role="tablist">
                    <button
                      ref={stepsTabRef}
                      type="button"
                      role="tab"
                      id={`${tabBaseId}-tab-steps`}
                      aria-selected={activeDetailTab === "steps"}
                      aria-controls={`${tabBaseId}-panel-steps`}
                      tabIndex={activeDetailTab === "steps" ? 0 : -1}
                      className="omni-ui-chatTaskTab"
                      onClick={() => setDetailTab("steps")}
                      onKeyDown={handleDetailTabKeyDown}
                    >
                      <span>{props.stepsTitle ?? "Steps"}</span>
                      <span className="omni-ui-chatTaskTabCount">
                        {hasStepCount ? props.stepCount : steps.length}
                      </span>
                    </button>
                    <button
                      ref={outputTabRef}
                      type="button"
                      role="tab"
                      id={`${tabBaseId}-tab-output`}
                      aria-selected={activeDetailTab === "output"}
                      aria-controls={`${tabBaseId}-panel-output`}
                      tabIndex={activeDetailTab === "output" ? 0 : -1}
                      className="omni-ui-chatTaskTab"
                      onClick={() => setDetailTab("output")}
                      onKeyDown={handleDetailTabKeyDown}
                    >
                      <span>{props.outputTitle ?? "Output"}</span>
                    </button>
                  </div>
                  {activeDetailTab === "steps" ? (
                    hasRenderable(props.stepsMeta) ? (
                      <div className="omni-ui-chatTaskTabsMeta">
                        <span>{props.stepsMeta}</span>
                      </div>
                    ) : null
                  ) : hasRenderable(props.outputMeta) || (outputCopySpec && outputCopyText !== "") ? (
                    <div className="omni-ui-chatTaskTabsMeta">
                      {hasRenderable(props.outputMeta) ? <span>{props.outputMeta}</span> : null}
                      {renderOutputCopyButton()}
                    </div>
                  ) : null}
                </div>
                {activeDetailTab === "steps" ? (
                  <div
                    role="tabpanel"
                    id={`${tabBaseId}-panel-steps`}
                    aria-labelledby={`${tabBaseId}-tab-steps`}
                  >
                    {renderStepList()}
                  </div>
                ) : (
                  <div
                    role="tabpanel"
                    id={`${tabBaseId}-panel-output`}
                    aria-labelledby={`${tabBaseId}-tab-output`}
                    className="omni-ui-outputText"
                  >
                    {props.output}
                  </div>
                )}
              </div>
            ) : hasSteps ? (
              <div className="omni-ui-glassCard">
                {hasRenderable(props.stepsTitle) || hasRenderable(props.stepsMeta) ? (
                  <div className="omni-ui-glassSectionHead">
                    <span>{props.stepsTitle}</span>
                    {hasRenderable(props.stepsMeta) ? <span>{props.stepsMeta}</span> : null}
                  </div>
                ) : null}
                {renderStepList()}
              </div>
            ) : hasOutput ? (
              <div className="omni-ui-glassCard">
                {hasRenderable(props.outputTitle) ||
                hasRenderable(props.outputMeta) ||
                (outputCopySpec && outputCopyText !== "") ? (
                  <div className="omni-ui-glassSectionHead">
                    <span>{props.outputTitle}</span>
                    <div className="omni-ui-chatTaskTabsMeta">
                      {hasRenderable(props.outputMeta) ? <span>{props.outputMeta}</span> : null}
                      {renderOutputCopyButton()}
                    </div>
                  </div>
                ) : null}
                <div className="omni-ui-outputText">{props.output}</div>
              </div>
            ) : null}

            {hasDiagnostic ? <div className="omni-ui-glassCard omni-ui-glassCard--err">{props.diagnostic}</div> : null}
            {hasChildren ? props.children : null}

            {hasDirectory && directory ? (
              <div className="omni-ui-chatTaskDirectory" data-testid={directory.testId}>
                <span className="omni-ui-chatTaskDirectoryLabel">{directory.label}</span>
                <span className="omni-ui-chatTaskDirectoryPath omni-ui-mono" title={directory.path}>
                  {directory.path}
                </span>
                <button
                  type="button"
                  className="omni-ui-chatTaskCopyBtn"
                  data-testid={directory.copyTestId}
                  data-copied={copiedDirectory ? "true" : undefined}
                  onClick={() => {
                    void copyDirectory();
                  }}
                >
                  {copiedDirectory ? directory.copiedLabel : directory.copyLabel}
                </button>
              </div>
            ) : null}

            {hasFooter || hasFooterActions ? (
              <div className="omni-ui-chatTaskFoot">
                {hasFooter ? <div className="omni-ui-chatTaskFootMeta">{props.footer}</div> : null}
                {hasFooterActions ? <div className="omni-ui-chatTaskFootActions">{props.footerActions}</div> : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
  return props.claimEntry ? (
    <TaskMotion claimEntry={props.claimEntry} expanded={effectiveExpanded} state={props.state}>
      {card}
    </TaskMotion>
  ) : card;
}
