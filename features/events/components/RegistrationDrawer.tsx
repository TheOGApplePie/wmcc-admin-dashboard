"use client";

import { createContext, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { getRegistrationDetails } from "@/actions/registrationDetails";
import { formatRegistrationTimestamp } from "@/app/utils/date";
import { useAccessibleOverlay } from "@/features/navigation/useAccessibleOverlay";
import { RegistrationFields } from "./RegistrationFields";

type Details = { id: string; createdAt: string | null; submission: unknown };
export const RegistrationSelection = createContext<{ id: string | null; open: (id: string) => void } | null>(null);

export function RegistrationDrawer({ eventId, children }: Readonly<{ eventId: number; children: ReactNode }>) {
  const [id, setId] = useState<string | null>(null);
  const [details, setDetails] = useState<Details | null>(null);
  const [error, setError] = useState(false);
  const cache = useRef(new Map<string, Details>());
  const request = useRef(0);
  const close = () => { request.current++; setId(null); };
  const ref = useAccessibleOverlay(close, id !== null);

  async function open(id: string) {
    const current = ++request.current;
    setId(id);
    setError(false);
    const cached = cache.current.get(id);
    setDetails(cached ?? null);
    if (cached) return;
    try {
      const result = await getRegistrationDetails({ eventId, id });
      const data = result?.data?.data;
      if (current !== request.current) return;
      if (!data) { setError(true); return; }
      cache.current.set(id, data);
      setDetails(data);
    } catch {
      if (current === request.current) setError(true);
    }
  }

  return (
    <RegistrationSelection.Provider value={{ id, open: id => void open(id) }}>
      {children}
      {id !== null && createPortal(
        <div className="fixed inset-0 z-50 flex justify-end bg-black/40">
          <aside ref={ref} role="dialog" aria-modal="true" aria-labelledby="registration-details-title" tabIndex={-1}
            className="flex h-dvh w-full max-w-xl flex-col bg-surface shadow-xl focus:outline-none">
            <div className="flex items-center justify-between gap-4 border-b border-line p-5">
              <h3 id="registration-details-title" className="font-semibold">Registration {id}</h3>
              <button type="button" onClick={close} className="rounded-lg border border-line px-3 py-2 text-sm">Close</button>
            </div>
            <div className="min-h-0 overflow-y-auto p-5">
              {details ? <>
                <p className="mb-4 text-sm text-muted">Created {formatRegistrationTimestamp(details.createdAt)}</p>
                <RegistrationFields registration={details.submission} />
              </> : null}
              {error && <div role="alert">
                <p>This registration could not be loaded.</p>
                <button type="button" onClick={() => void open(id)} className="mt-2 font-semibold text-teal">Retry</button>
              </div>}
              {!details && !error && <p role="status">Loading registration…</p>}
            </div>
          </aside>
        </div>, document.body)}
    </RegistrationSelection.Provider>
  );
}
