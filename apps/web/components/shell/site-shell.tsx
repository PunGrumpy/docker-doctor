import Link from "next/link";
import type { ReactNode } from "react";

import { Logo } from "@/components/logo";
import { Footer } from "@/components/shell/footer";
import { MobileMenu } from "@/components/shell/mobile-menu";
import { SiteNav } from "@/components/shell/site-nav";
import { SkipLink } from "@/components/shell/skip-link";
import { source } from "@/lib/source";

interface SiteShellProps {
  readonly children: ReactNode;
}

// Every page except the home page: a sidebar with the mark from lg up, a slim
// bar with a drawer below it, and one reading column on the paper canvas.
export const SiteShell = ({ children }: SiteShellProps) => {
  const tree = source.getPageTree();

  return (
    <div className="bg-background min-h-dvh">
      <SkipLink />

      <MobileMenu tree={tree} />

      <div className="mx-auto w-full max-w-[1440px] lg:grid lg:grid-cols-[260px_minmax(0,1fr)] lg:gap-10 lg:ps-14 lg:pe-10">
        <aside className="hidden lg:block">
          <div className="sticky top-0 h-dvh overflow-y-auto overscroll-contain pe-1 pt-14 pb-10">
            <Link
              aria-label="Docker Doctor home"
              className="ms-2.5 mb-6.5 block w-fit"
              href="/"
            >
              <Logo aria-hidden="true" className="size-11" />
            </Link>
            <div className="ps-2.5">
              <SiteNav tree={tree} />
            </div>
          </div>
        </aside>

        <main
          className="min-w-0 px-5 pt-6 pb-16 wrap-break-word focus:outline-none lg:px-0 lg:pt-24 lg:pb-18"
          id="content"
          tabIndex={-1}
        >
          {children}
          <Footer />
        </main>
      </div>
    </div>
  );
};
