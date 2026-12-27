"use client";

import { Check, Copy } from "lucide-react";

import { useCopy } from "@/components/copy-button";
import { cn } from "@/lib/utils";

const INSTALL_COMMAND = "npx @docker-doctor/cli@latest";

export const InstallPill = () => {
  const { copied, copy } = useCopy(INSTALL_COMMAND);

  return (
    <button
      aria-label={`Copy the install command, ${INSTALL_COMMAND}`}
      className="bg-foreground text-background inline-flex h-[42px] items-center gap-2 rounded-full px-3.5 text-base tracking-[-0.01em] whitespace-nowrap transition-transform duration-[140ms] ease-[var(--ease-out)] select-none active:scale-[0.97] sm:px-4"
      data-track="install_command_copied"
      onClick={() => {
        void copy();
      }}
      type="button"
    >
      <span aria-hidden="true" className="grid *:col-start-1 *:row-start-1">
        <Copy
          className={cn(
            "size-4 transition-[opacity,filter,scale] duration-[180ms] ease-[var(--ease-out)]",
            copied && "scale-90 opacity-0 blur-[2px]"
          )}
        />
        <Check
          className={cn(
            "size-4 transition-[opacity,filter,scale] duration-[180ms] ease-[var(--ease-out)]",
            !copied && "scale-90 opacity-0 blur-[2px]"
          )}
        />
      </span>
      npx @docker-doctor/cli
      {/* Rendered even while empty so the live region exists before it fires. */}
      <output className="sr-only">{copied ? "Copied" : ""}</output>
    </button>
  );
};
