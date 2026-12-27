"use client";

import {
  AnchorProvider,
  ScrollProvider,
  TOCItem,
  useActiveAnchor,
} from "fumadocs-core/toc";
import type { TableOfContents, TOCItemType } from "fumadocs-core/toc";
import type { ComponentProps, RefObject } from "react";
import { useEffect, useRef, useState } from "react";

import { hasText } from "@/lib/text";

interface DocsTocProps {
  readonly toc: TableOfContents;
}

// Mirrors TOCItem's `data-active` (invisible to assistive tech) as
// `aria-current`. Must render inside an `AnchorProvider`.
export const TocLink = ({
  item,
  ...props
}: Omit<ComponentProps<typeof TOCItem>, "href"> & {
  readonly item: TOCItemType;
}) => {
  const active = useActiveAnchor();

  return (
    <TOCItem
      aria-current={item.url.slice(1) === active ? "location" : undefined}
      href={item.url}
      {...props}
    >
      {item.title}
    </TOCItem>
  );
};

interface ThumbPosition {
  readonly top: number;
  readonly height: number;
}

// Measures the active link now and whenever the container's size changes.
// With no container or no active heading the marker is hidden and nothing is
// observed. Returns the cleanup that stops observing.
const followActiveLink = (
  container: HTMLElement | null,
  active: string | undefined,
  onMeasure: (position: ThumbPosition | null) => void
): (() => void) => {
  const canFollow = container !== null && hasText(active);

  const measure = () => {
    const link = canFollow
      ? container.querySelector<HTMLElement>(`a[href="#${CSS.escape(active)}"]`)
      : null;

    onMeasure(link ? { height: link.offsetHeight, top: link.offsetTop } : null);
  };

  const observer = new ResizeObserver(measure);

  measure();

  if (canFollow) {
    observer.observe(container);
  }

  return () => {
    observer.disconnect();
  };
};

// A solid marker that slides along the rail to track the active
// heading. It reads the active `TOCItem` anchor's offset within the nav (which
// is `position: relative`), so it stays aligned regardless of item depth.
const TocThumb = ({
  containerRef,
}: {
  readonly containerRef: RefObject<HTMLElement | null>;
}) => {
  const active = useActiveAnchor();
  const [position, setPosition] = useState<ThumbPosition | null>(null);

  useEffect(
    () => followActiveLink(containerRef.current, active, setPosition),
    [active, containerRef]
  );

  if (!position) {
    return null;
  }

  return (
    <span
      aria-hidden="true"
      className="bg-foreground absolute -inset-px w-px transition-[transform,height] duration-200 ease-[var(--ease-out)]"
      style={{
        height: position.height,
        transform: `translateY(${position.top}px)`,
      }}
    />
  );
};

export const DocsToc = ({ toc }: DocsTocProps) => {
  const navRef = useRef<HTMLElement | null>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);

  if (toc.length === 0) {
    return null;
  }

  return (
    <div className="hidden w-56 shrink-0 xl:block">
      <div
        className="sticky top-24 -ms-1 max-h-[calc(100dvh-6rem)] overflow-y-auto overscroll-contain px-1 pb-10 text-[13.5px] leading-normal tracking-[-0.01em]"
        ref={scrollerRef}
      >
        <p className="text-muted-foreground mb-2.5" id="toc-heading">
          On this page
        </p>
        <AnchorProvider toc={toc}>
          <ScrollProvider containerRef={scrollerRef}>
            <nav
              aria-labelledby="toc-heading"
              className="relative flex flex-col border-s ps-4"
              ref={navRef}
            >
              <TocThumb containerRef={navRef} />
              {toc.map((item) => (
                <TocLink
                  className="text-muted-foreground hover:text-foreground data-[active=true]:text-foreground py-1 transition-colors duration-150"
                  item={item}
                  key={item.url}
                  style={{
                    paddingInlineStart: `${Math.max(0, item.depth - 2) * 0.75}rem`,
                  }}
                />
              ))}
            </nav>
          </ScrollProvider>
        </AnchorProvider>
      </div>
    </div>
  );
};
