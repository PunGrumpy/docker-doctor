import path from "node:path";

import type { Metadata } from "next";

import { Changelog } from "@/components/sections/changelog/changelog";
import { PageTitle } from "@/components/shell/page-title";
import { parseChangelog } from "@/lib/changelog";

export const metadata: Metadata = {
  description: "Release notes for the Docker Doctor CLI.",
  title: "Changelog",
};

const ChangelogPage = () => {
  // Read at build time from outside this package, so the file is listed in
  // turbo.json `globalDependencies` — otherwise a release commit that only
  // touches CHANGELOG.md serves a cached build and the page goes stale.
  const changelogPath = path.join(
    process.cwd(),
    "..",
    "..",
    "packages",
    "docker-doctor",
    "CHANGELOG.md"
  );

  const changelog = parseChangelog(changelogPath);

  return (
    <>
      <PageTitle title="Changelog">
        Release notes for the Docker Doctor CLI, read directly from the{" "}
        <a
          className="text-foreground decoration-foreground/25 hover:decoration-foreground underline underline-offset-[3px] transition-[text-decoration-color] duration-150"
          href="https://github.com/PunGrumpy/docker-doctor/releases"
          rel="noopener noreferrer"
          target="_blank"
        >
          GitHub releases
        </a>
        .
      </PageTitle>
      <Changelog data={changelog} />
    </>
  );
};

export default ChangelogPage;
