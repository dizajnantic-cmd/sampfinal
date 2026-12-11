'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const { createVoiceServer } = require('../server');

const TOKEN = 'test-secret-token-that-is-at-least-32-bytes-long';
const CONFIG = {
  host: '127.0.0.1', port: 0, serverId: 'mkrp-test', serverToken: TOKEN,
  trustProxy: true, requireHttps: true, voiceRadius: 20, staleMs: 6000,
  sessionTtlMs: 3600000, loginWindowMs: 900000, maxLoginAttempts: 5,
  stunUrls: ['stun:stun.example.test:3478'], turnUrls: [], turnSecret: '', turnTtlSeconds: 3600,
  production: false
};

async function setup() {
  const app = createVoiceServer({ config: { ...CONFIG }, startTimers: true });
  const address = await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', () => resolve(app.server.address()));
  });
  const base = `http://127.0.0.1:${address.port}`;
  const headers = { 'content-type': 'application/json', 'x-forwarded-proto': 'https' };
  async function post(path, body, auth = false) {
    return fetch(base + path, { method: 'POST', headers: { ...headers, ...(auth ? { authorization: `Bearer ${TOKEN}` } : {}) }, body: JSON.stringify(body) });
  }
  const instanceId = 'test-instance-0001';
  let sequence = 0;
  async function heartbeat(players) {
    return post('/api/server/heartbeat', {
      serverId: 'mkrp-test', instanceId, sequence: sequence++, sentAt: Math.floor(Date.now() / 1000), players
    }, true);
  }
  async function authCode(username, playerId, code) {
    return post('/api/server/auth-code', { username, playerId, code }, true);
  }
  return { app, base, post, heartbeat, authCode, close: () => app.close() };
}

function player(overrides = {}) {
  return {
    name: 'Test_Player', playerId: 3, level: 5, reg: 1, loggedIn: true,
    organization: 12, mute: 0, voiceMute: 0, x: 10, y: 20, z: 5,
    interior: 0, virtualWorld: 0, ...overrides
  };
}

test('health endpoint returns OK and Render-compatible server starts', async t => {
  const s = await setup(); t.after(s.close);
  const r = await fetch(s.base + '/healthz');
  assert.equal(r.status, 200);
  assert.equal((await r.json()).ok, true);
});

test('heartbeat rejects missing/invalid API token and accepts authenticated snapshot', async t => {
  const s = await setup(); t.after(s.close);
  const payload = { serverId: 'mkrp-test', instanceId: 'test-instance-0001', sequence: 0, sentAt: Math.floor(Date.now() / 1000), players: [player()] };
  const bad = await s.post('/api/server/heartbeat', payload, false);
  assert.equal(bad.status, 401);
  const good = await s.heartbeat([player()]);
  assert.equal(good.status, 200);
  assert.equal((await good.json()).received, 1);
  const status = await (await fetch(s.base + '/api/status')).json();
  assert.equal(status.integrationOnline, true);
  assert.equal(status.onlinePlayers, 1);
});

test('heartbeat rejects duplicate sequence and malformed player data', async t => {
  const s = await setup(); t.after(s.close);
  assert.equal((await s.heartbeat([player()])).status, 200);
  const duplicate = await s.post('/api/server/heartbeat', {
    serverId: 'mkrp-test', instanceId: 'test-instance-0001', sequence: 0, sentAt: Math.floor(Date.now() / 1000), players: [player()]
  }, true);
  assert.equal(duplicate.status, 409);
  const malformed = await s.post('/api/server/heartbeat', {
    serverId: 'mkrp-test', instanceId: 'test-instance-0001', sequence: 1, sentAt: Math.floor(Date.now() / 1000), players: [player({ x: 'NaN' })]
  }, true);
  assert.equal(malformed.status, 400);
});

test('one-time game code logs in once; WebSocket receives authenticated welcome', async t => {
  const s = await setup(); t.after(s.close);
  await s.heartbeat([player()]);
  assert.equal((await s.authCode('Test_Player', 3, '12345678')).status, 200);
  const login = await s.post('/api/login', { username: 'Test_Player', code: '12345678' });
  assert.equal(login.status, 200);
  const data = await login.json();
  assert.ok(data.token);
  assert.deepEqual(data.iceServers, [{ urls: 'stun:stun.example.test:3478' }]);
  const secondLogin = await s.post('/api/login', { username: 'Test_Player', code: '12345678' });
  assert.equal(secondLogin.status, 401);
  const ws = new WebSocket(s.base.replace('http:', 'ws:') + '/ws', { headers: { 'x-forwarded-proto': 'https' } });
  const welcome = new Promise((resolve, reject) => {
    ws.once('error', reject);
    ws.on('message', raw => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'welcome') resolve(msg);
    });
  });
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  ws.send(JSON.stringify({ type: 'auth', token: data.token }));
  const msg = await welcome;
  assert.equal(msg.organization, 12);
  ws.close();
});

test('mute and offline players cannot receive a login code', async t => {
  const s = await setup(); t.after(s.close);
  await s.heartbeat([player({ mute: 1 })]);
  assert.equal((await s.authCode('Test_Player', 3, '12345678')).status, 403);
  await s.heartbeat([]);
  assert.equal((await s.authCode('Test_Player', 3, '12345678')).status, 403);
});

test('stale heartbeat removes online players', async t => {
  const s = await setup(); t.after(s.close);
  await s.heartbeat([player()]);
  await new Promise(resolve => setTimeout(resolve, 7200));
  const status = await (await fetch(s.base + '/api/status')).json();
  assert.equal(status.integrationOnline, false);
  assert.equal(status.onlinePlayers, 0);
});
