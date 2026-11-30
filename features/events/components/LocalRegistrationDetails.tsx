"use client";

import { useSearchParams } from "next/navigation";
import { RegistrationDetailsPanel } from "./RegistrationDetailsPanel";
import type { Registration } from "../lib/registrants";

export function LocalRegistrationDetails({ rows, offset, clearHref }: Readonly<{
  rows: Registration[];
  offset: number;
  clearHref: string;
}>) {
  const selection = useSearchParams().get("submission");
  const number = Number(selection);
  const index = Number.isSafeInteger(number) ? number - offset - 1 : -1;
  const selected = rows[index] ?? null;
  return <RegistrationDetailsPanel selected={selected} number={number} clearHref={clearHref}
    invalidSelection={Boolean(selection)} onClear={event => {
      event.preventDefault();
      window.history.pushState(null, "", clearHref);
      document.getElementById("submission-details")?.focus();
    }} />;
}
