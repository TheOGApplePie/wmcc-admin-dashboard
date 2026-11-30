"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";

export function RegistrationSelectionLink({ href, number }: Readonly<{ href: string; number: number }>) {
  const query = useSearchParams();
  return (
    <Link href={href} prefetch={false} aria-current={Number(query.get("submission")) === number ? "true" : undefined}
      className="font-semibold text-teal" onNavigate={event => {
        event.preventDefault();
        window.history.pushState(null, "", href);
        document.getElementById("submission-details")?.focus();
      }}>
      {number}<span className="sr-only">: view details</span>
    </Link>
  );
}
