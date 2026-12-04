"use client";

import { useRef, useState } from "react";
import toast from "react-hot-toast";
import { getCampaignEventOptions, getSocialAdminUsers } from "@/actions/socialCampaigns";
import type { AdminUserOption, CampaignEventOption } from "@/app/schemas/socialCampaigns";

export function useCampaignEditorOptions(campaignId?: string) {
  const [options, setOptions] = useState<{ events: CampaignEventOption[]; adminUsers: AdminUserOption[] } | null>(null);
  const pending = useRef(false);

  async function load() {
    if (pending.current || options) return;
    pending.current = true;
    try {
      const [events, users] = await Promise.all([getCampaignEventOptions({ campaignId }), getSocialAdminUsers()]);
      if (!events?.data?.data || !users?.data?.data || events.data.error || users.data.error)
        throw new Error("Could not load campaign options.");
      setOptions({ events: events.data.data, adminUsers: users.data.data });
    } catch {
      toast.error("Could not load campaign options. Try again.");
    } finally {
      pending.current = false;
    }
  }

  return { options, load };
}
