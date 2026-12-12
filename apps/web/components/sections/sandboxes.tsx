import {
  AlertTriangle,
  Check,
  GitCommitHorizontal,
  Hammer,
  ScanSearch,
} from "lucide-react";
import Link from "next/link";

import { CopyButton } from "@/components/copy-button";

const KIT_COMMAND =
  "sbx run --kit docker.io/pungrumpy/docker-doctor-kit:latest claude";

const TrafficLights = () => (
  <div aria-hidden="true" className="flex items-center gap-1.5">
    <div className="bg-muted-foreground/25 size-2.5 shrink-0 rounded-full" />
    <div className="bg-muted-foreground/25 size-2.5 shrink-0 rounded-full" />
    <div className="bg-muted-foreground/25 size-2.5 shrink-0 rounded-full" />
  </div>
);

interface AgentStepProps {
  readonly icon: React.ReactNode;
  readonly label: string;
  readonly actions?: readonly { text: string; warn?: boolean }[];
}

const AgentStep = ({ icon, label, actions }: AgentStepProps) => (
  <div className="bg-background flex flex-col gap-1.5 rounded-lg px-2.5 py-2">
    <div className="text-foreground flex items-center gap-1.5">
      <span aria-hidden="true" className="[&_svg]:size-3 [&_svg]:min-w-3">
        {icon}
      </span>
      <span className="text-xs">{label}</span>
    </div>
    {actions && actions.length > 0 && (
      <ul className="flex list-none flex-col gap-1">
        {actions.map((action) => (
          <li
            className="text-muted-foreground flex min-w-0 items-center gap-1.5 font-mono text-xs"
            key={action.text}
          >
            {action.warn === true ? (
              <AlertTriangle
                aria-hidden="true"
                className="text-warning size-3 min-w-3"
              />
            ) : (
              <Check
                aria-hidden="true"
                className="text-success size-3 min-w-3"
              />
            )}
            <span className="min-w-0 truncate">{action.text}</span>
          </li>
        ))}
      </ul>
    )}
  </div>
);

export const Sandboxes = () => (
  <div className="@container flex w-full max-w-[680px] flex-col gap-3">
    <div className="relative lg:@lg:mb-10">
      <section
        aria-label="Sandbox demo"
        className="bg-card w-full overflow-hidden rounded-xl shadow-[var(--shadow-custom),0_24px_48px_-20px_rgb(0_0_0/30%)]"
      >
        <header className="flex h-9 w-full shrink-0 items-center gap-3.5 border-b px-3 select-none">
          <TrafficLights />
          <h3 className="text-muted-foreground truncate text-xs font-normal">
            <span className="hidden @sm:inline">Docker Sandbox — </span>microVM
          </h3>
        </header>

        <div className="space-y-3 p-4 font-mono text-xs leading-relaxed lg:@lg:flex lg:@lg:min-h-[440px] lg:@lg:flex-col">
          <div className="text-foreground flex items-center gap-2">
            <span className="text-muted-foreground select-none">$</span>
            <span className="min-w-0 truncate">{KIT_COMMAND}</span>
          </div>
          <div className="text-muted-foreground flex flex-col gap-1">
            <div className="flex items-center gap-2">
              <Check
                aria-hidden="true"
                className="text-success size-3.5 shrink-0"
              />
              <span>microVM started — private kernel and Docker daemon</span>
            </div>
            <div className="flex items-center gap-2">
              <Check
                aria-hidden="true"
                className="text-success size-3.5 shrink-0"
              />
              <span>@docker-doctor/cli installed (pinned)</span>
            </div>
            <div className="flex items-center gap-2">
              <Check
                aria-hidden="true"
                className="text-success size-3.5 shrink-0"
              />
              <span>agent skill → ~/.claude/skills/docker-doctor</span>
            </div>
            <div className="flex items-center gap-2">
              <Check
                aria-hidden="true"
                className="text-success size-3.5 shrink-0"
              />
              <span>agent memory: lint Docker changes before committing</span>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-x-2 pt-1 lg:@lg:mt-auto lg:@lg:justify-end lg:@lg:pl-56 lg:@lg:text-right">
            <span className="text-foreground inline-flex items-center gap-1.5">
              <Check aria-hidden="true" className="text-success size-3.5" />
              Committed clean:
            </span>
            <span className="text-muted-foreground">
              Dockerfile scored 100/100 before it left the sandbox
            </span>
          </div>
        </div>
      </section>

      <section
        aria-label="Agent conversation"
        className="bg-card absolute -bottom-8 -left-4 hidden w-52 overflow-hidden rounded-xl shadow-[var(--shadow-custom),0_24px_48px_-20px_rgb(0_0_0/35%)] lg:@lg:block"
      >
        <header className="flex h-9 w-full shrink-0 items-center gap-3.5 border-b px-3 select-none">
          <TrafficLights />
          <h3 className="text-muted-foreground text-xs font-normal">Agent</h3>
        </header>
        <div className="flex flex-col gap-2 p-3">
          <div className="bg-muted text-foreground ml-6 rounded-lg px-2.5 py-1.5 text-xs">
            Containerize this app
          </div>
          <AgentStep
            actions={[{ text: "Dockerfile" }]}
            icon={<Hammer aria-hidden="true" />}
            label="Write Dockerfile"
          />
          <AgentStep
            actions={[
              { text: "3 issues found", warn: true },
              { text: "pin-image-version → fixed" },
              { text: "no-root-user → fixed" },
            ]}
            icon={<ScanSearch aria-hidden="true" />}
            label="Run docker-doctor"
          />
          <AgentStep
            actions={[{ text: "0 issues · score 100/100" }]}
            icon={<GitCommitHorizontal aria-hidden="true" />}
            label="Commit"
          />
        </div>
      </section>
    </div>

    <div className="bg-card shadow-custom flex w-full items-start gap-3 rounded-xl py-1.5 pr-1.5 pl-4 font-mono text-[13px]/5">
      <span className="text-muted-foreground py-1.5 select-none">$</span>
      <pre className="min-w-0 flex-1 py-1.5 [overflow-wrap:anywhere] whitespace-normal select-all">
        <code className="text-foreground font-mono">{KIT_COMMAND}</code>
      </pre>
      <CopyButton
        className="bg-foreground/5 size-8 shrink-0 rounded-full shadow-none"
        aria-label="Copy sandbox kit command"
        data-track="sandbox_kit_command_copied"
        value={KIT_COMMAND}
      />
    </div>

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
