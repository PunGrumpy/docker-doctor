"use client";

import { trackError } from "@databuddy/sdk/react";
import type { ReactNode } from "react";
import { useCallback, useSyncExternalStore } from "react";
import { toast } from "sonner";

import { Toaster } from "@/components/ui/sonner";
import { getScoreData } from "@/lib/score";
import { hasText } from "@/lib/text";
import { cn, pluralize } from "@/lib/utils";

interface CardProps {
  score: number;
  warnings: number;
  errors: number;
}

interface ShareButtonProps {
  children: ReactNode;
  channel: string;
  href?: string;
  onClick?: () => void;
  score: number;
}

// window.location.origin is fixed for the lifetime of the page, so the
// store never notifies; the server snapshot ("") keeps SSR and hydration
// consistent without an effect-driven setState.
const subscribeToNothing = () => () => {
  // nothing to unsubscribe
};

const useOrigin = () =>
  useSyncExternalStore(
    subscribeToNothing,
    () => window.location.origin,
    () => ""
  );

const ShareButton = ({
  channel,
  href,
  onClick,
  score,
  children,
}: ShareButtonProps) => {
  if (hasText(href)) {
    return (
      <a
        data-channel={channel}
        data-score={score}
        data-track="share_clicked"
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className={cn(
          "bg-foreground/5 text-muted-foreground hover:text-foreground flex h-10 w-full items-center justify-center rounded-full text-sm sm:w-auto sm:flex-1",
          "transition-[color,scale] duration-150 ease-[var(--ease-out)] active:scale-[0.97]"
        )}
      >
        {children}
      </a>
    );
  }

  return (
    <button
      data-channel={channel}
      data-score={score}
      data-track="share_clicked"
      type="button"
      onClick={onClick}
      className={cn(
        "bg-foreground/5 text-muted-foreground hover:text-foreground flex h-10 w-full items-center justify-center rounded-full text-sm sm:w-auto sm:flex-1",
        "transition-[color,scale] duration-150 ease-[var(--ease-out)] active:scale-[0.97]"
      )}
    >
      {children}
    </button>
  );
};

export const Card = ({ score, warnings, errors }: CardProps) => {
  const { color, label } = getScoreData(score);

  const origin = useOrigin();

  const params = new URLSearchParams({
    e: String(errors),
    s: String(score),
    w: String(warnings),
  }).toString();

  const shareUrl = `${origin}/share?${params}`;

  const twitterUrl = `https://twitter.com/intent/tweet?${new URLSearchParams({
    text: `My Docker setup scored ${score}/100 (${label}) on Docker Doctor. Run it on yours:`,
    url: shareUrl,
  }).toString()}`;

  const linkedinUrl = `https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(shareUrl)}`;

  const handleCopyBadge = useCallback(async () => {
    const badgeUrl = shareUrl.replace("/share?", "/share/badge?");
    const badge = `[![Docker Doctor](${badgeUrl})](${shareUrl})`;

    try {
      await navigator.clipboard.writeText(badge);
      toast.success("Badge copied");
    } catch (error) {
      toast.error(
        "Unable to copy. Check your browser's clipboard permissions and try again."
      );
      trackError(
        error instanceof Error ? error.message : "clipboard write failed",
        { error_type: "clipboard_badge_copy" }
      );
    }
  }, [shareUrl]);

  return (
    <div className="bg-card shadow-custom flex flex-col overflow-hidden rounded-xl">
      <Toaster />
      <div className="flex w-full flex-col items-center px-6 pt-10 pb-8 text-center">
        <span className="bg-muted text-muted-foreground inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 text-[13px]">
          <span
            aria-hidden="true"
            className="size-1.5 shrink-0 rounded-full"
            style={{ backgroundColor: color }}
          />
          {label}
        </span>
        <h2 className="mt-2.5 text-[22px] leading-snug tracking-[-0.015em] text-balance">
          My Infrastructure Setup
        </h2>

        <p className="text-foreground mt-6 text-[56px] leading-none tracking-[-0.03em] tabular-nums">
          {score}
          <span className="sr-only"> out of 100</span>
        </p>
        <div
          aria-hidden="true"
          className="bg-foreground/8 mt-4 h-1 w-40 overflow-hidden rounded-full"
        >
          <div
            className="h-full rounded-full"
            style={{ backgroundColor: color, width: `${score}%` }}
          />
        </div>

        <div className="mt-6 flex flex-wrap justify-center gap-1.5 text-[13px] tabular-nums">
          <span
            className={cn(
              "bg-muted inline-flex h-6 items-center rounded-full px-2.5",
              errors > 0 ? "text-destructive" : "text-muted-foreground"
            )}
          >
            {pluralize(errors, "error")}
          </span>
          <span
            className={cn(
              "bg-muted inline-flex h-6 items-center rounded-full px-2.5",
              warnings > 0 ? "text-warning" : "text-muted-foreground"
            )}
          >
            {pluralize(warnings, "warning")}
          </span>
        </div>
      </div>

      <div className="flex w-full flex-col items-stretch gap-2 border-t p-3 sm:flex-row sm:items-center">
        <ShareButton channel="x" href={twitterUrl} score={score}>
          Share on X
        </ShareButton>
        <ShareButton channel="linkedin" href={linkedinUrl} score={score}>
          Share on LinkedIn
        </ShareButton>
        <ShareButton
          channel="badge"
          onClick={() => {
            void handleCopyBadge();
          }}
          score={score}
        >
          Copy GitHub badge
        </ShareButton>
      </div>
    </div>
  );
};
