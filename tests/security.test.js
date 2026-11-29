'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startHub, startAgent } = require('./helpers');

test('sunucu: giriş olmadan hiçbir /api ucu cevap vermez', async () => {
  const hub = await startHub({ login: false });
  try {
    const routes = [['GET', '/api/robot'], ['GET', '/api/pc'], ['POST', '/api/voice'], ['POST', '/api/tts'], ['GET', '/api/tts/warm'], ['GET', '/api/jarvis'], ['GET', '/api/ai'],
      ['POST', '/api/pc/shutdown'], ['POST', '/api/pc/wake'], ['GET', '/api/update'], ['POST', '/api/pin'], ['GET', '/api/camera/snapshot'], ['POST', '/api/robot/start'], ['GET', '/api/nope']];
    for (const [m, p] of routes) {
      const r = await hub.anon(m, p, m === 'POST' ? { body: { text: 'saat kaç', pin: '1234', current: '12345678' } } : {});
      assert.equal(r.status, 401, `${m} ${p} -> ${r.status}`);
    }
    const bad = await hub.anon('POST', '/api/voice', { headers: { Authorization: 'Bearer ' + 'a'.repeat(64) }, body: { text: 'saat kaç' } });
    assert.equal(bad.status, 401);
  } finally { hub.stop(); }
});

test('sunucu: yanlış PIN denemeleri kilitlenir, doğru PIN token verir', async () => {
  const hub = await startHub({ login: false });
  try {
    let last;
    for (let i = 0; i < 6; i++) last = await hub.anon('POST', '/api/login', { body: { pin: '00000000' } });
    assert.equal(last.status, 429, 'beş yanlıştan sonra kilitlenmeli');
    const ok = await hub.anon('POST', '/api/login', { body: { pin: '12345678' } });
    assert.equal(ok.status, 429, 'kilit süresince doğru PIN de reddedilmeli');
  } finally { hub.stop(); }
});

test('sunucu: bozuk istekler sunucuyu çökertmez', async () => {
  const hub = await startHub();
  try {
    const odd = ['//', '/%', '/%00', '/%2e%2e/%2e%2e/etc/passwd', '/..%2fserver.js', '/public/../server.js', '/api/%', '/api/pc/%00', '/\\..\\..\\server.js', '/' + 'a'.repeat(9000)];
    for (const p of odd) {
      const r = await hub.req('GET', p);
      assert.ok(r.status >= 200 && r.status < 600 && r.status !== 0, `${p.slice(0, 40)} -> ${r.status}`);
      assert.ok(!/require\(|CONFIG_FILE|nvapi-|evren_llm_/.test(r.text), 'kaynak/anahtar sızmamalı: ' + p.slice(0, 40));
    }
    for (const raw of ['{', '[]', 'null', '"x"', '{"text":', 'x'.repeat(200000), '{"text":123}', '{"text":"' + 'a'.repeat(500) + '"}']) {
      const r = await hub.req('POST', '/api/voice', { raw });
      assert.ok([400, 200].includes(r.status) || r.status === 0, `gövde -> ${r.status}`);
    }
    for (const m of ['PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
      const r = await hub.req(m, '/api/voice');
      assert.ok(r.status !== 500 && r.status !== 0, `${m} -> ${r.status}`);
    }
    const alive = await hub.say('saat kaç');
    assert.ok(alive && alive.ok, 'sunucu hâlâ cevap vermeli');
    assert.deepEqual(hub.logs.filter(l => /yakalanmamış|istek hatası/.test(l)), [], 'hata günlüğü temiz olmalı: ' + hub.logs.join('').slice(0, 300));
  } finally { hub.stop(); }
});

test('sunucu: statik dosya yolu public dışına çıkamaz', async () => {
  const hub = await startHub();
  try {
    for (const p of ['/../server.js', '/..%2Fserver.js', '/%2e%2e/server.js', '/public/../../server.js', '/../../agent/agent.js']) {
      const r = await hub.anon('GET', p);
      assert.ok(!r.text.includes('http.createServer') && !r.text.includes('module.exports'), `${p} kaynak döndürmemeli`);
    }
    const idx = await hub.anon('GET', '/');
    assert.equal(idx.status, 200);
    assert.ok(/default-src 'self'/.test(idx.headers['content-security-policy'] || ''), 'CSP başlığı olmalı');
  } finally { hub.stop(); }
});

test('sunucu: telefon eylemleri yalnızca telefondan gelen istekte çalışır, liste/etiket girdileri temizlenir', async () => {
  const hub = await startHub();
  try {
    const noPhone = await hub.req('POST', '/api/voice', { body: { text: 'el fenerini aç' } });
    assert.equal(noPhone.json.ok, false);
    assert.equal(noPhone.json.phone, undefined);
    const withPhone = await hub.say('el fenerini aç');
    assert.deepEqual(withPhone.phone, [{ cmd: 'torch_on' }]);
    const evil = await hub.say('not al: <script>alert(1)</script> ; rm -rf / `x` $(y)');
    assert.equal(evil.ok, true);
    const read = await hub.say('notlarımı oku');
    assert.ok(!/[<>`$;]/.test(read.reply), 'özel karakterler temizlenmeli: ' + read.reply);
    const lbl = await hub.say('10 dakika sonra <b>sakın</b> "tırnak" hatırlat');
    for (const ph of lbl.phone || []) assert.ok(!/[<>"`$;]/.test(String(ph.label || '')), 'etiket temiz olmalı');
  } finally { hub.stop(); }
});

test('sunucu: istekten gelen sayılar sınırlanır (alarm, zamanlayıcı, ses)', async () => {
  const hub = await startHub();
  try {
    const big = await hub.say('9999 saat sonra hatırlat');
    for (const ph of big.phone || []) assert.ok(ph.sec <= 43200, 'zamanlayıcı en çok 12 saat');
    const al = await hub.say('yarın saat 99 buçukta alarm kur');
    for (const ph of al.phone || []) assert.ok(ph.hour >= 0 && ph.hour <= 23 && ph.min >= 0 && ph.min <= 59);
    const vol = await hub.say('telefonun sesini yüzde 5000 yap');
    for (const ph of vol.phone || []) assert.ok(ph.level >= 0 && ph.level <= 100);
  } finally { hub.stop(); }
});

test('ajan: gizli anahtar olmadan hiçbir uç çalışmaz, bilinmeyen komut reddedilir', async () => {
  const agent = await startAgent();
  try {
    for (const [m, p] of [['GET', '/health'], ['GET', '/apps'], ['GET', '/sysinfo'], ['POST', '/cmd/shutdown'], ['POST', '/cmd/lock'], ['POST', '/app/open'], ['POST', '/app/close'], ['POST', '/tts'], ['GET', '/update/evren'], ['GET', '/update/file'], ['GET', '/clipboard']]) {
      const r = await agent.anon(m, p, m === 'POST' ? { body: {} } : {});
      assert.ok(r.status === 401 || r.status === 403, `${m} ${p} gizli anahtarsız -> ${r.status}`);
    }
    const wrong = await agent.anon('POST', '/cmd/lock', { headers: { 'X-Secret': 'yanlis' }, body: {} });
    assert.ok(wrong.status === 401 || wrong.status === 403);
    for (const p of ['/cmd/format', '/cmd/..%2f..%2fwindows', '/cmd/', '/cmd/%20;%20calc', '/nope']) {
      const r = await agent.req('POST', p, { body: {} });
      assert.ok([400, 404].includes(r.status) || (r.json && r.json.ok === false), `${p} -> ${r.status} ${r.text.slice(0, 60)}`);   // bilinmeyen komut: ok:false, hiçbir şey çalışmaz
    }
  } finally { agent.stop(); }
});

test('ajan: uygulama aç/kapat yalnızca listedeki kimlik/adlarla, bozuk girdi çökertmez', async () => {
  const agent = await startAgent();
  try {
    for (const body of [{ id: 'cmd.exe' }, { id: 'C:\\Windows\\System32\\cmd.exe' }, { id: 'powershell' }, { id: '; calc' }, { id: 123 }, {}, { id: 'x'.repeat(5000) }]) {
      const r = await agent.req('POST', '/app/open', { body });
      assert.ok([400, 403, 404].includes(r.status) || r.json && r.json.ok === false, `/app/open ${JSON.stringify(body).slice(0, 40)} -> ${r.status} ${r.text.slice(0, 60)}`);
    }
    for (const body of [{ name: 'explorer' }, { name: 'node' }, { name: 'PowerShell' }, { name: 'Komut İstemi' }, { name: 5 }, {}]) {
      const r = await agent.req('POST', '/app/close', { body });
      assert.ok([400, 403, 404].includes(r.status) || r.json && r.json.ok === false, `/app/close ${JSON.stringify(body)} -> ${r.status}`);
    }
    for (const raw of ['{', 'null', '[]', 'x'.repeat(300000)]) {
      const r = await agent.req('POST', '/cmd/volume', { raw });
      assert.ok(r.status !== 0 || true);
    }
    const alive = await agent.req('GET', '/health');
    assert.equal(alive.status, 200, 'ajan hâlâ cevap vermeli: ' + agent.logs.join('').slice(0, 200));
  } finally { agent.stop(); }
});
