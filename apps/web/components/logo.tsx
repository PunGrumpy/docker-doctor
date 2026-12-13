import type { SVGProps } from "react";

export const Logo = ({ ...props }: SVGProps<SVGSVGElement>) => (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    fill="none"
    viewBox="0 0 64 64"
    {...props}
  >
    <path
      fill="var(--brand)"
      d="M0 29.75V11A11 11 0 0 1 11 0H32A32 32 0 0 1 63.92 29.75L44 29.75A3.25 3.25 0 0 0 41.07 31.59L37.53 38.93L29.58 15.46A3.25 3.25 0 0 0 23.51 15.23L17.35 29.75L0 29.75ZM0 36.25L19.5 36.25A3.25 3.25 0 0 0 22.49 34.27L26.16 25.62L33.92 48.54A3.25 3.25 0 0 0 39.93 48.91L46.04 36.25L63.72 36.25A32 32 0 0 1 32 64H11A11 11 0 0 1 0 53Z"
    />
  </svg>
);
