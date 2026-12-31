import { Check } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";

import { CopyButton } from "@/components/copy-button";
import { getScoreData } from "@/lib/score";

const KIT_COMMAND =
  "sbx run --kit docker.io/pungrumpy/docker-doctor-kit:0.2.8 claude";

const CLEAN_SCORE = 100;

interface Step {
  readonly detail: ReactNode;
  // Below lg the gallery is a fixed 640px tall, so the panel shows labels
  // only, except where the detail is the point.
  readonly detailWhenNarrow?: true;
  readonly id: string;
  readonly label: ReactNode;
}

const KIT_STEPS: readonly Step[] = [
  {
    detail: <code className="font-mono">@docker-doctor/cli</code>,
    id: "cli",
    label: "The CLI, pinned",
  },
  {
    detail: <code className="font-mono">~/.claude/skills/docker-doctor</code>,
    id: "skill",
    label: "The agent skill",
  },
  {
    detail: "Lint Docker changes before committing",
    id: "memory",
    label: "The agent memory",
  },
];

const AGENT_STEPS: readonly Step[] = [
  {
    detail: "Containerize this app",
    id: "write",
    label: "Writes a Dockerfile",
  },
  {
    detail: "3 issues found",
    id: "scan",
    label: (
      <>
        Runs <code className="font-mono">docker-doctor . --verbose</code>
      </>
    ),
  },
  {
    detail: (
      <>
        <code className="font-mono whitespace-nowrap">pin-image-version</code>,{" "}
        <code className="font-mono whitespace-nowrap">no-root-user</code> and
        one more
      </>
    ),
    detailWhenNarrow: true,
    id: "fix",
    label: "Fixes what it finds",
  },
];

export const Sandboxes = () => {
  const band = getScoreData(CLEAN_SCORE);

  return (
    <div className="@container flex w-full max-w-[640px] flex-col gap-3">
      <div className="bg-card shadow-custom flex items-start gap-2 rounded-xl py-1.5 pr-1.5 pl-3 text-xs/5 @md:gap-3 @md:pl-4 @md:text-[13px]/5">
        <span
          aria-hidden="true"
          className="text-muted-foreground py-1.5 font-mono select-none"
        >
          $
        </span>
        <p className="min-w-0 flex-1 py-1.5 select-all">
          <code className="text-foreground font-mono [overflow-wrap:anywhere]">
            {KIT_COMMAND}
          </code>
        </p>
        <CopyButton
          aria-label="Copy sandbox kit command"
          className="shrink-0"
          data-track="sandbox_kit_command_copied"
          value={KIT_COMMAND}
        />
      </div>

      <section
        aria-label="What happens in the sandbox"
        className="bg-card shadow-custom rounded-xl p-4 @md:p-5"
      >
        <div className="grid gap-3 @md:gap-4 @lg:grid-cols-2 @lg:gap-6">
          <div>
            <h3 className="text-muted-foreground text-xs font-normal">
              Inside the microVM, the kit adds
            </h3>
            <ul className="mt-3 list-none gap-2 p-0 @md:gap-3">
              {KIT_STEPS.map((step) => (
                <li className="flex gap-2.5" key={step.id}>
                  <Check
                    aria-hidden="true"
                    className="text-success mt-0.5 size-4 shrink-0"
                  />
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <span className="text-foreground text-sm">
                      {step.label}
                    </span>
                    <span className="text-muted-foreground hidden text-xs [overflow-wrap:anywhere] lg:block">
                      {step.detail}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          </div>

          <div className="border-t pt-3 @md:pt-4 @lg:border-t-0 @lg:border-l @lg:pt-0 @lg:pl-6">
            <h3 className="text-muted-foreground text-xs font-normal">
              Then the agent
            </h3>
            <ol className="mt-3 list-none gap-2.5 p-0 @md:gap-3">
              {AGENT_STEPS.map((step) => (
                <li className="flex gap-2.5" key={step.id}>
                  <span
                    aria-hidden="true"
                    className="flex h-5 w-4 shrink-0 items-center justify-center"
                  >
                    <span className="bg-muted-foreground size-1.5 rounded-full" />
                  </span>
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <span className="text-foreground text-sm">
                      {step.label}
                    </span>
                    <span
                      className={
                        step.detailWhenNarrow
                          ? "text-muted-foreground text-xs"
                          : "text-muted-foreground hidden text-xs lg:block"
                      }
                    >
                      {step.detail}
                    </span>
                  </div>
                </li>
              ))}
            </ol>
          </div>
        </div>

        <div className="bg-background mt-3 rounded-lg p-3 @md:mt-5">
          <div className="flex items-end justify-between gap-3">
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-sm">Clean commit</span>
              <span className="text-muted-foreground text-xs">
                Before it leaves the sandbox
              </span>
            </div>
            <p className="text-[32px] leading-none tracking-[-0.03em] tabular-nums">
              {CLEAN_SCORE}
              <span className="sr-only"> out of 100</span>
            </p>
          </div>
          <div
            aria-hidden="true"
            className="bg-foreground/8 mt-3 h-1 overflow-hidden rounded-full"
          >
            <div
              className="h-full rounded-full"
              style={{
                backgroundColor: band.color,
                width: `${CLEAN_SCORE}%`,
              }}
            />
          </div>
        </div>
      </section>

      <p className="text-muted-foreground text-xs">
        <Link
          className="hover:text-foreground underline decoration-1 underline-offset-[3px] transition-colors duration-150 ease-[var(--ease-out)]"
          data-track="sandbox_guide_clicked"
          href="/docs/guides/docker-sandboxes"
        >
          Read the Docker Sandboxes guide <span aria-hidden="true">→</span>
        </Link>
      </p>
    </div>
  );
};
