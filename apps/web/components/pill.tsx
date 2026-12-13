import { cva } from "class-variance-authority";
import type { VariantProps } from "class-variance-authority";
import type { ComponentProps } from "react";

import { cn } from "@/lib/utils";

// A tinted chip. The tint sits on a `::before` layer that blends with the
// surface below, and the badge ramp in globals.css flips with the theme.
const pill = cva(
  "relative inline-flex h-5 shrink-0 items-center justify-center rounded-full px-2 text-[12px]/[20px] whitespace-nowrap before:pointer-events-none before:absolute before:inset-0 before:rounded-full before:mix-blend-multiply before:content-[''] dark:before:mix-blend-screen",
  {
    defaultVariants: {
      variant: "gray",
    },
    variants: {
      variant: {
        amber:
          "text-(--badge-amber-900) before:bg-[oklch(from_var(--badge-amber-200)_0.96_calc(c*1.3)_h)] dark:before:bg-[oklch(from_var(--badge-amber-200)_0.22_calc(c*1.3)_h)]",
        blue: "text-(--badge-blue-900) before:bg-[oklch(from_var(--badge-blue-200)_0.96_calc(c*1.3)_h)] dark:before:bg-[oklch(from_var(--badge-blue-200)_0.22_calc(c*1.3)_h)]",
        gray: "text-(--badge-gray-1000) before:bg-[oklch(from_var(--badge-gray-200)_0.96_c_h)] dark:before:bg-[oklch(from_var(--badge-gray-200)_0.22_c_h)]",
        red: "text-(--badge-red-900) before:bg-[oklch(from_var(--badge-red-200)_0.96_calc(c*1.3)_h)] dark:before:bg-[oklch(from_var(--badge-red-200)_0.22_calc(c*1.3)_h)]",
      },
    },
  }
);

interface PillProps extends ComponentProps<"span">, VariantProps<typeof pill> {}

export const Pill = ({ className, variant, children, ...props }: PillProps) => (
  <span className={cn(pill({ variant }), className)} {...props}>
    <span className="relative">{children}</span>
  </span>
);
