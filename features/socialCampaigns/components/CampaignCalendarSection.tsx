"use client";
import { useState } from "react";
import toast from "react-hot-toast";
import { getCampaignSuppressions, getSocialCalendarPosts, refreshApprovedCampaign } from "@/actions/socialCampaigns";
import type { SocialCalendarPost, SocialCampaign } from "@/app/schemas/socialCampaigns";
import SocialPostsCalendar from "./SocialPostsCalendar";

export default function CampaignCalendarSection({ campaign, deliveries, canEdit, canPublish, canDelete, onDeliveriesChanged }: Readonly<{
  campaign: SocialCampaign; deliveries: SocialCalendarPost[]; canEdit: boolean; canPublish: boolean; canDelete: boolean;
  onDeliveriesChanged: (deliveries: SocialCalendarPost[]) => void;
}>) {
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [calendarRefresh, setCalendarRefresh] = useState(0);
  const [editingDelivery, setEditingDelivery] = useState<SocialCalendarPost | null>(null);
  type SuppressionData = NonNullable<NonNullable<Awaited<ReturnType<typeof getCampaignSuppressions>>>["data"]>["data"];
  const [suppressed, setSuppressed] = useState<NonNullable<SuppressionData>["rows"]>([]);
  const [suppressedPage, setSuppressedPage] = useState(0);
  const [hasMoreSuppressed, setHasMoreSuppressed] = useState(false);
  const refresh = async () => {
    setWorking(true); setError("");
    try {
      const result = await refreshApprovedCampaign({ id: campaign.id });
      if (!result?.data?.data || result.data.error) throw new Error(result?.data?.error || result?.serverError || "Could not refresh the schedule.");
      const refreshed = await getSocialCalendarPosts({ campaignId: campaign.id });
      if (!refreshed?.data?.data || refreshed.data.error) throw new Error("The schedule was refreshed, but the posts could not be reloaded.");
      onDeliveriesChanged(refreshed.data.data); setCalendarRefresh(value => value + 1);
      const { inserted, held } = result.data.data;
      toast.success(`${inserted} new post${inserted === 1 ? "" : "s"} generated${held ? `; ${held} need review` : ""}.`);
    } catch (failure) { setError(failure instanceof Error ? failure.message : "Could not refresh the schedule."); }
    finally { setWorking(false); }
  };
  const loadSuppressed = async () => {
    setWorking(true); setError("");
    try {
      const result = await getCampaignSuppressions({ id: campaign.id, page: suppressedPage + 1 });
      if (!result?.data?.data || result.data.error) throw new Error(result?.data?.error || result?.serverError || "Could not load suppressed reminders.");
      setSuppressed(current => [...current, ...result.data!.data!.rows]);
      setSuppressedPage(page => page + 1); setHasMoreSuppressed(result.data.data.hasMore);
    } catch (failure) { setError(failure instanceof Error ? failure.message : "Could not load suppressed reminders."); }
    finally { setWorking(false); }
  };
  return <section aria-labelledby="schedule-review-title" className="space-y-4">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div><h2 id="schedule-review-title" className="text-xl font-semibold text-ink">Campaign calendar</h2>
          <p className="text-sm text-muted">{campaign.status === "active" ? "Future reminders follow the approved policy." : "Review planned posts before approval."} Highlighted posts belong to this campaign.</p></div>
      </div>
      {campaign.event_id && campaign.status === "active" && canEdit && canPublish && <button type="button" disabled={working} onClick={refresh} className="mb-4 rounded-xl bg-teal px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">{working ? "Refreshing…" : "Refresh future suggestions"}</button>}
      {error && <p role="alert" className="mb-4 text-sm text-red-700">{error}</p>}
      {campaign.event_id && <div className="mb-4 rounded-xl border border-line bg-surface p-3 text-sm">
        <button type="button" disabled={working || (suppressedPage > 0 && !hasMoreSuppressed)} onClick={loadSuppressed} className="font-semibold underline disabled:opacity-50">{suppressedPage ? hasMoreSuppressed ? "Load more suppressed reminders" : "All suppressed reminders loaded" : "Show suppressed reminders"}</button>
        {suppressedPage > 0 && !suppressed.length && <p className="mt-2 text-muted">No suppressed reminders in the current planning window.</p>}
        {suppressed.length > 0 && <ul className="mt-2 max-h-48 space-y-1 overflow-y-auto text-xs text-muted">{suppressed.map(item => <li key={`${item.source_schedule_id}:${item.source_date}:${item.milestone}:${item.channel}`}>{item.channel} · T−{item.milestone} for {item.source_date} · {item.reason}{item.retained_source_date ? `; retained occurrence ${item.retained_source_date}` : ""}</li>)}</ul>}
      </div>}
      <SocialPostsCalendar deliveries={deliveries} refreshKey={calendarRefresh} campaignId={null} highlightCampaignId={campaign.id} linkedEventId={campaign.event_id}
        canEdit={canEdit} canPublish={canPublish} canDelete={canDelete} onCopied={onDeliveriesChanged}
        onUpdated={updated => onDeliveriesChanged(deliveries.map(item => item.id === updated.id ? updated : item))}
        onDeleted={id => onDeliveriesChanged(deliveries.filter(item => item.id !== id))}
        editingDelivery={editingDelivery} onEditDelivery={setEditingDelivery} onCloseEditor={() => setEditingDelivery(null)} />
    </section>;
}
