import Link from "next/link";
import type { ComponentProps, ReactNode } from "react";
import { isValidElement } from "react";

import { CopyButton } from "@/components/copy-button";
import { ScrollBox } from "@/components/mdx/scroll-box";
import { Pill } from "@/components/pill";
import { hasText } from "@/lib/text";
import { cn } from "@/lib/utils";

const isTextNode = (node: ReactNode): node is string | number =>
  typeof node === "string" || typeof node === "number";

const getNodeText = (node: ReactNode): string => {
  if (isTextNode(node)) {
    return String(node);
  }

  if (Array.isArray(node)) {
    return node.map(getNodeText).join("");
  }

  if (isValidElement<{ children?: ReactNode }>(node)) {
    return getNodeText(node.props.children);
  }

  return "";
};

const SNIPPET_LABEL_MAX_LENGTH = 64;

// Databuddy already attaches `path` and `title` to every event, so the only
// thing it can't infer is *which* block on the page was copied — the first
// line identifies it (`npx @docker-doctor/cli@latest`, `FROM node:22`, …).
const getSnippetLabel = (code: string): string => {
  const [firstLine = ""] = code.split("\n");
  const trimmed = firstLine.trim();

  return trimmed.length > SNIPPET_LABEL_MAX_LENGTH
    ? `${trimmed.slice(0, SNIPPET_LABEL_MAX_LENGTH)}…`
    : trimmed;
};

export const Heading2 = ({
  className,
  children,
  ...props
}: ComponentProps<"h2">) => (
  <h2
    className={cn(
      // scroll-mt clears the sticky bar and the sticky "On this page" card
      // below lg, and that card alone from lg to xl.
      "mt-11 mb-3.5 scroll-mt-32 text-[18.5px] leading-snug font-normal tracking-[-0.015em] lg:scroll-mt-24 xl:scroll-mt-10",
      className
    )}
    {...props}
  >
    {children}
  </h2>
);

export const Heading3 = ({
  className,
  children,
  ...props
}: ComponentProps<"h3">) => (
  <h3
    className={cn(
      "mt-8 mb-2.5 scroll-mt-32 text-base leading-snug font-normal tracking-[-0.01em] lg:scroll-mt-24 xl:scroll-mt-10",
      className
    )}
    {...props}
  >
    {children}
  </h3>
);

export const Paragraph = ({ className, ...props }: ComponentProps<"p">) => (
  <p
    className={cn("my-3.5 text-[15px] leading-[1.65]", className)}
    {...props}
  />
);

// Lists reset the marketing `ul, ol` base style (globals.css) to body prose.
export const UnorderedList = ({
  className,
  ...props
}: ComponentProps<"ul">) => (
  <ul
    className={cn(
      "text-foreground my-3.5 block list-disc ps-6 text-[15px] leading-[1.65] [&_&]:my-1",
      className
    )}
    {...props}
  />
);

export const OrderedList = ({ className, ...props }: ComponentProps<"ol">) => (
  <ol
    className={cn(
      "text-foreground my-3.5 block list-decimal ps-6 text-[15px] leading-[1.65] [&_&]:my-1",
      className
    )}
    {...props}
  />
);

export const ListItem = ({ className, ...props }: ComponentProps<"li">) => (
  <li className={cn("my-1.5", className)} {...props} />
);

export const Anchor = ({
  href,
  className,
  children,
  ...props
}: ComponentProps<"a">) => {
  if (href?.startsWith("/") === true) {
    return (
      <Link
        className={cn(
          "decoration-foreground/25 hover:decoration-foreground underline underline-offset-[3px] transition-[text-decoration-color] duration-150",
          className
        )}
        href={href}
        {...props}
      >
        {children}
      </Link>
    );
  }

  return (
    <a
      className={cn(
        "decoration-foreground/25 hover:decoration-foreground underline underline-offset-[3px] transition-[text-decoration-color] duration-150",
        className
      )}
      href={href}
      {...props}
    >
      {children}
    </a>
  );
};

// The site's one weight is regular. Prose keeps a step of emphasis for
// `**strong**` from the docs content, one step up rather than bold.
export const Strong = ({ className, ...props }: ComponentProps<"strong">) => (
  <strong className={cn("font-medium", className)} {...props} />
);

export const Code = ({ className, ...props }: ComponentProps<"code">) => (
  <code
    className={cn(
      "bg-muted text-foreground rounded-md box-decoration-clone px-[0.35em] py-[0.1em] font-mono text-[0.84em]",
      // Reset the inline-code chip when this `code` is the child of a `pre`
      // (a fenced/highlighted block) so shiki's own token colors show
      // through untouched.
      "in-[pre]:font-inherit in-[pre]:rounded-none in-[pre]:bg-transparent in-[pre]:p-0 in-[pre]:text-[length:inherit] in-[pre]:text-inherit",
      className
    )}
    {...props}
  />
);

export const Pre = ({
  children,
  className,
  title,
  // fumadocs forwards fence meta as props; `icon` is raw SVG markup that
  // must not land on the DOM element.
  icon: _icon,
  ...props
}: ComponentProps<"pre"> & { readonly icon?: string }) => {
  const code = getNodeText(children);

  return (
    <div className="group bg-card shadow-custom relative my-5 overflow-hidden rounded-xl">
      {hasText(title) ? (
        <div className="text-muted-foreground border-b px-4 py-2 font-mono text-xs">
          {title}
        </div>
      ) : null}
      <pre
        className={cn(
          "focus-visible:outline-ring overflow-x-auto rounded-xl py-3.5 ps-4 pe-12 font-mono text-[13px] leading-[1.6] focus-visible:outline-2 focus-visible:-outline-offset-2",
          className
        )}
        {...props}
      >
        {children}
      </pre>
      <CopyButton
        aria-label="Copy code"
        className="hover:bg-foreground/5 absolute top-1.5 right-1.5 bg-transparent opacity-0 group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
        data-snippet={getSnippetLabel(code)}
        data-track="docs_code_copied"
        value={code}
      />
    </div>
  );
};

export const TableHeaderCell = ({
  className,
  ...props
}: ComponentProps<"th">) => (
  <th
    className={cn(
      "text-muted-foreground border-b px-4 py-2.5 text-start font-normal",
      className
    )}
    {...props}
  />
);

const getHeaderTexts = (node: ReactNode): string[] => {
  if (Array.isArray(node)) {
    return node.flatMap(getHeaderTexts);
  }

  if (!isValidElement<{ children?: ReactNode }>(node)) {
    return [];
  }

  return node.type === TableHeaderCell || node.type === "th"
    ? [getNodeText(node.props.children).trim()].filter(hasText)
    : getHeaderTexts(node.props.children);
};

const getTableLabel = (children: ReactNode): string => {
  const headers = getHeaderTexts(children);

  return headers.length > 0 ? `Table: ${headers.join(", ")}` : "Table";
};

export const Table = ({
  children,
  className,
  ...props
}: ComponentProps<"table">) => (
  <ScrollBox
    className="bg-card shadow-custom my-5 rounded-xl"
    label={getTableLabel(children)}
  >
    <table className={cn("w-full text-sm", className)} {...props}>
      {children}
    </table>
  </ScrollBox>
);

export const TableCell = ({ className, ...props }: ComponentProps<"td">) => (
  <td
    className={cn(
      "border-b px-4 py-2.5 in-[tr:last-child]:border-b-0",
      className
    )}
    {...props}
  />
);

interface CardProps {
  readonly icon?: ReactNode;
  readonly title: ReactNode;
  readonly href?: string;
  readonly children?: ReactNode;
}

export const Card = ({ icon, title, href, children }: CardProps) => {
  const hasIcon = Boolean(icon);
  const hasBody = Boolean(children);

  const content = (
    <>
      {hasIcon ? (
        <div className="bg-background text-foreground mb-3 flex size-10 items-center justify-center rounded-lg [&>svg]:size-[18px]">
          {icon}
        </div>
      ) : null}
      <p className="text-[15.5px] tracking-[-0.01em]">{title}</p>
      {hasBody ? (
        // `children` is the card body from MDX, already wrapped in our
        // custom `p` (Paragraph) component — use a `div` here so we don't
        // nest a `<p>` inside another `<p>`.
        <div className="text-muted-foreground mt-1 text-[14.5px] leading-normal tracking-[-0.01em] [&>p]:my-0 [&>p]:text-[length:inherit] [&>p]:leading-[inherit]">
          {children}
        </div>
      ) : null}
    </>
  );

  if (hasText(href)) {
    return (
      <Link
        className="bg-card shadow-custom hover:bg-card/80 block rounded-xl p-4 transition-[background-color,scale] duration-150 ease-[var(--ease-out)] active:scale-[0.99]"
        href={href}
      >
        {content}
      </Link>
    );
  }

  return <div className="bg-card shadow-custom rounded-xl p-4">{content}</div>;
};

export const Cards = ({ children }: { readonly children: ReactNode }) => (
  <div className="my-5 grid gap-3 sm:grid-cols-2">{children}</div>
);

type PillVariant = NonNullable<ComponentProps<typeof Pill>["variant"]>;

const SEVERITY_HUE = new Map<string, PillVariant>([
  ["error", "red"],
  ["info", "blue"],
  ["warning", "amber"],
]);

export const SeverityPill = ({ severity }: { readonly severity: string }) => (
  <Pill variant={SEVERITY_HUE.get(severity) ?? "gray"}>{severity}</Pill>
);
