import "server-only";
import { z } from "zod";

const baseUrl = "https://connect.mailerlite.com/api/";
const providerId = z.string().regex(/^\d{1,30}$/);
const resource = z.object({ id: providerId });
const campaign = resource.extend({ status: z.string() });
const subscriber = resource.extend({ email: z.email(), status: z.string() });
const batchReply = z.object({
  responses: z.array(z.object({ code: z.number().int(), body: z.unknown().optional() })),
});
type BatchRequest = { method: "GET" | "POST" | "DELETE"; path: string };

export class MailerLiteHttpError extends Error {
  constructor(readonly status: number) {
    super(`mailerlite_http_${status}`);
  }
}

export function createMailerLite(token: string, fetcher: typeof fetch = fetch) {
  async function request(method: string, path: string, body?: object) {
    const response = await fetcher(baseUrl + path, {
      method,
      redirect: "error",
      cache: "no-store",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new MailerLiteHttpError(response.status);
    }
    if (response.status === 204) return null;
    return response.json() as Promise<unknown>;
  }

  async function batch(requests: BatchRequest[]) {
    const { responses } = batchReply.parse(await request("POST", "batch", { requests }));
    if (responses.length !== requests.length) throw new Error("mailerlite_mismatched_batch");
    return responses;
  }

  return {
    async createGroup(name: string) {
      return z.object({ data: resource }).parse(await request("POST", "groups", { name })).data;
    },
    async activeSubscribers(emails: string[]) {
      const responses = await batch(emails.map(email => ({
        method: "GET", path: `api/subscribers/${encodeURIComponent(email)}`,
      })));
      return responses.flatMap((response, index) => {
        if (response.code === 404) return [];
        if (response.code !== 200) throw new MailerLiteHttpError(response.code);
        const row = z.object({ data: subscriber }).parse(response.body).data;
        if (row.email.toLowerCase() !== emails[index]) throw new Error("mailerlite_subscriber_mismatch");
        return row.status === "active" ? [row] : [];
      });
    },
    async updateGroup(groupId: string, subscriberIds: string[], method: "POST" | "DELETE") {
      const group = providerId.parse(groupId);
      const replies = await batch(subscriberIds.map(id => ({
        method, path: `api/subscribers/${providerId.parse(id)}/groups/${group}`,
      })));
      for (const { code } of replies) {
        if ((code < 200 || code >= 300) && !(method === "DELETE" && code === 404)) throw new MailerLiteHttpError(code);
      }
    },
    async createCampaign(input: { name: string; groupId: string; subject: string; sender: string; html: string }) {
      const body = {
        name: input.name,
        type: "regular",
        groups: [providerId.parse(input.groupId)],
        emails: [{ subject: input.subject, from: input.sender, from_name: "WMCC", content: input.html }],
      };
      return z.object({ data: campaign }).parse(await request("POST", "campaigns", body)).data;
    },
    async sendCampaign(id: string) {
      return z.object({ data: campaign }).parse(await request("POST", `campaigns/${providerId.parse(id)}/schedule`, {
        delivery: "instant",
      })).data;
    },
    async campaign(id: string) {
      return z.object({ data: campaign }).parse(await request("GET", `campaigns/${providerId.parse(id)}`)).data;
    },
    async deleteGroup(id: string) {
      try {
        await request("DELETE", `groups/${providerId.parse(id)}`);
      } catch (error) {
        if (!(error instanceof MailerLiteHttpError) || ![404, 410].includes(error.status)) throw error;
      }
    },
  };
}
