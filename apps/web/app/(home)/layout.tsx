import type { ReactNode } from "react";

interface HomeLayoutProps {
  readonly children: ReactNode;
}

const HomeLayout = ({ children }: HomeLayoutProps) => (
  <main className="bg-page flex min-h-dvh flex-col gap-1.5 p-1.5 lg:grid lg:h-dvh lg:grid-cols-[420px_minmax(0,1fr)]">
    {children}
  </main>
);

export default HomeLayout;
