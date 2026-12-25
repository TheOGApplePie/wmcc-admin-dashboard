"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import toast from "react-hot-toast";
import { resolveCampaignReview, resolveCampaignScheduleChanges, resolveCampaignEventDefaults } from "@/actions/socialCampaigns";
import ApplyDefaultImagesDialog from "./ApplyDefaultImagesDialog";
import type { SocialCampaign } from "@/app/schemas/socialCampaigns";

export default function CampaignReviewPanel({ campaign, canReview, canEdit }: Readonly<{ campaign: SocialCampaign; canReview: boolean; canEdit: boolean }>) {
  const router = useRouter();
  const [working, setWorking] = useState(false);
  const [confirmImages, setConfirmImages] = useState(false);
  const acknowledge = async () => {
    setWorking(true);
    const result = await resolveCampaignReview({campaign_id: campaign.id, version: campaign.version});
    setWorking(false);
    if (!result?.data || result.data.error) return toast.error(result?.data?.error ?? "Unable to acknowledge changes.");
    toast.success("Campaign changes acknowledged.");
    router.refresh();
  };
  const resolveSchedules = async () => {
    setWorking(true);
    try {
      const result = await resolveCampaignScheduleChanges({ campaign_id: campaign.id, version: campaign.version });
      if (!result?.data || result.data.error) throw new Error(result?.data?.error || result?.serverError || "Unable to acknowledge schedule changes.");
      toast.success("Schedule changes acknowledged. Held posts still need approval."); router.refresh();
    } catch (error) { toast.error(error instanceof Error ? error.message : "Unable to acknowledge schedule changes."); }
    finally { setWorking(false); }
  };
  const resolveDefaults = async (choice: "keep" | "update", applyToScheduled = false) => {
    setWorking(true);
    try {
      const result = await resolveCampaignEventDefaults({ campaign_id: campaign.id, version: campaign.version, choice, apply_to_scheduled: choice === "update" && applyToScheduled });
      if (!result?.data || result.data.error) throw new Error(result?.data?.error || result?.serverError || "Unable to review defaults.");
      const count = result.data.data?.updatedPosts ?? 0;
      let notice = choice === "keep" ? "Existing defaults retained." : "Defaults updated from the event.";
      if (choice === "update" && applyToScheduled) notice += ` Scheduled post images updated: ${count}.`;
      toast.success(notice);
      router.refresh();
    } catch (error) { toast.error(error instanceof Error ? error.message : "Unable to review defaults."); }
    finally { setWorking(false); }
  };
  return <section className="rounded-2xl border border-amber-300 bg-amber-50 p-4">
    <h2 className="font-semibold text-amber-900">Campaign review required</h2>
    {campaign.needs_review && <><p className="mt-1 text-sm text-amber-800">{campaign.review_reason}</p>
      <p className="mt-2 text-sm text-amber-800">Affected posts are held as drafts. Review their content and dates, then approve each post for publishing.</p>
      {canReview && <button type="button" disabled={working} onClick={acknowledge} className="mt-3 rounded-lg bg-amber-800 px-3 py-2 text-xs font-semibold text-white">Acknowledge campaign changes</button>}</>}
    {campaign.schedule_review_pending && <div className="mt-3 text-sm text-amber-800"><p>An event schedule changed. Affected posts are held for review; unrelated posts remain approved.</p>
      {canReview && <button type="button" disabled={working} onClick={resolveSchedules} className="mt-2 rounded-lg border border-amber-800 px-3 py-2 text-xs font-semibold">Acknowledge schedule changes</button>}</div>}
    {campaign.defaults_review_pending && <div className="mt-3 text-sm text-amber-800"><p>The event content or poster changed. Keep your approved defaults, or update them from the event.</p>
      {canReview && canEdit && <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" disabled={working} onClick={() => resolveDefaults("keep")} className="rounded-lg border border-amber-800 px-3 py-2 text-xs font-semibold">Keep defaults</button>
        <button type="button" disabled={working} onClick={() => setConfirmImages(true)} className="rounded-lg bg-amber-800 px-3 py-2 text-xs font-semibold text-white">Update defaults</button>
      </div>}</div>}
    {confirmImages && <ApplyDefaultImagesDialog canPublish={canReview}
      onCancel={() => setConfirmImages(false)}
      onDecide={apply => { setConfirmImages(false); void resolveDefaults("update", apply); }} />}
    {!canReview && <p className="mt-3 text-xs text-amber-700">Publish permission is required to acknowledge these changes.</p>}
  </section>;
}
