import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { createServiceClient } from "@/utils/supabase/serviceRole";

const suppression = {
  "subscriber.unsubscribed": "unsubscribed",
  "subscriber.bounced": "bounced",
  "subscriber.spam_reported": "junk",
} as const;
const eventType = z.enum(["subscriber.unsubscribed", "subscriber.bounced", "subscriber.spam_reported"]);
const subscriber = z.object({ id: z.string().regex(/^\d{1,30}$/), email: z.email().max(254) });
const eventSchema = z.union([
  subscriber.extend({ event: eventType }),
  z.object({ type: eventType, subscriber }).transform(data => ({ event: data.type, ...data.subscriber })),
]);

export async function POST(request: Request) {
  const secret = process.env.MAILERLITE_WEBHOOK_SECRET;
  if (!secret) return new Response(null, { status: 503 });
  const signature = request.headers.get("signature");
  if (!signature || !/^[a-f\d]{64}$/i.test(signature)) return new Response(null, { status: 401 });

  const reader = request.body?.getReader();
  if (!reader) return new Response(null, { status: 400 });
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > 64 * 1024) {
      await reader.cancel();
      return new Response(null, { status: 413 });
    }
    chunks.push(value);
  }
  const raw = Buffer.concat(chunks);
  const expected = createHmac("sha256", secret).update(raw).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature, "hex"))) {
    return new Response(null, { status: 401 });
  }

  let json: unknown;
  try {
    json = JSON.parse(raw.toString("utf8"));
  } catch {
    return new Response(null, { status: 400 });
  }
  const payload = eventSchema.safeParse(json);
  if (!payload.success) {
    console.warn("Unsupported MailerLite suppression webhook payload");
    return new Response(null, { status: 422 });
  }
  const { error } = await createServiceClient().rpc("suppress_mailerlite_contact", {
    p_email: payload.data.email,
    p_provider_id: payload.data.id,
    p_status: suppression[payload.data.event],
  });
  if (error) {
    console.error("MailerLite suppression update failed", { code: error.code });
    return new Response(null, { status: 503 });
  }
  return new Response(null, { status: 204 });
}
