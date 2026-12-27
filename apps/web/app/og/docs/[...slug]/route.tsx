import { readFile } from "node:fs/promises";
import path from "node:path";

import { ImageResponse } from "next/og";

import { source, getPageImageUrl } from "@/lib/source";

// Without this, any file name after a real slug renders and stores one more
// copy of the image.
export const dynamicParams = false;

export const generateStaticParams = () =>
  source.getPages().map((page) => ({
    slug: getPageImageUrl(page).segments,
  }));

const renderDocImage = async (
  _request: Request,
  { params }: { params: Promise<{ slug: string[] }> }
) => {
  const { slug } = await params;
  const page = source.getPage(slug.slice(0, -1));

  if (!page) {
    return new Response("Not found", { status: 404 });
  }

  const { title, description } = page.data;

  const [regularFont, backgroundImage] = await Promise.all([
    readFile(
      path.join(process.cwd(), "app/og/docs/[...slug]/geist-sans-regular.ttf")
    ),
    readFile(path.join(process.cwd(), "app/og/docs/[...slug]/background.png")),
  ]);

  const backgroundImageUrl = `data:image/png;base64,${backgroundImage.toString("base64")}`;

  return new ImageResponse(
    <div style={{ fontFamily: "Geist" }} tw="flex h-full w-full bg-[#f3f0ea]">
      {/* oxlint-disable-next-line next/no-img-element -- ImageResponse renders through Satori, which cannot load next/image */}
      <img
        alt="Docker Doctor OpenGraph Background"
        height={630}
        src={backgroundImageUrl}
        width={1200}
      />
      {/* pt-[240px] anchors the block to the top, so the title starts at the
          same height whatever the description wraps to. */}
      <div tw="flex flex-col absolute h-full w-full justify-start left-0 px-[91px] pt-[240px] pb-[86px]">
        {/* Satori shrinks text unless told not to, and a title that is shorter
            than its lines has the description drawn over it. At 78px the
            longest rule name with a one-line title still fits. */}
        <div
          style={{
            flexShrink: 0,
            textWrap: "balance",
          }}
          tw="text-[78px] text-[#171613] tracking-tight flex leading-[1.1] mb-4"
        >
          {title}
        </div>
        <div
          style={{
            color: "#6b665f",
            lineHeight: "44px",
            textWrap: "balance",
          }}
          tw="text-[28px]"
        >
          {description}
        </div>
      </div>
    </div>,
    {
      fonts: [
        {
          data: regularFont,
          name: "Geist",
          weight: 400,
        },
      ],
      height: 630,
      width: 1200,
    }
  );
};

export { renderDocImage as GET };
