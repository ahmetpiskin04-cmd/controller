'use strict';
// Kural tabanlı sesli komut gerilemeleri (yapay zekâ kapalı, bilgisayar ajanı yok). Her satır: [cümle, beklenen].
const test = require('node:test');
const assert = require('node:assert/strict');
const { startHub, sleep } = require('./helpers');

let hub;
test.before(async () => { hub = await startHub(); });
test.after(() => hub && hub.stop());

const run = async (text, extra) => hub.say(text, extra);

test('alarm: saat ayrıştırma (24 saat, gün, dönem)', async () => {
  const cases = [
    ['yarın sabah 7 buçukta alarm kur', 7, 30, 'tomorrow'], ['akşam 8de alarm kur', 20, 0, ''], ['alarmı saat 6:45e kur', 6, 45, ''],
    ['beni yarın sabah yediye uyandır', 7, 0, 'tomorrow'], ['bu gece 11de alarm', 23, 0, 'today'], ['öğlen 1de alarm kur', 13, 0, ''],
    ['gece 3te alarm', 3, 0, ''], ['akşam sekizde beni uyar', 20, 0, ''], ['yarın sabah erken kalkmam lazım yediye alarm kurar mısın', 7, 0, 'tomorrow'],
    ['sabah 12de alarm kur', 0, 0, ''], ['alarm 18:05', 18, 5, ''],
  ];
  for (const [text, h, m, day] of cases) {
    const r = await run(text);
    const ph = (r.phone || [])[0] || {};
    assert.deepEqual([ph.cmd, ph.hour, ph.min, ph.day], ['alarm_set', h, m, day], `${text} -> ${JSON.stringify(r.phone)}`);
  }
  assert.equal((await run('bir saat sonra alarm kur')).phone[0].cmd, 'timer_set');
  assert.equal((await run('alarmlarım neler')).phone[0].cmd, 'alarm_list');
  assert.equal((await run('alarmı iptal et')).phone[0].cmd, 'alarm_cancel');
});

test('zamanlayıcı ve hatırlatıcı süreleri', async () => {
  const cases = [['10 dakika sonra hatırlat', 600], ['yarım saat sonra çamaşırları hatırlat', 1800], ['5 dakikalık zamanlayıcı kur', 300], ['bir buçuk saat sonra bana su içmemi hatırlat', 5400],
    ['otuz saniye sonra hatırlat', 30], ['yirmi beş dakika zamanlayıcı', 1500], ['bir saat kırk dakika sonra ocağı kapatmamı hatırlat', 6000], ['pomodoro başlat', 1500], ['50 dakikalık pomodoro', 3000]];
  for (const [text, sec] of cases) {
    const r = await run(text);
    assert.equal(r.phone && r.phone[0].sec, sec, `${text} -> ${JSON.stringify(r.phone)}`);
  }
  assert.equal((await run('yarım saat sonra çamaşırları hatırlat')).phone[0].label, 'çamaşırları');
});

test('uyku zamanlayıcısı: süre dolunca müziği durdurup ekranı kapatır', async () => {
  for (const [text, sec] of [['20 dakika sonra telefonun ekranını kapat', 1200], ['30 dakika sonra ekranı kapat', 1800], ['uyku zamanlayıcısı 45 dakika', 2700], ['bir saat sonra telefonu kilitle', 3600]]) {
    const r = await run(text);
    assert.deepEqual([r.phone && r.phone[0].cmd, r.phone && r.phone[0].sec], ['sleep_timer', sec], text);
  }
  const q = await run('uyku zamanlayıcısı kur');
  assert.match(q.reply, /Kaç dakika/);
  assert.equal(q.follow, true);
  assert.equal((await run('20 dakika')).phone[0].cmd, 'sleep_timer');            // bir önceki sorunun cevabı
  assert.equal((await run('bilgisayarı 20 dakika sonra kapat')).phone, undefined);   // bilgisayar komutu telefona gitmez
});

test('saatli hatırlatıcı ve saatsiz "alarm kur" saat sorar', async () => {
  const a = (await run('akşam 8de çamaşırları hatırlat')).phone[0];
  assert.deepEqual([a.cmd, a.hour, a.min, a.label], ['alarm_set', 20, 0, 'çamaşırları']);
  const b = (await run('yarın 3te hatırlat doktor')).phone[0];      // dönem yok: 1-7 arası saat öğleden sonra sayılır
  assert.deepEqual([b.hour, b.day, b.label], [15, 'tomorrow', 'doktor']);
  const q = await run('alarm kur');
  assert.match(q.reply, /Saat kaçta/);
  assert.equal(q.follow, true);
  const c = (await run('yarın sabah yedi buçuk')).phone[0];         // bir önceki "Saat kaçta?" sorusunun cevabı
  assert.deepEqual([c.cmd, c.hour, c.min, c.day], ['alarm_set', 7, 30, 'tomorrow']);
  assert.equal((await run('yarın sabah yedi buçuk')).phone, undefined);   // soru yoksa tek başına saat bir şey kurmaz
  assert.match((await run('zamanlayıcı kur')).reply, /Kaç dakika/);
  assert.equal((await run('15 dakika')).phone[0].sec, 900);
});

test('alışveriş listesi ve notlar', async () => {
  await run('listeyi temizle');
  assert.match((await run('alışveriş listesine süt ve ekmek ekle')).reply, /süt, ekmek listeye eklendi/);
  assert.match((await run('yumurta ve peynir alışveriş listesine ekle')).reply, /yumurta, peynir/);
  assert.match((await run('listemde ne var')).reply, /4 ürün/);
  assert.match((await run('listeden süt çıkar')).reply, /süt listeden çıkarıldı/);
  assert.match((await run('marketten pirinç almam gerek listeye yaz')).reply, /pirinç listeye eklendi/);
  assert.match((await run('listeyi temizle')).reply, /temizlendi/);
  assert.match((await run('listemde ne var')).reply, /boş/);
  await run('notlarımı sil');
  assert.match((await run('not al: yarın toplantı saat üçte')).reply, /Not alındı/);
  assert.match((await run('notlarımı oku')).reply, /yarın toplantı saat üçte/);
});

test('hesap, birim, şehir, pencere, rutin', async () => {
  assert.match((await run('12 çarpı 5')).reply, /Sonuç 60/);
  assert.match((await run('100 bölü 8 artı 3')).reply, /15,5/);
  assert.match((await run('5 mil kaç kilometre')).reply, /8,05 kilometre/);
  assert.match((await run('100 fahrenheit kaç celsius')).reply, /37,78/);
  assert.match((await run('şehrimi izmir yap')).reply, /İzmir/);
  assert.equal((await run('pencereyi sola yasla')).intent.cmd, 'snapleft');
  assert.equal((await run('pencereyi büyüt')).intent.cmd, 'maximize');
  assert.match((await run('günaydın')).reply, /^Günaydın\. /);   // üslup kapalıyken "efendim" yok
  assert.match((await run('iyi geceler')).reply, /İyi geceler/);
  assert.match((await run('çıkıyorum')).reply, /İyi günler/);
  assert.match((await run('eve geldim')).reply, /Hoş geldiniz/);
});

test('telefon komutları ve PC komutlarıyla karışmama', async () => {
  assert.equal((await run('telefonun ekranını kapat')).phone[0].cmd, 'screen_off');
  assert.equal((await run('telefonu kilitle')).phone[0].cmd, 'screen_off');
  assert.equal((await run('el fenerini aç')).phone[0].cmd, 'torch_on');
  assert.equal((await run('feneri kapat')).phone[0].cmd, 'torch_off');
  assert.equal((await run('telefonun sesini yüzde 40 yap')).phone[0].level, 40);
  assert.equal((await run('telefonu sessize al')).phone[0].level, 0);
  assert.equal((await run('telefonun sesini kıs')).phone[0].cmd, 'vol_down');
  assert.equal((await run('pil ne durumda')).phone[0].cmd, 'battery');
  assert.equal((await run('rahatsız etme modunu aç')).phone[0].cmd, 'dnd_on');
  // PC komutları telefona gitmemeli
  for (const t of ['ekranı kapat', 'sesi aç', 'film modunu aç', 'parlaklığı yüzde 40 yap']) assert.equal((await run(t)).phone, undefined, t);
  // "fenerbahçe" el feneri sayılmaz
  assert.equal((await run('fenerbahçe maçı kaç kaç')).phone, undefined);
  // robotun rahatsız etme modu telefona gitmez
  assert.equal((await run('robotun rahatsız etme modunu aç')).phone, undefined);
});

test('sohbeti bitirme ve onay akışı', async () => {
  for (const t of ['sağ ol', 'tamam teşekkürler', 'görüşürüz', 'bu kadar']) assert.equal((await run(t)).end, true, t);
  assert.notEqual((await run('sağ ol ışığı kapat')).end, true);
  // kapatma: varsayılan onay sormaz (7 sn gecikmeli, "iptal et" ile durdurulur); hub.json confirmPower:true ile onay geri gelir. Çevrimiçi sahte ajanla.
  const http = require('node:http');
  const calls = [];
  const fake = http.createServer((req, res) => { calls.push(req.url); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}'); });
  const port = 4900 + Math.floor(Math.random() * 90);
  await new Promise(r => fake.listen(port, '127.0.0.1', r));
  const waitOnline = async hub => { for (let i = 0; i < 40; i++) { if (!/kapalı/.test((await hub.say('bilgisayarı kilitle')).reply)) return; await sleep(300); } };
  try {
    const h1 = await startHub({ config: { pc: { ip: '127.0.0.1', port, secret: 'x' } } });
    try {
      await waitOnline(h1);
      calls.length = 0;
      const direct = await h1.say('bilgisayarı kapat');
      assert.ok(!/Evet de/.test(direct.reply), 'varsayılanda onay sorulmamalı: ' + direct.reply);
      assert.match(direct.reply, /7 saniye içinde kapanıyor/);
      assert.equal(direct.follow, true, 'cevaptan sonra "Jarvis" beklemeden dinlemeli');
      assert.ok(calls.includes('/cmd/shutdown'), 'kapatma komutu ajana gitmeli: ' + calls.join());
      const stop = await h1.say('dur');                                     // geri sayımda tek kelime yeter
      assert.match(stop.reply, /iptal edildi/);
      assert.ok(calls.includes('/cmd/cancel'), 'iptal ajana gitmeli: ' + calls.join());
      assert.notEqual((await h1.say('dur')).reply, 'Kapatma iptal edildi.', 'geri sayım bitince "dur" artık iptal değil');
    } finally { h1.stop(); }
    const h2 = await startHub({ config: { confirmPower: true, pc: { ip: '127.0.0.1', port, secret: 'x' } } });
    try {
      await waitOnline(h2);
      calls.length = 0;
      const ask = await h2.say('bilgisayarı kapat');
      assert.match(ask.reply, /kapatılsın mı\? Evet de/);
      assert.equal(ask.follow, true);
      assert.ok(!calls.includes('/cmd/shutdown'), 'onaydan önce kapatılmamalı');
      assert.match((await h2.say('hayır')).reply, /Vazgeçtim/);
    } finally { h2.stop(); }
  } finally { fake.close(); }
});

test('hızlı yol kapatılabilir ve yapay zekâ kapalıyken kurallar çalışır', async () => {
  const r = await run('saat kaç');
  assert.ok(r.ok && /Saat \d\d:\d\d/.test(r.reply));
  const unknown = await run('xyzzy bla bla bla');
  assert.equal(unknown.ok, false);
});

test('liste API ve özel rutin adımları', async () => {
  const h = await startHub({ config: { routines: { leaving: ['screens_off', 'tehlikeli_adim', 'scene_night'], study: ['scene_work'] } } });
  try {
    const call = (body) => h.req('POST', '/api/lists', { body });
    await call({ op: 'clear', list: 'shop' });
    let r = (await call({ op: 'add', list: 'shop', text: 'süt, ekmek ve peynir' })).json;
    assert.deepEqual(r.shop, ['süt', 'ekmek', 'peynir']);
    r = (await call({ op: 'remove', list: 'shop', index: 1 })).json;
    assert.deepEqual(r.shop, ['süt', 'peynir']);
    r = (await call({ op: 'remove', list: 'shop', index: 99 })).json;
    assert.equal(r.shop.length, 2, 'geçersiz sıra listeyi bozmamalı');
    r = (await call({ op: 'add', list: 'note', text: '<b>önemli</b> not' })).json;
    assert.ok(!/[<>]/.test(r.note[r.note.length - 1].x));
    assert.equal((await h.anon('POST', '/api/lists', { body: { op: 'get' } })).status, 401);
    assert.equal((await call({ op: 'add', list: 'zzz', text: 'x' })).status, 200);
    // özel rutin: bilinmeyen adım yok sayılır, selam yine söylenir
    assert.match((await h.say('çıkıyorum')).reply, /^İyi günler\.$/);
    assert.match((await h.say('ders çalışıyorum')).reply, /İyi çalışmalar\./);
    assert.deepEqual(h.logs.filter(l => /istek hatası/.test(l)), []);
  } finally { h.stop(); }
});

test('takvim komutları', async () => {
  const h = await startHub();
  try {
    assert.equal((await h.say('bugün takvimimde ne var')).phone[0].cmd, 'calendar_today');
    assert.equal((await h.say('yarın toplantım var mı')).phone[0].cmd, 'calendar_tomorrow');
    assert.equal((await h.req('POST', '/api/voice', { body: { text: 'bugün takvimimde ne var' } })).json.phone, undefined);
  } finally { h.stop(); }
});

test('arama, mesaj, arama geçmişi: kural, güvenlik ve karışmama', async () => {
  const h = await startHub();
  try {
    const call = (await h.say('anneyi ara')).phone[0];
    assert.deepEqual([call.cmd, call.name], ['call', 'anneyi']);
    const sms = (await h.say('anneme mesaj gönder geç kalacağım')).phone[0];
    assert.deepEqual([sms.cmd, sms.name, sms.text], ['sms', 'anneme', 'geç kalacağım']);
    assert.equal((await h.say('anneye mesaj gönder')).phone[0].text, '');
    assert.equal((await h.say('son aramalarım')).phone[0].cmd, 'calllog');
    // acil numaralar ve karışabilecek cümleler
    for (const t of ['112yi ara', 'polisi ara', 'ambulansı ara', '155i ara']) { const r = await h.say(t); assert.equal(r.phone, undefined, t); assert.match(r.reply, /Acil numaraları sesle aramıyorum/, t); }
    for (const t of ['youtubeda tarkan ara', 'google da hava durumu ara', 'sesi aç ve ara', 'robotu ara']) assert.equal((await h.say(t)).phone, undefined, t);
    // metin temizliği
    const evil = (await h.say('anneme mesaj gönder <script>x</script> $(rm -rf) merhaba')).phone[0];
    assert.ok(!/[<>$()]/.test(evil.text), evil.text);
    // telefon bayrağı yoksa çalışmaz
    assert.equal((await h.req('POST', '/api/voice', { body: { text: 'anneyi ara' } })).json.phone, undefined);
  } finally { h.stop(); }
});

test('misafir arama/mesaj yapamaz', async () => {
  const h = await startHub({ config: { guestPin: '4321' } });
  try {
    const gt = (await h.anon('POST', '/api/login', { body: { pin: '4321' } })).json.token;
    const r = await h.anon('POST', '/api/voice', { headers: { Authorization: 'Bearer ' + gt }, body: { text: 'anneyi ara', phone: true } });
    assert.match(r.json.reply, /yetkin yok/);
    assert.equal(r.json.phone, undefined);
  } finally { h.stop(); }
});

test('tekrarlayan alarm/hatırlatıcı, takvime ekleme, kişisel hafıza', async () => {
  const h = await startHub();
  try {
    const cases = [
      ['her gün sabah 9da ilaç içmemi hatırlat', { hour: 9, min: 0, rep: [0, 1, 2, 3, 4, 5, 6], label: 'ilaç içmemi' }],
      ['hafta içi her gün 7de alarm kur', { hour: 7, min: 0, rep: [1, 2, 3, 4, 5], label: '' }],
      ['her pazartesi akşam 6da spora gitmemi hatırlat', { hour: 18, rep: [1], label: 'spora gitmemi' }],
      ['hafta sonu 10 buçukta alarm kur', { hour: 10, min: 30, rep: [0, 6] }],
    ];
    for (const [text, want] of cases) {
      const ph = (await h.say(text)).phone[0];
      assert.equal(ph.cmd, 'alarm_set', text);
      for (const [k, v] of Object.entries(want)) assert.deepEqual(ph[k], v, `${text}: ${k}`);
    }
    // takvime ekleme: dönem yoksa 1-7 arası öğleden sonra sayılır; dönem varsa olduğu gibi
    const c1 = (await h.say('yarın saat 3e toplantı ekle')).phone[0];
    assert.deepEqual([c1.cmd, c1.title, c1.hour, c1.day], ['calendar_add', 'toplantı', 15, 'tomorrow']);
    const c2 = (await h.say('takvime yarın sabah 8de doktor randevusu ekle')).phone[0];
    assert.deepEqual([c2.title, c2.hour], ['doktor randevusu', 8]);
    // alarmda böyle bir tahmin yok
    assert.equal((await h.say('yarın saat 3e alarm kur')).phone[0].hour, 3);
    // hafıza
    assert.match((await h.say('hatırla: ben vejetaryenim')).reply, /Hatırlayacağım/);
    assert.match((await h.say('hatırla benim kedimin adı pamuk')).reply, /Hatırlayacağım/);
    assert.match((await h.say('hakkımda ne biliyorsun')).reply, /vejetaryenim.*pamuk/);
    assert.match((await h.say('unut: kedimin adı')).reply, /Unuttum/);
    assert.doesNotMatch((await h.say('hakkımda ne biliyorsun')).reply, /pamuk/);
    assert.match((await h.say('hafızayı temizle')).reply, /temizledim/);
    assert.match((await h.say('hakkımda ne biliyorsun')).reply, /bir şey bilmiyorum/);
    // "hatırla" hatırlatıcıyla karışmamalı
    assert.equal((await h.say('10 dakika sonra hatırlat')).phone[0].cmd, 'timer_set');
  } finally { h.stop(); }
});

test('pano: bilgisayardan okur, kapalıyken söyler; misafir kullanamaz', async () => {
  const http = require('node:http');
  const fake = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(req.url === '/clipboard' ? '{"ok":true,"text":"Merhaba dünya, bu bir deneme metnidir."}' : '{"ok":true}'); });
  const port = 4800 + Math.floor(Math.random() * 90);
  await new Promise(r => fake.listen(port, '127.0.0.1', r));
  const off = await startHub();
  const on = await startHub({ config: { guestPin: '4321', pc: { ip: '127.0.0.1', port, secret: 'x' } } });
  try {
    assert.match((await off.say('panodakini oku')).reply, /Bilgisayar kapalı/);
    for (let i = 0; i < 40; i++) { if (!/kapalı/.test((await on.say('panodakini oku')).reply)) break; await sleep(300); }
    assert.match((await on.say('panodakini oku')).reply, /Merhaba dünya/);
    assert.match((await on.say('panodakini çevir')).reply, /Yapay zekâya ulaşamadım/);     // anahtar yok: dürüstçe söyler
    const gt = (await on.anon('POST', '/api/login', { body: { pin: '4321' } })).json.token;
    const g = await on.anon('POST', '/api/voice', { headers: { Authorization: 'Bearer ' + gt }, body: { text: 'panodakini oku' } });
    assert.match(g.json.reply, /yetkin yok/);
    const m = await on.anon('POST', '/api/voice', { headers: { Authorization: 'Bearer ' + gt }, body: { text: 'hatırla: gizli' } });
    assert.match(m.json.reply, /yetkin yok/);
  } finally { off.stop(); on.stop(); fake.close(); }
});
