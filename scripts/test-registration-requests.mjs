import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

test("each Registrants load reads the current submission page once", async () => {
  const source = readFileSync("features/events/readRegistrants.ts", "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText;
  const exports = {};
  const calls = [];
  let total = 1;
  vm.runInNewContext(compiled, {
    exports, performance,
    process: { env: {} },
    require: name => name === "@/utils/supabase/server" ? {
      createClient: async () => ({
        rpc: (name, params) => {
          calls.push(name);
          assert.ok(!Object.hasOwn(params, "p_snapshot"));
          return { single: async () => ({ data: { total } }) };
        },
      }),
    } : {},
  });

  const page = { eventId: 1, page: 1, pageSize: 25, columnPage: 1, columnPageSize: 10 };
  assert.equal((await exports.readRegistrants(page)).data.total, 1);
  total = 2;
  assert.equal((await exports.readRegistrants(page)).data.total, 2);
  assert.deepEqual(calls, [
    "registration_availability_status", "event_registration_table",
    "registration_availability_status", "event_registration_table",
  ]);
});
