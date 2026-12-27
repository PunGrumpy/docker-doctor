import type { Metadata, ResolvingMetadata } from "next";

import { ArchitectureDiagram } from "@/components/architecture-diagram";
import { Gallery } from "@/components/home/gallery";
import { InfoPanel } from "@/components/home/info-panel";
import { Panel } from "@/components/home/panel";
import { ActionDemo } from "@/components/sections/action-demo";
import { Sandboxes } from "@/components/sections/sandboxes";
import { TerminalDemo } from "@/components/sections/terminal-demo";
import { getPageMetadata } from "@/lib/page-metadata";
import { url } from "@/lib/url";

export const generateMetadata = async (
  _props: PageProps<"/">,
  parent: ResolvingMetadata
): Promise<Metadata> => await getPageMetadata({ path: "/" }, parent);

const structuredData = JSON.stringify({
  "@context": "https://schema.org",
  "@type": "SoftwareApplication",
  applicationCategory: "DeveloperApplication",
  author: {
    "@type": "Person",
    name: "Noppakorn Kaewsalabnil",
    url: "https://www.pungrumpy.com",
  },
  description:
    "Static analysis for Dockerfile and Docker Compose files, with a health score and fix guidance for coding agents.",
  downloadUrl: "https://www.npmjs.com/package/@docker-doctor/cli",
  license: "https://opensource.org/licenses/MIT",
  name: "Docker Doctor",
  offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
  operatingSystem: "Linux, macOS, Windows",
  sameAs: ["https://github.com/PunGrumpy/docker-doctor"],
  url,
});

const Home = () => (
  <>
    <script type="application/ld+json">{structuredData}</script>
    <InfoPanel />
    <Gallery>
      <Panel
        caption="In the terminal"
        // The card is at the top on a phone, because a centred one jumps while
        // the rest of its HTML is still on the way.
        className="w-[min(720px,88%)] bg-(image:--panel-azure) max-lg:items-start max-lg:pt-4"
      >
        <TerminalDemo />
      </Panel>
      <Panel
        caption="On every pull request"
        className="bg-foreground text-background w-[min(460px,80%)] max-lg:px-4"
      >
        <ActionDemo />
      </Panel>
      <Panel
        caption="In every Docker Sandbox"
        className="w-[min(760px,88%)] bg-(image:--panel-wash)"
      >
        <Sandboxes />
      </Panel>
      <Panel
        caption="Behind every scan"
        className="bg-background w-[min(720px,88%)]"
      >
        <ArchitectureDiagram />
      </Panel>
    </Gallery>
  </>
);

export default Home;
