'use strict';
// Jarvis ekranı: /api/hud girişsiz kapalı, girişle sistem + son komutları verir; sayfa sunulur.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startHub } = require('./helpers');

let hub;
test.before(async () => { hub = await startHub(); });
test.after(() => hub && hub.stop());

test('hud: girişsiz 401, girişle durum ve son komutlar', async () => {
  assert.equal((await hub.anon('GET', '/api/hud')).status, 401);
  await hub.say('saat kaç');
  const r = await hub.req('GET', '/api/hud');
  assert.equal(r.status, 200);
  assert.equal(r.json.pcOnline, false);
  assert.equal(r.json.sys, null);
  assert.equal(r.json.log[0].text, 'saat kaç');
  assert.ok(r.json.hubUpS >= 0);
});

test('hud: sayfa sunulur', async () => {
  const r = await hub.anon('GET', '/jarvis.html');
  assert.equal(r.status, 200);
  assert.match(r.text, /Jarvis Ekranı/);
});

test('apk güncellemesi: ajan dosyayı ve sürümü verir, hub aktarır; gizlisiz ve misafire kapalı', async () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
  const { startAgent, startHub: sh, sleep } = require('./helpers');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evim-apk-'));
  const apk = path.join(dir, 'controller.apk'), data = crypto.randomBytes(300000);
  fs.writeFileSync(apk, data);
  const agent = await startAgent({ config: { apkPath: apk } });
  let h2;
  try {
    assert.equal((await agent.anon('GET', '/update/apk/info')).status, 401);
    assert.equal((await agent.req('GET', '/update/apk/info')).status, 404);                      // sürüm dosyası yokken
    fs.writeFileSync(apk + '.json', JSON.stringify({ versionCode: 7, versionName: '1.2' }));
    const info = await agent.req('GET', '/update/apk/info');
    assert.deepEqual([info.json.versionCode, info.json.size, info.json.sha256], [7, data.length, crypto.createHash('sha256').update(data).digest('hex')]);
    h2 = await sh({ config: { guestPin: '9999', pc: { ip: '127.0.0.1', port: agent.port, secret: agent.secret } } });
    for (let i = 0; i < 20 && !(await h2.req('GET', '/api/pc')).json.online; i++) await sleep(300);
    assert.equal((await h2.anon('GET', '/api/apk/info')).status, 401);
    const hi = await h2.req('GET', '/api/apk/info');
    assert.equal(hi.json.versionCode, 7);
    const file = await h2.req('GET', '/api/apk');
    assert.equal(file.status, 200);
    const guest = (await h2.anon('POST', '/api/login', { body: { pin: '9999' } })).json.token;
    assert.equal((await h2.anon('GET', '/api/apk', { headers: { Authorization: 'Bearer ' + guest } })).status, 403);
  } finally { if (h2) h2.stop(); agent.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});
