import packageJson from "@docker-doctor/docker-doctor/package.json";
import {
  Bot,
  Box,
  CirclePlay,
  GitCommitHorizontal,
  SquareTerminal,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import Link from "next/link";

import { InstallPill } from "@/components/home/install-pill";
import { Logo } from "@/components/logo";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";

const NAV_LINKS = [
  { destination: "docs", href: "/docs", label: "Docs" },
  { destination: "leaderboard", href: "/leaderboard", label: "Leaderboard" },
  { destination: "changelog", href: "/changelog", label: "Changelog" },
] as const;

const RUNTIMES: readonly {
  readonly href: string;
  readonly icon: LucideIcon;
  readonly label: string;
}[] = [
  { href: "/docs/reference/cli", icon: SquareTerminal, label: "CLI" },
  {
    href: "/docs/guides/github-actions",
    icon: CirclePlay,
    label: "GitHub Actions",
  },
  {
    href: "/docs/guides/docker-sandboxes",
    icon: Box,
    label: "Docker Sandboxes",
  },
  { href: "/docs/guides/coding-agents", icon: Bot, label: "Coding agents" },
  {
    href: "/docs/guides/ci-and-git-hooks",
    icon: GitCommitHorizontal,
    label: "CI and git hooks",
  },
];

export const InfoPanel = () => (
  <section className="bg-background flex min-w-0 flex-col rounded-xl px-6 pt-6 pb-7 lg:overflow-y-auto lg:pt-7 lg:pr-7 lg:pb-9 lg:pl-[60px]">
    <nav
      aria-label="Site"
      className="text-muted-foreground flex flex-wrap gap-x-4 gap-y-3 text-sm whitespace-nowrap lg:-ml-7"
    >
      {NAV_LINKS.map((link) => (
        <Link
          className="hover:text-foreground relative py-1 transition-colors duration-150 after:absolute after:-inset-x-2 after:-inset-y-1.5"
          data-destination={link.destination}
          data-track="nav_clicked"
          href={link.href}
          key={link.destination}
        >
          {link.label}
        </Link>
      ))}
      <a
        className="hover:text-foreground relative py-1 transition-colors duration-150 after:absolute after:-inset-x-2 after:-inset-y-1.5"
        data-track="github_clicked"
        href="https://github.com/PunGrumpy/docker-doctor"
        rel="noopener noreferrer"
        target="_blank"
      >
        GitHub
      </a>
    </nav>

    <div className="mt-14 lg:mt-auto lg:pt-10">
      <Logo aria-hidden="true" className="mb-[38px] size-[60px]" />
      <h1 className="text-[34px] leading-[1.06] font-normal tracking-[-0.03em]">
        Docker Doctor.
        <span className="text-muted-foreground block">
          A second opinion for your Dockerfiles.
        </span>
      </h1>

      <div className="mt-[30px] mb-[34px] flex flex-wrap gap-2">
        <InstallPill />
        <Link
          className="text-muted-foreground hover:text-foreground bg-foreground/5 inline-flex h-[42px] items-center rounded-full px-3.5 text-base tracking-[-0.01em] transition-[color,scale] duration-150 ease-[var(--ease-out)] select-none active:scale-[0.97] sm:px-4"
          data-destination="docs"
          data-track="nav_clicked"
          href="/docs"
        >
          Docs
        </Link>
      </div>

      <TooltipProvider delay={300}>
        <nav
          aria-label="Where Docker Doctor runs"
          className="text-muted-foreground -mx-1.5 flex items-center gap-2"
        >
          {RUNTIMES.map(({ href, icon: Icon, label }) => (
            <Tooltip key={href}>
              <TooltipTrigger
                render={
                  <Link
                    aria-label={label}
                    className="hover:text-foreground relative rounded-md p-1.5 transition-colors duration-150 after:absolute after:-inset-1"
                    href={href}
                  />
                }
              >
                <Icon aria-hidden="true" className="size-5" strokeWidth={1.5} />
              </TooltipTrigger>
              <TooltipContent>{label}</TooltipContent>
            </Tooltip>
          ))}
        </nav>
      </TooltipProvider>

      <div className="text-muted-foreground mt-8 space-y-1.5 text-xs">
        <p>
          <span className="tabular-nums">v{packageJson.version}</span>
          {" · Created by "}
          <a
            className="hover:text-foreground transition-colors duration-150"
            href="https://www.pungrumpy.com"
            rel="noopener noreferrer"
            target="_blank"
          >
            Noppakorn Kaewsalabnil
          </a>
        </p>
        <p>
          Docker Doctor is an independent open source project. It is not
          affiliated with or endorsed by Docker, Inc. Docker is a trademark of
          Docker, Inc.
        </p>
      </div>
    </div>
  </section>
);
