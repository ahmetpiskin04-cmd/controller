'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { startHub, sleep } = require('./helpers');

function fakeAgent(port, sysinfo) {
  return new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/health') return res.end('{"ok":true}');
      if (req.url === '/sysinfo') return res.end(JSON.stringify(sysinfo));
      res.end('{"ok":true}');
    }).listen(port, '127.0.0.1', () => resolve(srv));
  });
}

test('uyarılar: disk dolunca bir kez haber verir, eski uyarılar tekrar okunmaz', async () => {
  const agentPort = 4700 + Math.floor(Math.random() * 100);
  const srv = await fakeAgent(agentPort, { cpu: 10, memUsedPct: 40, memFreeGB: 8, memTotalGB: 16, disks: [{ drive: 'C', freeGB: 5, totalGB: 200, usedPct: 97 }, { drive: 'D', freeGB: 400, totalGB: 500, usedPct: 20 }], uptimeH: 1 });
  const hub = await startHub({ config: { alertEveryMs: 500, pc: { ip: '127.0.0.1', port: agentPort, secret: 'x' } } });
  try {
    const base = await hub.req('POST', '/api/alerts', { body: { since: -1 } });
    assert.equal(base.status, 200);
    assert.deepEqual(base.json.alerts, [], 'ilk yoklama geçmişi getirmemeli');
    let got = [];
    for (let i = 0; i < 40 && !got.length; i++) {
      await sleep(500);
      got = (await hub.req('POST', '/api/alerts', { body: { since: 0 } })).json.alerts;
    }
    assert.equal(got.length, 1, 'tek uyarı beklenir: ' + JSON.stringify(got));
    assert.match(got[0].text, /C sürücüsü yüzde 97 dolu/);
    await sleep(1600);
    const again = await hub.req('POST', '/api/alerts', { body: { since: got[0].id } });
    assert.deepEqual(again.json.alerts, [], 'aynı uyarı tekrarlanmamalı (soğuma süresi)');
    const noAuth = await hub.anon('POST', '/api/alerts', { body: { since: 0 } });
    assert.equal(noAuth.status, 401);
  } finally { hub.stop(); srv.close(); }
});
