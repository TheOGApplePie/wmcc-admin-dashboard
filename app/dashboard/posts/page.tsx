import { readCampaigns } from "@/features/socialCampaigns/readCampaigns";
import { createClient } from "@/utils/supabase/server";
import { PageShell } from "@/app/components/ui/PageShell";
import CampaignsClient from "@/features/socialCampaigns/components/CampaignsClient";
import { requireViewerPermission } from "@/features/access/server";

export const dynamic = "force-dynamic";

export default async function SocialCampaignsPage({ searchParams }: Readonly<{ searchParams: Promise<{ status?: string; page?: string }> }>) {
  const params = await searchParams;
  const status = (["all", "current", "draft", "active", "paused", "completed", "archived"] as const).find(value => value === params.status) ?? "current";
  const page = Math.min(100000, Math.max(1, Math.floor(Number(params.page) || 1)));
  const { permissions } = await requireViewerPermission("social", "view");
  const { campaigns, total } = await readCampaigns(await createClient(), status, page);

  return (
    <PageShell title="Social Campaigns" subtitle="Plan and coordinate Instagram, WhatsApp, and TikTok content" noPad>
      <CampaignsClient
        key={`${status}:${page}`}
        statusFilter={status} page={page} total={total}
        initialCampaigns={campaigns}
        calendarDeliveries={[]}
        canEdit={Boolean(permissions["social.edit"])}
        canPublish={Boolean(permissions["social.publish"])}
        canDelete={Boolean(permissions["social.delete"])}
      />
    </PageShell>
  );
}
