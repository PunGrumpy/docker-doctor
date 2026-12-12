import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { DocsMobileToc } from "@/components/docs/mobile-toc";
import { DocsToc } from "@/components/docs/toc";
import { getMDXComponents } from "@/components/mdx";
import { PageTitle } from "@/components/shell/page-title";
import { getPageImageUrl, source } from "@/lib/source";

interface DocPageProps {
  readonly params: Promise<{ slug?: string[] }>;
}

export const generateStaticParams = () => source.generateParams();

export const generateMetadata = async ({
  params,
}: DocPageProps): Promise<Metadata> => {
  const { slug } = await params;
  const page = source.getPage(slug);

  if (!page) {
    notFound();
  }

  return {
    description: page.data.description,
    openGraph: {
      description: page.data.description,
      images: [getPageImageUrl(page).url],
      title: page.data.title,
    },
    title: page.data.title,
  };
};

const Page = async ({ params }: DocPageProps) => {
  const { slug } = await params;
  const page = source.getPage(slug);

  if (!page) {
    notFound();
  }

  const MdxContent = page.data.body;

  return (
    <div className="flex gap-12">
      <article className="max-w-[600px] min-w-0 flex-1">
        <PageTitle title={page.data.title}>{page.data.description}</PageTitle>
        <DocsMobileToc toc={page.data.toc} />
        <div className="mt-6">
          <MdxContent components={getMDXComponents()} />
        </div>
      </article>
      <DocsToc toc={page.data.toc} />
    </div>
  );
};

export default Page;
