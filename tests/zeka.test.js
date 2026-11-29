'use strict';
// Jarvis'in zekâsı: ada göre şarkı çalma, eşya yeri hafızası, borsa/altın fiyat alarmı (yalnızca ayrıştırma; fiyat ağı kullanılmaz).
const test = require('node:test');
const assert = require('node:assert/strict');
const { startHub } = require('./helpers');

let hub;
test.before(async () => { hub = await startHub(); });
test.after(() => hub && hub.stop());
const run = async (text, extra) => hub.say(text, extra);
const act = async t => { const r = await run(t); return (r.intents && r.intents[0]) || {}; };

test('şarkı adıyla çal: ad cümleden çıkar, çıplak medya komutları bozulmaz', async () => {
  // test hub'ında bilgisayar ajanı yok: telefona gider
  const r = await run('tarkan şımarık çal');
  assert.equal(r.intents[0].act, 'song');
  assert.equal(r.intents[0].q, 'tarkan şımarık');
  assert.equal(r.phone[0].cmd, 'play_search');
  assert.equal(r.phone[0].q, 'tarkan şımarık');
  assert.equal((await act('bana sezen aksu çalar mısın')).q, 'sezen aksu');
  assert.equal((await act('çal duman')).q, 'duman');
  assert.equal((await act('telefonda mabel matiz çal')).where, 'phone');
  for (const t of ['müziği çal', 'şarkıyı çal', 'bana bir şarkı çal', 'sonraki şarkıyı çal', 'çal']) assert.notEqual((await act(t)).act, 'song', t);
  assert.equal((await act("youtube'dan tarkan şımarık çal")).act, 'ytplay');       // açıkça YouTube denmişse eski yol
});

test('yer hafızası: "anahtarı çekmeceye koydum" -> "anahtar nerede"', async () => {
  assert.equal((await act('anahtarı çekmeceye koydum')).act, 'place');
  const r = await run('anahtar nerede');
  assert.equal(r.reply, 'Anahtarı çekmeceye koyduğunu söylemiştin.');
  assert.match((await run('anahtarı nereye koydum')).reply, /çekmeceye koyduğunu/);
  await run('anahtarı salondaki rafa bıraktım');                                      // yeni yer eskisinin yerine geçer
  assert.match((await run('anahtar nerede')).reply, /rafa bıraktığını/);
  assert.match((await run('ne hatırlıyorsun')).reply, /rafa bıraktığını/);
  assert.equal((await act('robot nerede')).act, 'robot');                             // kayıtlı olmayan eşya başka komutlara dokunmaz
  assert.equal((await act('ödevi unuttum')).act === 'place', false);                  // yer söylenmeyen cümle kaydedilmez
  assert.equal((await run('anahtarı unut')).reply, 'Unuttum.');
  assert.notEqual((await act('anahtar nerede')).act, 'place');
});

test('fiyat alarmı: hisse ya da altın + sayı + haber ver', async () => {
  let i = await act('bimas 400 liraya çıkınca haber ver');
  assert.deepEqual([i.act, i.key, i.target, i.dir], ['price', 'BIMAS', 400, 'up']);
  i = await act('tüpraş 380 in altına düşerse haber ver');
  assert.deepEqual([i.act, i.key, i.target, i.dir], ['price', 'TUPRS', 380, 'down']);
  i = await act('altın 6.000 olunca söyle');
  assert.deepEqual([i.act, i.key, i.target, i.dir], ['price', 'GOLD', 6000, null]);
  i = await act('enjsa 108,5 lira olunca haber ver');
  assert.equal(i.target, 108.5);
  assert.equal((await act('borsa alarmlarım')).op, 'list');
  assert.equal((await act('fiyat alarmlarını sil')).op, 'clear');
  assert.equal((await run('fiyat alarmlarını sil')).reply, 'Zaten fiyat alarmın yoktu.');
  assert.equal((await act('yarın sabah yediye alarm kur')).act === 'price', false);   // saat alarmı karışmaz
  assert.equal((await act('bimas nedir')).act === 'price', false);
});

test('"yanlış anladın": son komutu hatalı işaretler, kalıcı kayda yazar', async () => {
  await run('saat kaç');
  assert.equal((await act('yanlış anladın')).act, 'wrong');
  assert.match((await run('öyle demedim')).reply, /not aldım/);
  const d = (await hub.req('POST', '/api/diag', { body: {} })).json;
  assert.ok(d.entries.some(e => e.bad === true), 'hatalı işaretli kayıt yok');
  assert.equal((await act('saat kaç')).act === 'wrong', false);
});

test('xbox aç/kapat: hesap girişi yoksa durum söylemez, ayarlanmadığını söyler', async () => {
  for (const x of ['xboxu kapat', 'xboxu kapatır mısın', 'xboxu aç', 'xboxta rdr2 aç', 'xboxtan red dead redemption oyna', "tv'yi aç", 'televizyonu kapat']) assert.match((await run(x)).reply, /hesap girişi ayarlanmamış/, x);
  assert.doesNotMatch((await run('xbox açık mı')).reply, /hesap girişi/);
});
