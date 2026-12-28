"use client";

import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

import { cn } from "@/lib/utils";

interface ScrollBoxProps {
  readonly children: ReactNode;
  readonly className?: string;
  readonly label: string;
}

// Not every browser puts a box that scrolls in the tab order. This one starts
// there, so that it works before the page hydrates. A box whose content fits
// then leaves it, because there is nothing to scroll.
export const ScrollBox = ({ children, className, label }: ScrollBoxProps) => {
  const boxRef = useRef<HTMLDivElement>(null);
  const [scrolls, setScrolls] = useState(true);

  useEffect(() => {
    const box = boxRef.current;

    const observer = new ResizeObserver(() => {
      setScrolls(box !== null && box.scrollWidth > box.clientWidth);
    });

    // The web font can widen the content and leave the box as it is.
    for (const element of [box, box?.firstElementChild]) {
      if (element) {
        observer.observe(element);
      }
    }

    return () => {
      observer.disconnect();
    };
  }, []);

  return (
    <div
      aria-label={scrolls ? label : undefined}
      className={cn(
        "focus-visible:outline-ring overflow-x-auto focus-visible:outline-2 focus-visible:-outline-offset-2",
        className
      )}
      ref={boxRef}
      role={scrolls ? "group" : undefined}
      tabIndex={scrolls ? 0 : undefined}
    >
      {children}
    </div>
  );
};
