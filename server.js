'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, 'public');
const MAX_BODY = 256 * 1024;
const MAX_PLAYERS = 100;
const NICK_RE = /^[A-Za-z0-9_\[\]()@$.-]{1,24}$/;

function intEnv(env, key, fallback, min, max) {
  const n = Number(env[key] ?? fallback);
  return Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function makeConfig(env = process.env) {
  return {
    host: env.HOST || '0.0.0.0',
    port: intEnv(env, 'PORT', 10000, 1, 65535),
    serverId: env.SERVER_ID || 'mkrp-br9lo-8424',
    serverToken: env.VOICE_SERVER_TOKEN || '',
    trustProxy: env.TRUST_PROXY === 'true',
    requireHttps: env.REQUIRE_HTTPS !== 'false',
    voiceRadius: Number.isFinite(Number(env.VOICE_RADIUS)) ? Math.max(1, Math.min(100, Number(env.VOICE_RADIUS))) : 20,
    staleMs: intEnv(env, 'ONLINE_STALE_MS', 6000, 2500, 30000),
    sessionTtlMs: intEnv(env, 'SESSION_TTL_SECONDS', 3600, 300, 86400) * 1000,
    loginWindowMs: intEnv(env, 'LOGIN_WINDOW_MS', 900000, 60000, 3600000),
    maxLoginAttempts: intEnv(env, 'MAX_LOGIN_ATTEMPTS', 5, 3, 20),
    stunUrls: String(env.STUN_URLS || 'stun:stun.l.google.com:19302').split(',').map(x => x.trim()).filter(Boolean),
    turnUrls: String(env.TURN_URLS || '').split(',').map(x => x.trim()).filter(Boolean),
    turnSecret: env.TURN_SHARED_SECRET || '',
    turnTtlSeconds: intEnv(env, 'TURN_CREDENTIAL_TTL_SECONDS', 3600, 300, 86400),
    production: env.NODE_ENV === 'production'
  };
}

function safeEqual(a, b) {
  const aa = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return aa.length === bb.length && aa.length > 0 && crypto.timingSafeEqual(aa, bb);
}

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer'
  });
  res.end(payload);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    let tooLarge = false;
    req.on('data', chunk => {
      if (tooLarge) return;
      data += chunk.toString('utf8');
      if (Buffer.byteLength(data) > MAX_BODY) {
        tooLarge = true;
        reject(new Error('Request body too large'));
        req.resume();
      }
    });
    req.on('end', () => {
      if (tooLarge) return;
      try { resolve(JSON.parse(data || '{}')); }
      catch { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function validNick(name) {
  return typeof name === 'string' && NICK_RE.test(name);
}

function playerEligible(p) {
  return !!p && p.loggedIn === true && Number(p.reg) === 1 && Number(p.level) >= 3 &&
    Number(p.mute) === 0 && Number(p.voiceMute || 0) === 0;
}

function normalizePlayer(p) {
  if (!p || !validNick(p.name)) return null;
  const playerId = Number(p.playerId);
  const level = Number(p.level);
  const reg = Number(p.reg);
  const organization = Number(p.organization || 0);
  const mute = Number(p.mute || 0);
  const voiceMute = Number(p.voiceMute || 0);
  const x = Number(p.x), y = Number(p.y), z = Number(p.z);
  const interior = Number(p.interior), virtualWorld = Number(p.virtualWorld);
  if (!Number.isInteger(playerId) || playerId < 0 || playerId >= MAX_PLAYERS ||
      !Number.isFinite(level) || !Number.isFinite(reg) || !Number.isFinite(organization) ||
      !Number.isFinite(mute) || !Number.isFinite(voiceMute) ||
      ![x, y, z, interior, virtualWorld].every(Number.isFinite)) return null;
  return {
    name: p.name,
    playerId,
    level: Math.max(0, Math.min(100000, level)),
    reg: reg === 1 ? 1 : 0,
    loggedIn: p.loggedIn === true || p.loggedIn === 1,
    organization: Math.max(0, Math.trunc(organization)),
    mute: Math.trunc(mute),
    voiceMute: Math.trunc(voiceMute),
    x, y, z,
    interior: Math.trunc(interior),
    virtualWorld: Math.trunc(virtualWorld),
    seenAt: Date.now()
  };
}

function makeIceServers(config, username) {
  const servers = config.stunUrls.map(url => ({ urls: url }));
  if (config.turnUrls.length && config.turnSecret) {
    const expiry = Math.floor(Date.now() / 1000) + config.turnTtlSeconds;
    const turnUsername = `${expiry}:${username}`;
    const credential = crypto.createHmac('sha1', config.turnSecret).update(turnUsername).digest('base64');
    servers.push({ urls: config.turnUrls, username: turnUsername, credential });
  }
  return servers;
}

function createVoiceServer(options = {}) {
  const config = options.config || makeConfig(options.env || process.env);
  if (!config.serverToken || Buffer.byteLength(config.serverToken) < 32) {
    if (config.production) throw new Error('VOICE_SERVER_TOKEN must be set to a random secret of at least 32 bytes.');
  }

  const online = new Map();
  const sessions = new Map();
  const sockets = new Map();
  const loginCodes = new Map();
  const loginLimits = new Map();
  const codeLimits = new Map();
  let integrationLastSeen = 0;
  let heartbeatInstance = '';
  let heartbeatSequence = -1;
  let heartbeatSentAt = 0;
  let pruneTimer = null;
  let limitsTimer = null;

  const log = msg => process.stdout.write(`[MKRP Voice] ${msg}\n`);
  const integrationOnline = () => Date.now() - integrationLastSeen <= config.staleMs;
  const findOnline = username => integrationOnline() ? online.get(username.toLowerCase()) || null : null;
  const getCurrentPlayer = session => {
    const player = findOnline(session.username);
    return playerEligible(player) ? player : null;
  };

  function secureRequest(req) {
    if (req.socket.encrypted) return true;
    return config.trustProxy && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
  }

  function apiAuthorized(req) {
    const header = String(req.headers.authorization || '');
    if (!header.startsWith('Bearer ')) return false;
    return safeEqual(header.slice(7), config.serverToken);
  }

  function rateLimit(map, key, max) {
    const now = Date.now();
    let item = map.get(key);
    if (!item || now - item.start >= config.loginWindowMs) item = { start: now, count: 0 };
    item.count++;
    map.set(key, item);
    return item.count <= max;
  }

  function distance(a, b) {
    const dx = a.x - b.x, dy = a.y - b.y, dz = a.z - b.z;
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  }

  function localCanHear(a, b) {
    if (!playerEligible(a) || !playerEligible(b)) return false;
    if (a.interior !== b.interior || a.virtualWorld !== b.virtualWorld) return false;
    return distance(a, b) <= config.voiceRadius;
  }

  function sessionCanHear(listenerSession, speakerSession) {
    const listener = getCurrentPlayer(listenerSession);
    const speaker = getCurrentPlayer(speakerSession);
    if (!listener || !speaker) return false;
    if (listenerSession.voiceMode === 'org') {
      return listener.organization > 0 && listener.organization === speaker.organization;
    }
    const local = localCanHear(listener, speaker);
    if (listenerSession.voiceMode === 'hybrid') {
      return local || listenerSession.contacts.has(speaker.name.toLowerCase());
    }
    return local;
  }

  function canExchange(a, b) {
    return sessionCanHear(a, b) || sessionCanHear(b, a);
  }

  function send(ws, data) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
  }

  function peerListFor(session) {
    if (!getCurrentPlayer(session)) return [];
    const list = [];
    for (const [ws, otherSession] of sockets) {
      if (ws === session.ws) continue;
      const other = getCurrentPlayer(otherSession);
      if (!other) continue;
      const canHear = sessionCanHear(session, otherSession);
      const otherCanHear = sessionCanHear(otherSession, session);
      if (!canHear && !otherCanHear) continue;
      list.push({
        id: otherSession.peerId,
        name: other.name,
        level: other.level,
        talking: !!otherSession.talking,
        canHear,
        otherCanHear,
        channel: canHear && otherCanHear ? 'Двонасочно' : (canHear ? 'Слушаш' : 'Те слуша')
      });
    }
    return list;
  }

  function broadcastPeerLists() {
    for (const [ws, session] of sockets) send(ws, { type: 'peers', peers: peerListFor(session) });
  }

  function closeSocket(ws, code = 4001, reason = 'Voice permission revoked') {
    const session = sockets.get(ws);
    if (session) {
      sockets.delete(ws);
      session.ws = null;
      session.talking = false;
    }
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close(code, reason);
  }

  function prune() {
    const now = Date.now();
    if (now - integrationLastSeen > config.staleMs) {
      if (online.size) online.clear();
      for (const [token, session] of sessions) {
        sessions.delete(token);
        if (session.ws) closeSocket(session.ws, 4003, 'Game server heartbeat expired');
      }
    } else {
      for (const [token, session] of sessions) {
        if (session.expiresAt <= now || !getCurrentPlayer(session)) {
          sessions.delete(token);
          if (session.ws) closeSocket(session.ws, 4003, 'Player offline or voice permission revoked');
        }
      }
    }
    for (const [key, item] of loginCodes) if (item.expiresAt <= now) loginCodes.delete(key);
    broadcastPeerLists();
  }

  function closeAll() {
    if (pruneTimer) clearInterval(pruneTimer);
    if (limitsTimer) clearInterval(limitsTimer);
    for (const ws of sockets.keys()) closeSocket(ws, 1001, 'Server shutting down');
  }

  async function handleHeartbeat(req, res) {
    if (config.requireHttps && !secureRequest(req)) return json(res, 426, { error: 'HTTPS required.' });
    if (!apiAuthorized(req)) return json(res, 401, { error: 'Unauthorized.' });
    let body;
    try { body = await readJson(req); } catch { return json(res, 400, { error: 'Invalid JSON payload.' }); }
    if (body.serverId !== config.serverId || typeof body.instanceId !== 'string' || body.instanceId.length < 8 || body.instanceId.length > 80 ||
        !Number.isInteger(body.sequence) || body.sequence < 0 || !Number.isFinite(Number(body.sentAt)) || !Array.isArray(body.players) || body.players.length > MAX_PLAYERS) {
      return json(res, 400, { error: 'Invalid heartbeat schema.' });
    }
    const rawSentAt = Number(body.sentAt);
    const sentAt = rawSentAt < 100000000000 ? rawSentAt * 1000 : rawSentAt;
    if (!Number.isFinite(sentAt) || Math.abs(Date.now() - sentAt) > 60000 || sentAt < heartbeatSentAt) return json(res, 409, { error: 'Stale or out-of-order heartbeat.' });
    if (body.instanceId === heartbeatInstance && body.sequence <= heartbeatSequence) return json(res, 409, { error: 'Duplicate heartbeat sequence.' });
    const next = new Map();
    for (const raw of body.players) {
      const p = normalizePlayer(raw);
      if (!p) return json(res, 400, { error: 'Invalid player record.' });
      const key = p.name.toLowerCase();
      if (next.has(key)) return json(res, 400, { error: 'Duplicate player name.' });
      next.set(key, p);
    }
    online.clear();
    for (const [key, p] of next) online.set(key, p);
    heartbeatInstance = body.instanceId;
    heartbeatSequence = body.sequence;
    heartbeatSentAt = sentAt;
    integrationLastSeen = Date.now();
    broadcastPeerLists();
    return json(res, 200, { ok: true, received: online.size, serverReceivedAt: integrationLastSeen });
  }

  async function handleAuthCode(req, res) {
    if (config.requireHttps && !secureRequest(req)) return json(res, 426, { error: 'HTTPS required.' });
    if (!apiAuthorized(req)) return json(res, 401, { error: 'Unauthorized.' });
    let body;
    try { body = await readJson(req); } catch { return json(res, 400, { error: 'Invalid JSON payload.' }); }
    const username = String(body.username || '');
    const code = String(body.code || '');
    const playerId = Number(body.playerId);
    if (!validNick(username) || !/^\d{8}$/.test(code) || !Number.isInteger(playerId) || playerId < 0 || playerId >= MAX_PLAYERS) {
      return json(res, 400, { error: 'Invalid authentication code payload.' });
    }
    const live = findOnline(username);
    if (!playerEligible(live) || live.playerId !== playerId) return json(res, 403, { error: 'Player is not eligible for voice.' });
    const rateKey = username.toLowerCase();
    if (!rateLimit(codeLimits, rateKey, 3)) return json(res, 429, { error: 'Too many code requests.' });
    const expiresAt = Date.now() + 90000;
    const hash = crypto.createHash('sha256').update(code).digest('hex');
    loginCodes.set(rateKey, { hash, expiresAt, playerId });
    return json(res, 200, { ok: true, expiresAt });
  }

  async function handleLogin(req, res) {
    if (config.requireHttps && !secureRequest(req)) return json(res, 426, { error: 'HTTPS е задолжителен.' });
    let body;
    try { body = await readJson(req); } catch { return json(res, 400, { error: 'Невалидно барање.' }); }
    const username = String(body.username || '').trim();
    const code = String(body.code || '').trim();
    if (!validNick(username) || !/^\d{8}$/.test(code)) return json(res, 400, { error: 'Внеси го точниот Nickname и осумцифрениот код од играта.' });
    const forwarded = config.trustProxy ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() : '';
    const ip = (forwarded || req.socket.remoteAddress || 'unknown').slice(0, 64);
    if (!rateLimit(loginLimits, `${ip}:${username.toLowerCase()}`, config.maxLoginAttempts)) return json(res, 429, { error: 'Премногу обиди. Обиди се повторно подоцна.' });
    const key = username.toLowerCase();
    const stored = loginCodes.get(key);
    const hash = crypto.createHash('sha256').update(code).digest('hex');
    if (!stored || stored.expiresAt <= Date.now() || !safeEqual(stored.hash, hash)) return json(res, 401, { error: 'Кодот е погрешен или истечен. Побарај нов код во играта.' });
    const live = findOnline(username);
    if (!playerEligible(live) || live.playerId !== stored.playerId) {
      loginCodes.delete(key);
      return json(res, 403, { error: 'Мора да бидеш online, најавен и без mute во MKRP.' });
    }
    loginCodes.delete(key); // one-time use
    loginLimits.delete(`${ip}:${key}`);
    const token = crypto.randomBytes(32).toString('base64url');
    const session = {
      token, username: live.name, expiresAt: Date.now() + config.sessionTtlMs,
      ws: null, peerId: crypto.randomUUID(), talking: false, voiceMode: 'local', contacts: new Set()
    };
    sessions.set(token, session);
    return json(res, 200, {
      token,
      expiresAt: session.expiresAt,
      player: { username: live.name, level: live.level },
      iceServers: makeIceServers(config, live.name)
    });
  }

  const server = http.createServer(async (req, res) => {
    let pathname;
    try { pathname = new URL(req.url, 'http://localhost').pathname; }
    catch { return json(res, 400, { error: 'Bad request.' }); }
    if (req.method === 'GET' && pathname === '/healthz') return json(res, 200, { ok: true, service: 'mkrp-voice' });
    if (req.method === 'GET' && pathname === '/api/status') {
      const fresh = integrationOnline();
      return json(res, 200, { integrationOnline: fresh, onlinePlayers: fresh ? online.size : 0, voiceRadius: config.voiceRadius, authentication: 'game-issued-one-time-code' });
    }
    if (req.method === 'POST' && pathname === '/api/server/heartbeat') return handleHeartbeat(req, res);
    if (req.method === 'POST' && pathname === '/api/server/auth-code') return handleAuthCode(req, res);
    if (req.method === 'POST' && pathname === '/api/login') return handleLogin(req, res);
    if (req.method === 'POST' && pathname === '/api/logout') {
      if (config.requireHttps && !secureRequest(req)) return json(res, 426, { error: 'HTTPS е задолжителен.' });
      let body;
      try { body = await readJson(req); } catch { return json(res, 400, { error: 'Невалидно барање.' }); }
      const session = sessions.get(String(body.token || ''));
      if (session) {
        sessions.delete(session.token);
        if (session.ws) closeSocket(session.ws, 4003, 'Logged out');
      }
      return json(res, 200, { ok: true });
    }
    if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed.' });
    return serveStatic(req, res, pathname);
  });

  function serveStatic(req, res, pathname) {
    let decoded;
    try { decoded = decodeURIComponent(pathname); } catch { return json(res, 400, { error: 'Bad path.' }); }
    const relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
    const file = path.resolve(ROOT, relative);
    if (!file.startsWith(ROOT + path.sep) && file !== path.join(ROOT, 'index.html')) return json(res, 403, { error: 'Forbidden.' });
    fs.readFile(file, (err, data) => {
      if (err) return json(res, 404, { error: 'Not found.' });
      const ext = path.extname(file).toLowerCase();
      const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };
      res.writeHead(200, {
        'Content-Type': types[ext] || 'application/octet-stream',
        'Content-Length': data.length,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'self'; connect-src 'self' ws: wss:; media-src 'self' blob:; style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"
      });
      res.end(data);
    });
  }

  const wss = new WebSocket.Server({ noServer: true, maxPayload: 65536, perMessageDeflate: false });
  server.on('upgrade', (req, socket, head) => {
    let pathname;
    try { pathname = new URL(req.url, 'http://localhost').pathname; } catch { socket.destroy(); return; }
    if (pathname !== '/ws' || (config.requireHttps && !secureRequest(req))) { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
  });

  wss.on('connection', ws => {
    let authenticated = false;
    const authTimeout = setTimeout(() => { if (!authenticated) ws.close(4001, 'Authentication required'); }, 5000);
    ws.on('message', raw => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (!authenticated) {
        if (msg.type !== 'auth' || typeof msg.token !== 'string') return ws.close(4001, 'Authentication required');
        const session = sessions.get(msg.token);
        if (!session || session.expiresAt <= Date.now() || !getCurrentPlayer(session)) return ws.close(4003, 'Invalid or expired session');
        if (session.ws && session.ws !== ws) closeSocket(session.ws, 4004, 'Session replaced');
        session.ws = ws;
        session.talking = false;
        session.voiceMode = 'local';
        session.contacts = new Set();
        session.peerId = crypto.randomUUID();
        sockets.set(ws, session);
        authenticated = true;
        clearTimeout(authTimeout);
        const p = getCurrentPlayer(session);
        send(ws, { type: 'welcome', id: session.peerId, expiresAt: session.expiresAt, organization: Number(p.organization || 0) });
        broadcastPeerLists();
        return;
      }
      const session = sockets.get(ws);
      if (!session) return ws.close(4003, 'Session revoked');
      if (!getCurrentPlayer(session)) return closeSocket(ws, 4003, 'Player offline or voice permission revoked');
      if (msg.type === 'talking') {
        session.talking = !!msg.value;
        broadcastPeerLists();
        return;
      }
      if (msg.type === 'set-mode') {
        const current = getCurrentPlayer(session);
        let mode = ['local', 'org', 'hybrid'].includes(msg.mode) ? msg.mode : 'local';
        if (mode === 'org' && (!current || current.organization <= 0)) mode = 'local';
        const contacts = new Set();
        const rawContacts = Array.isArray(msg.contacts) ? msg.contacts : [];
        for (const value of rawContacts.slice(0, 30)) {
          const nick = String(value || '').trim();
          if (validNick(nick) && nick.toLowerCase() !== session.username.toLowerCase()) contacts.add(nick.toLowerCase());
        }
        session.voiceMode = mode;
        session.contacts = contacts;
        send(ws, { type: 'mode-saved', mode, contacts: [...contacts], organization: current.organization });
        broadcastPeerLists();
        return;
      }
      if (['offer', 'answer', 'ice'].includes(msg.type) && typeof msg.to === 'string') {
        const targetEntry = [...sockets.entries()].find(([, targetSession]) => targetSession.peerId === msg.to);
        if (!targetEntry) return;
        const [targetWs, targetSession] = targetEntry;
        if (!getCurrentPlayer(targetSession) || !canExchange(session, targetSession)) {
          send(ws, { type: 'revoke', id: msg.to });
          return;
        }
        const forwarded = { type: msg.type, from: session.peerId };
        if (msg.type === 'offer' || msg.type === 'answer') {
          if (!msg.description || typeof msg.description.sdp !== 'string' || msg.description.sdp.length > 50000) return;
          forwarded.description = msg.description;
        } else {
          if (!msg.candidate || typeof msg.candidate.candidate !== 'string' || msg.candidate.candidate.length > 4096) return;
          forwarded.candidate = msg.candidate;
        }
        send(targetWs, forwarded);
      }
    });
    ws.on('close', () => {
      clearTimeout(authTimeout);
      const session = sockets.get(ws);
      if (session) {
        sockets.delete(ws);
        session.ws = null;
        session.talking = false;
        broadcastPeerLists();
      }
    });
    ws.on('error', () => closeSocket(ws));
  });

  if (options.startTimers !== false) {
    pruneTimer = setInterval(prune, 1000);
    limitsTimer = setInterval(() => {
      const now = Date.now();
      for (const map of [loginLimits, codeLimits]) {
        for (const [key, item] of map) if (now - item.start > config.loginWindowMs) map.delete(key);
      }
    }, 60000);
    pruneTimer.unref();
    limitsTimer.unref();
  }

  return {
    server, wss, config,
    state: { online, sessions, loginCodes, get integrationLastSeen() { return integrationLastSeen; } },
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.host, () => {
        server.removeListener('error', reject);
        log(`Listening on http://${config.host}:${server.address().port}`);
        log(`Heartbeat API: /api/server/heartbeat (server ID: ${config.serverId})`);
        log(`Account files: disabled; authentication: game-issued one-time code`);
        resolve(server.address());
      });
    }),
    close: async () => {
      closeAll();
      for (const ws of wss.clients) { try { ws.terminate(); } catch {} }
      if (server.listening) await new Promise(resolve => server.close(resolve));
    }
  };
}

if (require.main === module) {
  const config = makeConfig(process.env);
  const app = createVoiceServer({ config });
  app.listen().catch(err => { process.stderr.write(`[MKRP Voice] Startup failed: ${err.message}\n`); process.exit(1); });
  process.on('SIGTERM', () => app.close().then(() => process.exit(0)));
  process.on('SIGINT', () => app.close().then(() => process.exit(0)));
}

module.exports = { createVoiceServer, makeConfig, normalizePlayer, playerEligible };
