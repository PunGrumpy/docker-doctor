import type { Metadata, ResolvingMetadata } from "next";
import type { ReactNode } from "react";

import { Card } from "@/components/sections/share/card";
import { PageTitle } from "@/components/shell/page-title";
import { getPageMetadata } from "@/lib/page-metadata";
import {
  getScoreData,
  getSharePath,
  parseCountQuery,
  parseScoreQuery,
} from "@/lib/score";
import { url as baseUrl } from "@/lib/url";

interface SearchParams {
  readonly s?: string;
  readonly w?: string;
  readonly e?: string;
}

interface SharePageProps {
  readonly searchParams: Promise<SearchParams>;
}

export const generateMetadata = async (
  { searchParams }: SharePageProps,
  parent: ResolvingMetadata
): Promise<Metadata> => {
  const params = await searchParams;
  const scoreVal = parseScoreQuery(params.s ?? null);
  const { label } = getScoreData(scoreVal);
  const warnings = parseCountQuery(params.w ?? null);
  const errors = parseCountQuery(params.e ?? null);

  const title = `Docker Doctor Score: ${scoreVal}/100 (${label})`;
  const description = `This project scored ${scoreVal}/100 on Docker Doctor static analysis. Issues found: ${errors} errors, ${warnings} warnings.`;
  const ogImage = `${baseUrl}/share/og?s=${scoreVal}&e=${errors}&w=${warnings}`;

  return await getPageMetadata(
    {
      description,
      images: [{ height: 630, url: ogImage, width: 1200 }],
      path: getSharePath(params),
      title,
    },
    parent
  );
};

const SharePage = async ({
  searchParams,
}: SharePageProps): Promise<ReactNode> => {
  const params = await searchParams;
  const score = parseScoreQuery(params.s ?? null);
  const warnings = parseCountQuery(params.w ?? null);
  const errors = parseCountQuery(params.e ?? null);

  return (
    <>
      <PageTitle title="Infrastructure">
        Scoring your infrastructure health with rules
      </PageTitle>
      <div className="mt-8 max-w-[600px]">
        <Card score={score} errors={errors} warnings={warnings} />
      </div>
    </>
  );
};

export default SharePage;
