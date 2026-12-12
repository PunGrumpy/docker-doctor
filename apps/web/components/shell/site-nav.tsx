"use client";

import type {
  Folder as PageTreeFolder,
  Node as PageTreeNode,
  Root as PageTreeRoot,
} from "fumadocs-core/page-tree";
import { ChevronDown } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef } from "react";
import type { ComponentProps, ReactNode } from "react";

import { cn } from "@/lib/utils";

const isTextName = (name: ReactNode): name is string | number =>
  typeof name === "string" || typeof name === "number";

// A name that is not text cannot be a key, so the node type stands in.
const nameKey = (node: PageTreeNode): string =>
  isTextName(node.name) ? String(node.name) : node.type;

// Prefer a node's `$id`, then a page's `url`, over the array index so keys
// survive reordering.
const nodeKey = (node: PageTreeNode): string =>
  node.$id ?? ("url" in node ? node.url : nameKey(node));

const containsPath = (node: PageTreeFolder, pathname: string): boolean => {
  if (node.index?.url === pathname) {
    return true;
  }

  return node.children.some((child) => {
    if (child.type === "page") {
      return child.url === pathname;
    }

    if (child.type === "folder") {
      return containsPath(child, pathname);
    }

    return false;
  });
};

type NavLinkProps = ComponentProps<typeof Link> & {
  readonly active: boolean;
};

const NavLink = ({ active, children, ...props }: NavLinkProps) => (
  <Link
    aria-current={active ? "page" : undefined}
    className={cn(
      "block py-0.5 transition-colors duration-150 max-lg:py-1.5",
      active ? "text-foreground" : "text-muted-foreground hover:text-foreground"
    )}
    {...props}
  >
    {children}
  </Link>
);

interface NavNodeProps {
  readonly node: PageTreeNode;
  readonly pathname: string;
  readonly depth: number;
}

const NavNode = ({ node, pathname, depth }: NavNodeProps) => {
  if (node.type === "separator") {
    return null;
  }

  if (node.type === "folder") {
    const folderChildren = (
      <div className="flex flex-col">
        {node.index ? (
          <NavLink active={pathname === node.index.url} href={node.index.url}>
            Overview
          </NavLink>
        ) : null}
        {node.children.map((child) => (
          <NavNode
            depth={depth + 1}
            key={nodeKey(child)}
            node={child}
            pathname={pathname}
          />
        ))}
      </div>
    );

    if (depth === 0) {
      return (
        <div className="mt-5.5 first:mt-0">
          <p className="text-muted-foreground mb-1.5 text-[13px]">
            {node.name}
          </p>
          {folderChildren}
        </div>
      );
    }

    return (
      <details className="group" open={containsPath(node, pathname)}>
        <summary className="text-muted-foreground hover:text-foreground flex cursor-pointer list-none items-center justify-between py-0.5 transition-colors duration-150 max-lg:py-1.5 [&::-webkit-details-marker]:hidden">
          {node.name}
          <ChevronDown
            aria-hidden="true"
            className="size-3.5 transition-transform duration-200 ease-[var(--ease-out)] group-open:rotate-180"
          />
        </summary>
        <div className="ms-px mt-1 mb-2 border-s ps-3">{folderChildren}</div>
      </details>
    );
  }

  return (
    <NavLink active={pathname === node.url} href={node.url}>
      {node.name}
    </NavLink>
  );
};

interface SiteNavProps {
  readonly tree: PageTreeRoot;
}

export const SiteNav = ({ tree }: SiteNavProps) => {
  const pathname = usePathname();
  const navRef = useRef<HTMLElement>(null);

  // A deep link can land on an entry far below the sidebar's own scroll.
  useEffect(() => {
    navRef.current
      ?.querySelector(`a[href="${pathname}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [pathname]);

  return (
    <nav
      aria-label="Site"
      className="flex flex-col text-[14.5px] leading-[1.72] tracking-[-0.01em]"
      ref={navRef}
    >
      <div className="flex flex-col">
        {tree.children.map((node) => (
          <NavNode
            depth={0}
            key={nodeKey(node)}
            node={node}
            pathname={pathname}
          />
        ))}
      </div>

      <div className="mt-5.5 flex flex-col">
        <NavLink
          active={pathname === "/leaderboard"}
          data-destination="leaderboard"
          data-track="nav_clicked"
          href="/leaderboard"
        >
          Leaderboard
        </NavLink>
        <NavLink
          active={pathname === "/changelog"}
          data-destination="changelog"
          data-track="nav_clicked"
          href="/changelog"
        >
          Changelog
        </NavLink>
        <NavLink
          active={false}
          data-track="github_clicked"
          href="https://github.com/PunGrumpy/docker-doctor"
          rel="noopener noreferrer"
          target="_blank"
        >
          GitHub
        </NavLink>
      </div>
    </nav>
  );
};
