'use strict';
// Robot izleme: sahte miio robotu (UDP 127.0.0.1:54321, gerçek şifreleme) ile hata nedeni, ulaşılamama, takılma, düşük pil, fırça ömrü ve sesli cevaplar.
// Gerçek robota dokunmaz: robot.json geçici hub klasöründedir.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const dgram = require('node:dgram');
const { startHub, sleep } = require('./helpers');

const TOKEN = '00112233445566778899aabbccddeeff';
const md5 = b => crypto.createHash('md5').update(b).digest();

/** props: { 'siid.piid': değer }. Hello'ya ve get_properties'e yanıt verir. */
function fakeRobot(props) {
  const token = Buffer.from(TOKEN, 'hex'), key = md5(token), iv = md5(Buffer.concat([key, token]));
  const sock = dgram.createSocket('udp4');
  sock.on('message', (m, rinfo) => {
    const h = Buffer.alloc(32);
    h.writeUInt16BE(0x2131, 0); h.writeUInt16BE(32, 2); h.writeUInt32BE(0x1234, 8); h.writeUInt32BE(100, 12);
    if (m.length <= 32) return sock.send(h, rinfo.port, rinfo.address);       // hello
    try {
      const d = crypto.createDecipheriv('aes-128-cbc', key, iv);
      const req = JSON.parse(Buffer.concat([d.update(m.subarray(32)), d.final()]).toString().replace(/\0+$/, ''));
      const result = (req.params || []).map(p => { const v = props[`${p.siid}.${p.piid}`]; return v === undefined ? { did: p.did, siid: p.siid, piid: p.piid, code: -4001 } : { did: p.did, siid: p.siid, piid: p.piid, code: 0, value: v }; });
      const c = crypto.createCipheriv('aes-128-cbc', key, iv);
      const payload = Buffer.concat([c.update(Buffer.from(JSON.stringify({ id: req.id, result }))), c.final()]);
      h.writeUInt16BE(32 + payload.length, 2);
      sock.send(Buffer.concat([h, payload]), rinfo.port, rinfo.address);
    } catch { /* bozuk paket */ }
  });
  return new Promise((resolve, reject) => { sock.once('error', reject); sock.bind(54321, '127.0.0.1', () => resolve(sock)); });
}

const base = () => ({ '2.1': 2, '2.2': 0, '3.1': 80, '4.3': 0, '9.2': 90, '10.2': 90, '11.2': 90 });
const alertsOf = async hub => (await hub.req('POST', '/api/alerts', { body: { since: 0 } })).json.alerts.map(a => a.text);
async function waitAlert(hub, re, tries = 30) {
  for (let i = 0; i < tries; i++) { const a = (await alertsOf(hub)).find(x => re.test(x)); if (a) return a; await sleep(400); }
  return null;
}
const cfg = extra => ({ config: { alertEveryMs: 500, ...extra }, files: { 'robot.json': { ip: '127.0.0.1', token: TOKEN } } });

test('robot: sesli durum hata nedenini ve bakım bilgisini söyler', async () => {
  const props = { ...base(), '2.1': 1, '2.2': 12, '9.2': 8 };
  const robot = await fakeRobot(props);
  const hub = await startHub(cfg({ alertEveryMs: 60000 }));
  try {
    const st = await hub.say('robotun durumu ne');
    assert.match(st.reply, /Robot temizliyor, pil yüzde 80\. Hata: ana fırça sıkışmış\./);
    const care = await hub.say('robotun fırçası nasıl');
    assert.match(care.reply, /Ana fırça yüzde 8, yan fırça yüzde 90, filtre yüzde 90 ömrü kaldı\. Değiştirme zamanı yaklaşmış\./);
    props['2.2'] = 99;
    assert.match((await hub.say('robot durumu')).reply, /Hata: hata kodu 99\./);
  } finally { hub.stop(); robot.close(); }
});

test('robot: hata nedeni, düşük pil ve fırça ömrü uyarısı', async () => {
  const robot = await fakeRobot({ ...base(), '2.1': 2, '2.2': 3, '3.1': 9, '10.2': 5 });
  const hub = await startHub(cfg());
  try {
    assert.match(await waitAlert(hub, /hata verdi: tampon sıkışmış/) || '', /tampon sıkışmış/);
    assert.match(await waitAlert(hub, /pili yüzde 9 ve şarjda değil/) || '', /yüzde 9/);
    assert.match(await waitAlert(hub, /Yan fırça ömrü bitmek üzere/) || '', /Yan fırça/);
  } finally { hub.stop(); robot.close(); }
});

test('robot: temizlikte alan ilerlemeyi bırakırsa takıldı uyarısı, hiç ilerlemiyorsa (sonda yazan model) uyarı yok', async () => {
  const props = { ...base(), '2.1': 1, '4.3': 1 };
  const robot = await fakeRobot(props);
  const hub = await startHub(cfg({ robotStuckTicks: 2 }));
  try {
    await sleep(1200);
    props['4.3'] = 5;                                      // alan arttı: robot canlı yazıyor
    await sleep(1200);
    assert.equal((await alertsOf(hub)).some(t => /ilerlemiyor/.test(t)), false, 'ilerlerken uyarı yok');
    assert.match(await waitAlert(hub, /ilerlemiyor/, 40) || '', /ilerlemiyor/);   // alan sabit kaldı
  } finally { hub.stop(); robot.close(); }
  const props2 = { ...base(), '2.1': 1, '4.3': 0 };       // alan hiç değişmiyor: yanlış alarm olmamalı
  const robot2 = await fakeRobot(props2);
  const hub2 = await startHub(cfg({ robotStuckTicks: 2 }));
  try {
    await sleep(4000);
    assert.equal((await alertsOf(hub2)).some(t => /ilerlemiyor/.test(t)), false);
  } finally { hub2.stop(); robot2.close(); }
});

test('robot: ulaşılamayınca uyarı verir', async () => {
  const hub = await startHub(cfg({ robotFailAlert: 1 }));         // sahte robot yok: cevap gelmez
  try {
    assert.match(await waitAlert(hub, /Robota ulaşamıyorum/, 40) || '', /Robota ulaşamıyorum/);
  } finally { hub.stop(); }
});
