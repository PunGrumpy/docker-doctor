import Link from "next/link";

import { Logo } from "@/components/logo";

export const ActionDemo = () => (
  <div className="bg-page text-foreground w-full max-w-[380px] rounded-xl p-4 shadow-[0_24px_48px_-20px_rgb(0_0_0/50%)]">
    <div className="flex items-center gap-2.5">
      <div className="bg-card shadow-custom flex size-9 shrink-0 items-center justify-center rounded-[10px]">
        <Logo aria-hidden="true" className="size-5" />
      </div>
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
        <span className="text-foreground text-sm font-medium">
          docker-doctor
        </span>
        <span className="bg-muted text-muted-foreground rounded-full px-2 text-xs font-medium">
          Bot
        </span>
        <span className="text-muted-foreground text-sm">
          reviewed 2 days ago
        </span>
      </div>
    </div>

    <div className="bg-background shadow-border mt-4 overflow-hidden rounded-[11px]">
      <div className="text-muted-foreground px-3 py-2 text-sm font-medium">
        Dockerfile
      </div>
      <div className="font-mono text-[13px]/7">
        <div className="bg-muted/40 flex gap-3 overflow-x-auto px-3">
          <span
            aria-hidden="true"
            className="text-muted-foreground/60 select-none"
          >
            1
          </span>
          <span className="whitespace-nowrap">
            <span className="text-[#d73a49] dark:text-[#f97583]">FROM</span>{" "}
            <span className="text-[#24292e] dark:text-[#e1e4e8]">
              node:latest
            </span>
          </span>
        </div>
        <div className="flex gap-3 overflow-x-auto bg-red-500/10 px-3">
          <span
            aria-hidden="true"
            className="text-muted-foreground/60 select-none"
          >
            2
          </span>
          <span className="whitespace-nowrap">
            <span className="text-[#d73a49] dark:text-[#f97583]">ENV</span>{" "}
            <span className="text-[#24292e] dark:text-[#e1e4e8]">
              DB_PASSWORD=hunter2
            </span>
          </span>
        </div>
      </div>
    </div>

    <div className="mt-4 flex flex-wrap items-center gap-x-1.5 gap-y-1">
      <span className="text-sm font-medium text-red-600 dark:text-red-400">
        Docker Doctor
      </span>
      <span className="bg-muted text-foreground rounded-[5px] px-2 py-0.5 font-mono text-[13px] font-medium">
        no-secrets-in-env
      </span>
      <span className="text-sm font-medium text-red-600 dark:text-red-400">
        (error)
      </span>
    </div>

    <p className="text-muted-foreground mt-2 text-sm/6">
      Fix -&gt; use Docker Secrets or runtime environment variables instead of
      baking credentials into the image.
    </p>

    <Link
      className="text-foreground relative mt-4 inline-block text-sm underline decoration-1 transition-opacity [text-underline-position:from-font] after:absolute after:-inset-x-4 after:-inset-y-3 hover:opacity-70"
      href="/docs/reference/rules"
    >
      See docs
    </Link>
  </div>
);
