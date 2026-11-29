'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startHub, sleep } = require('./helpers');

test('misafir PIN: yalnızca zararsız sesli komutlar, yönetim uçları kapalı', async () => {
  const hub = await startHub();
  try {
    const set = await hub.req('POST', '/api/pin', { body: { guest: true, pin: '4321', current: '12345678' } });
    assert.equal(set.json.ok, true);
    const same = await hub.req('POST', '/api/pin', { body: { guest: true, pin: '12345678', current: '12345678' } });
    assert.equal(same.json.ok, false, 'misafir PIN ana PIN ile aynı olamaz');
    const login = await hub.anon('POST', '/api/login', { body: { pin: '4321' } });
    assert.equal(login.status, 200);
    assert.equal(login.json.guest, true);
    const gt = login.json.token;
    const g = (m, p, o = {}) => hub.anon(m, p, { ...o, headers: { Authorization: 'Bearer ' + gt } });
    assert.match((await g('POST', '/api/voice', { body: { text: 'saat kaç', phone: true } })).json.reply, /Saat \d\d:\d\d/);
    assert.match((await g('POST', '/api/voice', { body: { text: 'el fenerini aç', phone: true } })).json.reply, /yetkin yok/);
    assert.match((await g('POST', '/api/voice', { body: { text: 'bilgisayarı kapat' } })).json.reply, /yetkin yok|Anlayamadım/);
    assert.match((await g('POST', '/api/voice', { body: { text: 'discordu aç' } })).json.reply, /yetkin yok|Anlayamadım|bulamadım/);
    for (const [m, p] of [['POST', '/api/diag'], ['POST', '/api/pin'], ['POST', '/api/lists'], ['POST', '/api/pc/shutdown'], ['POST', '/api/alerts'], ['GET', '/api/robot'], ['GET', '/api/update']])
      assert.equal((await g(m, p, { body: { op: 'get' } })).status, 403, `${m} ${p}`);
    const guestPin = await g('POST', '/api/pin', { body: { guest: true, pin: '9999', current: '4321' } });
    assert.equal(guestPin.status, 403, 'misafir PIN değiştiremez');
    // sahibin oturumu etkilenmez
    assert.match((await hub.say('el fenerini aç')).reply, /Fener/);
    // misafir PIN'i kaldır -> eski misafir oturumu düşer
    assert.equal((await hub.req('POST', '/api/pin', { body: { guest: true, pin: '', current: '12345678' } })).json.ok, true);
    assert.equal((await g('POST', '/api/voice', { body: { text: 'saat kaç' } })).status, 401);
  } finally { hub.stop(); }
});

test('tanı: son komutlar süreleriyle kaydedilir', async () => {
  const hub = await startHub();
  try {
    await hub.say('saat kaç');
    await hub.say('12 çarpı 5');
    const d = (await hub.req('POST', '/api/diag', { body: {} })).json;
    assert.equal(d.ok, true);
    assert.equal(d.entries[0].text, '12 çarpı 5');
    assert.ok(typeof d.entries[0].ms === 'number' && d.entries[0].ms < 2000);
    assert.equal(d.health.pcOnline, false);
    assert.equal(d.health.keys.nvidia, false);
    assert.equal((await hub.anon('POST', '/api/diag', { body: {} })).status, 401);
  } finally { hub.stop(); }
});

test('zamanlanmış rutin: saati gelince çalışır ve telefona sesli haber olarak iner', async () => {
  const hub0 = await startHub({ login: true });
  hub0.stop();
  for (let attempt = 0; attempt < 3; attempt++) {
    const d = new Date(Date.now() + 3 * 3600e3), pad = n => String(n).padStart(2, '0');
    const at = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
    const hub = await startHub({ config: { schedEveryMs: 300, schedules: [{ at, say: 'iyi geceler' }] } });
    try {
      await hub.req('POST', '/api/alerts', { body: { since: -1 } });
      let got = [];
      for (let i = 0; i < 12 && !got.length; i++) { await sleep(300); got = (await hub.req('POST', '/api/alerts', { body: { since: 0 } })).json.alerts; }
      if (!got.length && new Date().getUTCSeconds() > 50) continue;     // dakika döndü: yeniden dene
      assert.equal(got.length, 1);
      assert.equal(got[0].kind, 'say');
      assert.match(got[0].text, /İyi geceler efendim/);
      await sleep(1000);
      assert.equal((await hub.req('POST', '/api/alerts', { body: { since: got[0].id } })).json.alerts.length, 0, 'aynı dakikada tekrar çalışmamalı');
      return;
    } finally { hub.stop(); }
  }
});

test('sesle zamanlanmış rutin kurma/listeleme/silme', async () => {
  const hub = await startHub();
  try {
    assert.match((await hub.say('her sabah 7de günaydın rutinini çalıştır')).reply, /07:00 günaydın/);
    assert.match((await hub.say('her hafta içi akşam 11de iyi geceler')).reply, /23:00 iyi geceler/);
    assert.match((await hub.say('zamanlanmış rutinler neler')).reply, /07:00 günaydın, 23:00 iyi geceler/);
    assert.match((await hub.say('zamanlanmış rutinleri sil')).reply, /silindi/);
    assert.match((await hub.say('zamanlanmış rutinler neler')).reply, /yok/);
  } finally { hub.stop(); }
});
