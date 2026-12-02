/* eslint-disable @typescript-eslint/no-require-imports -- Standalone regression runner. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const source = fs.readFileSync('features/socialCampaigns/delivery/publishers.ts', 'utf8');
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
const loaded = { exports: {} };
new Function('require', 'module', 'exports', js)(() => ({}), loaded, loaded.exports);
process.env.WHATSAPP_SERVICE_URL = 'https://sender.example';
process.env.WHATSAPP_API_TOKEN = 'test';
const delivery = { delivery_id: 'post', publisher_user_id: 'user', platform: 'whatsapp', channel: 'whatsapp', caption: 'Hello', media_items: [], attempt_number: 1, idempotency_key: 'key', external_id: null };
async function run(status, body) {
  global.fetch = async (url, options) => {
    assert.equal(String(url), 'https://sender.example/api/whatsapp/publish');
    assert.deepEqual(JSON.parse(options.body), { userId: 'user', message: 'Hello' });
    return new Response(body === null ? '' : JSON.stringify(body), { status });
  };
  return loaded.exports.publishDelivery(delivery);
}
(async () => {
  assert.deepEqual(await run(200, { success: true, message: { id: 'id', status: 'acknowledged' } }), { success: true, providerId: 'id' });
  let result = await run(503, { success: false, retryable: true, message: 'offline' });
  assert.equal(result.retryable, true); assert.equal(result.uncertain, false); assert.equal(result.error, 'offline');
  result = await run(400, { success: false, retryable: false, message: 'invalid' });
  assert.equal(result.retryable, false); assert.equal(result.uncertain, false);
  result = await run(504, { success: false, retryable: false, message: 'Submission unconfirmed; check WhatsApp' });
  assert.equal(result.uncertain, true); assert.match(result.error, /unconfirmed/i);
  result = await run(429, { success: false, message: 'unknown' });
  assert.equal(result.uncertain, true); assert.equal(result.retryable, false);
  result = await run(200, { success: true, message: { id: 'id' } });
  assert.equal(result.uncertain, true);
  result = await run(202, { success: true, message: { id: 'id', status: 'acknowledged' } });
  assert.equal(result.uncertain, true);
  global.fetch = async () => { throw new Error('connection lost'); };
  result = await loaded.exports.publishDelivery(delivery);
  assert.equal(result.uncertain, true); assert.equal(result.retryable, false);
  console.log('WhatsApp publishing contract checks passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });
