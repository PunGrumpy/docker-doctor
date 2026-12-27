import {
  Geist as createSans,
  Geist_Mono as createMono,
} from "next/font/google";

import { cn } from "./utils";

// globals.css declares the two fallback faces. Next's own is Arial only, which
// no Android phone has, so the first paint there was in a serif.
const sans = createSans({
  adjustFontFallback: false,
  fallback: ["Geist Fallback", "Geist Fallback Android", "sans-serif"],
  subsets: ["latin"],
  variable: "--font-sans",
});

// These are all 0.6em wide, as Geist Mono is. Next's fallback is Arial here
// too, which is not monospaced.
const mono = createMono({
  adjustFontFallback: false,
  fallback: ["ui-monospace", "Menlo", "Liberation Mono", "monospace"],
  subsets: ["latin"],
  variable: "--font-mono",
});

export const fonts = cn(
  sans.variable,
  mono.variable,
  // No italic faces are loaded — `none` would render every <em> upright.
  "touch-manipulation font-sans antialiased [font-synthesis:style]"
);
