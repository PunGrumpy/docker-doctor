import type { Metadata, ResolvingMetadata } from "next";

import { Leaderboard } from "@/components/sections/leaderboard/leaderboard";
import { PageTitle } from "@/components/shell/page-title";
import { getLeaderboard } from "@/lib/leaderboard";
import { getPageMetadata } from "@/lib/page-metadata";

export const generateMetadata = async (
  _props: PageProps<"/leaderboard">,
  parent: ResolvingMetadata
): Promise<Metadata> =>
  await getPageMetadata(
    {
      description:
        "Docker quality scores for popular open-source projects, scanned with the Docker Doctor CLI.",
      path: "/leaderboard",
      title: "Leaderboard",
    },
    parent
  );

const LeaderboardPage = async () => {
  const { doctorVersion, entries, generatedAt } = await getLeaderboard();

  return (
    <>
      <PageTitle title="Leaderboard">
        Docker quality scores for {entries.length} popular open-source projects,
        refreshed monthly from the{" "}
        <a
          className="text-foreground decoration-foreground/25 hover:decoration-foreground underline underline-offset-[3px] transition-[text-decoration-color] duration-150"
          href="https://github.com/PunGrumpy/docker-doctor-benchmarks"
          rel="noopener noreferrer"
          target="_blank"
        >
          benchmarks repo
        </a>
        .
      </PageTitle>
      <Leaderboard
        doctorVersion={doctorVersion}
        entries={entries}
        generatedAt={generatedAt}
      />
    </>
  );
};

export default LeaderboardPage;
