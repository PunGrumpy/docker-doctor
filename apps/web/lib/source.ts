import { loader } from "fumadocs-core/source";
import { metaSchema, pageSchema } from "fumadocs-core/source/schema";
import { defineDocs } from "fumadocs-mdx/macro";

const docs = defineDocs({
  dir: "content/docs",
  docs: {
    lastModified: true,
    schema: pageSchema,
  },
  meta: {
    schema: metaSchema,
  },
});

export const source = loader({
  baseUrl: "/docs",
  source: docs.toFumadocsSource(),
});

export const getPageImageUrl = (page: (typeof source)["$inferPage"]) => {
  const segments = [...page.slugs, "image.png"];

  return {
    segments,
    url: `/${[page.locale, "og", "docs", ...segments].filter(Boolean).join("/")}`,
  };
};
