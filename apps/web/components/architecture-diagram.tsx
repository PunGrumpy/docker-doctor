"use client";

import Link from "next/link";
import type { CSSProperties, ReactNode } from "react";
import { useEffect, useRef, useState } from "react";

import { getScoreData } from "@/lib/score";

// "static" is the server render and the reduced-motion state: everything
// drawn. The diagram hides itself ("waiting") only while it is fully out of
// view, then draws once when most of it is visible ("drawn").
type FlowState = "static" | "waiting" | "drawn";

const IN_VIEW_RATIO = 0.6;

const STEP_MS = 60;

const OUTCOMES = [
  { code: 0, id: "no", label: "Run passes", score: 94, tone: "text-success" },
  {
    code: 1,
    id: "yes",
    label: "Run fails",
    score: 71,
    tone: "text-destructive",
  },
] as const;

// The gallery scrolls sideways, so "in view" is the share of the width on
// screen. A short viewport can never show 60% of the area.
const visibleWidthShare = (entry: IntersectionObserverEntry): number =>
  entry.boundingClientRect.width === 0
    ? 0
    : entry.intersectionRect.width / entry.boundingClientRect.width;

// The implicit root clips by every scrolling ancestor, so a panel parked off
// to the side of the gallery reads as ratio 0.
const watchFlow = (
  el: HTMLElement,
  onChange: (state: FlowState) => void
): (() => void) => {
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (visibleWidthShare(entry) >= IN_VIEW_RATIO) {
          onChange("drawn");
          observer.disconnect();
        } else if (entry.intersectionRatio === 0) {
          onChange("waiting");
        }
      }
    },
    { threshold: [0, 0.15, 0.3, 0.45, IN_VIEW_RATIO, 0.8, 1] }
  );

  observer.observe(el);

  return () => {
    observer.disconnect();
  };
};

const useFlowState = () => {
  const ref = useRef<HTMLElement>(null);
  const [state, setState] = useState<FlowState>("static");

  useEffect(() => {
    const el = ref.current;

    const reduceMotion = window.matchMedia(
      "(prefers-reduced-motion: reduce)"
    ).matches;

    return el && !reduceMotion ? watchFlow(el, setState) : undefined;
  }, []);

  return { ref, state };
};

const Reveal = ({
  children,
  className,
  step,
  style,
}: {
  readonly children: ReactNode;
  readonly className: string;
  readonly step: number;
  readonly style?: CSSProperties;
}) => (
  <div
    className={`in-data-[flow=drawn]:transition-[opacity,translate] in-data-[flow=drawn]:duration-250 in-data-[flow=drawn]:ease-[var(--ease-out)] in-data-[flow=waiting]:translate-y-1 in-data-[flow=waiting]:opacity-0 ${className}`}
    style={{ ...style, transitionDelay: `${step * STEP_MS}ms` }}
  >
    {children}
  </div>
);

const Connector = ({ step }: { readonly step: number }) => (
  <div
    aria-hidden="true"
    className="bg-muted-foreground/40 h-5 w-px origin-top in-data-[flow=drawn]:transition-[scale] in-data-[flow=drawn]:duration-250 in-data-[flow=drawn]:ease-[var(--ease-out)] in-data-[flow=waiting]:scale-y-0"
    style={{ transitionDelay: `${step * STEP_MS}ms` }}
  />
);

const Fork = ({ step }: { readonly step: number }) => (
  <div className="relative h-10 w-full">
    <div
      aria-hidden="true"
      className="border-muted-foreground/40 absolute inset-x-[calc(25%-3px)] top-0 h-full rounded-t-xl border-x border-t [clip-path:inset(0)] in-data-[flow=drawn]:transition-[clip-path] in-data-[flow=drawn]:duration-250 in-data-[flow=drawn]:ease-[var(--ease-out)] in-data-[flow=waiting]:[clip-path:inset(0_50%_100%_50%)]"
      style={{ transitionDelay: `${step * STEP_MS}ms` }}
    />
    {OUTCOMES.map((outcome, index) => (
      <Reveal
        className="bg-muted text-muted-foreground absolute top-1/2 -mt-2.5 -ml-4 flex h-5 w-8 items-center justify-center rounded-full text-xs"
        key={outcome.id}
        step={step + 1}
        style={{ left: index === 0 ? "calc(25% - 3px)" : "calc(75% + 3px)" }}
      >
        {outcome.id}
      </Reveal>
    ))}
  </div>
);

const Outcome = ({
  outcome,
  step,
}: {
  readonly outcome: (typeof OUTCOMES)[number];
  readonly step: number;
}) => {
  const band = getScoreData(outcome.score);

  return (
    <Reveal
      className="bg-card shadow-custom flex flex-col rounded-xl p-3"
      step={step}
    >
      <span
        className={`inline-flex items-center gap-1.5 text-xs ${outcome.tone}`}
      >
        <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
        {outcome.label}
      </span>
      <div className="mt-3 flex flex-wrap items-end justify-between gap-2">
        <p className="text-[28px] leading-none tracking-[-0.03em] tabular-nums">
          {outcome.score}
          <span className="sr-only"> out of 100</span>
        </p>
        <code className="bg-muted text-muted-foreground inline-flex h-5 items-center rounded-full px-2 font-mono text-xs whitespace-nowrap">
          exit {outcome.code}
        </code>
      </div>
      <div
        aria-hidden="true"
        className="bg-foreground/8 mt-2.5 h-1 overflow-hidden rounded-full"
      >
        <div
          className="h-full rounded-full"
          style={{ backgroundColor: band.color, width: `${outcome.score}%` }}
        />
      </div>
    </Reveal>
  );
};

export const ArchitectureDiagram = () => {
  const { ref, state } = useFlowState();

  return (
    <figure
      className="@container w-full max-w-[440px]"
      data-flow={state}
      ref={ref}
    >
      <div className="flex flex-col items-center">
        <Reveal
          className="bg-card shadow-custom w-full max-w-[300px] rounded-xl p-3"
          step={0}
        >
          <p className="text-muted-foreground text-xs">Your project</p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            <code className="bg-background inline-flex h-6 items-center rounded-full px-2.5 font-mono text-xs">
              Dockerfile
            </code>
            <code className="bg-background inline-flex h-6 items-center rounded-full px-2.5 font-mono text-xs">
              compose.yaml
            </code>
          </div>
        </Reveal>

        <Connector step={1} />

        <Reveal
          className="bg-card shadow-custom w-full max-w-[300px] rounded-xl p-3"
          step={2}
        >
          <p className="text-sm">38 rules</p>
          <p className="text-muted-foreground mt-0.5 text-xs">
            Security, Performance, Best Practices, Compose, Image Size
          </p>
        </Reveal>

        <Connector step={3} />

        <Reveal
          className="bg-card shadow-border flex h-8 items-center rounded-full px-3.5 text-sm"
          step={4}
        >
          Any error-severity finding?
        </Reveal>

        <Connector step={5} />
        <Fork step={6} />

        <div className="grid w-full grid-cols-2 gap-3">
          {OUTCOMES.map((outcome, index) => (
            <Outcome key={outcome.id} outcome={outcome} step={8 + index} />
          ))}
        </div>
      </div>

      <figcaption className="text-muted-foreground mt-6 text-center text-xs text-balance">
        38 rules across five categories. Any error-severity finding fails the
        run; <code className="font-mono">--score</code> prints only the number.{" "}
        <Link
          className="hover:text-foreground underline decoration-1 underline-offset-[3px] transition-colors duration-150 ease-[var(--ease-out)]"
          data-track="architecture_scoring_docs_clicked"
          href="/docs/reference/scoring"
        >
          How scoring works <span aria-hidden="true">→</span>
        </Link>
      </figcaption>
    </figure>
  );
};
