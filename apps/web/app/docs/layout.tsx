import type { ReactNode } from "react";

import { SiteShell } from "@/components/shell/site-shell";

interface DocsRootLayoutProps {
  readonly children: ReactNode;
}

const DocsRootLayout = ({ children }: DocsRootLayoutProps) => (
  <SiteShell>{children}</SiteShell>
);

export default DocsRootLayout;
