// Test yardımcıları: gerçek sunucuyu (server.js) ve ajanı (agent/agent.js) geçici bir klasörde, rastgele portta başlatır.
// Kullanıcının canlı sunucusuna/ajanına HİÇ dokunmaz (EVIM_DIR ve PORT ortam değişkenleriyle ayrılır). Çalıştırma: node --test tests/
'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const ROOT = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let nextPort = 4100 + Math.floor(Math.random() * 400);
const freePort = () => nextPort++;

function request(port, method, p, { body, headers = {}, raw } = {}) {
  return new Promise(resolve => {
    const data = raw !== undefined ? raw : body === undefined ? '' : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...headers } }, res => {
      let s = '';
      res.on('data', c => s += c);
      res.on('end', () => { let json = null; try { json = JSON.parse(s); } catch { /* json değil */ } resolve({ status: res.statusCode, text: s, json, headers: res.headers }); });
    });
    req.on('error', e => resolve({ status: 0, text: String(e.message), json: null, headers: {} }));
    req.setTimeout(15000, () => { req.destroy(); });
    req.end(data);
  });
}

/** Sunucuyu başlatır. opts.config hub.json'a yazılır; opts.files {ad: içerik} aynı klasöre. Döner: { port, token, req, stop, dir, logs } */
async function startHub(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evim-test-hub-'));
  const port = freePort();
  fs.writeFileSync(path.join(dir, 'hub.json'), JSON.stringify({ pin: '12345678', jarvisVoice: false, persona: false, ai: false, ...(opts.config || {}) }));
  for (const [k, v] of Object.entries(opts.files || {})) fs.writeFileSync(path.join(dir, k), typeof v === 'string' ? v : JSON.stringify(v));
  const proc = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(port), EVIM_DIR: dir }, stdio: ['ignore', 'pipe', 'pipe'] });
  const logs = [];
  proc.stderr.on('data', d => logs.push(String(d)));
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('sunucu açılmadı')), 15000);
    proc.stdout.on('data', d => { if (/PIN:/.test(String(d))) { clearTimeout(t); resolve(); } });
    proc.on('exit', c => reject(new Error('sunucu kapandı: ' + c)));
  });
  const hub = { port, dir, logs, proc, token: '' };
  hub.req = (method, p, o = {}) => request(port, method, p, { ...o, headers: { ...(hub.token ? { Authorization: 'Bearer ' + hub.token } : {}), ...(o.headers || {}) } });
  hub.anon = (method, p, o = {}) => request(port, method, p, o);
  hub.say = async (text, extra = {}) => (await hub.req('POST', '/api/voice', { body: { text, phone: true, ...extra } })).json;
  hub.stop = () => { try { proc.kill(); } catch { /* zaten kapalı */ } try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* geçici klasör */ } };
  if (opts.login !== false) hub.token = (await request(port, 'POST', '/api/login', { body: { pin: '12345678' } })).json.token;
  return hub;
}

/** Ajanı başlatır (127.0.0.1). Döner: { port, secret, req, stop } */
async function startAgent(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evim-test-agent-'));
  const port = freePort();
  fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({ port, secret: 'test-gizli', ...(opts.config || {}) }));
  const proc = spawn(process.execPath, ['agent/agent.js'], { cwd: ROOT, env: { ...process.env, EVIM_DIR: dir }, stdio: ['ignore', 'pipe', 'pipe'] });
  const logs = [];
  proc.stderr.on('data', d => logs.push(String(d)));
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('ajan açılmadı')), 15000);
    proc.stdout.on('data', d => { if (/çalışıyor/.test(String(d))) { clearTimeout(t); resolve(); } });
    proc.on('exit', c => reject(new Error('ajan kapandı: ' + c)));
  });
  const agent = { port, dir, logs, proc, secret: 'test-gizli' };
  agent.req = (method, p, o = {}) => request(port, method, p, { ...o, headers: { 'X-Secret': agent.secret, ...(o.headers || {}) } });
  agent.anon = (method, p, o = {}) => request(port, method, p, o);
  agent.stop = () => { try { proc.kill(); } catch { /* kapalı */ } try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* geçici */ } };
  return agent;
}

module.exports = { startHub, startAgent, request, sleep, ROOT };
