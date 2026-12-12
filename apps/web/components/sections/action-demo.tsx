import Link from "next/link";

import { Logo } from "@/components/logo";

export const ActionDemo = () => (
  <div className="bg-card text-foreground shadow-custom w-full max-w-[380px] rounded-xl p-4">
    <div className="flex items-center gap-2.5">
      <div className="bg-card shadow-custom flex size-9 shrink-0 items-center justify-center rounded-lg">
        <Logo aria-hidden="true" className="size-5" />
      </div>
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
        <span className="text-foreground text-sm">docker-doctor</span>
        <span className="bg-muted text-muted-foreground rounded-full px-2 text-xs">
          Bot
        </span>
        <span className="text-muted-foreground text-sm">
          reviewed 2 days ago
        </span>
      </div>
    </div>

    <div className="bg-background mt-4 overflow-hidden rounded-lg">
      <div className="text-muted-foreground px-3 py-2 text-sm">Dockerfile</div>
      <div className="pb-1.5 font-mono text-xs/7">
        <div className="flex gap-3 px-3">
          <span
            aria-hidden="true"
            className="text-muted-foreground select-none"
          >
            1
          </span>
          <span className="whitespace-nowrap">FROM node:latest</span>
        </div>
        <div className="bg-destructive/10 flex gap-3 px-3">
          <span
            aria-hidden="true"
            className="text-muted-foreground select-none"
          >
            2
          </span>
          <span className="whitespace-nowrap">ENV DB_PASSWORD=hunter2</span>
        </div>
      </div>
    </div>

    <div className="mt-4 flex flex-wrap items-center gap-x-1.5 gap-y-1">
      <span className="text-destructive text-sm">Docker Doctor</span>
      <span className="bg-muted text-muted-foreground rounded-full px-2 py-0.5 font-mono text-xs">
        no-secrets-in-env
      </span>
      <span className="text-destructive text-sm">(error)</span>
    </div>

    <p className="text-muted-foreground mt-2 text-sm/6">
      Fix -&gt; use Docker Secrets or runtime environment variables instead of
      baking credentials into the image.
    </p>

    <Link
      className="text-foreground relative mt-4 inline-block text-sm underline decoration-1 underline-offset-[3px] transition-opacity after:absolute after:-inset-x-4 after:-inset-y-3 hover:opacity-70"
      href="/docs/reference/rules"
    >
      See docs
    </Link>
  </div>
);
