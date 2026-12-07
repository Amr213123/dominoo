/* ============================================================
   Domino online on Cloudflare Workers
   - static client from ./public (assets binding)
   - one Durable Object per room (SQLite backend, WebSocket hibernation)
   - one Lobby Durable Object holding the public room directory
   ============================================================ */

import './public/game.js';

const Engine = globalThis.DominoEngine;

const BOT_DELAY_MS = 900;
const EMPTY_ROOM_MS = 3 * 60 * 1000;
const LOBBY_TTL_MS = 2 * 60 * 60 * 1000;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/* ---------------- helpers ---------------- */

function cleanName(v) {
  const s = String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, 18);
  return s || 'لاعب';
}

function wsSend(ws, msg) {
  try { ws.send(JSON.stringify(msg)); } catch (e) { /* socket gone */ }
}

function wsError(ws, message) {
  wsSend(ws, { t: 'error', message: message });
}

function randomCode() {
  let out = '';
  for (let i = 0; i < 6; i++) out += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
  return out;
}

function makeRoom(code, modeId, isPrivate, hostPid, hostName) {
  const mode = Engine.MODES[modeId] || Engine.MODES['101'];
  return {
    code: code,
    mode: mode.id,
    isPrivate: !!isPrivate,
    hostPid: hostPid,
    phase: 'lobby',
    players: [{ pid: hostPid, name: hostName, isBot: false }],
    match: null,
    botSeq: 0,
    touchedAt: Date.now()
  };
}

/* ---------------- worker entry ---------------- */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/healthz') return new Response('ok');
    if (url.pathname === '/ws' || url.pathname === '/ws/') {
      const code = (url.searchParams.get('room') || '').trim().toUpperCase();
      if (code) {
        const stub = env.ROOMS.get(env.ROOMS.idFromName('room:' + code));
        return stub.fetch(request);
      }
      return env.LOBBY.get(env.LOBBY.idFromName('lobby')).fetch(request);
    }
    return env.ASSETS.fetch(request);
  }
};

/* ============================================================
   Lobby: public room directory + create/join handshake
   ============================================================ */

export class Lobby {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.rooms = {};
    this.ctx.blockConcurrencyWhile(async () => {
      this.rooms = (await this.ctx.storage.get('rooms')) || {};
    });
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === '/update' && request.method === 'POST') {
      const body = await request.json();
      if (body.remove) delete this.rooms[body.remove];
      else if (body.room) this.rooms[body.room.code] = body.room;
      await this.ctx.storage.put('rooms', this.rooms);
      this.broadcast();
      return new Response('ok');
    }

    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('websocket only', { status: 426 });
    }
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    wsSend(pair[1], { t: 'rooms', rooms: this.list() });
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  prune() {
    const now = Date.now();
    let changed = false;
    for (const code of Object.keys(this.rooms)) {
      const r = this.rooms[code];
      if (!r || now - (r.at || 0) > LOBBY_TTL_MS) { delete this.rooms[code]; changed = true; }
    }
    if (changed) this.ctx.storage.put('rooms', this.rooms);
  }

  list() {
    this.prune();
    return Object.values(this.rooms)
      .filter((r) => !r.isPrivate && r.phase === 'lobby' && r.count < r.capacity)
      .sort((a, b) => b.count - a.count)
      .slice(0, 30)
      .map((r) => ({ code: r.code, mode: r.mode, modeName: r.modeName, count: r.count, capacity: r.capacity }));
  }

  broadcast() {
    const msg = JSON.stringify({ t: 'rooms', rooms: this.list() });
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(msg); } catch (e) { /* gone */ }
    }
  }

  async webSocketMessage(ws, raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch (e) { return; }
    if (!msg || typeof msg.t !== 'string') return;

    if (msg.t === 'hello') {
      const pid = String(msg.pid || '').slice(0, 40) || crypto.randomUUID();
      ws.serializeAttachment({ pid: pid });
      wsSend(ws, { t: 'welcome', pid: pid });
      wsSend(ws, { t: 'rooms', rooms: this.list() });
      return;
    }

    if (msg.t === 'rooms') {
      wsSend(ws, { t: 'rooms', rooms: this.list() });
      return;
    }

    if (msg.t === 'create') {
      const mode = Engine.MODES[msg.mode] ? msg.mode : '101';
      const m = Engine.MODES[mode];
      let code = randomCode();
      let guard = 0;
      while (this.rooms[code] && guard++ < 20) code = randomCode();
      const name = cleanName(msg.name);
      let pid = (ws.deserializeAttachment() || {}).pid;
      if (!pid) {
        pid = crypto.randomUUID();
        ws.serializeAttachment({ pid: pid });
        wsSend(ws, { t: 'welcome', pid: pid });
      }
      // optimistic entry so the room shows up before the first client connects
      this.rooms[code] = {
        code: code, mode: mode, modeName: m.name, capacity: m.players, count: 1,
        isPrivate: !!msg.private, phase: 'lobby', at: Date.now()
      };
      await this.ctx.storage.put('rooms', this.rooms);
      this.broadcast();
      wsSend(ws, { t: 'room', code: code, create: { code: code, mode: mode, private: !!msg.private, name: name, pid: pid } });
      return;
    }

    if (msg.t === 'join') {
      const code = String(msg.code || '').trim().toUpperCase();
      const r = this.rooms[code];
      if (!r) { wsError(ws, 'مفيش غرفة بالكود ده'); return; }
      if (r.phase !== 'lobby') { wsError(ws, 'اللعبة بدأت في الغرفة دي'); return; }
      if (r.count >= r.capacity) { wsError(ws, 'الغرفة كاملة'); return; }
      wsSend(ws, { t: 'room', code: code });
      return;
    }
  }

  async webSocketClose() { /* nothing to clean */ }
  async webSocketError() { /* nothing to clean */ }
}

/* ============================================================
   Room: one Durable Object per room code
   ============================================================ */

export class Room {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.room = null;
    this.ctx.blockConcurrencyWhile(async () => {
      this.room = (await this.ctx.storage.get('room')) || null;
    });
  }

  /* ---------- http / upgrade ---------- */

  async fetch(request) {
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response(JSON.stringify(this.room ? this.summary() : null), {
        status: this.room ? 200 : 404,
        headers: { 'content-type': 'application/json; charset=utf-8' }
      });
    }
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  /* ---------- state helpers ---------- */

  async save() {
    if (!this.room) { await this.ctx.storage.deleteAll(); return; }
    this.room.touchedAt = Date.now();
    await this.ctx.storage.put('room', this.room);
  }

  summary() {
    const mode = Engine.MODES[this.room.mode];
    return {
      code: this.room.code, mode: this.room.mode, modeName: mode.name,
      capacity: mode.players, count: this.room.players.length,
      isPrivate: !!this.room.isPrivate, phase: this.room.phase, at: Date.now()
    };
  }

  isConnected(pid) {
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (a && a.pid === pid) return true;
    }
    return false;
  }

  publicRoom() {
    const mode = Engine.MODES[this.room.mode];
    return {
      code: this.room.code,
      mode: this.room.mode,
      modeName: mode.name,
      capacity: mode.players,
      players: this.room.players.map((p, i) => ({
        pid: p.pid, name: p.name, seat: i,
        connected: p.isBot ? true : this.isConnected(p.pid),
        isBot: !!p.isBot
      })),
      isPrivate: !!this.room.isPrivate,
      phase: this.room.phase,
      hostPid: this.room.hostPid
    };
  }

  broadcast() {
    if (!this.room) return;
    const room = this.publicRoom();
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() || {};
      const seat = this.room.players.findIndex((p) => p.pid === a.pid);
      if (seat < 0) continue;
      wsSend(ws, {
        t: 'state',
        room: room,
        you: seat,
        game: this.room.match ? Engine.viewFor(this.room.match, seat) : null
      });
    }
  }

  async updateDirectory() {
    if (!this.room) return;
    try {
      const id = this.env.LOBBY.idFromName('lobby');
      await this.env.LOBBY.get(id).fetch('https://lobby/update', {
        method: 'POST',
        body: JSON.stringify({ room: this.summary() })
      });
    } catch (e) { /* directory is best effort */ }
  }

  async destroy() {
    const code = this.room && this.room.code;
    this.room = null;
    await this.ctx.storage.deleteAll();
    if (code) {
      try {
        const id = this.env.LOBBY.idFromName('lobby');
        await this.env.LOBBY.get(id).fetch('https://lobby/update', {
          method: 'POST', body: JSON.stringify({ remove: code })
        });
      } catch (e) { /* ignore */ }
    }
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.close(1000, 'room closed'); } catch (e) { /* ignore */ }
    }
  }

  /* ---------- sockets ---------- */

  async webSocketMessage(ws, raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch (e) { return; }
    if (!msg || typeof msg.t !== 'string') return;
    try {
      await this.handle(ws, msg);
    } catch (e) {
      wsError(ws, e && e.message ? e.message : 'حصل خطأ');
    }
  }

  async webSocketClose(ws) {
    this.broadcast();
    await this.updateDirectory();
    if (this.ctx.getWebSockets().length === 0) {
      await this.ctx.storage.setAlarm(Date.now() + EMPTY_ROOM_MS);
    }
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws);
  }

  /* ---------- protocol ---------- */

  async handle(ws, msg) {
    /* ---- hello: seat a player ---- */
    if (msg.t === 'hello') {
      const pid = String(msg.pid || (msg.create && msg.create.pid) || crypto.randomUUID()).slice(0, 40);
      const name = cleanName(msg.name);

      if (!this.room) {
        const create = msg.create || {};
        if (!create.mode || !create.code) throw new Error('مفيش غرفة بالكود ده');
        this.room = makeRoom(String(create.code).toUpperCase(), create.mode, create.private, pid, name);
      }

      let seat = this.room.players.findIndex((p) => p.pid === pid);
      if (seat < 0) {
        if (this.room.phase !== 'lobby') throw new Error('اللعبة بدأت في الغرفة دي');
        if (this.room.players.length >= Engine.MODES[this.room.mode].players) throw new Error('الغرفة كاملة');
        this.room.players.push({ pid: pid, name: name, isBot: false });
        seat = this.room.players.length - 1;
      } else {
        this.room.players[seat].name = name;
      }
      ws.serializeAttachment({ pid: pid });
      wsSend(ws, { t: 'joined', code: this.room.code });
      await this.save();
      this.broadcast();
      await this.updateDirectory();
      await this.scheduleBot();
      return;
    }

    /* ---- everything else needs a seat ---- */
    const who = ws.deserializeAttachment() || {};
    if (!this.room || !who.pid) throw new Error('إنت مش في غرفة');
    const seat = this.room.players.findIndex((p) => p.pid === who.pid);
    if (seat < 0) throw new Error('إنت مش في الغرفة دي');
    const me = this.room.players[seat];
    const isHost = this.room.hostPid === who.pid;

    switch (msg.t) {
      case 'leave': {
        this.room.players.splice(seat, 1);
        if (this.room.match) { this.room.match = null; this.room.phase = 'lobby'; }
        if (!this.room.players.some((p) => !p.isBot)) {
          await this.destroy();
        } else {
          if (isHost) {
            const next = this.room.players.find((p) => !p.isBot);
            if (next) this.room.hostPid = next.pid;
          }
          await this.save();
          this.broadcast();
          await this.updateDirectory();
          await this.scheduleBot();
        }
        try { ws.close(1000, 'left'); } catch (e) { /* ignore */ }
        return;
      }

      case 'mode': {
        if (!isHost || this.room.phase !== 'lobby') throw new Error('مش مسموح');
        const mode = Engine.MODES[msg.mode];
        if (!mode) throw new Error('وضع غلط');
        if (this.room.players.length > mode.players) throw new Error('في لاعبين أكتر من الوضع ده');
        this.room.mode = msg.mode;
        await this.save(); this.broadcast(); await this.updateDirectory();
        return;
      }

      case 'addBot': {
        if (!isHost || this.room.phase !== 'lobby') throw new Error('مش مسموح');
        const cap = Engine.MODES[this.room.mode].players;
        if (this.room.players.length >= cap) throw new Error('الغرفة كاملة');
        this.room.botSeq += 1;
        this.room.players.push({ pid: 'bot-' + this.room.code + '-' + this.room.botSeq, name: 'بوت ' + this.room.botSeq, isBot: true });
        await this.save(); this.broadcast(); await this.updateDirectory();
        return;
      }

      case 'removeBot': {
        if (!isHost || this.room.phase !== 'lobby') throw new Error('مش مسموح');
        for (let i = this.room.players.length - 1; i >= 0; i--) {
          if (this.room.players[i].isBot) { this.room.players.splice(i, 1); break; }
        }
        await this.save(); this.broadcast(); await this.updateDirectory();
        return;
      }

      case 'start': {
        if (!isHost) throw new Error('صاحب الغرفة بس يبدأ');
        if (this.room.phase !== 'lobby') throw new Error('اللعبة بدأت خلاص');
        const mode = Engine.MODES[this.room.mode];
        if (this.room.players.length !== mode.players) {
          throw new Error('ناقص لاعبين: ' + this.room.players.length + '/' + mode.players);
        }
        this.room.match = Engine.createMatch(this.room.mode, this.room.players.map((p) => p.name));
        this.room.phase = 'playing';
        await this.save(); this.broadcast(); await this.updateDirectory();
        await this.scheduleBot();
        return;
      }

      case 'play': {
        if (!this.room.match) throw new Error('مفيش لعبة');
        Engine.playTile(this.room.match, seat, String(msg.tile || ''), msg.end);
        this.syncPhase();
        await this.save(); this.broadcast();
        await this.scheduleBot();
        return;
      }

      case 'draw': {
        if (!this.room.match) throw new Error('مفيش لعبة');
        Engine.drawTile(this.room.match, seat);
        this.syncPhase();
        await this.save(); this.broadcast();
        await this.scheduleBot();
        return;
      }

      case 'pass': {
        if (!this.room.match) throw new Error('مفيش لعبة');
        Engine.passTurn(this.room.match, seat);
        this.syncPhase();
        await this.save(); this.broadcast();
        await this.scheduleBot();
        return;
      }

      case 'next': {
        if (!this.room.match) throw new Error('مفيش لعبة');
        if (this.room.match.phase !== 'roundEnd') throw new Error('مفيش جولة جديدة');
        Engine.nextRound(this.room.match);
        this.syncPhase();
        await this.save(); this.broadcast();
        await this.scheduleBot();
        return;
      }

      case 'restart': {
        if (!isHost) throw new Error('صاحب الغرفة بس');
        this.room.match = null;
        this.room.phase = 'lobby';
        await this.save(); this.broadcast(); await this.updateDirectory();
        return;
      }

      default:
        throw new Error('طلب مش معروف');
    }
  }

  syncPhase() {
    if (!this.room.match) return;
    const p = this.room.match.phase;
    this.room.phase = p === 'playing' ? 'playing' : (p === 'matchEnd' ? 'matchEnd' : 'roundEnd');
  }

  /* ---------- bots ---------- */

  async scheduleBot() {
    if (!this.room || !this.room.match || this.room.match.phase !== 'playing') return;
    const p = this.room.players[this.room.match.turn];
    if (!p || !p.isBot) return;
    await this.ctx.storage.setAlarm(Date.now() + BOT_DELAY_MS);
  }

  botMove() {
    const m = this.room.match;
    const seat = m.turn;
    const bot = this.room.players[seat];
    if (!bot || !bot.isBot) return false;
    try {
      const hand = m.seats[seat].hand;
      const playable = hand.filter((t) => Engine.endsFor(m, t).length > 0);
      if (playable.length) {
        playable.sort((a, b) => (b.a + b.b) - (a.a + a.b));
        const tile = playable[0];
        const ends = Engine.endsFor(m, tile);
        let end = ends[0];
        if (ends.length > 1 && ends[0] !== 'start') {
          const rest = hand.filter((t) => t.id !== tile.id);
          const holds = (v) => rest.some((t) => t.a === v || t.b === v);
          const leftNext = tile.a === m.leftEnd ? tile.b : tile.a;
          const rightNext = tile.b === m.rightEnd ? tile.a : tile.b;
          end = holds(leftNext) && !holds(rightNext) ? 'left' : 'right';
        }
        Engine.playTile(m, seat, tile.id, end);
      } else if (m.boneyard.length) {
        Engine.drawTile(m, seat);
      } else {
        Engine.passTurn(m, seat);
      }
      return true;
    } catch (e) {
      try { Engine.passTurn(m, seat); } catch (e2) { /* give up */ }
      return true;
    }
  }

  async alarm() {
    if (!this.room) return;

    if (this.room.match && this.room.match.phase === 'playing') {
      const p = this.room.players[this.room.match.turn];
      if (p && p.isBot) {
        this.botMove();
        this.syncPhase();
        await this.save();
        this.broadcast();
        await this.updateDirectory();
        await this.scheduleBot();
        return;
      }
    }

    if (this.ctx.getWebSockets().length === 0) {
      await this.destroy();
      return;
    }
    /* room is alive but idle: nothing to do */
  }
}
