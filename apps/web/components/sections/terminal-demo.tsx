"use client";

import { Play, Pause, RotateCcw, Check, AlertTriangle } from "lucide-react";
import { useEffect, useState, useRef } from "react";

import { ClaudeDiff } from "@/components/claude/claude-diff";
import { ClaudeHeader } from "@/components/claude/claude-header";
import { ClaudeThinking } from "@/components/claude/claude-thinking";
import { ClaudeTodoList } from "@/components/claude/claude-todo-list";

const COMMAND = "docker-doctor .";
const TOTAL_TICKS = 210;
const TICK_MS = 100;

const startTicking = (tick: () => void): (() => void) => {
  const timer = setInterval(tick, TICK_MS);

  return () => {
    clearInterval(timer);
  };
};

const SPINNERFRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

const Cursor = ({ visible }: { readonly visible: boolean }) => {
  if (!visible) {
    return null;
  }

  return (
    <span className="bg-foreground inline-block h-4 w-2 shrink-0 animate-pulse" />
  );
};

interface PromptLineProps {
  readonly visible: boolean;
  readonly cursorVisible: boolean;
  readonly commandText: string;
}

const PromptLine = ({
  visible,
  cursorVisible,
  commandText,
}: PromptLineProps) => {
  if (!visible) {
    return null;
  }

  return (
    <div
      style={{
        animation: "fadeInUp 300ms var(--ease-out) forwards",
      }}
    >
      <div className="text-foreground flex items-center gap-2">
        <span className="text-muted-foreground select-none">$</span>
        <span>{commandText}</span>
        <Cursor visible={cursorVisible} />
      </div>
    </div>
  );
};

interface CommandOutputsProps {
  readonly ticks: number;
  readonly currentSpinner: string;
}

const getCommandSlice = (
  ticks: number,
  start: number,
  duration: number,
  command: string
): string => {
  if (ticks < start) {
    return "";
  }

  if (ticks >= start + duration) {
    return command;
  }

  const factor = (ticks - start) / duration;

  return command.slice(0, Math.floor(factor * command.length));
};

// The CLI prints 50 blocks, one per two points. The font size follows the
// row width so all 50 fit at every panel size.
const getProgressBar = (score: number, color: string): React.ReactNode => {
  const filledBlocks = Math.round(score / 2);
  const emptyBlocks = 50 - filledBlocks;

  return (
    <span
      aria-hidden="true"
      className="font-mono text-[min(11px,3.2cqi)] tracking-[-0.1em] whitespace-nowrap select-none"
    >
      <span className={color}>{"█".repeat(filledBlocks)}</span>
      <span className="text-foreground/15">{"░".repeat(emptyBlocks)}</span>
    </span>
  );
};

const Command1Outputs = ({ ticks, currentSpinner }: CommandOutputsProps) => {
  if (ticks < 16) {
    return null;
  }

  return (
    <div className="space-y-4">
      <div className="text-muted-foreground transition-opacity duration-200">
        {ticks < 36 ? (
          <div className="flex items-center gap-2">
            <span aria-hidden="true" className="text-cyan-500">
              {currentSpinner}
            </span>
            <span>
              {ticks < 23 && "Discovering workspace..."}
              {ticks >= 23 && ticks < 29 && "Analyzing 1 Dockerfile(s)..."}
              {ticks >= 29 && "Analyzing 1 Compose file(s)..."}
            </span>
          </div>
        ) : (
          <div className="text-success flex items-center gap-2">
            <Check aria-hidden="true" className="size-3.5" />
            <span>Scanning files completed!</span>
          </div>
        )}
      </div>

      {ticks >= 36 && (
        <div className="stagger-enter flex flex-col gap-1 transition-opacity duration-200">
          <div className="text-foreground">Found 3 issue(s):</div>
          <div className="text-warning flex items-center gap-2 pl-4">
            <AlertTriangle aria-hidden="true" className="size-3.5" />
            <span>Security › 1 warning</span>
          </div>
          <div className="text-warning flex items-center gap-2 pl-4">
            <AlertTriangle aria-hidden="true" className="size-3.5" />
            <span>Best Practices › 1 warning</span>
          </div>
        </div>
      )}

      {ticks >= 56 && (
        <div className="space-y-4">
          <div
            className="text-foreground stagger-enter underline decoration-1 underline-offset-[3px]"
            style={{ animationDelay: "0ms" }}
          >
            Dockerfile
          </div>

          <div
            className="stagger-enter bg-background space-y-2 rounded-lg p-4"
            style={{ animationDelay: "50ms" }}
          >
            <div className="text-warning">
              ⚠ WARN [docker-doctor/pin-image-version]:1
            </div>
            <div className="text-muted-foreground border-warning space-y-1 border-l-2 pl-4 text-xs leading-relaxed">
              <div className="flex font-mono">
                <span className="w-10 select-none"> 1 │ </span>
                <span className="text-foreground">FROM node:latest</span>
              </div>
              <div className="flex font-mono">
                <span className="w-10 select-none"> 2 │ </span>
                <span>COPY . .</span>
              </div>
            </div>
            <div className="text-foreground pl-4 text-xs">
              Base image &apos;node&apos; uses the mutable &apos;latest&apos;
              tag. This makes builds non-deterministic.
            </div>
            <div className="text-muted-foreground pl-4 text-xs">
              <span className="text-foreground">Help:</span> Specify a concrete
              tag instead of &apos;latest&apos; or no tag (e.g.,
              &apos;node:22.2.0-alpine&apos;).
            </div>
          </div>

          <div
            className="stagger-enter bg-background flex flex-col items-center gap-4 rounded-lg p-4 sm:flex-row"
            style={{ animationDelay: "100ms" }}
          >
            <div
              aria-hidden="true"
              className="text-destructive flex shrink-0 flex-col text-center font-mono leading-none sm:text-left"
            >
              <span>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;</span>
              <span>&nbsp;.---.&nbsp;&nbsp;</span>
              <span>(&nbsp;x&nbsp;x&nbsp;)&gt;</span>
              <span>&nbsp;\___/&nbsp;&nbsp;</span>
            </div>
            <div className="w-full min-w-0 flex-1 space-y-1 text-center sm:text-left">
              <div className="flex flex-col justify-between gap-1 sm:flex-row sm:items-center">
                <span className="text-destructive font-mono tabular-nums">
                  45 / 100
                </span>
                <span className="text-muted-foreground text-xs">Critical</span>
              </div>
              <div className="@container w-full text-left">
                {getProgressBar(45, "text-destructive")}
              </div>
              <div className="text-muted-foreground font-mono text-[10px]">
                Docker Doctor (https://docker-doctor.vercel.app)
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

const Command2Outputs = ({ ticks }: { readonly ticks: number }) => {
  if (ticks < 106) {
    return null;
  }

  return (
    <div
      className="stagger-enter flex w-full flex-col space-y-4"
      style={{ animationDelay: "0ms" }}
    >
      <ClaudeHeader
        version="v2.1"
        user="PunGrumpy"
        model="Fable 5 with max effort"
        org="docker-doctor Organization"
        cwd="~/Developments/docker-doctor"
        tips={[
          "Ask Claude to fix configuration issues",
          "Run /doctor to analyze performance",
        ]}
        whatsNew={[
          "Interactive radiogroups for permission prompts",
          "Accessible, keyboard-operable details blocks",
        ]}
        className="bg-card text-foreground"
      />

      {ticks >= 112 && (
        <ClaudeTodoList
          className="text-foreground list-none gap-0 pl-0"
          todos={[
            {
              label: "Analyze Dockerfile layout",
              status: "done",
            },
            {
              label: "Pin Node.js base image version and add non-root user",
              status: ticks >= 118 ? "done" : "active",
            },
          ]}
        />
      )}

      {ticks < 118 && (
        <ClaudeThinking
          running
          verbs={["Levitating", "Herding", "Percolating", "Conjuring"]}
          showTokens
          className="text-foreground"
        />
      )}

      {ticks >= 118 && (
        <div
          className="stagger-enter w-full space-y-4"
          style={{ animationDelay: "50ms" }}
        >
          <ClaudeDiff
            file="Dockerfile"
            summary="Updated Dockerfile: pinned base image version, added non-root USER instruction"
            lines={[
              { n: 1, text: "FROM node:latest", type: "del" },
              { n: 1, text: "FROM node:22.2.0-alpine", type: "add" },
              { n: 2, text: "COPY . .", type: "ctx" },
              { n: 3, text: "RUN npm install", type: "ctx" },
              { n: 4, text: "USER node", type: "add" },
              { n: 5, text: 'CMD ["npm", "start"]', type: "ctx" },
            ]}
            className="text-foreground w-full"
          />

          <div
            className="stagger-enter text-muted-foreground flex items-center gap-1.5 text-xs whitespace-nowrap"
            style={{ animationDelay: "100ms" }}
          >
            <span
              aria-hidden="true"
              className="inline-block w-[1ch] text-center text-[#cd694a]"
            >
              ✻
            </span>
            <span className="font-mono text-[13px]">Done in 1.4s</span>
          </div>
        </div>
      )}
    </div>
  );
};

const Command3Outputs = ({ ticks, currentSpinner }: CommandOutputsProps) => {
  if (ticks < 151) {
    return null;
  }

  return (
    <div className="space-y-4">
      {ticks < 166 ? (
        <div className="text-muted-foreground flex items-center gap-2">
          <span aria-hidden="true" className="text-cyan-500">
            {currentSpinner}
          </span>
          <span>Analyzing workspace...</span>
        </div>
      ) : (
        <div className="space-y-4">
          <div
            className="stagger-enter bg-background flex items-start gap-3 rounded-lg p-4"
            style={{ animationDelay: "0ms" }}
          >
            <Check
              aria-hidden="true"
              className="text-success mt-0.5 size-4 shrink-0"
            />
            <div className="space-y-1">
              <div className="text-success">
                ✔ No issues found! Your Docker setup looks healthy.
              </div>
              <div className="text-muted-foreground text-wrap-pretty text-xs">
                Static analysis only. docker-doctor reads your Dockerfiles and
                Compose files and never builds or runs them.
              </div>
            </div>
          </div>

          <div
            className="text-muted-foreground stagger-enter flex flex-col items-start gap-1 font-mono text-sm leading-relaxed"
            style={{ animationDelay: "50ms" }}
          >
            <div className="text-foreground flex items-center gap-2">
              <Check aria-hidden="true" className="text-success size-3.5" />
              <span>All issues fixed</span>
            </div>
            <div className="flex items-center gap-1.5">
              <span>Docker Doctor score:</span>
              <span className="text-foreground whitespace-nowrap">100/100</span>
            </div>
          </div>

          <div
            className="stagger-enter bg-background flex flex-col items-center gap-4 rounded-lg p-4 sm:flex-row"
            style={{ animationDelay: "100ms" }}
          >
            <div
              aria-hidden="true"
              className="text-success flex shrink-0 flex-col text-center font-mono leading-none sm:text-left"
            >
              <span className="text-brand">
                &nbsp;&nbsp;&quot;:&quot;&nbsp;&nbsp;&nbsp;
              </span>
              <span>&nbsp;.---.&nbsp;&nbsp;</span>
              <span>(&nbsp;◠&nbsp;◠&nbsp;)&gt;</span>
              <span>&nbsp;\___/&nbsp;&nbsp;</span>
            </div>
            <div className="w-full min-w-0 flex-1 space-y-1 text-center sm:text-left">
              <div className="flex flex-col justify-between gap-1 sm:flex-row sm:items-center">
                <span className="text-success font-mono tabular-nums">
                  100 / 100
                </span>
                <span className="text-muted-foreground text-xs">Healthy</span>
              </div>
              <div className="@container w-full text-left">
                {getProgressBar(100, "text-success")}
              </div>
              <div className="text-muted-foreground font-mono text-[10px]">
                Docker Doctor (https://docker-doctor.vercel.app)
              </div>
            </div>
          </div>

          <div
            className="text-muted-foreground stagger-enter flex items-center justify-center gap-1.5 pt-2 text-center text-xs italic select-none"
            style={{ animationDelay: "150ms" }}
          >
            <span>Completed loop. Restarting in a few seconds...</span>
          </div>
        </div>
      )}
    </div>
  );
};

export const TerminalDemo = () => {
  const [ticks, setTicks] = useState<number>(0);
  const [isPaused, setIsPaused] = useState<boolean>(false);
  const terminalBodyRef = useRef<HTMLDivElement>(null);
  const lastScrollHeightRef = useRef(0);

  useEffect(() => {
    const el = terminalBodyRef.current;

    if (!el) {
      return;
    }

    // Tick 0 is the loop restarting: the body empties and grows again.
    if (ticks === 0) {
      lastScrollHeightRef.current = 0;
    }

    if (el.scrollHeight <= lastScrollHeightRef.current) {
      lastScrollHeightRef.current = el.scrollHeight;

      return;
    }

    lastScrollHeightRef.current = el.scrollHeight;
    el.scrollTo({ top: el.scrollHeight });
  }, [ticks]);

  useEffect(
    () =>
      isPaused
        ? undefined
        : startTicking(() => {
            setTicks((prev) => {
              if (prev >= TOTAL_TICKS) {
                return 0;
              }

              return prev + 1;
            });
          }),
    [isPaused]
  );

  const commandText1 = getCommandSlice(ticks, 1, 14, COMMAND);
  const commandText2 = getCommandSlice(ticks, 86, 19, "claude");
  const commandText3 = getCommandSlice(ticks, 136, 14, COMMAND);

  const currentSpinner = SPINNERFRAMES[ticks % SPINNERFRAMES.length];

  return (
    <div className="bg-card relative flex h-full max-h-[620px] w-full max-w-[600px] flex-col overflow-hidden rounded-xl shadow-[var(--shadow-custom),0_24px_48px_-20px_rgb(0_0_0/35%)]">
      <div className="text-muted-foreground flex h-9 shrink-0 items-center gap-1.5 border-b px-3 text-xs select-none">
        <span className="bg-muted-foreground/25 size-2.5 rounded-full" />
        <span className="bg-muted-foreground/25 size-2.5 rounded-full" />
        <span className="bg-muted-foreground/25 size-2.5 rounded-full" />
        <span className="ml-2 truncate">docker-doctor ~/code/api</span>
      </div>

      <div
        ref={terminalBodyRef}
        className="bg-card min-h-0 flex-1 space-y-4 overflow-hidden [mask-image:linear-gradient(to_bottom,transparent,#000_20px)] px-4 pt-5 pb-4 font-mono text-xs leading-relaxed antialiased select-text"
      >
        <div className="text-foreground flex items-center gap-2">
          <span className="text-muted-foreground select-none">$</span>
          <span>{commandText1}</span>
          <Cursor visible={ticks < 16} />
        </div>

        <Command1Outputs ticks={ticks} currentSpinner={currentSpinner} />

        <PromptLine
          visible={ticks >= 76}
          cursorVisible={ticks < 106}
          commandText={commandText2}
        />

        <Command2Outputs ticks={ticks} />

        <PromptLine
          visible={ticks >= 126}
          cursorVisible={ticks < 151}
          commandText={commandText3}
        />

        <Command3Outputs ticks={ticks} currentSpinner={currentSpinner} />
      </div>

      <div className="flex shrink-0 items-center justify-between border-t px-4 py-2 text-xs select-none">
        <div className="text-muted-foreground flex items-center gap-2 font-mono">
          <span>Tick:</span>
          <span className="w-8 tabular-nums">{ticks}</span>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => {
              setIsPaused(!isPaused);
            }}
            className="bg-foreground/5 text-muted-foreground hover:text-foreground relative flex h-8 items-center justify-center gap-1.5 rounded-full px-3 transition-[color,scale] duration-150 ease-[var(--ease-out)] after:absolute after:-inset-1 after:content-[''] active:scale-[0.97] motion-reduce:active:scale-100"
            aria-label={isPaused ? "Play simulation" : "Pause simulation"}
          >
            {isPaused ? (
              <>
                <Play aria-hidden="true" className="size-3.5 fill-current" />
                <span>Resume</span>
              </>
            ) : (
              <>
                <Pause aria-hidden="true" className="size-3.5 fill-current" />
                <span>Pause</span>
              </>
            )}
          </button>

          <button
            type="button"
            onClick={() => {
              setTicks(0);
              setIsPaused(false);
            }}
            className="bg-foreground/5 text-muted-foreground hover:text-foreground relative flex size-8 items-center justify-center rounded-full transition-[color,scale] duration-150 ease-[var(--ease-out)] after:absolute after:-inset-1 after:content-[''] active:scale-[0.97] motion-reduce:active:scale-100"
            aria-label="Restart simulation"
          >
            <RotateCcw aria-hidden="true" className="size-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
};
