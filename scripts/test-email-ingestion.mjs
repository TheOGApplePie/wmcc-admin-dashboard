import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import ts from "typescript";
import { Temporal } from "temporal-polyfill";

const loadExternal = createRequire(import.meta.url);
const scheduleId = "00000000-0000-4000-8000-000000000001";
const registrationBody = {
  registrationId: 8,
  sourceKey: "verified-8",
  sourceVersion: 2,
  scheduleId,
  occurrenceDate: "2026-12-04",
  email: "fixture@example.com",
  canceled: false,
};

function loadRoute(name, imports) {
  const source = readFileSync(`app/api/email/${name}/route.ts`, "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const compiled = { exports: {} };
  const resolve = key => key === "temporal-polyfill" ? { Temporal } : imports[key] ?? loadExternal(key);
  new Function("require", "module", "exports", outputText)(resolve, compiled, compiled.exports);
  return compiled.exports.POST;
}

function writer(occurrences = [{ original_key: "2026-12-04", canceled: false }]) {
  const calls = [];
  const post = loadRoute("verified-registration", {
    "@/utils/supabase/serviceRole": { createServiceClient: () => ({
      from(table) {
        const query = {
          select() { return query; },
          eq() { return query; },
          async maybeSingle() { return { data: table === "event_registrations" ? { id: 8 } : { time_zone: "America/Toronto" } }; },
        };
        return query;
      },
      async rpc(name, params) {
        calls.push({ name, params });
        return { data: params.p_source_version > 1 };
      },
    }) },
    "@/features/events/server": { normalizeSchedule: schedule => schedule },
    "@/features/events/domain": { scheduleDates: () => occurrences },
  });
  return { post, calls };
}

function post(body, headers) {
  return new Request("http://localhost/", { method: "POST", body: JSON.stringify(body), headers });
}

test("verified registration requires writer authorization", async () => {
  process.env.EMAIL_REGISTRATION_WRITER_SECRET = "fixture-writer-secret";
  const route = writer();
  const response = await route.post(post(registrationBody, { authorization: "Bearer invalid" }));
  assert.equal(response.status, 401);
  assert.deepEqual(route.calls, []);
});

test("verified writer cannot bind a date outside the resolved schedule", async () => {
  process.env.EMAIL_REGISTRATION_WRITER_SECRET = "fixture-writer-secret";
  const route = writer([]);
  const response = await route.post(post(registrationBody, { authorization: "Bearer fixture-writer-secret" }));
  assert.equal(response.status, 422);
  assert.deepEqual(route.calls, []);
});

test("verified writer binds the row and receives an explicit replay result", async () => {
  process.env.EMAIL_REGISTRATION_WRITER_SECRET = "fixture-writer-secret";
  const route = writer();
  const headers = { authorization: "Bearer fixture-writer-secret" };
  const accepted = await route.post(post(registrationBody, headers));
  assert.deepEqual(await accepted.json(), { applied: true });
  const replay = await route.post(post({ ...registrationBody, sourceVersion: 1 }, headers));
  assert.deepEqual(await replay.json(), { applied: false });
  assert.equal(route.calls[0].name, "bind_verified_registration_email");
  assert.equal(route.calls[0].params.p_registration_id, 8);
  assert.equal(route.calls[0].params.p_occurrence_date, registrationBody.occurrenceDate);
});

test("MailerLite suppression applies only to the signed raw body", async () => {
  const secret = "fixture-webhook-secret";
  process.env.MAILERLITE_WEBHOOK_SECRET = secret;
  const calls = [];
  const suppress = loadRoute("mailerlite", {
    "@/utils/supabase/serviceRole": { createServiceClient: () => ({
      async rpc(name, params) { calls.push({ name, params }); return {}; },
    }) },
  });
  const payload = { event: "subscriber.unsubscribed", id: "5325", email: "fixture@example.com" };
  const signature = createHmac("sha256",secret).update(JSON.stringify(payload)).digest("hex");
  const tampered = await suppress(post({ ...payload, id: "5326" }, { signature }));
  assert.equal(tampered.status, 401);
  assert.deepEqual(calls, []);
  const accepted = await suppress(post(payload, { signature }));
  assert.equal(accepted.status, 204);
  assert.deepEqual(calls, [{
    name: "suppress_mailerlite_contact",
    params: { p_email: payload.email, p_provider_id: payload.id, p_status: "unsubscribed" },
  }]);
});

test("a trusted update can address the row by the stored provider entry key", async () => {
  process.env.EMAIL_REGISTRATION_WRITER_SECRET = "fixture-writer-secret";
  const route = writer();
  const { registrationId, ...fields } = registrationBody;
  const response = await route.post(post({ ...fields, eventId: 2, formId: "form-2", entryId: "entry-8" }, {
    authorization: "Bearer fixture-writer-secret",
  }));
  assert.deepEqual(await response.json(), { applied: true });
  assert.equal(route.calls[0].params.p_registration_id, registrationId);
});
