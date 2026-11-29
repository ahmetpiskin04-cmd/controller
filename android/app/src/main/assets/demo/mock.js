/* Controller demo modu: sunucu yokken arayüzü göstermek için. Bu dosya sayfanın en başına eklenir; ağa hiç çıkmaz.
   fetch('/api/...') çağrılarını bellekteki sahte verilerle yanıtlar. Hiçbir şey gerçek cihaza ya da sunucuya gitmez. */
(function () {
  var B = window.EvimApp;                                    // uygulama köprüsü: yalnızca "Gerçek sunucuyu dene" için saklanır, sayfadan gizlenir
  window.__demoExit = function () { try { B.retry(); } catch (e) { } };
  try { window.EvimApp = undefined; } catch (e) { }

  var lists = { shop: ['süt', 'ekmek', 'yumurta'], note: [{ t: Date.now(), x: 'Cuma günü toplantı hazırlığı' }] };
  var vol = { level: 35, muted: false };
  var mons = [{ index: 0, name: 'Ana monitör', brightness: 70, blue: 20, off: false, soft: false }, { index: 1, name: 'Yan monitör', brightness: 55, off: false, soft: true }];
  var robot = { configured: true, online: true, state: 'Şarj oluyor', stateCode: 6, battery: 100, fault: 0, suction: 1, water: 2, dndOn: false, dndStart: '22:00', dndEnd: '08:00', volume: 60,
    brushMain: 78, brushSide: 64, filter: 91, totalTime: 5120, totalTimes: 63, totalArea: 2140, lastTime: 38, lastArea: 41 };
  var ai = { available: true, on: true };
  var jv = { available: true, persona: true, voice: true, style: 'jarvis', engine: 'google' };

  function route(p, method, b) {
    if (p === '/api/login') return { ok: true, token: 'demo' };
    if (p === '/api/logout') return { ok: true };
    if (p === '/api/pc') return { online: true, canWake: true };
    if (p === '/api/pc/brightness') return { monitors: mons };
    if (p === '/api/pc/volume') { if (method === 'POST' && typeof b.value === 'number') { vol.level = b.value; vol.muted = false; } return { level: vol.level, muted: vol.muted }; }
    if (p.indexOf('/api/pc/') === 0) return { ok: true };
    if (p === '/api/robot') return robot;
    if (p === '/api/robot/start') { robot.state = 'Temizliyor'; robot.stateCode = 1; return { ok: true }; }
    if (p === '/api/robot/pause') { robot.state = 'Duraklatıldı'; robot.stateCode = 3; return { ok: true }; }
    if (p === '/api/robot/dock') { robot.state = 'Şarja dönüyor'; robot.stateCode = 5; return { ok: true }; }
    if (p.indexOf('/api/robot/') === 0) return { ok: true };
    if (p === '/api/xbox') return { configured: true, online: false, name: 'Xbox One S' };
    if (p === '/api/lists') {
      var l = b.list === 'note' ? 'note' : 'shop';
      if (b.op === 'add' && typeof b.text === 'string' && b.text.trim()) { if (l === 'note') lists.note.push({ t: Date.now(), x: b.text.slice(0, 200) }); else b.text.split(/[,;]| ve /).forEach(function (x) { x = x.trim().toLowerCase(); if (x && lists.shop.indexOf(x) < 0) lists.shop.push(x); }); }
      else if (b.op === 'remove' && b.index >= 0) lists[l].splice(b.index, 1);
      else if (b.op === 'clear') lists[l] = [];
      return { ok: true, shop: lists.shop, note: lists.note };
    }
    if (p === '/api/voice') return { ok: true, reply: 'Demo modundasınız. Sunucuya bağlanınca bu komut çalışır.', intents: [] };
    if (p === '/api/ai') { if (method === 'POST' && typeof b.on === 'boolean') ai.on = b.on; return ai; }
    if (p === '/api/jarvis') { if (method === 'POST') for (var k in b) jv[k] = b[k]; return jv; }
    if (p === '/api/update') return { upToDate: true, version: 'demo', changed: [] };
    if (p === '/api/tts/warm') return { running: false, done: 0, total: 0, ready: true };
    if (p === '/api/diag') return { health: { ok: true }, entries: [] };
    if (p === '/api/camera') return { channels: 4 };
    if (p === '/api/pin') return { ok: false, error: 'Demo modunda PIN değiştirilemez' };
    if (p === '/api/camera/snapshot') return null;
    return { ok: true };
  }

  window.fetch = function (input, opts) {
    var url = typeof input === 'string' ? input : (input && input.url) || '';
    var p = url.replace(/^https?:\/\/[^/]+/, '').split('?')[0];
    if (p.indexOf('/api/') !== 0) return Promise.reject(new TypeError('demo: ağ yok'));
    var b = {};
    try { b = JSON.parse((opts && opts.body) || '{}') || {}; } catch (e) { }
    var data = route(p, ((opts && opts.method) || 'GET').toUpperCase(), b);
    var res = data === null ? new Response('', { status: 404 }) : new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
    return new Promise(function (ok) { setTimeout(function () { ok(res); }, 90); });
  };

  document.addEventListener('DOMContentLoaded', function () {
    var bar = document.createElement('div');
    bar.setAttribute('style', 'background:#F59E0B;color:#1F1300;font:600 13px system-ui,sans-serif;text-align:center;padding:7px 10px;position:sticky;top:0;z-index:9999');
    bar.innerHTML = 'Demo modu · sunucuya bağlı değil, veriler örnektir <button style="margin-left:8px;font:600 12px system-ui;padding:3px 10px;border-radius:8px;border:1px solid #7C4A03;background:#FFF3D6;color:#1F1300">Gerçek sunucuyu dene</button>';
    bar.querySelector('button').onclick = function () { window.__demoExit(); };
    document.body.insertBefore(bar, document.body.firstChild);
  });
})();
