import { CircleX } from "lucide-react";
import Link from "next/link";

import { getScoreData } from "@/lib/score";

// What the CLI reports for the two lines below: score 75, one error (the
// secret) and two warnings.
const SCORE = 75;

const DOCKERFILE = [
  { flagged: false, text: "FROM node:latest" },
  { flagged: true, text: "ENV DB_PASSWORD=hunter2" },
];

export const ActionDemo = () => {
  const band = getScoreData(SCORE);

  return (
    <div className="bg-card text-foreground shadow-custom w-full max-w-[360px] rounded-xl">
      <div className="p-4">
        <div className="flex items-center gap-2 text-sm">
          <CircleX aria-hidden="true" className="text-destructive size-4" />
          <span>Docker Doctor</span>
          <span className="text-destructive ml-auto text-xs">
            1 error found
          </span>
        </div>

        <div className="mt-5 flex items-end justify-between gap-3">
          <p className="text-[40px] leading-none tracking-[-0.03em] tabular-nums">
            {SCORE}
            <span className="sr-only"> out of 100</span>
          </p>
          <span className="bg-muted text-muted-foreground inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 text-xs">
            <span
              aria-hidden="true"
              className="size-1.5 rounded-full"
              style={{ backgroundColor: band.color }}
            />
            {band.label}
          </span>
        </div>
        <div
          aria-hidden="true"
          className="bg-foreground/8 mt-3 h-1 overflow-hidden rounded-full"
        >
          <div
            className="h-full rounded-full"
            style={{ backgroundColor: band.color, width: `${SCORE}%` }}
          />
        </div>
        <div className="mt-3 flex gap-1.5 text-xs tabular-nums">
          <span className="bg-muted text-destructive inline-flex h-6 items-center rounded-full px-2.5">
            1 error
          </span>
          <span className="bg-muted text-warning inline-flex h-6 items-center rounded-full px-2.5">
            2 warnings
          </span>
        </div>
      </div>

      <div className="border-t p-4">
        <div className="bg-background overflow-hidden rounded-lg pb-1.5">
          <p className="text-muted-foreground px-3 py-2 text-xs">Dockerfile</p>
          <ol className="list-none gap-0 p-0 font-mono text-xs/7">
            {DOCKERFILE.map((line, index) => (
              <li
                className={
                  line.flagged
                    ? "bg-destructive/10 text-foreground flex gap-3 px-3 shadow-[inset_2px_0_0_var(--color-destructive)]"
                    : "text-foreground flex gap-3 px-3"
                }
                key={line.text}
              >
                <span
                  aria-hidden="true"
                  className={
                    line.flagged
                      ? "text-foreground select-none"
                      : "text-muted-foreground select-none"
                  }
                >
                  {index + 1}
                </span>
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  {line.text}
                </span>
              </li>
            ))}
          </ol>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2 text-xs">
          <span className="text-destructive inline-flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className="bg-destructive size-1.5 rounded-full"
            />
            Error
          </span>
          <span className="bg-muted text-muted-foreground inline-flex h-6 items-center rounded-full px-2.5 font-mono">
            no-secrets-in-env
          </span>
        </div>
        <p className="mt-2.5 text-sm/6">
          Use Docker Secrets or runtime environment variables instead of baking
          credentials into the image.
        </p>
        <Link
          className="text-muted-foreground hover:text-foreground relative mt-3 inline-block text-sm underline decoration-1 underline-offset-[3px] transition-colors duration-150 ease-[var(--ease-out)] after:absolute after:-inset-x-4 after:-inset-y-3"
          href="/docs/reference/rules"
        >
          See docs
        </Link>
      </div>
    </div>
  );
};
