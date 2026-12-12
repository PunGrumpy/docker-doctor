import type { ReactNode } from "react";

import { cn } from "@/lib/utils";

interface PanelProps {
  readonly caption: string;
  readonly children: ReactNode;
  readonly className: string;
}

export const Panel = ({ caption, children, className }: PanelProps) => (
  <div
    className={cn(
      "text-foreground relative flex shrink-0 snap-start items-center justify-center overflow-hidden rounded-xl p-6 pb-12 lg:p-10 lg:pb-14",
      className
    )}
  >
    {children}
    <p className="absolute bottom-[18px] left-[22px] text-[13px] opacity-55 select-none">
      {caption}
    </p>
  </div>
);
