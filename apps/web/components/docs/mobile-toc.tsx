"use client";

import { AnchorProvider } from "fumadocs-core/toc";
import type { TableOfContents } from "fumadocs-core/toc";
import { ChevronDown } from "lucide-react";
import { useEffect, useRef } from "react";
import type { RefObject } from "react";

import { TocLink } from "@/components/docs/toc";

const closeLikePopover = (
  details: HTMLDetailsElement,
  summaryRef: RefObject<HTMLElement | null>
): (() => void) => {
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape" && details.open) {
      details.open = false;
      summaryRef.current?.focus();
    }
  };

  const onPointerDown = ({ target }: PointerEvent) => {
    if (target instanceof Node && !details.contains(target)) {
      details.open = false;
    }
  };

  details.addEventListener("keydown", onKeyDown);
  document.addEventListener("pointerdown", onPointerDown);

  return () => {
    document.removeEventListener("pointerdown", onPointerDown);
    details.removeEventListener("keydown", onKeyDown);
  };
};

interface DocsMobileTocProps {
  readonly toc: TableOfContents;
}

export const DocsMobileToc = ({ toc }: DocsMobileTocProps) => {
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const summaryRef = useRef<HTMLElement>(null);

  // The panel overlays content like a popover; native <details>
  // closes on neither Escape nor a press outside it, so add both here.
  useEffect(() => {
    const details = detailsRef.current;

    return details ? closeLikePopover(details, summaryRef) : undefined;
  }, []);

  if (toc.length === 0) {
    return null;
  }

  const close = () => {
    if (detailsRef.current) {
      detailsRef.current.open = false;
    }
  };

  return (
    <details
      className="group bg-card shadow-custom sticky top-16 z-20 mt-6 mb-8 rounded-xl lg:top-4 xl:hidden"
      ref={detailsRef}
    >
      <summary
        className="flex h-11 cursor-pointer list-none items-center justify-between px-4 text-sm [&::-webkit-details-marker]:hidden"
        ref={summaryRef}
      >
        On this page
        <ChevronDown
          aria-hidden="true"
          className="text-muted-foreground size-4 transition-transform duration-200 ease-[var(--ease-out)] group-open:rotate-180"
        />
      </summary>
      <div className="animate-in bg-card shadow-custom animation-duration-200 fade-in slide-in-from-top-1 absolute inset-x-0 top-full mt-2 max-h-[60vh] overflow-y-auto overscroll-contain rounded-xl p-2 [--tw-ease:var(--ease-out)]">
        <AnchorProvider toc={toc}>
          <nav aria-label="On this page" className="flex flex-col">
            {toc.map((item) => (
              <TocLink
                className="text-muted-foreground hover:bg-muted/50 hover:text-foreground data-[active=true]:text-foreground rounded-lg py-1.5 text-sm"
                item={item}
                key={item.url}
                onClick={close}
                style={{
                  paddingInlineEnd: "0.5rem",
                  paddingInlineStart: `${0.5 + Math.max(0, item.depth - 2) * 0.75}rem`,
                }}
              />
            ))}
          </nav>
        </AnchorProvider>
      </div>
    </details>
  );
};
