"use client";

import { ArrowLeft, ArrowRight } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

interface Edges {
  readonly atEnd: boolean;
  readonly atStart: boolean;
}

// Sub-pixel scroll offsets never land exactly on a panel edge.
const EDGE_SLACK = 1;

// The gallery sits at an end exactly when the first or last panel is fully in
// view. The root margin absorbs sub-pixel offsets so threshold 1 still fires.
const watchEdges = (
  el: HTMLElement,
  onChange: (update: (edges: Edges) => Edges) => void
): (() => void) => {
  const first = el.firstElementChild;
  const last = el.lastElementChild;

  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const visible = entry.isIntersecting && entry.intersectionRatio >= 1;

        if (entry.target === first) {
          onChange((edges) => ({ ...edges, atStart: visible }));
        }

        if (entry.target === last) {
          onChange((edges) => ({ ...edges, atEnd: visible }));
        }
      }
    },
    { root: el, rootMargin: "0px 2px", threshold: 1 }
  );

  if (first) {
    observer.observe(first);
  }

  if (last) {
    observer.observe(last);
  }

  return () => {
    observer.disconnect();
  };
};

const panelOffsets = (el: HTMLElement): number[] => {
  const offsets: number[] = [];

  for (const child of el.children) {
    if (child instanceof HTMLElement) {
      offsets.push(child.offsetLeft);
    }
  }

  return offsets;
};

const nextOffset = (el: HTMLElement, direction: 1 | -1): number => {
  const offsets = panelOffsets(el);

  if (direction === 1) {
    return (
      offsets.find((left) => left > el.scrollLeft + EDGE_SLACK) ??
      el.scrollWidth
    );
  }

  return offsets.findLast((left) => left < el.scrollLeft - EDGE_SLACK) ?? 0;
};

// The focus ring is 2px wide and 2px away from its control.
const FOCUS_RING = 4;

// Chrome does not scroll sideways to a focused control that is already partly
// in view, so a link on the edge of the next panel would stay cut off.
const showFocusedPanel = (el: HTMLElement): (() => void) => {
  const onFocusIn = ({ target }: FocusEvent) => {
    if (!(target instanceof HTMLElement && target.matches(":focus-visible"))) {
      return;
    }

    const view = el.getBoundingClientRect();
    const box = target.getBoundingClientRect();
    const panel = [...el.children].find((child) => child.contains(target));

    if (
      panel instanceof HTMLElement &&
      (box.left - FOCUS_RING < view.left || box.right + FOCUS_RING > view.right)
    ) {
      el.scrollTo({ left: panel.offsetLeft });
    }
  };

  el.addEventListener("focusin", onFocusIn);

  return () => {
    el.removeEventListener("focusin", onFocusIn);
  };
};

const ScrollButton = ({
  direction,
  disabled,
  onScroll,
}: {
  readonly direction: 1 | -1;
  readonly disabled: boolean;
  readonly onScroll: (direction: 1 | -1) => void;
}) => (
  <button
    aria-label={direction === 1 ? "Next panel" : "Previous panel"}
    className="bg-card text-foreground shadow-custom flex size-9 items-center justify-center rounded-full transition-[opacity,scale] duration-150 ease-[var(--ease-out)] active:scale-[0.97] disabled:opacity-40"
    disabled={disabled}
    onClick={() => {
      onScroll(direction);
    }}
    type="button"
  >
    {direction === 1 ? (
      <ArrowRight aria-hidden="true" className="size-4" />
    ) : (
      <ArrowLeft aria-hidden="true" className="size-4" />
    )}
  </button>
);

export const Gallery = ({ children }: { readonly children: ReactNode }) => {
  const scrollerRef = useRef<HTMLElement>(null);
  const [edges, setEdges] = useState<Edges>({ atEnd: false, atStart: true });

  useEffect(() => {
    const el = scrollerRef.current;

    return el ? watchEdges(el, setEdges) : undefined;
  }, []);

  useEffect(() => {
    const el = scrollerRef.current;

    return el ? showFocusedPanel(el) : undefined;
  }, []);

  const scrollByPanel = useCallback((direction: 1 | -1) => {
    const el = scrollerRef.current;

    if (!el) {
      return;
    }

    const reduceMotion = window.matchMedia(
      "(prefers-reduced-motion: reduce)"
    ).matches;

    el.scrollTo({
      behavior: reduceMotion ? "auto" : "smooth",
      left: nextOffset(el, direction),
    });
  }, []);

  return (
    <div className="relative h-[640px] min-w-0 lg:h-full">
      <section
        aria-label="Docker Doctor at work"
        className="no-scrollbar relative flex h-full snap-x snap-proximity gap-1.5 overflow-x-auto rounded-xl"
        ref={scrollerRef}
      >
        {children}
      </section>
      <div className="absolute right-3 bottom-3 hidden gap-1.5 pointer-fine:flex">
        <ScrollButton
          direction={-1}
          disabled={edges.atStart}
          onScroll={scrollByPanel}
        />
        <ScrollButton
          direction={1}
          disabled={edges.atEnd}
          onScroll={scrollByPanel}
        />
      </div>
    </div>
  );
};
