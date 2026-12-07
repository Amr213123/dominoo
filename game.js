/* ============================================================
   Domino game engine (shared by the Node server and the browser)
   Pure functions over a plain-JSON match state.
   ============================================================ */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root && !root.DominoEngine) root.DominoEngine = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var MODES = {
    '101': {
      id: '101', name: '101', sub: 'لاعبين اتنين',
      players: 2, handSize: 7, target: 101, teams: false, noDoubleBlank: false
    },
    '151-3': {
      id: '151-3', name: '151 ثلاثي', sub: 'تلات لاعبين',
      players: 3, handSize: 9, target: 151, teams: false, noDoubleBlank: true
    },
    '151-4t': {
      id: '151-4t', name: '151 فرق', sub: 'أربعة، فريقين متقابلين',
      players: 4, handSize: 7, target: 151, teams: true, noDoubleBlank: false
    },
    '151-4s': {
      id: '151-4s', name: '151 فردي', sub: 'أربعة، كل واحد لوحده',
      players: 4, handSize: 7, target: 151, teams: false, noDoubleBlank: false
    }
  };

  function fullSet(noDoubleBlank) {
    var out = [];
    for (var a = 0; a <= 6; a++) {
      for (var b = a; b <= 6; b++) {
        if (noDoubleBlank && a === 0 && b === 0) continue;
        out.push({ id: a + '-' + b, a: a, b: b });
      }
    }
    return out;
  }

  function shuffle(arr) {
    for (var i = arr.length - 1; i > 0; i--) {
      var j = Math.floor(Math.random() * (i + 1));
      var t = arr[i]; arr[i] = arr[j]; arr[j] = t;
    }
    return arr;
  }

  function sortHand(h) {
    return h.slice().sort(function (x, y) {
      return (y.a + y.b) - (x.a + x.b) || y.a - x.a;
    });
  }

  function tileName(t) { return '[' + t.a + '|' + t.b + ']'; }
  function pipTotal(hand) { return hand.reduce(function (s, t) { return s + t.a + t.b; }, 0); }

  function log(st, text, seat) {
    st.log.push({ text: text, seat: (seat === undefined ? null : seat) });
    if (st.log.length > 80) st.log.shift();
  }

  function createMatch(modeId, names) {
    var mode = MODES[modeId];
    if (!mode) throw new Error('الوضع ده مش موجود');
    if (!names || names.length !== mode.players) throw new Error('عدد اللاعبين مش مطابق للوضع');
    var st = {
      mode: modeId, modeName: mode.name, target: mode.target, teams: mode.teams,
      seats: names.map(function (n) { return { name: n, hand: [] }; }),
      teamOf: mode.teams ? [0, 1, 0, 1] : names.map(function (_, i) { return i; }),
      scores: mode.teams ? [0, 0] : names.map(function () { return 0; }),
      round: 0, turn: 0, starter: 0,
      chain: [], leftEnd: null, rightEnd: null, boneyard: [],
      passes: 0, drewThisTurn: false, phase: 'playing',
      roundResult: null, matchWinner: null, lastMove: null, log: []
    };
    startRound(st, true);
    return st;
  }

  function findStarter(st) {
    var best = 0, bestKey = -1;
    st.seats.forEach(function (s, i) {
      s.hand.forEach(function (t) {
        var key = (t.a === t.b ? 100 : 0) + t.a + t.b;
        if (key > bestKey) { bestKey = key; best = i; }
      });
    });
    return best;
  }

  function startRound(st, firstRound) {
    var mode = MODES[st.mode];
    st.round += 1;
    var deck = shuffle(fullSet(mode.noDoubleBlank));
    st.seats.forEach(function (s) { s.hand = []; });
    for (var i = 0; i < mode.handSize; i++) {
      for (var p = 0; p < st.seats.length; p++) st.seats[p].hand.push(deck.pop());
    }
    st.seats.forEach(function (s) { s.hand = sortHand(s.hand); });
    st.boneyard = deck;
    st.chain = []; st.leftEnd = null; st.rightEnd = null;
    st.passes = 0; st.drewThisTurn = false; st.lastMove = null;
    st.phase = 'playing'; st.roundResult = null; st.matchWinner = null;
    st.turn = firstRound ? findStarter(st) : (st.starter % st.seats.length);
    st.log = [];
    log(st, 'الجولة ' + st.round + ' بدأت، ' + st.seats[st.turn].name + ' هيبدأ', st.turn);
  }

  function nextRound(st) {
    if (st.phase !== 'roundEnd') throw new Error('مفيش جولة مستنية');
    startRound(st, false);
  }

  function endsFor(st, tile) {
    if (!st.chain.length) return ['start'];
    var out = [];
    if (tile.a === st.leftEnd || tile.b === st.leftEnd) out.push('left');
    if (tile.a === st.rightEnd || tile.b === st.rightEnd) out.push('right');
    return out;
  }

  function canPlayTile(st, tile) { return endsFor(st, tile).length > 0; }

  function hasPlay(st, seat) {
    return st.seats[seat].hand.some(function (t) { return canPlayTile(st, t); });
  }

  function place(st, tile, end) {
    if (!st.chain.length) {
      st.chain.push({ id: tile.id, a: tile.a, b: tile.b });
      st.leftEnd = tile.a; st.rightEnd = tile.b;
      return;
    }
    if (end === 'left') {
      var otherL = (tile.a === st.leftEnd) ? tile.b : tile.a;
      st.chain.unshift({ id: tile.id, a: otherL, b: st.leftEnd });
      st.leftEnd = otherL;
    } else {
      var otherR = (tile.b === st.rightEnd) ? tile.a : tile.b;
      st.chain.push({ id: tile.id, a: st.rightEnd, b: otherR });
      st.rightEnd = otherR;
    }
  }

  function nextTurn(st) { st.turn = (st.turn + 1) % st.seats.length; }

  function seatPips(st, seat) { return pipTotal(st.seats[seat].hand); }

  function labelFor(st, idx) {
    if (idx === null || idx === undefined) return '—';
    return st.teams ? ('الفريق ' + (idx === 0 ? 'أ' : 'ب')) : st.seats[idx].name;
  }

  function finishRound(st, reason, winnerSeat) {
    var pips = st.seats.map(function (s, i) { return seatPips(st, i); });
    var winner = null;      /* scoring slot: team index in team mode, seat index otherwise */
    var starter = st.starter;
    var points = 0;

    if (reason === 'blocked') {
      if (st.teams) {
        var t0 = pips[0] + pips[2], t1 = pips[1] + pips[3];
        if (t0 < t1) { winner = 0; points = t1; }
        else if (t1 < t0) { winner = 1; points = t0; }
        if (winner !== null) starter = st.teamOf.indexOf(winner);
      } else {
        var min = Infinity, w = null, tie = false;
        pips.forEach(function (p, i) {
          if (p < min) { min = p; w = i; tie = false; }
          else if (p === min) { tie = true; }
        });
        winner = tie ? null : w;
        points = tie ? 0 : pips.reduce(function (s, p) { return s + p; }, 0) - min;
        if (winner !== null) starter = winner;
      }
      log(st, winner === null
        ? 'الجولة اتقفلت ومحدش كسب'
        : ('الجولة اتقفلت، ' + labelFor(st, winner) + ' كسب ' + points + ' نقطة'));
    } else {
      if (st.teams) {
        var team = st.teamOf[winnerSeat];
        winner = team;
        points = pips.filter(function (p, i) { return st.teamOf[i] !== team; })
          .reduce(function (s, p) { return s + p; }, 0);
      } else {
        winner = winnerSeat;
        points = pips.reduce(function (s, p) { return s + p; }, 0) - pips[winnerSeat];
      }
      starter = winnerSeat;
      log(st, st.seats[winnerSeat].name + ' خلص طوبه وكسب ' + points + ' نقطة');
    }

    if (winner !== null) { st.scores[winner] += points; st.starter = starter; }

    st.roundResult = {
      reason: reason, winner: winner, points: points, pips: pips,
      scores: st.scores.slice(),
      names: st.seats.map(function (s) { return s.name; }),
      winnerLabel: labelFor(st, winner)
    };

    var done = st.scores.some(function (s) { return s >= st.target; });
    if (done) {
      st.phase = 'matchEnd';
      var top = Math.max.apply(null, st.scores);
      st.matchWinner = st.scores.indexOf(top);
      st.matchWinnerLabel = labelFor(st, st.matchWinner);
      log(st, 'الماتش خلص، ' + st.matchWinnerLabel + ' كسب');
    } else {
      st.phase = 'roundEnd';
    }
  }

  function playTile(st, seat, tileId, end) {
    if (st.phase !== 'playing') throw new Error('الجولة خلصت');
    if (seat !== st.turn) throw new Error('مش دورك');
    var hand = st.seats[seat].hand;
    var idx = -1;
    for (var i = 0; i < hand.length; i++) if (hand[i].id === tileId) { idx = i; break; }
    if (idx < 0) throw new Error('الطوبة دي مش في إيدك');
    var tile = hand[idx];
    var opts = endsFor(st, tile);
    if (!opts.length) throw new Error('الطوبة دي مش بتنفع');

    var chosen = end;
    if (!chosen || chosen === 'start' || !st.chain.length) chosen = 'start';
    if (chosen !== 'start' && opts.indexOf(chosen) < 0) throw new Error('الطوبة مش بتنفع على الطرف ده');

    hand.splice(idx, 1);
    place(st, tile, chosen);
    st.passes = 0; st.drewThisTurn = false;
    st.lastMove = { seat: seat, tileId: tile.id, end: chosen };
    log(st, st.seats[seat].name + ' لعب ' + tileName(tile), seat);

    if (!hand.length) { finishRound(st, 'domino', seat); return { event: 'roundEnd' }; }
    nextTurn(st);
    return { event: 'play' };
  }

  function drawTile(st, seat) {
    if (st.phase !== 'playing') throw new Error('الجولة خلصت');
    if (seat !== st.turn) throw new Error('مش دورك');
    if (hasPlay(st, seat)) throw new Error('عندك طوبة تنزل بيها');
    if (!st.boneyard.length) throw new Error('البركة فاضية، اعمل باص');
    var t = st.boneyard.pop();
    st.seats[seat].hand.push(t);
    st.seats[seat].hand = sortHand(st.seats[seat].hand);
    log(st, st.seats[seat].name + ' سحب طوبة', seat);
    if (canPlayTile(st, t)) {
      st.drewThisTurn = true;
      return { event: 'draw', playable: true, tile: t };
    }
    st.drewThisTurn = false;
    log(st, 'المسحوبة مش بتنفع، الدور عدّى', seat);
    nextTurn(st);
    return { event: 'draw', playable: false };
  }

  function passTurn(st, seat) {
    if (st.phase !== 'playing') throw new Error('الجولة خلصت');
    if (seat !== st.turn) throw new Error('مش دورك');
    if (hasPlay(st, seat)) throw new Error('عندك طوبة تنزل بيها');
    if (st.boneyard.length) throw new Error('لسه في البركة، اسحب الأول');
    st.passes += 1;
    log(st, st.seats[seat].name + ' باص', seat);
    if (st.passes >= st.seats.length) { finishRound(st, 'blocked', null); return { event: 'roundEnd' }; }
    nextTurn(st);
    return { event: 'pass' };
  }

  /* What one seat is allowed to see. */
  function viewFor(st, seat) {
    var hand = (seat >= 0 && st.seats[seat]) ? sortHand(st.seats[seat].hand) : [];
    return {
      mode: st.mode, modeName: st.modeName, target: st.target, teams: st.teams,
      round: st.round, phase: st.phase, turn: st.turn, teamOf: st.teamOf,
      scores: st.scores.slice(), names: st.seats.map(function (s) { return s.name; }),
      seats: st.seats.map(function (s, i) {
        return { name: s.name, count: s.hand.length, team: st.teamOf[i], pips: seatPips(st, i) };
      }),
      hand: hand,
      handEnds: hand.map(function (t) { return { id: t.id, ends: endsFor(st, t) }; }),
      chain: st.chain, leftEnd: st.leftEnd, rightEnd: st.rightEnd,
      boneyardCount: st.boneyard.length,
      log: st.log.slice(-40),
      roundResult: st.roundResult, matchWinner: st.matchWinner,
      matchWinnerLabel: st.matchWinnerLabel || null,
      lastMove: st.lastMove, drewThisTurn: st.drewThisTurn,
      canPlay: st.phase === 'playing' ? hasPlay(st, seat) : null
    };
  }

  return {
    MODES: MODES,
    fullSet: fullSet, sortHand: sortHand, pipTotal: pipTotal, labelFor: labelFor,
    createMatch: createMatch, startRound: startRound, nextRound: nextRound,
    endsFor: endsFor, canPlayTile: canPlayTile, hasPlay: hasPlay,
    playTile: playTile, drawTile: drawTile, passTurn: passTurn,
    viewFor: viewFor, seatPips: seatPips
  };
});
