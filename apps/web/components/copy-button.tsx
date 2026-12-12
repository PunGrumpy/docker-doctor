"use client";

import { trackError } from "@databuddy/sdk/react";
import { Check, Copy } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { ComponentProps } from "react";

import { cn } from "@/lib/utils";

const startResetTimer = (onReset: () => void): (() => void) => {
  const timer = setTimeout(onReset, 2000);

  return () => {
    clearTimeout(timer);
  };
};

export const useCopy = (value: string) => {
  const [copied, setCopied] = useState(false);

  const copy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch (error) {
      trackError(
        error instanceof Error ? error.message : "clipboard write failed",
        { error_type: "clipboard_copy" }
      );
    }
  }, [value]);

  useEffect(
    () =>
      copied
        ? startResetTimer(() => {
            setCopied(false);
          })
        : undefined,
    [copied]
  );

  return { copied, copy };
};

interface CopyButtonProps extends Omit<ComponentProps<"button">, "onClick"> {
  readonly value: string;
}

export const CopyButton = ({ value, className, ...props }: CopyButtonProps) => {
  const { copied, copy } = useCopy(value);

  return (
    <button
      type="button"
      onClick={() => {
        void copy();
      }}
      className={cn(
        "bg-foreground/5 text-muted-foreground hover:text-foreground focus-visible:ring-primary focus-visible:ring-offset-background relative flex size-8 cursor-pointer items-center justify-center rounded-full focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2",
        "transition-[opacity,scale,background-color,color] duration-150 ease-[var(--ease-out)] active:scale-[0.97]",
        // Hit area extended to 40x40px
        "after:absolute after:-inset-1 after:content-['']",
        className
      )}
      aria-label="Copy to clipboard"
      {...props}
    >
      <Copy
        aria-hidden="true"
        className={cn(
          "size-4 transition-[scale,opacity,filter] duration-200 ease-[var(--ease-out)] motion-reduce:transition-opacity",
          copied
            ? "scale-[0.25] opacity-0 blur-xs"
            : "blur-0 scale-100 opacity-100"
        )}
      />
      <Check
        aria-hidden="true"
        className={cn(
          "absolute inset-0 m-auto size-4 transition-[scale,opacity,filter] duration-200 ease-[var(--ease-out)] motion-reduce:transition-opacity",
          copied
            ? "blur-0 scale-100 opacity-100"
            : "scale-[0.25] opacity-0 blur-xs"
        )}
      />
      {/* Rendered even while empty so the live region exists before it fires. */}
      <output className="sr-only">{copied ? "Copied" : ""}</output>
    </button>
  );
};
