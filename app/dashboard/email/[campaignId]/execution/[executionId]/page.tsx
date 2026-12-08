import Link from "next/link";
import { notFound } from "next/navigation";
import { z } from "zod";
import { requireViewerPermission } from "@/features/access/server";
import { createClient } from "@/utils/supabase/server";

export default async function EmailExecutionPreview({ params }: Readonly<{
  params: Promise<{ campaignId: string; executionId: string }>;
}>) {
  await requireViewerPermission("email", "view");
  const ids = z.object({ campaignId: z.uuid(), executionId: z.uuid() }).safeParse(await params);
  if (!ids.success) notFound();
  const { campaignId, executionId } = ids.data;
  const supabase = await createClient();
  const { data, error } = await supabase.from("email_executions").select("execution_key,rendered_html,kind")
    .eq("id", executionId).eq("campaign_id", campaignId).in("kind", ["digest","invitation"]).maybeSingle();
  if (error) throw new Error("Unable to load the prepared message.");
  if (!data?.rendered_html) notFound();
  return <div className="mx-auto max-w-4xl space-y-4 p-6">
    <Link href={`/dashboard/email/${campaignId}`} className="text-sm font-semibold text-teal">Back to campaign</Link>
    <h1 className="text-2xl font-bold">{data.kind === "digest" ? "WMCC Digest" : "Recurring invitation"} · {data.execution_key}</h1>
    <iframe title="Prepared email message" sandbox="" srcDoc={data.rendered_html}
      className="min-h-[75vh] w-full rounded-xl border border-line bg-white" />
  </div>;
}
