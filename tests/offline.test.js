'use strict';
// Uygulamadaki çevrimdışı ayrıştırıcı (LocalCommands.java) sunucudaki kurallarla (phoneIntent) aynı sonucu vermeli.
// JDK (javac) yoksa atlanır. APK kaynağı ../evim-android altında olduğundan yoksa yine atlanır.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { startHub } = require('./helpers');

const SRC = path.resolve(__dirname, '..', 'android', 'app', 'src', 'main', 'java', 'com', 'evim', 'app', 'LocalCommands.java');
const src = SRC;
const javaBin = () => {
  const cands = [process.env.JAVA_HOME && path.join(process.env.JAVA_HOME, 'bin'), 'C:\Program Files\Eclipse Adoptium\jdk-17.0.20.101-hotspot\bin', 'C:\Program Files\Android\Android Studio\jbr\bin'].filter(Boolean);
  return cands.find(d => fs.existsSync(path.join(d, 'javac.exe')) || fs.existsSync(path.join(d, 'javac')));
};

const CASES = ['kendi sesini yükselt', 'kendi sesini kıs', 'daha yüksek sesle konuş', 'sesin çok kısık', 'kendi sesini yüzde 70 yap', 'yediye kur', 'beş dakika kur', 'sabahki alarmı uçur', 'rahatsız etme', 'rahatsız etme modunu aktif hale getirir misin', 'ışığı yak', 'ışığı söndür', 'telefonu çaldır', 'kes müziği', 'ara anneyi', 'yarın sabah 7 buçukta alarm kur', 'akşam 8de alarm kur', 'alarmı saat 6:45e kur', 'beni yarın sabah yediye uyandır', 'bir saat sonra alarm kur', 'alarmlarım neler', 'alarmı iptal et',
  'bu gece 11de alarm', 'öğlen 1de alarm kur', 'gece 3te alarm', 'akşam sekizde beni uyar', 'sabah 12de alarm kur', 'alarm 18:05', '10 dakika sonra hatırlat', 'yarım saat sonra çamaşırları hatırlat',
  '5 dakikalık zamanlayıcı kur', 'bir buçuk saat sonra bana su içmemi hatırlat', 'otuz saniye sonra hatırlat', 'yirmi beş dakika zamanlayıcı', 'bir saat kırk dakika sonra ocağı kapatmamı hatırlat',
  'pomodoro başlat', '50 dakikalık pomodoro', 'zamanlayıcıyı iptal et', 'zamanlayıcıda ne kadar kaldı', 'telefonun ekranını kapat', 'telefonu kilitle', 'el fenerini aç', 'feneri kapat', 'sonraki şarkı', 'önceki şarkıya geç', 'şarkıyı başa sar', 'müziği durdur',
  'telefonun sesini yüzde 40 yap', 'telefonu sessize al', 'telefonun sesini kıs', 'telefonun sesini aç', 'pil ne durumda', 'rahatsız etme modunu aç', 'telefonun rahatsız etme modunu kapat',
  'bugün takvimimde ne var', 'yarın toplantım var mı', 'her gün sabah 9da ilaç içmemi hatırlat', 'hafta içi her gün 7de alarm kur', 'her pazartesi akşam 6da spora gitmemi hatırlat', 'hafta sonu 10 buçukta alarm kur', 'her sabah 7 buçukta alarm kur', 'yarın 7 buçukta alarm kur', '20 dakika sonra telefonun ekranını kapat', '30 dakika sonra ekranı kapat', 'uyku zamanlayıcısı 45 dakika', 'telefonumu bul', 'telefon nerede', 'kronometre başlat', 'kronometreyi durdur', 'kronometre kaç oldu', 'bu şarkı ne', 'ne çalıyor', 'hangi şarkı çalıyor', 'bildirimlerimi oku', 'yeni mesajım var mı', 'kim yazdı', 'mesajlarımı oku', 'cevap ver geliyorum', 'whatsapp cevap ver: yolda 5 dakikaya oradayım', 'anneyi ara', "ahmet'i ara", 'babamı ara', 'ayşe hanımı ara', 'lütfen annemi ara', 'son aramalarım', 'cevapsız aramalarım var mı'];
const NONE = ['bilgisayarım nerede', 'robotu bul', 'annemin numarasını bul', 'bilgisayarda sonraki şarkı', 'youtubeda tarkan ara', 'sesi aç ve ara', 'saat 5 te ara', 'robotu ara', 'fenerbahçe maçı kaç kaç', 'sesi aç', 'film modunu aç', 'ekranı kapat', 'robotun rahatsız etme modunu aç', 'robotun pili kaç', 'saat kaç', 'merhaba nasılsın'];

test('çevrimdışı ayrıştırıcı (Java) sunucu kurallarıyla aynı sonucu verir', async (t) => {
  const jb = javaBin();
  if (!jb || !fs.existsSync(src)) return t.skip('JDK ya da APK kaynağı yok');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evim-java-'));
  try {
    const jroot = path.join(__dirname, 'java');
    const files = [path.join(jroot, 'org', 'json', 'JSONObject.java'), path.join(jroot, 'org', 'json', 'JSONArray.java'), path.join(jroot, 'com', 'evim', 'app', 'Main.java'), src];
    const c = spawnSync(path.join(jb, process.platform === 'win32' ? 'javac.exe' : 'javac'), ['-encoding', 'UTF-8', '-d', tmp, ...files], { encoding: 'utf8' });
    assert.equal(c.status, 0, 'derleme: ' + c.stderr);
    const SCORES = [['anneyi', 'Anne', 2], ['annem', 'Annem', 3], ['annem', 'Anne', 2], ['ahmet i', 'Ahmet Yılmaz', 3], ['ahmet', 'Mehmet Ali', 0], ['ayşe hanımı', 'Ayşe', 3], ['ahmet yılmaz', 'Ahmet Kaya', 0], ['yılmaz olan', 'Ahmet Yılmaz', 3, 'L'], ['kaya', 'Ahmet Yılmaz', 0, 'L'], ['kaya olan', 'Ahmet Kaya', 3, 'L'], ['babamı', 'Babam', 2], ['ali', 'Alican', 1], ['al', 'Ali', 0]];
    const all = [...CASES, ...NONE, ...SCORES.map(([q, n, , kind]) => `${kind || 'S'}|${q}|${n}`)];
    const r = spawnSync(path.join(jb, process.platform === 'win32' ? 'java.exe' : 'java'), ['-Dfile.encoding=UTF-8', '-cp', tmp, 'com.evim.app.Main'], { input: all.join('\n') + '\n', encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const lines = r.stdout.trim().split(/\r?\n/);
    assert.equal(lines.length, all.length);
    SCORES.forEach(([q, n, want], k) => assert.equal(Number(lines[CASES.length + NONE.length + k]), want, `eşleşme skoru ${q} ~ ${n}`));
    const hub = await startHub();
    try {
      for (let i = 0; i < CASES.length + NONE.length; i++) {
        const text = all[i], local = lines[i] === '-' ? null : JSON.parse(lines[i])[0];
        const srv = (await hub.say(text)).phone;
        if (i >= CASES.length) { assert.equal(local, null, `${text}: Java anlamamalı`); assert.equal(srv, undefined, `${text}: sunucu da telefona göndermemeli`); continue; }
        assert.ok(local, `${text}: Java anlamadı`);
        assert.ok(srv && srv[0], `${text}: sunucu anlamadı`);
        for (const [k, v] of Object.entries(local)) assert.deepEqual(srv[0][k], v, `${text}: '${k}' Java=${JSON.stringify(v)} sunucu=${JSON.stringify(srv[0][k])}`);
      }
    } finally { hub.stop(); }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
