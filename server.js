// Ev kontrol merkezi: arayüz, cihazlar, PIN. Sürekli açık bir cihazda (ör. telefon) çalışır.
// Bilgisayar komutları agent.js'e iletilir; bilgisayar kapalıyken Wake-on-LAN ile açılır.
const http = require('http');
const https = require('https');
const dgram = require('dgram');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const { AsyncLocalStorage } = require('async_hooks');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');

// Gizli bilgiler proje klasörünün (OneDrive/git) dışında durur: ~/.evim/hub.json
// { pin, pc: { ip, mac, port, secret } }. PIN ilk çalıştırmada üretilir.
const CONFIG_DIR = process.env.EVIM_DIR || path.join(os.homedir(), '.evim');
const CONFIG_FILE = path.join(CONFIG_DIR, 'hub.json');
let config = {};
try { config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch {}
if (!config.pin) {
  config.pin = String(crypto.randomInt(10000000, 100000000));
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), { mode: 0o600 });
}
const SESSION_MS = 30 * 24 * 3600 * 1000;
const sessions = new Map(); // token -> bitiş zamanı
const guestTokens = new Set();                               // misafir PIN'iyle açılan oturumlar: yalnızca sesli komut, kısıtlı işlemler
const ctxStore = new AsyncLocalStorage();
setInterval(() => { const now = Date.now(); for (const [t, exp] of sessions) if (exp < now) sessions.delete(t); }, 3600 * 1000);
const fails = new Map(); // ip -> { n, until }

const sameStr = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// --- Bilgisayar: ajana komut ve Wake-on-LAN ---
const pcCfg = () => config.pc || {};

function wake() {
  const { mac, ip } = pcCfg();
  const hex = String(mac || '').replace(/[^0-9a-f]/gi, '');
  if (hex.length !== 12) return Promise.resolve(false);
  const m = Buffer.from(hex, 'hex');
  const packet = Buffer.concat([Buffer.alloc(6, 0xff), ...Array(16).fill(m)]);
  const targets = ['255.255.255.255'];
  if (ip) targets.push(ip.replace(/\d+$/, '255'));
  return new Promise(resolve => {
    const s = dgram.createSocket('udp4');
    s.once('error', () => { try { s.close(); } catch {} resolve(false); });
    s.bind(() => {
      s.setBroadcast(true);
      let left = targets.length, ok = false;
      for (const t of targets) s.send(packet, 9, t, err => {
        if (!err) ok = true;
        if (--left === 0) { s.close(); resolve(ok); }
      });
    });
  });
}

function agent(method, p, body, ms = 5000) {
  const { ip, port = 3100, secret } = pcCfg();
  return new Promise(resolve => {
    if (!ip || !secret) return resolve({ error: 'ayarlanmamış' });
    const data = body ? JSON.stringify(body) : '';
    const req = http.request({ host: ip, port, path: p, method, timeout: ms, headers: {
      'X-Secret': secret, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } },
      res => {
        let s = '';
        res.on('data', c => s += c);
        res.on('end', () => { try { resolve(JSON.parse(s)); } catch { resolve({ error: 'geçersiz yanıt' }); } });
      });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve({ error: 'kapalı' }));
    req.end(data);
  });
}

// --- Kendini güncelleme: kodu bilgisayardaki ajandan çeker ---
// Güvenlik: dosya listesi ortak anahtarla imzalıdır (HMAC), her dosya SHA-256 ile doğrulanır, yalnızca izinli yollar yazılır,
// yeni server.js yazılmadan önce sözdizimi denetlenir ve eskisi server.js.bak olarak saklanır.
const UPDATE_RE = /^(server\.js|public\/[\w.-]+)$/;
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');

function agentRaw(p) {
  const { ip, port = 3100, secret } = pcCfg();
  return new Promise((resolve, reject) => {
    if (!ip || !secret) return reject(new Error('bilgisayar ayarlı değil'));
    http.get({ host: ip, port, path: p, headers: { 'X-Secret': secret }, timeout: 15000 }, r => {
      const chunks = []; let n = 0;
      r.on('data', d => { n += d.length; if (n > 3e6) { r.destroy(); return reject(new Error('dosya çok büyük')); } chunks.push(d); });
      r.on('end', () => r.statusCode === 200 ? resolve(Buffer.concat(chunks)) : reject(new Error('ajan ' + r.statusCode)));
    }).on('error', () => reject(new Error('bilgisayara ulaşılamadı'))).on('timeout', function () { this.destroy(); });
  });
}
const localSha = rel => { try { return sha256(fs.readFileSync(path.join(__dirname, rel))); } catch { return null; } };

function versionOf() {
  const rels = ['server.js'];
  try { for (const f of fs.readdirSync(PUBLIC)) if (/^[\w.-]+$/.test(f)) rels.push('public/' + f); } catch {}
  return sha256(Buffer.from(rels.sort().map(r => r + ':' + localSha(r)).join('|'))).slice(0, 8);
}

async function updateCheck() {
  const m = JSON.parse((await agentRaw('/update/manifest')).toString());
  const sig = crypto.createHmac('sha256', pcCfg().secret).update(JSON.stringify(m.files)).digest('hex');
  if (!sameStr(sig, m.sig)) throw new Error('imza geçersiz');
  const files = m.files.filter(f => UPDATE_RE.test(f.path));
  return { files, changed: files.filter(f => localSha(f.path) !== f.sha256) };
}

const syntaxOk = buf => new Promise(resolve => {
  const tmp = path.join(os.tmpdir(), 'evim-check-' + process.pid + '.js');
  fs.writeFileSync(tmp, buf);
  execFile(process.execPath, ['--check', tmp], err => { try { fs.unlinkSync(tmp); } catch {} resolve(!err); });
});

async function updateApply() {
  const { changed } = await updateCheck();
  const downloads = [];
  for (const f of changed) {                      // önce hepsini indir ve doğrula, sonra yaz: yarım güncelleme olmasın
    const b = await agentRaw('/update/file?path=' + encodeURIComponent(f.path));
    if (b.length > 2e6 || sha256(b) !== f.sha256) throw new Error(f.path + ' doğrulanamadı');
    if (f.path === 'server.js' && !(await syntaxOk(b))) throw new Error('yeni server.js geçersiz, güncelleme iptal');
    downloads.push({ f, b });
  }
  for (const { f, b } of downloads) {
    const dest = path.join(__dirname, f.path), tmp = dest + '.new';
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(tmp, b);
    if (f.path === 'server.js') try { fs.copyFileSync(dest, dest + '.bak'); } catch {}
    fs.renameSync(tmp, dest);
  }
  return { updated: downloads.length, restart: downloads.some(d => d.f.path === 'server.js') };
}

// --- Robot süpürge: Xiaomi/Dreame, yerel miio protokolü (UDP 54321, ağdan bulut gerekmez) ---
// Robot ayarı (IP, token, model) bilgisayardaki ajandan şifreli olarak bir kez alınıp ~/.evim/robot.json'a yazılır.
const ROBOT_FILE = path.join(CONFIG_DIR, 'robot.json');
const MIIO_HELLO = Buffer.from('21310020ffffffffffffffffffffffffffffffffffffffffffffffffffffffff', 'hex');
let miioSeq = 0;

function robotCfg() {
  try {
    const c = JSON.parse(fs.readFileSync(ROBOT_FILE, 'utf8').replace(/^﻿/, ''));
    return /^[0-9a-f]{32}$/i.test(c.token || '') && /^\d{1,3}(\.\d{1,3}){3}$/.test(c.ip || '') ? c : null;
  } catch { return null; }
}

// Bilgisayardaki ajandan şifreli ayar dosyası al ('robot' ya da 'camera'), ~/.evim/<ad>.json olarak yaz.
async function configSync(name, validate) {
  const p = JSON.parse((await agentRaw('/update/' + name)).toString());
  const d = crypto.createDecipheriv('aes-256-gcm', crypto.createHash('sha256').update(pcCfg().secret).digest(), Buffer.from(p.iv, 'base64'));
  d.setAuthTag(Buffer.from(p.tag, 'base64'));
  const raw = Buffer.concat([d.update(Buffer.from(p.data, 'base64')), d.final()]);
  if (!validate(JSON.parse(raw.toString().replace(/^﻿/, '')))) throw new Error('geçersiz ' + name + ' ayarı');
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(path.join(CONFIG_DIR, name + '.json'), raw, { mode: 0o600 });
}

// --- Kamera: XMEye/NetSurveillance IP kamera, RTSP akışından ffmpeg ile tek kare alınır ---
const CAMERA_FILE = path.join(CONFIG_DIR, 'camera.json');
function cameraCfg() {
  try {
    const c = JSON.parse(fs.readFileSync(CAMERA_FILE, 'utf8').replace(/^﻿/, ''));
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(c.ip || '') && c.user && typeof c.password === 'string' ? c : null;
  } catch { return null; }
}
// Her izlenen kanal için bir ffmpeg açık kalır ve saniyede birkaç JPEG kare üretir (her karede yeniden bağlanma gecikmesi olmaz).
// İstemci "after" ile son gördüğü kare numarasını verir; sunucu yeni kare gelince hemen yanıtlar. İzleyen kalmazsa ffmpeg kapanır.
const camStreams = new Map();   // anahtar: kanal + kalite
const CAM_IDLE_MS = 15000;
function cameraStart(key, ch, hd) {
  const c = cameraCfg();
  if (!c) throw new Error('kamera ayarlanmamış');
  const src = `rtsp://${c.ip}:${c.port || 554}/user=${c.user}&password=${c.password}&channel=${ch}&stream=${hd ? 0 : 1}.sdp?real_stream`;
  const args = ['-loglevel', 'error', '-rtsp_transport', 'tcp', '-fflags', 'nobuffer', '-flags', 'low_delay', '-i', src, '-an',
    '-vf', 'fps=' + (hd ? 3 : 5) + ',scale=' + (hd ? '1280' : '640') + ':-2', '-q:v', '6', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1'];
  const s = { proc: spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'ignore'] }), buf: Buffer.alloc(0), frame: null, seq: 0, last: Date.now(), waiters: [], err: null };
  const finish = err => {
    if (camStreams.get(key) === s) camStreams.delete(key);
    const w = s.waiters; s.waiters = [];
    for (const x of w) { clearTimeout(x.timer); x.reject(err || new Error('kameradan görüntü alınamadı')); }
  };
  s.proc.on('error', e => finish(new Error(e.code === 'ENOENT' ? 'ffmpeg kurulu değil' : 'ffmpeg başlamadı')));
  s.proc.on('close', () => finish());
  s.proc.stdout.on('data', d => {
    s.buf = Buffer.concat([s.buf, d]);
    for (;;) {                                                  // JPEG: FFD8 ile başlar, FFD9 ile biter
      const a = s.buf.indexOf(Buffer.from([0xff, 0xd8]));
      const b = a < 0 ? -1 : s.buf.indexOf(Buffer.from([0xff, 0xd9]), a + 2);
      if (b < 0) { if (s.buf.length > 4e6) s.buf = Buffer.alloc(0); break; }
      s.frame = s.buf.subarray(a, b + 2); s.seq++;
      s.buf = s.buf.subarray(b + 2);
      const ready = s.waiters.filter(x => s.seq > x.after); s.waiters = s.waiters.filter(x => s.seq <= x.after);
      for (const x of ready) { clearTimeout(x.timer); x.resolve({ buf: s.frame, seq: s.seq }); }
    }
  });
  camStreams.set(key, s);
  camSweepStart();
  return s;
}
function cameraFrame(ch, hd, after) {
  const key = ch + (hd ? 'h' : 'l');
  let s = camStreams.get(key);
  try { s = s || cameraStart(key, ch, hd); } catch (e) { return Promise.reject(e); }
  s.last = Date.now();
  if (s.frame && s.seq > after) return Promise.resolve({ buf: s.frame, seq: s.seq });
  return new Promise((resolve, reject) => {
    const w = { after, resolve, reject, timer: setTimeout(() => { s.waiters = s.waiters.filter(x => x !== w); reject(new Error('kameradan görüntü alınamadı')); }, 10000) };
    s.waiters.push(w);
  });
}
let camSweep = null;
function camSweepStart() {
  if (camSweep) return;
  camSweep = setInterval(() => {
    for (const s of camStreams.values()) if (Date.now() - s.last > CAM_IDLE_MS) s.proc.kill();
    if (!camStreams.size) { clearInterval(camSweep); camSweep = null; }
  }, 5000);
  camSweep.unref();
}

async function robotSync() {
  await configSync('robot', c => /^[0-9a-f]{32}$/i.test(c.token || ''));
  return robotCfg();
}
// Tek istek: selam (cihaz kimliği ve saat damgası) + şifreli çağrı (AES-128-CBC, anahtar token'dan türetilir).
function miioCall(cfg, method, params, ms = 4000) {
  return new Promise((resolve, reject) => {
    const token = Buffer.from(cfg.token, 'hex');
    const md5 = b => crypto.createHash('md5').update(b).digest();
    const key = md5(token), iv = md5(Buffer.concat([key, token]));
    const sock = dgram.createSocket('udp4');
    const id = ++miioSeq;
    let sent = false;
    const done = (err, val) => { clearTimeout(timer); try { sock.close(); } catch {} err ? reject(err) : resolve(val); };
    const timer = setTimeout(() => done(new Error('robot cevap vermedi')), ms);
    sock.on('error', done);
    sock.on('message', m => {
      try {
        if (!sent) {
          if (m.length < 32) return;
          sent = true;
          const c = crypto.createCipheriv('aes-128-cbc', key, iv);
          const payload = Buffer.concat([c.update(Buffer.from(JSON.stringify({ id, method, params }))), c.final()]);
          const h = Buffer.alloc(32);
          h.writeUInt16BE(0x2131, 0); h.writeUInt16BE(32 + payload.length, 2);
          h.writeUInt32BE(m.readUInt32BE(8), 8); h.writeUInt32BE(m.readUInt32BE(12) + 1, 12);
          token.copy(h, 16);
          md5(Buffer.concat([h, payload])).copy(h, 16);           // sağlama: başlık (token yerinde) + yük
          sock.send(Buffer.concat([h, payload]), 54321, cfg.ip);
        } else if (m.length > 32) {
          const d = crypto.createDecipheriv('aes-128-cbc', key, iv);
          const j = JSON.parse(Buffer.concat([d.update(m.subarray(32)), d.final()]).toString().replace(/\0+$/, ''));
          if (j.id === id) done(null, j);
        }
      } catch { /* bozuk paket: zaman aşımına bırak */ }
    });
    sock.bind(0, () => sock.send(MIIO_HELLO, 54321, cfg.ip));
  });
}

// Dreame durum kodları (device_status)
// Xiaomi'nin herkese açık cihaz tanımına göre (Mi Robot Vacuum-Mop 2, dreame.vacuum.p2140p)
const ROBOT_STATES = { 1: 'Temizliyor', 2: 'Beklemede', 3: 'Duraklatıldı', 4: 'Duraklatıldı', 5: 'Şarja dönüyor', 6: 'Şarj oluyor', 7: 'Paspaslıyor' };
// okunan değerler: [anahtar, siid, piid]
const ROBOT_PROPS = [['state', 2, 1], ['fault', 2, 2], ['battery', 3, 1], ['suction', 4, 4], ['water', 4, 5],
  ['dndOn', 5, 1], ['dndStart', 5, 2], ['dndEnd', 5, 3], ['volume', 7, 1],
  ['brushMain', 9, 2], ['brushSide', 10, 2], ['filter', 11, 2],
  ['totalTime', 12, 2], ['totalTimes', 12, 3], ['totalArea', 12, 4], ['lastTime', 4, 2], ['lastArea', 4, 3]];
async function robotStatus(cfg) {
  const r = await miioCall(cfg, 'get_properties', ROBOT_PROPS.map(([, siid, piid]) => ({ did: 'x', siid, piid })));
  const out = {};
  ROBOT_PROPS.forEach(([k], i) => { const x = (r.result || [])[i]; out[k] = x && x.code === 0 ? x.value : null; });
  const sc = out.state;
  return { ...out, stateCode: sc, state: ROBOT_STATES[sc] || (sc == null ? 'Bilinmiyor' : 'Durum ' + sc) };
}
// Dreame hata kodları (herkese açık Dreame/Home Assistant tanımı, 1-35). Bilinmeyen kod "hata kodu N" olarak söylenir.
const ROBOT_FAULTS = { 1: 'tekerlek havada kaldı', 2: 'uçurum sensörü kirli ya da robot kenarda', 3: 'tampon sıkışmış', 4: 'robot devrilmiş ya da eğik', 5: 'tampon tekrar tekrar sıkıştı', 6: 'tekerlek tekrar havada kaldı',
  7: 'hareket sensörü kirli', 8: 'toz kutusu takılı değil', 9: 'su tankı takılı değil', 10: 'su tankı boş', 11: 'toz kutusu dolu', 12: 'ana fırça sıkışmış', 13: 'yan fırça sıkışmış', 14: 'fan sorunu',
  15: 'sol tekerlek motoru', 16: 'sağ tekerlek motoru', 17: 'dönerken sıkıştı', 18: 'ilerlerken sıkıştı', 19: 'şarj istasyonunu bulamıyor', 20: 'pil çok düşük', 21: 'şarj hatası', 22: 'pil okunamıyor',
  23: 'iç sistem hatası', 24: 'kamera ya da sensör kapalı', 25: 'hareket edemiyor', 26: 'hareket sensörü kapalı', 27: 'kızılötesi sensör kapalı', 28: 'şarj istasyonunda elektrik yok', 29: 'pil arızası',
  30: 'fan hızı hatası', 31: 'sol tekerlek hızı hatası', 32: 'sağ tekerlek hızı hatası', 33: 'sensör hatası', 34: 'sensör hatası', 35: 'sensör hatası' };
const robotFaultText = c => ROBOT_FAULTS[c] || `hata kodu ${c}`;
// "Robot temizliyor, pil yüzde 60." (+ hata varsa nedeni)
const robotLine = s => `Robot ${String(s.state).toLocaleLowerCase('tr')}${s.battery == null ? '.' : ', pil yüzde ' + s.battery + '.'}${Number(s.fault) > 0 ? ' Hata: ' + robotFaultText(Number(s.fault)) + '.' : ''}`;
const ROBOT_CARE = [['brushMain', 'Ana fırça'], ['brushSide', 'Yan fırça'], ['filter', 'Filtre']];
// Ayarlanabilir değerler: doğrulanır, robota yazılır.
const hhmm = v => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
const ROBOT_SETTINGS = {
  suction: { siid: 4, piid: 4, ok: v => Number.isInteger(v) && v >= 0 && v <= 3 },     // sessiz, standart, orta, güçlü
  water: { siid: 4, piid: 5, ok: v => Number.isInteger(v) && v >= 1 && v <= 3 },       // paspas suyu
  volume: { siid: 7, piid: 1, ok: v => Number.isInteger(v) && v >= 0 && v <= 100 },
  dndOn: { siid: 5, piid: 1, ok: v => typeof v === 'boolean' },
  dndStart: { siid: 5, piid: 2, ok: hhmm },
  dndEnd: { siid: 5, piid: 3, ok: hhmm },
};
async function robotSet(cfg, key, value) {
  const s = ROBOT_SETTINGS[key];
  if (!s || !s.ok(value)) return false;
  const r = await miioCall(cfg, 'set_properties', [{ did: 'x', siid: s.siid, piid: s.piid, value }]);
  return !!(r.result && r.result[0] && r.result[0].code === 0);
}
const ROBOT_ACTIONS = { start: [2, 1], pause: [2, 2], dock: [3, 1], locate: [7, 1] };   // temizle, durdur, şarja dön, beni bul
async function robotAction(cfg, name) {
  const [siid, aiid] = ROBOT_ACTIONS[name];
  const r = await miioCall(cfg, 'action', { did: 'x', siid, aiid, in: [] });
  return !!(r.result && r.result.code === 0);
}

// --- Xbox One: yalnızca durum (SmartGlass keşfi, UDP 5050) ---
// Açık konsol keşif isteğine yanıt verir; yanıt yoksa kapalı ya da uykudadır.
// Uzaktan açma denendi ama kablosuz (Wi-Fi) bağlı konsol uykuda ağdan düştüğü için çalışmadı; bu yüzden kaldırıldı.
const XBOX_FILE = path.join(CONFIG_DIR, 'xbox.json');
function xboxCfg() {
  try {
    const c = JSON.parse(fs.readFileSync(XBOX_FILE, 'utf8').replace(/^﻿/, ''));
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(c.ip || '') && /^F[0-9A-F]{15}$/.test(c.liveId || '') ? c : null;
  } catch { return null; }
}
const sgPacket = (type, version, payload) => {
  const h = Buffer.alloc(6);
  h.writeUInt16BE(type, 0); h.writeUInt16BE(payload.length, 2); h.writeUInt16BE(version, 4);
  return Buffer.concat([h, payload]);
};
// Xbox'u açıp kapatma: yerel ağ protokolü bu konsolda kapatmayı uygulamıyor; resmi Xbox uygulamasının kullandığı Xbox Live bulut yolu çalışıyor.
// Gerekli: Microsoft hesabıyla bir kez giriş (yenileme jetonu bilgisayardaki ~/.evim/xboxms.json'dan şifreli aktarılır), konsolda "Ev Xbox'um" ve uzak özellikler açık.
// Yenileme jetonu her kullanımda yenilenir ve telefondaki dosyaya yazılır; token ekrana/günlüğe yazılmaz.
const XBOXMS_FILE = path.join(CONFIG_DIR, 'xboxms.json');
const XBOX_APP_ID = 'f2b7984e-ab9e-4745-a2c4-b3e7cac4d880';        // kendi Entra uygulama kaydımız (gizli değil)
function httpsJson(host, pth, method, headers, body) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const req = https.request({ host, path: pth, method, headers: { Accept: 'application/json', ...(data ? { 'Content-Length': data.length } : {}), ...headers }, timeout: 15000 }, r => {
      const chunks = []; r.on('data', c => chunks.push(c));
      r.on('end', () => { let j = null; try { j = JSON.parse(Buffer.concat(chunks).toString()); } catch {} resolve({ status: r.statusCode, json: j }); });
    });
    req.on('timeout', () => req.destroy(new Error('zaman aşımı')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
function xboxMsCfg() {
  try {
    const c = JSON.parse(fs.readFileSync(XBOXMS_FILE, 'utf8').replace(/^﻿/, ''));
    return typeof c.refresh === 'string' && c.refresh.length > 50 ? c : null;
  } catch { return null; }
}
// Xbox Live oturumu: yenileme jetonundan XSTS yetkisini üretir. Hata varsa { fail: 'söylenecek cümle' } döner.
async function xboxAuth() {
  let c = xboxMsCfg();
  if (!c) { try { await configSync('xboxms', x => typeof x.refresh === 'string' && x.refresh.length > 50); c = xboxMsCfg(); } catch {} }
  if (!c) return { fail: 'Xbox hesap girişi ayarlanmamış. Bilgisayar açıkken tekrar dene.' };
  const liveId = (xboxCfg() || {}).liveId || c.liveId;
  if (!/^F[0-9A-F]{15}$/.test(liveId || '')) return { fail: 'Xbox ayarlanmamış.' };
  const form = new URLSearchParams({ client_id: XBOX_APP_ID, grant_type: 'refresh_token', refresh_token: c.refresh, scope: 'XboxLive.signin offline_access' }).toString();
  const t = await httpsJson('login.microsoftonline.com', '/consumers/oauth2/v2.0/token', 'POST', { 'Content-Type': 'application/x-www-form-urlencoded' }, form);
  if (t.status !== 200 || !t.json || !t.json.access_token) return { fail: 'Xbox hesabıyla oturum süresi dolmuş, bilgisayarda yeniden giriş gerekiyor.' };
  if (t.json.refresh_token && t.json.refresh_token !== c.refresh) {
    try { fs.writeFileSync(XBOXMS_FILE, JSON.stringify({ ...c, refresh: t.json.refresh_token }), { mode: 0o600 }); } catch {}
  }
  const u = await httpsJson('user.auth.xboxlive.com', '/user/authenticate', 'POST', { 'Content-Type': 'application/json', 'x-xbl-contract-version': '1' },
    { Properties: { AuthMethod: 'RPS', SiteName: 'user.auth.xboxlive.com', RpsTicket: 'd=' + t.json.access_token }, RelyingParty: 'http://auth.xboxlive.com', TokenType: 'JWT' });
  if (u.status !== 200 || !u.json || !u.json.Token) return { fail: 'Xbox girişi alınamadı.' };
  const x = await httpsJson('xsts.auth.xboxlive.com', '/xsts/authorize', 'POST', { 'Content-Type': 'application/json', 'x-xbl-contract-version': '1' },
    { Properties: { UserTokens: [u.json.Token], SandboxId: 'RETAIL' }, RelyingParty: 'http://xboxlive.com', TokenType: 'JWT' });
  if (x.status !== 200 || !x.json || !x.json.Token) return { fail: 'Xbox yetkisi alınamadı.' };
  return { liveId, headers: { 'Content-Type': 'application/json', 'x-xbl-contract-version': '4', skillplatform: 'RemoteManagement',
    Authorization: `XBL3.0 x=${x.json.DisplayClaims.xui[0].uhs};${x.json.Token}` } };
}
async function xboxCommand(au, body) {
  const r = await httpsJson('xccs.xboxlive.com', '/commands', 'POST', au.headers,
    { destination: 'Xbox', sessionId: crypto.randomUUID(), sourceId: 'com.microsoft.smartglass', linkedXboxId: au.liveId, ...body });
  return { code: r.json && r.json.status && r.json.status.errorCode, http: r.status };
}
async function xboxCloudPower(command) {
  try {
    const au = await xboxAuth();
    if (au.fail) return { ok: false, reply: au.fail };
    const r = await xboxCommand(au, { type: 'Power', command, parameters: [{ liveId: au.liveId }] });
    if (r.http === 200 && r.code === 'OK') return { ok: true, reply: command === 'TurnOff' ? 'Xbox kapanıyor.' : 'Xbox açılıyor.' };
    if (r.code === 'UserNotAuthorizedOnXbox') return { ok: false, reply: "Xbox bu hesabı tanımıyor. Konsolda 'Ev Xbox'um' ayarını kontrol et." };
    return { ok: false, reply: command === 'TurnOff' ? 'Xbox kapatma komutunu kabul etmedi.' : 'Xbox açma komutunu kabul etmedi.' };
  } catch { return { ok: false, reply: 'Xbox bulutuna ulaşamadım.' }; }
}

// Sesle oyun açma: "xbox'ta rdr2 aç". Konsolun yüklü oyun listesi (Xbox Live bulutundan, 15 dk önbellekli) adla eşlenir.
const XBOX_GAME_ALIAS = { rdr2: 'red dead redemption 2', rdr: 'red dead redemption', gta: 'grand theft auto', gta5: 'grand theft auto v', fifa: 'fifa', forza: 'forza', halo: 'halo', minecraft: 'minecraft', cod: 'call of duty', fortnite: 'fortnite' };
let xboxGames = { at: 0, list: [] };
const gameKey = s => String(s).toLowerCase().replace(/[™®©:'’\-_.]/g, ' ').replace(/ı/g, 'i').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
async function xboxInstalledGames(au) {
  if (xboxGames.list.length && Date.now() - xboxGames.at < 15 * 60000) return xboxGames.list;
  const r = await httpsJson('xccs.xboxlive.com', `/lists/installedApps?deviceId=${au.liveId}`, 'GET', au.headers);
  const arr = r.status === 200 && r.json && Array.isArray(r.json.result) ? r.json.result : [];
  xboxGames = { at: Date.now(), list: arr.filter(a => a.contentType === 'Game' && a.oneStoreProductId && a.name).map(a => ({ id: a.oneStoreProductId, name: a.name })) };
  return xboxGames.list;
}
function xboxPickGame(list, q) {
  const key = gameKey(XBOX_GAME_ALIAS[gameKey(q).replace(/ /g, '')] || q);
  if (!key) return null;
  const words = key.split(' ');
  const hits = list.filter(g => { const n = gameKey(g.name); return n.includes(key) || words.every(w => n.includes(w)); });
  hits.sort((a, b) => a.name.length - b.name.length);
  return hits[0] || null;
}
async function xboxCloudGame(q) {
  try {
    const au = await xboxAuth();
    if (au.fail) return { ok: false, reply: au.fail };
    const g = xboxPickGame(await xboxInstalledGames(au), q);
    if (!g) return { ok: false, reply: `Xbox'ta ${q} adlı bir oyun bulamadım.` };
    const launch = () => xboxCommand(au, { type: 'Shell', command: 'ActivateApplicationWithOneStoreProductId', parameters: [{ oneStoreProductId: g.id }] });
    const cfg = xboxCfg();
    if (cfg && await xboxProbe(cfg)) {                                   // konsol açık: doğrudan başlat
      const r = await launch();
      return r.http === 200 && r.code === 'OK' ? { ok: true, reply: `${g.name} açılıyor.` } : { ok: false, reply: `Xbox ${g.name} komutunu kabul etmedi.` };
    }
    const w = await xboxCommand(au, { type: 'Power', command: 'WakeUp', parameters: [{ liveId: au.liveId }] });      // kapalı: önce uyandır, hazır olunca başlat
    if (w.http !== 200 || w.code !== 'OK') return { ok: false, reply: 'Xbox açma komutunu kabul etmedi.' };
    (async () => {
      for (let i = 0; i < 20; i++) {
        await new Promise(res => setTimeout(res, 4000));
        if (cfg ? await xboxProbe(cfg) : i >= 8) { await new Promise(res => setTimeout(res, 6000)); try { await launch(); } catch {} return; }
      }
    })().catch(() => {});
    return { ok: true, reply: `Xbox açılıyor, hazır olunca ${g.name} başlayacak.` };
  } catch { return { ok: false, reply: 'Xbox bulutuna ulaşamadım.' }; }
}
function xboxProbe(cfg, ms = 1500) {
  const req = Buffer.alloc(10);                            // flags(4)=0, istemci türü(2)=Windows, min sürüm(2)=0, max sürüm(2)=2
  req.writeUInt16BE(3, 4); req.writeUInt16BE(0, 6); req.writeUInt16BE(2, 8);
  const pkt = sgPacket(0xdd00, 0, req);
  return new Promise(resolve => {
    const s = dgram.createSocket('udp4');
    const done = v => { clearTimeout(t); try { s.close(); } catch {} resolve(v); };
    const t = setTimeout(() => done(false), ms);
    s.on('error', () => done(false));
    s.on('message', (m, r) => { if (r.address === cfg.ip && m.length > 6 && m.readUInt16BE(0) === 0xdd01) done(true); });
    s.bind(() => s.send(pkt, 5050, cfg.ip));
  });
}

let pcOnline = false;
let lastPoll = 0, lastClient = 0;       // hub bir telefonda olabilir: istemci yokken bilgisayar yoklaması seyrek (pil)
const pollPc = async () => {
  lastPoll = Date.now();
  pcOnline = (await agent('GET', '/health')).ok === true;
  if (pcOnline && Date.now() - appsCache.at > 10 * 60 * 1000) refreshApps();     // uygulama listesi bilgisayardan gelir, 10 dakikada bir tazelenir
};

// Bilgisayardaki izinli uygulamalar (ajan Başlat menüsünden alıp güvenli olanları süzer: komut istemi, kayıt defteri vb. listede yoktur).
let appsCache = { at: 0, list: [], busy: false };
async function refreshApps() {
  if (appsCache.busy) return;
  appsCache.busy = true;
  try {
    const r = await agent('GET', '/apps', null, 25000);
    if (r && Array.isArray(r.apps) && r.apps.length) appsCache = { at: Date.now(), list: r.apps.filter(a => a && a.name && a.id).map(a => ({ name: a.name, id: a.id, norm: trNorm(a.name) })), busy: false };
    else appsCache.at = Date.now() - 9 * 60 * 1000;                              // olmadı: 1 dakika sonra yeniden dene
  } finally { appsCache.busy = false; }
}
const reEsc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Konuşmada geçen uygulamayı bulur (en uzun ad kazanır; "chrome'u", "discordu" gibi ekler kabul). Söylenen kısa adlar için takma adlar.
const APP_ALIASES = [['tarayici', ['google chrome', 'microsoft edge', 'firefox']], ['chrome', ['google chrome']], ['edge', ['microsoft edge']], ['hesap makinesi', ['hesap makinesi', 'calculator']],
  ['not defteri', ['not defteri', 'notepad']], ['vs code', ['visual studio code']], ['kod editoru', ['visual studio code']], ['epic', ['epic games launcher']], ['dosyalar', ['dosya gezgini']],
  ['gorev yoneticisi', ['gorev yoneticisi', 'task manager']], ['ekran alintisi', ['ekran alintisi araci']]];
function matchApp(t) {
  let best = null;
  for (const a of appsCache.list) {
    if (a.norm.length < 3) continue;
    if (new RegExp('(^| )' + reEsc(a.norm) + '[a-z]{0,4}( |$)').test(t) && (!best || a.norm.length > best.norm.length)) best = a;
  }
  if (best) return best;
  for (const [spoken, targets] of APP_ALIASES) {
    if (!new RegExp('(^| )' + reEsc(spoken) + '[a-z]{0,4}( |$)').test(t)) continue;
    for (const tg of targets) { const a = appsCache.list.find(x => x.norm === tg || x.norm.includes(tg)); if (a) return a; }
  }
  return null;
}
const findAppByName = name => { const n = trNorm(name || ''); return n ? appsCache.list.find(a => a.norm === n) || appsCache.list.find(a => a.norm.includes(n) || n.includes(a.norm)) || null : null; };
// Son 1 dakikada istemci varsa 3 sn, yoksa 60 sn (hub bir telefonda: pil). Gelen ilk istek zaten yoklamayı tazeler.
const pollLoop = () => {
  const active = Date.now() - lastClient < 60000;
  if (active || Date.now() - lastPoll >= 60000) pollPc();
  setTimeout(pollLoop, active ? 3000 : 20000);
};
pollLoop();

// --- Sesli komut: telefon konuşmayı yazıya çevirir, burada Türkçe cümle bir işleme dönüşür (kural tabanlı, internet gerekmez) ---
// Kapatma ve yeniden başlatma bilerek sesle yapılmaz: yanlış anlaşılma riski var, düğmeden onaylı yapılır.
const trNorm = s => String(s).replace(/[İI]/g, 'i').toLowerCase().replace(/%/g, ' yuzde ')
  .replace(/ı/g, 'i').replace(/ğ/g, 'g').replace(/ü/g, 'u').replace(/ş/g, 's').replace(/ö/g, 'o').replace(/ç/g, 'c')
  .replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const NUM_ONES = { sifir: 0, bir: 1, iki: 2, uc: 3, dort: 4, bes: 5, alti: 6, yedi: 7, sekiz: 8, dokuz: 9 };
const NUM_TENS = { on: 10, yirmi: 20, otuz: 30, kirk: 40, elli: 50, altmis: 60, yetmis: 70, seksen: 80, doksan: 90 };
function numberIn(t) {                       // "40", "elli bes", "yüzde beş", "yüz" -> 0..100; yoksa null
  const d = t.match(/\b\d{1,3}\b/);
  if (d) return Math.min(Number(d[0]), 100);
  const w = t.split(' ');
  for (let i = 0; i < w.length; i++) {
    if (w[i] === 'yuz') return 100;
    if (own(NUM_TENS, w[i])) return NUM_TENS[w[i]] + (own(NUM_ONES, w[i + 1] || '') && w[i + 1] !== 'sifir' ? NUM_ONES[w[i + 1]] : 0);
    if (w[i - 1] === 'yuzde' && own(NUM_ONES, w[i])) return NUM_ONES[w[i]];
  }
  return null;
}

// Hazır sahneler: parlaklık, mavi ışık ve (varsa) ses birlikte ayarlanır. Değerleri buradan değiştirebilirsin.
const SCENES = {
  film:   { name: 'Film modu',    brightness: 30,  blue: 40, volume: 45 },
  game:   { name: 'Oyun modu',    brightness: 100, blue: 0,  volume: 50 },
  work:   { name: 'Çalışma modu', brightness: 70,  blue: 20, volume: 25 },
  night:  { name: 'Gece modu',    brightness: 15,  blue: 70 },                 // ses bilerek yok: gece modu sesi değiştirmez
  normal: { name: 'Normal mod',   brightness: 80,  blue: 0 },
};
const SCENE_WORDS = { film: 'film', sinema: 'film', oyun: 'game', calisma: 'work', ders: 'work', uyku: 'night', gece: 'night', normal: 'normal', varsayilan: 'normal' };
const SITES = { youtube: ['YouTube', 'https://www.youtube.com'], google: ['Google', 'https://www.google.com'], netflix: ['Netflix', 'https://www.netflix.com'],
  twitch: ['Twitch', 'https://www.twitch.tv'], gmail: ['Gmail', 'https://mail.google.com'], github: ['GitHub', 'https://github.com'],
  spotify: ['Spotify', 'https://open.spotify.com'], discord: ['Discord', 'https://discord.com/app'], whatsapp: ['WhatsApp', 'https://web.whatsapp.com'],
  instagram: ['Instagram', 'https://www.instagram.com'] };
// YouTube arama sayfasındaki ilk videoyu bulur (resmî API anahtarı gerekmez). Resmî olmayan bir yöntem: YouTube sayfa yapısını değiştirirse
// ya da art arda isteklerde bot kontrolüne düşerse { error } döner; çağıran taraf arama sonuçları sayfasını açarak devam eder.
function ytFirstVideo(query) {
  return new Promise(resolve => {
    const req = https.get({
      host: 'www.youtube.com', path: '/results?hl=tr&gl=TR&search_query=' + encodeURIComponent(query),
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
        'Accept-Language': 'tr-TR,tr;q=0.9', 'Accept-Encoding': 'identity', Cookie: 'CONSENT=YES+1; SOCS=CAI' },
      timeout: 7000,
    }, res => {
      if (res.statusCode !== 200) { res.resume(); return resolve({ error: 'HTTP ' + res.statusCode }); }
      let s = '';
      res.setEncoding('utf8');
      res.on('data', c => { s += c; if (s.length > 3e6) res.destroy(); });
      res.on('close', () => {
        const m = s.match(/"videoRenderer":\{"videoId":"([\w-]{11})"/);
        if (!m) return resolve({ error: 'video bulunamadı' });
        const t = s.slice(m.index, m.index + 3000).match(/"title":\{"runs":\[\{"text":"((?:[^"\\]|\\.)*)"/);
        let title = '';
        try { title = t ? JSON.parse('"' + t[1] + '"') : ''; } catch { /* başlık okunamadı: adsız devam */ }
        resolve({ id: m[1], title });
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ error: 'zaman aşımı' }); });
    req.on('error', e => resolve({ error: String(e.message) }));
  });
}

const FX_NAMES = { USD: 'dolar', EUR: 'euro', GBP: 'sterlin', CHF: 'İsviçre frangı' };   // desteklenen dövizler (Gemini araç tanımında da kullanılır)
const SUCTION_WORDS = { sessiz: 0, standart: 1, orta: 2, guclu: 3, turbo: 3, maksimum: 3 };

// "on dakika", "yarım saat", "30 saniye", "bir buçuk saat" -> saniye (0: yok). t: trNorm'lanmış metin.
function wordNum(tok) {
  if (tok.length === 2) return own(NUM_TENS, tok[0]) && own(NUM_ONES, tok[1]) ? NUM_TENS[tok[0]] + NUM_ONES[tok[1]] : null;
  const w = tok[0];
  return own(NUM_TENS, w) ? NUM_TENS[w] : own(NUM_ONES, w) && w !== 'sifir' ? NUM_ONES[w] : null;
}
function parseDuration(t) {
  if (/\bbir bucuk saat\b/.test(t)) return 5400;
  if (/\byarim saat\b/.test(t)) return 1800;
  if (/\bceyrek saat\b/.test(t)) return 900;
  let total = 0;
  const re = /\b(\d{1,3}|[a-z]+(?: [a-z]+)?) (saniye\w*|sn|dakika\w*|dk|saat\w*)(?= |$)/g;
  let m;
  while ((m = re.exec(t))) {
    let v = null;
    if (/^\d+$/.test(m[1])) v = Number(m[1]);
    else { const tk = m[1].split(' '); v = wordNum(tk); if (v === null && tk.length === 2) v = wordNum([tk[1]]); }
    if (v === null || v <= 0) continue;
    total += v * (m[2].startsWith('saat') ? 3600 : (m[2].startsWith('sani') || m[2] === 'sn') ? 1 : 60);
  }
  return Math.min(total, 43200);          // en çok 12 saat
}
const fmtDur = sec => {
  const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), x = sec % 60, o = [];
  if (h) o.push(`${h} saat`); if (m) o.push(`${m} dakika`); if (x) o.push(`${x} saniye`);
  return o.join(' ') || '0 saniye';
};

// ---- Günlük yaşam: saat ayrıştırma, liste/not, birim, hesap ----
// "yarın sabah yedi buçukta", "7:30", "akşam 8'de", "saat 6'ya" -> { hour, min } (24 saat). Gün/dönem belirsizse telefon bir sonraki oluşumu seçer.
const HOUR_W = { bir: 1, iki: 2, uc: 3, dort: 4, dor: 4, bes: 5, alti: 6, yedi: 7, sekiz: 8, dokuz: 9, on: 10, onbir: 11, oniki: 12 };
const HOUR_RE = Object.keys(HOUR_W).sort((a, b) => b.length - a.length).join('|');
const CLOCK_SUF = '(?:de|da|te|ta|ye|ya|e|a)';
function parseClock(t, raw) {
  let h = null, m = 0;
  const r = String(raw || '').match(/(?<!\d)(\d{1,2})[:.](\d{2})(?!\d)/);
  if (r && Number(r[1]) < 24 && Number(r[2]) < 60) { h = Number(r[1]); m = Number(r[2]); }
  else {
    const tt = t.replace(/\bon (bir|iki)\b/g, 'on$1');
    const hw = w => /^\d+$/.test(w) ? Number(w) : HOUR_W[w];
    const x = tt.match(new RegExp('\\bsaat (\\d{1,2}|' + HOUR_RE + ')' + CLOCK_SUF + '?\\b'))
      || tt.match(new RegExp('\\b(?:sabah|aksam|gece|ogle|ogleden sonra|ikindi)\\w* (\\d{1,2}|' + HOUR_RE + ')\\b'))
      || tt.match(new RegExp('\\b(\\d{1,2}) ?' + CLOCK_SUF + '\\b'))
      || tt.match(new RegExp('\\b(' + HOUR_RE + ')' + CLOCK_SUF + '\\b'))
      || tt.match(new RegExp('\\b(' + HOUR_RE + ') bucu'))
      || tt.match(/\b(\d{1,2}) bucu/);
    if (x) h = hw(x[1]);
    if (h !== null && /\bbucu\w*/.test(tt)) m = 30;
  }
  if (h === null || !Number.isInteger(h) || h > 23) return null;
  const pm = /\b(aksam|gece|ogleden sonra|ikindi)\b/.test(t), am = /\bsabah/.test(t), noon = /\bogle(n)?\b/.test(t);
  if (pm) { if (/\bgece\b/.test(t)) { if (h === 12) h = 0; else if (h >= 6 && h < 12) h += 12; } else if (h < 12) h += 12; }
  else if (am) { if (h === 12) h = 0; }
  else if (noon && h < 6) h += 12;
  return { hour: h, min: m };
}
const clockDay = t => /\byarin\b|ertesi gun/.test(t) ? 'tomorrow' : /\bbugun\b|\bbu (aksam|sabah|gece)\b/.test(t) ? 'today' : '';

const LISTS_FILE = path.join(CONFIG_DIR, 'lists.json');
function readLists() {
  try {
    const j = JSON.parse(fs.readFileSync(LISTS_FILE, 'utf8'));
    return { shop: Array.isArray(j.shop) ? j.shop.filter(x => typeof x === 'string').slice(0, 200) : [], note: Array.isArray(j.note) ? j.note.filter(x => x && typeof x.x === 'string').slice(-100) : [] };
  } catch { return { shop: [], note: [] }; }
}
function writeLists(l) {
  try { fs.mkdirSync(CONFIG_DIR, { recursive: true }); fs.writeFileSync(LISTS_FILE, JSON.stringify(l), { mode: 0o600 }); return true; } catch { return false; }
}
const cleanItem = s => String(s || '').toLocaleLowerCase('tr').replace(/[^\p{L}\p{N} ]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
// Dolgu sözcükleri ("marketten süt almam gerek listeye yaz" -> "süt") ürün adına karışmasın
const FILLER = new Set(['bi', 'biraz', 'marketten', 'bakkaldan', 'pazardan', 'almam', 'almalıyım', 'alacağım', 'almayı', 'gerek', 'gerekiyor', 'lazım', 'unutma', 'bana', 'için', 'şunları', 'bunları', 'şunu', 'bunu', 'lütfen', 'bir', 'de', 'da', 'tane']);
const dropFiller = x => x.split(' ').filter(w => !FILLER.has(w)).join(' ');
const splitItems = s => String(s || '').split(/\s*(?:,|\bve\b|\bile\b|\bayrıca\b)\s*/u).map(cleanItem).map(dropFiller).filter(Boolean).slice(0, 10);

// "alışveriş listesine süt ve ekmek ekle", "listeden süt çıkar", "listemde ne var", "not al: ...", "notlarımı oku"
function listIntent(raw, t) {
  const s = String(raw).toLocaleLowerCase('tr').replace(/\s+/g, ' ').trim();
  let m;
  if ((m = s.match(/^(.+?)\s+diye\s+not\s+(?:al|yaz|et)\w*(?:\s+m[ıi]s[ıi]n)?$/u))) return { act: 'list', op: 'add', list: 'note', items: [m[1].replace(/[^\p{L}\p{N} .,:'-]/gu, '').slice(0, 200)] };
  if ((m = s.match(/^(?:bana )?not (?:al|yaz|et)\w*[:,\- ]+(.+)$/u))) return { act: 'list', op: 'add', list: 'note', items: [m[1].replace(/[^\p{L}\p{N} .,:'-]/gu, '').slice(0, 200)] };
  if (/\bnotlar\w*\b/.test(t) && /\b(oku|soyle|neler|ne var|goster|listele)\w*/.test(t)) return { act: 'list', op: 'read', list: 'note' };
  if (/\bnotlar\w*\b/.test(t) && /\b(temizle|sil|bosalt)\w*/.test(t)) return { act: 'list', op: 'clear', list: 'note' };
  if (!/liste/.test(t)) {
    // "süt ekle", "ekle süt", "sütü çıkar" (çıkarma yalnızca listede o ürün varsa): "liste" demeden
    const NOTLIST = /\b(alarm|hatirla|etkinlik|takvim|toplanti|randevu|kisi|rehber|sahne|zamanlayici|sayac|hesap|mod|rutin|not|favori)\w*/;
    if (!NOTLIST.test(t) && s.split(' ').length <= 5) {
      if ((m = s.match(/^(?:(.+?)\s+ekle\w*|ekle\w*\s+(.+?))(?:\s+m[ıi]s[ıi]n)?$/u))) {
        const items = splitItems(m[1] || m[2]);
        if (items.length && items.join(' ').split(' ').length <= 4) return { act: 'list', op: 'add', list: 'shop', items };
      }
      if ((m = s.match(/^(?:(.+?)\s+(?:[çc][ıi]kar|sil|kald[ıi]r|uçur)\w*|(?:[çc][ıi]kar|sil|kald[ıi]r|uçur)\w*\s+(.+?))(?:\s+m[ıi]s[ıi]n)?$/u))) {
        const shop = readLists().shop;
        // "ekmeği" -> listedeki "ekmek" (sondaki ünsüz yumuşaması): ürünü listedeki adıyla eşleştir
        const items = splitItems(m[1] || m[2]).map(i => shop.find(h => { const hn = trNorm(h); return trNorm(i).startsWith(hn.slice(0, Math.max(3, hn.length - 1))); }));
        if (items.length && items.every(Boolean)) return { act: 'list', op: 'remove', list: 'shop', items };
      }
    }
    return null;
  }
  if ((m = s.match(/liste\w*\s+(.+?)\s+(?:ekle\w*|koy\w*|yaz\w*|at|atar\w*|atsana)(?:\s+m[ıi]s[ıi]n)?$/u) || s.match(/^(.+?)\s+(?:alışveriş\s+)?liste\w*\s+(?:ekle|koy|yaz)\w*$/u))) {
    const items = splitItems(m[1].replace(/^alışveriş\s+/u, ''));
    if (items.length && !/^(ne|neler)\b/.test(items[0])) return { act: 'list', op: 'add', list: 'shop', items };
  }
  if ((m = s.match(/liste\w*\s+(.+?)\s+(?:[çc][ıi]kar|sil|kald[ıi]r|uçur)\w*(?:\s+m[ıi]s[ıi]n)?$/u) || s.match(/^(.+?)\s+(?:[çc][ıi]kar|sil|kald[ıi]r|uçur)\w*\s+liste\w*$/u) || s.match(/^(.+?)\s+liste\w*\s+(?:[çc][ıi]kar|sil|kald[ıi]r|uçur)\w*$/u))) {
    const items = splitItems(m[1]);
    if (items.length) return { act: 'list', op: 'remove', list: 'shop', items };
  }
  if (/liste\w*\s+(?:temizle|sil|boşalt)\w*$/u.test(s)) return { act: 'list', op: 'clear', list: 'shop' };
  if (/\b(ne var|neler|oku|soyle|goster|icinde|var mi)\w*/.test(t)) return { act: 'list', op: 'read', list: 'shop' };
  return null;
}

// Birim çevirme ("5 mil kaç kilometre"). Para birimleri burada yok (kur kuralı ayrı).
const UNIT_DEF = {
  kilometre: ['len', 1000], km: ['len', 1000], mil: ['len', 1609.344], metre: ['len', 1], santimetre: ['len', 0.01], cm: ['len', 0.01], inc: ['len', 0.0254], ayak: ['len', 0.3048], feet: ['len', 0.3048],
  kilogram: ['mass', 1], kilo: ['mass', 1], kg: ['mass', 1], gram: ['mass', 0.001], pound: ['mass', 0.45359237], libre: ['mass', 0.45359237],
  litre: ['vol', 1], galon: ['vol', 3.785411784],
  celsius: ['temp', 'c'], santigrat: ['temp', 'c'], fahrenheit: ['temp', 'f'], fahrenayt: ['temp', 'f'],
};
const UNIT_SAY = { kilometre: 'kilometre', km: 'kilometre', mil: 'mil', metre: 'metre', santimetre: 'santimetre', cm: 'santimetre', inc: 'inç', ayak: 'ayak', feet: 'ayak', kilogram: 'kilogram', kilo: 'kilogram', kg: 'kilogram', gram: 'gram', pound: 'pound', libre: 'pound', litre: 'litre', galon: 'galon', celsius: 'santigrat derece', santigrat: 'santigrat derece', fahrenheit: 'fahrenheit derece', fahrenayt: 'fahrenheit derece' };
const trNum = n => (Math.round(n * 100) / 100).toLocaleString('tr-TR', { maximumFractionDigits: 2 });
function convertUnits(v, from, to) {
  const a = UNIT_DEF[trNorm(from)], b = UNIT_DEF[trNorm(to)];
  if (!a || !b || a[0] !== b[0] || !Number.isFinite(v)) return null;
  if (a[0] === 'temp') return a[1] === b[1] ? v : a[1] === 'c' ? v * 9 / 5 + 32 : (v - 32) * 5 / 9;
  return v * a[1] / b[1];
}
function unitIntent(raw) {
  const m = String(raw).toLocaleLowerCase('tr').match(/(\d+(?:[.,]\d+)?)\s*([a-zçğıöşü]+)\s+kaç\s+([a-zçğıöşü]+)/u);
  if (!m) return null;
  const v = Number(m[1].replace(',', '.')), from = trNorm(m[2]), to = trNorm(m[3]);
  return convertUnits(v, from, to) === null ? null : { act: 'convert', value: v, from, to };
}

// Güvenli hesap: yalnızca sayılar, + - * / ^ ve parantez (eval yok). Dönüş: sayı ya da null.
function safeCalc(expr) {
  const src = String(expr || '').replace(/\s+/g, '');
  if (!src || src.length > 80 || !/^[\d+\-*/()^.,%]+$/.test(src)) return null;
  const tk = src.replace(/,/g, '.').match(/\d+(?:\.\d+)?|[+\-*/()^%]/g);
  if (!tk || tk.join('') !== src.replace(/,/g, '.')) return null;
  let i = 0, ops = 0;
  const peek = () => tk[i];
  function expr0() { let v = term(); while (peek() === '+' || peek() === '-') { const o = tk[i++]; const r = term(); v = o === '+' ? v + r : v - r; } return v; }
  function term() { let v = factor(); while (peek() === '*' || peek() === '/' || peek() === '%') { const o = tk[i++]; const r = factor(); v = o === '*' ? v * r : o === '/' ? v / r : v % r; if (++ops > 30) throw new Error('uzun'); } return v; }
  function factor() { const b = unary(); if (peek() === '^') { i++; return Math.pow(b, factor()); } return b; }
  function unary() { if (peek() === '-') { i++; return -unary(); } if (peek() === '+') { i++; return unary(); } return atom(); }
  function atom() {
    const x = tk[i++];
    if (x === '(') { const v = expr0(); if (tk[i++] !== ')') throw new Error('parantez'); return v; }
    if (x === undefined || !/^\d/.test(x)) throw new Error('sayı');
    return Number(x);
  }
  try { const v = expr0(); return i === tk.length && Number.isFinite(v) && Math.abs(v) < 1e15 ? v : null; } catch { return null; }
}
// Yazıyla sayıları rakama çevirir: "yüz yirmi bölü dört" -> "120 bölü 4" (yalnızca hesap cümlelerinde kullanılır)
const NUMW = { sifir: 0, bir: 1, iki: 2, uc: 3, dort: 4, bes: 5, alti: 6, yedi: 7, sekiz: 8, dokuz: 9, on: 10, yirmi: 20, otuz: 30, kirk: 40, elli: 50, altmis: 60, yetmis: 70, seksen: 80, doksan: 90 };
const isNumWord = w => own(NUMW, w) || w === 'yuz' || w === 'bin' || w === 'milyon';
// Tamlama ekli sayı: "dördün karekökü" -> "dört" ("onun" yani 'onun' zamiri sayılmaz)
const NUM_GEN = /^(sifir|bir|iki|uc|dord|dort|bes|alti|yedi|sekiz|dokuz|yirmi|otuz|kirk|elli|altmis|yetmis|seksen|doksan|yuz|bin)(in|un|nin|nun)$/;
function wordsToDigits(t) {
  const tk = t.split(' ').map(w => { const g = w.match(NUM_GEN); return g && !own(NUMW, w) ? (g[1] === 'dord' ? 'dort' : g[1]) : w; }), out = [];
  for (let i = 0; i < tk.length; ) {
    if (!isNumWord(tk[i])) { out.push(tk[i++]); continue; }
    let total = 0, cur = 0;
    while (i < tk.length && isNumWord(tk[i])) {
      const w = tk[i++];
      if (own(NUMW, w)) cur += NUMW[w];
      else if (w === 'yuz') cur = (cur || 1) * 100;
      else if (w === 'bin') { total += (cur || 1) * 1000; cur = 0; }
      else { total += (cur || 1) * 1e6; cur = 0; }
    }
    out.push(String(total + cur));
  }
  return out.join(' ');
}
// Konuşmadan: "12 çarpı 5", "yüz yirmi bölü dört", "15'in yüzde 20'si kaç", "karekök 144", "7'nin karesi"
function calcIntent(t0) {
  const t = wordsToDigits(t0);
  if (!/\d/.test(t)) return null;
  const num = x => Number(String(x).replace(',', '.'));
  const val = v => Number.isFinite(v) && Math.abs(v) < 1e12 && String(v).length <= 40 && !/e/i.test(String(v)) ? { act: 'calc', expr: String(v) } : null;
  let m = t.match(/karekok\w*\s*(\d+(?:[.,]\d+)?)|(\d+(?:[.,]\d+)?)\s*(?:\w{0,5}\s+)?karekok/);
  if (m) return val(Math.sqrt(num(m[1] || m[2])));
  m = t.match(/(\d+(?:[.,]\d+)?)\s*(?:\w{0,5}\s+)?karesi\b|\bkaresi\s*(\d+(?:[.,]\d+)?)/);
  if (m) { const x = num(m[1] || m[2]); return val(x * x); }
  m = t.match(/(\d+(?:[.,]\d+)?)\s*(?:\w{0,5}\s+)?kupu\b/);
  if (m) return val(num(m[1]) ** 3);
  if (/\b(kac|kactir|eder|hesapla\w*|bul)\b/.test(t)) {
    m = t.match(/(\d+(?:[.,]\d+)?)\s*(?:\w{0,5}\s+)?yuzde\s*(\d+(?:[.,]\d+)?)/);          // "15 in yuzde 20 si kac"
    if (m) return val(num(m[1]) * num(m[2]) / 100);
    m = t.match(/yuzde\s*(\d+(?:[.,]\d+)?)\s*(?:\w{0,3}\s+)?(\d+(?:[.,]\d+)?)/);           // "yuzde 20 si 15 kac"
    if (m) return val(num(m[1]) * num(m[2]) / 100);
  }
  if (!/\b(arti|eksi|carpi|bolu|kere|uzeri)\b/.test(t)) return null;
  const e = t.replace(/\barti\b/g, '+').replace(/\beksi\b/g, '-').replace(/\b(carpi|kere)\b/g, '*').replace(/\bbolu\b/g, '/').replace(/\buzeri\b/g, '^').replace(/[^\d+\-*/().^ ]/g, ' ').replace(/\s+/g, '');
  return /\d[+\-*/^]\(?\d/.test(e) && safeCalc(e) !== null ? { act: 'calc', expr: e } : null;
}

const cleanName = s => String(s || '').toLocaleLowerCase('tr').replace(/\b(lutfen|bana|su|bu|bir)\b/g, ' ').replace(/[^\p{L}\p{N} ]/gu, ' ').replace(/\s+/g, ' ').trim().replace(/ (e|a|ye|ya|ne|na)$/, '').slice(0, 40);
const cleanSms = s => String(s || '').replace(/[^\p{L}\p{N} .,!?:'-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
const EMERGENCY_RE = /(112|110|155|156|177|\bacil|polis|ambulans|itfaiye|jandarma)/;
// ---- Tekrarlayan alarm/hatırlatıcı, takvime ekleme, kişisel hafıza, pano ----
const DAY_IDX = { pazar: 0, pazartesi: 1, sali: 2, carsamba: 3, persembe: 4, cuma: 5, cumartesi: 6 };
// "her gün", "hafta içi", "hafta sonu", "her pazartesi" -> [gün numaraları, pazar=0] ya da null
function repeatDays(t) {
  if (/\bhafta ici\b/.test(t)) return [1, 2, 3, 4, 5];
  if (/\bhafta sonu\b/.test(t)) return [0, 6];
  const named = [...t.matchAll(/\bher (pazartesi|sali|carsamba|persembe|cumartesi|cuma|pazar)\b/g)].map(m => DAY_IDX[m[1]]);
  if (named.length) return [...new Set(named)];
  if (/\bher (gun|sabah|aksam|gece|ogle\w*)\b|\bgunluk\b|\bgunde\b/.test(t)) return [0, 1, 2, 3, 4, 5, 6];
  return null;
}
const SENT_STOP = new Set(['her', 'gün', 'sabah', 'akşam', 'gece', 'öğlen', 'öğleden', 'sonra', 'hafta', 'içi', 'sonu', 'günlük', 'pazartesi', 'salı', 'çarşamba', 'perşembe', 'cuma', 'cumartesi', 'pazar',
  'saat', 'beni', 'bana', 'bir', 'lütfen', 'de', 'da', 'te', 'ta', 'ye', 'ya', 'e', 'a', 'buçuk', 'buçukta', 'yarın', 'bugün', 'takvime', 'takvim', 'ekle', 'koy', 'kaydet', 'yaz', 'için', 'bunu', 'şunu']);
// Cümleden saat/gün/dolgu sözcüklerini atıp geriye kalanı (hatırlatılacak şey ya da etkinlik adı) verir
function leftoverWords(raw) {
  return String(raw || '').toLocaleLowerCase('tr').replace(/[^\p{L}\p{N} :.]/gu, ' ').split(/\s+/).filter(w => w && !SENT_STOP.has(w)
    && !/^\d{1,2}([:.]\d{2})?$/.test(w) && !/^\d{1,2}(de|da|te|ta|ye|ya|e|a)$/.test(w) && !/^hatırla\w*$/u.test(w) && !/^(alarm|uyandır|uyar|kur|ayarla)\w*$/u.test(w) && !/^(onbir|oniki|bir|iki|uc|üç|dört|dort|beş|bes|altı|alti|yedi|sekiz|dokuz|on)(de|da|te|ta|ye|ya|e|a)?$/u.test(w)).join(' ').trim().slice(0, 60);
}
const cleanLabel = s => String(s || '').replace(/[^\p{L}\p{N} ]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 60);

const MEM_FILE = path.join(CONFIG_DIR, 'memory.json');
function readMem() { try { const j = JSON.parse(fs.readFileSync(MEM_FILE, 'utf8')); return Array.isArray(j.facts) ? j.facts.filter(x => x && typeof x.x === 'string').slice(-30) : []; } catch { return []; } }
function writeMem(facts) { try { fs.mkdirSync(CONFIG_DIR, { recursive: true }); fs.writeFileSync(MEM_FILE, JSON.stringify({ facts: facts.slice(-30) }), { mode: 0o600 }); return true; } catch { return false; } }
const cleanFact = s => String(s || '').replace(/[^\p{L}\p{N} .,'-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);

// Düz (araçsız) yapay zekâ cevabı: çeviri/özet için. Sağlayıcı zincirinin ilk çalışanı; olmazsa null.
async function aiPlain(instruction, text) {
  const keys = { nvidia: nvidiaKeyNow(), evren: evrenKeyNow() };
  for (const e of LLM_CHAIN) {
    if (!keys[e.prov] || Date.now() < evrenCool[e.prov]) continue;
    const think = /nemotron|qwen/.test(e.model) ? { chat_template_kwargs: { enable_thinking: false } } : {};
    const r = await nvidiaPost(keys[e.prov], { model: e.model, messages: [{ role: 'system', content: instruction }, { role: 'user', content: String(text).slice(0, 2000) }], max_tokens: 400, temperature: 0.2, ...think }, 12000, LLM_HOST[e.prov]);
    const msg = r.status === 200 && r.json && (r.json.choices || [])[0] && r.json.choices[0].message;
    if (msg && msg.content) return spoken(String(msg.content));
  }
  return null;
}
// Bugün (day=0) ya da yarın (day=1) için yağış ihtimali (%), şehir bulunamazsa/servis yoksa null
async function rainChance(city, day = 0) {
  const g = await getJson('geocoding-api.open-meteo.com', '/v1/search?count=1&language=tr&format=json&name=' + encodeURIComponent(city));
  const place = g && g.results && g.results[0];
  if (!place) return null;
  const w = await getJson('api.open-meteo.com', `/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}&timezone=Europe%2FIstanbul&forecast_days=2&daily=precipitation_probability_max`);
  const v = w && w.daily && w.daily.precipitation_probability_max && w.daily.precipitation_probability_max[day];
  return Number.isFinite(v) ? v : null;
}

// ---- Yer hafızası: "anahtarı çekmeceye koydum" der demez kaydeder, sonra "anahtar nerede" diye sorunca söyler ----
const PLACE_FILE = path.join(CONFIG_DIR, 'places.json');
function readPlaces() {
  try { const j = JSON.parse(fs.readFileSync(PLACE_FILE, 'utf8')); return Array.isArray(j.places) ? j.places.filter(p => p && typeof p.item === 'string' && typeof p.where === 'string' && own(PLACE_VERBS, p.verb)).slice(-40) : []; } catch { return []; }
}
function writePlaces(places) { try { fs.mkdirSync(CONFIG_DIR, { recursive: true }); fs.writeFileSync(PLACE_FILE, JSON.stringify({ places: places.slice(-40) }), { mode: 0o600 }); return true; } catch { return false; } }
const PLACE_VERBS = { 'koydum': 'koyduğunu', 'bıraktım': 'bıraktığını', 'sakladım': 'sakladığını', 'attım': 'attığını', 'astım': 'astığını', 'unuttum': 'unuttuğunu', 'park ettim': 'park ettiğini', 'taktım': 'taktığını', 'yerleştirdim': 'yerleştirdiğini' };
const placeClean = s => String(s).toLocaleLowerCase('tr').replace(/['’]/g, '').replace(/[^\p{L}\p{N} ]/gu, ' ').replace(/\s+/g, ' ').trim();
const placeStem = w => trNorm(w).slice(0, 5);
const PLACE_SKIP = /^(ben|benim|bunu|sunu|şunu|bu|şu|bir|az|önce|evvel|şimdi|acaba|de|da|ki)$/u;
// "anahtarı çekmeceye koydum" -> { item: 'anahtarı', where: 'çekmeceye', verb: 'koydum' }; yalnızca "eşya + yer + fiil" biçimindeki kısa cümleler
function parsePlace(raw) {
  const s = placeClean(raw);
  const vm = s.match(/^(.+?) (koydum|bıraktım|sakladım|attım|astım|unuttum|park ettim|taktım|yerleştirdim)$/u);
  if (!vm) return null;
  const w = vm[1].split(' ').filter(x => !PLACE_SKIP.test(x));
  if (w.length < 2 || w.length > 5 || w.some(x => /^(nere|nerde|nasıl|kime|neye|kimi)/u.test(x))) return null;      // "nereye koydum" bir soru, kayıt değil
  let cut = w.slice(0, 3).findIndex(x => x.length >= 4 && /[ıiuü]$/u.test(x));      // eşya ismi çoğunlukla -ı/-i/-u/-ü (belirtme hâli) ile biter
  if (cut < 0 || cut >= w.length - 1) cut = 0;
  const item = w.slice(0, cut + 1).join(' '), where = w.slice(cut + 1).join(' ');
  return item.length >= 3 && where.length >= 3 ? { item, where, verb: vm[2] } : null;
}
// "anahtar nerede", "anahtarı nereye koydum": yalnızca kayıtlı bir eşyaysa eşleşir (robot nerede, telefon nerede gibi başka komutlara dokunmaz)
function findPlace(raw) {
  const s = placeClean(raw);
  const m = s.match(/^(.+?) (?:nerede(?:ydi)?|nerde|neredeydi|nereye (?:koydum|bıraktım|sakladım|attım|astım|koymuştum|bırakmıştım|park ettim|taktım))$/u);
  if (!m) return null;
  const words = m[1].split(' ').filter(x => x.length >= 3 && !PLACE_SKIP.test(x));
  if (!words.length || words.length > 3) return null;
  const stems = words.map(placeStem);
  const list = readPlaces();
  for (let i = list.length - 1; i >= 0; i--) if (list[i].item.split(' ').some(x => x.length >= 3 && stems.includes(placeStem(x)))) return list[i];
  return null;
}
const capFirst = s => s.charAt(0).toLocaleUpperCase('tr') + s.slice(1);

// ---- Fiyat alarmı: "bimas 400 liraya çıkınca haber ver", "altın 6000'in altına düşerse söyle" (Yahoo Finance, anahtarsız; BIST 15 dk gecikmeli olabilir) ----
const PRICE_FILE = path.join(CONFIG_DIR, 'price-alarms.json');
function readPrices() {
  try { const j = JSON.parse(fs.readFileSync(PRICE_FILE, 'utf8')); return Array.isArray(j.alarms) ? j.alarms.filter(a => a && typeof a.key === 'string' && Number.isFinite(a.target) && (a.dir === 'up' || a.dir === 'down')).slice(-12) : []; } catch { return []; }
}
function writePrices(alarms) { try { fs.mkdirSync(CONFIG_DIR, { recursive: true }); fs.writeFileSync(PRICE_FILE, JSON.stringify({ alarms: alarms.slice(-12) }), { mode: 0o600 }); return true; } catch { return false; } }
const STOCKS = { asels: 'ASELS', aselsan: 'ASELS', bim: 'BIMAS', bimas: 'BIMAS', enjsa: 'ENJSA', enerjisa: 'ENJSA', eregl: 'EREGL', eregli: 'EREGL', erdemir: 'EREGL', tuprs: 'TUPRS', tupras: 'TUPRS',
  thyao: 'THYAO', thy: 'THYAO', garan: 'GARAN', garanti: 'GARAN', akbnk: 'AKBNK', akbank: 'AKBNK', sasa: 'SASA', kchol: 'KCHOL', koc: 'KCHOL', sisecam: 'SISE',froto: 'FROTO', ford: 'FROTO', pgsus: 'PGSUS', pegasus: 'PGSUS' };
const STOCK_NAMES = { ASELS: 'Aselsan', BIMAS: 'BİM', ENJSA: 'Enerjisa', EREGL: 'Ereğli', TUPRS: 'Tüpraş', THYAO: 'THY', GARAN: 'Garanti', AKBNK: 'Akbank', SASA: 'Sasa', KCHOL: 'Koç Holding', SISE: 'Şişecam', FROTO: 'Ford Otosan', PGSUS: 'Pegasus', GOLD: 'Gram altın' };
const fmtTl = x => String(Math.round(x * 100) / 100).replace('.', ',');
function yahooPrice(sym) {
  return new Promise(resolve => {
    const req = https.get({ host: 'query1.finance.yahoo.com', path: '/v8/finance/chart/' + encodeURIComponent(sym) + '?interval=1m&range=1d', headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36', 'Accept-Encoding': 'identity' }, timeout: 8000 }, res => {
      if (res.statusCode !== 200) { res.resume(); return resolve(null); }
      let s = '';
      res.setEncoding('utf8');
      res.on('data', c => { s += c; if (s.length > 2e6) res.destroy(); });
      res.on('close', () => { try { const p = JSON.parse(s).chart.result[0].meta.regularMarketPrice; resolve(Number.isFinite(p) && p > 0 ? p : null); } catch { resolve(null); } });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}
// Gram altın: ons (vadeli) x dolar/TL / 31,1035. Yerel kuyumcu fiyatından birkaç yüzde sapabilir.
async function priceOf(key) {
  if (key === 'GOLD') { const [o, u] = await Promise.all([yahooPrice('GC=F'), yahooPrice('USDTRY=X')]); return o && u ? o * u / 31.1035 : null; }
  return yahooPrice(key + '.IS');
}
function priceNumber(raw) {
  const m = String(raw).toLocaleLowerCase('tr').match(/\d[\d.,]*/);
  if (!m) return null;
  let s = m[0].replace(/[.,]+$/, '');
  s = /^\d{1,3}(\.\d{3})+(,\d+)?$/.test(s) ? s.replace(/\./g, '').replace(',', '.') : s.replace(',', '.');
  const v = Number(s);
  return Number.isFinite(v) && v > 0 && v < 1e7 ? v : null;
}
function priceIntent(raw, t) {
  if (/\b(borsa|hisse|fiyat)\w* alarm\w*/.test(t)) return { act: 'price', op: /\b(sil|iptal|temizle|kaldir)\w*/.test(t) ? 'clear' : 'list' };
  if (!/\b(haber ver\w*|bildir\w*|uyar\w*|soyle\w*|alarm\w*)\b/.test(t)) return null;
  const words = t.split(' ');
  let key = null;
  for (const w of words) { if (own(STOCKS, w)) { key = STOCKS[w]; break; } if (w === 'altin') { key = 'GOLD'; break; } }
  if (!key) return null;
  const target = priceNumber(raw);
  if (!target) return null;
  const dir = /\b(altina|altinda|dusunce|duserse|inince|inerse|gerilerse|dustugunde)\b/.test(t) ? 'down' : /\b(ustune|ustunde|cikinca|cikarsa|asinca|asarsa|yukselince|yukselirse)\b/.test(t) ? 'up' : null;
  return { act: 'price', op: 'add', key, target, dir };
}

// "tarkan şımarık çal", "telefonda sezen aksu çal", "çal duman": çalınacak ad cümlede kalan sözcüklerdir. Çıplak "çal", "müziği çal", "sonraki şarkıyı çal" medya komutu olarak kalır.
const SONG_NOISE = new Set(['jarvis', 'hey', 'bana', 'bir', 'lutfen', 'ya', 'su', 'bu', 'sarkisini', 'sarkisi', 'sarkilarini', 'sarkilari', 'parcasini', 'parca', 'muzigini', 'hadi', 'haydi', 'simdi', 'misin', 'musun', 'mi', 'mu', 'rica', 'ederim', 'edebilir', 'calar', 'calabilir', 'calsana', 'calsan', 'cal']);
const SONG_BLOCK = /^(sarkiyi|radyoyu|sey|muzigi|sonraki|onceki|sarki|muzik|muzigi|ses|sesi|sesini|alarm|alarmi|zil|zili|telefonu|robotu|bilgisayari|radyo|devam|tekrar|baska|ayni|bunu|sunu|onu|kes|dur|durdur|yeniden|calan|ilk|son|baslat|oynat|ac|bitti|biraz)$/;
function songIntent(raw, t) {
  const words = t.split(' ');
  if (words.length < 2 || words.length > 9) return null;
  if (!(/\b(cal|calsana|calsan|calar misin|calabilir misin|calar misiniz)$/.test(t) || /^cal /.test(t))) return null;
  if (/\b(youtube|spotify|netflix|google|instagram|twitch)\w*/.test(t)) return null;
  let where = null;
  if (/\btelefon(da|dan|umda|umdan)\b/.test(t)) where = 'phone';
  else if (/\b(bilgisayar(da|dan)|pc ?(de|den)|pcde|pcden)\b/.test(t)) where = 'pc';
  const lowWords = String(raw).toLocaleLowerCase('tr').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean);
  const same = lowWords.length === words.length;        // aksanlı özgün sözcükler aynı sırada ise arama onlarla yapılır (şımarık, sezen aksu)
  const keep = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (SONG_NOISE.has(w) || /^(telefon(da|dan|umda|umdan)|bilgisayar(da|dan)|pc|pcde|pcden|de|den)$/.test(w)) continue;
    keep.push(same ? lowWords[i] : w);
    if (SONG_BLOCK.test(w)) return null;
  }
  const q = keep.join(' ').trim();
  return q.length >= 2 ? { act: 'song', q: q.slice(0, 80), where } : null;
}

// Telefonun kendisi (komutu söyleyen cihaz): ekran kilidi, el feneri, ses. PC komutlarıyla karışmasın diye "telefon" ya da "el feneri" sözcüğü şart.
function phoneIntent(t, n, raw) {
  const has = re => re.test(t);
  // Uyku zamanlayıcısı: "20 dakika sonra ekranı kapat", "uyku zamanlayıcısı 30 dakika". Süre dolunca telefondaki müziği/videoyu durdurur ve ekranı kilitler.
  if (!has(/\b(bilgisayar\w*|pc|monitor\w*|robot\w*|xbox)\b/)) {
    // Jarvis'in kendi sesi: "kendi sesini yükselt", "daha yüksek sesle konuş", "sesin çok kısık", "kendi sesini yüzde 70 yap" (telefonun medya sesinden ayrı ayar)
    if (has(/\b(kendi sesin\w*|senin sesin\w*|jarvis\w* ses\w*|sesin cok (kisik|alcak|dusuk|yuksek|az)|seni duyamiyorum|seni duymuyorum)\b/)
      || (has(/\bkonus\w*/) && has(/\b(yuksek|sesli|kisik|sessiz|alcak|bagirarak)\b/))) {
      if (n !== null) return { act: 'phone', cmd: 'voice_set', level: Math.max(10, Math.min(100, n)) };
      const down = has(/\b(kis\w*|azalt\w*|alcalt\w*|dusur\w*|kisik sesle|sessiz\w*|alcak sesle)\b|sesin cok yuksek/) && !has(/\b(duyamiyorum|duymuyorum)\b|sesin cok (kisik|alcak|dusuk|az)/);
      return { act: 'phone', cmd: down ? 'voice_down' : 'voice_up' };
    }
    if (has(/\buyku zamanlayici\w*/) && has(/\b(iptal\w*|sil\w*|kaldir\w*|durdur\w*)\b/)) return { act: 'phone', cmd: 'timer_cancel' };
    const sdur = parseDuration(t);
    const sleepWords = has(/\buyku zamanlayici\w*/) || (has(/\bsonra\b/) && has(/\b(ekran\w*|telefon\w*|kilit\w*)\b/) && has(/\b(kapat\w*|kilitle\w*|uyut\w*|sondur\w*)\b/));
    if (sleepWords && sdur > 0) return { act: 'phone', cmd: 'sleep_timer', sec: sdur };
    if (has(/\buyku zamanlayici\w*/) && has(/\b(kur|ayarla\w*|koy|baslat\w*|olustur\w*)\b/)) return { act: 'asktime', kind: 'sleep' };
    // Telefonu bul: kayıp telefon sizi duyar, alarm sesini sonuna kadar açıp çalar. Kronometre. Çalan şarkı.
    if (has(/\btelefon\w*/) && has(/\b(bul\w*|nerede\w*|nerde\w*|caldir\w*)\b/) && !has(/\b(numara\w*|kisi\w*|rehber\w*)\b/)) return { act: 'phone', cmd: 'find_phone' };
    if (has(/\bkronometre\w*/)) {
      if (has(/\b(kac|ne kadar|oldu|gecti)\b/)) return { act: 'phone', cmd: 'stopwatch_read' };
      if (has(/\b(durdur\w*|bitir\w*|kapat\w*|dur)\b/)) return { act: 'phone', cmd: 'stopwatch_stop' };
      return { act: 'phone', cmd: 'stopwatch_start' };
    }
    if (has(/\b(bu|su|calan)\b.*\b(sarki|muzik|parca)\w*\b.*\b(ne|kim\w*|hangi\w*)\b|\bhangi (sarki|parca)\b|\bne caliyor\b|\bsarki(nin)? adi\b/)) return { act: 'phone', cmd: 'now_playing' };
  }
  // Kişi arama ("anneyi ara", "ahmet'i ara"), mesaj ("anneme mesaj gönder geç kalacağım"), arama geçmişi. Kişiyi bulma, onay ve gönderme TELEFONDA yapılır (rehber sunucuya gelmez).
  if (has(/\b(son aramalar\w*|cevapsiz\w*|kimler aradi|kim aradi|arama gecmis\w*)\b/)) return { act: 'phone', cmd: 'calllog' };
  // Bildirim/mesaj okuma ve "cevap ver": telefondaki bildirim erişimiyle (bildirimler telefondan çıkmaz)
  if ((has(/\bbildirim\w*/) && has(/\b(oku\w*|neler|ne var|var mi|goster\w*|soyle\w*)\b/))
    || (has(/\bmesaj\w*/) && has(/\b(oku\w*|neler|yeni|var mi|ne var|soyle\w*)\b/) && !has(/\b(gonder\w*|at|yaz\w*|ekle)\b/))
    || has(/\bkim (yazdi|yazmis|mesaj atti|mesaj atmis)\b/)) return { act: 'phone', cmd: 'notif_read', msgs: !has(/\bbildirim/) };
  const replyM = String(raw || '').trim().match(/^(?:whatsapp\w*\s+)?(?:cevap(?:la\w*| ver\w*)|yan[ıi]t(?:la\w*| ver\w*))\s*[:,\-]?\s*(.*)$/iu);
  if (replyM) return { act: 'phone', cmd: 'notif_reply', text: cleanSms(replyM[1]) };
  // WhatsApp ile mesaj: "Ayşe'ye whatsapptan mesaj at: yoldayım" / "whatsapp Ayşe'ye mesaj gönder"
  const waM = t.match(/^(.{2,30}?) (?:whatsapp\w*|wp\w*|vatsap\w*) (?:uzerinden |ile )?(?:mesaj\w* )?(?:gonder|at|yaz)\w*/)
    || t.match(/^(?:whatsapp\w*|wp\w*|vatsap\w*) (?:uzerinden |ile )?(.{2,30}?) (?:mesaj\w* )?(?:gonder|at|yaz)\w*/);
  if (waM && waM[1].split(' ').length <= 3) {
    const bm = String(raw || '').toLocaleLowerCase('tr').match(/(?:mesaj\w*\s+)?(?<![\p{L}])(?:gönder|at|yaz)\w*\s*[:,\-]?\s*(.*)$/u);
    return { act: 'phone', cmd: 'wa', name: cleanName(waM[1]), text: cleanSms(bm ? bm[1] : '') };
  }
  const smsM = t.match(/^(.{2,30}?) mesaj\w* (?:gonder|at|yaz)\w*/);
  if (smsM && smsM[1].split(' ').length <= 3) {
    const bm = String(raw || '').toLocaleLowerCase('tr').match(/mesaj\w*\s+(?:gönder|at|yaz)\w*\s*[:,\-]?\s*(.*)$/u);
    return { act: 'phone', cmd: 'sms', name: cleanName(smsM[1]), text: cleanSms(bm ? bm[1] : '') };
  }
  const callM = t.match(/^(?:lutfen |bana )?(.{2,30}?) (?:ara|arar misin|arayabilir misin|aramak istiyorum|ara lutfen)$/) || t.match(/^ara ([a-z]{3,20})$/);
  if (callM && callM[1].split(' ').length <= 3 && !/\b(youtube|google|netflix|internet|haber|hava|site|tekrar|yeniden|alarm|saat|zamanlayici|telefon|bilgisayar|robot|xbox|spotify|instagram|twitter|ses|ac|kapat|ekran|parlak|mod|film|oyun)/.test(callM[1]) && !/\b(ve|ile|sonra|ayrica|ama)\b/.test(callM[1]))
    return { act: 'phone', cmd: 'call', name: cleanName(callM[1]) };
  const rep = repeatDays(t);
  if (rep && has(/\b(alarm\w*|uyandir\w*|uyar\w*|hatirla\w*)\b/) && !has(/\b(iptal\w*|sil\w*|kaldir\w*)\b/)) {
    const ckr = parseClock(t, raw);
    if (ckr) return { act: 'phone', cmd: 'alarm_set', hour: ckr.hour, min: ckr.min, day: '', rep, label: has(/\bhatirla/) ? leftoverWords(raw) : '' };
  }
  if (has(/\b(ekle|koy|kaydet|yaz)\w*\b/) && (has(/\btakvim/) || has(/\b(toplanti|randevu|etkinlik)\b/)) && !has(/\b(alarm|liste\w*|not|hatirla\w*)\b/)) {
    const cke = parseClock(t, raw);
    if (cke) {
      // Etkinlikler genelde gündüz: dönem söylenmediyse 1-7 arası saat öğleden sonra sayılır ("saat 3'e toplantı" = 15:00); alarmlarda böyle bir tahmin yok.
      const noPeriod = !has(/\b(sabah|aksam|gece|ogle\w*|ikindi)\b/);
      return { act: 'phone', cmd: 'calendar_add', title: leftoverWords(raw) || 'etkinlik', hour: noPeriod && cke.hour >= 1 && cke.hour <= 7 ? cke.hour + 12 : cke.hour, min: cke.min, day: clockDay(t) };
    }
  }
  // "yediye kur", "beş dakika kur": alarm/zamanlayıcı sözcüğü olmadan yalnızca saat ya da süre + kur
  if (!has(/\b(liste\w*|not|sahne|robot\w*|bilgisayar\w*|pc|takvim|etkinlik|toplanti)\b/) && has(/\b(kur|kurar misin|ayarla|ayarlar misin)$/) && t.split(' ').length <= 4) {
    const dk = parseDuration(t);
    if (dk > 0) return { act: 'phone', cmd: 'timer_set', sec: dk, label: '' };
    const ckk = parseClock(t, raw);
    if (ckk) return { act: 'phone', cmd: 'alarm_set', hour: ckk.hour, min: ckk.min, day: clockDay(t), label: '' };
  }
  // Saatsiz "alarm kur / hatırlatıcı kur / zamanlayıcı kur / hatırlat": saati sor (sonraki cümle "yarın 7 buçuk" gibi yalnızca saat olabilir)
  if (!rep && ((has(/\b(alarm\w*|hatirlatici\w*|zamanlayici\w*|sayac\w*)\b/) && has(/\b(kur|kurar misin|ayarla\w*|koy|olustur\w*|ekle)\b/)
      && !has(/\b(iptal\w*|sil\w*|kaldir\w*|kapat\w*|neler|liste\w*|kac|ne zaman)\b/) && !parseClock(t, raw) && !(parseDuration(t) > 0))
    || /^(lutfen |bana )?(bir )?hatirla(t|r misin)?$/.test(t)
    || (has(/\bhatirlat\w*/) && !has(/\b(iptal\w*|sil\w*|kaldir\w*|kapat\w*|durdur\w*|bosver|neler|liste\w*|kac|ne zaman)\b/) && !parseClock(t, raw) && !(parseDuration(t) > 0))
    || (has(/\b(zamanlayici\w*|sayac\w*)\b/) && has(/\b(baslat\w*|ac|acsana)\b/) && !(parseDuration(t) > 0)))) return { act: 'asktime', kind: has(/\b(zamanlayici\w*|sayac\w*)\b/) ? 'timer' : 'alarm' };
  // "yarın 3te doktoru hatırlat", "akşam 8de çamaşırları hatırlat": saatli hatırlatıcı (alarm gibi kurulur, vakti gelince ne olduğunu söyler)
  if (has(/\bhatirla\w*/) && !has(/\b(iptal\w*|sil\w*|kaldir\w*|neler|liste\w*)\b/) && !(parseDuration(t) > 0)) {
    const ckh = parseClock(t, raw);
    if (ckh) {
      const noP = !has(/\b(sabah|aksam|gece|ogle\w*|ikindi)\b/);
      return { act: 'phone', cmd: 'alarm_set', hour: noP && ckh.hour >= 1 && ckh.hour <= 7 ? ckh.hour + 12 : ckh.hour, min: ckh.min, day: clockDay(t), label: leftoverWords(raw) };
    }
  }
  if (has(/\b(alarm\w*|uyandir\w*|uyar\w*)\b/)) {
    if (has(/\b(iptal\w*|sil\w*|kaldir\w*|kapat\w*|durdur\w*|ucur\w*)\b/)) return { act: 'phone', cmd: 'alarm_cancel' };
    if (has(/\b(neler|kac|var mi|liste\w*|ne zaman)\b/) && !parseClock(t, raw)) return { act: 'phone', cmd: 'alarm_list' };
    const dur = parseDuration(t);
    if (dur > 0 && has(/\bsonra\b/)) return { act: 'phone', cmd: 'timer_set', sec: dur, label: '' };
    const ck = parseClock(t, raw);
    if (ck) return { act: 'phone', cmd: 'alarm_set', hour: ck.hour, min: ck.min, day: clockDay(t), label: '' };
  }
  if (has(/\b(takvim\w*|ajanda\w*|etkinlik\w*|toplanti\w*)\b/) && has(/\b(ne var|neler|var mi|kac|bak|oku|goster)\w*/)) return { act: 'phone', cmd: /\byarin\b/.test(t) ? 'calendar_tomorrow' : 'calendar_today' };
  if (has(/\b(rahatsiz etme|rahatsiz etmeyin|dnd)\w*/) && (has(/\btelefon\w*/) || !has(/\b(robot\w*|supurge\w*)\b/))) {
    if (has(/\b(kapat\w*|kaldir\w*|iptal\w*)\b/)) return { act: 'phone', cmd: 'dnd_off' };
    if (has(/\b(ac\w*|baslat\w*|gec|aktif\w*|etkinlestir\w*)\b/) || t.split(' ').length <= 3) return { act: 'phone', cmd: 'dnd_on' };
  }
  if (has(/\b(zamanlayici\w*|sayac\w*|hatirlatici\w*)\b/) && has(/\b(iptal\w*|kapat\w*|durdur\w*|sil\w*|bosver)\b/)) return { act: 'phone', cmd: 'timer_cancel' };
  if (has(/\b(zamanlayici\w*|sayac\w*|hatirlatici\w*)\b/) && has(/\b(kaldi|kalan)\b/)) return { act: 'phone', cmd: 'timer_left' };
  if (has(/\b(zamanlayici\w*|sayac\w*|hatirla\w*)\b/) || has(/\bsonra (bana )?(haber|soyle|uyar|cal)\w*/)) {
    const sec = parseDuration(t);
    if (sec > 0) {
      const lm = String(raw || '').toLocaleLowerCase('tr').match(/(?:dakika\w*|saniye\w*|saat\w*|dk|sn)\s+sonra\s+(.+?)\s*(?:diye\s+)?hat[ıi]rlat/u);
      const label = lm ? lm[1].replace(/\b(bana|beni|benim|bir)\b/gu, ' ').replace(/[^\p{L}\p{N} ]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 60) : '';
      return { act: 'phone', cmd: 'timer_set', sec, label };
    }
  }
  if (has(/\b(sarj\w*|pil\w*|batarya\w*)\b/) && !has(/\b(robot\w*|supurge\w*|bilgisayar\w*|pc|xbox|kumanda\w*|laptop)\b/)) return { act: 'phone', cmd: 'battery' };   // \"pil ne durumda\": yapay zekâ değeri uydurmasın
  if (has(/\b(el fener\w*|feneri|fener|flas\w*)\b/) || has(/^(isigi|isik) (yak|sondur|ac|kapat)\w*$/)) {
    if (has(/\b(kapat\w*|sondur\w*|kapa)\b/)) return { act: 'phone', cmd: 'torch_off' };
    if (has(/\b(ac\w*|yak\w*|calistir\w*)\b/)) return { act: 'phone', cmd: 'torch_on' };
    return null;
  }
  if (!has(/\btelefon\w*\b/)) return null;
  if (has(/\b(kilitle\w*|kilit)\b/) || (has(/\bekran\w*\b/) && has(/\b(kapat\w*|sondur\w*|karart\w*)\b/))) return { act: 'phone', cmd: 'screen_off' };
  if (has(/\bses\w*\b/)) {
    if (has(/\b(sessiz|sessize)\b/)) return { act: 'phone', cmd: 'vol_set', level: 0 };
    if (n !== null) return { act: 'phone', cmd: 'vol_set', level: n };
    if (has(/\b(kis\w*|azalt\w*|alcalt\w*|dusur\w*)\b/)) return { act: 'phone', cmd: 'vol_down' };
    if (has(/\b(yukselt\w*|art\w*|ac\w*|fazla|cogalt\w*)\b/)) return { act: 'phone', cmd: 'vol_up' };
  }
  return null;
}
// Rutinler: kısa söz -> birkaç işlem. Yalnızca kısa cümlelerde (4 kelime) ve cümlenin başında.
function routineIntent(t) {
  if (t.split(' ').length > 4) return null;
  if (/^(gunaydin|sabah oldu|uyandim|kalktim|gune basliyorum)\b/.test(t)) return { act: 'routine', kind: 'morning' };
  if (/^(iyi geceler|ben yatiyorum|ben uyuyorum|yatma vakti|uyku vakti)\b/.test(t)) return { act: 'routine', kind: 'night' };
  if (/^(cikiyorum|ben cikiyorum|evden cikiyorum|ise gidiyorum|okula gidiyorum|gidiyorum)\b/.test(t)) return { act: 'routine', kind: 'leaving' };
  if (/^(eve geldim|ben geldim|geldim|eve dondum)\b/.test(t)) return { act: 'routine', kind: 'arriving' };
  if (/^(ders calisiyorum|calismaya basliyorum|calisma zamani|ders calisacagim)\b/.test(t)) return { act: 'routine', kind: 'study' };
  if (/^(oyun oynayacagim|oyun zamani|oyuna basliyorum|oyun oynuyorum)\b/.test(t)) return { act: 'routine', kind: 'play' };
  return null;
}
function voiceIntent(raw) {
  const t = trNorm(raw).replace(/^(hey |hay |ok )?(controller |kontroller )?/, '');
  if (!t) return null;
  const has = re => re.test(t), n = numberIn(t);
  const mon = has(/\b(yan|ikinci|sag|diger)\b/) ? 'side' : has(/\b(ana|birinci|asil)\b/) ? 'main' : null;   // hangi monitör

  if (t.split(' ').length <= 6 && has(/^(jarvis )?(yanlis (anladin|yaptin|oldu|cevap)|oyle demedim|bunu demedim|istedigim (bu|sey) degil|hayir (oyle|bunu) degil)/)) return { act: 'wrong' };
  if (t.split(' ').length <= 4 && has(/^(tamam |peki |ok )?(sag ol\w*|tesekkur\w*|eyvallah( sag ol\w*)?|gorusuruz|hoscakal\w*|bu kadar|yeter|sohbeti (bitir|kapat)|bir sey yok|hepsi bu)( \w+)?$/)) return { act: 'bye' };
  if (t.split(' ').length <= 9 && has(/\btesekkur (ederim|ediyorum)\b|\beline saglik\b/)) return { act: 'bye' };
  const rt = routineIntent(t);
  if (rt) return rt;
  const tk = talkIntent(t);
  if (tk) return tk;
  if (/^her (gun|sabah|aksam|gece|hafta ici|hafta sonu)\b/.test(t) && parseClock(t, raw)) {
    const say = /gunaydin/.test(t) ? 'günaydın' : /iyi geceler/.test(t) ? 'iyi geceler' : /ozet|gundem/.test(t) ? 'bugünün özeti' : /cikiyorum/.test(t) ? 'çıkıyorum' : /eve geldim/.test(t) ? 'eve geldim' : '';
    const ck = parseClock(t, raw);
    if (say) return { act: 'schedule', op: 'add', at: `${String(ck.hour).padStart(2, '0')}:${String(ck.min).padStart(2, '0')}`, say, days: /hafta ici/.test(t) ? [1, 2, 3, 4, 5] : /hafta sonu/.test(t) ? [0, 6] : [] };
  }
  if (/\bzamanlanmis\b|\botomatik rutin/.test(t)) return { act: 'schedule', op: /\b(sil|iptal|kapat|temizle)\w*/.test(t) ? 'clear' : 'list' };
  const lowRaw = String(raw).toLocaleLowerCase('tr').replace(/\s+/g, ' ').trim();
  const memAdd = lowRaw.match(/^(?:şunu |bunu )?hatırla[:, -]+(.+)$/u);
  if (memAdd && cleanFact(memAdd[1])) return { act: 'memory', op: 'add', text: cleanFact(memAdd[1]) };
  if (/\b(hakkimda ne biliyorsun|beni ne kadar taniyorsun|ne hatirliyorsun)\b/.test(t)) return { act: 'memory', op: 'list' };
  if (/\b(hafizayi temizle|her seyi unut|beni unut)\b/.test(t)) return { act: 'memory', op: 'clear' };
  const memDel = lowRaw.match(/^(?:şunu |bunu )?unut[:, -]+(.+)$/u) || lowRaw.match(/^(.{2,60}?)\s+(?:bilgisini |kaydını )?unut$/u);
  if (memDel && cleanFact(memDel[1])) return { act: 'memory', op: 'remove', text: cleanFact(memDel[1]) };
  const pf = findPlace(raw);
  if (pf) return { act: 'place', op: 'ask', item: pf.item, where: pf.where, verb: pf.verb, at: pf.t };
  const pl = parsePlace(raw);
  if (pl) return { act: 'place', op: 'add', ...pl };
  const pr = priceIntent(raw, t);
  if (pr) return pr;
  const sg = songIntent(raw, t);
  if (sg) return sg;
  // "ekrana bak", "ekrandaki hatayı oku", "ekranda ne yazıyor", "ekrandaki şeyi özetle": ekran görüntüsü yapay zekâya gösterilir
  // Kapalı gelir: Windows Defender ekran yakalama komutunu engelliyor. Defender'a istisna eklenince config.json'a "look": true yazılırsa açılır.
  if (config.look === true && /\bekran\w*/.test(t) && !/\b(parlak\w*|kapat\w*|ac|acik|karart\w*|mavi|goruntu\w*|monitor\w*|kilit\w*)\b/.test(t) &&
      /\b(bak\w*|oku\w*|yorumla\w*|ozetle\w*|incele\w*|yaziyor|anlat\w*|nedir|nasil|cevab\w*|hata\w*|coz\w*)\b/.test(t)) return { act: 'look', q: String(raw).trim() };
  if (/\bpano\w*\b/.test(t) && /\b(cevir|ozetle|oku|soyle|ne var)\w*/.test(t)) return { act: 'clip', op: /\bcevir/.test(t) ? 'translate' : /\bozet/.test(t) ? 'summarize' : 'read' };
  const li = listIntent(raw, t);
  if (li) return li;
  const ci = calcIntent(t);
  if (ci) return ci;
  const ui = unitIntent(raw);
  if (ui) return ui;
  const cm = String(raw).toLocaleLowerCase('tr').match(/(?:şehrim(?:i)?|ev şehrim(?:i)?|konumum(?:u)?)\s+([a-zçğıöşü ]{2,30}?)\s+(?:yap|olsun|olarak ayarla|olarak kaydet)/u);
  if (cm) return { act: 'setcity', city: cm[1].trim() };
  if (/\bpomodoro\b|\bodak (seans|mod)/.test(t)) { const d = parseDuration(t); return { act: 'phone', cmd: 'timer_set', sec: d > 0 ? d : 1500, label: 'Pomodoro bitti, mola zamanı' }; }
  if (/\bpencere\w*/.test(t)) {
    if (/\b(buyut\w*|tam ekran)\b/.test(t)) return { act: 'window', cmd: 'maximize' };
    if (/\b(kucult\w*|simge)\b/.test(t)) return { act: 'window', cmd: 'minimize' };
    if (/\bsol\w*\b/.test(t)) return { act: 'window', cmd: 'snapleft' };
    if (/\bsag\w*\b/.test(t)) return { act: 'window', cmd: 'snapright' };
    if (/\b(diger|baska|yan|ikinci) (monitor|ekran)\w*|\btasi\w*/.test(t)) return { act: 'window', cmd: 'nextmon' };
  }
  if (/\b(bugunun ozeti|gundem|bugun ne var|gunluk ozet)\b/.test(t)) return { act: 'routine', kind: 'briefing' };
  if ((has(/\b(yagmur\w*|kar yag\w*|ruzgar\w*|firtina\w*|dolu)\b/) && has(/\b(var mi|yagacak mi|olacak mi|yagar mi|yagiyor mu)\b/)) || has(/\b(donuyor mu\w*|donuyor muyuz|disarisi nasil|disari nasil)\b/)) return { act: 'weather', city: config.city || '', day: /\byarin\b/.test(t) ? 'yarin' : 'bugun', weak: true };
  if (/\bhava\b/.test(t) && /\b(nasil|durumu|kac derece|yagmur)\b/.test(t) && !/\b(sehir|ist|ank)\w* hava/.test(t)) return { act: 'weather', city: config.city || '', day: /\byarin\b/.test(t) ? 'yarin' : 'bugun', weak: true };
  const ph = phoneIntent(t, n, raw);
  if (ph) return ph;
  if (has(/\b(yardim(?!\w)|ne(ler)? yapabil\w*|komutlar\w*)/)) return { act: 'help' };
  if (has(/\bsaat\w* (kac|ne)\b|saati soyle/) || (has(/\bsaat\w*\b.*\bkac\b/) && !has(/\b(alarm\w*|hatirla\w*|zamanlayici\w*|kur\w*|sonra|kacta|toplanti\w*|ders\w*|film\w*)\b/))) return { act: 'time' };
  if (has(/\bkacinci hafta\w*|haftanin kacinci/)) return { act: 'date', what: 'week' };
  if (has(/\b(bayram\w*|resmi tatil\w*|tatil\w*)\b/) && has(/\b(kac gun|ne zaman|var mi|kaldi)\b/)) return { act: 'date', what: 'holiday', bayram: has(/bayram/) };
  if (has(/\bbugun\b.*\b(gun\w*|tarih|ay\w*)\b|\btarih\w*|ayin kaci|hangi gun|gunlerden ne|^bugun (ne|nedir)$/)) return { act: 'date' };
  if (has(/\b(evde|genel) (durum|ne var)|\bdurum raporu|\bher sey (yolunda|tamam) mi/)) return { act: 'overview' };
  // Bilgisayarın sistem bilgisi
  if (has(/\b(disk|depolama|surucu|cdisk)\w*|bos yer/) && has(/\b(kac|kaldi|ne kadar|dolu|bos|yer|durum\w*)\b/)) return { act: 'sys', what: 'disk' };
  if (has(/\b(islemci|cpu)\b/)) return { act: 'sys', what: 'cpu' };
  if (has(/\b(bellek|ram)\b/)) return { act: 'sys', what: 'memory' };
  if (has(/ne zamandir acik|calisma suresi|kac saattir acik|ne kadardir acik/)) return { act: 'sys', what: 'uptime' };
  if (has(/\bsistem (durumu|bilgisi|performansi)\b|bilgisayar performansi/)) return { act: 'sys', what: 'all' };
  // Döviz ve haber: yapay zekâ olmadan da çalışsın
  const fxm = t.match(/\b(dolar|euro|avro|sterlin|pound|frank)\w*/);
  if (fxm && has(/\b(kac|kur\w*|ne kadar|eder|fiyat\w*)\b/)) return { act: 'fx', code: { dolar: 'USD', euro: 'EUR', avro: 'EUR', sterlin: 'GBP', pound: 'GBP', frank: 'CHF' }[fxm[1]], amount: Number((t.match(/\b(\d{1,7})\s*(?:dolar|euro|avro|sterlin|pound|frank)/) || [])[1]) || 1 };
  if (has(/\bhaber\w*|\bson dakika\b/)) {
    const filler = /^(haber\w*|son|dakika|bugünün|bugün\w*|güncel|bana|oku|okur|okusana|neler|ne|var|söyle|söylesene|anlat|bakalım|mısın|misin|musun|müsün|lütfen|dair|ile|ilgili|hakkında|için|de|da|bir|gelişme\w*|hey|jarvis|controller)$/;
    const topic = String(raw).toLowerCase().replace(/[.,!?'’]/g, ' ').split(/\s+/).filter(w => w && !filler.test(w)).slice(0, 5).join(' ');
    return { act: 'news', q: topic };
  }
  if (has(/^(iptal|vazgec\w*)\b/) && !has(/mavi/)) return { act: 'pc', cmd: 'cancel' };

  const sc = t.match(/\b(film|sinema|oyun|calisma|ders|uyku|gece|normal|varsayilan)\w*\s+mod\w*/);
  if (sc) return { act: 'scene', scene: SCENE_WORDS[sc[1]] };

  if (has(/\b(robot\w*|supurge\w*)|supur(?!ge)\w*/)) {
    if (has(/rahatsiz\w* etme/)) return { act: 'robot', cmd: 'dnd', on: !has(/\b(kapat\w*|iptal|kaldir\w*)\b/) };
    if (has(/\b(fircas\w*|filtre\w*|bakim\w*|omur\w*)/)) return { act: 'robot', cmd: 'care' };
    if (has(/\b(pil\w*|kac|durum\w*)\b/)) return { act: 'robot', cmd: 'status' };
    if (has(/\b(bul\w*|nerede\w*)\b/)) return { act: 'robot', cmd: 'locate' };
    const sw = t.match(/\b(sessiz|standart|orta|guclu|turbo|maksimum)\b/);
    if (sw && has(/\b(mod\w*|guc\w*|emis\w*)\b/)) return { act: 'robot', cmd: 'suction', value: SUCTION_WORDS[sw[1]] };
    if (has(/sarj|\bdok|istasyon|\bdon\b|\bdonsun\b/)) return { act: 'robot', cmd: 'dock' };
    if (has(/\b(durdur\w*|dur|dursun|bekle\w*|duraklat\w*)\b/)) return { act: 'robot', cmd: 'pause' };
    // "temizlik yaptı mı" gibi bir SORU robotu başlatmasın (soru ekli cümleler yapay zekâya ya da "anlayamadım"a kalır).
    if (has(/\b(baslat\w*|basla\w*|hadi)\b/) || (!has(/\b(mi|mu)\b/) && has(/\b(calis\w*|temiz\w*)\b|supur(?!ge)\w*/))) return { act: 'robot', cmd: 'start' };
    return null;
  }
  // TV'nin kendi kumandası yok: Xbox HDMI-CEC ile TV'yi açıp kapatıyor, o yüzden "tv'yi aç/kapat" Xbox'a gider.
  if (has(/\b(tv\w*|televizyon\w*)\b/) && !has(/\b(kanal|ses\w*|sessiz)\b/)) {
    if (has(/\b(kapat\w*|kapa|kapan\w*|sondur\w*)\b/)) return { act: 'xbox', cmd: 'off', tv: true };
    if (has(/\b(ac|acar\w*|acsan\w*|baslat\w*|calistir\w*|uyandir\w*)\b/)) return { act: 'xbox', cmd: 'on', tv: true };
  }
  if (has(/\bxbox\w*/)) {
    if (has(/\b(kapat\w*|kapa|kapan\w*|sondur\w*)\b/)) return { act: 'xbox', cmd: 'off' };
    if (has(/\b(ac|acar\w*|acsan\w*|baslat\w*|calistir\w*|uyandir\w*|oyna\w*)\b/)) {
      // "xbox'ta rdr2 aç": komut sözcüklerini ve ekleri atınca bir oyun adı kalıyorsa o oyun başlatılır
      const g = t.replace(/\b(xbox\w*|ac\w*|baslat\w*|calistir\w*|uyandir\w*|oyna\w*|oyun\w*|konsol\w*|lutfen|bana|benim|bir)\b/g, ' ').split(' ').filter(w => w.length > 2).join(' ').trim();
      if (g && !/\b(mi|mu)\b/.test(t)) return { act: 'xbox', cmd: 'game', q: g };
      return { act: 'xbox', cmd: 'on' };
    }
    return { act: 'xbox' };
  }

  // "youtube'dan tarkan şımarık aç": ilk videoyu doğrudan açar. Aranacak ad özgün metinden alınır (aksan ve harfler bozulmasın).
  const yp = String(raw).match(/youtube\w*\s*['’]?\s*(?:dan|den|tan|ten|da|de|ta|te)?\s+(.+?)\s+(?:aç|ac|oynat|çal|cal|izle|göster|goster|başlat|baslat)\S*(?:\s+(?:mısın|misin|musun|müsün|lütfen|bana))*\s*[.!?]*$/i);
  if (yp && yp[1].trim()) return { act: 'ytplay', q: yp[1].trim() };
  // "youtube'da kedi videoları ara": arama sonuçları sayfasını açar
  const q = String(raw).match(/(youtube|google)\w*\s*['’]?\s*(?:da|de|ta|te)\s+(.+?)\s+ara\w*\s*[.!?]*$/i);
  if (q) {
    const yt = /^youtube/i.test(q[1]);
    return { act: 'open', url: (yt ? 'https://www.youtube.com/results?search_query=' : 'https://www.google.com/search?q=') + encodeURIComponent(q[2]), say: yt ? "YouTube'da aranıyor." : "Google'da aranıyor." };
  }
  // Pencere kısayolları ("ekran kapat" kuralından önce olmalı: "ekran görüntüsü al" ekran kuralına takılmasın)
  if (has(/\bmasaustu\w*\b/) && has(/\b(goster\w*|git|temizle|don)\b/)) return { act: 'window', cmd: 'desktop' };
  if ((has(/ekran (goruntu\w*|alintisi)|screenshot/) && (has(/\b(al\w*|cek\w*|kaydet\w*|yakala\w*)\b/) || t.split(' ').length <= 3)) || has(/^ss al\b/)) return { act: 'window', cmd: 'screenshot' };
  // Uygulama aç/kapat: yalnızca bilgisayardaki izinli uygulama listesinde adı geçenler (komut istemi, kayıt defteri vb. listede yok)
  if (t.split(' ').length <= 7) {
    const closing = has(/\b(kapat\w*|sonlandir\w*|oldur\w*)\b/), opening = has(/\b(ac|acar|acin|acsana|calistir\w*|baslat\w*|patlat\w*)\b/);
    if (closing || opening) { const app = matchApp(t); if (app) return { act: 'app', cmd: closing && !opening ? 'close' : 'open', id: app.id, name: app.name }; }
  }
  const site = Object.keys(SITES).find(k => has(new RegExp('\\b' + k)));
  if (site && has(/\b(ac\w*|git|gir\w*|goster\w*)\b/))   // uzun cümlede ("tarkanın şarkısını youtubedan aç") yalnızca ana sayfayı açmak büyük olasılıkla yanlış: yapay zekâya sor
    return { act: 'open', url: SITES[site][1], say: SITES[site][0] + ' açılıyor.', weak: t.split(' ').length > 3 };

  if (has(/\bmavi\b|gece isigi/)) {
    if (has(/\b(kapat\w*|kaldir\w*|iptal|sifir|kapali)\b/)) return { act: 'blue', value: 0, mon };
    if (n != null) return { act: 'blue', value: n, mon };
    if (has(/\b(ac\w*|ekle\w*|artir\w*|yak\w*)\b/)) return { act: 'blue', value: 50, mon };
    return null;
  }
  if (has(/\b(ekran\w*|monitor\w*)\b/) && !has(/parlak/)) {
    if (has(/\b(kapat\w*|sondur\w*|karart\w*|uyut\w*)\b/)) return { act: 'screens', on: false, mon };
    if (has(/\b(ac\w*|uyandir\w*|yak\w*)\b/)) return { act: 'screens', on: true, mon };
    return null;
  }
  if (has(/parlak|aydinlik/)) {
    if (has(/\b(kac|ne kadar)\b/)) return { act: 'status', what: 'brightness' };
    if (has(/(cok|fazla) parlak|gozumu|rahatsiz/)) return { act: 'brightness', delta: -20, mon };
    if (has(/\b(en cok|maksimum|tam)\b/)) return { act: 'brightness', abs: 100, mon };
    if (has(/\b(en az|minimum|en kisik|en dusuk)\b/)) return { act: 'brightness', abs: 0, mon };
    if (has(/\b(yari\w*|yarim)\b/)) return { act: 'brightness', abs: 50, mon };
    if (n != null) return { act: 'brightness', abs: n, mon };
    if (has(/\b(azalt\w*|kis\w*|dusur\w*|asagi|alcalt\w*|karart\w*|az)\b/)) return { act: 'brightness', delta: -20, mon };
    if (has(/\b(art\w*|yukselt\w*|ac\w*|yukari|cok|fazla)\b/)) return { act: 'brightness', delta: 20, mon };
    return null;
  }
  if (has(/\b(ses\w*|sessiz\w*|sustur\w*|volume)\b/)) {
    if (has(/\b(kac|ne kadar|seviye\w*)\b/)) return { act: 'status', what: 'volume' };
    if (has(/sessiz\w* (kapat|kaldir|iptal)|sessizden|geri (ac|getir)|susturma\w* (kaldir|kapat)/)) return { act: 'volume', mute: false };
    if (has(/sessiz\w*|sustur\w*|\bkapat\w*/)) return { act: 'volume', mute: true };
    if (has(/(cok|fazla) (yuksek|gur)|kulagim/)) return { act: 'volume', delta: -10 };
    if (has(/\b(tam|maksimum|sonuna|en yuksek|en cok|full\w*)\b/)) return { act: 'volume', abs: 100 };
    if (has(/\b(yari\w*|yarim)\b/)) return { act: 'volume', abs: 50 };
    if (has(/sifir/)) return { act: 'volume', abs: 0 };
    if (n != null) return { act: 'volume', abs: n };
    if (has(/\b(azalt\w*|kis\w*|dusur\w*|asagi|alcalt\w*|dusuk)\b/)) return { act: 'volume', delta: -10 };
    if (has(/\b(art\w*|yukselt\w*|ac\w*|yukari|yuksek|gur)\b/)) return { act: 'volume', delta: 10 };
    return null;
  }
  if (has(/\b(sarki\w*|muzi[kg]\w*|parca\w*|medya|video\w*|oynat\w*|duraklat\w*)\b/) || (t.split(' ').length <= 2 && has(/^(durdur\w*|devam\w*|sonraki|onceki|atla\w*)/))) {   // uzun cümle başındaki "önceki talimatları unut" komut sayılmasın
    // Varsayılan hedef telefon (uygulamadan söylendiyse); "bilgisayarda/pc'de" denirse bilgisayar. Tarayıcıdan gelen komut zaten bilgisayara gider (voiceRun).
    const pc = has(/\b(bilgisayar\w*|pc\w*|masaustu\w*|laptop\w*)\b/);
    if (has(/\b(sonraki|sirada|atla\w*|ileri|gec\w*)\b/)) return { act: 'media', cmd: 'next', pc };
    if (has(/\b(onceki|geri)\b/) || has(/\bbasa sar\w*/)) return { act: 'media', cmd: 'prev', pc };
    if (has(/\b(durdur\w*|duraklat\w*|oynat\w*|devam\w*|baslat\w*|cal\w*|ac\w*|kapat\w*|kes)\b/)) return { act: 'media', cmd: 'playpause', pc };
    return null;
  }
  if (has(/\b(bilgisayar\w*|pc)\b/) || has(/^(kilitle\w*|uyut\w*)/)) {
    if (has(/yeniden baslat|restart|resetle/)) return { act: 'pc', cmd: 'restart' };
    if (has(/\bkapat\w*|\bkapan\w*|\bsondur\w*/)) return { act: 'pc', cmd: 'shutdown' };
    if (has(/\bkilit\w*/)) return { act: 'pc', cmd: 'lock' };
    if (has(/\b(uyut\w*|uyku\w*)\b/)) return { act: 'pc', cmd: 'sleep' };
    if (has(/\b(acik|kapali|durum\w*)\b/)) return { act: 'pc', cmd: 'status' };
    if (has(/\b(ac\w*|uyandir\w*|baslat\w*|calistir\w*)\b/)) return { act: 'pc', cmd: 'wake' };
    return null;
  }
  return null;
}

// "sesi kıs ve parlaklığı azalt": "ve / sonra" ile bağlı cümleler sırayla çalışır (hepsi anlaşılırsa); değilse tek komut sayılır.
// ---- Küçük sohbet (yapay zekâsız): selam, hal hatır, tanışma, fıkra, zar, yazı tura ----
const TALK_POOL = {
  hello: ['Merhaba!', 'Selam, buradayım.', 'Merhaba, nasıl yardımcı olabilirim?', 'Selam! Dinliyorum.'],
  how: ['İyiyim, teşekkür ederim. Sen nasılsın?', 'Gayet iyiyim, emrindeyim.', 'Harikayım, sen nasılsın?'],
  doing: ['Seni dinliyorum.', 'Evi gözetliyorum. Bir şey lazım mı?', 'Komut bekliyorum.'],
  who: ['Ben Jarvis, evinin sesli asistanıyım. Telefonunu, bilgisayarını ve evini yönetmene yardım ederim.'],
  maker: ['Beni sen kurdun, ben de evin asistanıyım.'],
  bored: ['Bir fıkra anlatayım mı? Ya da müzik açabilirim, zar ya da yazı tura atabilirim.', 'Sıkılma, istersen bir fıkra anlatayım ya da müzik açayım.'],
  love: ['Ben bir asistanım ama seni çok iyi dinlerim.', 'Sana hep yardım etmeye hazırım.'],
  thanks: ['Ne demek, her zaman.', 'Rica ederim.'],
  joke: ['Bilgisayar neden doktora gitmiş? Çünkü virüs kapmış.', 'Matematik kitabı neden üzgün? Çünkü çok problemi varmış.', 'Balık neden internette gezmez? Ağa takılmaktan korkar.',
    'Kalem neden kavga etmiş? Çünkü silgi onu hep silmeye çalışıyormuş.', 'Nasreddin Hoca göle maya çalmış. Ne olacak demişler. Tutarsa ne âlâ, tutmazsa bir şey kaybetmem demiş.',
    'Telefon neden hep yorgun? Çünkü bütün gün şarj arıyor.', 'Saat neden asla kavga etmez? Çünkü hep tik tak diye anlaşır.'],
};
const talkPick = k => { const p = TALK_POOL[k]; return p[Math.floor(Math.random() * p.length)]; };
function talkIntent(t) {
  if (t.split(' ').length > 10) return null;
  const x = t.replace(/\b(jarvis|bana|bir|lutfen|ya|be|komik|bugun)\b/g, ' ').replace(/\s+/g, ' ').trim();
  if (/^(merhaba|meraba|selam\w*|selamun aleykum|hey|naber|ne haber|nabersin)( (naber|ne haber|nasilsin))?$/.test(x)) return { act: 'talk', kind: /nasilsin$/.test(x) ? 'how' : 'hello' };
  if (/^(nasilsin|nasil gidiyor|iyi misin|keyfin nasil|ne var ne yok|naber nasilsin)$/.test(x) || /\b(kendini nasil hissediyorsun|keyfin yerinde mi)\b/.test(x)) return { act: 'talk', kind: 'how' };
  if (/^(ne yapiyorsun|napiyorsun|ne yapiyosun)$/.test(x)) return { act: 'talk', kind: 'doing' };
  if (/\b(sen kimsin|kimsin sen|adin ne|ismin ne|kendini tanit|kendini anlat)\b/.test(x)) return { act: 'talk', kind: 'who' };
  if (/\b(kim yapti seni|seni kim yapti|seni kim kurdu)\b/.test(x)) return { act: 'talk', kind: 'maker' };
  if (/\b(sikildim|canim sikildi|sikici)\b/.test(x)) return { act: 'talk', kind: 'bored' };
  if (/\bbeni sev\w* m[iu]s[iu]n\b/.test(x)) return { act: 'talk', kind: 'love' };
  if (/^(aferin|harikasin|bravo|cok iyisin|super)$/.test(x)) return { act: 'talk', kind: 'thanks' };
  if (/\b(fikra|saka)\b/.test(x)) return { act: 'talk', kind: 'joke' };
  if (/\bzar (at|sal|ata)\w*/.test(x)) return { act: 'talk', kind: 'dice' };
  if (/\byazi tura\b/.test(x)) return { act: 'talk', kind: 'coin' };
  return null;
}
function talkReply(kind) {
  if (kind === 'dice') return `Zar ${1 + Math.floor(Math.random() * 6)} geldi.`;
  if (kind === 'coin') return Math.random() < 0.5 ? 'Yazı geldi.' : 'Tura geldi.';
  return own(TALK_POOL, kind) ? talkPick(kind) : 'Buradayım.';
}
// ---- Resmî tatiller ve bayramlar (dinî bayramlar 2026-2027 Diyanet takvimine göre; sonrası için tarih yok) ----
const FIXED_HOLIDAYS = [['Yılbaşı', 1, 1], ['Ulusal Egemenlik ve Çocuk Bayramı', 4, 23], ['Emek ve Dayanışma Günü', 5, 1], ['Gençlik ve Spor Bayramı', 5, 19], ['Demokrasi ve Milli Birlik Günü', 7, 15], ['Zafer Bayramı', 8, 30], ['Cumhuriyet Bayramı', 10, 29]];
const RELIGIOUS_HOLIDAYS = [['Ramazan Bayramı', 2026, 3, 20], ['Kurban Bayramı', 2026, 5, 27], ['Ramazan Bayramı', 2027, 3, 9], ['Kurban Bayramı', 2027, 5, 16]];
function nextHoliday(now, bayramOnly) {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()), list = [];
  for (const [n, y, m, d] of RELIGIOUS_HOLIDAYS) list.push([n, Date.UTC(y, m - 1, d)]);
  if (!bayramOnly) for (const [n, m, d] of FIXED_HOLIDAYS) for (const y of [now.getUTCFullYear(), now.getUTCFullYear() + 1]) list.push([n, Date.UTC(y, m - 1, d)]);
  const up = list.filter(([, ts]) => ts >= today).sort((a, b) => a[1] - b[1])[0];
  return up ? { name: up[0], days: Math.round((up[1] - today) / 864e5) } : null;
}

function voiceIntents(raw) {
  const parts = String(raw).split(/\s+(?:ve|sonra|ardından|ayrıca)\s+/i).map(s => s.trim()).filter(Boolean);
  if (parts.length > 1 && parts.length <= 4) {
    const list = parts.map(voiceIntent);
    if (list.every(Boolean)) return list;
  }
  const one = voiceIntent(raw);
  return one ? [one] : null;
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(v)));
const ROBOT_SAY = { start: 'Robot temizliğe başlıyor.', pause: 'Robotu durdurdum.', dock: 'Robot şarja dönüyor.', locate: 'Robot sesle yerini söylüyor.' };
const TR_DAYS = ['pazar', 'pazartesi', 'salı', 'çarşamba', 'perşembe', 'cuma', 'cumartesi'];
const TR_MONTHS = ['ocak', 'şubat', 'mart', 'nisan', 'mayıs', 'haziran', 'temmuz', 'ağustos', 'eylül', 'ekim', 'kasım', 'aralık'];
const trNow = () => new Date(Date.now() + 3 * 3600e3);       // Türkiye saati sabit UTC+3 (yaz saati yok): saat dilimi verisine bağımlı olma
let timePending = null;                                      // "alarm kur" sonrası saat bekleniyor: { until, kind }
let powerPending = null;                                     // kapatma/yeniden başlatma geri sayımı: { until } -> bu sürede "iptal / dur / kapatma" anında iptal eder
let voicePending = null;                                     // onay bekleyen kapatma / yeniden başlatma: { cmd, until }
const pickMonitors = (ms, mon) => mon === 'side' ? ms.filter(m => m.soft) : mon === 'main' ? ms.filter(m => !m.soft) : ms;
const monName = m => m.soft ? 'Yan monitör' : 'Ana monitör';

// Misafir oturumu yalnızca zararsız işlemleri çalıştırır (bilgi, medya, ses, parlaklık, mod); bilgisayar gücü, uygulama, telefon, liste, rutin yok.
const GUEST_ACTS = new Set(['talk', 'time', 'date', 'help', 'bye', 'volume', 'media', 'brightness', 'blue', 'scene', 'weather', 'news', 'fx', 'wiki', 'calc', 'convert']);
async function voiceRun(i) {
  const cx = ctxStore.getStore();
  if (cx && cx.guest && !GUEST_ACTS.has(i.act)) return { ok: false, reply: 'Bu komut için yetkin yok.' };
  if (i.act === 'routine') {
    const custom = config.routines && Array.isArray(config.routines[i.kind]) ? config.routines[i.kind].slice(0, 8) : null;
    if (custom && own(ROUTINE_GREET, i.kind)) {
      for (const st of custom) { const it = routineStep(st); if (it && (pcOnline || !['screens', 'scene', 'media', 'robot', 'pc', 'volume', 'brightness'].includes(it.act) || it.act === 'robot')) { try { await voiceRun(it); } catch { /* adım başarısız: sonrakine geç */ } } }
      return { ok: true, reply: ROUTINE_GREET[i.kind] };
    }
    const bits = [];
    if (i.kind === 'morning') {
      bits.push('Günaydın efendim.', (await voiceRun({ act: 'time' })).reply);
      if (config.city) { try { const w = await voiceRun({ act: 'weather', city: String(config.city).slice(0, 60), day: 'bugun' }); if (w.ok) bits.push(w.reply); } catch { /* hava alınamadı: geç */ } }
      if (pcOnline) voiceRun({ act: 'scene', scene: 'normal' }).catch(() => {});
    } else if (i.kind === 'leaving') {
      bits.push('İyi günler efendim.');
      if (pcOnline) { const r = await voiceRun({ act: 'screens', on: false, mon: null }); if (r.ok) bits.push('Ekranları kapattım.'); }
    } else if (i.kind === 'arriving') {
      bits.push('Hoş geldiniz efendim.');
      if (pcOnline) { voiceRun({ act: 'screens', on: true, mon: null }).catch(() => {}); voiceRun({ act: 'scene', scene: 'normal' }).catch(() => {}); }
    } else if (i.kind === 'study') {
      const r = pcOnline ? await voiceRun({ act: 'scene', scene: 'work' }) : null;
      bits.push(r && r.ok ? r.reply : 'Tamam.', 'İyi çalışmalar efendim.');
    } else if (i.kind === 'play') {
      const r = pcOnline ? await voiceRun({ act: 'scene', scene: 'game' }) : null;
      bits.push(r && r.ok ? r.reply : 'Tamam.', 'İyi eğlenceler efendim.');
    } else if (i.kind === 'briefing') {
      bits.push((await voiceRun({ act: 'date' })).reply, (await voiceRun({ act: 'time' })).reply);
      if (config.city) { try { const w = await voiceRun({ act: 'weather', city: String(config.city).slice(0, 60), day: 'bugun' }); if (w.ok) bits.push(w.reply); } catch { /* geç */ } }
      try { const nw = await newsReport(''); if (nw.ok) bits.push(nw.reply.split(/(?<=[.!?])\s+/).slice(0, 3).join(' ')); } catch { /* geç */ }
    } else {
      bits.push('İyi geceler efendim.');
      if (pcOnline) { const r = await voiceRun({ act: 'scene', scene: 'night' }); if (r.ok) bits.push(r.reply); }
    }
    return { ok: true, reply: bits.join(' ') };
  }
  if (i.act === 'memory') {
    const facts = readMem(), places = readPlaces();
    if (i.op === 'list') {
      const said = places.slice(-8).map(p => `${p.item} ${p.where} ${PLACE_VERBS[p.verb]}`);
      const all = facts.map(f => f.x).concat(said);
      return { ok: true, reply: all.length ? 'Hakkında bildiklerim: ' + all.join('. ') + '.' : 'Henüz hakkında bir şey bilmiyorum. "Hatırla: …" diyebilirsin.' };
    }
    if (i.op === 'clear') return writeMem([]) && writePlaces([]) ? { ok: true, reply: 'Hafızamı temizledim.' } : { ok: false, reply: 'Kaydedemedim.' };
    if (i.op === 'remove') {
      const w = cleanFact(i.text).toLocaleLowerCase('tr'), keep = facts.filter(f => !f.x.toLocaleLowerCase('tr').includes(w) && !w.includes(f.x.toLocaleLowerCase('tr')));
      const ws = w.split(' ').filter(x => x.length >= 3).map(placeStem), keepPl = places.filter(p => !p.item.split(' ').some(x => x.length >= 3 && ws.includes(placeStem(x))));
      if (keep.length === facts.length && keepPl.length === places.length) return { ok: false, reply: 'Bunu hafızamda bulamadım.' };
      return writeMem(keep) && writePlaces(keepPl) ? { ok: true, reply: 'Unuttum.' } : { ok: false, reply: 'Kaydedemedim.' };
    }
    const fact = cleanFact(i.text);
    if (!fact) return { ok: false, reply: 'Neyi hatırlayacağımı anlayamadım.' };
    if (facts.some(f => f.x === fact)) return { ok: true, reply: 'Bunu zaten biliyorum.' };
    facts.push({ t: Date.now(), x: fact });
    return writeMem(facts) ? { ok: true, reply: 'Hatırlayacağım.' } : { ok: false, reply: 'Kaydedemedim.' };
  }
  if (i.act === 'place') {
    if (i.op === 'ask') {
      const days = Math.floor((Date.now() - Number(i.at || 0)) / 864e5);
      const ago = !Number.isFinite(days) || days < 1 ? '' : days === 1 ? ' Dün söylemiştin.' : days < 30 ? ` ${days} gün önce söylemiştin.` : '';
      return { ok: true, reply: `${capFirst(i.item)} ${i.where} ${PLACE_VERBS[i.verb]} söylemiştin.${ago}` };
    }
    const list = readPlaces(), stems = i.item.split(' ').filter(x => x.length >= 3).map(placeStem);
    const keep = list.filter(p => !p.item.split(' ').some(x => x.length >= 3 && stems.includes(placeStem(x))));     // aynı eşyanın eski yeri silinir
    keep.push({ t: Date.now(), item: i.item.slice(0, 40), where: i.where.slice(0, 40), verb: i.verb });
    return writePlaces(keep) ? { ok: true, reply: `Tamam, ${i.item} ${i.where} ${PLACE_VERBS[i.verb]} aklımda tutacağım.` } : { ok: false, reply: 'Kaydedemedim.' };
  }
  if (i.act === 'price') {
    const list = readPrices();
    if (i.op === 'list') {
      return { ok: true, reply: list.length ? 'Fiyat alarmların: ' + list.map(a => `${a.name} ${fmtTl(a.target)} lira ${a.dir === 'up' ? 'üstü' : 'altı'}`).join(', ') + '.' : 'Kurulu fiyat alarmın yok. Örneğin: BİM 400 liraya çıkınca haber ver.' };
    }
    if (i.op === 'clear') return writePrices([]) ? { ok: true, reply: list.length ? 'Fiyat alarmlarını sildim.' : 'Zaten fiyat alarmın yoktu.' } : { ok: false, reply: 'Kaydedemedim.' };
    const px = await priceOf(i.key);
    if (px == null) return { ok: false, reply: 'Şu an fiyatı alamadım, biraz sonra tekrar dene.' };
    const name = STOCK_NAMES[i.key] || i.key, dir = i.dir || (i.target > px ? 'up' : 'down');
    if (dir === 'up' ? px >= i.target : px <= i.target) return { ok: true, reply: `${name} şu an ${fmtTl(px)} lira, hedef zaten ${dir === 'up' ? 'geçilmiş' : 'altında'}. Alarm kurmadım.` };
    const keep = list.filter(a => !(a.key === i.key && a.dir === dir));      // aynı yöndeki eski alarm yenisiyle değişir
    keep.push({ id: Date.now(), t: Date.now(), key: i.key, name, target: i.target, dir });
    return writePrices(keep) ? { ok: true, reply: `${name} ${fmtTl(i.target)} liraya ${dir === 'up' ? 'çıkınca' : 'inince'} haber vereceğim. Şu an ${fmtTl(px)} lira${i.key === 'GOLD' ? ', yaklaşık' : ''}.` } : { ok: false, reply: 'Kaydedemedim.' };
  }
  if (i.act === 'look') {
    if (!pcOnline) return { ok: false, reply: 'Bilgisayar kapalı, ekrana bakamam.' };
    const key = await geminiKey();
    if (!key) return { ok: false, reply: 'Ekrana bakmak için yapay zekâ anahtarı gerekiyor.' };
    const cap = await agent('GET', '/screencap', null, 20000);
    if (!cap || !cap.ok || !cap.jpg) return { ok: false, reply: 'Ekran görüntüsünü alamadım.' };
    const r = await geminiGenerate(key, {
      systemInstruction: { parts: [{ text: 'Kullanıcının bilgisayar ekranının görüntüsü ve sorusu verilir. Soruya Türkçe, en fazla 3 kısa cümleyle cevap ver; cevap sesle okunacak: markdown, liste, emoji ve kod bloğu yok. Ekranda parola, kart numarası ya da kişisel kimlik bilgisi görürsen bunları okuma. Görüntüden anlayamazsan bunu söyle, uydurma.' }] },
      contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'image/jpeg', data: cap.jpg } }, { text: i.q || 'Ekranda ne var?' }] }] });
    if (r.status !== 200) return { ok: false, reply: r.status === 429 ? 'Yapay zekâ kotası doldu, biraz sonra dene.' : 'Ekrana bakarken yapay zekâya ulaşamadım.' };
    const parts = (((r.json.candidates || [])[0] || {}).content || {}).parts || [];
    const said = spoken(parts.filter(x => x.text).map(x => x.text).join(' '));
    return said ? { ok: true, reply: said } : { ok: false, reply: 'Ekrandan bir şey çıkaramadım.' };
  }
  if (i.act === 'clip') {
    if (!pcOnline) return { ok: false, reply: 'Bilgisayar kapalı, panoyu okuyamam.' };
    const r = await agent('GET', '/clipboard', null, 8000);
    const text = r && r.ok && typeof r.text === 'string' ? r.text.trim() : '';
    if (!text) return { ok: false, reply: 'Panoda metin yok.' };
    if (i.op === 'read') return { ok: true, reply: spoken(text) };
    const out = await aiPlain(i.op === 'translate'
      ? 'Verilen metni Türkçeye çevir; zaten Türkçeyse İngilizceye çevir. Yalnızca çeviriyi yaz, markdown ve açıklama yok.'
      : 'Verilen metni en fazla iki kısa Türkçe cümleyle özetle. Markdown ve liste yok.', text);
    return out ? { ok: true, reply: out } : { ok: false, reply: 'Yapay zekâya ulaşamadım.' };
  }
  if (i.act === 'schedule') {
    if (!Array.isArray(config.schedules)) config.schedules = [];
    const save = () => { try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), { mode: 0o600 }); return true; } catch { return false; } };
    if (i.op === 'clear') { config.schedules = []; return save() ? { ok: true, reply: 'Zamanlanmış rutinler silindi.' } : { ok: false, reply: 'Kaydedemedim.' }; }
    if (i.op === 'list') return { ok: true, reply: config.schedules.length ? 'Zamanlanmış rutinler: ' + config.schedules.map(e => `${e.at} ${e.say}`).join(', ') + '.' : 'Zamanlanmış rutin yok.' };
    if (config.schedules.length >= 10) return { ok: false, reply: 'En çok on zamanlanmış rutin olabilir.' };
    config.schedules.push({ at: i.at, say: i.say, days: i.days || [] });
    return save() ? { ok: true, reply: `Her ${i.days && i.days.length ? (i.days.length === 5 ? 'hafta içi ' : 'hafta sonu ') : 'gün '}saat ${i.at} ${i.say} rutini çalışacak.` } : { ok: false, reply: 'Kaydedemedim.' };
  }
  if (i.act === 'setcity') {
    const city = cleanItem(i.city);
    if (!city) return fail('Şehri anlayamadım.');
    config.city = city.replace(/(^| )\p{L}/gu, c => c.toLocaleUpperCase('tr'));
    try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), { mode: 0o600 }); } catch { return fail('Şehri kaydedemedim.'); }
    return { ok: true, reply: `Şehrin ${config.city} olarak kaydedildi.` };
  }
  if (i.act === 'calc') {
    const v = safeCalc(i.expr);
    return v === null ? fail('Hesaplayamadım.') : { ok: true, reply: `Sonuç ${trNum(v)}.` };
  }
  if (i.act === 'convert') {
    const v = convertUnits(Number(i.value), i.from, i.to);
    return v === null ? fail('Bu birimleri çeviremedim.') : { ok: true, reply: `${trNum(Number(i.value))} ${UNIT_SAY[trNorm(i.from)]} yaklaşık ${trNum(v)} ${UNIT_SAY[trNorm(i.to)]} eder.` };
  }
  if (i.act === 'list') {
    const L = readLists(), name = i.list === 'note' ? 'Notlar' : 'Alışveriş listesi';
    const save = () => writeLists(L) ? null : fail('Listeyi kaydedemedim.');
    if (i.op === 'add' && i.list === 'note') { L.note.push({ t: Date.now(), x: String(i.items[0] || '').slice(0, 200) }); return save() || { ok: true, reply: 'Not alındı.' }; }
    if (i.op === 'add') {
      const fresh = (i.items || []).map(cleanItem).filter(x => x && !L.shop.includes(x));
      L.shop.push(...fresh);
      return save() || { ok: true, reply: fresh.length ? `${fresh.join(', ')} listeye eklendi.` : 'Zaten listede.' };
    }
    if (i.op === 'remove') {
      const want = (i.items || []).map(cleanItem), gone = L.shop.filter(x => want.some(w => x.includes(w) || w.includes(x)));
      L.shop = L.shop.filter(x => !gone.includes(x));
      return gone.length ? (save() || { ok: true, reply: `${gone.join(', ')} listeden çıkarıldı.` }) : fail('Bunu listede bulamadım.');
    }
    if (i.op === 'clear') { if (i.list === 'note') L.note = []; else L.shop = []; return save() || { ok: true, reply: `${name} temizlendi.` }; }
    if (i.list === 'note') return { ok: true, reply: L.note.length ? 'Notların: ' + L.note.slice(-5).map((n, k) => `${k + 1}. ${n.x}`).join('. ') + '.' : 'Hiç notun yok.' };
    return { ok: true, reply: L.shop.length ? `Listede ${L.shop.length} ürün var: ${L.shop.join(', ')}.` : 'Alışveriş listen boş.' };
  }
  if (i.act === 'phone') {
    if (!i.phoneOk) return { ok: false, reply: 'Bunu telefondaki uygulamadan söylemelisin.' };
    if (i.cmd === 'timer_set') {
      const sec = Math.max(1, Math.min(43200, Math.round(Number(i.sec) || 0)));
      return { ok: true, reply: `${fmtDur(sec)} sonra haber vereceğim.`, phone: { cmd: 'timer_set', sec, label: String(i.label || '').slice(0, 60) } };
    }
    if (i.cmd === 'sleep_timer') {
      const sec = Math.max(1, Math.min(43200, Math.round(Number(i.sec) || 0)));
      return { ok: true, reply: `${fmtDur(sec)} sonra müziği durdurup ekranı kapatacağım.`, phone: { cmd: 'sleep_timer', sec } };
    }
    if (i.cmd === 'call' || i.cmd === 'sms' || i.cmd === 'wa') {
      const name = cleanName(i.name);
      if (!name) return { ok: false, reply: 'Kimi arayacağımı anlayamadım.' };
      if (EMERGENCY_RE.test(trNorm(name))) return { ok: false, reply: 'Acil numaraları sesle aramıyorum, lütfen kendin ara.' };
      return { ok: true, reply: i.cmd === 'call' ? 'Kişiye bakıyorum.' : 'Mesajı hazırlıyorum.', phone: { cmd: i.cmd, name, ...(i.cmd !== 'call' ? { text: cleanSms(i.text) } : {}) } };
    }
    if (i.cmd === 'calllog') return { ok: true, reply: 'Arama geçmişine bakıyorum.', phone: { cmd: 'calllog' } };
    if (i.cmd === 'notif_read') return { ok: true, reply: 'Bakıyorum.', phone: { cmd: 'notif_read', msgs: i.msgs === true } };
    if (i.cmd === 'notif_reply') return { ok: true, reply: 'Yanıtlıyorum.', phone: { cmd: 'notif_reply', text: cleanSms(i.text) } };
    if (i.cmd === 'calendar_add') {
      const hour = Math.max(0, Math.min(23, Math.round(Number(i.hour)))), min = Math.max(0, Math.min(59, Math.round(Number(i.min) || 0)));
      return { ok: true, reply: 'Takvime ekliyorum.', phone: { cmd: 'calendar_add', title: cleanLabel(i.title) || 'Etkinlik', hour, min, day: i.day === 'tomorrow' || i.day === 'today' ? i.day : '' } };
    }
    if (i.cmd === 'alarm_set') {
      const hour = Math.max(0, Math.min(23, Math.round(Number(i.hour)))), min = Math.max(0, Math.min(59, Math.round(Number(i.min) || 0)));
      return { ok: true, reply: cleanLabel(i.label) ? 'Hatırlatıcı kuruluyor.' : 'Alarm kuruluyor.', phone: { cmd: 'alarm_set', hour, min, day: i.day === 'tomorrow' || i.day === 'today' ? i.day : '', label: cleanLabel(i.label),
        ...(Array.isArray(i.rep) && i.rep.length ? { rep: [...new Set(i.rep.map(Number).filter(d => Number.isInteger(d) && d >= 0 && d <= 6))].slice(0, 7) } : {}) } };
    }
    if (i.cmd === 'calendar_today' || i.cmd === 'calendar_tomorrow') return { ok: true, reply: 'Takvime bakıyorum.', phone: { cmd: i.cmd } };
    if (i.cmd === 'alarm_cancel') return { ok: true, reply: 'Alarmlar iptal edildi.', phone: { cmd: 'alarm_cancel' } };
    if (i.cmd === 'alarm_list') return { ok: true, reply: 'Bakıyorum.', phone: { cmd: 'alarm_list' } };
    if (i.cmd === 'dnd_on' || i.cmd === 'dnd_off') return { ok: true, reply: i.cmd === 'dnd_on' ? 'Rahatsız etme modu açılıyor.' : 'Rahatsız etme modu kapanıyor.', phone: { cmd: i.cmd } };
    if (i.cmd === 'timer_cancel') return { ok: true, reply: 'Zamanlayıcılar iptal edildi.', phone: { cmd: 'timer_cancel' } };
    if (i.cmd === 'timer_left') return { ok: true, reply: 'Bakıyorum.', phone: { cmd: 'timer_left' } };
    if (i.cmd === 'battery') return { ok: true, reply: 'Bakıyorum.', phone: { cmd: 'battery' } };
    if (i.cmd === 'find_phone') return { ok: true, reply: 'Telefon çalıyor.', phone: { cmd: 'find_phone' } };
    if (i.cmd === 'voice_up' || i.cmd === 'voice_down') return { ok: true, reply: i.cmd === 'voice_up' ? 'Sesimi yükselttim.' : 'Sesimi kıstım.', phone: { cmd: i.cmd } };
    if (i.cmd === 'voice_set') { const lv = Math.max(10, Math.min(100, Math.round(Number(i.level) || 70))); return { ok: true, reply: `Sesim yüzde ${lv}.`, phone: { cmd: 'voice_set', level: lv } }; }
    if (['stopwatch_start', 'stopwatch_stop', 'stopwatch_read', 'now_playing'].includes(i.cmd)) return { ok: true, reply: 'Bakıyorum.', phone: { cmd: i.cmd } };
    const say = { screen_off: 'Ekran kapanıyor.', torch_on: 'Fener açıldı.', torch_off: 'Fener kapandı.', vol_up: 'Telefonun sesi artırıldı.', vol_down: 'Telefonun sesi kısıldı.', vol_set: i.level === 0 ? 'Telefon sessize alındı.' : `Telefonun sesi yüzde ${i.level}.` };
    return own(say, i.cmd) ? { ok: true, reply: say[i.cmd], phone: { cmd: i.cmd, level: i.level } } : { ok: false, reply: 'Anlayamadım.' };
  }
  if (i.act === 'bye') return { ok: true, reply: 'Rica ederim efendim.' };
  if (i.act === 'wrong') { const e = diagMarkBad(); return { ok: true, reply: e ? 'Haklısın, bunu not aldım: ' + e.text.slice(0, 50) + '. Düzeltilecek.' : 'Neyi yanlış yaptığımı bilemedim, son komutu söyler misin?' }; }
  if (i.act === 'help') return { ok: true, reply: 'Parlaklık, mavi ışık, ses, müzik, ekranlar, film ve oyun modu, uygulama açma ve kapatma, sistem bilgisi, site açma, saat, bilgisayar, robot ve Xbox için komut verebilirsin. Telefondaki uygulamadan telefonun ekranını kapatma, el feneri ve telefon sesi için de komut verebilirsin. Örneğin: film modunu aç.' };
  if (i.act === 'talk') return { ok: true, reply: talkReply(i.kind) };
  if (i.act === 'date' && i.what === 'week') {
    const d = trNow(), j1 = Date.UTC(d.getUTCFullYear(), 0, 1), doy = Math.floor((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - j1) / 864e5) + 1;
    const wd = (d.getUTCDay() + 6) % 7, wk = Math.floor((doy - wd + 9) / 7);      // ISO 8601 hafta numarası
    return { ok: true, reply: wk < 1 ? 'Geçen yılın son haftasındayız.' : `Yılın ${wk}. haftasındayız.` };
  }
  if (i.act === 'date' && i.what === 'holiday') {
    const h = nextHoliday(trNow(), i.bayram === true);
    return h ? { ok: true, reply: h.days === 0 ? `Bugün ${h.name}.` : h.days === 1 ? `${h.name} yarın.` : `${h.name} için ${h.days} gün var.` } : fail('Bu tarihleri takvimimde bulamadım.');
  }
  if (i.act === 'time' || i.act === 'date') {
    const d = trNow(), p = x => String(x).padStart(2, '0');
    return { ok: true, reply: i.act === 'time' ? `Saat ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}.`
      : `Bugün ${d.getUTCDate()} ${TR_MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${TR_DAYS[d.getUTCDay()]}.` };
  }
  if (i.act === 'xbox' && i.cmd === 'game') return xboxCloudGame(i.q);
  if (i.act === 'xbox' && (i.cmd === 'off' || i.cmd === 'on')) {
    const r = await xboxCloudPower(i.cmd === 'off' ? 'TurnOff' : 'WakeUp');
    if (i.tv && r && r.ok) r.reply = i.cmd === 'off' ? 'Televizyon Xbox ile birlikte kapanıyor.' : 'Xbox ile birlikte televizyon açılıyor.';
    return r;
  }
  if (i.act === 'xbox') {
    const cfg = xboxCfg();
    if (!cfg) return { ok: false, reply: 'Xbox ayarlanmamış.' };
    return { ok: true, reply: (await xboxProbe(cfg)) ? 'Xbox açık.' : 'Xbox kapalı ya da uykuda.' };
  }
  if (i.act === 'weather') return i.city ? weatherReport(i.city, i.day) : ({ ok: false, reply: 'Hangi şehir? "Şehrimi İstanbul yap" diyebilirsin.' });
  if (i.act === 'news') return newsReport(i.q);
  if (i.act === 'fx') return fxReport(i.code, i.amount);
  if (i.act === 'wiki') return wikiReport(i.q);
  if (i.act === 'overview') {                      // bilgisayar, robot ve Xbox için tek cümlelik özet
    const bits = [pcOnline ? 'Bilgisayar açık' : 'Bilgisayar kapalı'];
    const rc = robotCfg();
    if (rc) {
      try { const s = await robotStatus(rc); bits.push(`robot ${String(s.state).toLocaleLowerCase('tr')}${s.battery == null ? '' : ', pil yüzde ' + s.battery}${Number(s.fault) > 0 ? ', hata: ' + robotFaultText(Number(s.fault)) : ''}`); }
      catch { bits.push('robota ulaşılamıyor'); }
    }
    const xc = xboxCfg();
    if (xc) bits.push((await xboxProbe(xc)) ? 'Xbox açık' : 'Xbox kapalı ya da uykuda');
    return { ok: true, reply: bits.join(', ') + '.' };
  }
  if (i.act === 'robot') {
    const cfg = robotCfg();
    if (!cfg) return { ok: false, reply: 'Robot ayarlanmamış.' };
    try {
      if (i.cmd === 'care') {
        const s = await robotStatus(cfg);
        const bits = ROBOT_CARE.filter(([k]) => s[k] != null).map(([k, n]) => `${n} yüzde ${s[k]}`);
        return { ok: true, reply: bits.length ? bits.map((b, j) => j ? b[0].toLocaleLowerCase('tr') + b.slice(1) : b).join(', ') + ' ömrü kaldı.' + (ROBOT_CARE.some(([k]) => s[k] != null && s[k] <= 10) ? ' Değiştirme zamanı yaklaşmış.' : '') : 'Bakım bilgisini okuyamadım.' };
      }
      if (i.cmd === 'status') {
        const s = await robotStatus(cfg);
        return { ok: true, reply: robotLine(s) };
      }
      if (i.cmd === 'suction')
        return (await robotSet(cfg, 'suction', i.value)) ? { ok: true, reply: `Robot ${['sessiz', 'standart', 'orta', 'güçlü'][i.value]} modda.` } : { ok: false, reply: 'Robot ayarı kabul etmedi.' };
      if (i.cmd === 'dnd')
        return (await robotSet(cfg, 'dndOn', i.on)) ? { ok: true, reply: i.on ? 'Robotun rahatsız etme modu açıldı.' : 'Robotun rahatsız etme modu kapandı.' } : { ok: false, reply: 'Robot ayarı kabul etmedi.' };
      return (await robotAction(cfg, i.cmd)) ? { ok: true, reply: ROBOT_SAY[i.cmd] } : { ok: false, reply: 'Robot komutu kabul etmedi.' };
    } catch { return { ok: false, reply: 'Robota ulaşamadım.' }; }
  }
  if (i.act === 'pc') {
    if (i.cmd === 'status') return { ok: true, reply: pcOnline ? 'Bilgisayar açık.' : 'Bilgisayar kapalı.' };
    if (i.cmd === 'wake') {
      if (pcOnline) return { ok: true, reply: 'Bilgisayar zaten açık.' };
      return (await wake()) ? { ok: true, reply: 'Bilgisayarı uyandırıyorum.' } : { ok: false, reply: 'Uyandırma sinyali gönderilemedi.' };
    }
  }
  if (i.act === 'asktime') { timePending = { until: Date.now() + 30000, kind: i.kind }; return { ok: true, reply: i.kind === 'timer' ? 'Kaç dakika?' : i.kind === 'sleep' ? 'Kaç dakika sonra kapatayım?' : 'Saat kaçta? Örneğin: yarın sabah yedi buçukta.', follow: true }; }
  if (i.act === 'song') {
    // Ad verilen şarkı: "telefonda" denmişse ya da bilgisayar kapalıysa telefonun müzik uygulamasında, aksi hâlde bilgisayarda YouTube'un ilk sonucu
    if (i.where === 'phone' || (!pcOnline && i.where !== 'pc')) return { ok: true, reply: `${i.q} çalıyor.`, phone: { cmd: 'play_search', q: i.q } };
    i = { act: 'ytplay', q: i.q };
  }
  if (i.act === 'media' && i.phoneOk && !i.pc) return { ok: true, reply: 'Tamam.', phone: { cmd: 'media_' + i.cmd } };   // telefondaki çalan uygulama (Spotify vb.)
  if (!pcOnline) return { ok: false, reply: i.act === 'pc' && (i.cmd === 'shutdown' || i.cmd === 'cancel') ? 'Bilgisayar zaten kapalı.' : 'Bilgisayar kapalı. Bilgisayarı aç diyebilirsin.' };

  const cmd = async (name, b) => (await agent('POST', '/cmd/' + name, b || {})).ok === true;
  const fail = reply => ({ ok: false, reply });
  if (i.act === 'pc') {
    if (i.cmd === 'shutdown' || i.cmd === 'restart') {
      const word = i.cmd === 'shutdown' ? 'kapatılsın' : 'yeniden başlatılsın';
      if (!i.confirmed && config.confirmPower === true) {   // varsayılan: onay yok (hub.json -> "confirmPower": true ile açılır); kapatma 5 sn gecikmeli, "iptal et" ile durdurulur
        voicePending = { cmd: i.cmd, until: Date.now() + 20000 };
        return { ok: true, reply: `Bilgisayar ${word} mı? Evet de.`, follow: true };
      }
      if (!(await cmd(i.cmd))) return fail('Komut çalışmadı.');
      powerPending = { until: Date.now() + 9000 };
      // follow: telefon "Jarvis" beklemeden hemen dinler, "iptal" demek yeter
      return { ok: true, follow: true, reply: i.cmd === 'shutdown' ? 'Bilgisayar 7 saniye içinde kapanıyor. Vazgeçersen iptal de.' : 'Bilgisayar 7 saniye içinde yeniden başlıyor. Vazgeçersen iptal de.' };
    }
    if (i.cmd === 'cancel') { powerPending = null; return (await cmd('cancel')) ? { ok: true, reply: 'Kapatma iptal edildi.' } : fail('Komut çalışmadı.'); }
    return (await cmd(i.cmd)) ? { ok: true, reply: i.cmd === 'lock' ? 'Bilgisayar kilitlendi.' : 'Bilgisayar uykuya geçiyor.' } : fail('Komut çalışmadı.');
  }
  if (i.act === 'media') return (await cmd(i.cmd)) ? { ok: true, reply: 'Tamam.' } : fail('Komut çalışmadı.');
  if (i.act === 'window') {
    const say = { desktop: 'Masaüstü gösteriliyor.', screenshot: 'Ekran görüntüsü alındı.', maximize: 'Pencere büyütüldü.', minimize: 'Pencere küçültüldü.', snapleft: 'Pencere sola yaslandı.', snapright: 'Pencere sağa yaslandı.', nextmon: 'Pencere diğer monitöre taşındı.' };
    return own(say, i.cmd) && (await cmd(i.cmd)) ? { ok: true, reply: say[i.cmd] } : fail('Komut çalışmadı.');
  }
  if (i.act === 'appmiss') return fail(`${i.name} adlı bir uygulama bulamadım.`);
  if (i.act === 'app') {
    if (i.cmd === 'open') {
      const r = await agent('POST', '/app/open', { id: i.id }, 10000);
      return r && r.ok ? { ok: true, reply: `${i.name} açılıyor.` } : fail(`${i.name} açılamadı.`);
    }
    const r = await agent('POST', '/app/close', { name: i.name }, 15000);
    if (!r || !r.ok) return fail(`${i.name} kapatılamadı.`);
    return r.closed > 0 ? { ok: true, reply: `${i.name} kapatılıyor. Kaydedilmemiş iş varsa uygulama sorar.` } : { ok: true, reply: `${i.name} açık değil ya da açık penceresi yok.` };
  }
  if (i.act === 'sys') {
    const s = await agent('GET', '/sysinfo', null, 10000);
    if (!s || typeof s.cpu !== 'number') return fail('Sistem bilgisini alamadım.');
    const n = x => String(x).replace('.', ',');
    const disk = s.disks.map(d => `${d.drive} sürücüsünde ${n(d.freeGB)} gigabayt boş, yüzde ${d.usedPct} dolu`).join('. ');
    const up = s.uptimeH >= 1 ? `${n(s.uptimeH)} saattir` : `${Math.max(1, Math.round(s.uptimeH * 60))} dakikadır`;
    const parts = { disk: disk + '.', cpu: `İşlemci yüzde ${s.cpu} kullanımda.`, memory: `Bellek yüzde ${s.memUsedPct} dolu, ${n(s.memFreeGB)} gigabayt boş.`, uptime: `Bilgisayar ${up} açık.` };
    return { ok: true, reply: i.what === 'all' ? [parts.cpu, parts.memory, s.disks[0] ? `${s.disks[0].drive} sürücüsü yüzde ${s.disks[0].usedPct} dolu.` : '', parts.uptime].filter(Boolean).join(' ') : parts[i.what] };
  }
  if (i.act === 'open') return (await cmd('open', { url: i.url })) ? { ok: true, reply: i.say } : fail('Açılamadı.');
  if (i.act === 'ytplay') {
    const v = await ytFirstVideo(i.q);
    if (v.id) {
      if (!(await cmd('open', { url: 'https://www.youtube.com/watch?v=' + v.id }))) return fail('Açılamadı.');
      const name = (v.title || i.q).slice(0, 70);
      return { ok: true, reply: `${name} açılıyor.` };
    }
    // video bulunamadı ya da YouTube istek göndermemize izin vermedi: en azından arama sonuçlarını aç
    if (!(await cmd('open', { url: 'https://www.youtube.com/results?search_query=' + encodeURIComponent(i.q) }))) return fail('Açılamadı.');
    return { ok: true, reply: 'Videoyu doğrudan bulamadım, arama sonuçlarını açtım.' };
  }

  if (i.act === 'scene') {
    const s = SCENES[i.scene];
    const steps = [{ act: 'brightness', abs: s.brightness }, { act: 'blue', value: s.blue }];
    if (s.volume != null) steps.push({ act: 'volume', abs: s.volume });
    const rs = [];
    for (const st of steps) rs.push(await voiceRun(st));
    return rs.some(r => r.ok) ? { ok: true, reply: `${s.name} açık.` } : fail(rs[0].reply);
  }
  if (i.act === 'status') {
    if (i.what === 'volume') {
      const cur = await agent('GET', '/volume');
      return typeof cur.level === 'number' ? { ok: true, reply: `Ses yüzde ${cur.level}${cur.muted ? ', sessizde' : ''}.` } : fail('Ses seviyesini okuyamadım.');
    }
    const ms = ((await agent('GET', '/brightness')).monitors || []).filter(m => !m.off);
    return ms.length ? { ok: true, reply: ms.map(m => `${monName(m)} yüzde ${m.brightness}`).join(', ') + '.' } : fail('Açık monitör bulamadım.');
  }
  if (i.act === 'screens') {
    if (!i.mon) return (await cmd(i.on ? 'screenon' : 'screenoff')) ? { ok: true, reply: i.on ? 'Ekranlar açılıyor.' : 'Ekranlar kapandı.' } : fail('Komut çalışmadı.');
    const ms = pickMonitors((await agent('GET', '/brightness')).monitors || [], i.mon);
    if (!ms.length) return fail('Böyle bir monitör bulamadım.');
    let fine = true;
    for (const m of ms) fine = (await cmd('brightness', { index: m.index, value: i.on ? 1 : 0, kind: 'power' })) && fine;
    return fine ? { ok: true, reply: `${monName(ms[0])} ${i.on ? 'açılıyor' : 'kapandı'}.` } : fail('Monitör ayarlanamadı.');
  }
  if (i.act === 'volume') {
    if (i.mute != null) return (await cmd('volume', { mute: i.mute })) ? { ok: true, reply: i.mute ? 'Ses kapatıldı.' : 'Ses açıldı.' } : fail('Ses ayarlanamadı.');
    let v = i.abs;
    if (v == null) {
      const cur = await agent('GET', '/volume');
      if (typeof cur.level !== 'number') return fail('Ses seviyesini okuyamadım.');
      v = cur.level + i.delta;
    }
    v = clamp(v, 0, 100);
    return (await cmd('volume', { value: v })) ? { ok: true, reply: `Ses yüzde ${v}.` } : fail('Ses ayarlanamadı.');
  }
  if (i.act === 'brightness' || i.act === 'blue') {
    const blue = i.act === 'blue';
    const ms = pickMonitors(((await agent('GET', '/brightness')).monitors || []).filter(m => !m.off && !m.pending && (!blue || m.blue !== undefined)), i.mon);
    if (!ms.length) return fail(blue ? 'Mavi ışık filtresi olan monitör bulamadım.' : 'Açık monitör bulamadım.');
    let last = 0, fine = true;
    for (const m of ms) {
      const v = blue ? clamp(i.value, 0, 100) : clamp(i.abs != null ? i.abs : m.brightness + i.delta, m.soft ? 15 : 0, 100);
      fine = (await cmd('brightness', blue ? { index: m.index, value: v, kind: 'blue' } : { index: m.index, value: v })) && fine;
      last = v;
    }
    if (!fine) return fail('Monitör ayarlanamadı.');
    return { ok: true, reply: blue ? (last ? `Mavi ışık filtresi yüzde ${last}.` : 'Mavi ışık filtresi kapandı.') : `Parlaklık yüzde ${last}.` };
  }
  return fail('Bunu yapamıyorum.');
}

// --- Gemini: kurallar bir cümleyi anlamazsa devreye giren yedek beyin ---
// Anahtar bilgisayarda (~/.evim/gemini-key.txt) durur; robot/kamera ayarları gibi şifreli olarak telefona aktarılıp ~/.evim/gemini.json'a yazılır.
// Cümle Google'a yalnızca kurallar anlamayınca gider. Gemini'nin cevabı doğrudan çalıştırılmaz: yalnızca aşağıdaki izinli işlevler, doğrulanıp
// bilinen işlemlere çevrilir (kapatma onayı yine sunucuda istenir, Gemini onu atlayamaz).
const GEMINI_FILE = path.join(CONFIG_DIR, 'gemini.json');
// Google modelleri hızla eskitiyor ("no longer available to new users"): sırayla denenir, sonuncusu her zaman güncel takma addır.
const GEMINI_MODELS = ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite', 'gemini-flash-lite-latest'];
const GEMINI_TRY_MS = 4500;                                   // tek deneme için bekleme
const GEMINI_TOTAL_MS = 9000;                                 // bir istek için toplam bekleme üst sınırı (sesli asistanda daha uzunu çok yavaş)
const GEMINI_TRIES = 4;                                      // en çok kaç deneme (503 "yoğunluk" hataları hızlı döner, yeniden denemek işe yarar)
let geminiTried = 0;
const geminiHits = [];
const geminiMem = [];                                         // son konuşmalar: { t, user, model }

function geminiKeyNow() {
  try {
    const c = JSON.parse(fs.readFileSync(GEMINI_FILE, 'utf8').replace(/^﻿/, ''));
    return typeof c.key === 'string' && c.key.length >= 30 && /\d/.test(c.key) && !/BURAYA|YAPISTIR/i.test(c.key) ? c.key : null;
  } catch { return null; }
}
async function geminiKey() {
  let k = geminiKeyNow();
  if (!k && pcOnline && Date.now() - geminiTried > 60000) {   // yoksa bilgisayardan al (dakikada en fazla bir deneme)
    geminiTried = Date.now();
    try { await configSync('gemini', c => typeof c.key === 'string' && c.key.length >= 30 && /\d/.test(c.key)); } catch { /* bilgisayar kapalı ya da anahtar yok */ }
    k = geminiKeyNow();
  }
  return k;
}
const aiOn = () => config.ai !== false;

// --- NVIDIA (build.nvidia.com): ana beyin; hata verirse Gemini'ye geçilir ---
// OpenAI uyumlu uç. Anahtar bilgisayarda (~/.evim/nvidia-key.txt) durur, Gemini anahtarı gibi şifreli aktarılıp ~/.evim/nvidia.json'a yazılır.
// Aynı işlev listesi (GEMINI_TOOLS) kullanılır ve cevap aynı doğrulamadan (gemToIntents) geçer: model beyaz listenin dışında bir şey çalıştıramaz.
const NVIDIA_FILE = path.join(CONFIG_DIR, 'nvidia.json');
// Katalogdaki modellerin çoğu bu hesapta 404 ya da takılıyor (2026-10-29 taraması). Çalışanlar: mistral-large-4 (7/7 doğru, ~1,5 sn), nemotron-lightning (düşünme kapalıyken hızlı, ~0,6 sn ama bazen fonksiyon çağırmayı atlar), gpt-oss-20b.
// Sıra: hız için hafif model önce. EVREN yalnızca ses (TTS) için kullanılıyor.
const LLM_CHAIN = [
  { prov: 'nvidia', model: 'nvidia/nemotron-3.5-lightning-30b-a3b', ms: 6000 },
  { prov: 'nvidia', model: 'mistralai/mistral-large-4-1t-a52b', ms: 4000 },     // 7/7 doğru ama 1-9 sn dalgalanıyor
  { prov: 'nvidia', model: 'openai/gpt-oss-20b', ms: 6000 },
  // EVREN sohbet modelleri (qwen3.8-flash-next, gemma-4-31b…) küçük istemde 2,5-6 sn, bu uzun istem + 20 işlevle 9 sn'de bile cevap vermedi (2026-11-02): zincire EKLENMEDİ.
];
const KEEPALIVE = new https.Agent({ keepAlive: true, keepAliveMsecs: 30000, maxSockets: 8 });   // bağlantıyı açık tut: her istekte yeni TLS el sıkışması yok
const HEDGE_MS = 1300;                                          // ilk model bu sürede cevap vermezse sıradaki de başlar
const LLM_HOST = { nvidia: 'integrate.api.nvidia.com', evren: 'evren-llmapi.ssyz.org.tr' };
const evrenCool = { nvidia: 0, evren: 0 };
const NVIDIA_TRY_MS = 6000;
let nvidiaTried = 0, evrenTried = 0;
function nvidiaKeyNow() {
  try {
    const c = JSON.parse(fs.readFileSync(NVIDIA_FILE, 'utf8').replace(/^﻿/, ''));
    return typeof c.key === 'string' && /^nvapi-[\w-]{30,}$/.test(c.key) ? c.key : null;
  } catch { return null; }
}
async function nvidiaKey() {
  let k = nvidiaKeyNow();
  if (!k && pcOnline && Date.now() - nvidiaTried > 60000) {
    nvidiaTried = Date.now();
    try { await configSync('nvidia', c => typeof c.key === 'string' && /^nvapi-[\w-]{30,}$/.test(c.key)); } catch { /* bilgisayar kapalı ya da anahtar yok */ }
    k = nvidiaKeyNow();
  }
  return k;
}
// EVREN (evren.ssyz.org.tr): OpenAI uyumlu geçit. Anahtar bilgisayarda (~/.evim/evren-key.txt), şifreli aktarılıp ~/.evim/evren.json'a yazılır.
const EVREN_FILE = path.join(CONFIG_DIR, 'evren.json');
const EVREN_KEY_RE = /^evren_llm_[\w-]{20,}$/;
function evrenKeyNow() {
  try {
    const c = JSON.parse(fs.readFileSync(EVREN_FILE, 'utf8').replace(/^﻿/, ''));
    return typeof c.key === 'string' && EVREN_KEY_RE.test(c.key) ? c.key : null;
  } catch { return null; }
}
async function evrenKey() {
  let k = evrenKeyNow();
  if (!k && pcOnline && Date.now() - evrenTried > 60000) {
    evrenTried = Date.now();
    try { await configSync('evren', c => typeof c.key === 'string' && EVREN_KEY_RE.test(c.key)); } catch { /* bilgisayar kapalı ya da anahtar yok */ }
    k = evrenKeyNow();
  }
  return k;
}
function nvidiaPost(key, body, ms, host = LLM_HOST.nvidia, pth = '/v1/chat/completions', binary = false) {
  return new Promise(resolve => {
    const data = JSON.stringify(body);
    let done = false;
    const finish = v => { if (!done) { done = true; resolve(v); } };
    const req = https.request({ host, path: pth, method: 'POST', agent: KEEPALIVE,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), Authorization: 'Bearer ' + key } }, res => {
      let s = '', size = 0;
      const chunks = [];
      if (!binary) res.setEncoding('utf8');
      res.on('data', c => { if (binary) { chunks.push(c); size += c.length; if (size > 8e6) res.destroy(); } else { s += c; if (s.length > 2e6) res.destroy(); } });
      res.on('end', () => {
        if (binary) return finish({ status: res.statusCode, buf: Buffer.concat(chunks) });
        try { finish({ status: res.statusCode, json: JSON.parse(s) }); } catch { finish({ status: res.statusCode, json: null }); }
      });
      res.on('close', () => finish({ status: res.statusCode, json: null }));
    });
    req.setTimeout(ms, () => { req.destroy(); finish({ status: 0, json: null }); });
    req.on('error', () => finish({ status: 0, json: null }));
    req.end(data);
  });
}
const lowerTypes = o => Array.isArray(o) ? o.map(lowerTypes) : (o && typeof o === 'object') ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, k === 'type' && typeof v === 'string' ? v.toLowerCase() : lowerTypes(v)])) : o;
let nvTools = null;
const nvidiaTools = () => nvTools || (nvTools = GEMINI_TOOLS[0].functionDeclarations.map(f => ({ type: 'function', function: { name: f.name, description: f.description, parameters: lowerTypes(f.parameters) } })));
// Dönüş: { calls: [{name, args}], said } ya da (kota, anahtar, ağ hatası) null -> çağıran Gemini'ye geçer.
async function nvidiaGenerate(keys, sys, mem, text) {
  const messages = [{ role: 'system', content: sys }];
  for (const m of mem) messages.push({ role: 'user', content: m.user }, { role: 'assistant', content: m.model });
  messages.push({ role: 'user', content: text });
  const tools = nvidiaTools();
  // Tek bir modeli dener: geçerli cevap ({calls, said, model}) ya da null.
  const attempt = async ({ prov, model, ms }) => {
    const key = keys[prov];
    const think = /nemotron|qwen/.test(model) ? { chat_template_kwargs: { enable_thinking: false } } : {};
    const post = (body, t) => nvidiaPost(key, { model, ...body, ...think }, t, LLM_HOST[prov]);
    const r = await post({ messages, tools, tool_choice: 'auto', max_tokens: 160, temperature: 0.3 }, ms);   // düşünme açıkken token biter, cevap boş kalır ve 3-4 kat yavaşlar
    if (r.status === 401 || r.status === 403 || r.status === 429) { evrenCool[prov] = Date.now() + (r.status === 429 ? 60000 : 600000); return null; }   // bu sağlayıcıyı bir süre atla
    const msg = r.status === 200 && r.json && (r.json.choices || [])[0] && r.json.choices[0].message;
    if (!msg) { console.error('LLM', prov, model, 'cevap yok: HTTP', r.status, r.json && r.json.error ? String(r.json.error.message || '').slice(0, 80) : ''); return null; }
    const calls = [];
    for (const c of (msg.tool_calls || []).slice(0, 5)) {
      try { calls.push({ name: String(c.function.name), args: JSON.parse(c.function.arguments || '{}') }); } catch { /* bozuk argüman: atla */ }
    }
    let said = spoken(String(msg.content || ''));
    // Fonksiyon çağırmadan "kapatıyorum / ayarladım" demek yalan olur: bir kez hatırlatıp yeniden sor; yine yaparsa bu cevabı kullanma.
    // Fonksiyon çağırmaya ZORLAMA yok: "ışığı kapat" gibi desteklenmeyen bir istekte yanlış cihazı kapatırdı.
    const claims = t => /fonksiyon|\(.*\)\s*$/i.test(t) || trNorm(t).split(' ').some(w => /^(kapat|ac|ayarl|yap|baslat|yukselt|azalt|kis|sessize al|sorgul|arastir|getir|kontrol|bak)\w*(iyor\w*|ildi|ilir|ti|di|tim|dim|tum|dum|yorum)$/.test(w) || /^(kapat|acil|ayarlan|yapil|baslatil)\w*$/.test(w));   // model "(fonksiyonu çağır)" gibi iç notları cevaba yazabiliyor
    if (!calls.length && said && claims(said)) {
      const r2 = await post({ messages: [...messages, { role: 'assistant', content: said }, { role: 'user', content: '(Sistem notu: fonksiyon çağırmadın. Uygun fonksiyon varsa çağır; yoksa bu işi yapamadığını kısaca söyle, yapmış gibi konuşma.)' }],
        tools, tool_choice: 'auto', max_tokens: 200, temperature: 0.2 }, ms);
      const m2 = r2.status === 200 && r2.json && (r2.json.choices || [])[0] && r2.json.choices[0].message;
      for (const c of ((m2 && m2.tool_calls) || []).slice(0, 5)) {
        try { calls.push({ name: String(c.function.name), args: JSON.parse(c.function.arguments || '{}') }); } catch { /* atla */ }
      }
      said = spoken(String((m2 && m2.content) || ''));
      if (/sistem notu|fonksiyon çağır/i.test(said)) said = 'Bunu yapamıyorum.';     // model hatırlatma notunu cevaba karıştırdı
      if (!calls.length && (!said || claims(said))) return null;
    }
    if (!calls.length) said = said.split(/(?<=[.!?])\s+/).slice(0, 2).join(' ').slice(0, 240);   // sesle okunacak: uzun açıklamaları kes
    return calls.length || said ? { calls, said, model } : null;
  };
  const entries = LLM_CHAIN.filter(e => keys[e.prov] && Date.now() >= evrenCool[e.prov]);
  if (!entries.length) return null;
  // Yarış: ilk model HEDGE_MS içinde cevap vermezse sıradaki de aynı anda başlar; ilk geçerli cevap kazanır.
  // Takılan bir modeli beklemek yerine bir sonrakine geçmek en kötü bekleyişi 6 sn'den ~2 sn'ye indirir.
  return new Promise(resolve => {
    let started = 0, active = 0, finished = false, timer = null;
    const t0 = Date.now();
    const finish = v => { if (!finished) { finished = true; clearTimeout(timer); resolve(v); } };
    const launch = () => {
      clearTimeout(timer);
      if (finished) return;
      if (started >= entries.length || Date.now() - t0 > 4500) { if (active === 0) finish(null); return; }
      const e = entries[started++];
      active++;
      timer = setTimeout(launch, HEDGE_MS);
      attempt(e).then(r => { active--; if (r) finish(r); else launch(); }).catch(() => { active--; launch(); });
    };
    launch();
  });
}

function geminiPost(key, model, body, ms = GEMINI_TRY_MS) {
  return new Promise(resolve => {
    const data = JSON.stringify(body);
    let done = false;
    const finish = v => { if (!done) { done = true; resolve(v); } };
    const req = https.request({ agent: KEEPALIVE, host: 'generativelanguage.googleapis.com', path: `/v1beta/models/${model}:generateContent`, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'x-goog-api-key': key } }, res => {
      let s = '';
      res.setEncoding('utf8');
      res.on('data', c => { s += c; if (s.length > 2e6) res.destroy(); });
      res.on('end', () => { try { finish({ status: res.statusCode, json: JSON.parse(s) }); } catch { finish({ status: res.statusCode, json: null }); } });
      res.on('close', () => finish({ status: res.statusCode, json: null }));
    });
    req.setTimeout(ms, () => { req.destroy(); finish({ status: 0, json: null }); });
    req.on('error', () => finish({ status: 0, json: null }));
    req.end(data);
  });
}

// Yoğunluk (503), takılma ve sunucu hatalarında AYNI modeli yeniden dener (yavaş modellere geçmek ses asistanı için çok yavaş: 10-19 sn).
// Model kaldırıldıysa (404) listedeki sıradakine geçer. Kota (429) ve anahtar/istek hataları (400/401/403) hemen döner.
async function geminiGenerate(key, body) {
  let last = { status: 0, json: null }, mi = 0;
  const t0 = Date.now();
  for (let n = 0; n < GEMINI_TRIES && mi < GEMINI_MODELS.length; n++) {
    const left = GEMINI_TOTAL_MS - (Date.now() - t0);
    if (n > 0 && left < 1500) break;                           // toplam süre doldu: kullanıcıyı daha fazla bekletme
    const ms = Math.max(1500, Math.min(GEMINI_TRY_MS, left));
    const model = GEMINI_MODELS[mi];
    let r = await geminiPost(key, model, { ...body, generationConfig: { temperature: 0.3, thinkingConfig: { thinkingLevel: 'minimal' }, ...(body.generationConfig || {}) } }, ms);
    if (r.status === 400 && /thinking/i.test(JSON.stringify(r.json || ''))) r = await geminiPost(key, model, body, ms);   // bu model düşünme ayarını kabul etmedi
    if (r.status === 200) return r;
    last = r;
    if (r.status === 404) { mi++; n--; continue; }
    if (r.status === 400 || r.status === 401 || r.status === 403 || r.status === 429) return r;
    await new Promise(res => setTimeout(res, 300));
  }
  return last;
}

const GEMINI_TOOLS = [{ functionDeclarations: [
  { name: 'ekran_ayarla', description: 'Monitör parlaklığını ve/veya mavi ışık filtresini ayarlar.', parameters: { type: 'OBJECT', properties: {
    parlaklik: { type: 'NUMBER', description: 'Hedef parlaklık, 0-100' }, parlaklik_degisim: { type: 'NUMBER', description: 'Göreli değişim -100..100 (kısmak için negatif)' },
    mavi_isik: { type: 'NUMBER', description: 'Mavi ışık filtresi, 0 kapalı, 100 en yüksek' }, monitor: { type: 'STRING', enum: ['ana', 'yan', 'hepsi'] } } } },
  { name: 'ekran_gucu', description: 'Yalnızca bilgisayar MONİTÖRLERİNİ açar ya da kapatır (bilgisayar açık kalır). Oda ışığı, lamba ya da TV için KULLANMA.', parameters: { type: 'OBJECT', properties: {
    acik: { type: 'BOOLEAN' }, monitor: { type: 'STRING', enum: ['ana', 'yan', 'hepsi'] } }, required: ['acik'] } },
  { name: 'ses_ayarla', description: 'Bilgisayar sesi.', parameters: { type: 'OBJECT', properties: {
    seviye: { type: 'NUMBER', description: 'Hedef ses 0-100' }, degisim: { type: 'NUMBER', description: 'Göreli değişim, azaltmak için negatif' }, sessiz: { type: 'BOOLEAN', description: 'true sessize alır, false sesi açar' } } } },
  { name: 'muzik_kontrol', description: 'Çalan müzik/video. Varsayılan hedef TELEFON; kullanıcı bilgisayar/pc derse hedef=bilgisayar.', parameters: { type: 'OBJECT', properties: { komut: { type: 'STRING', enum: ['oynat_durdur', 'sonraki', 'onceki'] }, hedef: { type: 'STRING', enum: ['telefon', 'bilgisayar'] } }, required: ['komut'] } },
  { name: 'mod_ac', description: 'Hazır mod (parlaklık, mavi ışık ve ses birlikte).', parameters: { type: 'OBJECT', properties: { ad: { type: 'STRING', enum: ['film', 'oyun', 'calisma', 'gece', 'normal'] } }, required: ['ad'] } },
  { name: 'bilgisayar_kontrol', description: 'Bilgisayar gücü ve durumu. kapat ve yeniden_baslat için sunucu ayrıca onay ister.', parameters: { type: 'OBJECT', properties: {
    komut: { type: 'STRING', enum: ['ac', 'kilitle', 'uyut', 'kapat', 'yeniden_baslat', 'durum'] } }, required: ['komut'] } },
  { name: 'robot_kontrol', description: 'Robot süpürge.', parameters: { type: 'OBJECT', properties: {
    komut: { type: 'STRING', enum: ['baslat', 'durdur', 'sarj', 'bul', 'durum', 'rahatsiz_etme_ac', 'rahatsiz_etme_kapat'] },
    guc_modu: { type: 'STRING', enum: ['sessiz', 'standart', 'orta', 'guclu'], description: 'Emiş gücü modu (komut yerine)' } } } },
  { name: 'youtube_video_ac', description: "YouTube'da arayıp ilk videoyu bilgisayarda açar. Konuşma tanıma hatalarını düzelt (şarkıcı/şarkı adı).", parameters: { type: 'OBJECT', properties: { arama: { type: 'STRING' } }, required: ['arama'] } },
  { name: 'youtube_ara', description: "YouTube arama sonuçları sayfasını bilgisayarda açar.", parameters: { type: 'OBJECT', properties: { arama: { type: 'STRING' } }, required: ['arama'] } },
  { name: 'site_ac', description: 'Bir siteyi bilgisayarda açar.', parameters: { type: 'OBJECT', properties: { site: { type: 'STRING', enum: Object.keys(SITES) } }, required: ['site'] } },
  { name: 'uygulama_kontrol', description: 'Bilgisayarda bir uygulamayı açar ya da kapatır. "ad" sistem yönergesindeki uygulama listesinden biri olmalı (ör. "tarayıcı" için Google Chrome).', parameters: { type: 'OBJECT', properties: {
    komut: { type: 'STRING', enum: ['ac', 'kapat'] }, ad: { type: 'STRING', description: 'Uygulamanın tam adı, listedeki gibi' } }, required: ['komut', 'ad'] } },
  { name: 'sistem_bilgisi', description: 'Bilgisayarın disk doluluğu, işlemci, bellek ve açık kalma süresi.', parameters: { type: 'OBJECT', properties: {
    ne: { type: 'STRING', enum: ['disk', 'islemci', 'bellek', 'calisma_suresi', 'hepsi'] } }, required: ['ne'] } },
  { name: 'pencere_kontrol', description: 'Bilgisayarda masaüstünü göster, ekran görüntüsü al, öndeki pencereyi büyüt/küçült/sola-sağa yasla/diğer monitöre taşı.', parameters: { type: 'OBJECT', properties: {
    komut: { type: 'STRING', enum: ['masaustu', 'ekran_goruntusu', 'buyut', 'kucult', 'sola_yasla', 'saga_yasla', 'diger_monitore_tasi'] } }, required: ['komut'] } },
  { name: 'telefon_kontrol', description: 'Komutu söyleyen TELEFONUN kendisi (bilgisayar değil): ekranı kapatıp kilitler, el fenerini açar/kapatır, telefonun sesini ayarlar. Bilgisayar monitörü için ekran_gucu kullan.', parameters: { type: 'OBJECT', properties: {
    komut: { type: 'STRING', enum: ['ekran_kapat', 'fener_ac', 'fener_kapat', 'ses_artir', 'ses_azalt', 'ses_ayarla', 'zamanlayici_kur', 'zamanlayici_iptal', 'zamanlayici_kalan', 'pil_durumu', 'alarm_kur', 'alarm_iptal', 'alarm_liste', 'rahatsiz_etme_ac', 'rahatsiz_etme_kapat', 'takvim_bugun', 'takvim_yarin', 'takvime_ekle'] },
    baslik: { type: 'STRING', description: 'takvime_ekle: etkinlik adı, alarm_kur: hatırlatılacak şey (varsa)' }, tekrar: { type: 'STRING', enum: ['her_gun', 'hafta_ici', 'hafta_sonu'], description: 'alarm_kur: tekrarlayan alarm/hatırlatıcı' },
    saat: { type: 'NUMBER', description: 'alarm_kur: 24 saatlik saat, 0-23 (örn. akşam 8 = 20)' }, dakika: { type: 'NUMBER', description: 'alarm_kur: dakika 0-59' }, gun: { type: 'STRING', enum: ['bugun', 'yarin'], description: 'alarm_kur: söylenmediyse boş bırak' },
    seviye: { type: 'NUMBER', description: 'ses_ayarla için 0-100' }, saniye: { type: 'NUMBER', description: 'zamanlayici_kur: kaç saniye sonra (en çok 43200)' }, etiket: { type: 'STRING', description: 'zamanlayici_kur: hatırlatılacak şey (kısa, Türkçe), yoksa boş' } }, required: ['komut'] } },
  { name: 'kisi_ara', description: 'Telefon rehberindeki bir kişiyi arar (onayı telefon sorar). Acil numaraları (112 vb.) ARAMA.', parameters: { type: 'OBJECT', properties: {
    isim: { type: 'STRING', description: 'Kişinin adı ya da yakınlığı, ek almadan (ör. "anne", "ahmet yılmaz")' } }, required: ['isim'] } },
  { name: 'mesaj_gonder', description: 'Rehberdeki bir kişiye SMS gönderir (onayı telefon sorar). metin boşsa telefon "ne yazayım" diye sorar.', parameters: { type: 'OBJECT', properties: {
    isim: { type: 'STRING' }, metin: { type: 'STRING', description: 'Gönderilecek mesaj, kullanıcının söylediği gibi' } }, required: ['isim'] } },
  { name: 'arama_gecmisi', description: 'Son gelen, giden ve cevapsız aramaları okur.', parameters: { type: 'OBJECT', properties: {} } },
  { name: 'hafiza', description: 'Kullanıcı hakkındaki kalıcı bilgiler (ör. "vejetaryenim", "İzmir\'de oturuyorum"). ekle: öğren, sil: unut, listele: neler biliyorsun, temizle: hepsini unut.', parameters: { type: 'OBJECT', properties: {
    islem: { type: 'STRING', enum: ['ekle', 'sil', 'listele', 'temizle'] }, bilgi: { type: 'STRING', description: 'kısa bilgi (ekle/sil için)' } }, required: ['islem'] } },
  { name: 'pano', description: 'Bilgisayarın panosundaki (kopyalanan) metni okur, çevirir ya da özetler.', parameters: { type: 'OBJECT', properties: {
    islem: { type: 'STRING', enum: ['oku', 'cevir', 'ozetle'] } }, required: ['islem'] } },
  { name: 'liste_kontrol', description: 'Alışveriş listesi ve notlar. ogeler: eklenecek/çıkarılacak ürünler ya da not metni (not için tek öğe).', parameters: { type: 'OBJECT', properties: {
    liste: { type: 'STRING', enum: ['alisveris', 'not'] }, islem: { type: 'STRING', enum: ['ekle', 'cikar', 'oku', 'temizle'] }, ogeler: { type: 'ARRAY', items: { type: 'STRING' } } }, required: ['liste', 'islem'] } },
  { name: 'hesapla', description: 'Matematik işlemi. ifade yalnızca sayı, + - * / ^ ve parantez içermeli, örn. "12*5+3". Hesabı kendin yapma, bunu kullan.', parameters: { type: 'OBJECT', properties: {
    ifade: { type: 'STRING' } }, required: ['ifade'] } },
  { name: 'birim_cevir', description: 'Birim çevirme: kilometre, mil, metre, santimetre, inç, ayak, kilogram, gram, pound, litre, galon, celsius, fahrenheit.', parameters: { type: 'OBJECT', properties: {
    deger: { type: 'NUMBER' }, kaynak: { type: 'STRING' }, hedef: { type: 'STRING' } }, required: ['deger', 'kaynak', 'hedef'] } },
  { name: 'sehir_ayarla', description: 'Kullanıcının ev şehrini kaydeder (hava durumu ve günaydın için).', parameters: { type: 'OBJECT', properties: {
    sehir: { type: 'STRING' } }, required: ['sehir'] } },
  { name: 'xbox_durumu', description: 'Xbox açık mı?', parameters: { type: 'OBJECT', properties: {} } },
  { name: 'ev_durumu', description: 'Bilgisayar, robot ve Xbox için kısa genel durum özeti.', parameters: { type: 'OBJECT', properties: {} } },
  { name: 'saat_tarih', description: 'Saat ya da bugünün tarihi.', parameters: { type: 'OBJECT', properties: { ne: { type: 'STRING', enum: ['saat', 'tarih'] } }, required: ['ne'] } },
  { name: 'hava_durumu', description: 'Bir şehrin hava durumu (bugün, yarın ya da ertesi gün).', parameters: { type: 'OBJECT', properties: {
    sehir: { type: 'STRING', description: 'Şehir adı, Türkçe' }, gun: { type: 'STRING', enum: ['bugun', 'yarin', 'ertesi_gun'] } }, required: ['sehir'] } },
  { name: 'haber_ara', description: 'Güncel haberler ve spor sonuçları (maç skoru dahil). Konu verilmezse genel manşetler.', parameters: { type: 'OBJECT', properties: {
    konu: { type: 'STRING', description: 'Kısa arama ifadesi, örn. "ekonomi", "galatasaray maç sonucu"' } } } },
  { name: 'doviz_kuru', description: 'Merkez Bankası günlük döviz kuru (TL karşılığı).', parameters: { type: 'OBJECT', properties: {
    para: { type: 'STRING', enum: Object.keys(FX_NAMES) } }, required: ['para'] } },
  { name: 'bilgi_ara', description: 'Bir kişi, yer ya da kavram hakkında Vikipedi özeti. Basit genel bilgiyi kendin cevapla; ayrıntı ya da emin olmadığın şey için kullan.', parameters: { type: 'OBJECT', properties: {
    konu: { type: 'STRING' } }, required: ['konu'] } },
] }];

const isNum = v => typeof v === 'number' && Number.isFinite(v);
const pickOwn = (map, k) => (typeof k === 'string' && own(map, k)) ? map[k] : undefined;
const GEM_MON = { ana: 'main', yan: 'side' };
const GEM_PC = { ac: 'wake', kilitle: 'lock', uyut: 'sleep', kapat: 'shutdown', yeniden_baslat: 'restart', durum: 'status' };
const GEM_ROBOT = { baslat: 'start', durdur: 'pause', sarj: 'dock', bul: 'locate', durum: 'status' };
const GEM_MODE = { film: 'film', oyun: 'game', calisma: 'work', gece: 'night', normal: 'normal' };
const GEM_MEDIA = { oynat_durdur: 'playpause', sonraki: 'next', onceki: 'prev' };

// Gemini'nin işlev çağrısını sunucunun bildiği işlemlere çevirir; geçersiz/bilinmeyen her şey elenir. Hiçbir zaman `confirmed` üretmez.
function gemToIntents(name, a) {
  if (!a || typeof a !== 'object') a = {};
  const mon = pickOwn(GEM_MON, a.monitor) || null;
  switch (name) {
    case 'ekran_ayarla': {
      const o = [];
      if (isNum(a.parlaklik)) o.push({ act: 'brightness', abs: clamp(a.parlaklik, 0, 100), mon });
      else if (isNum(a.parlaklik_degisim)) o.push({ act: 'brightness', delta: clamp(a.parlaklik_degisim, -100, 100), mon });
      if (isNum(a.mavi_isik)) o.push({ act: 'blue', value: clamp(a.mavi_isik, 0, 100), mon });
      return o;
    }
    case 'ekran_gucu': return typeof a.acik === 'boolean' ? [{ act: 'screens', on: a.acik, mon }] : [];
    case 'ses_ayarla':
      if (typeof a.sessiz === 'boolean') return [{ act: 'volume', mute: a.sessiz }];
      if (isNum(a.seviye)) return [{ act: 'volume', abs: clamp(a.seviye, 0, 100) }];
      if (isNum(a.degisim)) return [{ act: 'volume', delta: clamp(a.degisim, -100, 100) }];
      return [];
    case 'muzik_kontrol': { const c = pickOwn(GEM_MEDIA, a.komut); return c ? [{ act: 'media', cmd: c, pc: a.hedef === 'bilgisayar' }] : []; }
    case 'mod_ac': { const s = pickOwn(GEM_MODE, a.ad); return s ? [{ act: 'scene', scene: s }] : []; }
    case 'bilgisayar_kontrol': { const c = pickOwn(GEM_PC, a.komut); return c ? [{ act: 'pc', cmd: c }] : []; }
    case 'robot_kontrol': {
      if (a.guc_modu !== undefined) { const v = pickOwn(SUCTION_WORDS, a.guc_modu); return v === undefined ? [] : [{ act: 'robot', cmd: 'suction', value: v }]; }
      if (a.komut === 'rahatsiz_etme_ac' || a.komut === 'rahatsiz_etme_kapat') return [{ act: 'robot', cmd: 'dnd', on: a.komut === 'rahatsiz_etme_ac' }];
      const c = pickOwn(GEM_ROBOT, a.komut); return c ? [{ act: 'robot', cmd: c }] : [];
    }
    case 'youtube_video_ac': return typeof a.arama === 'string' && a.arama.trim() ? [{ act: 'ytplay', q: a.arama.trim().slice(0, 100) }] : [];
    case 'youtube_ara': return typeof a.arama === 'string' && a.arama.trim()
      ? [{ act: 'open', url: 'https://www.youtube.com/results?search_query=' + encodeURIComponent(a.arama.trim().slice(0, 100)), say: "YouTube'da aranıyor." }] : [];
    case 'site_ac': return typeof a.site === 'string' && own(SITES, a.site) ? [{ act: 'open', url: SITES[a.site][1], say: SITES[a.site][0] + ' açılıyor.' }] : [];
    case 'hava_durumu': return typeof a.sehir === 'string' && a.sehir.trim() ? [{ act: 'weather', city: a.sehir.trim().slice(0, 60), day: ['bugun', 'yarin', 'ertesi_gun'].includes(a.gun) ? a.gun : 'bugun' }] : [];
    case 'haber_ara': return [{ act: 'news', q: typeof a.konu === 'string' ? a.konu.trim().slice(0, 80) : '' }];
    case 'doviz_kuru': return own(FX_NAMES, a.para) ? [{ act: 'fx', code: a.para }] : [];
    case 'bilgi_ara': return typeof a.konu === 'string' && a.konu.trim() ? [{ act: 'wiki', q: a.konu.trim().slice(0, 80) }] : [];
    case 'uygulama_kontrol': {                         // yalnızca bilgisayardan gelen izinli listedeki uygulamalar; Gemini kimlik/komut üretemez
      if (a.komut !== 'ac' && a.komut !== 'kapat') return [];
      const app = findAppByName(a.ad);
      return app ? [{ act: 'app', cmd: a.komut === 'ac' ? 'open' : 'close', id: app.id, name: app.name }] : [{ act: 'appmiss', name: String(a.ad || '').slice(0, 60) }];
    }
    case 'sistem_bilgisi': { const w = pickOwn({ disk: 'disk', islemci: 'cpu', bellek: 'memory', calisma_suresi: 'uptime', hepsi: 'all' }, a.ne); return w ? [{ act: 'sys', what: w }] : []; }
    case 'pencere_kontrol': { const c = pickOwn({ masaustu: 'desktop', ekran_goruntusu: 'screenshot', buyut: 'maximize', kucult: 'minimize', sola_yasla: 'snapleft', saga_yasla: 'snapright', diger_monitore_tasi: 'nextmon' }, a.komut); return c ? [{ act: 'window', cmd: c }] : []; }
    case 'telefon_kontrol': {
      if (a.komut === 'zamanlayici_kur') return isNum(a.saniye) && a.saniye > 0 ? [{ act: 'phone', cmd: 'timer_set', sec: clamp(a.saniye, 1, 43200), label: typeof a.etiket === 'string' ? a.etiket.replace(/[^\p{L}\p{N} ]/gu, '').slice(0, 60) : '' }] : [];
      if (a.komut === 'alarm_kur') return isNum(a.saat) && a.saat >= 0 && a.saat <= 23 ? [{ act: 'phone', cmd: 'alarm_set', hour: Math.round(a.saat), min: isNum(a.dakika) ? clamp(Math.round(a.dakika), 0, 59) : 0, day: a.gun === 'yarin' ? 'tomorrow' : a.gun === 'bugun' ? 'today' : '', label: cleanLabel(a.baslik),
        ...(own({ her_gun: 1, hafta_ici: 1, hafta_sonu: 1 }, a.tekrar) ? { rep: a.tekrar === 'hafta_ici' ? [1, 2, 3, 4, 5] : a.tekrar === 'hafta_sonu' ? [0, 6] : [0, 1, 2, 3, 4, 5, 6] } : {}) }] : [];
      if (a.komut === 'takvime_ekle') return isNum(a.saat) && a.saat >= 0 && a.saat <= 23 ? [{ act: 'phone', cmd: 'calendar_add', title: cleanLabel(a.baslik) || 'etkinlik', hour: Math.round(a.saat), min: isNum(a.dakika) ? clamp(Math.round(a.dakika), 0, 59) : 0, day: a.gun === 'yarin' ? 'tomorrow' : a.gun === 'bugun' ? 'today' : '' }] : [];
      if (a.komut === 'takvim_bugun') return [{ act: 'phone', cmd: 'calendar_today' }];
      if (a.komut === 'takvim_yarin') return [{ act: 'phone', cmd: 'calendar_tomorrow' }];
      if (a.komut === 'alarm_iptal') return [{ act: 'phone', cmd: 'alarm_cancel' }];
      if (a.komut === 'alarm_liste') return [{ act: 'phone', cmd: 'alarm_list' }];
      if (a.komut === 'rahatsiz_etme_ac') return [{ act: 'phone', cmd: 'dnd_on' }];
      if (a.komut === 'rahatsiz_etme_kapat') return [{ act: 'phone', cmd: 'dnd_off' }];
      if (a.komut === 'zamanlayici_iptal') return [{ act: 'phone', cmd: 'timer_cancel' }];
      if (a.komut === 'zamanlayici_kalan') return [{ act: 'phone', cmd: 'timer_left' }];
      if (a.komut === 'pil_durumu') return [{ act: 'phone', cmd: 'battery' }];
      const c = pickOwn({ ekran_kapat: 'screen_off', fener_ac: 'torch_on', fener_kapat: 'torch_off', ses_artir: 'vol_up', ses_azalt: 'vol_down', ses_ayarla: 'vol_set' }, a.komut);
      return c ? [{ act: 'phone', cmd: c, level: isNum(a.seviye) ? clamp(a.seviye, 0, 100) : 50 }] : [];
    }
    case 'kisi_ara': { const n = typeof a.isim === 'string' ? cleanName(a.isim) : ''; return n ? [{ act: 'phone', cmd: 'call', name: n }] : []; }
    case 'mesaj_gonder': { const n = typeof a.isim === 'string' ? cleanName(a.isim) : ''; return n ? [{ act: 'phone', cmd: 'sms', name: n, text: cleanSms(a.metin) }] : []; }
    case 'arama_gecmisi': return [{ act: 'phone', cmd: 'calllog' }];
    case 'hafiza': {
      const op = pickOwn({ ekle: 'add', sil: 'remove', listele: 'list', temizle: 'clear' }, a.islem), text = typeof a.bilgi === 'string' ? cleanFact(a.bilgi) : '';
      return op && ((op === 'add' || op === 'remove') ? text : true) ? [{ act: 'memory', op, text }] : [];
    }
    case 'pano': { const op = pickOwn({ oku: 'read', cevir: 'translate', ozetle: 'summarize' }, a.islem); return op ? [{ act: 'clip', op }] : []; }
    case 'liste_kontrol': {
      const op = pickOwn({ ekle: 'add', cikar: 'remove', oku: 'read', temizle: 'clear' }, a.islem), list = a.liste === 'not' ? 'note' : a.liste === 'alisveris' ? 'shop' : null;
      if (!op || !list) return [];
      const items = Array.isArray(a.ogeler) ? a.ogeler.filter(x => typeof x === 'string').map(x => x.slice(0, 200)).slice(0, 10) : [];
      return (op === 'add' || op === 'remove') && !items.length ? [] : [{ act: 'list', op, list, items }];
    }
    case 'hesapla': return typeof a.ifade === 'string' && safeCalc(a.ifade) !== null ? [{ act: 'calc', expr: a.ifade.replace(/\s+/g, '').slice(0, 80) }] : [];
    case 'birim_cevir': return isNum(a.deger) && typeof a.kaynak === 'string' && typeof a.hedef === 'string' && convertUnits(a.deger, a.kaynak, a.hedef) !== null ? [{ act: 'convert', value: a.deger, from: trNorm(a.kaynak), to: trNorm(a.hedef) }] : [];
    case 'sehir_ayarla': return typeof a.sehir === 'string' && cleanItem(a.sehir) ? [{ act: 'setcity', city: a.sehir.slice(0, 40) }] : [];
    case 'xbox_durumu': return [{ act: 'xbox' }];
    case 'ev_durumu': return [{ act: 'overview' }];
    case 'saat_tarih': return [{ act: a.ne === 'tarih' ? 'date' : 'time' }];
    default: return [];
  }
}

// Sesle okunacak metin: biçimlendirmeyi temizle, kısa tut.
const spoken = s => String(s || '').replace(/[*_`#>\[\]]/g, '').replace(/\s+/g, ' ').trim().slice(0, 450);
const textOf = j => (((j && j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || []).filter(p => p.text).map(p => p.text).join(' '));

// Güncel bilgi kaynakları (hepsi ücretsiz ve anahtarsız): hava Open-Meteo, haber Google Haberler RSS, kur TCMB, bilgi Vikipedi.
// Gemini'nin kendi Google arama aracı ücretsiz API katmanında kapalı (429), bu yüzden bu kaynaklar ayrı işlevler olarak sunulur.
const WMO = { 0: 'açık', 1: 'çoğunlukla açık', 2: 'parçalı bulutlu', 3: 'kapalı', 45: 'sisli', 48: 'sisli', 51: 'çiseleyen yağmurlu', 53: 'çiseleyen yağmurlu', 55: 'çiseleyen yağmurlu',
  56: 'dondurucu çisenti', 57: 'dondurucu çisenti', 61: 'hafif yağmurlu', 63: 'yağmurlu', 65: 'şiddetli yağmurlu', 66: 'dondurucu yağmurlu', 67: 'dondurucu yağmurlu',
  71: 'hafif karlı', 73: 'karlı', 75: 'yoğun karlı', 77: 'kar taneli', 80: 'sağanaklı', 81: 'sağanaklı', 82: 'şiddetli sağanaklı', 85: 'kar sağanaklı', 86: 'kar sağanaklı',
  95: 'gök gürültülü fırtınalı', 96: 'dolu yağışlı fırtınalı', 99: 'dolu yağışlı fırtınalı' };
// https ile düz metin al (200 değilse ya da hata/zaman aşımında null).
function httpsText(host, pathname, ms = 6000) {
  return new Promise(resolve => {
    let done = false;
    const finish = v => { if (!done) { done = true; resolve(v); } };
    const req = https.get({ host, path: pathname, timeout: ms, headers: { 'Accept-Encoding': 'identity', 'Accept-Language': 'tr-TR,tr;q=0.9',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36 ControllerHome/1.0' } }, res => {
      if (res.statusCode !== 200) { res.resume(); return finish(null); }
      let s = '';
      res.setEncoding('utf8');
      res.on('data', c => { s += c; if (s.length > 2e6) res.destroy(); });
      res.on('end', () => finish(s));
      res.on('close', () => finish(null));
    });
    req.on('timeout', () => { req.destroy(); finish(null); });
    req.on('error', () => finish(null));
  });
}
const getJson = async (host, pathname) => { try { return JSON.parse(await httpsText(host, pathname)); } catch { return null; } };
const xmlText = s => String(s).replace(/<!\[CDATA\[|\]\]>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));

// Haberler: Google Haberler RSS. Konu yoksa manşetler. Başlıklar doğrudan okunur (maç skorları gibi bilgiler başlıkta gelir), Gemini'ye ikinci kez gidilmez.
async function newsReport(q) {
  const body = await httpsText('news.google.com', q ? `/rss/search?q=${encodeURIComponent(q)}&hl=tr&gl=TR&ceid=TR:tr` : '/rss?hl=tr&gl=TR&ceid=TR:tr', 7000);
  if (!body) return { ok: false, reply: 'Haberlere ulaşamadım.' };
  const titles = [], seen = new Set();
  for (const m of body.matchAll(/<item>[\s\S]*?<title>([\s\S]*?)<\/title>/g)) {
    // "Başlık | Kategori - Kaynak": en uzun parçayı al, sondaki " - Kaynak"ı ve "SON DAKİKA" önekini at
    const parts = xmlText(m[1]).split(' | ').map(p => p.replace(/\s+-\s+[^-]*$/, '').replace(/^(SON DAKİKA|Son dakika)\s*[.:…-]*\s*/, '').replace(/\s*\((?:VİDEO|FOTO|FOTOĞRAF)[^)]*\)/gi, '').trim());
    let t = parts.sort((a, b) => b.length - a.length)[0];
    if (!t) continue;
    if (t.length > 110) t = t.slice(0, 110).replace(/\s+\S*$/, '');             // çok uzun (arama motoru için yazılmış) başlıkları sözcük sınırında kes
    const key = t.toLowerCase().split(/\s+/).slice(0, 3).join(' ');             // aynı olayın tekrarlayan başlıklarını ele
    if (seen.has(key)) continue;
    seen.add(key); titles.push(/[.!?]$/.test(t) ? t : t + '.');
    if (titles.length === 3) break;
  }
  if (!titles.length) return { ok: false, reply: q ? `${q} ile ilgili haber bulamadım.` : 'Haber bulamadım.' };
  const head = !q ? 'Son haberler' : q.split(' ').length <= 2 ? q.charAt(0).toUpperCase() + q.slice(1) + ' haberleri' : 'Haberler';
  return { ok: true, reply: `${head}. ${titles.join(' ')}` };
}

// Döviz: TCMB günlük kur dosyası (resmî, anahtarsız). Sunucu yavaş olabildiği için (9 sn ölçüldü) arka planda çekilip saklanır.
const TR_MONTHS_CAP = TR_MONTHS.map(m => m.charAt(0).toUpperCase() + m.slice(1));
let fx = { at: 0, date: '', rates: {} };
async function fxRefresh(ms = 12000) {
  const x = await httpsText('www.tcmb.gov.tr', '/kurlar/today.xml', ms);
  if (!x) return false;
  const rates = {};
  for (const m of x.matchAll(/<Currency[^>]*CurrencyCode="(\w+)"[\s\S]*?<ForexBuying>([\d.]*)<\/ForexBuying>\s*<ForexSelling>([\d.]*)<\/ForexSelling>/g))
    if (m[3]) rates[m[1]] = Number(m[3]);
  const date = (x.match(/<Tarih_Date[^>]*\sTarih="([^"]+)"/) || [])[1] || '';
  if (!Object.keys(rates).length) return false;
  fx = { at: Date.now(), date, rates };
  return true;
}
setInterval(fxRefresh, 30 * 60 * 1000).unref();
fxRefresh();
async function fxReport(code, amount = 1) {
  if (!own(FX_NAMES, code)) code = 'USD';
  if (!fx.at || Date.now() - fx.at > 6 * 3600e3) await fxRefresh(8000);      // saklı kur yoksa ya da çok eskiyse bir kez dene
  const rate = fx.rates[code];
  if (!rate) return { ok: false, reply: 'Kur bilgisine ulaşamadım.' };
  const [d, mo] = fx.date.split('.');
  const when = d && TR_MONTHS_CAP[Number(mo) - 1] ? `${Number(d)} ${TR_MONTHS_CAP[Number(mo) - 1]}` : 'son';
  const n = Math.max(1, Math.min(1e7, Number(amount) || 1));
  return { ok: true, reply: `${n} ${FX_NAMES[code]} ${trNum(rate * n)} lira (Merkez Bankası, ${when} kuru).` };
}

// Bilgi: Vikipedi özeti (ilk iki cümle).
async function wikiReport(q) {
  const s = await getJson('tr.wikipedia.org', '/w/api.php?action=query&list=search&format=json&srlimit=1&srsearch=' + encodeURIComponent(q));
  const title = s && s.query && s.query.search && s.query.search[0] && s.query.search[0].title;
  if (!title) return { ok: false, reply: s ? `${q} hakkında bilgi bulamadım.` : 'Vikipedi\'ye ulaşamadım.' };
  const w = await getJson('tr.wikipedia.org', '/api/rest_v1/page/summary/' + encodeURIComponent(title.replace(/ /g, '_')));
  const extract = String((w && w.extract) || '').replace(/\s*\([^)]*\)/g, '').trim();      // doğum tarihi gibi parantezleri sesle okumayalım
  if (!extract) return { ok: false, reply: `${q} hakkında bilgi bulamadım.` };
  const sentences = extract.split(/(?<=[.!?])\s+/);                                        // ilk cümle, sığarsa ikincisi de
  let out = sentences[0];
  if (sentences[1] && (out + ' ' + sentences[1]).length <= 320) out += ' ' + sentences[1];
  return { ok: true, reply: out.slice(0, 360) };
}
async function weatherReport(city, day) {
  const g = await getJson('geocoding-api.open-meteo.com', '/v1/search?count=1&language=tr&format=json&name=' + encodeURIComponent(city));
  const place = g && g.results && g.results[0];
  if (!place) return { ok: false, reply: g ? `${city} şehrini bulamadım.` : 'Hava durumu servisine ulaşamadım.' };
  const w = await getJson('api.open-meteo.com', `/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}&timezone=Europe%2FIstanbul&forecast_days=3` +
    '&current=temperature_2m,weather_code&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max');
  if (!w || !w.daily) return { ok: false, reply: 'Hava durumu servisine ulaşamadım.' };
  const k = day === 'yarin' ? 1 : day === 'ertesi_gun' ? 2 : 0, d = w.daily;
  const desc = WMO[d.weather_code[k]] || 'değişken', rain = d.precipitation_probability_max[k];
  const label = ['bugün', 'yarın', 'ertesi gün'][k];
  const now = k === 0 && w.current ? ` Şu an ${Math.round(w.current.temperature_2m)} derece.` : '';
  return { ok: true, reply: `${place.name} için ${label} ${desc}, en düşük ${Math.round(d.temperature_2m_min[k])}, en yüksek ${Math.round(d.temperature_2m_max[k])} derece.` +
    (rain >= 40 ? ` Yağış ihtimali yüzde ${rain}.` : '') + now };
}

// Sayıyı/saati yapay zekâdan daha güvenilir ayrıştıran kesin kurallar (alarm, zamanlayıcı, hesap, birim, liste, şehir): bunlar doğrudan çalışır.
// Yapay zekâ "yediye alarm" için 6 diyebiliyor, "marketten süt… listeye yaz"da cümlenin hepsini listeye yazabiliyor; uzun liste cümlesi yapay zekâda kalır.
function skipAi(intents, text) {
  if (intents.some(i => i.weak)) return false;
  const words = trNorm(text).split(' ').length;
  return intents.length > 0 && intents.every(i => ['calc', 'convert', 'setcity', 'talk', 'date', 'time', 'place', 'price', 'song', 'wrong'].includes(i.act)
    || (i.act === 'list' && (i.op !== 'add' || words <= 6))
    || (i.act === 'phone' && /^(alarm_|timer_|dnd_|sleep_|stopwatch_|find_|now_|voice_)/.test(i.cmd) && (i.cmd !== 'alarm_set' || words <= 9)));
}
// Hızlı yol: en çok 10 kelimelik, kuralın net (zayıf olmayan) tanıdığı, "bir de / onu / aynısı" gibi bağlam sözcüğü içermeyen komut yapay zekâya sorulmadan anında çalışır
// ("sesi aç", "film modunu aç", "ekranı kapat"). Yapay zekâ yarım ila birkaç saniye alıyor; bu komutlarda gereksiz. config.fastPath=false ile kapatılır.
function fastRule(intents, text) {
  if (config.fastPath === false || !intents.length || intents.some(i => i.weak)) return false;
  const t = trNorm(text);
  return t.split(' ').length <= 10 && !/\b(bir de|onu|bunu|sunu|aynisi|ayni|tekrar|daha|yine)\b/.test(t);
}
// Öğrenilmiş komutlar: yapay zekâ bir cümleyi cihaz işlemine çevirdiyse (örn. "odam çok parlak" -> parlaklık azalt) işlem listesi saklanır;
// aynı cümle bir daha söylenince yapay zekâya gitmeden anında (ve internetsiz) çalışır. Yalnızca basit cihaz işlemleri öğrenilir.
const LEARNED_FILE = path.join(CONFIG_DIR, 'learned.json');
const LEARN_ACTS = new Set(['brightness', 'blue', 'volume', 'media', 'screens', 'scene', 'app', 'open', 'window', 'robot', 'xbox', 'phone']);
let learned = {};
try { learned = JSON.parse(fs.readFileSync(LEARNED_FILE, 'utf8')); } catch { learned = {}; }
if (!learned || typeof learned !== 'object' || Array.isArray(learned)) learned = {};
let learnedTimer = null;
function learnedSave() {
  clearTimeout(learnedTimer);
  learnedTimer = setTimeout(() => { try { fs.writeFileSync(LEARNED_FILE, JSON.stringify(learned), { mode: 0o600 }); } catch { /* disk yazılamadı: bellekte kalır */ } }, 2000);
}
const learnKey = text => trNorm(text);
function learnedGet(text) {
  const e = own(learned, learnKey(text)) ? learned[learnKey(text)] : null;
  if (!e || !Array.isArray(e.i) || !e.i.length) return null;
  e.n = (e.n || 0) + 1; e.t = Date.now(); learnedSave();
  return e.i;
}
function learnedPut(text, g) {
  if (!g || !g.ok || (g.via !== 'nvidia' && g.via !== 'gemini') || !Array.isArray(g.intents) || !g.intents.length) return;
  const key = learnKey(text), words = key.split(' ').length;
  if (words < 2 || words > 8 || /\b(bir de|onu|bunu|sunu|aynisi|ayni|tekrar|daha|yine)\b/.test(key)) return;       // bağlama bağlı cümleler öğrenilmez
  if (!g.intents.every(i => LEARN_ACTS.has(i.act) && !i.confirmed && !(i.act === 'phone' && /^(alarm_|timer_|notif_)/.test(i.cmd)))) return;
  learned[key] = { i: JSON.parse(JSON.stringify(g.intents.map(i => { const c = { ...i }; delete c.phoneOk; return c; }))), n: 0, t: Date.now() };
  const keys = Object.keys(learned);
  if (keys.length > 300) for (const k of keys.sort((a, b) => (learned[a].t || 0) - (learned[b].t || 0)).slice(0, keys.length - 300)) delete learned[k];
  learnedSave();
}
// İşlem listesini sırayla çalıştırır, birleşik cevabı döndürür (kural yolundakiyle aynı biçim).
async function execIntents(intents, phoneOk) {
  const replies = [], phone = []; let ok = true, follow = false;
  for (const it of intents) { if (it.act === 'phone' || it.act === 'media') it.phoneOk = phoneOk; const r = await voiceRun(it); replies.push(r.reply); ok = ok && r.ok; follow = !!r.follow; if (r.phone) phone.push(r.phone); }
  return { ok, reply: replies.join(' '), follow, intent: intents[0], intents, via: 'ogrenilmis', ...(phone.length ? { phone } : {}) };
}

// Günlük yedek: listeler, notlar, öğrenilmiş komutlar ve ayarlar (son 7 gün). Telefon belleği bozulursa geri alınır.
function backupTick() {
  try {
    const day = new Date().toISOString().slice(0, 10), dir = path.join(CONFIG_DIR, 'backups', day);
    fs.mkdirSync(dir, { recursive: true });
    for (const f of ['lists.json', 'learned.json', 'hub.json', 'gemini.json', 'nvidia.json', 'evren.json', 'robot.json', 'camera.json', 'xbox.json', 'xboxms.json']) { try { fs.copyFileSync(path.join(CONFIG_DIR, f), path.join(dir, f)); } catch { /* dosya yok */ } }
    const all = fs.readdirSync(path.join(CONFIG_DIR, 'backups')).sort();
    for (const old of all.slice(0, Math.max(0, all.length - 7))) fs.rmSync(path.join(CONFIG_DIR, 'backups', old), { recursive: true, force: true });
  } catch { /* yedek alınamadıysa sorun değil */ }
}

// Rutin adımları (hub.json -> "routines": { "leaving": ["screens_off", "media_pause", "pc_lock"] }). Adımlar sabit bir listeden seçilir.
function routineStep(st) {
  const m = String(st).match(/^(scene|volume|brightness)_(\w+)$/);
  if (m && m[1] === 'scene' && own(SCENES, m[2])) return { act: 'scene', scene: m[2] };
  if (m && m[1] !== 'scene' && /^\d{1,3}$/.test(m[2])) return { act: m[1], abs: Math.min(100, Number(m[2])) };
  return { screens_off: { act: 'screens', on: false, mon: null }, screens_on: { act: 'screens', on: true, mon: null }, media_pause: { act: 'media', cmd: 'playpause' },
    robot_start: { act: 'robot', cmd: 'start' }, robot_dock: { act: 'robot', cmd: 'dock' }, robot_pause: { act: 'robot', cmd: 'pause' }, pc_lock: { act: 'pc', cmd: 'lock' }, pc_sleep: { act: 'pc', cmd: 'sleep' } }[st] || null;
}
const ROUTINE_GREET = { morning: 'Günaydın efendim.', night: 'İyi geceler efendim.', leaving: 'İyi günler efendim.', arriving: 'Hoş geldiniz efendim.', study: 'İyi çalışmalar efendim.', play: 'İyi eğlenceler efendim.' };

function aiRemember(user, model) {
  const now = Date.now();
  while (geminiMem.length && now - geminiMem[0].t > 300000) geminiMem.shift();
  geminiMem.push({ t: now, user: String(user).slice(0, 200), model: String(model).slice(0, 300) });
  while (geminiMem.length > 12) geminiMem.shift();
}

// Kurallar anlamadıysa: cümleyi Gemini'ye sor. Dönüş: sunucunun /api/voice cevabı ya da (anahtar yoksa) null.
async function geminiVoice(text, phoneOk = false) {
  const key = await geminiKey(), nvKey = await nvidiaKey(), evKey = await evrenKey();
  if (!key && !nvKey && !evKey) return null;
  const now = Date.now();
  while (geminiHits.length && now - geminiHits[0] > 60000) geminiHits.shift();
  if (geminiHits.length >= 20) return { ok: false, reply: 'Çok hızlı istek geldi, biraz bekle.' };
  geminiHits.push(now);
  while (geminiMem.length && now - geminiMem[0].t > 300000) geminiMem.shift();   // 5 dakikadan eski konuşmayı unut

  const d = trNow(), p = x => String(x).padStart(2, '0');
  const sys = 'Sen evdeki "Controller" sesli asistanısın. Kullanıcı Türkçe konuşur; cümleler konuşma tanımadan geldiği için hatalı olabilir (özel adları ve şarkı adlarını düzelt). ' +
    'Bir cihaz işi isteniyorsa ilgili fonksiyonu çağır, birden çok iş varsa hepsini çağır, ayrıca konuşma. Hava için hava_durumu, haber ve spor sonuçları için haber_ara, döviz için doviz_kuru, ayrıntılı bilgi için bilgi_ara çağır. Bunların dışında internete erişimin yok: güncel bir şeyi bilmiyorsan uydurma, bilmediğini söyle.' +
    'Bir işi yaptığını ("kapatıyorum", "ayarladım" gibi) yalnızca ilgili fonksiyonu çağırdıysan söyle; fonksiyon çağırmadan işlem yapmış gibi konuşma ve cihaz değerlerini (parlaklık, ses, durum) asla uydurma. ' +
    'Alarm saatini 24 saatlik düzene çevirip alarm_kur ile kur ("akşam 8" = 20). Alışveriş listesi ve notlar için liste_kontrol, hesap için hesapla, birim çevirme için birim_cevir kullan; sayıyı kendin hesaplama. ' +
    'Önceki cümleye gönderme yapan kısa isteklerde ("bir de ana ekran", "onu da") önceki isteği aynı fonksiyonla tekrarla. ' +
    'Genel bilgi, hesap, çeviri ve sohbet sorularına doğrudan cevap ver. Cevaplar sesle okunacak: en fazla 2 kısa Türkçe cümle, markdown, liste ve emoji yok. ' +
    'Bağlı olmayan cihazları (oda ışığı, TV gibi) yönetemediğini dürüstçe söyle. Bilgisayarı sesle kapatmak için bilgisayar_kontrol kullan, onayı sistem ister. ' +
    `Şu an saat ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}, ${TR_DAYS[d.getUTCDay()]}. Bilgisayar ${pcOnline ? 'açık' : 'kapalı'}.` +
    (readMem().length ? ` Kullanıcı hakkında bilinenler (cevaplarında doğal biçimde kullan, tekrarlama): ${readMem().map(f => f.x).join('; ').slice(0, 600)}.` : '') +
    (readPlaces().length ? ` Kullanıcının söylediği eşya yerleri (nerede diye sorarsa kullan): ${readPlaces().slice(-12).map(p => `${p.item} ${p.where} ${PLACE_VERBS[p.verb]}`).join('; ').slice(0, 500)}.` : '') +
    (config.city ? ` Kullanıcının ev şehri ${config.city}: şehir söylenmeyen hava sorularında bunu kullan.` : '') +
    (appsCache.list.length ? ` Bilgisayardaki açılabilir uygulamalar (uygulama_kontrol için "ad" bunlardan biri olmalı): ${appsCache.list.map(a => a.name).slice(0, 90).join(', ')}.` : '');
  let calls, said, via = 'nvidia';
  const nv = (nvKey || evKey) ? await nvidiaGenerate({ nvidia: nvKey, evren: evKey }, sys, geminiMem.slice(-8), text) : null;
  if (nv) { calls = nv.calls; said = nv.said; }
  else {
    via = 'gemini';
    if (!key) return { ok: false, reply: 'Şu an yapay zekâya ulaşamadım.' };
    const contents = [];
    for (const m of geminiMem.slice(-8)) contents.push({ role: 'user', parts: [{ text: m.user }] }, { role: 'model', parts: [{ text: m.model }] });
    contents.push({ role: 'user', parts: [{ text }] });

    const r = await geminiGenerate(key, { systemInstruction: { parts: [{ text: sys }] }, contents, tools: GEMINI_TOOLS });
    if (r.status !== 200) {
      const reply = r.status === 401 || r.status === 403 ? 'Yapay zekâ anahtarı geçersiz.' : r.status === 429 ? 'Yapay zekâ kotası doldu, biraz sonra dene.' : 'Şu an yapay zekâya ulaşamadım.';
      return { ok: false, reply };
    }
    const parts = (((r.json.candidates || [])[0] || {}).content || {}).parts || [];
    calls = parts.filter(x => x.functionCall).map(x => x.functionCall).slice(0, 5);
    said = spoken(parts.filter(x => x.text).map(x => x.text).join(' '));
  }

  // Hava durumu işlevi çağrılmadan hava cümlesi (derece, yağmur…) uydurmadır: at.
  if (!calls.length && said && /\d+\s*(°|derece)|\byagmur|\bgunesli|\bbulutlu|\bkarli/.test(trNorm(said))) said = 'Bu bilgiyi şu an alamıyorum.';
  // Cihaz değeri sorulmuş ama hiçbir işlev çağrılmadan yüzdeli/sayılı cevap geldiyse model uydurmuştur ("bilgisayarın şarjı %95"): at.
  if (!calls.length && said && /(%\s*\d|yüzde \d|\d+\s*(derece|gb|gigabayt))/i.test(said) && /\b(sarj\w*|pil\w*|batarya\w*|parlak\w*|ses\w*|sicaklik\w*|disk\w*|bellek\w*|isl[ae]mci\w*)\b/.test(trNorm(text))) said = 'Bu bilgiyi alamıyorum.';
  // Oda ışığı/lamba istenmişse ekran işlevleri çağrılamaz: model "ışığı kapat"ı monitörleri kapatmaya çevirebiliyor.
  if (/\b(isi[kg]\w*|lamba\w*|avize\w*|led)\b/.test(trNorm(text)) && !/\b(ekran\w*|monitor\w*|mavi|parlak\w*)\b/.test(trNorm(text))) {
    const n0 = calls.length;
    calls = calls.filter(c => c.name !== 'ekran_gucu' && c.name !== 'ekran_ayarla');
    if (n0 && !calls.length) said = 'Oda ışığını henüz yönetemiyorum.';
  }
  const intents = [];
  for (const c of calls) intents.push(...gemToIntents(c.name, c.args));
  const replies = [], phone = []; let ok = true, follow = false;
  for (const it of intents) { if (it.act === 'phone' || it.act === 'media') it.phoneOk =phoneOk; const x = await voiceRun(it); replies.push(x.reply); ok = ok && x.ok; follow = !!x.follow; if (x.phone) phone.push(x.phone); }
  if (!replies.length) { replies.push(said || 'Anlayamadım.'); ok = !!said; }
  const reply = spoken(replies.join(' '));
  if (ok) geminiMem.push({ t: now, user: text.slice(0, 200), model: reply.slice(0, 300) });
  return { ok, reply, follow, intent: intents[0], intents, via, ...(phone.length ? { phone } : {}) };
}

// --- Jarvis: üslup ("Emredersiniz efendim") ve ses (Gemini TTS, Algenib) ---
// Ses filmdeki Jarvis'in kaydı ya da taklidi değil; hazır sesler (Edge, Piper, Gemini), sakin/resmî bir üslupla. Üretilen konuşma diskte saklanır:
// aynı cümle bir daha üretilmez ve anında çalar. Hiçbir motor üretemezse (bilgisayar kapalı, internet yok, kota) istemci telefonun kendi sesine döner.
const personaOn = () => config.persona === true;      // "Emredersiniz efendim" üslubu varsayılan kapalı (hızlı, kısa cevap); Ayarlar'dan açılır
const CONTROL_ACTS = new Set(['schedule', 'list', 'setcity', 'phone', 'brightness', 'blue', 'volume', 'media', 'screens', 'scene', 'robot', 'open', 'ytplay', 'pc', 'app', 'window']);

// Üslup önekleri sabit: aynı cümle hep aynı metin olsun ki ses önbelleğe ve çevrimdışı ses paketine (warmPhrases) uysun.
const PFX = { err: 'Üzgünüm efendim. ', ask: 'Efendim. ', info: 'Buyurun efendim. ', ctl: 'Emredersiniz efendim. ' };
// Cevaba sabit (önbelleğe uygun) bir üslup öneki ekler. Gemini'nin serbest sohbet cevaplarına dokunmaz.
function jarvis(r) {
  if (!personaOn() || !r || typeof r.reply !== 'string' || !r.reply) return r;
  const acts = (r.intents || []).map(i => i.act);
  let prefix = '';
  if (acts.includes('bye') || acts.includes('routine')) return r;
  if (!r.ok) prefix = PFX.err;
  else if (r.follow) prefix = PFX.ask;
  else if (acts.length) {
    const info = acts.some(a => !CONTROL_ACTS.has(a)) || (acts.length === 1 && r.intents[0].act === 'pc' && r.intents[0].cmd === 'status');
    prefix = info ? PFX.info : PFX.ctl;
  }
  // "Emredersiniz efendim. Tamam." gibi art arda iki onay: ikincisi gereksiz (ve ayrı üretilince başka motorun sesiyle gelebiliyordu); yalnızca önek kalır.
  r.reply = prefix && /^(tamam|oldu|peki|hazır|yapıldı)\.?$/i.test(r.reply.trim()) ? prefix.trim() : prefix + r.reply;
  return r;
}

const TTS_DIR = path.join(CONFIG_DIR, 'tts');
// Ses tarzları: her motor için ses adı (+ Gemini için konuşma yönergesi). Filmdeki Jarvis'in sesi/taklidi değil; hazır sesler.
const VOICE_STYLES = {
  jarvis: { evren: 'emre', edge: 'tr-TR-AhmetNeural', gemini: 'Algenib', prompt: 'Şu cümleyi sakin, tok, kibar ve hafif resmî bir üslupla, zarif bir yapay zekâ uşağı gibi, Türkçe söyle: ' },
  friday: { evren: 'ece', edge: 'tr-TR-EmelNeural', gemini: 'Kore', prompt: 'Şu cümleyi sıcak, kendinden emin, kibar ve zeki bir kadın yapay zekâ asistanı gibi, doğal bir tonla, Türkçe söyle: ' },
};
const ttsStyle = () => own(VOICE_STYLES, config.voiceStyle) ? config.voiceStyle : 'jarvis';
// Motorlar: "auto" = Edge sinir sesi (ücretsiz, internet) -> Piper (ücretsiz, çevrimdışı), ikisi de bilgisayarda (ajan) üretilir.
// "gemini" = Gemini TTS (Google; ücretsiz katmanda günde ~10 yeni cümle). Hepsi başarısızsa istemci telefonun kendi sesine döner.
const ttsEngineSetting = () => config.ttsEngine === 'gemini' ? 'gemini' : 'auto';
const ttsChain = () => ttsEngineSetting() === 'gemini' ? ['gemini'] : ['evren', 'edge', 'piper'];   // EVREN anahtarı yoksa/ulaşılamazsa anında atlanır
const jarvisVoiceOn = () => config.jarvisVoice !== false;
const TTS_MODELS = ['gemini-2.5-flash-preview-tts', 'gemini-2.5-pro-preview-tts'];
const TTS_VER = 'v2';                        // biçim ya da ses değişirse artır: eski önbellek geçersiz olur
const TTS_KEEP = 400;                        // diskte en çok bu kadar cümle
let ttsCoolUntil = 0, ttsWrites = 0;         // Gemini kota beklemesi
const ttsDown = {};                          // bozuk motor: ne zamana kadar atlanır
const ttsInflight = new Map();
const ttsHits = [];
const voiceHits = [];

const ttsVoiceId = (engine, style) => engine === 'evren' ? 'evren24:' + VOICE_STYLES[style].evren : engine === 'edge' ? 'edge:' + VOICE_STYLES[style].edge : engine === 'piper' ? 'piper:dfki' : 'gemini:' + VOICE_STYLES[style].gemini;
const EVREN_WARM_DIR = path.join(CONFIG_DIR, 'tts-evren');      // sık cümlelerin EVREN sesi: temizlenmez, anında çalar
const WARM_DIR = path.join(CONFIG_DIR, 'tts-warm');       // çevrimdışı ses paketi (Piper): temizlenmez, bilgisayar kapalıyken de çalar
const ttsFile = (text, id, dir = TTS_DIR) => path.join(dir, sha256(Buffer.from(TTS_VER + '|' + id + '|' + text)).slice(0, 24) + '.wav');
// Bir motorun önbelleği (Piper için hazır ses paketi de dahil). Yoksa null.
function readCache(text, engine, style) {
  const id = ttsVoiceId(engine, style);
  try { return fs.readFileSync(ttsFile(text, id)); } catch { /* önbellekte yok */ }
  if (engine === 'evren') { try { return fs.readFileSync(ttsFile(text, id, EVREN_WARM_DIR)); } catch { /* ısıtma klasöründe yok */ } }
  if (engine === 'piper') { try { return fs.readFileSync(ttsFile(text, id, WARM_DIR)); } catch { /* pakette yok */ } }
  return null;
}
function ttsPrune() {
  try {
    const files = fs.readdirSync(TTS_DIR).filter(f => f.endsWith('.wav')).map(f => ({ f, t: fs.statSync(path.join(TTS_DIR, f)).mtimeMs })).sort((a, b) => b.t - a.t);
    for (const x of files.slice(TTS_KEEP)) fs.unlinkSync(path.join(TTS_DIR, x.f));
  } catch { /* önbellek temizliği başarısızsa sorun değil */ }
}
function wavFromPcm(pcm, rate = 24000) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}
const isWav = b => Buffer.isBuffer(b) && b.length > 4000 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WAVE';

// Bilgisayardaki ajan üretir (Edge ya da Piper). Bilgisayar kapalıysa ya da motor bozuksa null; bozuk motor bir süre atlanır (her cümlede bekletme).
// 48 kHz mono 16 bit WAV'ı komşu örneklerin ortalamasıyla 24 kHz'e indirir (konuşma için yeterli; önbellek ve telefona aktarım yarıya iner).
function downsample48to24(wav) {
  try {
    if (wav.readUInt32LE(24) !== 48000 || wav.readUInt16LE(22) !== 1 || wav.readUInt16LE(34) !== 16 || wav.toString('ascii', 36, 40) !== 'data') return wav;
    const n = Math.floor((wav.length - 44) / 4), out = Buffer.alloc(n * 2);
    for (let k = 0; k < n; k++) out.writeInt16LE((wav.readInt16LE(44 + k * 4) + wav.readInt16LE(46 + k * 4)) >> 1, k * 2);
    return wavFromPcm(out, 24000);
  } catch { return wav; }
}
// EVREN voxcpm2 (Türkçe, 48 kHz): telefondaki hub internetten doğrudan üretir, bilgisayarın açık olması gerekmez. Ücretsiz dönem 1 Aralık 2026'ya kadar.
async function ttsEvren(text, style) {
  if (Date.now() < (ttsDown.evren || 0)) return null;
  const key = await evrenKey();
  if (!key) return null;
  const r = await nvidiaPost(key, { model: 'voxcpm2', input: text, voice: VOICE_STYLES[style].evren, response_format: 'wav' }, 6000, LLM_HOST.evren, '/v1/audio/speech', true);
  if (r.status === 200 && isWav(r.buf)) return downsample48to24(r.buf);
  // Kısa aralıklarla EVREN ↔ yedek motor arasında gidip gelmek sesi cümle cümle değiştiriyordu: arıza bir süre boyunca kalıcı sayılır
  ttsDown.evren = Date.now() + (r.status === 401 || r.status === 403 ? 600000 : r.status === 429 ? 90000 : r.status === 0 ? 120000 : 60000);
  console.error('TTS evren üretemedi: HTTP', r.status, '- bir süre atlanacak');
  return null;
}

async function ttsLocal(engine, text, style) {
  if (!pcOnline || Date.now() < (ttsDown[engine] || 0)) return null;
  const r = await agent('POST', '/tts', { engine, text, voice: VOICE_STYLES[style].edge }, 30000);
  const wav = r && r.ok && r.wav ? Buffer.from(r.wav, 'base64') : null;
  if (isWav(wav)) return wav;
  ttsDown[engine] = Date.now() + (engine === 'edge' ? 60000 : 30000);
  console.error('TTS', engine, 'üretemedi:', (r && r.error) || 'bilinmeyen', '- bir süre atlanacak');
  return null;
}

async function ttsGemini(text, style) {
  if (Date.now() < ttsCoolUntil) return null;
  const key = await geminiKey();
  if (!key) return null;
  for (const model of TTS_MODELS) {
    const r = await geminiPost(key, model, { contents: [{ parts: [{ text: VOICE_STYLES[style].prompt + text }] }],
      generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: VOICE_STYLES[style].gemini } } } } }, 9000);
    if (r.status === 200) {
      const part = (((r.json.candidates || [])[0] || {}).content || {}).parts;
      const inline = (part || []).find(x => x.inlineData);
      const pcm = inline ? Buffer.from(inline.inlineData.data, 'base64') : null;
      if (!pcm || pcm.length < 4000) { ttsCoolUntil = Date.now() + 3000; return null; }
      return wavFromPcm(pcm, 24000);
    }
    if (r.status === 404) continue;                                      // model kaldırılmış: sıradakini dene
    if (r.status === 429) {                                              // kota: Google'ın söylediği süre kadar (günlük kotada saatler) bekle
      const m = JSON.stringify(r.json || '').match(/"retryDelay":\s*"(\d+)s"/);
      const quota = (JSON.stringify(r.json || '').match(/"quotaId":\s*"([\w-]+)"/) || [])[1] || '';
      ttsCoolUntil = Date.now() + Math.min(Math.max(m ? Number(m[1]) : 60, 3), 6 * 3600) * 1000;
      console.error('TTS kotası doldu:', quota, '-', Math.round((ttsCoolUntil - Date.now()) / 1000), 'sn sonra yeniden denenecek');
    } else { ttsCoolUntil = Date.now() + 3000; console.error('TTS hatası: HTTP', r.status); }
    return null;
  }
  return null;
}

// Cümlenin sesi (tam bir WAV: 16 bit mono) ya da null (hiçbir motor üretemedi: istemci telefonun sesine dönsün).
// Rakamları Türkçe okunuşa çevirir: ses motorları "15:56"yı İngilizce ("fifteen fifty six") okuyabiliyor. Önbellek anahtarı da çevrilmiş metin olur.
const WORD_ONES = ['sıfır', 'bir', 'iki', 'üç', 'dört', 'beş', 'altı', 'yedi', 'sekiz', 'dokuz'], WORD_TENS = ['', 'on', 'yirmi', 'otuz', 'kırk', 'elli', 'altmış', 'yetmiş', 'seksen', 'doksan'];
function numWords(n) {
  if (n === 0) return WORD_ONES[0];
  const grp = (x) => { const h = Math.floor(x / 100), t = Math.floor(x % 100 / 10), o = x % 10; return [h ? (h > 1 ? WORD_ONES[h] + ' ' : '') + 'yüz' : '', WORD_TENS[t], o ? WORD_ONES[o] : ''].filter(Boolean).join(' '); };
  const units = [[1e9, 'milyar'], [1e6, 'milyon'], [1e3, 'bin']], out = [];
  for (const [v, name] of units) { const q = Math.floor(n / v); if (q) { out.push((q === 1 && v === 1e3 ? '' : grp(q) + ' ') + name); n %= v; } }
  if (n) out.push(grp(n));
  return out.join(' ').replace(/\s+/g, ' ').trim();
}
function trSpeak(s) {
  return String(s)
    .replace(/\b([01]?\d|2[0-3]):([0-5]\d)\b/g, (m, h, mi) => numWords(+h) + (+mi === 0 ? '' : (mi[0] === '0' ? ' sıfır ' : ' ') + numWords(+mi)))
    .replace(/%\s*(\d+)/g, (m, d) => 'yüzde ' + d).replace(/(\d+)\s*%/g, (m, d) => 'yüzde ' + d)
    .replace(/\b\d{1,3}(?:\.\d{3})+\b/g, m => m.replace(/\./g, ''))
    .replace(/\b(\d{1,9}),(\d{1,2})\b/g, (m, a, b) => numWords(+a) + ' virgül ' + (b[0] === '0' ? 'sıfır ' : '') + numWords(+b))
    .replace(/\b\d{1,9}\b/g, m => numWords(+m));
}
function ttsAudio(text) {
  text = trSpeak(text);
  // EVREN bozukken (yavaş/kota/hata) önbellekteki EVREN sesi de atlanır: art arda gelen cümleler aynı yedek motordan çıksın, ses karışmasın.
  const style = ttsStyle(), chain = ttsChain().filter(e => !(e === 'evren' && Date.now() < (ttsDown.evren || 0))), ik = chain.join() + '|' + style + '|' + text;
  const first = readCache(text, chain[0], style);                         // hızlı yol: tercih edilen motorun önbelleği
  if (first) return Promise.resolve(first);
  if (ttsInflight.has(ik)) return ttsInflight.get(ik);                    // aynı cümle için tek istek
  const p = (async () => {
    // Her motor sırayla: önce kendi önbelleği, yoksa üret. Edge çalışırken Piper paketi onun önüne geçmez (ses tutarlı kalsın);
    // bilgisayar kapalıysa ya da Edge bozuksa Piper paketi/önbelleği çalar.
    for (const engine of chain) {
      let wav = readCache(text, engine, style);
      if (!wav) {
        wav = engine === 'gemini' ? await ttsGemini(text, style) : engine === 'evren' ? await ttsEvren(text, style) : await ttsLocal(engine, text, style);
        if (wav) { try { fs.mkdirSync(TTS_DIR, { recursive: true }); fs.writeFileSync(ttsFile(text, ttsVoiceId(engine, style)), wav); if (++ttsWrites % 25 === 0) ttsPrune(); } catch { /* disk yazılamadı: yine de çal */ } }
      }
      if (wav) return wav;
    }
    return null;
  })().finally(() => ttsInflight.delete(ik));
  ttsInflight.set(ik, p);
  return p;
}
// Cevap istemciye giderken sesi arka planda hazırlat: istemci istediğinde bekleyen/hazır istekle birleşir.
function ttsPrefetch(text) {
  if (!jarvisVoiceOn() || !text || text.length > 240) return;
  if (ttsEngineSetting() === 'gemini' && Date.now() < ttsCoolUntil) return;          // Gemini kotası doluyken boşuna deneme
  ttsAudio(text).catch(() => {});
}
// Cevabı son haline getirir (üslup + ses ön hazırlığı).
// "Emredersiniz efendim. Parlaklık yüzde 40." -> ['Emredersiniz efendim.', 'Parlaklık yüzde 40.']. Telefon önce hazır (önbellekteki) üslup önekini anında çalar,
// asıl cümle bu sırada üretilir: işlem bitince sessiz beklemek yerine hemen "Emredersiniz efendim" duyulur.
function splitPfx(text) {
  for (const p of Object.values(PFX)) if (text.startsWith(p) && text.length > p.length + 1) return [p.trim(), text.slice(p.length).trim()];
  return null;
}
function finishVoice(r) {
  if (r && (r.intents || []).some(i => i.act === 'bye')) { r.end = true; r.follow = false; }   // sohbet modunu kapatır
  jarvis(r);
  if (r && typeof r.reply === 'string' && !personaOn()) r.reply = r.reply.replace(/[,\s]+efendim(?=[.,!?]|\s|$)/gi, '').replace(/^\s*efendim[.,!?]?\s+/i, '').trim();   // üslup kapalıyken "Günaydın efendim." gibi sabit cümleler de sade olsun
  if (r && r.reply) {
    const parts = personaOn() ? splitPfx(r.reply) : null;
    if (parts) { r.parts = parts; parts.forEach(ttsPrefetch); } else ttsPrefetch(r.reply);
    ttsPrefetch(r.reply);        // tarayıcı arayüzü cümleyi bütün olarak ister
  }
  return r;
}

// --- Çevrimdışı ses paketi ---
// En sık duyulan cevapların tam metni (üslup öneki dahil). Bilgisayar açıkken Piper'la (yerel, internete hiç istek gitmez) üretilip telefonda
// saklanır; bilgisayar kapalıyken ya da Edge bozukken erkek sesiyle buradan çalar. Cevap metinleri voiceRun içinde: orada bir cümle değişirse buraya da yansıt.
function warmPhrases() {
  const c = s => PFX.ctl + s, i = s => PFX.info + s, e = s => PFX.err + s;
  const L = [];
  for (let v = 0; v <= 100; v++) L.push(c(`Parlaklık yüzde ${v}.`), c(`Ses yüzde ${v}.`));
  for (let v = 1; v <= 100; v++) L.push(c(`Mavi ışık filtresi yüzde ${v}.`));
  L.push(c('Zamanlayıcılar iptal edildi.'), c('Bakıyorum.'), 'Günaydın efendim.', 'İyi geceler efendim.');
  L.push(c('Ekran kapanıyor.'), c('Fener açıldı.'), c('Fener kapandı.'), c('Telefonun sesi artırıldı.'), c('Telefonun sesi kısıldı.'));
  L.push(c('Mavi ışık filtresi kapandı.'), c('Ses kapatıldı.'), c('Ses açıldı.'), c('Tamam.'));
  for (const s of ['Ekranlar açılıyor.', 'Ekranlar kapandı.', 'Ana monitör açılıyor.', 'Ana monitör kapandı.', 'Yan monitör açılıyor.', 'Yan monitör kapandı.']) L.push(c(s));
  for (const s of Object.values(SCENES)) L.push(c(`${s.name} açık.`));
  for (const s of ['Bilgisayar kilitlendi.', 'Bilgisayar uykuya geçiyor.', 'Bilgisayarı uyandırıyorum.', 'Bilgisayar zaten açık.', 'Kapatma iptal edildi.',
    'Bilgisayar 7 saniye içinde kapanıyor. Vazgeçersen iptal de.', 'Bilgisayar 7 saniye içinde yeniden başlıyor. Vazgeçersen iptal de.', 'Masaüstü gösteriliyor.', 'Ekran görüntüsü alındı.']) L.push(c(s));
  for (const s of Object.values(ROBOT_SAY)) L.push(c(s));
  for (const s of ['sessiz', 'standart', 'orta', 'güçlü']) L.push(c(`Robot ${s} modda.`));
  L.push(c('Robotun rahatsız etme modu açıldı.'), c('Robotun rahatsız etme modu kapandı.'));
  for (const [name] of Object.values(SITES)) L.push(c(`${name} açılıyor.`));
  L.push(c("YouTube'da aranıyor."), c("Google'da aranıyor."), c('Videoyu doğrudan bulamadım, arama sonuçlarını açtım.'));
  L.push(PFX.ask + 'Bilgisayar kapatılsın mı? Evet de.', PFX.ask + 'Bilgisayar yeniden başlatılsın mı? Evet de.');
  for (const s of ['Bilgisayar açık.', 'Bilgisayar kapalı.', 'Xbox açık.', 'Xbox kapalı ya da uykuda.']) L.push(i(s));
  for (const s of ['Bilgisayar kapalı. Bilgisayarı aç diyebilirsin.', 'Robot ayarlanmamış.', 'Xbox ayarlanmamış.', 'Anlayamadım. Yardım de, neler yapabildiğimi söyleyeyim.',
    'Komut çalışmadı.', 'Ses ayarlanamadı.', 'Monitör ayarlanamadı.', 'Açık monitör bulamadım.', 'Robota ulaşamadım.', 'Robot komutu kabul etmedi.', 'Açılamadı.']) L.push(e(s));
  L.push('Vazgeçtim.');
  for (const t of [...L]) { const p = splitPfx(t); if (p) L.push(...p); }       // telefon parçalı çalar: önek ve asıl cümle ayrı hazır olsun
  return [...new Set(L)];
}
// Sık kullanılan cümlelerin (üslup öneki + sayılı cevaplar) EVREN sesini boşta önceden üretir: sonradan 0 sn'de çalar. Başlangıçtan 40 sn sonra bir kez, eksikler için.
let evrenWarming = false;
async function evrenWarmRun() {
  if (evrenWarming || !jarvisVoiceOn() || ttsEngineSetting() === 'gemini') return;
  evrenWarming = true;
  try {
    const style = ttsStyle(), id = ttsVoiceId('evren', style);
    fs.mkdirSync(EVREN_WARM_DIR, { recursive: true });
    const list = warmPhrases().sort((a, b) => a.length - b.length);                      // kısa cümleler önce
    let fails = 0, made = 0;
    for (const text of list) {
      const f = ttsFile(text, id, EVREN_WARM_DIR);
      if (fs.existsSync(f)) continue;
      const wav = await ttsEvren(text, style);
      if (wav) { fs.writeFileSync(f, wav); fails = 0; made++; } else if (++fails >= 4) break;     // anahtar yok/ağ yok: vazgeç
      await new Promise(r => setTimeout(r, 400));                                            // sunucuyu ve kotayı yorma
    }
    if (made) console.log('EVREN ses önbelleği ısıtıldı:', made, 'cümle');
  } catch (e) { console.error('EVREN ısıtma hatası:', e && e.message); } finally { evrenWarming = false; }
}
const warm = { running: false, done: 0, total: 0, failed: 0, error: '' };
const warmFile = t => ttsFile(t, 'piper:dfki', WARM_DIR);
const warmStatus = () => { const l = warmPhrases(); return { ...warm, total: warm.running ? warm.total : l.length, ready: l.filter(t => fs.existsSync(warmFile(t))).length, pc: pcOnline }; };
// Eksik cümleleri sırayla Piper'a ürettirir (bilgisayar açık olmalı). Uzun sürebilir: arka planda çalışır, durum /api/tts/warm'dan okunur.
async function warmRun() {
  if (warm.running) return;
  Object.assign(warm, { running: true, done: 0, failed: 0, error: '', total: 0 });
  try {
    const list = warmPhrases();
    warm.total = list.length;
    fs.mkdirSync(WARM_DIR, { recursive: true });
    let streak = 0;
    for (const text of list) {
      if (fs.existsSync(warmFile(text))) { warm.done++; continue; }
      if (!pcOnline) { warm.error = 'Bilgisayar kapalı, açılınca yeniden başlat'; break; }
      const r = await agent('POST', '/tts', { engine: 'piper', text }, 30000);
      const wav = r && r.ok && r.wav ? Buffer.from(r.wav, 'base64') : null;
      if (isWav(wav)) { fs.writeFileSync(warmFile(text), wav); warm.done++; streak = 0; }
      else { warm.failed++; if (++streak >= 5) { warm.error = 'Piper yanıt vermiyor: ' + ((r && r.error) || 'bilinmeyen'); break; } }
    }
  } catch (err) { warm.error = String((err && err.message) || err); }
  finally { warm.running = false; }
}

// --- Proaktif uyarılar: sunucu birkaç şeyi izler (disk/bellek dolu, robot hatası); telefon POST /api/alerts ile yoklar, bildirim ve sesli haber verir ---
// Tanı: son komutlar ve sistem durumu (Ayarlar -> Tanı). Bellekte, 100 kayıt.
const diag = [];
const VOICE_LOG = path.join(CONFIG_DIR, 'voice-log.jsonl');       // kalıcı komut kaydı: yeniden başlayınca da durur, hatalı komutlar buradan toplanıp teste çevrilir
let voiceLogN = 0;
const diagPush = e => {
  diag.push(e); while (diag.length > 100) diag.shift();
  try {
    fs.appendFileSync(VOICE_LOG, JSON.stringify(e) + '\n');
    if (++voiceLogN % 50 === 0) {                                  // 1000 satırı geçince eskileri buda
      const ls = fs.readFileSync(VOICE_LOG, 'utf8').split('\n').filter(Boolean);
      if (ls.length > 1000) fs.writeFileSync(VOICE_LOG, ls.slice(-800).join('\n') + '\n');
    }
  } catch { /* kayıt yazılamadı: komut yine çalışır */ }
};
const diagMarkBad = () => {                                         // "yanlış anladın": son gerçek komutu hatalı işaretle
  for (let k = diag.length - 1; k >= 0; k--) if (diag[k].acts !== 'wrong') { diag[k].ok = false; diag[k].bad = true; try { fs.appendFileSync(VOICE_LOG, JSON.stringify({ t: Date.now(), bad: diag[k].text, reply: diag[k].reply, acts: diag[k].acts }) + '\n'); } catch {} return diag[k]; }
  return null;
};
const bootAt = Date.now();
const hudSys = { t: 0, v: null };
const alerts = [];
const alertSeen = new Map();
function alertPush(key, text, coolMs, kind = 'alert') {
  const now = Date.now();
  if (now - (alertSeen.get(key) || 0) < coolMs) return false;     // aynı uyarıyı sık sık tekrarlama
  alertSeen.set(key, now);
  alerts.push({ id: now * 1000 + (alerts.length % 1000), t: now, text, kind });
  while (alerts.length > 20) alerts.shift();
  return true;
}
async function alertTick() {
  try {
    if (pcOnline) {
      const si = await agent('GET', '/sysinfo', null, 8000);
      for (const d of (si && si.disks) || []) if (Number(d.usedPct) >= 95) alertPush('disk' + d.drive, `${d.drive} sürücüsü yüzde ${d.usedPct} dolu.`, 12 * 3600e3);
      if (si && Number(si.memUsedPct) >= 95) alertPush('mem', 'Bilgisayarın belleği neredeyse dolu.', 3 * 3600e3);
    }
    const hr = trNow().getUTCHours();
    if (config.city && hr >= 7 && hr < 10) {                  // sabah bir kez: bugün yağmur ihtimali yüksekse haber ver
      const day = trNow().toISOString().slice(0, 10);
      if (!alertSeen.has('rain|' + day)) {
        const pr = await rainChance(String(config.city).slice(0, 60));
        if (pr !== null) { alertSeen.set('rain|' + day, Date.now()); if (pr >= 60) alertPush('rain|' + day + '|a', `Bugün ${config.city} için yağış ihtimali yüzde ${pr}, şemsiye almayı unutma.`, 20 * 3600e3); }
      }
    }
    if (config.city && hr >= 18 && hr < 21) {                 // akşam bir kez: yarın yağmur ihtimali yüksekse önceden haber ver
      const day = trNow().toISOString().slice(0, 10);
      if (!alertSeen.has('rain2|' + day)) {
        const pr = await rainChance(String(config.city).slice(0, 60), 1);
        if (pr !== null) { alertSeen.set('rain2|' + day, Date.now()); if (pr >= 60) alertPush('rain2|' + day + '|a', `Yarın ${config.city} için yağış ihtimali yüzde ${pr}, şemsiyeni hazırla.`, 20 * 3600e3); }
      }
    }
  } catch { /* izleme hatası uyarı değildir */ }
  try { await priceTick(); } catch { /* fiyat alarmı hatası uyarı değildir */ }
  try { await robotTick(); } catch { /* robot izleme hatası uyarı değildir */ }
}
// Fiyat alarmları: BİST yalnızca hafta içi 10:00-18:10, gram altın hafta içi her saat bakılır; eşik geçilince bir kez haber verilir ve alarm silinir.
async function priceTick() {
  const list = readPrices();
  if (!list.length) return;
  const d = trNow(), dow = d.getUTCDay(), mins = d.getUTCHours() * 60 + d.getUTCMinutes(), weekday = dow >= 1 && dow <= 5;
  const open = a => weekday && (a.key === 'GOLD' || (mins >= 600 && mins <= 1090));
  const keys = [...new Set(list.filter(open).map(a => a.key))];
  if (!keys.length) return;
  const px = {};
  for (const k of keys) px[k] = await priceOf(k);
  const keep = [];
  let changed = false;
  for (const a of list) {
    const p = px[a.key];
    if (open(a) && p != null && (a.dir === 'up' ? p >= a.target : p <= a.target)) {
      alertPush('px|' + a.id, `${a.name} ${a.dir === 'up' ? 'yükseldi' : 'düştü'}, şu an ${fmtTl(p)} lira. Hedefin ${fmtTl(a.target)} liraydı.`, 0);
      changed = true;
    } else keep.push(a);
  }
  if (changed) writePrices(keep);
}
// Robot izleme: hata kodu (nedeniyle), ulaşılamama, temizlik sırasında ilerlememe, pil bitmek üzere (şarjda değil), fırça/filtre ömrü.
const robotWatch = { fails: 0, area: null, same: 0, armed: false };
async function robotTick() {
  const rc = robotCfg();
  if (!rc) return;
  let st;
  try { st = await robotStatus(rc); robotWatch.fails = 0; }
  catch {
    if (++robotWatch.fails >= Math.max(1, Number(config.robotFailAlert) || 3)) alertPush('robot-off', 'Robota ulaşamıyorum. Wi-Fi\'dan düşmüş ya da şarjı bitmiş olabilir.', 12 * 3600e3);
    return;
  }
  const f = Number(st.fault), sc = st.stateCode;
  if (f > 0) alertPush('robot' + f, `Robot süpürge hata verdi: ${robotFaultText(f)}.`, 6 * 3600e3);
  // Temizlik sırasında temizlenen alan hiç artmıyorsa takılmış olabilir. Yalnızca bu temizlikte alan bir kez değiştiyse (robot canlı yazıyorsa) devreye girer: alanı yalnızca sonda yazan modellerde yanlış alarm olmaz.
  if (sc === 1 || sc === 7) {
    if (f > 0) { /* hata zaten bildirildi */ }
    else if (st.lastArea != null) {
      if (robotWatch.area != null && st.lastArea !== robotWatch.area) { robotWatch.armed = true; robotWatch.same = 0; }
      else if (robotWatch.area != null) robotWatch.same++;
      robotWatch.area = st.lastArea;
      if (robotWatch.armed && robotWatch.same >= Math.max(1, Number(config.robotStuckTicks) || 3)) alertPush('robot-stuck', 'Robot temizlik modunda ama ilerlemiyor, takılmış olabilir.', 3 * 3600e3);
    }
  } else { robotWatch.area = null; robotWatch.same = 0; robotWatch.armed = false; }
  if ((sc === 2 || sc === 3 || sc === 4) && st.battery != null && Number(st.battery) <= 15) alertPush('robot-low', `Robotun pili yüzde ${st.battery} ve şarjda değil.`, 8 * 3600e3);
  for (const [k, n] of ROBOT_CARE) if (st[k] != null && Number(st[k]) <= 10) alertPush('robot-' + k, `${n} ömrü bitmek üzere, değiştirme zamanı.`, 7 * 24 * 3600e3);
}
// Zamanlanmış rutinler: hub.json -> "schedules": [{ "at": "07:00", "days": [1,2,3,4,5], "say": "günaydın" }]. Saati gelince cümle çalıştırılır, cevap telefona sesli haber olarak gider.
// Sesle de kurulur: "her sabah 7'de günaydın rutinini çalıştır".
function schedTick() {
  const d = trNow(), pad = n => String(n).padStart(2, '0'), hhmm = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`, day = d.toISOString().slice(0, 10);
  for (const e of (Array.isArray(config.schedules) ? config.schedules : []).slice(0, 20)) {
    if (!e || e.at !== hhmm || typeof e.say !== 'string') continue;
    if (Array.isArray(e.days) && e.days.length && !e.days.includes(d.getUTCDay())) continue;
    const key = `sched|${e.at}|${e.say}|${day}`;
    if (alertSeen.has(key)) continue;
    alertSeen.set(key, Date.now());
    (async () => {
      const intents = voiceIntents(e.say);
      if (!intents) return;
      const out = await execIntents(JSON.parse(JSON.stringify(intents)), false);
      if (out && out.reply) alertPush(key + '|say', out.reply, 0, 'say');
    })().catch(() => {});
  }
}
setInterval(schedTick, Math.max(200, Number(config.schedEveryMs) || 30000));
const ALERT_EVERY_MS = Math.max(500, Number(config.alertEveryMs) || 300000);
setInterval(() => alertTick().catch(() => {}), ALERT_EVERY_MS);
setTimeout(() => alertTick().catch(() => {}), Math.min(20000, ALERT_EVERY_MS));

const MIME = { '.apk': 'application/vnd.android.package-archive', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.css': 'text/css' };

function body(req) {
  return new Promise(resolve => {
    let s = '';
    req.on('data', c => { s += c; if (s.length > 1e5) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch { resolve(null); } });
    req.on('close', () => resolve(null));      // çok büyük istekte bağlantı kesilince bekleyen işlem sonsuza dek takılı kalmasın
    req.on('error', () => resolve(null));
  });
}

const SECURITY = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
  "font-src https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

const send = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json', ...SECURITY });
  res.end(JSON.stringify(obj));
};

// Beklenmedik bir hata yalnızca o isteği düşürsün, sunucuyu değil: Node 15'ten beri yakalanmamış bir reddedilme süreci kapatır,
// bellekteki oturumlar silinir ve herkes yeniden PIN girmek zorunda kalır.
const safe = fn => (req, res) => fn(req, res).catch(e => {
  console.error('istek hatası:', req.method, String(req.url).slice(0, 120), (e && e.stack) || e);
  try { if (!res.headersSent) { res.writeHead(500, { 'Content-Type': 'application/json', ...SECURITY }); res.end('{"error":"sunucu hatası"}'); } else res.end(); } catch { /* bağlantı zaten kapalı */ }
});
process.on('unhandledRejection', e => console.error('yakalanmamış reddedilme:', (e && e.stack) || e));

http.createServer(safe(async (req, res) => {
  let url;
  try { url = new URL(req.url, 'http://x'); } catch { res.writeHead(400); return res.end(); }   // "GET //" gibi bozuk adres sunucuyu çökertiyordu

  if (url.pathname === '/api/login' && req.method === 'POST') {
    const ip = req.socket.remoteAddress;
    const f = fails.get(ip) || { n: 0, until: 0 };
    if (Date.now() < f.until) return send(res, 429, { error: 'çok fazla deneme, biraz bekleyin' });
    const b = await body(req);
    const owner = b && typeof b.pin === 'string' && sameStr(b.pin, config.pin);
    const guest = !owner && b && typeof b.pin === 'string' && typeof config.guestPin === 'string' && /^\d{4,12}$/.test(config.guestPin) && sameStr(b.pin, config.guestPin);
    if (owner || guest) {
      fails.delete(ip);
      const token = crypto.randomBytes(32).toString('hex');
      sessions.set(token, Date.now() + SESSION_MS);
      if (guest) guestTokens.add(token);
      return send(res, 200, { token, ...(guest ? { guest: true } : {}) });
    }
    f.n++;
    if (f.n >= 5) { f.n = 0; f.until = Date.now() + 60000; }
    fails.set(ip, f);
    return send(res, 401, { error: 'yanlış PIN' });
  }

  if (url.pathname.startsWith('/api/')) {
    const token = (req.headers.authorization || '').replace(/^Bearer /, '');
    if (!(sessions.get(token) > Date.now())) return send(res, 401, { error: 'giriş gerekli' });
    if (url.pathname !== '/api/alerts') { lastClient = Date.now(); if (Date.now() - lastPoll > 4000) { const pp = pollPc(); if (url.pathname !== '/api/voice') await pp; } }   // sesli komut bilgisayarın cevabını beklemez (kapalıyken 5 sn'ye kadar gecikiyordu)   // sessizken bayat kalmasın: ilk istek güncel duruma bakar
    if (url.pathname === '/api/logout' && req.method === 'POST') { sessions.delete(token); guestTokens.delete(token); return send(res, 200, { ok: true }); }
    const isGuest = guestTokens.has(token);
    ctxStore.enterWith({ guest: isGuest });
    if (isGuest && !['/api/voice', '/api/tts', '/api/ai', '/api/jarvis'].includes(url.pathname)) return send(res, 403, { error: 'misafir yetkisi yok' });
    if (isGuest && (url.pathname === '/api/jarvis' || url.pathname === '/api/ai') && req.method !== 'GET') return send(res, 403, { error: 'misafir yetkisi yok' });
  }

  // PIN değiştirme: şimdiki PIN doğrulanır (çalınmış bir oturum PIN'i değiştiremesin), 4-12 hane, diğer oturumlar kapatılır.
  if (url.pathname === '/api/pin' && req.method === 'POST') {
    const ip = req.socket.remoteAddress;
    const f = fails.get(ip) || { n: 0, until: 0 };
    if (Date.now() < f.until) return send(res, 429, { error: 'çok fazla deneme, biraz bekleyin' });
    const b = await body(req);
    if (!b || typeof b.pin !== 'string' || !(/^\d{4,12}$/.test(b.pin) || (b.guest === true && b.pin === ''))) return send(res, 200, { ok: false, error: 'Yeni PIN 4-12 rakam olmalı' });
    if (typeof b.current !== 'string' || !sameStr(b.current, config.pin)) {
      f.n++;
      if (f.n >= 5) { f.n = 0; f.until = Date.now() + 60000; }
      fails.set(ip, f);
      return send(res, 200, { ok: false, error: 'Şimdiki PIN yanlış' });
    }
    fails.delete(ip);
    if (b.guest === true) {
      if (b.pin !== '' && sameStr(b.pin, config.pin)) return send(res, 200, { ok: false, error: 'Misafir PIN\'i ana PIN\'den farklı olmalı' });
      config.guestPin = b.pin;
      for (const t of [...guestTokens]) { sessions.delete(t); guestTokens.delete(t); }
      try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), { mode: 0o600 }); } catch { return send(res, 200, { ok: false, error: 'Dosyaya yazılamadı' }); }
      return send(res, 200, { ok: true });
    }
    config.pin = b.pin;
    try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), { mode: 0o600 }); }
    catch { return send(res, 200, { ok: false, error: 'Dosyaya yazılamadı' }); }
    const mine = (req.headers.authorization || '').replace(/^Bearer /, '');
    for (const t of [...sessions.keys()]) if (t !== mine) sessions.delete(t);
    return send(res, 200, { ok: true });
  }

  // Sesli komut: { text } -> { ok, reply }. { dry: true } yalnızca anlaşılan işlemi döndürür, çalıştırmaz.
  if (url.pathname === '/api/voice' && req.method === 'POST') {
    // Kaçak bir istemci yapay zekâ kotasını yakmasın: dakikada en çok 90 komut
    const vnow = Date.now();
    while (voiceHits.length && vnow - voiceHits[0] > 60000) voiceHits.shift();
    if (voiceHits.length >= 90) return send(res, 429, { error: 'çok sık komut, biraz bekleyin' });
    voiceHits.push(vnow);
    const b = await body(req);
    if (!b || typeof b.text !== 'string' || b.text.length > 200) return send(res, 400, { error: 'geçersiz istek' });
    const dry = b.dry === true;
    const t0 = Date.now();
    const sendV = (r, c, o) => {            // her cevabı tanı kaydına yaz
      try { diagPush({ t: Date.now(), ms: Date.now() - t0, text: String(b.text).slice(0, 80), via: (o && (o.via || (o.intents ? 'kural' : ''))) || '', ok: !!(o && o.ok), acts: ((o && o.intents) || []).map(x => x.act).join(','), reply: String((o && (o.reply || o.error)) || '').slice(0, 100) }); } catch { /* tanı yazılamadı */ }
      return send(r, c, o);
    };
    // Önceki cevap "kapatılsın mı?" idiyse bu cümle onaydır; başka bir şey söylenirse bekleyen onay düşer.
    // Kapatma geri sayımı sürerken kısa bir "iptal / dur / hayır / kapatma / bekle" doğrudan iptaldir (kural ya da yapay zekâ başka bir şeye yormasın)
    const pp = powerPending;
    if (pp && !dry && pp.until > Date.now() && /^(iptal\w*|vazgec\w*|dur|durdur\w*|hayir|bekle|kapatma|yapma|kapanma|dursun)\b/.test(trNorm(b.text)) && trNorm(b.text).split(' ').length <= 4) {
      const it = { act: 'pc', cmd: 'cancel' };
      try { return sendV(res, 200, finishVoice({ ...(await voiceRun(it)), intent: it, intents: [it] })); }
      catch { return sendV(res, 200, { ok: false, reply: 'Bir hata oldu.', intent: it, intents: [it] }); }
    }
    const pend = voicePending;
    if (!dry) voicePending = null;
    if (pend && !dry && pend.until > Date.now()) {
      const n = trNorm(b.text);
      const intent = { act: 'pc', cmd: pend.cmd };
      if (/^(evet|onayla\w*|tamam|olur|kapat|devam)\b/.test(n)) {
        try { return sendV(res, 200, finishVoice({ ...(await voiceRun({ ...intent, confirmed: true })), intent, intents: [intent] })); }
        catch { return sendV(res, 200, { ok: false, reply: 'Bir hata oldu.', intent, intents: [intent] }); }
      }
      if (/^(hayir|vazgec\w*|iptal\w*|yok|bos ver)\b/.test(n)) return sendV(res, 200, { ok: true, reply: 'Vazgeçtim.', intent, intents: [intent] });
    }
    // Önceki cevap "Saat kaçta?" idiyse bu cümle saat ya da süredir ("yarın sabah yedi buçuk", "10 dakika").
    const tp = timePending;
    if (!dry) timePending = null;
    if (tp && !dry && tp.until > Date.now()) {
      const n = trNorm(b.text), dur = parseDuration(n), ck = parseClock(n, b.text);
      const it = tp.kind === 'sleep' ? (dur > 0 ? { act: 'phone', cmd: 'sleep_timer', sec: dur } : null) : tp.kind === 'timer' || (dur > 0 && /\bsonra\b/.test(n)) ? (dur > 0 ? { act: 'phone', cmd: 'timer_set', sec: dur, label: '' } : null)
        : ck ? { act: 'phone', cmd: 'alarm_set', hour: ck.hour, min: ck.min, day: clockDay(n), label: '' } : null;
      if (it) {
        try { return sendV(res, 200, finishVoice({ ...(await execIntents([it], b.phone === true)), intent: it, intents: [it] })); }
        catch { return sendV(res, 200, { ok: false, reply: 'Bir hata oldu.', intent: it, intents: [it] }); }
      }
    }
    const intents = voiceIntents(b.text);
    if (!dry && aiOn()) {                                   // öğrenilmiş cümle: yapay zekâya gitmeden anında
      const lr = learnedGet(b.text);
      if (lr && !(intents && fastRule(intents, b.text))) {
        const out = await execIntents(JSON.parse(JSON.stringify(lr)), b.phone === true).catch(() => null);
        if (out) return sendV(res, 200, finishVoice(out));
      }
    }
    if (!intents) {
      // Kurallar anlamadı: yapay zekâ açıksa ve anahtar varsa Gemini'ye sor (dry modda sorma).
      if (!dry && aiOn()) {
        try { const g = await geminiVoice(b.text, b.phone === true); if (g) { learnedPut(b.text, g); return sendV(res, 200, finishVoice(g)); } } catch { /* aşağıdaki "anlayamadım"a düş */ }
      }
      return sendV(res, 200, finishVoice({ ok: false, reply: 'Anlayamadım. Yardım de, neler yapabildiğimi söyleyeyim.' }));
    }
    if (dry) return sendV(res, 200, { ok: true, intent: intents[0], intents });
    // Yapay zekâ her cümleyi ilk dinler; ulaşılamazsa ya da işe yaramazsa (ok:false) yerel kurallar devralır. Kurallarla anında çalışma yok:
    // iki yol birbirine karışıp çakışmasın (kural bir cümleyi yanlış kapıp yapay zekâya hiç gitmiyordu).
    if (aiOn() && !skipAi(intents, b.text) && !fastRule(intents, b.text)) {
      // Yapay zekâ bir işlem çalıştırdıysa (başarısız olsa da) o cevap geçerli: kurallar aynı işi ikinci kez yapmasın (örn. oynat/durdur iki kez basılıp iptal olurdu).
      // Yapay zekâ işlem yapmadan yalnızca sohbet cevabı verdiyse ama yerel kurallar bunu net bir cihaz komutu olarak tanıyorsa ("sesi aç" → "Ses: %50" gibi uydurma cevap), yerel kurallar devralır.
      try {
        const g = await geminiVoice(b.text, b.phone === true);
        const acted = g && (g.intents || []).length > 0;
        if (g && (acted || (g.ok && !intents.some(i => !i.weak)))) { learnedPut(b.text, g); return sendV(res, 200, finishVoice(g)); }
      } catch { /* yerel kurallarla devam */ }
    }
    try {
      const replies = [], phone = []; let ok = true, follow = false;
      for (const it of intents) { if (it.act === 'phone' || it.act === 'media') it.phoneOk =b.phone === true; const r = await voiceRun(it); replies.push(r.reply); ok = ok && r.ok; follow = !!r.follow; if (r.phone) phone.push(r.phone); }
      const out = { ok, reply: replies.join(' '), follow, intent: intents[0], intents, ...(phone.length ? { phone } : {}) };
      if (ok && !intents.some(i => i.act === 'bye')) aiRemember(b.text, out.reply);      // sonraki "bir de yan monitörü" gibi cümleler bağlamı görsün
      return sendV(res, 200, finishVoice(out));
    } catch { return sendV(res, 200, { ok: false, reply: 'Bir hata oldu.', intent: intents[0], intents }); }
  }

  // Jarvis sesi: { text } -> { ok, rate, wav } (base64 WAV). ok:false ise (kota, internet, kapalı) istemci kendi sesine döner.
  if (url.pathname === '/api/tts' && req.method === 'POST') {
    const b = await body(req);
    if (!b || typeof b.text !== 'string' || !b.text.trim() || b.text.length > 240) return send(res, 400, { error: 'geçersiz istek' });
    if (!jarvisVoiceOn()) return send(res, 200, { ok: false, reason: 'kapalı' });
    const now = Date.now();
    while (ttsHits.length && now - ttsHits[0] > 60000) ttsHits.shift();
    if (ttsHits.length >= 40) return send(res, 200, { ok: false, reason: 'çok sık' });
    ttsHits.push(now);
    const wav = await ttsAudio(b.text.trim());
    return send(res, 200, wav ? { ok: true, rate: wav.readUInt32LE(24), wav: wav.toString('base64') } : { ok: false, reason: 'ses üretilemedi' });
  }

  // Çevrimdışı ses paketi: GET durum, POST (başlat). Bilgisayar açıkken bir kez hazırlanır.
  if (url.pathname === '/api/tts/warm' && (req.method === 'GET' || req.method === 'POST')) {
    if (req.method === 'POST' && !warm.running) { if (!pcOnline) return send(res, 200, { ok: false, error: 'Bilgisayar kapalı', ...warmStatus() }); warmRun(); }
    return send(res, 200, { ok: true, ...warmStatus() });
  }

  // Jarvis ayarları: üslup (efendim) ve ses (Gemini). Durum ve açma/kapama.
  if (url.pathname === '/api/jarvis' && (req.method === 'GET' || req.method === 'POST')) {
    if (req.method === 'POST') {
      const b = await body(req);
      if (!b || (b.persona !== undefined && typeof b.persona !== 'boolean') || (b.voice !== undefined && typeof b.voice !== 'boolean')
        || (b.style !== undefined && !(typeof b.style === 'string' && own(VOICE_STYLES, b.style)))
        || (b.engine !== undefined && b.engine !== 'auto' && b.engine !== 'gemini')) return send(res, 400, { error: 'geçersiz istek' });
      if (b.persona !== undefined) config.persona = b.persona;
      if (b.voice !== undefined) config.jarvisVoice = b.voice;
      if (b.style !== undefined) config.voiceStyle = b.style;
      if (b.engine !== undefined) config.ttsEngine = b.engine;
      try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), { mode: 0o600 }); }
      catch { return send(res, 200, { ok: false, error: 'Dosyaya yazılamadı' }); }
    }
    const wait = Math.max(0, Math.round((ttsCoolUntil - Date.now()) / 1000));
    return send(res, 200, { ok: true, persona: personaOn(), voice: jarvisVoiceOn(), style: ttsStyle(), engine: ttsEngineSetting(), available: !!(await geminiKey()), pc: pcOnline, quotaWait: wait });
  }

  // Yapay zekâ yedeği (Gemini): durum ve açma/kapama. Kapalıyken hiçbir cümle Google'a gitmez.
  if (url.pathname === '/api/ai' && (req.method === 'GET' || req.method === 'POST')) {
    if (req.method === 'POST') {
      const b = await body(req);
      if (!b || typeof b.on !== 'boolean') return send(res, 400, { error: 'geçersiz istek' });
      config.ai = b.on;
      try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), { mode: 0o600 }); }
      catch { return send(res, 200, { ok: false, error: 'Dosyaya yazılamadı' }); }
    }
    return send(res, 200, { ok: true, available: !!(await geminiKey() || await nvidiaKey() || await evrenKey()), on: aiOn() });
  }

  // Tanı: son komutlar + sistem durumu
  if (url.pathname === '/api/diag' && req.method === 'POST') {
    return send(res, 200, { ok: true, entries: diag.slice(-40).reverse(), health: {
      uptimeS: Math.round((Date.now() - bootAt) / 1000), pcOnline, ai: aiOn(), keys: { nvidia: !!nvidiaKeyNow(), evren: !!evrenKeyNow(), gemini: !!geminiKeyNow() },
      cool: Object.fromEntries(Object.entries(evrenCool).map(([k, v]) => [k, Math.max(0, Math.round((v - Date.now()) / 1000))])),
      ttsDown: Object.fromEntries(Object.entries(ttsDown).map(([k, v]) => [k, Math.max(0, Math.round((v - Date.now()) / 1000))])),
      learned: Object.keys(learned).length, alerts: alerts.length, schedules: Array.isArray(config.schedules) ? config.schedules.length : 0, guestPin: !!config.guestPin } });
  }
  // Listeler ve notlar (web arayüzü): { op: get | add | remove | clear, list: shop | note, text, index }
  if (url.pathname === '/api/lists' && req.method === 'POST') {
    const b = await body(req);
    if (!b) return send(res, 400, { error: 'geçersiz istek' });
    const L = readLists(), list = b.list === 'shop' || b.list === 'note' ? b.list : null;
    if (b.op === 'remove' && list && Number.isInteger(b.index) && b.index >= 0 && b.index < L[list].length) L[list].splice(b.index, 1);
    else if (b.op === 'clear' && list) L[list] = [];
    else if (b.op === 'add' && list === 'shop' && typeof b.text === 'string') { for (const x of splitItems(b.text.slice(0, 200))) { if (!L.shop.includes(x)) L.shop.push(x); } }
    else if (b.op === 'add' && list === 'note' && typeof b.text === 'string') L.note.push({ t: Date.now(), x: b.text.replace(/[^\p{L}\p{N} .,:'-]/gu, '').slice(0, 200) });
    if (b.op !== 'get' && !writeLists(L)) return send(res, 200, { ok: false, error: 'Dosyaya yazılamadı' });
    return send(res, 200, { ok: true, shop: L.shop, note: L.note.slice(-30) });
  }
  // Uyarılar: { since } -> { alerts: [{id, t, text}], last }. since < 0: yalnızca son numarayı öğren (eski uyarıları tekrar okutma).
  if (url.pathname === '/api/alerts' && req.method === 'POST') {
    const b = await body(req);
    const since = b && Number.isFinite(b.since) ? b.since : -1;
    const last = alerts.length ? alerts[alerts.length - 1].id : 0;
    return send(res, 200, { ok: true, alerts: since < 0 ? [] : alerts.filter(a => a.id > since), last });
  }
  if (url.pathname === '/api/robot' && req.method === 'GET') {
    let cfg = robotCfg();
    if (!cfg) { try { cfg = await robotSync(); } catch {} }      // ilk kullanımda ayarı bilgisayardan al
    if (!cfg) return send(res, 200, { configured: false });
    try { return send(res, 200, { configured: true, online: true, ...(await robotStatus(cfg)) }); }
    catch (e) { return send(res, 200, { configured: true, online: false, error: String(e.message || e) }); }
  }
  if (url.pathname === '/api/camera/snapshot' && req.method === 'GET') {
    if (!cameraCfg()) { try { await configSync('camera', c => c.ip && c.user && typeof c.password === 'string'); } catch {} }
    const ch = Number(url.searchParams.get('ch') || 1);
    if (!Number.isInteger(ch) || ch < 1 || ch > 16) return send(res, 400, { error: 'geçersiz kanal' });
    try {
      const f = await cameraFrame(ch, url.searchParams.get('hd') === '1', Number(url.searchParams.get('after')) || 0);
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'X-Seq': String(f.seq), 'Access-Control-Expose-Headers': 'X-Seq', ...SECURITY });
      return res.end(f.buf);
    } catch (e) { return send(res, 503, { error: String(e.message || e) }); }
  }
  if (url.pathname === '/api/xbox' && req.method === 'GET') {
    let cfg = xboxCfg();
    if (!cfg) { try { await configSync('xbox', c => /^F[0-9A-F]{15}$/.test(c.liveId || '') && /^\d{1,3}(\.\d{1,3}){3}$/.test(c.ip || '')); cfg = xboxCfg(); } catch {} }
    if (!cfg) return send(res, 200, { configured: false });
    return send(res, 200, { configured: true, name: cfg.name || 'Xbox', online: await xboxProbe(cfg) });
  }
  if (url.pathname === '/api/camera' && req.method === 'GET') {
    // Sekme her açıldığında ayarı bilgisayardan yenile (kanal sayısı ya da şifre değişmiş olabilir); bilgisayar kapalıysa eldeki kullanılır.
    try { await configSync('camera', x => x.ip && x.user && typeof x.password === 'string'); } catch {}
    const c = cameraCfg();
    return send(res, 200, { configured: !!c, channels: c && Number.isInteger(c.channels) ? Math.min(Math.max(c.channels, 1), 16) : 4 });
  }
  const rb = url.pathname.match(/^\/api\/robot\/(\w+)$/);
  if (rb && req.method === 'POST') {
    try {
      if (rb[1] === 'sync') { const c = await robotSync(); return send(res, 200, { ok: !!c }); }
      if (rb[1] === 'set') {
        const b = await body(req), cfg = robotCfg();
        if (!b || !cfg) return send(res, 200, { ok: false, error: cfg ? 'geçersiz istek' : 'robot ayarlanmamış' });
        return send(res, 200, (await robotSet(cfg, b.key, b.value)) ? { ok: true } : { ok: false, error: 'ayar uygulanamadı' });
      }
      if (!ROBOT_ACTIONS[rb[1]]) return send(res, 404, { error: 'bilinmeyen komut' });
      const cfg = robotCfg();
      if (!cfg) return send(res, 200, { ok: false, error: 'robot ayarlanmamış' });
      return send(res, 200, { ok: await robotAction(cfg, rb[1]) });
    } catch (e) { return send(res, 200, { ok: false, error: String(e.message || e) }); }
  }

  if (url.pathname === '/api/update' && (req.method === 'GET' || req.method === 'POST')) {
    try {
      if (req.method === 'GET') {
        const u = await updateCheck();
        return send(res, 200, { version: versionOf(), upToDate: u.changed.length === 0, changed: u.changed.map(f => f.path) });
      }
      const r = await updateApply();
      // server.js değiştiyse cevap gittikten sonra çık; run.sh döngüsü yeni sürümle yeniden başlatır.
      if (r.restart) res.on('finish', () => setTimeout(() => process.exit(0), 400));
      return send(res, 200, { ok: true, updated: r.updated, restart: r.restart, version: versionOf() });
    } catch (e) { return send(res, 200, { ok: false, error: String(e.message || e) }); }
  }

  // Telefon uygulaması güncellemesi: APK bilgisayardaki ajandan gelir; hub yalnızca aktarır (uygulama SHA-256'yı doğrular, Android imzayı).
  if ((url.pathname === '/api/apk/info' || url.pathname === '/api/apk') && req.method === 'GET') {
    const { ip, port = 3100, secret } = pcCfg();
    if (!ip || !secret || !pcOnline) return send(res, 503, { error: 'Bilgisayar kapalı, güncelleme dosyası alınamıyor' });
    const up = http.get({ host: ip, port, path: url.pathname === '/api/apk' ? '/update/apk' : '/update/apk/info', headers: { 'X-Secret': secret }, timeout: 15000 }, r => {
      res.writeHead(r.statusCode, { 'Content-Type': r.headers['content-type'] || 'application/json', ...(r.headers['content-length'] ? { 'Content-Length': r.headers['content-length'] } : {}), 'Cache-Control': 'no-store' });
      r.pipe(res);
    });
    up.on('timeout', () => up.destroy());
    up.on('error', () => { if (!res.headersSent) send(res, 502, { error: 'Bilgisayara ulaşılamadı' }); else res.destroy(); });
    return;
  }

  // Jarvis ekranı (public/jarvis.html): sistem durumu + son sesli komutlar tek istekte. Sistem bilgisi 4 sn önbelleklenir.
  if (url.pathname === '/api/hud' && req.method === 'GET') {
    if (pcOnline && Date.now() - hudSys.t > 4000) { hudSys.t = Date.now(); try { const s = await agent('GET', '/sysinfo', null, 5000); if (s && typeof s.cpu === 'number') hudSys.v = s; } catch { /* eski değer kalsın */ } }
    return send(res, 200, { now: Date.now(), pcOnline, sys: pcOnline ? hudSys.v : null, hubUpS: Math.round((Date.now() - bootAt) / 1000), ai: aiOn(), alerts: alerts.length,
      log: diag.slice(-6).reverse().map(e => ({ t: e.t, text: e.text, reply: e.reply, ok: e.ok, ms: e.ms })) });
  }

  if (url.pathname === '/api/pc' && req.method === 'GET')
    return send(res, 200, { online: pcOnline, canWake: String(pcCfg().mac || '').replace(/[^0-9a-f]/gi, '').length === 12 });

  if (url.pathname === '/api/pc/brightness' && req.method === 'GET')
    return send(res, 200, pcOnline ? await agent('GET', '/brightness') : { monitors: [] });

  if (url.pathname === '/api/pc/volume' && req.method === 'GET')
    return send(res, 200, pcOnline ? await agent('GET', '/volume') : { unavailable: true });

  const pc = url.pathname.match(/^\/api\/pc\/(\w+)$/);
  if (pc && req.method === 'POST') {
    if (pc[1] === 'wake') return send(res, 200, { ok: await wake() });
    if (!pcOnline) return send(res, 200, { ok: false, error: 'bilgisayar kapalı' });
    const r = await agent('POST', '/cmd/' + pc[1], await body(req));
    return send(res, 200, { ok: r.ok === true, error: r.error });
  }

  const file = path.normalize(path.join(PUBLIC, url.pathname === '/' ? 'index.html' : url.pathname));
  // "public" ile başlayan kardeş klasörlere (public2 gibi) taşmayı da engelle.
  if (file !== PUBLIC && !file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Bulunamadı'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', ...SECURITY, 'Content-Security-Policy': CSP });
    res.end(data);
  });
})).listen(PORT, '0.0.0.0', () => {
  setTimeout(backupTick, 60000);
  setInterval(backupTick, 24 * 3600e3);
  setTimeout(() => evrenWarmRun().catch(() => {}), 40000);   // sik cumlelerin EVREN sesini bosta onceden uret
  setInterval(() => evrenWarmRun().catch(() => {}), 6 * 3600e3);
  console.log(`PIN:           ${config.pin}   (${CONFIG_FILE})`);
  console.log(`Bu cihazda:    http://localhost:${PORT}`);
  // Android'de ağ arayüzleri okunamayabilir; adres gösterilemese de sunucu çalışır.
  try {
    for (const addrs of Object.values(os.networkInterfaces()))
      for (const a of addrs) if (a.family === 'IPv4' && !a.internal) console.log(`Telefonda:     http://${a.address}:${PORT}`);
  } catch {}
});
