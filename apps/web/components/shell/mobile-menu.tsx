"use client";

import type { Root as PageTreeRoot } from "fumadocs-core/page-tree";
import { Menu, X } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef } from "react";

import { Logo } from "@/components/logo";
import { SiteNav } from "@/components/shell/site-nav";

// The browser opens and closes the dialog from these attributes, so the menu
// works before the page hydrates and with JavaScript off. The click handlers
// cover browsers without them. React has no types for them yet.
const OPEN_COMMAND = { command: "show-modal", commandfor: "site-menu" };
const CLOSE_COMMAND = { command: "close", commandfor: "site-menu" };

// A click on the backdrop closes the dialog. So does a link to the page the
// reader is on, which never changes the pathname. Returns the cleanup.
const closeOnClick = (dialog: HTMLDialogElement): (() => void) => {
  const onClick = ({ target }: MouseEvent) => {
    const link = target instanceof Element ? target.closest("a") : null;

    if (
      target === dialog ||
      link?.getAttribute("href") === window.location.pathname
    ) {
      dialog.close();
    }
  };

  dialog.addEventListener("click", onClick);

  return () => {
    dialog.removeEventListener("click", onClick);
  };
};

interface MobileMenuProps {
  readonly tree: PageTreeRoot;
}

export const MobileMenu = ({ tree }: MobileMenuProps) => {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const pathname = usePathname();
  const lastPathnameRef = useRef(pathname);

  // Close the drawer once navigation lands on the next page.
  useEffect(() => {
    if (lastPathnameRef.current === pathname) {
      return;
    }

    lastPathnameRef.current = pathname;
    dialogRef.current?.close();
  }, [pathname]);

  // Attached natively so it stays off a non-interactive JSX handler.
  useEffect(() => {
    const dialog = dialogRef.current;

    return dialog ? closeOnClick(dialog) : undefined;
  }, []);

  const openMenu = () => {
    const dialog = dialogRef.current;

    dialog?.showModal();
    dialog
      ?.querySelector('a[aria-current="page"]')
      ?.scrollIntoView({ block: "center" });
  };

  const closeMenu = () => dialogRef.current?.close();

  return (
    <>
      <header className="bg-background sticky top-0 z-30 flex h-14 items-center justify-between px-5 lg:hidden">
        <Link
          aria-label="Docker Doctor home"
          className="relative after:absolute after:-inset-1"
          href="/"
        >
          <Logo aria-hidden="true" className="size-8" />
        </Link>

        <button
          aria-controls="site-menu"
          aria-haspopup="dialog"
          aria-label="Open menu"
          className="text-muted-foreground hover:text-foreground relative -me-2 flex size-10 items-center justify-center rounded-full transition-[color,scale] duration-150 ease-[var(--ease-out)] active:scale-[0.97]"
          onClick={openMenu}
          type="button"
          {...OPEN_COMMAND}
        >
          <Menu aria-hidden="true" className="size-5" />
        </button>
      </header>

      {/* Outside the bar, which is hidden from lg up. A modal inside it would
          vanish when the screen turns, with the page still inert behind it. */}
      <dialog
        aria-label="Site menu"
        className="bg-background text-foreground shadow-custom fixed inset-y-0 inset-s-auto inset-e-0 z-50 m-0 h-dvh max-h-dvh w-[min(19rem,85vw)] max-w-none transition-[transform,overlay,display] transition-discrete duration-250 ease-[var(--ease-drawer)] backdrop:bg-black/40 backdrop:opacity-0 backdrop:transition-[opacity,overlay,display] backdrop:transition-discrete backdrop:duration-250 backdrop:ease-[var(--ease-drawer)] open:translate-x-0 open:duration-350 open:backdrop:opacity-100 open:backdrop:duration-350 motion-reduce:transition-none motion-reduce:backdrop:transition-none ltr:translate-x-full rtl:-translate-x-full starting:open:backdrop:opacity-0 starting:open:ltr:translate-x-full starting:open:rtl:-translate-x-full"
        id="site-menu"
        ref={dialogRef}
      >
        <div className="flex h-full flex-col">
          <div className="flex h-14 shrink-0 items-center justify-between px-5">
            <Link
              aria-label="Docker Doctor home"
              className="relative after:absolute after:-inset-1"
              href="/"
            >
              <Logo aria-hidden="true" className="size-8" />
            </Link>
            <button
              aria-label="Close menu"
              className="text-muted-foreground hover:text-foreground relative -me-2 flex size-10 items-center justify-center rounded-full transition-[color,scale] duration-150 ease-[var(--ease-out)] active:scale-[0.97]"
              onClick={closeMenu}
              type="button"
              {...CLOSE_COMMAND}
            >
              <X aria-hidden="true" className="size-5" />
            </button>
          </div>
          <div className="flex-1 overflow-y-auto overscroll-contain px-5 pt-4 pb-[max(1.5rem,env(safe-area-inset-bottom))]">
            <SiteNav tree={tree} />
          </div>
        </div>
      </dialog>
    </>
  );
};
