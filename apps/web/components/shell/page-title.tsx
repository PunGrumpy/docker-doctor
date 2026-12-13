import type { ReactNode } from "react";

interface PageTitleProps {
  readonly title: ReactNode;
  readonly children?: ReactNode;
}

// The title block every shell page opens with: the docs pages, the
// leaderboard, the changelog, the share page and the 404.
export const PageTitle = ({ title, children }: PageTitleProps) => (
  <header className="max-w-[600px]">
    <h1 className="text-[29px] leading-[1.15] font-normal tracking-[-0.02em]">
      {title}
    </h1>
    {children === undefined || children === "" ? null : (
      <p className="text-muted-foreground mt-3 leading-relaxed">{children}</p>
    )}
  </header>
);
