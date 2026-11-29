// Telefonda (Termux) BİR KEZ çalıştırılır: telefon sunucusunu bilgisayardaki ajandan indirir ve kurar.
// Sonrası için uygulamada Bilgisayar sekmesindeki "Uygulama güncellemesi" düğmesi yeter.
// Kullanım (tek satır): curl -s -H "X-Secret: ..." http://<pc>:3100/update/bootstrap.js | node -
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const crypto = require('crypto');

const home = os.homedir();
const hubFile = path.join(home, '.evim', 'hub.json');
const cfg = JSON.parse(fs.readFileSync(hubFile, 'utf8').replace(/^\uFEFF/, ''));
const pc = cfg.pc;
if (!pc || !pc.ip || !pc.secret) { console.error('HATA: ' + hubFile + ' içinde pc ayarı yok.'); process.exit(1); }

const get = p => new Promise((resolve, reject) => {
  http.get({ host: pc.ip, port: pc.port || 3100, path: p, headers: { 'X-Secret': pc.secret }, timeout: 15000 }, r => {
    const chunks = [];
    r.on('data', d => chunks.push(d));
    r.on('end', () => r.statusCode === 200 ? resolve(Buffer.concat(chunks)) : reject(new Error(p + ' -> ' + r.statusCode)));
  }).on('error', reject).on('timeout', function () { this.destroy(new Error('zaman aşımı')); });
});

(async () => {
  const m = JSON.parse((await get('/update/manifest')).toString());
  const sig = crypto.createHmac('sha256', pc.secret).update(JSON.stringify(m.files)).digest('hex');
  if (sig !== m.sig) throw new Error('imza geçersiz, indirme durduruldu');
  const dir = process.env.EVIM_APP_DIR || path.join(home, 'evim');
  fs.mkdirSync(path.join(dir, 'public'), { recursive: true });
  for (const f of m.files) {
    if (!/^(server\.js|public\/[\w.-]+)$/.test(f.path)) continue;
    const b = await get('/update/file?path=' + encodeURIComponent(f.path));
    if (crypto.createHash('sha256').update(b).digest('hex') !== f.sha256) throw new Error(f.path + ' bozuk indi');
    fs.writeFileSync(path.join(dir, f.path), b);
    console.log('yazıldı: ' + f.path);
  }
  // Güncelleme sunucuyu kapatıp açacağı için bir döngüyle çalıştırılır.
  fs.writeFileSync(path.join(dir, 'run.sh'),
    '#!/data/data/com.termux/files/usr/bin/sh\ncd "$HOME/evim"\ntermux-wake-lock 2>/dev/null\n' +
    'while true; do node server.js; echo "sunucu yeniden başlatılıyor..."; sleep 1; done\n', { mode: 0o755 });
  console.log('\nHazır. Eski sunucuyu Ctrl+C ile durdurun, sonra şunu çalıştırın:\n  sh ~/evim/run.sh');
})().catch(e => { console.error('HATA: ' + e.message); process.exit(1); });
