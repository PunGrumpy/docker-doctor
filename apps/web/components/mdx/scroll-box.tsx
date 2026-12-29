"use client";

import { useEffect, useRef, useState } from "react";
import type { FocusEvent, ReactNode } from "react";

import { needsTabStop } from "@/components/mdx/tab-stop";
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
  const [isTabStop, setIsTabStop] = useState(true);

  useEffect(() => {
    const box = boxRef.current;

    const observer = new ResizeObserver(() => {
      setIsTabStop(box !== null && needsTabStop(box));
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

  const handleFocusChange = (event: FocusEvent<HTMLDivElement>) => {
    setIsTabStop(needsTabStop(event.currentTarget));
  };

  return (
    <div
      aria-label={isTabStop ? label : undefined}
      className={cn(
        "focus-visible:outline-ring overflow-x-auto focus-visible:outline-2 focus-visible:-outline-offset-2",
        className
      )}
      onBlur={handleFocusChange}
      onFocus={handleFocusChange}
      ref={boxRef}
      role={isTabStop ? "group" : undefined}
      tabIndex={isTabStop ? 0 : undefined}
    >
      {children}
    </div>
  );
};
