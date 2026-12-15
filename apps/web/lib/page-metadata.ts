import type { Metadata, ResolvingMetadata } from "next";

interface PageMetadata {
  readonly description?: string;
  readonly images?: NonNullable<Metadata["openGraph"]>["images"];
  readonly path: string;
  readonly title?: string;
}

// Next.js replaces `openGraph` and `twitter` whole when a page sets them, which
// drops the site name, the locale and the image from app/opengraph-image.png.
export const getPageMetadata = async (
  { images, path, ...text }: PageMetadata,
  parent: ResolvingMetadata
): Promise<Metadata> => {
  const { openGraph, twitter } = await parent;

  return {
    ...text,
    alternates: { canonical: path },
    openGraph: {
      ...openGraph,
      ...text,
      images: images ?? openGraph?.images,
      url: path,
    },
    twitter: { ...twitter, ...text },
  };
};
