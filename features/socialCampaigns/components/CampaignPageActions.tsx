"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { SocialCalendarPost, SocialCampaign } from "@/app/schemas/socialCampaigns";
import CampaignCalendarSection from "./CampaignCalendarSection";
import CampaignSettingsForm from "./CampaignSettingsModal";
import CampaignSettingsDrawer from "./CampaignSettingsDrawer";
import { useNavigationGuard } from "@/features/navigation/UnsavedChangesProvider";

export default function CampaignPageActions({ initialCampaign, initialDeliveries, canEdit, canPublish, canDelete }: Readonly<{
  initialCampaign: SocialCampaign; initialDeliveries: SocialCalendarPost[];
  canEdit: boolean; canPublish: boolean; canDelete: boolean;
}>) {
  const router = useRouter();
  const [campaign, setCampaign] = useState(initialCampaign);
  const [deliveries, setDeliveries] = useState(initialDeliveries);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const guard = useNavigationGuard();
  const closeSettings = () => { if (guard) guard.request(() => setSettingsOpen(false), ["campaign-settings"]); else setSettingsOpen(false); };

  return <>
    <section className="rounded-2xl border border-line bg-surface p-4"><div className="flex flex-wrap items-start justify-between gap-3"><div><h2 className="font-semibold">Campaign details</h2><p className="mt-1 text-sm text-muted">{campaign.description || "No description"}</p><p className="mt-2 text-xs text-muted">{campaign.events?.title ?? "Standalone campaign"} · {campaign.status}</p></div><button type="button" onClick={() => setSettingsOpen(true)} className="rounded-xl border border-teal px-4 py-2 text-sm font-semibold text-teal">{canEdit ? "Edit settings" : "View settings"}</button></div></section>
    {settingsOpen && <CampaignSettingsDrawer onClose={closeSettings}><CampaignSettingsForm onPostsCopied={posts => { const changed = new Map(posts.map(post => [post.id,post])); setDeliveries(current => current.map(post => changed.get(post.id) ?? post)); }} campaign={campaign} canEdit={canEdit} canPublish={canPublish} onSaved={(updated) => { setCampaign(updated); setSettingsOpen(false); router.refresh(); }} /></CampaignSettingsDrawer>}
    <CampaignCalendarSection campaign={campaign} deliveries={deliveries} canEdit={canEdit} canPublish={canPublish} canDelete={canDelete} onDeliveriesChanged={setDeliveries} />
  </>;
}
