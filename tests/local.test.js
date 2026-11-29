'use strict';
// Yerel (yapay zekâsız) bilgi ve komutlar: küçük sohbet, hesap, tarih/bayram, telefonu bul, kronometre, çalan şarkı.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startHub } = require('./helpers');

let hub;
test.before(async () => { hub = await startHub(); });
test.after(() => hub && hub.stop());
const run = async (text, extra) => hub.say(text, extra);

test('yerel bilgi: küçük sohbet, yazıyla hesap, yüzde/karekök, tarih ve bayram, telefonu bul/kronometre/çalan şarkı', async () => {
  for (const t of ['merhaba', 'nasılsın', 'sen kimsin', 'bana fıkra anlat', 'sıkıldım', 'zar at', 'yazı tura at']) {
    const r = await run(t);
    assert.ok(r.ok && r.reply && r.intents[0].act === 'talk', `${t}: ${JSON.stringify(r)}`);
  }
  for (const [t, v] of [['yüz yirmi bölü dört', '30'], ['5 çarpı 7', '35'], ["15'in yüzde 20'si kaç", '3'], ['karekök 144', '12'], ["7'nin karesi", '49'], ['iki artı üç çarpı dört', '14'], ['bin iki yüz bölü altı', '200']]) {
    const r = await run(t);
    assert.equal(r.reply, `Sonuç ${v}.`, t);
  }
  assert.match((await run('bayrama kaç gün var')).reply, /Bayramı için \d+ gün var/);
  assert.match((await run('yılın kaçıncı haftası')).reply, /Yılın \d+\. haftasındayız/);
  assert.match((await run('bugünün tarihi ne')).reply, /^Bugün \d+ /);
  assert.equal((await run('telefonumu bul')).phone[0].cmd, 'find_phone');
  assert.equal((await run('kronometre başlat')).phone[0].cmd, 'stopwatch_start');
  assert.equal((await run('kronometre kaç oldu')).phone[0].cmd, 'stopwatch_read');
  assert.equal((await run('kronometreyi durdur')).phone[0].cmd, 'stopwatch_stop');
  assert.equal((await run('bu şarkı ne')).phone[0].cmd, 'now_playing');
  assert.equal((await run('bilgisayarım nerede')).phone, undefined);        // bilgisayar komutu telefona gitmez
  assert.equal((await run('parlaklığı yüzde 40 yap')).intents[0].act, 'brightness');   // yüzde ifadesi hesap sanılmaz
  assert.equal((await run('10 dakika sonra yüzde 20 hatırlat')).phone[0].cmd, 'timer_set');
});

test('cümle listesi: hatırlat/kur/zamanlayıcı başlat, rahatsız etme, ışığı yak, listeler, tamlamalı hesap, sohbet', async () => {
  const act = async t => { const r = await run(t); return (r.intents && r.intents[0]) || {}; };
  for (const t of ['çamaşırı hatırlat', 'hatırlat su içmeyi', 'hatırlatma ekle']) assert.equal((await act(t)).act, 'asktime', t);
  assert.equal((await act('zamanlayıcı başlat')).act, 'asktime');
  assert.equal((await act('beş dakika kur')).cmd, 'timer_set');
  assert.equal((await act('yediye kur')).cmd, 'alarm_set');
  assert.equal((await act('sabahki alarmı uçur')).cmd, 'alarm_cancel');
  assert.equal((await act('rahatsız etme')).cmd, 'dnd_on');
  assert.equal((await act('rahatsız etme modunu aktif hale getirir misin')).cmd, 'dnd_on');
  assert.equal((await act('ışığı yak')).cmd, 'torch_on');
  assert.equal((await act('ışığı söndür')).cmd, 'torch_off');
  assert.equal((await act('telefonu çaldır')).cmd, 'find_phone');
  assert.equal((await act('ekran görüntüsü')).cmd, 'screenshot');
  assert.equal((await act('şu an saatin tam olarak kaç olduğunu söyler misin')).act, 'time');
  assert.equal((await act('bugün ne')).act, 'date');
  assert.equal((await act('yarın yağmur var mı')).act, 'weather');
  assert.equal((await act('yardımın için çok teşekkür ederim eline sağlık')).act, 'bye');
  assert.equal((await act('naber nasılsın')).kind, 'how');
  assert.equal((await act('canım çok sıkıldı bana komik bir fıkra anlatır mısın')).kind, 'joke');
  assert.equal((await run('yüz kırk dördün karekökü')).reply, 'Sonuç 12.');
  assert.equal((await act('kes müziği')).cmd, 'playpause');
  assert.equal((await act('hatırlatıcıyı iptal et')).act !== 'asktime', true);
  // listeler: "liste" demeden ekle; çıkarma yalnızca listede varsa
  assert.match((await run('süt ekle')).reply, /süt listeye eklendi/);
  assert.match((await run('alışveriş listesine ekmek ve yumurta ekler misin')).reply, /ekmek, yumurta listeye eklendi/);
  assert.match((await run('listeye bi kola at')).reply, /kola listeye eklendi/);
  assert.match((await run('sütü çıkar')).reply, /süt listeden çıkarıldı/);
  assert.match((await run('çıkar ekmeği')).reply, /ekmek listeden çıkarıldı/);
  assert.equal((await act('klimayı çıkar')).act, undefined);                 // listede olmayan şey "çıkar" ile listeye yönlenmez
  assert.equal((await act('alarm ekle')).act !== 'list', true);
});

