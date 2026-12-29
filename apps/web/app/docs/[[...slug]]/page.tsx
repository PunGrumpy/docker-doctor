import type { Metadata, ResolvingMetadata } from "next";
import { notFound } from "next/navigation";
import { Suspense } from "react";

import { DocsMobileToc } from "@/components/docs/mobile-toc";
import { DocsToc } from "@/components/docs/toc";
import { getMDXComponents } from "@/components/mdx";
import { NotFoundMessage } from "@/components/shell/not-found-message";
import { PageTitle } from "@/components/shell/page-title";
import { getPageMetadata } from "@/lib/page-metadata";
import { getPageImageUrl, source } from "@/lib/source";

interface DocPageProps {
  readonly params: Promise<{ slug?: string[] }>;
}

export const generateStaticParams = () => source.generateParams();

export const generateMetadata = async (
  { params }: DocPageProps,
  parent: ResolvingMetadata
): Promise<Metadata> => {
  const { slug } = await params;
  const page = source.getPage(slug);

  if (!page) {
    return { title: "Page not found" };
  }

  return await getPageMetadata(
    {
      description: page.data.description,
      images: [{ height: 630, url: getPageImageUrl(page).url, width: 1200 }],
      path: page.url,
      title: page.data.title,
    },
    parent
  );
};

interface DocArticleProps {
  readonly slug?: string[];
}

const DocArticle = async ({ slug }: DocArticleProps) => {
  const page = source.getPage(slug);

  if (!page) {
    notFound();
  }

  const { body: MdxContent, toc } = await page.data.load();

  return (
    <div className="flex gap-12">
      <article className="max-w-[600px] min-w-0 flex-1">
        <PageTitle title={page.data.title}>{page.data.description}</PageTitle>
        <DocsMobileToc toc={toc} />
        <div className="mt-6">
          <MdxContent components={getMDXComponents()} />
        </div>
      </article>
      <DocsToc toc={toc} />
    </div>
  );
};

// `notFound` sets the 404 status of an unknown page, but Next then sends an empty
// body unless a Suspense boundary holds the message. `dynamicParams = false`
// sends it too, but costs a request for each docs link in view, because the
// router stops predicting their routes.
const Page = async ({ params }: DocPageProps) => {
  const { slug } = await params;

  if (source.getPage(slug)) {
    return <DocArticle slug={slug} />;
  }

  return (
    <Suspense fallback={<NotFoundMessage />}>
      <DocArticle slug={slug} />
    </Suspense>
  );
};

export default Page;
