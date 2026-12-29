import type { Metadata } from "next";

import { NotFoundMessage } from "@/components/shell/not-found-message";
import { SiteShell } from "@/components/shell/site-shell";

export const metadata: Metadata = {
  robots: { follow: true, index: false },
  title: "Page not found",
};

const NotFound = () => (
  <SiteShell>
    <NotFoundMessage />
  </SiteShell>
);

export default NotFound;
