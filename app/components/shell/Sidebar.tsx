"use client";

import { useEffect, useRef } from "react";
import { PanelLeftClose } from "lucide-react";
import { SidebarLogo } from "./SidebarLogo";
import { SidebarNav } from "./SidebarNav";
import { SidebarUserMenu } from "./SidebarUserMenu";

type Props = {
  /** Docked beside the page. null = not known yet, so CSS decides (docked from xl up). */
  docked?: boolean | null;
  /** Slid in over the page (narrow windows and phones). */
  overlayOpen?: boolean;
  onHide?: () => void;
  hideLabel?: string;
};

export function Sidebar({ docked = null, overlayOpen = false, onHide, hideLabel = "Hide sidebar (Ctrl+B)" }: Props = {}) {
  // Out of sight is also out of the Tab order. Set on the element directly:
  // React 18 drops an `inert` prop.
  const asideRef = useRef<HTMLElement>(null);
  const hidden = !overlayOpen && docked === false;
  useEffect(() => {
    asideRef.current?.toggleAttribute("inert", hidden);
  }, [hidden]);

  const position = overlayOpen
    ? "fixed translate-x-0 shadow-2xl"
    : docked === true
      ? "fixed -translate-x-full md:static md:translate-x-0"
      : docked === false
        ? "fixed -translate-x-full"
        : "fixed -translate-x-full xl:static xl:translate-x-0";

  return (
    <aside
      ref={asideRef}
      className={`w-64 shrink-0 bg-surface-sidebar text-ink-inverse flex flex-col border-r border-surface-sidebar-active inset-y-0 left-0 z-40 transform transition-transform duration-200 ease-out ${position}`}
    >
      <div className="flex items-center justify-between gap-2 py-4 pl-5 pr-3">
        <SidebarLogo />
        {onHide ? (
          <button
            type="button"
            onClick={onHide}
            title={hideLabel}
            aria-label={hideLabel}
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-ink-inverse-muted transition-colors hover:bg-surface-sidebar-active/60 hover:text-white"
          >
            <PanelLeftClose className="h-5 w-5" strokeWidth={1.5} />
          </button>
        ) : null}
      </div>

      <div className="border-t border-surface-sidebar-active mx-3" />

      <div className="flex-1 overflow-y-auto px-3 py-4">
        <SidebarNav />
      </div>

      <div className="px-3 py-3 border-t border-surface-sidebar-active">
        <SidebarUserMenu />
      </div>
    </aside>
  );
}
