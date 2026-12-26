'use strict';

const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');

/* ------------------------------------------------------------------ */
/* Configuration                                                       */
/* ------------------------------------------------------------------ */

const PORT = process.env.PORT || 3000;
const ms = (name, fallback) => Number(process.env[name]) || fallback;

const WINDOW_MS = ms('WINDOW_MS', 6000);            // challenge window after someone's last card
const REVEAL_MS = ms('REVEAL_MS', 4500);            // how long revealed cards stay on screen
const TURN_GRACE_MS = ms('TURN_GRACE_MS', 20000);   // offline grace before auto-passing
const HOST_GRACE_MS = ms('HOST_GRACE_MS', 5000);    // lets a host refresh without losing the crown
const LOBBY_GRACE_MS = ms('LOBBY_GRACE_MS', 60000); // offline lobby seat is freed after this
const EMPTY_ROOM_TTL = ms('EMPTY_ROOM_TTL', 10 * 60 * 1000);
const IDLE_ROOM_TTL = 3 * 60 * 60 * 1000;
const OFFLINE_STEP_MS = 3000;                       // keeps a challenge chance before an offline auto-pass
const FLOOD_BURST = ms('FLOOD_BURST', 30);           // socket messages; refills at a third of this per second
const MAX_PLAYERS = 8;
const MAX_ROOMS = 2000;

const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
const SUITS = ['S', 'H', 'D', 'C'];
const AVATARS = ['🦊', '🐯', '🐼', '🦁', '🐸', '🐵', '🦉', '🐺', '🐙', '🦄', '🐲', '👻'];
const COLORS = ['#e76f51', '#2a9d8f', '#e9c46a', '#8ab17d', '#6c8cff', '#c77dff', '#ff6b9a', '#4cc9f0'];
const EMOTES = ['😂', '🤥', '😎', '😱', '👏', 'Pakka jhoot!', 'Trust me!', 'Chal dikha!'];
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I mix-ups

/* ------------------------------------------------------------------ */
/* HTTP + Socket.io                                                    */
/* ------------------------------------------------------------------ */

const app = express();
app.disable('x-powered-by');
app.use(express.static(path.join(__dirname, 'public')));
app.get('/healthz', (req, res) => res.json({ ok: true, rooms: rooms.size }));

const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 4096, pingInterval: 10000, pingTimeout: 12000 });

/** @type {Map<string, object>} */
const rooms = new Map();

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function makeRoomCode() {
  let code;
  do {
    code = Array.from({ length: 5 }, () => CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]).join('');
  } while (rooms.has(code));
  return code;
}

function cleanName(raw) {
  return String(raw || '').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e]/g, '').trim().slice(0, 16);
}

function cleanAvatar(raw) {
  const a = raw && typeof raw === 'object' ? raw : {};
  return {
    emoji: AVATARS.includes(a.emoji) ? a.emoji : AVATARS[0],
    color: COLORS.includes(a.color) ? a.color : COLORS[0],
  };
}

function uniqueName(room, name) {
  const taken = new Set(room.players.map((p) => p.name.toLowerCase()));
  if (!taken.has(name.toLowerCase())) return name;
  for (let i = 2; ; i++) {
    const candidate = `${name.slice(0, 13)} ${i}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

function makePlayer(room, data, socket) {
  return {
    id: crypto.randomBytes(6).toString('hex'),      // public seat id
    token: crypto.randomBytes(24).toString('hex'),  // private reconnect secret
    name: uniqueName(room, cleanName(data.name)),
    avatar: cleanAvatar(data.avatar),
    socketId: socket.id,
    connected: true,
    ready: false,
    offlineSince: 0,
    hand: [],
    stats: freshStats(),
    lastEmote: 0,
    timers: {},
  };
}

function freshStats() {
  return { bluffsCaught: 0, timesCaught: 0, wrongCalls: 0, cardsPlayed: 0, liesTold: 0 };
}

function shuffle(cards) {
  // Fisher-Yates driven by a cryptographically secure RNG
  for (let i = cards.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [cards[i], cards[j]] = [cards[j], cards[i]];
  }
  return cards;
}

function buildDeck(decks) {
  const cards = [];
  for (let d = 0; d < decks; d++) {
    for (const s of SUITS) {
      for (const r of RANKS) cards.push({ id: `${r}${s}${d}`, r, s });
    }
  }
  return shuffle(cards);
}

const findPlayer = (room, id) => room.players.find((p) => p.id === id);
const connectedCount = (room) => room.players.filter((p) => p.connected).length;
const fx = (room, payload) => io.to(room.code).emit('fx', payload);
const touch = (room) => { room.lastActivity = Date.now(); };

/* ------------------------------------------------------------------ */
/* State serialisation (the only place data leaves the server)         */
/* ------------------------------------------------------------------ */

function publicState(room) {
  const g = room.game;
  const now = Date.now();
  const state = {
    code: room.code,
    phase: room.phase,
    hostId: room.hostId,
    settings: room.settings,
    players: room.players.map((p) => ({
      id: p.id,
      name: p.name,
      avatar: p.avatar,
      connected: p.connected,
      ready: p.ready,
      cardCount: p.hand.length, // counts only, never faces
    })),
    game: null,
    results: room.phase === 'over' ? room.results : null,
  };

  if (g) {
    const current = room.players[g.turn];
    state.game = {
      gameNo: g.gameNo,
      stage: g.stage, // 'turn' | 'window' | 'reveal' | 'done'
      round: g.round,
      turnId: g.stage === 'turn' && current ? current.id : null,
      declaredRank: room.settings.mode === 'sequential' ? RANKS[g.seqIdx] : g.declaredRank,
      newPile: !g.lastPlay,
      pileCount: g.pile.length,
      discardCount: g.discardCount,
      lastPlay: g.lastPlay && {
        id: g.lastPlay.id,
        playerId: g.lastPlay.playerId,
        count: g.lastPlay.cards.length,
        rank: g.lastPlay.rank,
      },
      challengeOpen: g.challengeOpen,
      summary: g.summary,
      timerLeft: g.deadline ? Math.max(0, g.deadline - now) : null,
      timerTotal: g.timerTotal,
      reveal: g.stage === 'reveal' ? g.reveal : null, // face-up by design after a challenge
    };
  }
  return state;
}

function emitState(room) {
  const base = publicState(room);
  for (const p of room.players) {
    if (!p.connected || !p.socketId) continue;
    io.to(p.socketId).emit('state', { ...base, you: { id: p.id, hand: p.hand } });
  }
}

/* ------------------------------------------------------------------ */
/* Game flow                                                           */
/* ------------------------------------------------------------------ */

function clearGameTimer(room) {
  clearTimeout(room.gameTimer);
  room.gameTimer = null;
  if (room.game) {
    room.game.deadline = null;
    room.game.timerTotal = null;
  }
}

function setGameTimer(room, duration, fn, visibleTotal) {
  clearGameTimer(room);
  if (visibleTotal) {
    room.game.deadline = Date.now() + duration;
    room.game.timerTotal = visibleTotal;
  }
  room.gameTimer = setTimeout(() => {
    room.gameTimer = null;
    try {
      fn();
    } catch (err) {
      console.error('timer error', room.code, err);
    }
  }, duration);
}

function startGame(room) {
  const players = room.players;
  for (const p of players) {
    p.hand = [];
    p.stats = freshStats();
    p.ready = false;
  }
  const deck = buildDeck(room.settings.decks);
  deck.forEach((card, i) => players[i % players.length].hand.push(card)); // remainder goes to first seats

  let starter = players.findIndex((p) => p.hand.some((c) => c.r === 'A' && c.s === 'S'));
  if (starter < 0) starter = Math.max(0, players.findIndex((p) => p.id === room.hostId));

  room.gameNo += 1;
  room.phase = 'playing';
  room.results = null;
  room.game = {
    gameNo: room.gameNo,
    stage: 'turn',
    turn: starter,
    round: 1,
    seqIdx: 0,
    declaredRank: null,
    pile: [],
    discardCount: 0,
    lastPlay: null,
    playSeq: 0,
    challengeOpen: false,
    summary: `${players[starter].name} holds the A♠ and starts`,
    turnEndsAt: null,
    deadline: null,
    timerTotal: null,
    reveal: null,
  };
  fx(room, { type: 'deal' });
  setTurn(room, starter);
  emitState(room);
}

function setTurn(room, index) {
  const g = room.game;
  g.stage = 'turn';
  g.turn = index;
  g.turnEndsAt = room.settings.timer ? Date.now() + room.settings.timer * 1000 : null;
  armTurn(room);
}

/** (Re)schedules the current turn. Safe to call whenever connectivity changes. */
function armTurn(room) {
  const g = room.game;
  if (!g || g.stage !== 'turn') return;
  clearGameTimer(room);
  if (connectedCount(room) === 0) return; // pause while nobody is watching

  const p = room.players[g.turn];
  const now = Date.now();
  const total = room.settings.timer * 1000;

  if (p.connected) {
    if (g.turnEndsAt === null) return; // timer off
    const left = Math.max(g.turnEndsAt - now, Math.min(5000, total));
    setGameTimer(room, left, () => autoPass(room), total);
  } else {
    let wait = Math.max(OFFLINE_STEP_MS, p.offlineSince + TURN_GRACE_MS - now);
    if (g.turnEndsAt !== null) wait = Math.min(wait, Math.max(OFFLINE_STEP_MS, g.turnEndsAt - now));
    setGameTimer(room, wait, () => autoPass(room), Math.max(wait, total || TURN_GRACE_MS));
  }
}

function newRound(room, leaderIndex) {
  const g = room.game;
  g.declaredRank = null;
  g.lastPlay = null;
  g.challengeOpen = false;
  g.reveal = null;
  g.round += 1;
  setTurn(room, leaderIndex);
}

/** Pass the current turn (manual, timeout or offline). */
function passTurn(room, auto) {
  const g = room.game;
  const n = room.players.length;
  const actor = room.players[g.turn];
  const next = (g.turn + 1) % n;
  g.challengeOpen = false; // the next player has acted

  if (!g.lastPlay) {
    // Nothing on the table: the lead simply moves on (only reachable by timeout/offline).
    g.summary = `${actor.name} was skipped`;
    fx(room, { type: 'pass', playerId: actor.id, auto: true });
    setTurn(room, next);
    return;
  }

  g.summary = `${actor.name} ${auto ? 'auto-passed' : 'passed'}`;
  fx(room, { type: 'pass', playerId: actor.id, auto: !!auto });

  if (room.players[next].id === g.lastPlay.playerId) {
    const owner = room.players[next];
    g.discardCount += g.pile.length;
    g.summary = `Everyone passed. ${g.pile.length} cards discarded, ${owner.name} leads`;
    fx(room, { type: 'discard', count: g.pile.length });
    g.pile = [];
    newRound(room, next);
  } else {
    setTurn(room, next);
  }
}

function autoPass(room) {
  if (room.phase !== 'playing' || room.game.stage !== 'turn') return;
  passTurn(room, true);
  emitState(room);
}

function playCards(room, player, cardIds, rankInput) {
  const g = room.game;
  if (room.phase !== 'playing' || g.stage !== 'turn') return 'Hold on, you cannot play right now';
  if (room.players[g.turn].id !== player.id) return 'It is not your turn';
  if (!Array.isArray(cardIds) || cardIds.length < 1 || cardIds.length > 4) return 'Select 1 to 4 cards';
  const wanted = new Set(cardIds);
  if (wanted.size !== cardIds.length) return 'Invalid selection';
  const chosen = player.hand.filter((c) => wanted.has(c.id));
  if (chosen.length !== wanted.size) return 'Those cards are not in your hand';

  let rank;
  if (room.settings.mode === 'sequential') {
    rank = RANKS[g.seqIdx];
    g.seqIdx = (g.seqIdx + 1) % RANKS.length;
  } else if (g.declaredRank) {
    rank = g.declaredRank;
  } else {
    if (!RANKS.includes(rankInput)) return 'Choose a rank to declare';
    rank = rankInput;
    g.declaredRank = rank;
  }

  player.hand = player.hand.filter((c) => !wanted.has(c.id));
  g.pile.push(...chosen);
  g.playSeq += 1;
  g.lastPlay = { id: g.playSeq, playerId: player.id, rank, cards: chosen };
  g.challengeOpen = true;
  player.stats.cardsPlayed += chosen.length;
  if (chosen.some((c) => c.r !== rank)) player.stats.liesTold += 1; // revealed only on the final screen
  g.summary = `${player.name} claimed ${chosen.length}× ${rank}`;
  fx(room, { type: 'play', playerId: player.id, count: chosen.length, rank });

  if (player.hand.length === 0) {
    g.stage = 'window';
    g.summary += ' with their LAST cards!';
    setGameTimer(room, WINDOW_MS, () => {
      if (room.phase !== 'playing' || g.stage !== 'window') return;
      endGame(room, player);
      emitState(room);
    }, WINDOW_MS);
  } else {
    setTurn(room, (g.turn + 1) % room.players.length);
  }
  return null;
}

function callBluff(room, challenger, playId) {
  const g = room.game;
  if (room.phase !== 'playing' || (g.stage !== 'turn' && g.stage !== 'window')) return 'Too late to challenge';
  if (!g.challengeOpen || !g.lastPlay || g.lastPlay.id !== playId) return 'Too late to challenge';
  if (g.lastPlay.playerId === challenger.id) return 'You cannot challenge yourself';
  const accused = findPlayer(room, g.lastPlay.playerId);
  if (!accused) return 'Too late to challenge';

  clearGameTimer(room);
  const { cards, rank } = g.lastPlay;
  const truthful = cards.every((c) => c.r === rank);
  const loser = truthful ? challenger : accused;

  if (truthful) {
    challenger.stats.wrongCalls += 1;
  } else {
    challenger.stats.bluffsCaught += 1;
    accused.stats.timesCaught += 1;
  }

  g.stage = 'reveal';
  g.challengeOpen = false;
  g.reveal = {
    challengerId: challenger.id,
    accusedId: accused.id,
    loserId: loser.id,
    rank,
    truthful,
    cards: cards.map((c) => ({ r: c.r, s: c.s })),
    pileCount: g.pile.length,
  };
  g.summary = truthful
    ? `${accused.name} told the truth. ${challenger.name} takes ${g.pile.length} cards`
    : `${accused.name} was bluffing and takes ${g.pile.length} cards`;

  fx(room, { type: 'bluff', playerId: challenger.id });
  fx(room, { type: 'reveal', truthful });
  setGameTimer(room, REVEAL_MS, () => {
    finishReveal(room);
    emitState(room);
  });
  return null;
}

function finishReveal(room) {
  const g = room.game;
  if (room.phase !== 'playing' || g.stage !== 'reveal') return;
  clearGameTimer(room);
  const { challengerId, accusedId, loserId, truthful } = g.reveal;
  const loser = findPlayer(room, loserId);
  const accused = findPlayer(room, accusedId);

  loser.hand.push(...g.pile);
  g.pile = [];
  g.lastPlay = null;
  g.reveal = null;

  if (truthful && accused.hand.length === 0) {
    endGame(room, accused);
    return;
  }
  const leaderId = truthful ? accusedId : challengerId;
  newRound(room, room.players.findIndex((p) => p.id === leaderId));
}

function endGame(room, winner) {
  clearGameTimer(room);
  const g = room.game;
  g.stage = 'done';
  g.challengeOpen = false;
  g.summary = `${winner.name} wins!`;
  room.phase = 'over';

  const standings = [...room.players]
    .sort((a, b) => (a === winner ? -1 : b === winner ? 1 : a.hand.length - b.hand.length))
    .map((p) => ({
      id: p.id,
      name: p.name,
      avatar: p.avatar,
      cardsRemaining: p.hand.length,
      ...p.stats,
    }));
  room.results = { winnerId: winner.id, standings };
  fx(room, { type: 'win', playerId: winner.id });
}

function returnToLobby(room) {
  clearGameTimer(room);
  room.phase = 'lobby';
  room.game = null;
  room.results = null;
  for (const p of room.players) {
    p.hand = [];
    p.ready = false;
    if (!p.connected) scheduleLobbyRemoval(room, p);
  }
}

/* ------------------------------------------------------------------ */
/* Membership                                                          */
/* ------------------------------------------------------------------ */

function promoteHost(room) {
  const current = findPlayer(room, room.hostId);
  if (current && current.connected) return;
  const next = room.players.find((p) => p.connected);
  if (next) room.hostId = next.id;
  else if (!current && room.players[0]) room.hostId = room.players[0].id;
}

function destroyRoom(room) {
  clearGameTimer(room);
  for (const p of room.players) Object.values(p.timers).forEach(clearTimeout);
  rooms.delete(room.code);
}

function removePlayer(room, player) {
  Object.values(player.timers).forEach(clearTimeout);

  // Resolve a pending reveal first so that no one vanishes mid-resolution.
  if (room.phase === 'playing' && room.game.stage === 'reveal') finishReveal(room);

  const index = room.players.indexOf(player);
  if (index < 0) return;
  const g = room.game;
  const playing = room.phase === 'playing';
  const hadTurn = playing && g.turn === index;
  const ownedLastPlay = playing && g.lastPlay && g.lastPlay.playerId === player.id;

  room.players.splice(index, 1);
  if (room.players.length === 0) {
    destroyRoom(room);
    return;
  }
  if (room.hostId === player.id) {
    room.hostId = (room.players.find((p) => p.connected) || room.players[0]).id;
  }

  if (playing) {
    g.discardCount += player.hand.length;
    if (index < g.turn) g.turn -= 1;
    g.turn %= room.players.length;
    g.summary = `${player.name} left the table`;

    if (room.players.length === 1) {
      endGame(room, room.players[0]);
    } else if (ownedLastPlay) {
      // Their claim can no longer be challenged: clear the pile and carry on.
      const leader = g.stage === 'window' ? index % room.players.length : g.turn;
      g.discardCount += g.pile.length;
      g.pile = [];
      newRound(room, leader);
    } else if (hadTurn) {
      // The seat that slid into this index is next.
      if (g.lastPlay && room.players[g.turn].id === g.lastPlay.playerId) {
        g.discardCount += g.pile.length;
        g.pile = [];
        newRound(room, g.turn);
      } else {
        setTurn(room, g.turn);
      }
    }
  }
  emitState(room);
}

function scheduleLobbyRemoval(room, player) {
  clearTimeout(player.timers.lobby);
  player.timers.lobby = setTimeout(() => {
    if (room.phase === 'lobby' && !player.connected && rooms.get(room.code) === room) removePlayer(room, player);
  }, LOBBY_GRACE_MS);
}

function handleDisconnect(room, player) {
  player.connected = false;
  player.socketId = null;
  player.offlineSince = Date.now();
  touch(room);

  if (room.hostId === player.id) {
    clearTimeout(player.timers.host);
    player.timers.host = setTimeout(() => {
      if (rooms.get(room.code) !== room || player.connected) return;
      promoteHost(room);
      emitState(room);
    }, HOST_GRACE_MS);
  }

  if (room.phase === 'lobby') scheduleLobbyRemoval(room, player);
  if (room.phase === 'playing') {
    if (connectedCount(room) === 0) {
      if (room.game.stage === 'turn') clearGameTimer(room);
    } else if (room.game.stage === 'turn' && room.players[room.game.turn] === player) {
      armTurn(room);
    }
  }
  emitState(room);
}

function handleReconnect(room, player, socket) {
  const wasEmpty = connectedCount(room) === 0;
  if (player.socketId && player.socketId !== socket.id) {
    const old = io.sockets.sockets.get(player.socketId);
    if (old) {
      old.data.roomCode = null;
      old.data.playerId = null;
      old.leave(room.code);
      old.emit('replaced');
    }
  }
  clearTimeout(player.timers.host);
  clearTimeout(player.timers.lobby);
  player.socketId = socket.id;
  player.connected = true;
  player.offlineSince = 0;
  attach(socket, room, player);
  promoteHost(room);
  touch(room);

  if (room.phase === 'playing' && room.game.stage === 'turn' && (wasEmpty || room.players[room.game.turn] === player)) {
    armTurn(room);
  }
}

function attach(socket, room, player) {
  socket.data.roomCode = room.code;
  socket.data.playerId = player.id;
  socket.join(room.code);
}

function leaveCurrent(socket) {
  const room = rooms.get(socket.data.roomCode);
  if (!room) return;
  const player = findPlayer(room, socket.data.playerId);
  socket.leave(room.code);
  socket.data.roomCode = null;
  socket.data.playerId = null;
  if (player) removePlayer(room, player);
}

/* ------------------------------------------------------------------ */
/* Socket events                                                       */
/* ------------------------------------------------------------------ */

io.on('connection', (socket) => {
  let budget = FLOOD_BURST;
  let refilled = Date.now();

  /** Wraps a handler with flood protection, input checks and error safety. */
  function on(event, handler) {
    socket.on(event, (data, ack) => {
      const reply = typeof ack === 'function' ? ack : typeof data === 'function' ? data : () => {};
      const now = Date.now();
      budget = Math.min(FLOOD_BURST, budget + ((now - refilled) / 1000) * (FLOOD_BURST / 3));
      refilled = now;
      if (budget < 1) return reply({ ok: false, error: 'Slow down a little' });
      budget -= 1;
      try {
        handler(data && typeof data === 'object' ? data : {}, reply);
      } catch (err) {
        console.error(event, err);
        reply({ ok: false, error: 'Something went wrong' });
      }
    });
  }

  /** Same as `on`, but only for sockets seated in a room. */
  function onSeated(event, handler) {
    on(event, (data, reply) => {
      const room = rooms.get(socket.data.roomCode);
      const player = room && findPlayer(room, socket.data.playerId);
      if (!player) return reply({ ok: false, error: 'You are not in a room' });
      touch(room);
      const error = handler(room, player, data);
      reply(error ? { ok: false, error } : { ok: true });
    });
  }

  const hostOnly = (room, player) => (room.hostId === player.id ? null : 'Only the host can do that');

  on('create', (data, reply) => {
    if (!cleanName(data.name)) return reply({ ok: false, error: 'Enter your name first' });
    if (rooms.size >= MAX_ROOMS) return reply({ ok: false, error: 'Server is full, try again later' });
    leaveCurrent(socket);
    const room = {
      code: makeRoomCode(),
      phase: 'lobby',
      hostId: null,
      settings: { mode: 'classic', decks: 1, timer: 30 },
      players: [],
      game: null,
      gameNo: 0,
      results: null,
      gameTimer: null,
      lastActivity: Date.now(),
    };
    const player = makePlayer(room, data, socket);
    room.players.push(player);
    room.hostId = player.id;
    rooms.set(room.code, room);
    attach(socket, room, player);
    reply({ ok: true, code: room.code, token: player.token });
    emitState(room);
  });

  on('join', (data, reply) => {
    if (!cleanName(data.name)) return reply({ ok: false, error: 'Enter your name first' });
    const code = String(data.code || '').trim().toUpperCase();
    const room = rooms.get(code);
    if (!room) return reply({ ok: false, error: 'Room not found. Check the code and try again.' });
    if (room.phase !== 'lobby') return reply({ ok: false, error: 'That game is already in progress.' });
    if (room.players.length >= MAX_PLAYERS) return reply({ ok: false, error: 'That room is full (8 players).' });
    leaveCurrent(socket);
    if (rooms.get(code) !== room) return reply({ ok: false, error: 'Room not found.' });
    const player = makePlayer(room, data, socket);
    room.players.push(player);
    attach(socket, room, player);
    promoteHost(room);
    touch(room);
    reply({ ok: true, code: room.code, token: player.token });
    emitState(room);
  });

  on('resume', (data, reply) => {
    const room = rooms.get(String(data.code || '').toUpperCase());
    const player = room && room.players.find((p) => p.token === data.token);
    if (!player) return reply({ ok: false, error: 'Your previous game has ended.' });
    handleReconnect(room, player, socket);
    reply({ ok: true, code: room.code, token: player.token });
    emitState(room);
  });

  on('leave', (data, reply) => {
    leaveCurrent(socket);
    reply({ ok: true });
  });

  onSeated('ready', (room, player, data) => {
    if (room.phase !== 'lobby') return 'The game has already started';
    player.ready = !!data.ready;
    emitState(room);
    return null;
  });

  onSeated('settings', (room, player, data) => {
    const denied = hostOnly(room, player);
    if (denied) return denied;
    if (room.phase !== 'lobby') return 'Settings are locked during a game';
    if (['classic', 'sequential'].includes(data.mode)) room.settings.mode = data.mode;
    if ([1, 2].includes(data.decks)) room.settings.decks = data.decks;
    if ([0, 20, 30, 45].includes(data.timer)) room.settings.timer = data.timer;
    emitState(room);
    return null;
  });

  onSeated('start', (room, player) => {
    const denied = hostOnly(room, player);
    if (denied) return denied;
    if (room.phase !== 'lobby') return 'The game has already started';
    for (const p of [...room.players]) if (!p.connected) removePlayer(room, p);
    if (room.players.length < 2) return 'You need at least 2 players';
    startGame(room);
    return null;
  });

  onSeated('play', (room, player, data) => {
    if (room.phase !== 'playing') return 'No game in progress';
    const error = playCards(room, player, data.cardIds, data.rank);
    if (!error) emitState(room);
    return error;
  });

  onSeated('pass', (room, player) => {
    if (room.phase !== 'playing' || room.game.stage !== 'turn') return 'You cannot pass right now';
    if (room.players[room.game.turn].id !== player.id) return 'It is not your turn';
    if (!room.game.lastPlay) return 'You lead this round, so you must play';
    passTurn(room, false);
    emitState(room);
    return null;
  });

  onSeated('bluff', (room, player, data) => {
    if (room.phase !== 'playing') return 'No game in progress';
    const error = callBluff(room, player, data.playId);
    if (!error) emitState(room);
    return error;
  });

  onSeated('emote', (room, player, data) => {
    if (!EMOTES.includes(data.emote)) return 'Unknown reaction';
    const now = Date.now();
    if (now - player.lastEmote < 1200) return null;
    player.lastEmote = now;
    fx(room, { type: 'emote', playerId: player.id, emote: data.emote });
    return null;
  });

  onSeated('playAgain', (room, player) => {
    const denied = hostOnly(room, player);
    if (denied) return denied;
    if (room.phase !== 'over') return 'The game is not over yet';
    for (const p of [...room.players]) if (!p.connected) removePlayer(room, p);
    if (room.players.length < 2) {
      returnToLobby(room);
      emitState(room);
      return 'Waiting for more players';
    }
    startGame(room);
    return null;
  });

  onSeated('toLobby', (room, player) => {
    const denied = hostOnly(room, player);
    if (denied) return denied;
    if (room.phase !== 'over') return 'The game is not over yet';
    returnToLobby(room);
    emitState(room);
    return null;
  });

  socket.on('disconnect', () => {
    const room = rooms.get(socket.data.roomCode);
    const player = room && findPlayer(room, socket.data.playerId);
    if (player && player.socketId === socket.id) handleDisconnect(room, player);
  });
});

/* ------------------------------------------------------------------ */
/* Cleanup + boot                                                      */
/* ------------------------------------------------------------------ */

setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    const empty = connectedCount(room) === 0 && now - room.lastActivity > EMPTY_ROOM_TTL;
    if (empty || now - room.lastActivity > IDLE_ROOM_TTL) {
      io.to(room.code).emit('expired');
      io.in(room.code).socketsLeave(room.code);
      destroyRoom(room);
    }
  }
}, 60 * 1000).unref();

server.listen(PORT, () => console.log(`Bluff server running on http://localhost:${PORT}`));
