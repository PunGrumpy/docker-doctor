"use client";

import {
  Check,
  LoaderCircle,
  Pause,
  Play,
  RotateCcw,
  TriangleAlert,
} from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useState, useSyncExternalStore } from "react";

import { getScoreData } from "@/lib/score";
import { cn } from "@/lib/utils";

import {
  DOCKERFILE_AFTER,
  DOCKERFILE_BEFORE,
  FINDING_CATEGORY,
  SCORE_AFTER,
  SCORE_BEFORE,
  SHOWN_FINDING,
  WARNING_COUNT,
} from "./terminal-demo-data";

const COMMAND = "docker-doctor . --verbose";
const TICK_MS = 100;

// The command finishes typing this long into the first stage.
const TYPING_MS = 1000;

// How long the score takes to count up to a new value.
const COUNT_MS = 700;

// The whole loop, in order. The clock picks the current stage from the
// elapsed time, and every part of the card derives what it shows from it.
const STAGES = [
  { id: "type", ms: 1400 },
  { id: "discover", ms: 1000 },
  { id: "analyze", ms: 1000 },
  { id: "finding", ms: 3400 },
  { id: "score", ms: 2600 },
  { id: "handoff", ms: 1400 },
  { id: "fix", ms: 3200 },
  { id: "rescan", ms: 1200 },
  { id: "clean", ms: 4800 },
] as const;

type StageId = (typeof STAGES)[number]["id"];

const LOOP_MS = STAGES.reduce((total, stage) => total + stage.ms, 0);

const stageIndex = (id: StageId): number =>
  STAGES.findIndex((stage) => stage.id === id);

interface Clock {
  // Index into STAGES.
  readonly stage: number;
  // Milliseconds spent in that stage so far.
  readonly into: number;
}

const LAST_STAGE = STAGES.length - 1;

// Reduced motion skips the sequence and shows where the loop ends.
const FINAL_CLOCK: Clock = { into: STAGES[LAST_STAGE].ms, stage: LAST_STAGE };

const readClock = (elapsed: number): Clock => {
  let start = 0;

  for (const [index, stage] of STAGES.entries()) {
    if (elapsed < start + stage.ms) {
      return { into: elapsed - start, stage: index };
    }

    start += stage.ms;
  }

  return FINAL_CLOCK;
};

const reached = (clock: Clock, id: StageId): boolean =>
  clock.stage >= stageIndex(id);

const isStage = (clock: Clock, id: StageId): boolean =>
  clock.stage === stageIndex(id);

type StepState = "pending" | "running" | "done";

interface Step {
  readonly id: string;
  readonly runsFrom: StageId;
  readonly doneFrom: StageId;
  readonly tone: "neutral" | "warning" | "success";
  readonly label: Readonly<Record<StepState, ReactNode>>;
}

const STEPS: readonly Step[] = [
  {
    doneFrom: "analyze",
    id: "discover",
    label: {
      done: "Read 1 Dockerfile",
      pending: "Scan the workspace",
      running: "Discovering workspace…",
    },
    runsFrom: "discover",
    tone: "neutral",
  },
  {
    doneFrom: "finding",
    id: "report",
    label: {
      done: (
        <>
          {FINDING_CATEGORY} <span className="text-muted-foreground">·</span>{" "}
          <span className="text-warning">{WARNING_COUNT} warnings</span>
        </>
      ),
      pending: "Report findings",
      running: "Analyzing 1 Dockerfile…",
    },
    runsFrom: "analyze",
    tone: "warning",
  },
  {
    doneFrom: "rescan",
    id: "agent",
    label: {
      done: `Coding agent fixed ${WARNING_COUNT} findings`,
      pending: "Hand off to your coding agent",
      running: `Coding agent fixing ${WARNING_COUNT} findings…`,
    },
    runsFrom: "handoff",
    tone: "neutral",
  },
  {
    doneFrom: "clean",
    id: "rescan",
    label: {
      done: "No issues found",
      pending: "Rescan",
      running: "Rescanning workspace…",
    },
    runsFrom: "rescan",
    tone: "success",
  },
];

const STEP_STATES: readonly StepState[] = ["pending", "running", "done"];

const stepState = (clock: Clock, step: Step): StepState => {
  if (reached(clock, step.doneFrom)) {
    return "done";
  }

  return reached(clock, step.runsFrom) ? "running" : "pending";
};

// The score appears once the findings are read, then rises after the rescan.
const SCORES: readonly { readonly from: StageId; readonly value: number }[] = [
  { from: "score", value: SCORE_BEFORE },
  { from: "clean", value: SCORE_AFTER },
];

const easeOut = (t: number): number => 1 - (1 - t) ** 3;

interface ScoreReading {
  // The number on screen, mid count-up.
  readonly shown: number;
  // The number the count is heading for, which sets the band and the meter.
  readonly target: number;
}

const readScore = (clock: Clock): ScoreReading | null => {
  const index = SCORES.findLastIndex((score) => reached(clock, score.from));

  if (index === -1) {
    return null;
  }

  const { from, value } = SCORES[index];
  const previous = SCORES[index - 1]?.value ?? 0;

  const progress = isStage(clock, from)
    ? easeOut(Math.min(1, clock.into / COUNT_MS))
    : 1;

  return {
    shown: Math.round(previous + (value - previous) * progress),
    target: value,
  };
};

type LineMark = "context" | "flagged" | "removed" | "added";

interface CodeLine {
  readonly n: number;
  readonly text: string;
  readonly mark: LineMark;
}

const DOCKERFILE = DOCKERFILE_BEFORE.map((text, index): CodeLine => ({
  mark: "context",
  n: index + 1,
  text,
}));

const FINDING_FRAME: readonly CodeLine[] = [
  {
    mark: "flagged",
    n: SHOWN_FINDING.line,
    text: DOCKERFILE_BEFORE[SHOWN_FINDING.line - 1],
  },
];

const textsBefore = new Set<string>(DOCKERFILE_BEFORE);
const textsAfter = new Set<string>(DOCKERFILE_AFTER);

const REMOVED_LINES = DOCKERFILE.flatMap((line): CodeLine[] =>
  textsAfter.has(line.text) ? [] : [{ ...line, mark: "removed" }]
);

const FIXED_LINES = DOCKERFILE_AFTER.map((text, index): CodeLine => ({
  mark: textsBefore.has(text) ? "context" : "added",
  n: index + 1,
  text,
}));

const ADDED_LINES = FIXED_LINES.filter(({ mark }) => mark === "added");

// The only removed line is the first one, so it leads the diff. Of the rest,
// only the added lines and their neighbours show, which keeps the card short.
const FIX_DIFF: readonly CodeLine[] = [
  ...REMOVED_LINES,
  ...FIXED_LINES.filter(({ n }) =>
    ADDED_LINES.some((added) => Math.abs(added.n - n) <= 1)
  ),
];

const MARK_SIGN: Record<LineMark, string> = {
  added: "+",
  context: " ",
  flagged: " ",
  removed: "−",
};

const MARK_LABEL: Record<LineMark, string> = {
  added: "added: ",
  context: "",
  flagged: "flagged: ",
  removed: "removed: ",
};

const CodeLines = ({
  lines,
  signs,
}: {
  readonly lines: readonly CodeLine[];
  readonly signs: boolean;
}) => (
  <div className="font-mono text-xs leading-5">
    {lines.map((line) => (
      <div
        className={cn(
          "flex min-w-0 border-l-2 pr-2 pl-2",
          line.mark === "context" && "border-transparent",
          line.mark === "flagged" && "border-warning bg-warning/10",
          line.mark === "removed" && "border-destructive bg-destructive/10",
          line.mark === "added" && "border-success bg-success/10"
        )}
        key={`${line.mark}-${line.n}`}
      >
        <span
          aria-hidden="true"
          className={
            line.mark === "context"
              ? "text-muted-foreground w-[2ch] shrink-0 text-right tabular-nums select-none"
              : "w-[2ch] shrink-0 text-right tabular-nums select-none"
          }
        >
          {line.n}
        </span>
        {signs ? (
          <span
            aria-hidden="true"
            className="w-[3ch] shrink-0 text-center select-none"
          >
            {MARK_SIGN[line.mark]}
          </span>
        ) : (
          <span aria-hidden="true" className="w-[2ch] shrink-0" />
        )}
        <span
          className={
            line.mark === "context"
              ? "text-muted-foreground min-w-0 truncate"
              : "text-foreground min-w-0 truncate"
          }
        >
          <span className="sr-only">{MARK_LABEL[line.mark]}</span>
          {line.text}
        </span>
      </div>
    ))}
  </div>
);

const InlineCode = ({ children }: { readonly children: ReactNode }) => (
  <code className="bg-foreground/5 text-foreground rounded-md px-1 py-px font-mono text-xs">
    {children}
  </code>
);

const FileScene = () => (
  <div className="bg-background flex h-full flex-col gap-2 rounded-lg py-3">
    <div className="text-muted-foreground px-3 font-mono text-xs">
      Dockerfile
    </div>
    <CodeLines lines={DOCKERFILE} signs={false} />
    <p className="text-muted-foreground mt-auto px-3 pt-1 text-[13px] leading-5 text-pretty">
      Static analysis only. Docker Doctor reads your Dockerfiles and Compose
      files and never builds or runs them.
    </p>
  </div>
);

// Backticks in the help text mark code, so every second part is code.
const HELP_PARTS = SHOWN_FINDING.help
  .split("`")
  .map((text, index) => ({ isCode: index % 2 === 1, text }));

const FindingScene = () => (
  <div className="bg-background flex h-full flex-col gap-3 rounded-lg py-3">
    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 px-3 text-xs">
      <span className="text-warning inline-flex items-center gap-1.5">
        <span
          aria-hidden="true"
          className="bg-warning size-1.5 shrink-0 rounded-full"
        />
        Warning
      </span>
      <span className="text-foreground font-mono">{SHOWN_FINDING.rule}</span>
    </div>
    <CodeLines lines={FINDING_FRAME} signs={false} />
    <div className="flex flex-col gap-1.5 px-3 text-[13px] leading-5 text-pretty">
      <p className="text-foreground">{SHOWN_FINDING.message}</p>
      <p className="text-muted-foreground">
        <span className="text-foreground">Help</span>{" "}
        {HELP_PARTS.map(({ isCode, text }) =>
          isCode ? <InlineCode key={text}>{text}</InlineCode> : text
        )}
      </p>
    </div>
  </div>
);

const DiffScene = () => (
  <div className="bg-background flex h-full flex-col gap-2 rounded-lg py-3">
    <div className="flex items-center justify-between gap-3 px-3 text-xs">
      <span className="text-muted-foreground font-mono">Dockerfile</span>
      <span className="tabular-nums">
        <span className="text-success">+{ADDED_LINES.length}</span>{" "}
        <span className="text-destructive">−{REMOVED_LINES.length}</span>
      </span>
    </div>
    <CodeLines lines={FIX_DIFF} signs />
    <p className="text-muted-foreground px-3 pt-1 text-[13px] leading-5 text-pretty">
      Pinned the base image and added a non-root user.
    </p>
  </div>
);

// The three views of the Dockerfile share one grid cell, so the area keeps
// the height of the tallest and the card never jumps between them.
const SCENES: readonly {
  readonly id: string;
  readonly from: StageId;
  readonly view: ReactNode;
}[] = [
  { from: "type", id: "file", view: <FileScene /> },
  { from: "finding", id: "finding", view: <FindingScene /> },
  { from: "fix", id: "diff", view: <DiffScene /> },
];

const Scenes = ({ clock }: { readonly clock: Clock }) => {
  const current = SCENES.findLast((scene) => reached(clock, scene.from));

  return (
    <div className="grid grid-cols-1 *:col-start-1 *:row-start-1">
      {SCENES.map((scene) => {
        const active = scene === current;

        return (
          <div
            aria-hidden={!active}
            className={cn(
              "transition-[opacity,translate,filter] ease-[var(--ease-out)]",
              active
                ? "duration-[260ms]"
                : "pointer-events-none translate-y-1 opacity-0 blur-[2px] duration-150"
            )}
            inert={!active}
            key={scene.id}
          >
            {scene.view}
          </div>
        );
      })}
    </div>
  );
};

// Each state's icon sits in the same cell and blurs in over the last one.
const IconSwap = ({
  children,
  shown,
}: {
  readonly children: ReactNode;
  readonly shown: boolean;
}) => (
  <span
    className={cn(
      "grid place-items-center transition-[opacity,scale,filter] duration-200 ease-[var(--ease-out)]",
      !shown && "scale-75 opacity-0 blur-[2px]"
    )}
  >
    {children}
  </span>
);

const StepIcon = ({
  state,
  tone,
}: {
  readonly state: StepState;
  readonly tone: Step["tone"];
}) => (
  <span
    aria-hidden="true"
    className="grid size-4 shrink-0 place-items-center *:col-start-1 *:row-start-1"
  >
    <IconSwap shown={state === "pending"}>
      <span className="border-foreground/25 size-2.5 rounded-full border" />
    </IconSwap>
    <IconSwap shown={state === "running"}>
      <LoaderCircle className="text-muted-foreground size-3.5 animate-spin" />
    </IconSwap>
    <IconSwap shown={state === "done"}>
      {tone === "warning" ? (
        <TriangleAlert className="text-warning size-3.5" />
      ) : (
        <Check
          className={cn(
            "size-3.5",
            tone === "success" ? "text-success" : "text-muted-foreground"
          )}
        />
      )}
    </IconSwap>
  </span>
);

const Steps = ({ clock }: { readonly clock: Clock }) => (
  <ol className="m-0 flex list-none flex-col gap-1.5 p-0 text-[13px] leading-5 sm:gap-2">
    {STEPS.map((step) => {
      const state = stepState(clock, step);

      return (
        <li className="flex min-w-0 items-center gap-2.5" key={step.id}>
          <StepIcon state={state} tone={step.tone} />
          <span className="text-foreground grid min-w-0 flex-1 *:col-start-1 *:row-start-1">
            {STEP_STATES.map((labelState) => (
              <span
                aria-hidden={labelState !== state}
                className={cn(
                  "truncate transition-[opacity,translate,filter] duration-200 ease-[var(--ease-out)]",
                  labelState === "pending" && "text-muted-foreground",
                  labelState !== state && "translate-y-1 opacity-0 blur-[2px]"
                )}
                key={labelState}
              >
                {step.label[labelState]}
              </span>
            ))}
          </span>
        </li>
      );
    })}
  </ol>
);

const Score = ({ clock }: { readonly clock: Clock }) => {
  const score = readScore(clock);
  const band = score ? getScoreData(score.target) : null;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex min-h-10 items-end justify-between gap-1">
        {score ? (
          <p className="flex items-baseline gap-1.5 whitespace-nowrap">
            <span className="text-foreground text-[40px] leading-none tracking-[-0.03em] tabular-nums">
              {score.shown}
            </span>
            <span
              aria-hidden="true"
              className="text-muted-foreground text-[13px] tabular-nums"
            >
              / 100
            </span>
            <span className="sr-only"> out of 100</span>
          </p>
        ) : (
          <p className="text-muted-foreground leading-5">
            The score appears after the scan
          </p>
        )}
        <span
          className={cn(
            "bg-muted text-muted-foreground mb-1 inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-xs transition-opacity duration-200 ease-[var(--ease-out)]",
            !band && "opacity-0"
          )}
        >
          <span
            aria-hidden="true"
            className="size-1.5 shrink-0 rounded-full transition-[background-color] duration-300 ease-[var(--ease-out)]"
            style={{ backgroundColor: band?.color }}
          />
          {band?.label}
        </span>
      </div>
      <div
        aria-hidden="true"
        className="bg-foreground/8 h-1 w-full overflow-hidden rounded-full"
      >
        <div
          className="h-full origin-left rounded-full transition-[scale,background-color] duration-700 ease-[var(--ease-out)]"
          style={{
            backgroundColor: band?.color,
            scale: `${(score?.target ?? 0) / 100} 1`,
          }}
        />
      </div>
    </div>
  );
};

const Command = ({ clock }: { readonly clock: Clock }) => {
  const typing = isStage(clock, "type");

  const typed = typing
    ? COMMAND.slice(
        0,
        Math.floor(Math.min(1, clock.into / TYPING_MS) * COMMAND.length)
      )
    : COMMAND;

  return (
    <div className="bg-background text-foreground flex h-9 min-w-0 items-center rounded-full px-3.5 font-mono text-[13px]">
      <span className="sr-only">{COMMAND}</span>
      <span aria-hidden="true" className="truncate whitespace-pre">
        {typed}
      </span>
      {typing ? (
        <span
          aria-hidden="true"
          className="bg-foreground ml-px h-4 w-[1.5px] shrink-0"
        />
      ) : null}
    </div>
  );
};

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

const subscribeReducedMotion = (onChange: () => void) => {
  const query = window.matchMedia(REDUCED_MOTION_QUERY);
  query.addEventListener("change", onChange);

  return () => {
    query.removeEventListener("change", onChange);
  };
};

// The server snapshot (false) keeps the server render and hydration in
// agreement; the client then switches to the final state if asked.
const usePrefersReducedMotion = (): boolean =>
  useSyncExternalStore(
    subscribeReducedMotion,
    () => window.matchMedia(REDUCED_MOTION_QUERY).matches,
    () => false
  );

const startTicking = (tick: () => void): (() => void) => {
  const timer = setInterval(tick, TICK_MS);

  return () => {
    clearInterval(timer);
  };
};

const ControlButton = ({
  children,
  label,
  onPress,
  className,
}: {
  readonly children: ReactNode;
  readonly label: string;
  readonly onPress: () => void;
  readonly className: string;
}) => (
  <button
    aria-label={label}
    className={cn(
      "bg-foreground/5 text-muted-foreground hover:text-foreground relative flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-full text-xs transition-[color,scale] duration-150 ease-[var(--ease-out)] after:absolute after:-inset-1 after:content-[''] active:scale-[0.97] motion-reduce:active:scale-100",
      className
    )}
    onClick={onPress}
    type="button"
  >
    {children}
  </button>
);

export const TerminalDemo = () => {
  const [elapsed, setElapsed] = useState(0);
  const [isPaused, setIsPaused] = useState(false);
  const reduceMotion = usePrefersReducedMotion();

  useEffect(
    () =>
      isPaused || reduceMotion
        ? undefined
        : startTicking(() => {
            setElapsed((prev) => (prev + TICK_MS) % LOOP_MS);
          }),
    [isPaused, reduceMotion]
  );

  const clock = reduceMotion ? FINAL_CLOCK : readClock(elapsed);

  return (
    <div className="bg-card flex w-full max-w-[560px] flex-col overflow-hidden rounded-xl text-[13px] shadow-[var(--shadow-custom),0_24px_48px_-20px_rgb(0_0_0/35%)]">
      <div className="flex items-center gap-2 border-b p-3 sm:px-4">
        <Command clock={clock} />
        {reduceMotion ? null : (
          <div className="ml-auto flex shrink-0 items-center gap-2 pl-1">
            <ControlButton
              className="w-8 sm:w-auto sm:px-3"
              label={isPaused ? "Resume demo" : "Pause demo"}
              onPress={() => {
                setIsPaused(!isPaused);
              }}
            >
              {isPaused ? (
                <Play aria-hidden="true" className="size-3.5 fill-current" />
              ) : (
                <Pause aria-hidden="true" className="size-3.5 fill-current" />
              )}
              <span aria-hidden="true" className="hidden sm:inline">
                {isPaused ? "Resume" : "Pause"}
              </span>
            </ControlButton>
            <ControlButton
              className="w-8"
              label="Restart demo"
              onPress={() => {
                setElapsed(0);
                setIsPaused(false);
              }}
            >
              <RotateCcw aria-hidden="true" className="size-3.5" />
            </ControlButton>
          </div>
        )}
      </div>

      <div className="flex flex-col gap-3.5 p-4 sm:gap-4 sm:p-5">
        <Steps clock={clock} />
        <Scenes clock={clock} />
      </div>

      <div className="border-t p-4 sm:px-5">
        <Score clock={clock} />
      </div>
    </div>
  );
};
