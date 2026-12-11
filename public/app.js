'use strict';
const $ = id => document.getElementById(id);
const joinPanel = $('joinPanel');
const voicePanel = $('voicePanel');
let ws = null;
let sessionToken = null;
let myId = null;
let localStream = null;
let audioContext = null;
let analyser = null;
let source = null;
let raf = 0;
let peers = new Map();
let peerData = new Map();
let loggedIn = false;
let currentUsername = '';
let organizationId = 0;
let voiceMode = 'local';
let contacts = [];
let rtcConfig = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
const send = data => { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data)); };
const contactStorageKey = () => `mkrp_voice_contacts_${currentUsername.toLowerCase()}`;
const modeStorageKey = () => `mkrp_voice_mode_${currentUsername.toLowerCase()}`;
const validNick = value => /^[A-Za-z0-9_\[\]()@$.-]{1,24}$/.test(value);

function loadPreferences() {
  try {
    const savedContacts = JSON.parse(localStorage.getItem(contactStorageKey()) || '[]');
    contacts = Array.isArray(savedContacts) ? [...new Set(savedContacts.filter(n => typeof n === 'string' && validNick(n) && n.toLowerCase() !== currentUsername.toLowerCase()))].slice(0, 30) : [];
    const savedMode = localStorage.getItem(modeStorageKey());
    voiceMode = ['local', 'org', 'hybrid'].includes(savedMode) ? savedMode : 'local';
  } catch { contacts = []; voiceMode = 'local'; }
  if (voiceMode === 'org' && organizationId <= 0) voiceMode = 'local';
  document.querySelectorAll('input[name="voiceMode"]').forEach(input => { input.checked = input.value === voiceMode; });
  renderContacts();
  updateContactTools();
  $('orgMode').disabled = organizationId <= 0;
  $('orgModeHint').textContent = organizationId > 0 ? `Твоја организација: #${organizationId}` : 'Оваа опција е достапна само за членови/лидери на организација.';
}

function savePreferences() {
  try {
    localStorage.setItem(contactStorageKey(), JSON.stringify(contacts));
    localStorage.setItem(modeStorageKey(), voiceMode);
  } catch { $('contactMessage').textContent = 'Browser-от не дозволува зачувување на поставките.'; }
}

function sendMode() {
  send({ type: 'set-mode', mode: voiceMode, contacts });
}

function updateContactTools() {
  $('contactTools').classList.toggle('hidden', voiceMode !== 'hybrid');
}

function renderContacts() {
  const root = $('contacts');
  root.replaceChildren();
  if (!contacts.length) {
    const p = document.createElement('p'); p.className = 'hint'; p.textContent = 'Немаш додадено контакти.'; root.append(p); return;
  }
  for (const nick of contacts) {
    const item = document.createElement('div'); item.className = 'contact';
    const name = document.createElement('b'); name.textContent = nick;
    const remove = document.createElement('button'); remove.type = 'button'; remove.textContent = 'ОТСТРАНИ';
    remove.addEventListener('click', () => {
      contacts = contacts.filter(value => value.toLowerCase() !== nick.toLowerCase());
      savePreferences(); renderContacts(); sendMode();
    });
    item.append(name, remove); root.append(item);
  }
}

function addContact() {
  const input = $('contactNick');
  const nick = input.value.trim();
  $('contactMessage').textContent = '';
  if (!validNick(nick)) { $('contactMessage').textContent = 'Внеси валиден Nickname (1–24 знаци).'; return; }
  if (nick.toLowerCase() === currentUsername.toLowerCase()) { $('contactMessage').textContent = 'Не можеш да го додадеш сопствениот Nickname.'; return; }
  if (contacts.some(value => value.toLowerCase() === nick.toLowerCase())) { $('contactMessage').textContent = 'Овој играч веќе е во листата.'; return; }
  if (contacts.length >= 30) { $('contactMessage').textContent = 'Можеш да додадеш најмногу 30 контакти.'; return; }
  contacts.push(nick); input.value = ''; savePreferences(); renderContacts(); sendMode();
  $('contactMessage').textContent = 'Контактот е додаден. Ќе се поврзе кога ќе биде online.';
}

async function refreshServerStatus() {
  try {
    const r = await fetch('/api/status', { cache: 'no-store' });
    const s = await r.json();
    $('serverStatus').textContent = s.integrationOnline
      ? `MKRP bridge: ONLINE • ${s.onlinePlayers} поврзани играчи`
      : 'MKRP bridge: WAITING • стартувај го SA-MP GameMode со Voice bridge';
    $('serverStatus').classList.toggle('ok', !!s.integrationOnline);
  } catch { $('serverStatus').textContent = 'Node серверот не е достапен.'; }
}

function renderPlayers() {
  const items = [...peerData.values()];
  $('players').replaceChildren();
  if (!items.length) {
    const p = document.createElement('p'); p.className = 'hint';
    p.textContent = voiceMode === 'org' ? 'Нема други поврзани членови од твојата организација.' : 'Нема поврзани играчи за избраниот радио режим.';
    $('players').append(p); return;
  }
  for (const p of items) {
    const div = document.createElement('div'); div.className = 'player';
    const left = document.createElement('div');
    const name = document.createElement('b'); name.textContent = p.name;
    const sub = document.createElement('small'); sub.textContent = `Level ${p.level}`;
    left.append(name, sub);
    const right = document.createElement('span'); right.className = 'status' + (p.talking ? ' talking' : '');
    right.textContent = p.talking ? `ЗБОРУВА • ${p.channel || 'VOICE'}` : (p.channel || 'ПОВРЗАН');
    div.append(left, right); $('players').append(div);
  }
}

function removePeer(id) {
  const entry = peers.get(id);
  if (!entry) return;
  entry.pc.ontrack = null;
  entry.pc.close();
  entry.audio.pause();
  entry.audio.srcObject = null;
  entry.audio.remove();
  peers.delete(id);
  peerData.delete(id);
  renderPlayers();
}

function makePeer(id) {
  if (peers.has(id)) return peers.get(id);
  const pc = new RTCPeerConnection(rtcConfig);
  if (localStream) localStream.getTracks().forEach(track => pc.addTrack(track, localStream));
  const audio = document.createElement('audio');
  audio.autoplay = true; audio.playsInline = true;
  audio.muted = peerData.get(id)?.canHear !== true;
  $('audioBin').append(audio);
  const entry = { pc, audio };
  peers.set(id, entry);
  pc.ontrack = event => { audio.srcObject = event.streams[0]; audio.play().catch(() => {}); };
  pc.onicecandidate = event => { if (event.candidate) send({ type: 'ice', to: id, candidate: event.candidate }); };
  pc.onconnectionstatechange = () => {
    if (['failed', 'closed', 'disconnected'].includes(pc.connectionState)) removePeer(id);
  };
  return entry;
}

async function negotiate(id) {
  const entry = makePeer(id);
  try {
    const offer = await entry.pc.createOffer();
    await entry.pc.setLocalDescription(offer);
    send({ type: 'offer', to: id, description: entry.pc.localDescription });
  } catch (error) { console.error('WebRTC offer failed', error); }
}

async function startMic() {
  localStream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false
  });
  localStream.getAudioTracks().forEach(track => { track.enabled = false; });
  audioContext = new (window.AudioContext || window.webkitAudioContext)();
  source = audioContext.createMediaStreamSource(localStream);
  analyser = audioContext.createAnalyser(); analyser.fftSize = 1024; source.connect(analyser);
  const samples = new Uint8Array(analyser.fftSize);
  let active = false, above = 0, below = 0;
  const threshold = 0.035, hangover = 12;
  const loop = () => {
    if (!loggedIn || !analyser) return;
    analyser.getByteTimeDomainData(samples);
    let sum = 0;
    for (const value of samples) { const n = (value - 128) / 128; sum += n * n; }
    const rms = Math.sqrt(sum / samples.length);
    $('meterFill').style.width = `${Math.min(100, rms * 260)}%`;
    if (rms > threshold) { above++; below = 0; } else { below++; above = 0; }
    if (!active && above >= 3) { active = true; localStream.getAudioTracks()[0].enabled = true; send({ type: 'talking', value: true }); }
    if (active && below >= hangover) { active = false; localStream.getAudioTracks()[0].enabled = false; send({ type: 'talking', value: false }); }
    $('micStatus').textContent = active ? 'Говорот е детектиран' : 'Микрофонот чека говор';
    $('talkBadge').textContent = active ? 'ЗБОРУВАШ' : 'ТИШИНА';
    $('talkBadge').classList.toggle('active', active);
    raf = requestAnimationFrame(loop);
  };
  loop();
}

function handlePeers(list) {
  const next = new Map(list.map(peer => [peer.id, peer]));
  for (const id of peers.keys()) if (!next.has(id)) removePeer(id);
  peerData = next;
  for (const [id, entry] of peers) entry.audio.muted = next.get(id)?.canHear !== true;
  renderPlayers();
  for (const id of next.keys()) if (!peers.has(id) && myId && myId < id) negotiate(id);
}

async function handleMessage(message) {
  const m = JSON.parse(message.data);
  if (m.type === 'welcome') {
    myId = m.id; organizationId = Number(m.organization || 0); loadPreferences(); joinPanel.classList.add('hidden'); voicePanel.classList.remove('hidden');
    $('connection').textContent = 'ПОВРЗАН'; $('connection').classList.add('connected');
    $('whoami').textContent = `Најавен како ${currentUsername} • MKRP Voice`;
    sendMode();
  } else if (m.type === 'peers') {
    handlePeers(m.peers || []);
  } else if (m.type === 'mode-saved') {
    $('contactMessage').textContent = 'Радио поставките се активни.';
  } else if (m.type === 'revoke') {
    removePeer(m.id);
  } else if (m.type === 'offer') {
    const entry = makePeer(m.from);
    await entry.pc.setRemoteDescription(m.description);
    const answer = await entry.pc.createAnswer();
    await entry.pc.setLocalDescription(answer);
    send({ type: 'answer', to: m.from, description: entry.pc.localDescription });
  } else if (m.type === 'answer') {
    const entry = peers.get(m.from);
    if (entry) await entry.pc.setRemoteDescription(m.description);
  } else if (m.type === 'ice') {
    const entry = peers.get(m.from);
    if (entry && m.candidate) { try { await entry.pc.addIceCandidate(m.candidate); } catch (error) { console.warn(error); } }
  }
}

async function connectSocket() {
  return new Promise((resolve, reject) => {
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(`${protocol}//${location.host}/ws`);
    ws.onopen = () => send({ type: 'auth', token: sessionToken });
    ws.onmessage = async event => {
      try { await handleMessage(event); if (myId) resolve(); }
      catch (error) { console.error(error); }
    };
    ws.onerror = () => reject(new Error('Не можам да се поврзам со Voice серверот.'));
    ws.onclose = event => {
      if (loggedIn) {
        loggedIn = false;
        stopMedia();
        $('connection').textContent = 'ПРЕКИНАТ';
        $('connection').classList.remove('connected');
        if (event.code === 4003) $('loginError').textContent = 'Voice дозволата е прекината: играчот е offline, mute-нат или повеќе не е најавен.';
        joinPanel.classList.remove('hidden'); voicePanel.classList.add('hidden');
        sessionToken = null;
      }
    };
  });
}

async function doLogin(event) {
  event.preventDefault();
  $('loginError').textContent = '';
  $('loginButton').disabled = true;
  const username = $('username').value.trim();
  const code = $('voiceCode').value.trim();
  currentUsername = username;
  loadPreferences();
  try {
    const response = await fetch('/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, code }), cache: 'no-store'
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Најавата не успеа.');
    sessionToken = result.token;
    $('voiceCode').value = '';
    if (Array.isArray(result.iceServers) && result.iceServers.length) rtcConfig = { iceServers: result.iceServers };
    await startMic();
    loggedIn = true;
    await connectSocket();
  } catch (error) {
    loggedIn = false;
    sessionToken = null;
    stopMedia();
    $('loginError').textContent = error.message;
    $('loginButton').disabled = false;
  }
}

function stopMedia() {
  if (raf) cancelAnimationFrame(raf);
  raf = 0;
  for (const id of [...peers.keys()]) removePeer(id);
  if (localStream) localStream.getTracks().forEach(track => track.stop());
  localStream = null; analyser = null; source = null;
  if (audioContext) audioContext.close().catch(() => {});
  audioContext = null;
}

async function leave() {
  const token = sessionToken;
  loggedIn = false;
  if (ws) { ws.onclose = null; ws.close(1000, 'Logout'); ws = null; }
  stopMedia();
  if (token) fetch('/api/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) }).catch(() => {});
  sessionToken = null; myId = null; peerData.clear();
  $('voiceCode').value = '';
  $('loginButton').disabled = false;
  $('connection').textContent = 'НЕПОВРЗАН'; $('connection').classList.remove('connected');
  joinPanel.classList.remove('hidden'); voicePanel.classList.add('hidden');
}

document.querySelectorAll('input[name="voiceMode"]').forEach(input => input.addEventListener('change', () => {
  if (!input.checked) return;
  if (input.value === 'org' && organizationId <= 0) { input.checked = false; return; }
  voiceMode = input.value;
  savePreferences(); updateContactTools(); renderPlayers(); sendMode();
}));
$('addContact').addEventListener('click', addContact);
$('contactNick').addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); addContact(); } });
$('loginForm').addEventListener('submit', doLogin);
$('leave').addEventListener('click', leave);
window.addEventListener('beforeunload', () => { if (ws) ws.close(); });
refreshServerStatus();
setInterval(refreshServerStatus, 3000);
