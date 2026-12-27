"use client";

import Image from "next/image";
import Link from "next/link";
import { useState } from "react";

import type { LeaderboardEntry } from "@/lib/leaderboard";
import { getScoreData } from "@/lib/score";
import { cn } from "@/lib/utils";

const BAR_STAGGER_MS = 40;

// Rows past this one start with it. In a table of 500, the last bar would wait
// 20 seconds.
const LAST_STAGGERED_ROW = 20;

const plural = (count: number, noun: string): string =>
  `${count} ${noun}${count === 1 ? "" : "s"}`;

const formatFiles = (entry: LeaderboardEntry): string =>
  plural(entry.dockerfileCount + entry.composeFileCount, "Docker file");

const formatFilesDetail = (entry: LeaderboardEntry): string => {
  const parts: string[] = [];

  if (entry.dockerfileCount > 0) {
    parts.push(
      `${entry.dockerfileCount} Dockerfile${entry.dockerfileCount === 1 ? "" : "s"}`
    );
  }

  if (entry.composeFileCount > 0) {
    parts.push(
      `${entry.composeFileCount} compose file${entry.composeFileCount === 1 ? "" : "s"}`
    );
  }

  return parts.join(" · ");
};

const ownerOf = (entry: LeaderboardEntry): string =>
  new URL(entry.githubUrl).pathname.split("/")[1] ?? entry.slug;

interface RowProps {
  readonly entry: LeaderboardEntry;
  readonly index: number;
  readonly onActivate: (entry: LeaderboardEntry) => void;
  readonly onDeactivate: () => void;
  readonly rank: number;
  readonly tied: boolean;
}

const Row = ({
  entry,
  index,
  onActivate,
  onDeactivate,
  rank,
  tied,
}: RowProps) => {
  const scoreData = getScoreData(entry.score);

  return (
    <li className="border-b">
      <a
        className={cn(
          // The axis footer repeats these columns so the bars share one
          // 0-100 track. Below sm the bar and score drop to a second row.
          "grid grid-cols-[minmax(0,1fr)_2.5rem] items-center gap-x-3 gap-y-2.5 px-4 py-3 sm:grid-cols-[minmax(0,19rem)_minmax(0,1fr)_2.5rem] sm:gap-y-0",
          // The card clips a ring drawn outside the row.
          "focus-visible:ring-offset-0 focus-visible:ring-inset",
          "hover:bg-muted/40 active:bg-muted/70 transition-[background-color] duration-150 ease-[var(--ease-out)]"
        )}
        href={`${entry.githubUrl}/tree/${entry.commitSha}`}
        onBlur={onDeactivate}
        onFocus={() => {
          onActivate(entry);
        }}
        onMouseEnter={() => {
          onActivate(entry);
        }}
        onMouseLeave={onDeactivate}
        rel="noopener noreferrer"
        target="_blank"
      >
        <div className="col-span-2 col-start-1 row-start-1 flex min-w-0 items-center gap-2.5 sm:col-span-1">
          <span className="text-muted-foreground shrink-0 text-[13px] tabular-nums">
            <span
              aria-hidden="true"
              className="inline-block min-w-5 text-right"
            >
              {rank}
            </span>
            <span aria-hidden="true" className="inline-block w-2 text-left">
              {tied ? "=" : ""}
            </span>
            <span className="sr-only">
              {tied ? `Rank ${rank}, tied` : `Rank ${rank}`}
            </span>
          </span>
          <Image
            alt=""
            className="shrink-0 rounded-[4px]"
            height={20}
            src={`https://github.com/${ownerOf(entry)}.png`}
            width={20}
          />
          <span className="min-w-0">
            <span className="text-foreground block text-sm">{entry.name}</span>
            <span className="text-muted-foreground mt-0.5 block text-xs tabular-nums">
              {formatFiles(entry)}
              <span className="sr-only"> ({formatFilesDetail(entry)})</span>
              {" · "}
              <span className={cn(entry.errorCount > 0 && "text-destructive")}>
                {plural(entry.errorCount, "error")}
              </span>
              {" · "}
              {plural(entry.warningCount, "warning")}
            </span>
          </span>
        </div>

        <div
          aria-hidden="true"
          className="bg-foreground/8 col-start-1 row-start-2 h-1 w-full overflow-hidden rounded-full sm:col-start-2 sm:row-start-1"
        >
          <div
            className="bar-grow h-full rounded-full"
            style={{
              animationDelay: `${Math.min(index, LAST_STAGGERED_ROW) * BAR_STAGGER_MS}ms`,
              backgroundColor: scoreData.color,
              width: `${entry.score}%`,
            }}
          />
        </div>

        <span className="text-foreground col-start-2 row-start-2 text-right text-sm tabular-nums sm:col-start-3 sm:row-start-1">
          {entry.score}
          <span className="sr-only"> out of 100</span>
        </span>
      </a>
    </li>
  );
};

interface AxisProps {
  readonly active: LeaderboardEntry | null;
  readonly visible: boolean;
}

const Axis = ({ active, visible }: AxisProps) => (
  <div
    aria-hidden="true"
    className="grid w-full grid-cols-[minmax(0,1fr)_2.5rem] items-center gap-x-3 px-4 pt-2 pb-1.5 sm:grid-cols-[minmax(0,19rem)_minmax(0,1fr)_2.5rem]"
  >
    <span className="hidden sm:block" />
    <div className="text-muted-foreground relative col-start-1 h-5 text-xs tabular-nums select-none sm:col-start-2">
      <span className="absolute left-0">0</span>
      <span className="absolute left-1/2 -translate-x-1/2">50</span>
      <span className="absolute right-0">100</span>
      {/* floating value that tracks the hovered/focused row's bar */}
      <span
        className="bg-card text-foreground absolute -translate-x-1/2 px-1 whitespace-nowrap transition-[left,opacity] duration-150 ease-[var(--ease-out)]"
        style={{
          left: `${active?.score ?? 0}%`,
          opacity: visible ? 1 : 0,
        }}
      >
        {active?.score}
      </span>
    </div>
    <span />
  </div>
);

interface LeaderboardProps {
  readonly doctorVersion: string;
  readonly entries: LeaderboardEntry[];
  readonly generatedAt: string;
}

export const Leaderboard = ({
  doctorVersion,
  entries,
  generatedAt,
}: LeaderboardProps) => {
  const [active, setActive] = useState<LeaderboardEntry | null>(null);
  const [visible, setVisible] = useState(false);

  if (entries.length === 0) {
    return (
      <p className="text-muted-foreground mt-8 text-sm">
        No projects scanned yet.
      </p>
    );
  }

  const activate = (entry: LeaderboardEntry) => {
    setActive(entry);
    setVisible(true);
  };

  // Keep the last entry so the label fades out in place instead of
  // snapping to 0 while it disappears.
  const deactivate = () => {
    setVisible(false);
  };

  return (
    <section className="mt-8 max-w-[600px]">
      <div className="bg-card shadow-custom overflow-hidden rounded-xl">
        {/* w-full + list resets: globals.css styles every ul/ol for
            prose content (flex, gap, pl-5, markers) */}
        <ol className="w-full list-none gap-0 pl-0">
          {entries.map((entry, index) => (
            <Row
              entry={entry}
              index={index}
              key={entry.slug}
              onActivate={activate}
              onDeactivate={deactivate}
              // Competition ranking: tied scores share the first index.
              rank={entries.findIndex((e) => e.score === entry.score) + 1}
              tied={entries.filter((e) => e.score === entry.score).length > 1}
            />
          ))}
        </ol>
        <Axis active={active} visible={visible} />
      </div>

      <p className="text-muted-foreground mt-4 text-xs leading-relaxed">
        Lint scores from the Docker Doctor CLI v{doctorVersion} on{" "}
        {generatedAt.slice(0, 10)}. They are not a vulnerability audit. Each
        score averages the findings over the Dockerfiles and Compose files the
        CLI analyzed, so read it next to the error and warning counts.{" "}
        <Link
          className="text-foreground decoration-foreground/25 hover:decoration-foreground underline underline-offset-[3px] transition-[text-decoration-color] duration-150"
          data-track="leaderboard_scoring_docs_clicked"
          href="/docs/reference/scoring"
        >
          How scoring works <span aria-hidden="true">→</span>
        </Link>
      </p>
    </section>
  );
};
