"use client";

import { useAccessibleOverlay } from "@/features/navigation/useAccessibleOverlay";

export default function CampaignSettingsDrawer({ children, onClose }: Readonly<{ children: React.ReactNode; onClose: () => void }>) {
  const ref = useAccessibleOverlay(onClose);
  return <div className="fixed inset-0 z-50 flex justify-end bg-black/45" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <aside ref={ref} role="dialog" aria-modal="true" aria-labelledby="campaign-settings-title" tabIndex={-1} className="h-dvh w-full max-w-2xl overflow-y-auto bg-canvas p-4 shadow-2xl outline-none sm:p-6">
      <div className="sticky top-0 z-10 mb-3 flex justify-end bg-canvas py-2"><button type="button" onClick={onClose} className="rounded-lg border border-line bg-surface px-3 py-2 text-sm font-semibold">Close settings</button></div>
      {children}
    </aside>
  </div>;
}
