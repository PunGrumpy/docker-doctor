"use client";

import type { Root as PageTreeRoot } from "fumadocs-core/page-tree";
import { Menu, X } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef } from "react";

import { Logo } from "@/components/logo";
import { SiteNav } from "@/components/shell/site-nav";

// Closes the dialog when its backdrop is clicked. Returns the cleanup, which
// also lets the page scroll again.
const closeOnBackdropClick = (dialog: HTMLDialogElement): (() => void) => {
  const onBackdropClick = (event: MouseEvent) => {
    if (event.target === dialog) {
      dialog.close();
    }
  };

  dialog.addEventListener("click", onBackdropClick);

  return () => {
    dialog.removeEventListener("click", onBackdropClick);
    document.body.style.overflow = "";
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

  // Close when the backdrop (the dialog element itself, outside the panel) is
  // clicked. Attached natively so it stays off a non-interactive JSX handler.
  useEffect(() => {
    const dialog = dialogRef.current;

    return dialog ? closeOnBackdropClick(dialog) : undefined;
  }, []);

  const openMenu = () => {
    dialogRef.current?.showModal();
    document.body.style.overflow = "hidden";
  };

  const closeMenu = () => dialogRef.current?.close();

  return (
    <div className="bg-background sticky top-0 z-30 flex h-14 items-center justify-between px-5 lg:hidden">
      <Link aria-label="Docker Doctor home" href="/">
        <Logo aria-hidden="true" className="size-8" />
      </Link>

      <button
        aria-controls="site-menu"
        aria-haspopup="dialog"
        aria-label="Open menu"
        className="text-muted-foreground hover:text-foreground relative -me-2 flex size-10 items-center justify-center rounded-full transition-[color,scale] duration-150 ease-[var(--ease-out)] active:scale-[0.97]"
        onClick={openMenu}
        type="button"
      >
        <Menu aria-hidden="true" className="size-5" />
      </button>

      <dialog
        aria-label="Site menu"
        className="bg-background text-foreground shadow-custom fixed inset-y-0 inset-s-auto inset-e-0 z-50 m-0 h-dvh max-h-dvh w-[min(19rem,85vw)] max-w-none transition-[transform,overlay,display] transition-discrete duration-250 ease-[var(--ease-drawer)] backdrop:bg-black/40 backdrop:opacity-0 backdrop:transition-[opacity,overlay,display] backdrop:transition-discrete backdrop:duration-250 backdrop:ease-[var(--ease-drawer)] open:translate-x-0 open:duration-350 open:backdrop:opacity-100 open:backdrop:duration-350 motion-reduce:transition-none motion-reduce:backdrop:transition-none ltr:translate-x-full rtl:-translate-x-full starting:open:backdrop:opacity-0 starting:open:ltr:translate-x-full starting:open:rtl:-translate-x-full"
        id="site-menu"
        onClose={() => {
          document.body.style.overflow = "";
        }}
        ref={dialogRef}
      >
        <div className="flex h-full flex-col">
          <div className="flex h-14 shrink-0 items-center justify-between px-5">
            <Link aria-label="Docker Doctor home" href="/">
              <Logo aria-hidden="true" className="size-8" />
            </Link>
            <button
              aria-label="Close menu"
              className="text-muted-foreground hover:text-foreground relative -me-2 flex size-10 items-center justify-center rounded-full transition-[color,scale] duration-150 ease-[var(--ease-out)] active:scale-[0.97]"
              onClick={closeMenu}
              type="button"
            >
              <X aria-hidden="true" className="size-5" />
            </button>
          </div>
          <div className="flex-1 overflow-y-auto overscroll-contain px-5 pt-4 pb-[max(1.5rem,env(safe-area-inset-bottom))]">
            <SiteNav tree={tree} />
          </div>
        </div>
      </dialog>
    </div>
  );
};
