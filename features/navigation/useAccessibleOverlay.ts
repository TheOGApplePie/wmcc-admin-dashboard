"use client";

import { useEffect, useRef } from "react";

let scrollLocks = 0;
let previousOverflow = "";

/** Focus and keyboard behavior for overlays that can contain other overlays. */
export function useAccessibleOverlay<T extends HTMLElement = HTMLElement>(onClose: () => void, enabled = true) {
  const ref = useRef<T>(null);
  const close = useRef(onClose);
  useEffect(() => { close.current = onClose; }, [onClose]);
  useEffect(() => {
    const root = ref.current;
    if (!enabled || !root) return;
    const previous = document.activeElement;
    if (scrollLocks++ === 0) { previousOverflow = document.body.style.overflow; document.body.style.overflow = "hidden"; }
    root.focus();
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || document.querySelector("dialog[open]")) return;
      const overlays = [...document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]')];
      if (overlays.at(-1) !== root) return;
      if (event.key === "Escape") { event.preventDefault(); close.current(); return; }
      if (event.key !== "Tab") return;
      const focusable = [...root.querySelectorAll<HTMLElement>('a[href],button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex]:not([tabindex="-1"]):not(:disabled)')].filter(element => element.getClientRects().length > 0);
      if (!focusable.length) { event.preventDefault(); root.focus(); return; }
      const active = document.activeElement;
      if (event.shiftKey && (active === focusable[0] || !root.contains(active))) { event.preventDefault(); focusable.at(-1)?.focus(); }
      else if (!event.shiftKey && (active === focusable.at(-1) || !root.contains(active))) { event.preventDefault(); focusable[0].focus(); }
    };
    document.addEventListener("keydown", keydown);
    return () => {
      document.removeEventListener("keydown", keydown);
      scrollLocks--;
      if (scrollLocks === 0) document.body.style.overflow = previousOverflow;
      const top = [...document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]')].at(-1);
      if (previous instanceof HTMLElement && previous.isConnected && (!top || top.contains(previous))) previous.focus();
    };
  }, [enabled]);
  return ref;
}
