/* Domino online — client */
(function () {
  'use strict';
  var E = window.DominoEngine;
  var $ = function (s) { return document.querySelector(s); };

  var S = {
    pid: localStorage.getItem('dpid') || '',
    name: localStorage.getItem('dname') || '',
    mode: localStorage.getItem('dmode') || '101',
    ws: null, online: false, gen: 0,
    roomCode: localStorage.getItem('droom') || '',
    pendingCreate: null,
    room: null, you: -1, game: null, sel: null, sheetKey: null, muted: false
  };

  /* ---------------- transport ---------------- */

  function wsUrl() {
    var proto = location.protocol === 'https:' ? 'wss' : 'ws';
    return proto + '://' + location.host + '/ws' + (S.roomCode ? '?room=' + encodeURIComponent(S.roomCode) : '');
  }

  function connect() {
    var gen = ++S.gen;
    var ws = new WebSocket(wsUrl());
    S.ws = ws;
    ws.onopen = function () {
      if (gen !== S.gen) return;
      S.online = true;
      send({ t: 'hello', pid: S.pid, name: S.name || 'لاعب', create: S.pendingCreate || undefined });
      if (S.roomCode) S.pendingCreate = null;
    };
    ws.onclose = function () {
      if (gen !== S.gen) return;
      S.online = false;
      setTimeout(function () { if (gen === S.gen) connect(); }, 1200);
    };
    ws.onerror = function () {};
    ws.onmessage = function (ev) {
      var m;
      try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (gen !== S.gen) return;
      handle(m);
    };
  }
  function send(o) { if (S.ws && S.ws.readyState === 1) S.ws.send(JSON.stringify(o)); }

  /* close the current socket and open the right one (lobby or a room) */
  function reconnect() {
    S.gen++;
    try { if (S.ws) S.ws.close(); } catch (e) {}
    connect();
  }

  function leaveRoomLocal() {
    S.roomCode = ''; S.room = null; S.game = null; S.you = -1; S.sel = null; S.sheetKey = null;
    localStorage.removeItem('droom');
    hideOverlay();
    render();
    reconnect();
  }

  function leaveRoom() {
    send({ t: 'leave' });
    leaveRoomLocal();
  }

  function handle(m) {
    if (m.t === 'welcome') {
      S.pid = m.pid; localStorage.setItem('dpid', m.pid);
      return;
    }
    if (m.t === 'rooms') { renderRooms(m.rooms || []); return; }
    if (m.t === 'joined') return;
    if (m.t === 'room') {
      S.roomCode = m.code;
      localStorage.setItem('droom', m.code);
      S.pendingCreate = m.create || null;
      reconnect();
      return;
    }
    if (m.t === 'left') { leaveRoomLocal(); return; }
    if (m.t === 'error') {
      toast(m.message, true);
      if (S.roomCode && !S.room) leaveRoomLocal();
      return;
    }
    if (m.t === 'state') {
      var prevRound = S.game ? S.game.round : null;
      var prevPhase = S.game ? S.game.phase : null;
      S.room = m.room; S.you = m.you; S.game = m.game;
      if (m.room && m.room.code && S.roomCode !== m.room.code) {
        S.roomCode = m.room.code;
        localStorage.setItem('droom', m.room.code);
      }
      if (!S.game || (S.game.phase === 'playing' && (prevPhase !== 'playing' || prevRound !== S.game.round))) S.sel = null;
      if (S.sel) {
        var still = (S.game.hand || []).some(function (t) { return t.id === S.sel; });
        if (!still) S.sel = null;
      }
      render();
      roundSheetCheck();
      if (S.game && S.game.lastMove && S.game.lastMove.seat !== S.you) blip(520, .05);
      return;
    }
  }

  /* ---------------- small helpers ---------------- */

  var toastTimer = null;
  function toast(text, isErr) {
    var el = $('#toast');
    el.textContent = text;
    el.className = 'toast' + (isErr ? ' err' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.className = 'toast hidden'; }, 2400);
  }

  function openSheet(html) { $('#sheet').innerHTML = html; $('#overlay').classList.remove('hidden'); }
  function hideOverlay() { $('#overlay').classList.add('hidden'); }

  var audioCtx = null;
  function blip(freq, dur) {
    if (S.muted) return;
    try {
      if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      var o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.type = 'triangle'; o.frequency.value = freq;
      g.gain.value = 0.06;
      o.connect(g); g.connect(audioCtx.destination);
      o.start(); g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + (dur || .12));
      o.stop(audioCtx.currentTime + (dur || .12) + .02);
    } catch (e) { /* no audio, fine */ }
  }

  var PIPS = {
    0: [], 1: [4], 2: [0, 8], 3: [0, 4, 8],
    4: [0, 2, 6, 8], 5: [0, 2, 4, 6, 8], 6: [0, 2, 3, 5, 6, 8]
  };

  function halfEl(v) {
    var h = document.createElement('div');
    h.className = 'half';
    for (var i = 0; i < 9; i++) {
      var c = document.createElement('span');
      c.className = 'c' + (PIPS[v].indexOf(i) >= 0 ? ' on' : '');
      h.appendChild(c);
    }
    return h;
  }

  function tileEl(a, b, orient) {
    var t = document.createElement('div');
    t.className = 'tile ' + (orient === 'v' ? 'v' : 'h');
    t.appendChild(halfEl(a));
    t.appendChild(halfEl(b));
    return t;
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function isHost() { return !!(S.room && S.room.hostPid === S.pid); }

  /* ---------------- lobby ---------------- */

  var MODE_ORDER = ['101', '151-3', '151-4t', '151-4s'];

  function renderModes() {
    var box = $('#modes');
    box.innerHTML = '';
    MODE_ORDER.forEach(function (id) {
      var m = E.MODES[id];
      var b = document.createElement('button');
      b.className = 'mode' + (S.mode === id ? ' on' : '');
      b.dataset.mode = id;
      b.innerHTML = '<b>' + esc(m.name) + '</b><span>' + esc(m.sub) + ' · لحد ' + m.target + '</span>';
      b.addEventListener('click', function () {
        S.mode = id; localStorage.setItem('dmode', id); renderModes();
      });
      box.appendChild(b);
    });
  }

  function renderRooms(list) {
    var box = $('#rooms');
    $('#rooms-count').textContent = list.length ? '(' + list.length + ')' : '';
    if (!list.length) { box.innerHTML = '<div class="empty">مفيش غرف مفتوحة دلوقتي، اعمل واحدة.</div>'; return; }
    box.innerHTML = '';
    list.forEach(function (r) {
      var d = document.createElement('div');
      d.className = 'room-item';
      d.innerHTML = '<div><div class="ri-code">' + esc(r.code) + '</div>' +
        '<div class="ri-mode">' + esc(r.modeName) + '</div></div>' +
        '<div class="ri-count">' + r.count + '/' + r.capacity + '</div>' +
        '<button data-code="' + esc(r.code) + '">دخول</button>';
      d.querySelector('button').addEventListener('click', function () { joinRoom(r.code); });
      box.appendChild(d);
    });
  }

  function joinRoom(code) {
    var name = ($('#name').value || '').trim();
    if (name) { S.name = name; localStorage.setItem('dname', name); }
    send({ t: 'join', code: String(code).toUpperCase(), name: S.name || 'لاعب' });
  }

  /* ---------------- room ---------------- */

  function renderRoom() {
    var room = S.room;
    $('#room-code').textContent = room.code;
    $('#room-mode').textContent = room.modeName;
    var cap = room.capacity;
    var box = $('#seats');
    box.innerHTML = '';
    for (var i = 0; i < cap; i++) {
      var p = room.players[i];
      var d = document.createElement('div');
      d.className = 'seat' + (p && p.pid === S.pid ? ' me' : '') + (p ? '' : ' empty-seat');
      if (p) {
        var tags = [];
        if (p.pid === room.hostPid) tags.push('<span class="tagx host">صاحب الغرفة</span>');
        else if (p.isBot) tags.push('<span class="tagx bot">كمبيوتر</span>');
        else if (!p.connected) tags.push('<span class="tagx">خارج</span>');
        d.innerHTML = '<div class="av">' + esc((p.name || '?').slice(0, 1)) + '</div>' +
          '<div>' + esc(p.name) + '</div>' + (tags.join('') || '<span class="tagx">جاهز</span>');
      } else {
        d.innerHTML = '<div class="av">+</div><div>مكان فاضي</div><span class="tagx">مستني لاعب</span>';
      }
      box.appendChild(d);
    }
    $('#host-tools').style.display = isHost() ? 'flex' : 'none';
    var start = $('#btn-start');
    start.style.display = isHost() ? 'block' : 'none';
    start.disabled = room.players.length !== cap;
    start.textContent = room.players.length === cap ? 'ابدأ اللعبة' : ('مستني ' + (cap - room.players.length) + ' لاعب');
  }

  /* ---------------- game ---------------- */

  function chip(label, value, cls, win) {
    return '<span class="chip ' + (cls || '') + (win ? ' win' : '') + '">' + esc(label) + ' <b>' + value + '</b></span>';
  }

  function renderGame() {
    var g = S.game, room = S.room;
    var myTurn = g.phase === 'playing' && g.turn === S.you;

    $('#g-round').textContent = 'جولة ' + g.round + ' · هدف ' + g.target;

    var chips = '';
    if (g.teams) {
      chips += chip('فريق أ', g.scores[0], 'team-a');
      chips += chip('فريق ب', g.scores[1], 'team-b');
    } else {
      g.names.forEach(function (n, i) { chips += chip(n, g.scores[i], '', g.phase === 'matchEnd' && g.matchWinner === i); });
    }
    $('#g-score').innerHTML = chips;

    /* opponents strip */
    var ops = '';
    g.seats.forEach(function (s, i) {
      if (i === S.you) return;
      var p = room.players[i] || {};
      ops += '<div class="opp' + (g.turn === i && g.phase === 'playing' ? ' turn' : '') + '">' +
        '<div class="av">' + esc((s.name || '?').slice(0, 1)) + '</div>' +
        '<div class="oinfo"><div class="nm">' + esc(s.name) + '</div>' +
        (g.teams ? '<div class="tm">' + (s.team === 0 ? 'فريق أ' : 'فريق ب') + '</div>' : '') +
        '</div>' +
        '<div class="ct">' + s.count + '</div></div>';
    });
    $('#g-opponents').innerHTML = ops;

    /* board */
    var chain = $('#chain');
    chain.innerHTML = '';
    g.chain.forEach(function (t) {
      var el = tileEl(t.a, t.b, t.a === t.b ? 'v' : 'h');
      if (g.lastMove && g.lastMove.tileId === t.id) el.classList.add('new');
      chain.appendChild(el);
    });
    $('#board-empty').style.display = g.chain.length ? 'none' : 'grid';

    var ends = $('#ends');
    ends.innerHTML = '';
    if (g.chain.length) {
      var bl = document.createElement('div'); bl.className = 'end-badge l'; bl.textContent = g.leftEnd;
      var br = document.createElement('div'); br.className = 'end-badge r'; br.textContent = g.rightEnd;
      ends.appendChild(bl); ends.appendChild(br);
    }

    /* end pickers when a tile with two legal ends is selected */
    if (S.sel) {
      var info = (g.handEnds || []).filter(function (x) { return x.id === S.sel; })[0];
      if (info && info.ends.length > 1) {
        info.ends.forEach(function (end) {
          if (end === 'start') return;
          var b = document.createElement('button');
          b.className = 'endpick ' + (end === 'left' ? 'l' : 'r');
          b.textContent = end === 'left' ? '◀' : '▶';
          b.title = end === 'left' ? 'نزّل على الشمال' : 'نزّل على اليمين';
          b.addEventListener('click', function () { playTile(S.sel, end); });
          ends.appendChild(b);
        });
      }
    }

    /* hand */
    var hand = $('#hand');
    hand.innerHTML = '';
    (g.hand || []).forEach(function (t) {
      var info = (g.handEnds || []).filter(function (x) { return x.id === t.id; })[0];
      var ok = !!(info && info.ends.length) && myTurn;
      var el = tileEl(t.a, t.b, 'h');
      el.classList.add(ok ? 'playable' : 'dead');
      if (S.sel === t.id) el.classList.add('sel');
      el.addEventListener('click', function () { pickTile(t.id); });
      hand.appendChild(el);
    });
    if (!(g.hand || []).length) hand.innerHTML = '<div class="empty">إيدك فاضية</div>';

    /* turn bar */
    var bar = $('#turnbar');
    bar.className = 'turnbar' + (myTurn ? ' mine' : '');
    if (g.phase === 'roundEnd') bar.textContent = 'الجولة خلصت';
    else if (g.phase === 'matchEnd') bar.textContent = 'الماتش خلص: ' + (g.matchWinnerLabel || '');
    else if (myTurn) {
      bar.textContent = g.canPlay ? 'دورك، اختار طوبة' :
        (g.boneyardCount ? 'دورك، مفيش طوبة تنفع — اسحب من البركة' : 'دورك، مفيش طوبة تنفع — اعمل باص');
    } else {
      var op = room.players[g.turn] || {};
      bar.textContent = 'دور ' + g.names[g.turn] + (op.isBot ? ' (كمبيوتر)' : '');
    }

    /* actions */
    var acts = $('#actions');
    acts.innerHTML = '';
    if (g.phase === 'roundEnd') {
      addBtn(acts, 'الجولة الجاية', 'primary', function () { send({ t: 'next' }); });
    } else if (g.phase === 'matchEnd') {
      if (isHost()) addBtn(acts, 'لعبة جديدة', 'primary', function () { send({ t: 'restart' }); });
      else acts.innerHTML = '<div class="turnbar">استنى صاحب الغرفة يبدأ من جديد</div>';
    } else if (myTurn && !g.canPlay) {
      if (g.boneyardCount > 0) addBtn(acts, 'اسحب من البركة (' + g.boneyardCount + ')', 'primary', function () { send({ t: 'draw' }); });
      else addBtn(acts, 'باص', 'primary', function () { send({ t: 'pass' }); });
    } else if (myTurn && S.sel) {
      acts.innerHTML = '<div class="turnbar">اختار الطرف اللي هتنزّل عليه</div>';
    }

    /* scroll board to the fresh tile */
    if (g.lastMove) {
      var toRight = g.lastMove.end === 'right';
      chain.scrollLeft = toRight ? chain.scrollWidth : 0;
    }
  }

  function addBtn(parent, label, cls, fn) {
    var b = document.createElement('button');
    b.className = 'btn ' + (cls || '');
    b.textContent = label;
    b.addEventListener('click', fn);
    parent.appendChild(b);
  }

  function pickTile(id) {
    var g = S.game;
    if (!g || g.phase !== 'playing' || g.turn !== S.you) return;
    var info = (g.handEnds || []).filter(function (x) { return x.id === id; })[0];
    if (!info || !info.ends.length) { toast('الطوبة دي مش بتنفع على الأطراف'); return; }
    if (info.ends.length === 1) { playTile(id, info.ends[0] === 'start' ? null : info.ends[0]); return; }
    S.sel = (S.sel === id ? null : id);
    renderGame();
  }

  function playTile(id, end) {
    S.sel = null;
    send({ t: 'play', tile: id, end: end || undefined });
  }

  /* ---------------- round / match sheet ---------------- */

  function roundSheetCheck() {
    var g = S.game;
    if (!g) { if (S.sheetKey) { S.sheetKey = null; hideOverlay(); } return; }
    var key = g.round + ':' + g.phase;
    if ((g.phase === 'roundEnd' || g.phase === 'matchEnd') && S.sheetKey !== key) {
      S.sheetKey = key;
      openSheet(roundSheetHtml());
      blip(g.phase === 'matchEnd' ? 880 : 660, .18);
    } else if (g.phase === 'playing' && S.sheetKey) {
      S.sheetKey = null; hideOverlay();
    }
  }

  function roundSheetHtml() {
    var g = S.game, r = g.roundResult || { pips: [], points: 0, names: [] };
    var isMatch = g.phase === 'matchEnd';
    var h = '<h2>' + (isMatch ? 'الماتش خلص 🏆' : 'خلصت الجولة') + '</h2>';
    h += '<div class="sub">' +
      (r.reason === 'blocked' ? 'الجولة اتقفلت، مفيش طوب نزل' : (esc(r.winnerLabel || '') + ' خلص طبوه')) +
      '</div>';

    h += '<table class="res-table">';
    g.seats.forEach(function (s, i) {
      var win = (g.teams ? (r.winner === s.team) : (r.winner === i));
      h += '<tr class="' + (win ? 'win' : '') + '"><td>' + esc(s.name) +
        (g.teams ? ' <span class="muted small">(' + (s.team === 0 ? 'فريق أ' : 'فريق ب') + ')</span>' : '') +
        '</td><td>' + (r.pips[i] != null ? r.pips[i] + ' نقطة في إيده' : '') + '</td></tr>';
    });
    h += '</table>';

    if (r.winner !== null && r.winner !== undefined) {
      h += '<div class="sub">' + esc(r.winnerLabel) + ' كسب <b style="color:var(--gold)">' + r.points + '</b> نقطة</div>';
    }

    h += '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:14px">';
    if (g.teams) {
      h += '<span class="chip team-a">فريق أ <b>' + g.scores[0] + '</b></span>';
      h += '<span class="chip team-b">فريق ب <b>' + g.scores[1] + '</b></span>';
    } else {
      g.names.forEach(function (n, i) { h += '<span class="chip">' + esc(n) + ' <b>' + g.scores[i] + '</b></span>'; });
    }
    h += '</div>';

    if (isMatch) {
      h += '<div class="sub">' + esc(g.matchWinnerLabel || '') + ' وصل لـ ' + g.target + ' نقطة</div>';
      if (isHost()) h += '<button class="btn primary big" id="sh-restart">لعبة جديدة</button>';
      else h += '<div class="sub">استنى صاحب الغرفة يبدأ من جديد</div>';
    } else {
      h += '<button class="btn primary big" id="sh-next">الجولة الجاية</button>';
    }
    h += '<button class="btn link" id="sh-close">شوف الطربيزة</button>';
    return h;
  }

  function bindSheet() {
    var sheet = $('#sheet');
    sheet.addEventListener('click', function (ev) {
      var t = ev.target;
      if (!t.id) return;
      if (t.id === 'sh-next') { send({ t: 'next' }); hideOverlay(); }
      if (t.id === 'sh-restart') { send({ t: 'restart' }); hideOverlay(); }
      if (t.id === 'sh-close') hideOverlay();
      if (t.id === 'sh-leave') leaveRoom();
      if (t.id === 'sh-mute') {
        S.muted = !S.muted;
        t.textContent = S.muted ? 'تشغيل الصوت' : 'كتم الصوت';
      }
    });
  }

  function menuSheet() {
    var g = S.game;
    var h = '<h2>اللعبة</h2><div class="sub">كود الغرفة ' + esc(S.room ? S.room.code : '') +
      ' · ' + esc(S.room ? S.room.modeName : '') + '</div>';
    h += '<div class="rules"><b>القواعد:</b> نزّل طوبة على طرف من أطراف الطربيزة اللي ليها نفس الرقم. ' +
      'مش عندك طوبة؟ اسحب من البركة. البركة فاضية؟ اعمل باص. ' +
      'اللي يخلص طبوه الأول كسب مجموع نقط اللي في إيد الباقي. الجولة تتقفل لو الكل باص: الأقل نقط يكسب. ' +
      'أول واحد يوصل ' + (g ? g.target : 'الهدف') + ' نقطة يكسب الماتش.</div>';
    h += '<div class="lbl" style="margin-top:16px">آخر الحركات</div><div class="loglist">';
    (g && g.log ? g.log.slice(-12).reverse() : []).forEach(function (l) {
      h += '<div>' + esc(l.text) + '</div>';
    });
    h += '</div>';
    h += '<button class="btn ghost big" id="sh-mute" style="margin-top:14px">' + (S.muted ? 'تشغيل الصوت' : 'كتم الصوت') + '</button>';
    h += '<button class="btn link" id="sh-leave">خروج من الغرفة</button>';
    h += '<button class="btn link" onclick="document.getElementById(\'overlay\').classList.add(\'hidden\')">رجوع</button>';
    openSheet(h);
  }

  /* ---------------- screen switch ---------------- */

  function show(id, on) { $(id).classList.toggle('hidden', !on); }

  function render() {
    var inRoom = !!S.room;
    var inGame = !!(S.room && S.game);
    show('#s-lobby', !inRoom);
    show('#s-room', inRoom && !inGame);
    show('#s-game', inGame);
    if (!inRoom) { renderModes(); return; }
    if (!inGame) { renderRoom(); return; }
    renderGame();
  }

  /* ---------------- wiring ---------------- */

  function init() {
    $('#name').value = S.name || '';
    $('#name').addEventListener('input', function () {
      S.name = this.value.trim(); localStorage.setItem('dname', S.name);
    });

    renderModes();

    $('#btn-create-public').addEventListener('click', function () {
      var name = ($('#name').value || '').trim() || 'لاعب';
      S.name = name; localStorage.setItem('dname', name);
      send({ t: 'create', mode: S.mode, private: false, name: name });
    });
    $('#btn-create-private').addEventListener('click', function () {
      var name = ($('#name').value || '').trim() || 'لاعب';
      S.name = name; localStorage.setItem('dname', name);
      send({ t: 'create', mode: S.mode, private: true, name: name });
    });
    $('#btn-join').addEventListener('click', function () {
      var code = ($('#code').value || '').trim().toUpperCase();
      if (code.length < 4) { toast('اكتب الكود الأول', true); return; }
      joinRoom(code);
    });
    $('#code').addEventListener('keydown', function (e) { if (e.key === 'Enter') $('#btn-join').click(); });

    $('#btn-copy').addEventListener('click', function () {
      var code = S.room ? S.room.code : '';
      if (navigator.clipboard) navigator.clipboard.writeText(code).then(function () { toast('الكود اتنسخ'); });
      else toast(code);
    });
    $('#btn-start').addEventListener('click', function () { send({ t: 'start' }); });
    $('#btn-bot').addEventListener('click', function () { send({ t: 'addBot' }); });
    $('#btn-unbot').addEventListener('click', function () { send({ t: 'removeBot' }); });
    $('#btn-leave-room').addEventListener('click', leaveRoom);
    $('#btn-menu').addEventListener('click', menuSheet);
    $('#overlay').addEventListener('click', function (e) { if (e.target.id === 'overlay') hideOverlay(); });

    bindSheet();
    connect();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
