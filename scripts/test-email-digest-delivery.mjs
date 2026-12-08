import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import ts from "typescript";

const loadExternal = createRequire(import.meta.url);

function loadFeature(name, imports = {}) {
  const filename = `features/email/${name}.ts`;
  const source = readFileSync(filename, "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const compiled = { exports: {} };
  const resolve = dependency => dependency === "server-only" ? {} : imports[dependency] ?? loadExternal(dependency);
  new Function("require", "module", "exports", outputText)(resolve, compiled, compiled.exports);
  return compiled.exports;
}

const mailerlite = loadFeature("mailerlite");
const { deliverDueDigest, deliverDueInvitation } = loadFeature("campaignDelivery", { "./mailerlite": mailerlite });
const id = "00000000-0000-4000-8000-000000000001";
const address = "fixture@example.com";
const cutoff = new Date("2026-12-03T14:00:00Z");

function database({ secondAudience = true, enabled = true, invitation = false } = {}) {
  const states = [];
  let audienceReads = 0;
  return {
    states,
    rpc(name, params) {
      if (name === (invitation ? "claim_due_email_invitation" : "claim_due_email_digest")) return { maybeSingle: async () => ({ data: {
        id, execution_key: "2026-12", rendered_html: "<p>Digest</p>", subject: "Digest", sender: address,
        schedule_day: 3, schedule_time: "09:00:00",
        ...(invitation ? {event_id: 7, schedule_id: id, occurrence_date: "2026-12-06"} : {}),
      } }) };
      if (name === (invitation ? "email_invitation_audience" : "email_eligible_contacts")) {
        if (invitation) assert.deepEqual(params, { p_after: null, p_limit: 500, p_event_id: 7, p_schedule_id: id, p_occurrence_date: "2026-12-06" });
        audienceReads++;
        return { data: audienceReads === 1 || secondAudience ? [{ id, email: address }] : [] };
      }
      if (name === (invitation ? "email_invitation_still_enabled" : "email_digest_still_enabled")) return { data: enabled };
      throw Error(`Unexpected RPC ${name}`);
    },
    from(table) {
      assert.equal(table, "email_executions");
      const query = {
        update(fields) { states.push(fields); return query; },
        eq() { return query; },
        select() { return query; },
        async maybeSingle() { return { data: { id } }; },
      };
      return query;
    },
  };
}

function provider({ unavailable = false, timeout = false } = {}) {
  const actions = [];
  return {
    actions,
    async activeSubscribers(emails) {
      assert.deepEqual(emails, [address]);
      return unavailable ? [] : [{ id: "21", email: address }];
    },
    async createGroup() { actions.push("group"); return { id: "22" }; },
    async updateGroup(groupId, subscribers, method) {
      assert.equal(groupId, "22");
      assert.deepEqual(subscribers, ["21"]);
      actions.push(method === "POST" ? "assign" : "remove");
    },
    async createCampaign() { actions.push("draft"); return { id: "23", status: "draft" }; },
    async sendCampaign() {
      actions.push("handoff");
      if (timeout) throw new DOMException("timeout", "TimeoutError");
      return { id: "23", status: "ready" };
    },
  };
}

test("approved Digest creates one MailerLite handoff and records provider acceptance", async () => {
  const db = database();
  const api = provider();
  const result = await deliverDueDigest(db, api, cutoff, new Set([address]));
  assert.equal(result.outcome, "scheduled");
  assert.deepEqual(api.actions, ["group", "assign", "draft", "handoff"]);
  assert.equal(db.states.at(-1).state, "scheduled");
});

test("consent withdrawn during preparation prevents handoff", async () => {
  const db = database({ secondAudience: false });
  const api = provider();
  const result = await deliverDueDigest(db, api, cutoff, null);
  assert.equal(result.outcome, "canceled");
  assert.deepEqual(api.actions, ["group", "assign", "draft", "remove"]);
});

test("provider timeout is held as unknown and the send is not repeated", async () => {
  const db = database();
  const api = provider({ timeout: true });
  assert.equal((await deliverDueDigest(db, api, cutoff, null)).outcome, "unknown");
  assert.equal(db.states.at(-1).state, "unknown");
  assert.equal(api.actions.filter(action => action === "handoff").length, 1);
});

test("missing active MailerLite subscribers produce no campaign", async () => {
  const db = database();
  const api = provider({ unavailable: true });
  assert.equal((await deliverDueDigest(db, api, cutoff, null)).outcome, "no_audience");
  assert.deepEqual(api.actions, []);
});

test("a recurring invitation checks occurrence eligibility again before handoff", async () => {
  const db = database({ invitation: true, secondAudience: false });
  const api = provider();
  const result = await deliverDueInvitation(db, api, cutoff, null);
  assert.equal(result.outcome, "canceled");
  assert.deepEqual(api.actions, ["group", "assign", "draft", "remove"]);
});
