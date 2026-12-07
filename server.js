'use strict';
/* Domino online — room server.
   Node 18+. Dependencies: ws only.  Run: npm install && npm start  */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const Engine = require('./public/game.js');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const ROOM_TTL_MS = 2 * 60 * 60 * 1000;   // idle rooms die after 2h
const EMPTY_TTL_MS = 3 * 60 * 1000;       // a room with nobody connected dies after 3m
const BOT_DELAY_MS = 850;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

/* ---------------- static server ---------------- */

function serveFile(res, file) {
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('مش موجود'); return; }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  let url = decodeURIComponent((req.url || '/').split('?')[0]);
  if (url === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); return; }
  if (url === '/') url = '/index.html';
  if (url === '/game.js') { serveFile(res, path.join(__dirname, 'game.js')); return; }
  const rel = path.normalize(url).replace(/^(\.\.[/\\])+/, '');
  const file = path.join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end('forbidden'); return; }
  serveFile(res, file);
});

/* ---------------- rooms ---------------- */

const rooms = new Map();      // code -> room
const sockets = new Set();    // every open ws

function makeCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = '';
    for (let i = 0; i < 6; i++) code += A[Math.floor(Math.random() * A.length)];
  } while (rooms.has(code));
  return code;
}

function uid() { return crypto.randomBytes(9).toString('hex'); }

function newRoom(mode, isPrivate, hostPid, hostName) {
  const code = makeCode();
  const room = {
    code, mode, isPrivate: !!isPrivate, hostPid,
    phase: 'lobby',
    players: [],
    match: null,
    createdAt: Date.now(),
    touchedAt: Date.now(),
    botSeq: 0
  };
  rooms.set(code, room);
  return room;
}

function roomPlayers(room) {
  return room.players.map((p, i) => ({
    pid: p.pid, name: p.name, seat: i, connected: !!p.connected, isBot: !!p.isBot
  }));
}

function publicRoom(room) {
  const mode = Engine.MODES[room.mode];
  return {
    code: room.code,
    mode: room.mode,
    modeName: mode.name,
    capacity: mode.players,
    players: roomPlayers(room),
    isPrivate: room.isPrivate,
    phase: room.phase,
    hostPid: room.hostPid
  };
}

function lobbyList() {
  const out = [];
  rooms.forEach((room) => {
    if (room.isPrivate || room.phase !== 'lobby') return;
    const mode = Engine.MODES[room.mode];
    if (room.players.length >= mode.players) return;
    out.push({
      code: room.code, mode: room.mode, modeName: mode.name,
      count: room.players.length, capacity: mode.players
    });
  });
  return out.sort((a, b) => b.count - a.count).slice(0, 30);
}

function send(ws, msg) {
  if (ws && ws.readyState === 1) { try { ws.send(JSON.stringify(msg)); } catch (e) { /* gone */ } }
}

function broadcastRoom(room) {
  room.players.forEach((p, seat) => {
    if (!p.ws) return;
    send(p.ws, {
      t: 'state',
      room: publicRoom(room),
      you: seat,
      game: room.match ? Engine.viewFor(room.match, seat) : null
    });
  });
  broadcastLobby();
}

function broadcastLobby() {
  const list = lobbyList();
  sockets.forEach((ws) => { if (!ws.roomCode) send(ws, { t: 'rooms', rooms: list }); });
}

function fail(ws, message) { send(ws, { t: 'error', message }); }

/* ---------------- bots ---------------- */

function scheduleBots(room) {
  if (!room.match || room.match.phase !== 'playing') return;
  const seat = room.match.turn;
  const p = room.players[seat];
  if (!p || !p.isBot) return;
  if (room.botTimer) return;
  room.botTimer = setTimeout(() => {
    room.botTimer = null;
    if (!rooms.has(room.code) || !room.match || room.match.phase !== 'playing') return;
    const m = room.match;
    const s = m.turn;
    const bot = room.players[s];
    if (!bot || !bot.isBot) return;
    try {
      const hand = m.seats[s].hand;
      const playable = hand.filter((t) => Engine.endsFor(m, t).length > 0);
      if (playable.length) {
        playable.sort((a, b) => (b.a + b.b) - (a.a + a.b));
        const tile = playable[0];
        const ends = Engine.endsFor(m, tile);
        let end = ends[0];
        if (ends.length > 1 && ends[0] !== 'start') {
          // prefer the end that leaves a value the bot still holds
          const rest = hand.filter((t) => t.id !== tile.id);
          const holds = (v) => rest.some((t) => t.a === v || t.b === v);
          const leftNext = tile.a === m.leftEnd ? tile.b : tile.a;
          const rightNext = tile.b === m.rightEnd ? tile.a : tile.b;
          end = holds(leftNext) && !holds(rightNext) ? 'left' : 'right';
        }
        Engine.playTile(m, s, tile.id, end);
      } else if (m.boneyard.length) {
        Engine.drawTile(m, s);
      } else {
        Engine.passTurn(m, s);
      }
    } catch (e) {
      // never let a bot wedge the room: fall through to the next turn
      try { Engine.passTurn(m, s); } catch (e2) { /* ignore */ }
    }
    broadcastRoom(room);
    scheduleBots(room);
  }, BOT_DELAY_MS);
}

/* ---------------- websocket ---------------- */

const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (ws) => {
  ws.pid = null;
  ws.roomCode = null;
  sockets.add(ws);

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (e) { return; }
    if (!msg || typeof msg.t !== 'string') return;
    try { handle(ws, msg); } catch (e) { fail(ws, e.message || 'حصل خطأ'); }
  });

  ws.on('close', () => {
    sockets.delete(ws);
    const room = ws.roomCode && rooms.get(ws.roomCode);
    if (!room) return;
    const p = room.players.find((x) => x.pid === ws.pid);
    if (p && p.ws === ws) { p.connected = false; p.ws = null; }
    if (room.players.every((x) => !x.connected)) room.emptySince = Date.now();
    broadcastRoom(room);
  });

  send(ws, { t: 'rooms', rooms: lobbyList() });
});

function handle(ws, msg) {
  if (msg.t === 'hello') {
    const name = String(msg.name || '').trim().slice(0, 18) || 'لاعب';
    ws.pid = String(msg.pid || uid()).slice(0, 40);
    ws.name = name;
    send(ws, { t: 'welcome', pid: ws.pid, name });
    // resume an existing seat after a refresh / network blip
    for (const room of rooms.values()) {
      const p = room.players.find((x) => x.pid === ws.pid);
      if (p) {
        p.ws = ws; p.connected = true; p.name = name;
        ws.roomCode = room.code;
        room.emptySince = null;
        room.touchedAt = Date.now();
        send(ws, { t: 'joined', code: room.code });
        broadcastRoom(room);
        scheduleBots(room);
        return;
      }
    }
    send(ws, { t: 'rooms', rooms: lobbyList() });
    return;
  }

  if (msg.t === 'rooms') { send(ws, { t: 'rooms', rooms: lobbyList() }); return; }

  if (msg.t === 'create') {
    if (ws.roomCode) leaveRoom(ws);
    const mode = Engine.MODES[msg.mode] ? msg.mode : '101';
    const name = String(msg.name || ws.name || 'لاعب').trim().slice(0, 18);
    const room = newRoom(mode, !!msg.private, ws.pid, name);
    room.players.push({ pid: ws.pid, name, ws, connected: true, isBot: false });
    ws.roomCode = room.code;
    send(ws, { t: 'joined', code: room.code });
    broadcastRoom(room);
    return;
  }

  if (msg.t === 'join') {
    const code = String(msg.code || '').trim().toUpperCase();
    const room = rooms.get(code);
    if (!room) throw new Error('مفيش غرفة بالكود ده');
    if (ws.roomCode === room.code) { broadcastRoom(room); return; }
    if (room.phase !== 'lobby') throw new Error('اللعبة بدأت في الغرفة دي');
    if (room.players.length >= Engine.MODES[room.mode].players) throw new Error('الغرفة كاملة');
    if (ws.roomCode) leaveRoom(ws);
    const name = String(msg.name || ws.name || 'لاعب').trim().slice(0, 18);
    room.players.push({ pid: ws.pid, name, ws, connected: true, isBot: false });
    ws.roomCode = room.code;
    room.touchedAt = Date.now();
    send(ws, { t: 'joined', code: room.code });
    broadcastRoom(room);
    return;
  }

  const room = ws.roomCode && rooms.get(ws.roomCode);
  if (!room) throw new Error('إنت مش في غرفة');
  const seat = room.players.findIndex((p) => p.pid === ws.pid);
  if (seat < 0) throw new Error('إنت مش في الغرفة دي');
  const me = room.players[seat];
  const isHost = room.hostPid === ws.pid;

  switch (msg.t) {
    case 'leave': leaveRoom(ws); return;

    case 'mode': {
      if (!isHost || room.phase !== 'lobby') throw new Error('مش مسموح');
      const mode = Engine.MODES[msg.mode];
      if (!mode) throw new Error('وضع غلط');
      if (room.players.length > mode.players) throw new Error('في لاعبين أكتر من الوضع ده');
      room.mode = msg.mode;
      room.touchedAt = Date.now();
      broadcastRoom(room);
      return;
    }

    case 'addBot': {
      if (!isHost || room.phase !== 'lobby') throw new Error('مش مسموح');
      const cap = Engine.MODES[room.mode].players;
      if (room.players.length >= cap) throw new Error('الغرفة كاملة');
      room.botSeq += 1;
      room.players.push({
        pid: 'bot-' + room.code + '-' + room.botSeq,
        name: 'بوت ' + room.botSeq,
        ws: null, connected: true, isBot: true
      });
      broadcastRoom(room);
      return;
    }

    case 'removeBot': {
      if (!isHost || room.phase !== 'lobby') throw new Error('مش مسموح');
      for (let i = room.players.length - 1; i >= 0; i--) {
        if (room.players[i].isBot) { room.players.splice(i, 1); break; }
      }
      broadcastRoom(room);
      return;
    }

    case 'start': {
      if (!isHost) throw new Error('صاحب الغرفة بس يبدأ');
      if (room.phase !== 'lobby') throw new Error('اللعبة بدأت خلاص');
      const mode = Engine.MODES[room.mode];
      if (room.players.length !== mode.players) throw new Error('ناقص لاعبين: ' + room.players.length + '/' + mode.players);
      room.match = Engine.createMatch(room.mode, room.players.map((p) => p.name));
      room.phase = 'playing';
      room.touchedAt = Date.now();
      broadcastRoom(room);
      scheduleBots(room);
      return;
    }

    case 'play': {
      if (!room.match) throw new Error('مفيش لعبة');
      Engine.playTile(room.match, seat, String(msg.tile || ''), msg.end);
      room.touchedAt = Date.now();
      broadcastRoom(room);
      scheduleBots(room);
      return;
    }

    case 'draw': {
      if (!room.match) throw new Error('مفيش لعبة');
      Engine.drawTile(room.match, seat);
      room.touchedAt = Date.now();
      broadcastRoom(room);
      scheduleBots(room);
      return;
    }

    case 'pass': {
      if (!room.match) throw new Error('مفيش لعبة');
      Engine.passTurn(room.match, seat);
      room.touchedAt = Date.now();
      broadcastRoom(room);
      scheduleBots(room);
      return;
    }

    case 'next': {
      if (!room.match) throw new Error('مفيش لعبة');
      if (room.match.phase !== 'roundEnd') throw new Error('مفيش جولة جديدة');
      Engine.nextRound(room.match);
      room.touchedAt = Date.now();
      broadcastRoom(room);
      scheduleBots(room);
      return;
    }

    case 'restart': {
      if (!isHost) throw new Error('صاحب الغرفة بس');
      room.match = null;
      room.phase = 'lobby';
      room.players = room.players.filter((p) => !p.isBot || p.connected);
      broadcastRoom(room);
      return;
    }

    default:
      throw new Error('طلب مش معروف');
  }
}

function leaveRoom(ws) {
  const room = ws.roomCode && rooms.get(ws.roomCode);
  ws.roomCode = null;
  if (!room) return;
  const idx = room.players.findIndex((p) => p.pid === ws.pid);
  if (idx < 0) return;
  const wasHost = room.hostPid === ws.pid;
  room.players.splice(idx, 1);
  if (room.match) { room.phase = 'lobby'; room.match = null; }   // a seat leaving kills the round
  if (!room.players.some((p) => !p.isBot)) { rooms.delete(room.code); }
  else {
    if (wasHost) {
      const nextHost = room.players.find((p) => !p.isBot);
      if (nextHost) room.hostPid = nextHost.pid;
    }
    broadcastRoom(room);
  }
  send(ws, { t: 'left' });
  broadcastLobby();
}

/* ---------------- housekeeping ---------------- */

setInterval(() => {
  const now = Date.now();
  rooms.forEach((room) => {
    const idle = now - room.touchedAt > ROOM_TTL_MS;
    const empty = room.emptySince && now - room.emptySince > EMPTY_TTL_MS;
    if (idle || empty) {
      room.players.forEach((p) => { if (p.ws) send(p.ws, { t: 'error', message: 'الغرفة اتقفلت' }); });
      rooms.delete(room.code);
    }
  });
  broadcastLobby();
}, 60 * 1000).unref();

server.listen(PORT, () => {
  console.log('domino server on http://localhost:' + PORT);
});
