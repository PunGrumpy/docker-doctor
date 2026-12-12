import type { Metadata } from "next";
import Link from "next/link";

import { PageTitle } from "@/components/shell/page-title";
import { SiteShell } from "@/components/shell/site-shell";

export const metadata: Metadata = {
  robots: { follow: true, index: false },
  title: "Page not found",
};

const NotFound = () => (
  <SiteShell>
    <PageTitle title="Page not found">
      This page has no diagnosis — it never existed, or it moved.
    </PageTitle>
    <div className="mt-8 flex flex-wrap gap-3">
      <Link
        className="bg-primary text-primary-foreground hover:bg-primary/90 inline-flex h-10 items-center rounded-full px-4.5 transition-[background-color,scale] duration-150 ease-[var(--ease-out)] select-none active:scale-[0.97]"
        data-destination="docs"
        data-track="not_found_recovery_clicked"
        href="/docs"
      >
        Read the docs
      </Link>
      <Link
        className="bg-muted text-muted-foreground hover:text-foreground inline-flex h-10 items-center rounded-full px-4.5 transition-[color,scale] duration-150 ease-[var(--ease-out)] select-none active:scale-[0.97]"
        data-destination="home"
        data-track="not_found_recovery_clicked"
        href="/"
      >
        Back home
      </Link>
    </div>
  </SiteShell>
);

export default NotFound;
