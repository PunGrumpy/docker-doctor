import type { ReactNode } from "react";

import { SiteShell } from "@/components/shell/site-shell";

interface MarketingLayoutProps {
  readonly children: ReactNode;
}

const MarketingLayout = ({ children }: MarketingLayoutProps) => (
  <SiteShell>{children}</SiteShell>
);

export default MarketingLayout;
