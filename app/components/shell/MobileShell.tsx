"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { Menu, PanelLeft } from "lucide-react";
import { Sidebar } from "./Sidebar";
import { SidebarLogo } from "./SidebarLogo";

/** Wide enough to keep the sidebar docked beside the page (Tailwind's xl). */
const DOCK_QUERY = "(min-width: 1280px)";
const PREF_KEY = "nav:sidebar";

/**
 * Works like Claude's sidebar. On a wide window it sits docked beside the
 * page and can be collapsed (remembered). On a narrower window (half screen)
 * it stays hidden and slides in over the page when opened, so it never
 * squeezes the text. Ctrl/Cmd+B toggles it anywhere. Phones keep the top bar.
 */
export function MobileShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  // Before the window size is known (first paint), CSS alone decides:
  // docked from xl up, hidden below. That avoids a flash on half screen.
  const [wide, setWide] = useState<boolean | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [overlayOpen, setOverlayOpen] = useState(false);

  useEffect(() => {
    try {
      setCollapsed(window.localStorage.getItem(PREF_KEY) === "collapsed");
    } catch {
      /* no storage */
    }
    const query = window.matchMedia(DOCK_QUERY);
    const update = () => {
      setWide(query.matches);
      setOverlayOpen(false);
    };
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);

  const docked = wide === null ? null : wide && !collapsed;

  const setCollapsedPref = useCallback((value: boolean) => {
    setCollapsed(value);
    try {
      window.localStorage.setItem(PREF_KEY, value ? "collapsed" : "docked");
    } catch {
      /* no storage */
    }
  }, []);

  const toggle = useCallback(() => {
    if (wide) setCollapsedPref(!collapsed);
    else setOverlayOpen((v) => !v);
  }, [wide, collapsed, setCollapsedPref]);

  const hide = useCallback(() => {
    if (overlayOpen) setOverlayOpen(false);
    else if (wide) setCollapsedPref(true);
  }, [overlayOpen, wide, setCollapsedPref]);

  // Picking a page closes the slide-over.
  useEffect(() => {
    setOverlayOpen(false);
  }, [pathname]);

  // Ctrl/Cmd+B anywhere, like Claude. Escape closes the slide-over.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "b") {
        if ((e.target as HTMLElement | null)?.isContentEditable) return;
        e.preventDefault();
        toggle();
      } else if (e.key === "Escape" && overlayOpen) {
        setOverlayOpen(false);
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [toggle, overlayOpen]);

  // Phones: stop the page scrolling behind the open drawer.
  useEffect(() => {
    if (!overlayOpen || window.matchMedia("(min-width: 768px)").matches) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, [overlayOpen]);

  const toggleLabel = "Show sidebar (Ctrl+B)";

  return (
    <div className="flex h-screen bg-surface text-ink supports-[height:100dvh]:h-[100dvh]">
      <Sidebar docked={docked} overlayOpen={overlayOpen} onHide={hide} hideLabel="Hide sidebar (Ctrl+B)" />

      {overlayOpen && <div className="fixed inset-0 z-30 bg-black/30 md:bg-black/20" onClick={() => setOverlayOpen(false)} aria-hidden="true" />}

      {/* Show-sidebar button for tablet and desktop when the sidebar is out of the way. */}
      {docked !== true && !overlayOpen ? (
        <button
          type="button"
          onClick={toggle}
          title={toggleLabel}
          aria-label={toggleLabel}
          aria-expanded={false}
          className={`fixed left-3 top-3 z-30 hidden h-9 w-9 items-center justify-center rounded-md text-ink-secondary transition-colors hover:bg-surface-3 hover:text-ink md:flex ${
            docked === null ? "xl:hidden" : ""
          }`}
        >
          <PanelLeft className="h-5 w-5" strokeWidth={1.5} />
        </button>
      ) : null}

      <main className="min-w-0 flex-1 overflow-y-auto">
        <div className="sticky top-0 z-20 flex items-center gap-2 bg-surface-sidebar text-ink-inverse px-3 h-14 border-b border-surface-sidebar-active md:hidden">
          <button
            type="button"
            onClick={() => setOverlayOpen(true)}
            className="-ml-1 p-2 rounded-sm hover:bg-surface-sidebar-active/60 active:bg-surface-sidebar-active transition-colors"
            aria-label="Open navigation menu"
            aria-expanded={overlayOpen}
          >
            <Menu className="h-5 w-5" strokeWidth={2} />
          </button>
          <SidebarLogo />
        </div>

        <div
          className={`mx-auto max-w-[1480px] px-4 py-6 md:pr-8 md:py-8 ${
            docked === null ? "md:pl-16 xl:pl-8" : docked ? "md:pl-8" : "md:pl-16"
          }`}
        >
          {children}
        </div>
      </main>
    </div>
  );
}
