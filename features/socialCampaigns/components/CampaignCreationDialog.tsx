"use client";

import { useAccessibleOverlay } from "@/features/navigation/useAccessibleOverlay";

export default function CampaignCreationDialog({ children, onClose }: Readonly<{ children: React.ReactNode; onClose: () => void }>) {
  const dialog = useAccessibleOverlay<HTMLDivElement>(onClose);
  return <div className="fixed inset-0 z-50 grid place-items-center bg-black/45 p-4" role="presentation">
    <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby="campaign-creation-title" tabIndex={-1}
      className="max-h-[92dvh] w-full max-w-5xl overflow-y-auto rounded-2xl bg-surface shadow-xl outline-none">{children}</div>
  </div>;
}

