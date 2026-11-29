// Windows bilgisayarda çalışan küçük ajan: telefondaki sunucudan gelen komutları bilgisayara ulaştırır.
// Her komut ortak gizli anahtarla (agent.json "secret") ve izinli IP ile doğrulanır.
// Monitör parlaklığı, karartma ve mavi ışık işini Controller Parlaklık uygulaması yapar (agent/desktop);
// ajan yalnızca iletir. Uygulama kapalıysa ajan onu tepside sessizce başlatır.
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');

// Gizli bilgiler proje klasörünün (OneDrive/git) dışında durur: ~/.evim/agent.json
// { port, secret, allowedIps: ["192.168.1.x"], softDim, blueLight }. allowedIps doluysa yalnızca bu adresler komut verebilir.
const CONFIG_FILE = path.join(process.env.EVIM_DIR || path.join(os.homedir(), '.evim'), 'agent.json');
let config = {};
try { config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^﻿/, '')); } catch {}
if (!config.secret) { console.error(`${CONFIG_FILE} içinde "secret" yok.`); process.exit(1); }
const PORT = config.port || 3100;
const allowedIps = Array.isArray(config.allowedIps) ? config.allowedIps : [];
const clientIp = req => String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');

// Sabit argümanlar: istekten gelen metin kabuğa verilmez.
const PS = ['-NoProfile', '-NonInteractive', '-Command'];
const keyScript = code => `Add-Type -Namespace W -Name K -MemberDefinition '[DllImport("user32.dll")] public static extern void keybd_event(byte b, byte s, int f, int e);'; [W.K]::keybd_event(${code},0,0,0); [W.K]::keybd_event(${code},0,2,0)`;
const key = code => ['powershell.exe', [...PS, keyScript(code)]];
// Tuş birleşimi: hepsini bas, ters sırayla bırak (ör. Win+D). Kodlar sabit sayılardır, sesten metin gelmez.
const combo = codes => ['powershell.exe', [...PS, `Add-Type -Namespace W -Name K -MemberDefinition '[DllImport("user32.dll")] public static extern void keybd_event(byte b, byte s, int f, int e);'; `
  + codes.map(c => `[W.K]::keybd_event(${c},0,0,0); `).join('') + [...codes].reverse().map(c => `[W.K]::keybd_event(${c},0,2,0); `).join('')]];
// Ekranları kapat / aç: Windows'un SC_MONITORPOWER mesajı tüm monitörlere gider (bilgisayar açık kalır).
// Açarken uyandırma için fareyi 1 piksel oynatıp geri alırız.
const screenApi = `Add-Type -Namespace W -Name S -MemberDefinition '[DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, int m, IntPtr w, IntPtr l); [DllImport("user32.dll")] public static extern void mouse_event(int f, int dx, int dy, int d, int e);'; `;
const screen = (state, wake) => ['powershell.exe', [...PS, screenApi
  + `[W.S]::PostMessage([IntPtr]0xFFFF, 0x0112, [IntPtr]0xF170, [IntPtr](${state})) | Out-Null`
  + (wake ? '; Start-Sleep -Milliseconds 300; [W.S]::mouse_event(1, 1, 0, 0, 0); [W.S]::mouse_event(1, -1, 0, 0, 0)' : '')]];
const actions = {
  lock: ['rundll32.exe', ['user32.dll,LockWorkStation']],
  sleep: ['rundll32.exe', ['powrprof.dll,SetSuspendState', '0,1,0']],
  shutdown: ['shutdown.exe', ['/s', '/t', '7']],      // 7 sn: sesle "iptal" demeye vakit kalsın (5 sn'de yetişilmiyordu, 20 sn uzun bulundu)
  restart: ['shutdown.exe', ['/r', '/t', '7']],
  cancel: ['shutdown.exe', ['/a']],
  volup: key(0xAF), voldown: key(0xAE), mute: key(0xAD),
  playpause: key(0xB3), next: key(0xB0), prev: key(0xB1),
  screenoff: screen(2, false), screenon: screen(-1, true),
  desktop: combo([0x5B, 0x44]),                // Win+D: masaüstünü göster / geri getir
  screenshot: combo([0x5B, 0x2C]),
  maximize: combo([0x5B, 0x26]),               // Win+Yukarı: öndeki pencereyi büyüt
  minimize: combo([0x5B, 0x28]),               // Win+Aşağı: küçült / eski boyuta döndür
  snapleft: combo([0x5B, 0x25]),               // Win+Sol
  snapright: combo([0x5B, 0x27]),              // Win+Sağ
  nextmon: combo([0x5B, 0x10, 0x27]),          // Win+Shift+Sağ: pencereyi sonraki monitöre taşı             // Win+PrintScreen: ekran görüntüsünü Resimler\Ekran Görüntüleri'ne kaydeder
};
const run = (cmd, args) => new Promise(resolve =>
  execFile(cmd, args, { windowsHide: true, timeout: 10000 }, err => resolve(!err)));
const intIn = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

// --- Monitör uygulamasına köprü (yalnızca yerel; uygulama 127.0.0.1:3101'de dinler) ---
const MONITOR_APP = { port: 3101, exe: path.join(__dirname, 'desktop', 'KumandaParlaklik.exe') };
function appCall(method, body, route = '/monitors') {
  return new Promise(resolve => {
    const data = body ? JSON.stringify(body) : '';
    const req = http.request({ host: '127.0.0.1', port: MONITOR_APP.port, path: route, method, timeout: 8000,
      headers: { 'X-Requested-With': 'evim', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } },
      res => {
        let s = '';
        res.on('data', c => s += c);
        res.on('end', () => { try { resolve(JSON.parse(s)); } catch { resolve(null); } });
      });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
    req.end(data);
  });
}
async function monitorApp(method, body, route) {
  let r = await appCall(method, body, route);
  if (r) return r;
  // Uygulama kapalı: tepside sessizce başlat ve birkaç kez yeniden dene.
  try { spawn(MONITOR_APP.exe, ['--tray'], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch { return null; }
  for (let i = 0; i < 8; i++) {
    await new Promise(resolve => setTimeout(resolve, 600));
    r = await appCall(method, body, route);
    if (r) return r;
  }
  return null;
}

const sameStr = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const SECURITY = { 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' };
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', ...SECURITY }); res.end(JSON.stringify(obj)); };
const readJson = req => new Promise(resolve => {
  let s = '';
  req.on('data', c => { s += c; if (s.length > 1e4) req.destroy(); });
  req.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch { resolve(null); } });
  req.on('close', () => resolve(null));
  req.on('error', () => resolve(null));
});
// --- Uygulama kontrolü: Başlat menüsündeki uygulamaları aç/kapat ---
// Güvenlik: sesten gelen ad kabuğa HİÇ verilmez. Yalnızca Get-StartApps'ın listesindeki, aşağıdaki kurallara uyan kayıtlar açılabilir/kapatılabilir
// (kimlik listeden alınır; ad listedeki adla birebir eşleşmek zorunda). Kapatma nazik: pencereye "kapat" mesajı gider, zorla öldürme yok.
// Adlar Türkçe harflerden arındırılıp küçültülür (büyük "İ" /i ile "i" ile eşleşmez: "Komut İstemi" bir kez bu yüzden listeden kaçtı).
const asciiLow = s => String(s).replace(/İ/g, 'i').replace(/I/g, 'i').replace(/ı/g, 'i').toLowerCase().replace(/ö/g, 'o').replace(/ü/g, 'u').replace(/ş/g, 's').replace(/ç/g, 'c').replace(/ğ/g, 'g');
const APP_DENY = /komut istemi|command prompt|powershell|terminal|git (bash|cmd|gui|faq)|kayit defteri|registry|gorev zamanlay|task scheduler|bilgisayar yonetimi|computer management|hizmetler|^services|olay gor|disk yonetimi|wsl|ubuntu|\bbash\b|uninstall|kaldir|release notes|\bfaqs?\b|belgeler|sitesi|config file|get help|check for updates|about java|configure java|iscsi|odbc|ekran klavyesi|ekran okuyucu|narrator|dev home|hizli yardim|quick assist|uzak masaustu|remote desktop|sistem yapilandir|msconfig|guvenlik duvar|defender/;
// İkinci engel (ad ne olursa olsun): kabuk, betik ve sistem yönetim programlarının dosyaları asla açılmaz.
const APP_ID_DENY = /[\\/](cmd|powershell|pwsh|regedit|mmc|wt|conhost|wscript|cscript|mshta|rundll32|reg|sc|net|netsh|bash|wsl|msiexec|taskkill|schtasks|diskpart|bcdedit|gpedit|secpol|eventvwr|compmgmt|services|lusrmgr|dcomcnfg|odbcad32|iscsicpl|msconfig)(\.exe|\.msc|\.cpl)?$/i;
const APP_ID_OK = [/^[\w.\-]+_[a-z0-9]+![\w.\-]+$/i, /^\{[0-9A-F\-]{36}\}\\.+\.exe$/i, /^[\w.\-{}]+$/, /^steam:\/\/rungameid\/\d+$/];
const appOk = a => a && typeof a.name === 'string' && typeof a.id === 'string' && a.name.length <= 80 && !APP_DENY.test(asciiLow(a.name)) && !APP_ID_DENY.test(a.id) && APP_ID_OK.some(r => r.test(a.id));
// Kapatma bu işlemlere asla dokunmaz (kabuk, sistem, ajanın kendisi ve monitör uygulaması).
const APP_PROTECTED = ['explorer', 'node', 'powershell', 'pwsh', 'cmd', 'conhost', 'windowsterminal', 'kumandaparlaklik', 'dwm', 'csrss', 'winlogon', 'services', 'lsass', 'svchost',
  'msmpeng', 'securityhealthsystray', 'shellexperiencehost', 'searchhost', 'startmenuexperiencehost', 'textinputhost', 'sihost', 'ctfmon', 'fontdrvhost', 'runtimebroker', 'system', 'idle'];
let appsCache = { at: 0, list: [] };
function psJson(script, env) {
  return new Promise(resolve => execFile('powershell.exe', [...PS, '[Console]::OutputEncoding=[Text.Encoding]::UTF8; ' + script],
    { windowsHide: true, timeout: 20000, maxBuffer: 4e6, env: { ...process.env, ...(env || {}) }, encoding: 'utf8' }, (err, out) => { try { resolve(JSON.parse(out)); } catch { resolve(null); } }));
}
async function listApps(force) {
  if (!force && appsCache.list.length && Date.now() - appsCache.at < 10 * 60 * 1000) return appsCache.list;
  const raw = await psJson('Get-StartApps | Select-Object Name,AppID | ConvertTo-Json -Compress');
  const arr = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const seen = new Set(), list = [];
  for (const a of arr) {
    const x = { name: String(a.Name || '').trim(), id: String(a.AppID || '').trim() };
    const k = x.name.toLowerCase();
    if (appOk(x) && !seen.has(k)) { seen.add(k); list.push(x); }
  }
  if (list.length) appsCache = { at: Date.now(), list };
  return appsCache.list;
}
// Açık pencereleri tarar (UWP uygulamaların penceresi ApplicationFrameHost'a ait olduğundan işlem adına değil başlığa da bakılır); eşleşenlere WM_CLOSE gönderir.
const CLOSE_SCRIPT = `
Add-Type @'
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public class WinList {
  delegate bool EP(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EP cb, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  public static List<string> All() { var r = new List<string>(); EnumWindows((h, l) => { if (IsWindowVisible(h)) { var sb = new StringBuilder(256); GetWindowText(h, sb, 256); uint pid; GetWindowThreadProcessId(h, out pid); if (sb.Length > 0) r.Add(h.ToInt64() + "|" + pid + "|" + sb.ToString()); } return true; }, IntPtr.Zero); return r; }
  public static void Close(long h) { PostMessage(new IntPtr(h), 0x0010, IntPtr.Zero, IntPtr.Zero); }
}
'@
$pat = '*' + [WildcardPattern]::Escape($env:APPNAME) + '*'
$prot = @(${APP_PROTECTED.map(p => `'${p}'`).join(',')})
$found = 0
foreach ($line in [WinList]::All()) {
  $parts = $line.Split('|', 3); $h = [int64]$parts[0]; $pid2 = [int]$parts[1]; $title = $parts[2]
  $p = Get-Process -Id $pid2 -ErrorAction SilentlyContinue
  if (-not $p -or $prot -contains $p.ProcessName.ToLower()) { continue }
  $isFrame = $p.ProcessName -eq 'ApplicationFrameHost'
  # Başlığa yalnızca UWP çerçevesinde bakılır (yoksa başlığında uygulama adı geçen bir tarayıcı sekmesi de kapanırdı); klasik uygulamalarda işlem adı/açıklama.
  $hit = ($isFrame -and ($title -like $pat)) -or (-not $isFrame -and ($p.ProcessName -like $pat -or $p.Description -like $pat))
  if ($hit) { [WinList]::Close($h); $found++ }
}
Start-Sleep -Milliseconds 1500
@{ closed = $found } | ConvertTo-Json -Compress`;

// Sistem durumu (Node'un kendi araçlarıyla, PowerShell yok): işlemci, bellek, diskler, açık kalma süresi.
async function sysInfo() {
  const sample = () => os.cpus().reduce((a, c) => { const t = Object.values(c.times).reduce((x, y) => x + y, 0); return [a[0] + c.times.idle, a[1] + t]; }, [0, 0]);
  const a = sample(); await new Promise(r => setTimeout(r, 400)); const b = sample();
  const cpu = b[1] - a[1] > 0 ? Math.round(100 - 100 * (b[0] - a[0]) / (b[1] - a[1])) : 0;
  const tot = os.totalmem(), free = os.freemem();
  const disks = [];
  for (const L of 'CDEFGH') { try { const s = fs.statfsSync(L + ':\\'); const total = s.blocks * s.bsize, fr = s.bavail * s.bsize; if (total > 0) disks.push({ drive: L, freeGB: Math.round(fr / 1e9 * 10) / 10, totalGB: Math.round(total / 1e9), usedPct: Math.round(100 - 100 * fr / total) }); } catch { /* sürücü yok */ } }
  return { cpu, memUsedPct: Math.round(100 - 100 * free / tot), memFreeGB: Math.round(free / 1e9 * 10) / 10, memTotalGB: Math.round(tot / 1e9), disks, uptimeH: Math.round(os.uptime() / 360) / 10 };
}

// --- Konuşma üretimi: Edge sinir sesi (internet) ve Piper (yerel yedek), kalıcı bir Python işçisiyle (tts_worker.py) ---
// Python ortamı ve model proje dışında, ~/.evim/piper altında (yalıtılmış venv). Kurulu değilse /tts "kurulu değil" döner.
// İşçi bir kez yüklenir ve bellekte kalır (her cümlede baştan başlamak ~5 sn sürüyordu); 20 dk kullanılmazsa kapatılır. Ajan kapanınca stdin kapanır, işçi de çıkar.
const PIPER_DIR = path.join(path.dirname(CONFIG_FILE), 'piper');
const TTS_PY = path.join(PIPER_DIR, 'venv', 'Scripts', 'python.exe');
const TTS_MODEL = path.join(PIPER_DIR, 'models', 'tr_TR-dfki-medium.onnx');
let ttsProc = null, ttsBuf = '', ttsSeq = 0, ttsIdle = null;
const ttsPending = new Map();
function ttsEnsure() {
  if (ttsProc) return true;
  if (!fs.existsSync(TTS_PY)) return false;
  try { ttsProc = spawn(TTS_PY, [path.join(__dirname, 'tts_worker.py'), TTS_MODEL], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] }); }
  catch { ttsProc = null; return false; }
  const proc = ttsProc;
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', d => {
    ttsBuf += d;
    for (let i; (i = ttsBuf.indexOf('\n')) >= 0; ) {
      const line = ttsBuf.slice(0, i); ttsBuf = ttsBuf.slice(i + 1);
      try { const m = JSON.parse(line), p = ttsPending.get(m.id); if (p) { ttsPending.delete(m.id); clearTimeout(p.t); p.resolve(m); } } catch { /* bozuk satır */ }
    }
  });
  proc.on('exit', () => {
    if (ttsProc === proc) { ttsProc = null; ttsBuf = ''; }
    for (const [id, p] of ttsPending) { clearTimeout(p.t); p.resolve({ ok: false, error: 'işçi kapandı' }); ttsPending.delete(id); }
  });
  proc.on('error', () => {});
  proc.stdin.on('error', () => {});
  return true;
}
function ttsCall(engine, text, voice) {
  return new Promise(resolve => {
    if (!ttsEnsure()) return resolve({ ok: false, error: 'ses kurulumu yok' });
    const id = ++ttsSeq;
    const t = setTimeout(() => { ttsPending.delete(id); resolve({ ok: false, error: 'zaman aşımı' }); }, engine === 'piper' ? 25000 : 15000);
    ttsPending.set(id, { resolve, t });
    try { ttsProc.stdin.write(JSON.stringify({ id, engine, text, voice }) + '\n'); }
    catch { ttsPending.delete(id); clearTimeout(t); return resolve({ ok: false, error: 'işçiye yazılamadı' }); }
    clearTimeout(ttsIdle);
    ttsIdle = setTimeout(() => { if (ttsProc) ttsProc.kill(); }, 20 * 60 * 1000);
    ttsIdle.unref();
  });
}

// Beklenmedik bir hata yalnızca o isteği düşürsün, ajanı değil (Node 15+ yakalanmamış reddedilmede süreç kapanır).
const safe = fn => (req, res) => fn(req, res).catch(e => {
  console.error('istek hatası:', req.method, String(req.url).slice(0, 120), (e && e.stack) || e);
  try { if (!res.headersSent) send(res, 500, { error: 'ajan hatası' }); else res.end(); } catch { /* bağlantı zaten kapalı */ }
});
process.on('unhandledRejection', e => console.error('yakalanmamış reddedilme:', (e && e.stack) || e));

// --- Telefon sunucusunun kendini güncellemesi için kod dağıtımı (yalnızca izinli IP + gizli anahtar ile) ---
// Dosya listesi imzalıdır (HMAC-SHA256, ortak anahtar): telefon yalnızca bu bilgisayardan gelen kodu kabul eder.
const PROJECT = path.join(__dirname, '..');
const apkSha = { v: '', m: 0, s: 0 };       // APK'nın SHA-256'sı (dosya değişmedikçe yeniden hesaplanmaz)
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');
function updateFiles() {
  const rels = ['server.js'];
  try { for (const f of fs.readdirSync(path.join(PROJECT, 'public'))) if (/^[\w.-]+$/.test(f)) rels.push('public/' + f); } catch {}
  return rels.map(p => { const b = fs.readFileSync(path.join(PROJECT, p)); return { path: p, size: b.length, sha256: sha256(b) }; });
}

http.createServer(safe(async (req, res) => {
  let url;
  try { url = new URL(req.url, 'http://x'); } catch { res.writeHead(400); return res.end(); }   // "GET //" gibi bozuk adres ajanı çökertiyordu

  if (allowedIps.length && !allowedIps.includes(clientIp(req))) { res.writeHead(403); return res.end(); }
  if (!sameStr(req.headers['x-secret'] || '', config.secret)) return send(res, 401, { error: 'yetkisiz' });
  if (url.pathname === '/health') return send(res, 200, { ok: true });
  if (url.pathname === '/volume' && req.method === 'GET') {
    const r = await monitorApp('GET', null, '/volume');
    return send(res, 200, r && typeof r.level === 'number' ? r : { unavailable: true });
  }
  if (url.pathname === '/brightness' && req.method === 'GET') {
    const r = await monitorApp('GET');
    return send(res, 200, r && Array.isArray(r.monitors) ? r : { monitors: [], unavailable: true });
  }

  // Telefon uygulaması (APK) güncellemesi: dosya ~/evim-phone-update/controller.apk (ya da config.apkPath), sürümü yanındaki controller.apk.json'dan ({ versionCode, versionName }).
  if (req.method === 'GET' && (url.pathname === '/update/apk/info' || url.pathname === '/update/apk')) {
    const apk = typeof config.apkPath === 'string' && config.apkPath ? config.apkPath : path.join(os.homedir(), 'evim-phone-update', 'controller.apk');
    let st, meta;
    try { st = fs.statSync(apk); meta = JSON.parse(fs.readFileSync(apk + '.json', 'utf8').replace(/^﻿/, '')); } catch { return send(res, 404, { error: 'Bilgisayarda controller.apk ya da controller.apk.json yok' }); }
    if (!(Number(meta.versionCode) > 0)) return send(res, 404, { error: 'controller.apk.json geçersiz' });
    if (url.pathname === '/update/apk/info') {
      if (!apkSha.v || apkSha.m !== st.mtimeMs || apkSha.s !== st.size) {
        const h = crypto.createHash('sha256'); h.update(fs.readFileSync(apk));
        apkSha.v = h.digest('hex'); apkSha.m = st.mtimeMs; apkSha.s = st.size;
      }
      return send(res, 200, { versionCode: Number(meta.versionCode), versionName: String(meta.versionName || ''), size: st.size, sha256: apkSha.v });
    }
    res.writeHead(200, { 'Content-Type': 'application/vnd.android.package-archive', 'Content-Length': st.size, ...SECURITY });
    return fs.createReadStream(apk).on('error', () => res.destroy()).pipe(res);
  }

  if (req.method === 'GET' && url.pathname === '/update/manifest') {
    const files = updateFiles();
    return send(res, 200, { files, sig: crypto.createHmac('sha256', config.secret).update(JSON.stringify(files)).digest('hex') });
  }
  // Robot ayarı (IP, token, model): telefon sunucusu robotla doğrudan konuşsun diye bir kez aktarılır. Ortak anahtarla şifrelenir (AES-256-GCM).
  // Kamera ayarı (IP, kullanıcı, şifre) aynı yolla aktarılır.
  const cfgName = req.method === 'GET' && (url.pathname.match(/^\/update\/(robot|camera|xbox|xboxms|gemini|nvidia|evren)$/) || [])[1];
  if (cfgName) {
    let raw;
    if (cfgName === 'gemini' || cfgName === 'nvidia' || cfgName === 'evren') {
      // Yapay zekâ anahtarı düz metin dosyada (gemini-key.txt, yalnızca anahtar); telefona { key } olarak aktarılır.
      try {
        const key = fs.readFileSync(path.join(path.dirname(CONFIG_FILE), cfgName + '-key.txt'), 'utf8').replace(/^﻿/, '').trim();
        // Gerçek anahtarlar uzundur ve rakam içerir; yer tutucu metin ("BURAYA_ANAHTARI_YAPISTIR") aktarılmasın.
        if (!/^[\w.-]{30,}$/.test(key) || !/\d/.test(key) || /BURAYA|YAPISTIR/i.test(key)) return send(res, 404, { error: cfgName + '-key.txt geçerli bir anahtar içermiyor' });
        raw = Buffer.from(JSON.stringify({ key }));
      } catch { return send(res, 404, { error: cfgName + '-key.txt yok' }); }
    } else try { raw = fs.readFileSync(path.join(path.dirname(CONFIG_FILE), cfgName + '.json')); } catch { return send(res, 404, { error: cfgName + '.json yok' }); }
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', crypto.createHash('sha256').update(config.secret).digest(), iv);
    const data = Buffer.concat([c.update(raw), c.final()]);
    return send(res, 200, { iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') });
  }
  if (req.method === 'GET' && (url.pathname === '/update/file' || url.pathname === '/update/bootstrap.js')) {
    let file;
    if (url.pathname === '/update/bootstrap.js') file = path.join(__dirname, 'bootstrap.js');
    else {
      const rel = url.searchParams.get('path') || '';
      if (!updateFiles().some(f => f.path === rel)) return send(res, 404, { error: 'yok' });   // yalnızca listedeki dosyalar
      file = path.join(PROJECT, rel);
    }
    return fs.readFile(file, (err, buf) => {
      if (err) return send(res, 404, { error: 'yok' });
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', ...SECURITY });
      res.end(buf);
    });
  }

  // Uygulamalar: izin verilen Başlat menüsü uygulamaları, açma, nazik kapatma ve sistem durumu.
  if (url.pathname === '/apps' && req.method === 'GET') return send(res, 200, { apps: await listApps(url.searchParams.get('refresh') === '1') });
  if (url.pathname === '/app/open' && req.method === 'POST') {
    const b = await readJson(req), list = await listApps();
    const a = b && typeof b.id === 'string' ? list.find(x => x.id === b.id) : null;     // kimlik listeden gelmeli: rastgele komut açılamaz
    if (!a) return send(res, 200, { ok: false, error: 'bilinmeyen uygulama' });
    try { spawn('explorer.exe', [/^steam:/.test(a.id) ? a.id : 'shell:AppsFolder\\' + a.id], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); }
    catch { return send(res, 200, { ok: false, error: 'açılamadı' }); }
    return send(res, 200, { ok: true, name: a.name });
  }
  if (url.pathname === '/app/close' && req.method === 'POST') {
    const b = await readJson(req), list = await listApps();
    const a = b && typeof b.name === 'string' ? list.find(x => x.name.toLowerCase() === b.name.toLowerCase()) : null;
    if (!a) return send(res, 200, { ok: false, error: 'bilinmeyen uygulama' });
    const r = await psJson(CLOSE_SCRIPT, { APPNAME: a.name });                        // ad ortam değişkeniyle geçer, komut metnine karışmaz
    return send(res, 200, r ? { ok: true, name: a.name, closed: r.closed || 0 } : { ok: false, error: 'kapatılamadı' });
  }
  if (url.pathname === '/sysinfo' && req.method === 'GET') return send(res, 200, await sysInfo());
  if (url.pathname === '/screencap' && req.method === 'GET') {           // ana monitörün anlık görüntüsü (JPEG, en çok 1600 px geniş, base64); yalnızca "ekrana bak" komutunda çağrılır
    const script = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Windows.Forms,System.Drawing; " +
      "Add-Type -Namespace W -Name D -MemberDefinition '[DllImport(\"user32.dll\")] public static extern bool SetProcessDPIAware();'; [void][W.D]::SetProcessDPIAware(); " +
      "$b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $bmp=New-Object System.Drawing.Bitmap $b.Width,$b.Height; $g=[System.Drawing.Graphics]::FromImage($bmp); " +
      "$g.CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size); $g.Dispose(); $w=[Math]::Min(1600,$b.Width); $h=[int]($b.Height*$w/$b.Width); " +
      "$s=New-Object System.Drawing.Bitmap $bmp,$w,$h; $enc=[System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders()|Where-Object{$_.MimeType -eq 'image/jpeg'}; " +
      "$ep=New-Object System.Drawing.Imaging.EncoderParameters 1; $ep.Param[0]=New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality),70L; " +
      "$ms=New-Object System.IO.MemoryStream; $s.Save($ms,$enc,$ep); [Convert]::ToBase64String($ms.ToArray())";
    return execFile('powershell.exe', [...PS, script], { windowsHide: true, timeout: 15000, encoding: 'utf8', maxBuffer: 8e6 },
      (err, out) => { const b64 = String(out || '').trim(); send(res, 200, err || !/^[A-Za-z0-9+/=]{1000,}$/.test(b64) ? { ok: false } : { ok: true, jpg: b64 }); });
  }
  if (url.pathname === '/clipboard' && req.method === 'GET') {          // panodaki metin (en çok 3000 karakter); yalnızca okuma
    return execFile('powershell.exe', [...PS, '[Console]::OutputEncoding=[Text.Encoding]::UTF8; $t = Get-Clipboard -Raw; if ($t) { $t.Substring(0, [Math]::Min(3000, $t.Length)) }'],
      { windowsHide: true, timeout: 6000, encoding: 'utf8', maxBuffer: 1e6 }, (err, out) => send(res, 200, err ? { ok: false } : { ok: true, text: String(out || '') }));
  }

  // Konuşma üret: { engine: "edge" | "piper", text, voice? } -> { ok, rate, wav (base64 WAV) }
  if (url.pathname === '/tts' && req.method === 'POST') {
    const b = await readJson(req);
    if (!b || typeof b.text !== 'string' || !b.text.trim() || b.text.length > 300 || !['edge', 'piper'].includes(b.engine)) return send(res, 200, { ok: false, error: 'geçersiz istek' });
    const voice = typeof b.voice === 'string' && /^[a-z]{2}-[A-Z]{2}-[A-Za-z]+Neural$/.test(b.voice) ? b.voice : 'tr-TR-AhmetNeural';
    const r = await ttsCall(b.engine, b.text.trim(), voice);
    return send(res, 200, r.ok ? { ok: true, rate: r.rate, wav: r.wav } : { ok: false, error: r.error });
  }

  const m = url.pathname.match(/^\/cmd\/(\w+)$/);
  if (!m || req.method !== 'POST') return send(res, 404, { error: 'yok' });

  if (m[1] === 'open') {
    const b = await readJson(req);
    let target;
    try { target = new URL(b && b.url); } catch {}
    if (!target || !['http:', 'https:'].includes(target.protocol)) return send(res, 200, { ok: false, error: 'geçersiz adres' });
    return send(res, 200, { ok: await run('rundll32.exe', ['url.dll,FileProtocolHandler', target.href]) });
  }
  if (m[1] === 'volume') {
    // Windows ana ses seviyesi: { value: 0-100 } ya da { mute: true|false }
    const b = await readJson(req);
    const ok = b && (intIn(b.value, 0, 100) || typeof b.mute === 'boolean');
    if (!ok) return send(res, 200, { ok: false, error: 'geçersiz değer' });
    const r = await monitorApp('POST', intIn(b.value, 0, 100) ? { value: b.value } : { mute: b.mute }, '/volume');
    return send(res, 200, r ? { ok: r.ok === true } : { ok: false, error: 'ses uygulaması çalışmıyor' });
  }
  if (m[1] === 'brightness') {
    // Parlaklık, mavi ışık ve monitör gücü: doğrula, uygulamaya ilet.
    const b = await readJson(req);
    if (!b || !intIn(b.index, 0, 9) || !intIn(b.value, 0, 100) || ![undefined, 'blue', 'power'].includes(b.kind))
      return send(res, 200, { ok: false, error: 'geçersiz değer' });
    const r = await monitorApp('POST', { index: b.index, value: b.value, kind: b.kind });
    return send(res, 200, r ? { ok: r.ok === true } : { ok: false, error: 'monitör uygulaması çalışmıyor' });
  }
  const a = actions[m[1]];
  if (!a) return send(res, 200, { ok: false, error: 'bilinmeyen komut' });
  send(res, 200, { ok: await run(...a) });
})).listen(PORT, '0.0.0.0', () => console.log(`Evim ajanı çalışıyor: port ${PORT}`));
