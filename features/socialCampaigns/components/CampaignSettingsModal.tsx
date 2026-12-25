"use client";

import { useCampaignEditorOptions } from "./useCampaignEditorOptions";
import ApplyDefaultImagesDialog from "./ApplyDefaultImagesDialog";
import PlatformDefaultFields from "./PlatformDefaultFields";
import CopyPostDetailsModal from "./CopyPostDetailsModal";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import toast from "react-hot-toast";
import { updateSocialCampaign } from "@/actions/socialCampaigns";
import { UpdateCampaignZod } from "@/app/schemas/socialCampaigns";
import { useNavigationGuard } from "@/features/navigation/UnsavedChangesProvider";
import { changedDefaultImages, defaultForChannel } from "../lib/platformDefaults";
import type {
  SocialCampaign,
  SocialPostChannel,
  PlatformDefaults,
} from "@/app/schemas/socialCampaigns";

const CHANNELS: Array<{ value: SocialPostChannel; label: string }> = [
  { value: "instagram_feed", label: "Instagram Feed" },
  { value: "instagram_story", label: "Instagram Story" },
  { value: "instagram_reel", label: "Instagram Reel" },
  { value: "whatsapp", label: "WhatsApp" },
  { value: "tiktok_reel", label: "TikTok Reel" },
];

export default function CampaignSettingsForm({
  campaign,
  canEdit,
  canPublish,
}: Readonly<{
  campaign: SocialCampaign;
  canEdit: boolean;
  canPublish: boolean;
}>) {
  const [form, setForm] = useState(campaign);
  const [baseline, setBaseline] = useState(() => JSON.stringify(campaign));
  const router = useRouter();
  const [copyPlatform, setCopyPlatform] = useState<keyof PlatformDefaults | null>(null);
  const [defaultsReady, setDefaultsReady] = useState(Object.keys(campaign.platform_defaults ?? {}).length > 0);
  const changeDefaults = useCallback((value: PlatformDefaults, initialized?: boolean) => {
    setForm(current => ({...current,platform_defaults:value}));
    if (initialized) setBaseline(current => JSON.stringify({ ...JSON.parse(current), platform_defaults: value }));
  }, []);
  const [saving, setSaving] = useState(false);
  const [confirmImages, setConfirmImages] = useState(false);
  const register = useNavigationGuard()?.register;
  const dirty = JSON.stringify(form) !== baseline;
  const editable = canEdit && campaign.status !== "archived" && !(campaign.social_campaign_approval_handoffs?.status === "pending" && !canPublish);
  const mayChangePolicy = campaign.social_campaign_approval_handoffs?.status !== "pending" && (campaign.status !== "active" || canPublish);
  const savedDefaults = JSON.parse(baseline) as SocialCampaign;
  const hasChangedImages = editable && mayChangePolicy && savedDefaults.event_id === form.event_id
    && changedDefaultImages(savedDefaults.platform_defaults, form.platform_defaults).length > 0;
  useEffect(() => {
    register?.("campaign-settings", { dirty, busy: saving, discard: () => {} });
    return () => register?.("campaign-settings", null);
  }, [register, dirty, saving]);
  const { options, load } = useCampaignEditorOptions(campaign.id);
  const availableEvents = options?.events ?? (campaign.events && campaign.event_id ? [{
    id: campaign.event_id, title: campaign.events.title, publication_status: campaign.events.publication_status,
    is_recurring: campaign.events.event_schedules.some(schedule => schedule.recurrence_rule_id !== null),
  }] : []);
  const adminUsers = options?.adminUsers ?? [];
  const toggleChannel = (channel: SocialPostChannel) =>
    setForm((current) => ({
      ...current,
      default_channels: current.default_channels.includes(channel)
        ? current.default_channels.filter((item) => item !== channel)
        : [...current.default_channels, channel],
    }));
  const save = async (applyToScheduled: boolean) => {
    setSaving(true);
    try {
      const input = {
        id: form.id,
        version: form.version,
        platform_defaults: form.platform_defaults,
        apply_to_scheduled: hasChangedImages && applyToScheduled,
        name: form.name,
        description: form.description,
        event_id: form.event_id,
        starts_on: form.starts_on,
        ends_on: form.ends_on,
        default_channels: form.default_channels,
        default_assigned_to: form.default_assigned_to,
        status: form.status,
      };
      const validation = UpdateCampaignZod.safeParse(input);
      if (!validation.success) return toast.error(validation.error.issues[0].message);
      const result = await updateSocialCampaign(input);
      setSaving(false);
      if (result?.data?.error) return toast.error(result.data.error);
      if (!result?.data?.data) return toast.error(result?.serverError || "Could not save settings. Reload if another administrator changed this campaign.");
      const { campaign: saved, updatedPosts } = result.data.data;
      setBaseline(JSON.stringify(saved));
      setForm(saved);
      router.refresh();
      toast.success(input.apply_to_scheduled
        ? `Campaign settings saved. Scheduled post images updated: ${updatedPosts}.`
        : "Campaign settings updated.");
    } catch {
      toast.error("Could not save settings. Your edits are retained.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <section
      aria-labelledby="campaign-settings-title"
      className="rounded-2xl border border-line bg-surface p-6 shadow-sm"
    >
      <div className="mb-5">
        <h2
          id="campaign-settings-title"
          className="text-xl font-semibold text-ink"
        >
          Campaign settings
        </h2>
        <p className="text-sm text-muted">
          Defaults apply to newly generated posts.
        </p>
      </div>
      <fieldset
        disabled={!editable || saving}
        className="grid gap-4 disabled:opacity-75 md:grid-cols-2"
      >
        <label className="flex flex-col gap-1 text-sm font-medium text-ink md:col-span-2">
          Name
          <input
            value={form.name}
            onChange={(event) => setForm({ ...form, name: event.target.value })}
            className="rounded-xl border border-line bg-white px-3 py-2 font-normal"
          />
        </label>
        <label className="flex flex-col gap-1 text-sm font-medium text-ink md:col-span-2">
          Description
          <textarea
            value={form.description}
            onChange={(event) =>
              setForm({ ...form, description: event.target.value })
            }
            rows={3}
            className="rounded-xl border border-line bg-white px-3 py-2 font-normal"
          />
        </label>
        <label className="flex flex-col gap-1 text-sm font-medium text-ink md:col-span-2">
          Linked event
          <select
            onFocus={() => { if (canEdit) void load(); }}
            disabled={!mayChangePolicy}
            value={form.event_id ?? ""}
            onChange={(event) =>
              setForm({
                ...form,
                event_id: event.target.value
                  ? Number(event.target.value)
                  : null,
              })
            }
            className="rounded-xl border border-line bg-white px-3 py-2 font-normal"
          >
            <option value="">Standalone campaign</option>
            {availableEvents.map((event) => (
              <option key={event.id} value={event.id}>
                {event.title}
                {event.publication_status !== "published"
                  ? ` · ${event.publication_status}`
                  : ""}
                {event.is_recurring ? " · recurring" : ""}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm font-medium text-ink">
          Starts
          <input
            type="date"
            value={form.starts_on ?? ""}
            disabled={Boolean(form.event_id)}
            onChange={(event) =>
              setForm({ ...form, starts_on: event.target.value || null })
            }
            className="rounded-xl border border-line bg-white px-3 py-2 font-normal"
          />
        </label>
        <label className="flex flex-col gap-1 text-sm font-medium text-ink">
          Ends
          <input
            type="date"
            value={form.ends_on ?? ""}
            disabled={Boolean(form.event_id)}
            onChange={(event) =>
              setForm({ ...form, ends_on: event.target.value || null })
            }
            className="rounded-xl border border-line bg-white px-3 py-2 font-normal"
          />
        </label>
        <label className="flex flex-col gap-1 text-sm font-medium text-ink">
          Status
          <select
            disabled
            value={form.status}
            className="rounded-xl border border-line bg-white px-3 py-2 font-normal"
          >
            <option value="draft">Draft</option>
            <option
              value="active"
              disabled={Boolean(
                form.event_id &&
                availableEvents.find((event) => event.id === form.event_id)
                  ?.publication_status !== "published",
              )}
            >
              Active
            </option>
            <option value="paused">Paused</option>
            <option value="completed">Completed</option>
            <option value="archived">Archived</option>
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm font-medium text-ink">
          Default assignee
          <select
            onFocus={() => { if (canEdit) void load(); }}
            value={form.default_assigned_to ?? ""}
            onChange={(event) =>
              setForm({
                ...form,
                default_assigned_to: event.target.value || null,
              })
            }
            className="rounded-xl border border-line bg-white px-3 py-2 font-normal"
          >
            <option value="">Unassigned</option>
            {form.default_assigned_to && !adminUsers.some(user => user.id === form.default_assigned_to) && (
              <option value={form.default_assigned_to}>Current assignee</option>
            )}
            {adminUsers.map((user) => (
              <option key={user.id} value={user.id}>
                {user.email}
              </option>
            ))}
          </select>
        </label>
        <fieldset disabled={!mayChangePolicy} className="md:col-span-2 disabled:opacity-60">
          <legend className="mb-2 text-sm font-medium text-ink">
            Default platforms
          </legend>
          <div className="flex flex-wrap gap-2">
            {CHANNELS.map((channel) => (
              <button
                key={channel.value}
                type="button"
                onClick={() => toggleChannel(channel.value)}
                className={`rounded-full border px-3 py-1.5 text-xs font-semibold ${form.default_channels.includes(channel.value) ? "border-teal bg-teal-soft text-teal-dark" : "border-line text-muted"}`}
              >
                {channel.label}
              </button>
            ))}
          </div>
        </fieldset>
        {editable && mayChangePolicy ? <fieldset className="md:col-span-2"><PlatformDefaultFields value={form.platform_defaults} eventId={form.event_id} channels={form.default_channels} onChange={changeDefaults} onReady={setDefaultsReady} onCopy={setCopyPlatform} /></fieldset> : <div className="space-y-2 md:col-span-2"><h3 className="font-semibold">Platform defaults</h3>{form.default_channels.length ? form.default_channels.map(channel => { const content = defaultForChannel(form.platform_defaults ?? {}, channel); return <div key={channel} className="rounded-lg border border-line p-3 text-sm"><p className="font-semibold">{CHANNELS.find(item => item.value === channel)?.label}</p><p className="mt-1 whitespace-pre-wrap text-muted">{content?.message || "No message"}</p><p className="mt-1 text-xs text-muted">{content?.poster ? "Media selected" : "No media selected"}</p></div>; }) : <p className="text-sm text-muted">No default platforms selected.</p>}</div>}
      </fieldset>
      {editable && !mayChangePolicy && <p className="mt-3 text-xs text-amber-800">{campaign.social_campaign_approval_handoffs?.status === "pending" ? "Request revisions before changing the event, platforms, or defaults." : "Publishing permission is required to change active campaign platforms or defaults."}</p>}
      {editable && (!form.name.trim() || (mayChangePolicy && !defaultsReady)) && <p role="status" className="mt-3 text-xs text-muted">{!form.name.trim() ? "Add a campaign name before saving." : "Wait for the platform defaults to load before saving."}</p>}
      <div className="mt-6 flex items-center justify-between gap-2">
        {!editable && (
          <p className="text-xs text-muted">
            {campaign.status === "archived" ? "Archived campaigns are read-only." : campaign.social_campaign_approval_handoffs?.status === "pending" ? "A publisher must request revisions before you can edit this submitted campaign." : "You have read-only access to campaign settings."}
          </p>
        )}
        <div className="ml-auto">
          {editable && (
            <button
              type="button"
              disabled={saving || (mayChangePolicy && !defaultsReady) || !form.name.trim()}
              onClick={() => { if (hasChangedImages) setConfirmImages(true); else void save(false); }}
              className="rounded-xl bg-teal px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
            >
              {saving ? "Saving…" : "Save settings"}
            </button>
          )}
        </div>
      </div>
      {confirmImages && <ApplyDefaultImagesDialog canPublish={canPublish}
        onCancel={() => setConfirmImages(false)}
        onDecide={apply => { setConfirmImages(false); void save(apply); }} />}
      {copyPlatform && form.platform_defaults?.[copyPlatform] && <CopyPostDetailsModal
        source={{campaign_id:form.id,post_title:`${copyPlatform} defaults`,channel:copyPlatform === "instagram" ? "instagram_feed" : copyPlatform === "tiktok" ? "tiktok_reel" : copyPlatform}}
        platform={copyPlatform.startsWith("instagram") ? "instagram" : copyPlatform.startsWith("tiktok") ? "tiktok" : "whatsapp"} canPublish={canPublish}
        details={{caption:form.platform_defaults[copyPlatform]!.message,media_items:form.platform_defaults[copyPlatform]!.poster ? [form.platform_defaults[copyPlatform]!.poster!] : [],hashtags:[]}}
        onClose={() => setCopyPlatform(null)} onCopied={() => { setCopyPlatform(null); router.refresh(); toast.success("Content copied. Posts require approval.");}} />}
    </section>
  );
}
