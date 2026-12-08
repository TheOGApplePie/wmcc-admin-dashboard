import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";
import { createClient } from "@supabase/supabase-js";

const { outputText } = ts.transpileModule(readFileSync("utils/supabase/apiKeys.ts", "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const exported = {};
new Function("exports", outputText)(exported);
const { apiKeyFetch, publishableKey, supabaseUrl } = exported;

test("dashboard requires a Supabase publishable key", () => {
  const name = "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY";
  const before = process.env[name];
  try {
    delete process.env[name];
    assert.throws(() => publishableKey(), /NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY/);
    process.env[name] = "invalid-fixture";
    assert.throws(() => publishableKey(), /NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY/);
    process.env[name] = "sb_publishable_fixture";
    assert.equal(publishableKey(), "sb_publishable_fixture");
  } finally {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  }
});

test("local development selects DEV and deployed builds select their configured project", () => {
  const values = {
    NODE_ENV: "development",
    NEXT_PUBLIC_DEV_SUPABASE_URL: "https://dev.fixture.supabase.co",
    NEXT_PUBLIC_DEV_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_dev_fixture",
    NEXT_PUBLIC_SUPABASE_URL: "https://deployed.fixture.supabase.co",
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_deployed_fixture",
  };
  const before = Object.entries(values).map(([name,value]) => {
    const previous = process.env[name];
    process.env[name] = value;
    return [name,previous];
  });
  try {
    assert.equal(supabaseUrl(), values.NEXT_PUBLIC_DEV_SUPABASE_URL);
    assert.equal(publishableKey(), values.NEXT_PUBLIC_DEV_SUPABASE_PUBLISHABLE_KEY);
    delete process.env.NEXT_PUBLIC_DEV_SUPABASE_PUBLISHABLE_KEY;
    assert.throws(() => publishableKey(), /NEXT_PUBLIC_DEV_SUPABASE_PUBLISHABLE_KEY/);
    process.env.NODE_ENV = "production";
    assert.equal(supabaseUrl(), values.NEXT_PUBLIC_SUPABASE_URL);
    assert.equal(publishableKey(), values.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY);
  } finally {
    for (const [name,value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("installed SDK uses apikey and preserves signed-in user JWTs", async () => {
  const original = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (input, init) => {
    const path = new URL(input instanceof Request ? input.url : input).pathname;
    requests.push({ path, headers: new Headers(init?.headers) });
    const content = path === "/auth/v1/admin/users" ? { users: [] } : [];
    return Response.json(content);
  };
  try {
    const client = (key, headers) => createClient("https://fixture.supabase.co", key, {
      global: { fetch: apiKeyFetch(key), headers },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const publishable = "sb_publishable_fixture";
    const secret = "sb_secret_fixture";
    await client(publishable).from("events").select("id");
    await client(publishable, { Authorization: "Bearer real.user.jwt" }).from("events").select("id");
    await client(secret).auth.admin.listUsers({ perPage: 1 });
    await client(secret).storage.listBuckets();

    assert.deepEqual(requests.map(({ headers }) => [
      headers.get("apikey"), headers.get("authorization"),
    ]), [
      [publishable, null],
      [publishable, "Bearer real.user.jwt"],
      [secret, null],
      [secret, null],
    ]);
    assert.equal(requests[2].path, "/auth/v1/admin/users");
    assert.match(requests[3].path, /^\/storage\/v1\//);
  } finally {
    globalThis.fetch = original;
  }
});
