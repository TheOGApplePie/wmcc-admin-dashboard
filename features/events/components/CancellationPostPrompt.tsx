"use client";
import { useState } from "react";
import { useCan } from "@/store/hooks";
import ManualPostModal from "@/features/socialCampaigns/components/ManualPostModal";
import type { CampaignStatus } from "@/app/schemas/socialCampaigns";
import type { Campaign } from "../lib/eventManagement";
import { useAccessibleOverlay } from "@/features/navigation/useAccessibleOverlay";

export function CancellationPostPrompt({ campaign, requestId, eventTitle, onClose }: Readonly<{
  campaign: Campaign; requestId: string; eventTitle: string; onClose: () => void;
}>) {
  const canEdit = useCan("social.edit");
  const canPublish = useCan("social.publish");
  const [action, setAction] = useState<"schedule" | "now" | null>(null);
  const [created, setCreated] = useState(false);
  const overlayRef = useAccessibleOverlay(onClose, !action);
  if (action) return <ManualPostModal campaigns={[{ ...campaign, status: campaign.status as CampaignStatus }]}
    initialCampaignId={campaign.id} initialDate={null} canEdit={canEdit} canPublish={canPublish}
    cancellationRequestId={requestId} cancellationTitle={`Cancellation: ${eventTitle}`.slice(0, 120)} cancellationAction={action}
    onCreated={() => setCreated(true)} onClose={() => setAction(null)} />;
  return <div className="fixed inset-0 z-50 grid place-items-center bg-black/45 p-4" role="presentation">
    <section ref={overlayRef} role="dialog" aria-modal="true" aria-labelledby="cancellation-post-title" tabIndex={-1} className="w-full max-w-lg rounded-2xl bg-surface p-6 shadow-xl outline-none">
      <h2 id="cancellation-post-title" className="text-lg font-semibold text-ink">Prepare a cancellation post?</h2>
      <p className="mt-2 text-sm text-muted">This event is linked to {campaign.name}. You can schedule or publish a cancellation message, or skip it. Choose one channel at a time.</p>
      {(!canEdit || !canPublish) && <p className="mt-2 text-sm text-amber-800">Social edit and publish permissions are required to schedule or publish.</p>}
      <div className="mt-5 flex flex-wrap gap-2">
        <button type="button" disabled={!canEdit || !canPublish} onClick={() => setAction("schedule")} className="rounded-xl bg-teal px-4 py-2 text-sm font-semibold text-white disabled:opacity-40">Schedule</button>
        <button type="button" disabled={!canEdit || !canPublish} onClick={() => setAction("now")} className="rounded-xl border border-teal px-4 py-2 text-sm font-semibold text-teal disabled:opacity-40">Post now</button>
        <button type="button" onClick={onClose} className="rounded-xl border border-line px-4 py-2 text-sm font-semibold">{created ? "Done" : "Skip"}</button>
      </div>
    </section>
  </div>;
}
