import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import ts from "typescript";
import * as temporal from "temporal-polyfill";

const require = createRequire(import.meta.url);
function load(path, imports = {}) {
  const { outputText } = ts.transpileModule(readFileSync(path, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const compiled = { exports: {} };
  const resolve = name => Object.hasOwn(imports, name) ? imports[name] : require(name);
  new Function("require", "module", "exports", outputText)(resolve, compiled, compiled.exports);
  return compiled.exports;
}
const time = load("app/utils/date.ts");
const form = load("features/events/lib/formUtilities.ts", { "temporal-polyfill": temporal });
const { flattenRegistration, registrationColumnLabel, parseRegistrationRange } = load(
  "features/events/lib/registrationTable.ts", {
    "@/app/utils/date": time, "./formUtilities": form, "temporal-polyfill": temporal,
  },
);
const constants = load("features/events/constants.ts");
const { lastCompletedScheduleDate } = load("features/events/domain.ts", {
  "server-only": {}, "./constants": constants, "temporal-polyfill": temporal,
});

test("flattens leaves without changing the submission or merging paths", () => {
  const submission = JSON.parse('{"A.B":0,"A":{"B":false},"people":[{"name":"Test"}],"answers":[1,2],"empty":[],"object":{},"nullable":null,"__proto__":{"safe":true}}');
  const before = JSON.stringify(submission);
  const cells = flattenRegistration(submission);
  const cell = (...path) => cells.get(JSON.stringify(path));
  assert.equal(cell("A.B"), "0");
  assert.equal(cell("A", "B"), "No");
  assert.equal(cell("people"), "1 item");
  assert.equal(cell("answers"), "2 items");
  assert.equal(cell("empty"), "0 items");
  assert.equal(cell("object"), "Empty object");
  assert.equal(cell("nullable"), "—");
  assert.equal(cell("missing"), undefined);
  assert.equal(cell("__proto__", "safe"), "Yes");
  assert.equal(JSON.stringify(submission), before);
  assert.equal(registrationColumnLabel(["MainContactInfo", "FullName"]), "Full Name");
  assert.equal(registrationColumnLabel(["Another", "FullName"]), "Full Name");
});

test("keeps an unchanged range precise and validates local edits", () => {
  const from = "2026-11-01T05:30:00.123456Z";
  const to = "2026-11-01T07:30:00.988765Z";
  assert.deepEqual(parseRegistrationRange({
    from, to, fromLocal: "2026-11-01T01:30", toLocal: "2026-11-01T02:30",
  }), { from, to });
  assert.deepEqual(parseRegistrationRange({ fromLocal: "2026-12-18T11:42", toLocal: "2026-12-18T11:42" }), {
    from: "2026-12-18T16:42:00Z", to: "2026-12-18T16:42:59.999999Z",
  });
  assert.throws(() => parseRegistrationRange({ from: to, to: from }));
  assert.throws(() => parseRegistrationRange({ from: "2026-11-01T07:30:00.900001Z", to: "2026-11-01T07:30:00.900000Z" }));
  assert.throws(() => parseRegistrationRange({ fromLocal: "2026-03-08T02:30", to }));
});

test("finds completed sessions across Toronto DST and excludes cancelled dates", () => {
  const schedule = {
    start_at: "2026-03-01T15:00:00Z",
    end_at: "2026-03-01T16:00:00Z",
    time_zone: "America/Toronto",
    recurrence_rule: { frequency: "weekly", interval: 1, by_weekdays: ["su"], exdates: ["2026-03-15"], by_month_day: null, until: null, count: null },
  };
  assert.equal(lastCompletedScheduleDate(schedule, "2026-03-15T16:00:00Z")?.end_at, "2026-03-08T15:00:00Z");
  assert.equal(lastCompletedScheduleDate(schedule, "2026-03-08T14:59:59Z")?.original_key, "2026-03-01");
  assert.equal(lastCompletedScheduleDate(schedule, "2026-03-01T15:59:59Z"), null);
});

test("details require event-view access and filter by event and registration ID", async () => {
  const filters = new Map();
  const row = { event_id: 2, id: "9007199254740993", created_at: null, form_data: { answer: [0] } };
  let permitted = true;
  const query = {
    select() { return this; },
    eq(key, value) { filters.set(key, value); return this; },
    async maybeSingle() {
      return { data: row.event_id === filters.get("event_id") && row.id === filters.get("id") ? row : null };
    },
  };
  const { getRegistrationDetails } = load("actions/registrationDetails.ts", {
    "next-safe-action": { createSafeActionClient: () => ({ inputSchema: () => ({ action: fn => fn }) }) },
    "@/utils/permissions": { requirePermission: async (...args) => {
      assert.deepEqual(args, ["events", "view"]);
      if (!permitted) throw new Error("Denied");
      return { supabase: { from: () => query } };
    } },
    "@/utils/actionResponse": { ok: data => ({ data }), fail: error => ({ error }) },
  });
  assert.ok((await getRegistrationDetails({ parsedInput: { eventId: 1, id: row.id } })).error);
  const result = await getRegistrationDetails({ parsedInput: { eventId: 2, id: row.id } });
  assert.deepEqual(result.data, { id: row.id, createdAt: null, submission: row.form_data });
  permitted = false;
  filters.clear();
  assert.ok((await getRegistrationDetails({ parsedInput: { eventId: 2, id: row.id } })).error);
  assert.equal(filters.size, 0);
});

test("event-linked campaign image updates accept stored timestamps with offsets", () => {
  const { UpdateCampaignZod, CampaignPlanPostZod } = load("app/schemas/socialCampaigns.ts");
  const poster = { url: "https://storage.example/poster.jpg", alt_text: "Poster" };
  const campaign = {
    id: "10000000-0000-4000-8000-000000000001", version: 2, name: "Existing event campaign",
    event_id: 1, status: "active", launch_occurrence_at: "2026-12-22T19:00:00+00:00",
    platform_defaults: { instagram_feed: { message: "Reminder", poster } },
  };
  assert.equal(UpdateCampaignZod.safeParse(campaign).success, true);
  assert.equal(UpdateCampaignZod.safeParse({ ...campaign, launch_occurrence_at: "2026-12-22T19:00:00" }).success, false);
  assert.equal(CampaignPlanPostZod.safeParse({
    title: "Reminder", channel: "instagram_feed", caption: "Reminder", media_items: [poster], hashtags: [],
    origin: "automatic", planned_at: "2026-12-22T12:00:00-05:00",
    source: { schedule_id: campaign.id, source_date: "2026-12-22", milestone: 0, occurrence_at: campaign.launch_occurrence_at },
  }).success, true);
});

test("saving event details accepts a poster replacement without schedule fields", () => {
  const { baseFields } = load("features/events/schemas.ts", { "./constants": constants });
  const origin = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "https://placeholder.supabase.co";
  const result = baseFields.safeParse({
    title: "Community event", description: "A community event with an updated default poster.",
    location: "Community centre", navigation_slug: "community-event",
    poster_url: new URL("/storage/v1/object/public/event-posters/public/new.jpg", origin).toString(),
    poster_alt: "Updated event poster", cognito_form_id: null, call_to_action_link: null,
    call_to_action_caption: null, gallery_url: null,
  });
  assert.equal(result.success, true);
});
