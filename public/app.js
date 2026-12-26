/* global io */
(() => {
  'use strict';

  const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
  const SUIT_SYMBOL = { S: '♠', H: '♥', D: '♦', C: '♣' };
  const SUIT_ORDER = { S: 0, H: 1, C: 2, D: 3 };
  const AVATARS = ['🦊', '🐯', '🐼', '🦁', '🐸', '🐵', '🦉', '🐺', '🐙', '🦄', '🐲', '👻'];
  const COLORS = ['#e76f51', '#2a9d8f', '#e9c46a', '#8ab17d', '#6c8cff', '#c77dff', '#ff6b9a', '#4cc9f0'];
  const EMOTES = ['😂', '🤥', '😎', '😱', '👏', 'Pakka jhoot!', 'Trust me!', 'Chal dikha!'];
  const BUBBLE_MS = 2400;

  const $ = (id) => document.getElementById(id);

  /* ---------------- Storage (safe in private modes) ---------------- */
  const store = {
    get(key) {
      try { return JSON.parse(sessionStorage.getItem(key)); } catch { return null; }
    },
    set(key, value) {
      try { sessionStorage.setItem(key, JSON.stringify(value)); } catch { /* storage unavailable */ }
    },
    del(key) {
      try { sessionStorage.removeItem(key); } catch { /* storage unavailable */ }
    },
  };

  /* ---------------- Local state ---------------- */
  let state = null;
  let session = store.get('bluff_session');
  const profile = store.get('bluff_profile') || {
    name: '',
    avatar: {
      emoji: AVATARS[Math.floor(Math.random() * AVATARS.length)],
      color: COLORS[Math.floor(Math.random() * COLORS.length)],
    },
  };
  const selected = new Set();
  const bubbles = new Map(); // playerId -> { text, kind, timer }
  let sortByRank = !!store.get('bluff_sort');
  let muted = !!store.get('bluff_mute');
  let timerEnd = null;
  let timerTotal = null;
  let dealPending = false;
  let lastReveal = '';
  let lastTurnKey = '';
  let confettiFor = 0;
  let busy = false;

  const urlRoom = (new URLSearchParams(location.search).get('room') || '')
    .toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5);
  if (urlRoom && session && session.code !== urlRoom) {
    session = null;
    store.del('bluff_session');
  }

  /* ---------------- Sound (synthesised, no files) ---------------- */
  const sound = (() => {
    let ctx = null;

    function unlock() {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!ctx) ctx = new Ctx();
      if (ctx.state === 'suspended') ctx.resume();
    }

    function tone(freq, start, duration, type = 'sine', volume = 0.12, endFreq = null) {
      const t = ctx.currentTime + start;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, t);
      if (endFreq) osc.frequency.exponentialRampToValueAtTime(endFreq, t + duration);
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(volume, t + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + duration);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + duration + 0.02);
    }

    function swish(start, duration, volume) {
      const length = Math.floor(ctx.sampleRate * duration);
      const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < length; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / length);
      const source = ctx.createBufferSource();
      const filter = ctx.createBiquadFilter();
      const gain = ctx.createGain();
      filter.type = 'bandpass';
      filter.frequency.value = 2200;
      gain.gain.value = volume;
      source.buffer = buffer;
      source.connect(filter).connect(gain).connect(ctx.destination);
      source.start(ctx.currentTime + start);
    }

    const effects = {
      deal: () => { for (let i = 0; i < 7; i++) swish(i * 0.09, 0.07, 0.25); },
      play: () => { swish(0, 0.12, 0.35); tone(160, 0.05, 0.1, 'triangle', 0.15, 80); },
      pass: () => tone(520, 0, 0.08, 'sine', 0.08, 380),
      bluff: () => {
        tone(150, 0, 0.45, 'sawtooth', 0.16, 70);
        tone(157, 0, 0.45, 'square', 0.08, 73);
      },
      lie: () => { tone(330, 0, 0.18, 'square', 0.08); tone(220, 0.18, 0.35, 'square', 0.08, 150); },
      truth: () => { tone(440, 0, 0.14, 'triangle', 0.14); tone(660, 0.14, 0.3, 'triangle', 0.14); },
      win: () => [523, 659, 784, 1047].forEach((f, i) => tone(f, i * 0.14, i === 3 ? 0.6 : 0.2, 'triangle', 0.16)),
      turn: () => { tone(740, 0, 0.1, 'sine', 0.1); tone(988, 0.1, 0.16, 'sine', 0.1); },
    };

    return {
      unlock,
      play(name) {
        if (muted || !ctx || ctx.state !== 'running' || !effects[name]) return;
        effects[name]();
      },
    };
  })();
  document.addEventListener('pointerdown', sound.unlock, { passive: true });

  /* ---------------- UI helpers ---------------- */
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function avatarNode(avatar) {
    const node = el('div', 'avatar', avatar.emoji);
    node.style.background = avatar.color;
    return node;
  }

  let toastTimer = null;
  function toast(message) {
    const node = $('toast');
    node.textContent = message;
    node.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => node.classList.remove('show'), 2400);
  }

  function showScreen(name) {
    for (const s of ['landing', 'lobby', 'game']) $(`screen-${s}`).classList.toggle('hidden', s !== name);
  }

  async function copyText(text, message) {
    try {
      await navigator.clipboard.writeText(text);
      toast(message);
    } catch {
      // Fallback for plain-http LAN testing, where the Clipboard API is unavailable
      const area = el('textarea');
      area.value = text;
      area.style.cssText = 'position:fixed;opacity:0';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      toast(ok ? message : `Copy this: ${text}`);
    }
  }

  /* ---------------- Networking ---------------- */
  const socket = io();

  function send(event, data, done) {
    if (!socket.connected) {
      toast('Reconnecting, try again in a second');
      if (done) done({ ok: false });
      return;
    }
    socket.timeout(7000).emit(event, data || {}, (timeout, res) => {
      if (timeout) res = { ok: false, error: 'Server did not respond' };
      if (!res.ok && res.error) toast(res.error);
      if (done) done(res);
    });
  }

  function leaveToLanding(message) {
    session = null;
    state = null;
    store.del('bluff_session');
    selected.clear();
    bubbles.clear();
    timerEnd = null;
    history.replaceState(null, '', location.pathname);
    $('winner').classList.add('hidden');
    $('rank-modal').classList.add('hidden');
    showScreen('landing');
    $('landing-error').textContent = message || '';
  }

  function enterRoom(res) {
    session = { code: res.code, token: res.token };
    store.set('bluff_session', session);
    history.replaceState(null, '', `?room=${res.code}`);
    $('landing-error').textContent = '';
  }

  socket.on('connect', () => {
    $('offline').classList.add('hidden');
    if (!session) return;
    socket.emit('resume', session, (res) => {
      if (res.ok) enterRoom(res);
      else leaveToLanding(res.error);
    });
  });
  socket.on('disconnect', () => $('offline').classList.remove('hidden'));
  socket.on('replaced', () => leaveToLanding('This seat was opened in another tab.'));
  socket.on('expired', () => leaveToLanding('The room expired.'));
  socket.on('state', (next) => {
    state = next;
    render();
  });
  socket.on('fx', handleFx);

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !socket.connected) socket.connect();
  });

  /* ---------------- Landing ---------------- */
  function buildPickers() {
    const draw = () => {
      $('emoji-picker').replaceChildren(...AVATARS.map((emoji) => {
        const button = el('button', profile.avatar.emoji === emoji ? 'on' : '', emoji);
        button.type = 'button';
        button.onclick = () => { profile.avatar.emoji = emoji; store.set('bluff_profile', profile); draw(); };
        return button;
      }));
      $('color-picker').replaceChildren(...COLORS.map((color) => {
        const button = el('button', profile.avatar.color === color ? 'on' : '');
        button.type = 'button';
        button.style.background = color;
        button.setAttribute('aria-label', `Colour ${color}`);
        button.onclick = () => { profile.avatar.color = color; store.set('bluff_profile', profile); draw(); };
        return button;
      }));
    };
    draw();
  }

  function requireProfile() {
    profile.name = $('name').value.trim();
    if (!profile.name) {
      $('landing-error').textContent = 'Enter your display name first.';
      $('name').focus();
      return false;
    }
    store.set('bluff_profile', profile);
    return true;
  }

  function enter(event, extra) {
    if (busy || !requireProfile()) return;
    busy = true;
    send(event, { name: profile.name, avatar: profile.avatar, ...extra }, (res) => {
      busy = false;
      if (res.ok) enterRoom(res);
      else $('landing-error').textContent = res.error || '';
    });
  }

  $('name').value = profile.name;
  $('code').value = urlRoom;
  $('name').addEventListener('input', () => {
    profile.name = $('name').value.trim();
    store.set('bluff_profile', profile);
  });
  $('code').addEventListener('input', () => {
    $('code').value = $('code').value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  });
  $('btn-create').onclick = () => enter('create');
  $('join-form').onsubmit = (e) => {
    e.preventDefault();
    const code = $('code').value.trim();
    if (code.length !== 5) {
      $('landing-error').textContent = 'Room codes are 5 characters.';
      return;
    }
    enter('join', { code });
  };

  /* ---------------- Lobby ---------------- */
  function renderLobby() {
    const me = state.players.find((p) => p.id === state.you.id);
    const isHost = state.hostId === state.you.id;
    $('lobby-code').textContent = state.code;
    $('lobby-count').textContent = `${state.players.length}/8`;

    $('lobby-players').replaceChildren(...state.players.map((p) => {
      const item = el('li', p.connected ? '' : 'offline-player');
      item.append(
        avatarNode(p.avatar),
        el('span', 'pname', `${p.id === state.hostId ? '👑 ' : ''}${p.name}${p.id === state.you.id ? ' (you)' : ''}`),
        el('span', `tag ${p.connected && p.ready ? 'ready' : ''}`, !p.connected ? '○ Offline' : p.ready ? '✓ Ready' : '● Connected'),
      );
      return item;
    }));

    for (const group of document.querySelectorAll('.segmented')) {
      const key = group.dataset.key;
      for (const button of group.querySelectorAll('button')) {
        button.classList.toggle('on', String(state.settings[key]) === button.dataset.value);
        button.disabled = !isHost;
      }
    }
    $('settings-note').textContent = isHost ? '' : '(only the host can change these)';
    $('deck-hint').textContent = state.players.length >= 6 && state.settings.decks === 1
      ? 'Tip: 2 decks is recommended for 6–8 players.' : '';
    $('mode-help').textContent = state.settings.mode === 'classic'
      ? 'The round leader picks a rank. Everyone else claims the same rank or passes.'
      : 'The claimed rank advances automatically after every play: A, 2, 3 … K, then A again.';

    $('btn-ready').textContent = me.ready ? 'Not ready' : "I'm ready";
    $('btn-start').classList.toggle('hidden', !isHost);
    $('btn-start').disabled = state.players.filter((p) => p.connected).length < 2;
    $('btn-start').textContent = $('btn-start').disabled ? 'Need 2+ players' : 'Start Game';
  }

  $('btn-copy-code').onclick = () => copyText(state.code, 'Room code copied');
  $('btn-copy-link').onclick = () => copyText(`${location.origin}/?room=${state.code}`, 'Invite link copied');
  $('btn-ready').onclick = () => {
    const me = state.players.find((p) => p.id === state.you.id);
    send('ready', { ready: !me.ready });
  };
  $('btn-start').onclick = () => send('start');
  for (const group of document.querySelectorAll('.segmented')) {
    group.addEventListener('click', (e) => {
      const button = e.target.closest('button');
      if (!button || button.disabled) return;
      const key = group.dataset.key;
      const value = key === 'mode' ? button.dataset.value : Number(button.dataset.value);
      send('settings', { [key]: value });
    });
  }

  function leaveRoom() {
    send('leave', {}, (res) => { if (res.ok) leaveToLanding(); });
  }
  $('btn-leave-lobby').onclick = leaveRoom;
  $('btn-leave-over').onclick = leaveRoom;
  $('btn-leave-game').onclick = () => {
    if (window.confirm('Leave the game? Your cards will be discarded.')) leaveRoom();
  };

  /* ---------------- Cards ---------------- */
  function cardNode(card, tag = 'div') {
    const red = card.s === 'H' || card.s === 'D';
    const node = el(tag, `card${red ? ' red' : ''}`);
    const corner = el('span', 'corner', card.r);
    corner.appendChild(el('small', '', SUIT_SYMBOL[card.s]));
    node.append(corner, el('span', 'pip', SUIT_SYMBOL[card.s]));
    return node;
  }

  function sortedHand() {
    const hand = [...state.you.hand];
    if (sortByRank) {
      hand.sort((a, b) => RANKS.indexOf(a.r) - RANKS.indexOf(b.r) || SUIT_ORDER[a.s] - SUIT_ORDER[b.s]);
    }
    return hand;
  }

  function renderHand() {
    const container = $('hand');
    const scroll = container.scrollLeft;
    const hand = sortedHand();
    const owned = new Set(hand.map((c) => c.id));
    for (const id of selected) if (!owned.has(id)) selected.delete(id);

    const nodes = hand.map((card, i) => {
      const node = cardNode(card, 'button');
      node.type = 'button';
      node.setAttribute('aria-label', `${card.r} ${SUIT_SYMBOL[card.s]}`);
      node.setAttribute('aria-pressed', selected.has(card.id));
      if (selected.has(card.id)) node.classList.add('selected');
      if (dealPending) node.style.animationDelay = `${Math.min(i * 35, 900)}ms`;
      node.onclick = () => toggleCard(card.id, node);
      return node;
    });
    if (!nodes.length) nodes.push(el('div', 'empty', 'No cards left!'));
    container.replaceChildren(...nodes);
    if (dealPending) {
      dealPending = false;
      container.classList.add('dealing');
      setTimeout(() => container.classList.remove('dealing'), 1400);
    }
    layoutHand();
    container.scrollLeft = scroll;
  }

  /** Overlap cards just enough to fit; beyond that, the hand scrolls sideways. */
  function layoutHand() {
    const container = $('hand');
    const cards = container.querySelectorAll('.card');
    if (cards.length < 2) return;
    const width = cards[0].offsetWidth;
    const available = container.clientWidth - 16;
    const step = Math.max(28, Math.min(width + 4, (available - width) / (cards.length - 1)));
    container.style.setProperty('--overlap', `${step - width}px`);
  }

  function toggleCard(id, node) {
    if (selected.has(id)) {
      selected.delete(id);
    } else {
      if (selected.size >= 4) {
        toast('You can play at most 4 cards');
        return;
      }
      selected.add(id);
    }
    node.classList.toggle('selected', selected.has(id));
    node.setAttribute('aria-pressed', selected.has(id));
    renderActions();
  }

  $('btn-sort').classList.toggle('on', sortByRank);
  $('btn-sort').onclick = () => {
    sortByRank = !sortByRank;
    store.set('bluff_sort', sortByRank);
    $('btn-sort').classList.toggle('on', sortByRank);
    if (state && state.game) renderHand();
  };

  /* ---------------- Game rendering ---------------- */
  const nameOf = (id) => {
    if (id === state.you.id) return 'You';
    const p = state.players.find((x) => x.id === id);
    return p ? p.name : 'Player';
  };

  function ringNode(player, game) {
    const ring = el('div', 'ring');
    ring.dataset.ring = player.id;
    if (game.turnId === player.id || (game.stage === 'window' && game.lastPlay && game.lastPlay.playerId === player.id)) {
      ring.classList.add('active');
      ring.style.setProperty('--p', '100');
    }
    ring.append(avatarNode(player.avatar), el('span', 'badge', String(player.cardCount)));
    if (player.id === state.hostId) ring.appendChild(el('span', 'crown', '👑'));
    return ring;
  }

  function bubbleNode(playerId) {
    const bubble = bubbles.get(playerId);
    return bubble ? el('div', `bubble ${bubble.kind}`, bubble.text) : null;
  }

  function renderSeats() {
    const game = state.game;
    const myIndex = state.players.findIndex((p) => p.id === state.you.id);
    // Clockwise order starting with the player to my left
    const others = state.players.slice(myIndex + 1).concat(state.players.slice(0, myIndex));
    const n = others.length;

    $('opponents').replaceChildren(...others.map((p, i) => {
      const seat = el('div', `seat${p.connected ? '' : ' offline-player'}`);
      seat.dataset.seat = p.id;
      // Desktop: spread along an ellipse from lower-left, over the top, to lower-right
      const degrees = n === 1 ? 270 : n === 2 ? 215 + i * 110 : 165 + (i * 210) / (n - 1);
      const angle = (degrees * Math.PI) / 180;
      seat.style.setProperty('--x', `${50 + 43 * Math.cos(angle)}%`);
      seat.style.setProperty('--y', `${47 + 35 * Math.sin(angle)}%`);
      // Mobile: gentle arc within the row
      const rowSize = Math.min(n, 4);
      const column = i % rowSize;
      const offset = rowSize > 1 ? Math.abs(column - (rowSize - 1) / 2) : 0;
      seat.style.setProperty('--arc', n <= 4 ? `${offset * 5}px` : '0px');

      seat.append(ringNode(p, game), el('div', 'seat-name', p.name));
      if (!p.connected) seat.appendChild(el('div', 'seat-offline', 'Offline'));
      const bubble = bubbleNode(p.id);
      if (bubble) seat.appendChild(bubble);
      return seat;
    }));

    const me = state.players[myIndex];
    const holder = $('me');
    holder.dataset.seat = me.id;
    holder.replaceChildren(ringNode(me, game), el('span', 'me-name', me.name));
    const bubble = bubbleNode(me.id);
    if (bubble) holder.appendChild(bubble);
  }

  function renderPile(node, count) {
    const layers = Math.min(Math.ceil(count / 2), 7);
    node.replaceChildren(...Array.from({ length: layers }, (_, i) => {
      const card = el('i');
      const tilt = ((i * 37) % 17) - 8;
      card.style.transform = `translate(${i * 0.8}px, ${-i * 1.2}px) rotate(${tilt}deg)`;
      return card;
    }));
  }

  function renderCenter() {
    const game = state.game;
    const sequential = state.settings.mode === 'sequential';
    $('rank-pill').textContent = game.declaredRank
      ? `${sequential ? 'Next claim' : 'Declared rank'}: ${game.declaredRank}`
      : 'New round: any rank';
    renderPile($('pile'), game.pileCount);
    renderPile($('discard'), game.discardCount);
    $('pile-count').textContent = game.pileCount;
    $('discard-count').textContent = game.discardCount;
    $('summary').textContent = game.summary || '';
    renderBanner();
  }

  function renderBanner() {
    if (!state || !state.game) return;
    const game = state.game;
    const banner = $('banner');
    const seconds = timerEnd ? Math.max(0, Math.ceil((timerEnd - Date.now()) / 1000)) : null;
    let text = '';
    let kind = '';

    if (game.stage === 'window') {
      const who = nameOf(game.lastPlay.playerId);
      text = game.lastPlay.playerId === state.you.id
        ? `Survive the challenge to win… ${seconds}s`
        : `${who} is out of cards! Challenge now: ${seconds}s`;
      kind = 'alert';
    } else if (game.stage === 'reveal') {
      text = 'Revealing…';
    } else if (game.stage === 'turn') {
      const mine = game.turnId === state.you.id;
      if (mine) {
        text = game.newPile ? 'Your turn: lead the round' : 'Your turn: play or pass';
        kind = 'mine';
      } else {
        text = `${nameOf(game.turnId)}'s turn`;
      }
      if (seconds !== null) text += ` · ${seconds}s`;
    } else {
      text = 'Game over';
    }
    banner.textContent = text;
    banner.className = `banner ${kind}`;
  }

  function canChallenge() {
    const game = state.game;
    return !!(game && game.challengeOpen && game.lastPlay && game.lastPlay.playerId !== state.you.id
      && (game.stage === 'turn' || game.stage === 'window'));
  }

  function renderActions() {
    const game = state.game;
    const myTurn = game.stage === 'turn' && game.turnId === state.you.id;
    $('btn-play').disabled = !myTurn || selected.size === 0;
    $('btn-play').textContent = selected.size ? `PLAY ${selected.size}` : 'PLAY';
    $('btn-pass').disabled = !myTurn || game.newPile;
    $('btn-bluff').disabled = !canChallenge();
    $('btn-bluff').classList.toggle('live', canChallenge());
  }

  function renderReveal() {
    const game = state.game;
    const reveal = game.reveal;
    $('reveal').classList.toggle('hidden', !reveal);
    if (!reveal) {
      lastReveal = '';
      return;
    }
    const key = `${game.gameNo}:${game.round}`;
    if (lastReveal === key) return;
    lastReveal = key;

    const accused = nameOf(reveal.accusedId);
    $('reveal-title').textContent = `${nameOf(reveal.challengerId)} called BLUFF!`;
    $('reveal-claim').textContent = `${accused} claimed ${reveal.cards.length}× ${reveal.rank}`;
    $('reveal-cards').replaceChildren(...reveal.cards.map((card, i) => {
      const node = cardNode(card);
      node.classList.add(card.r === reveal.rank ? 'right' : 'wrong');
      node.style.animationDelay = `${0.35 + i * 0.25}s`;
      return node;
    }));
    const loser = nameOf(reveal.loserId);
    const takes = `${loser} ${loser === 'You' ? 'pick' : 'picks'} up ${reveal.pileCount} card${reveal.pileCount === 1 ? '' : 's'}`;
    const result = $('reveal-result');
    result.textContent = `${reveal.truthful ? '✅ It was the TRUTH.' : '🤥 It was a LIE!'} ${takes}.`;
    result.className = `reveal-result ${reveal.truthful ? 'truth' : 'lie'}`;
  }

  function renderWinner() {
    const show = state.phase === 'over' && !!state.results;
    $('winner').classList.toggle('hidden', !show);
    if (!show) return;
    const { winnerId, standings } = state.results;
    const winner = standings.find((s) => s.id === winnerId);
    $('winner-title').textContent = winnerId === state.you.id ? 'You win! 🎉' : `${winner.name} wins!`;
    $('standings').replaceChildren(...standings.map((s, i) => {
      const row = el('tr');
      row.appendChild(el('td', '', `${i + 1}. ${s.avatar.emoji} ${s.name}`));
      for (const value of [s.cardsRemaining, s.bluffsCaught, s.timesCaught, s.wrongCalls, s.liesTold]) {
        row.appendChild(el('td', '', String(value)));
      }
      return row;
    }));
    const isHost = state.hostId === state.you.id;
    $('btn-again').classList.toggle('hidden', !isHost);
    $('btn-lobby').classList.toggle('hidden', !isHost);
    $('winner-wait').textContent = isHost ? '' : 'Waiting for the host to start the next game…';
    if (confettiFor !== state.game.gameNo) {
      confettiFor = state.game.gameNo;
      confetti();
    }
  }

  function render() {
    if (state.phase === 'lobby') {
      selected.clear();
      bubbles.clear();
      timerEnd = null;
      $('winner').classList.add('hidden');
      $('rank-modal').classList.add('hidden');
      showScreen('lobby');
      renderLobby();
      return;
    }
    showScreen('game');
    const game = state.game;
    timerEnd = game.timerLeft === null ? null : Date.now() + game.timerLeft;
    timerTotal = game.timerTotal;

    $('game-code').textContent = state.code;
    $('game-meta').textContent = `${state.settings.mode === 'classic' ? 'Classic' : 'Sequential'} · ${state.settings.decks} deck${state.settings.decks > 1 ? 's' : ''} · Round ${game.round}`;

    const myTurn = game.stage === 'turn' && game.turnId === state.you.id;
    const turnKey = myTurn ? `${game.gameNo}:${game.round}:${game.pileCount}` : '';
    if (turnKey && turnKey !== lastTurnKey) {
      sound.play('turn');
      if (navigator.vibrate) navigator.vibrate(60);
    }
    lastTurnKey = turnKey;
    if (!myTurn) $('rank-modal').classList.add('hidden');

    renderHand();
    renderSeats();
    renderCenter();
    renderActions();
    renderReveal();
    renderWinner();
    tick();
  }

  /* ---------------- Timer animation ---------------- */
  function tick() {
    if (!state || !state.game || !timerEnd || !timerTotal) return;
    const left = Math.max(0, timerEnd - Date.now());
    const percent = Math.min(100, (left / timerTotal) * 100);
    for (const ring of document.querySelectorAll('.ring.active')) {
      ring.style.setProperty('--p', percent.toFixed(1));
      ring.classList.toggle('low', left < 7000);
    }
    renderBanner();
  }
  setInterval(tick, 150);

  /* ---------------- Actions ---------------- */
  function playSelected(rank) {
    if (!selected.size || busy) return;
    busy = true;
    send('play', { cardIds: [...selected], rank }, (res) => {
      busy = false;
      if (res.ok) {
        selected.clear();
        if (state && state.game) {
          renderHand();
          renderActions();
        }
      }
    });
  }

  function openRankPicker() {
    const counts = {};
    for (const card of state.you.hand) counts[card.r] = (counts[card.r] || 0) + 1;
    $('rank-hint').textContent = `You are playing ${selected.size} card${selected.size > 1 ? 's' : ''} face down. The number under each rank is how many you hold.`;
    $('rank-grid').replaceChildren(...RANKS.map((rank) => {
      const button = el('button', '', rank);
      button.type = 'button';
      button.appendChild(el('small', '', counts[rank] ? `have ${counts[rank]}` : '·'));
      button.onclick = () => {
        $('rank-modal').classList.add('hidden');
        playSelected(rank);
      };
      return button;
    }));
    $('rank-modal').classList.remove('hidden');
  }

  $('btn-play').onclick = () => {
    if (state.settings.mode === 'classic' && state.game.newPile) openRankPicker();
    else playSelected();
  };
  $('btn-pass').onclick = () => send('pass');
  $('btn-bluff').onclick = () => {
    if (!canChallenge()) return;
    $('rank-modal').classList.add('hidden');
    send('bluff', { playId: state.game.lastPlay.id });
  };
  $('rank-cancel').onclick = () => $('rank-modal').classList.add('hidden');
  $('rank-modal').onclick = (e) => {
    if (e.target === $('rank-modal')) $('rank-modal').classList.add('hidden');
  };
  $('btn-again').onclick = () => send('playAgain');
  $('btn-lobby').onclick = () => send('toLobby');

  /* ---------------- Sound toggle & reactions ---------------- */
  function renderMute() {
    $('btn-mute').textContent = muted ? '🔇' : '🔊';
    $('btn-mute').setAttribute('aria-pressed', muted);
  }
  $('btn-mute').onclick = () => {
    muted = !muted;
    store.set('bluff_mute', muted);
    renderMute();
  };

  $('emotes').replaceChildren(...EMOTES.map((emote) => {
    const button = el('button', '', emote);
    button.type = 'button';
    button.onclick = () => {
      send('emote', { emote });
      $('emotes').classList.remove('open');
    };
    return button;
  }));
  $('btn-emotes').onclick = () => $('emotes').classList.toggle('open');

  /* ---------------- Effects ---------------- */
  function setBubble(playerId, text, kind = '') {
    const old = bubbles.get(playerId);
    if (old) clearTimeout(old.timer);
    const timer = setTimeout(() => {
      bubbles.delete(playerId);
      const node = document.querySelector(`[data-seat="${playerId}"] .bubble`);
      if (node) node.remove();
    }, BUBBLE_MS);
    bubbles.set(playerId, { text, kind, timer });

    const seat = document.querySelector(`[data-seat="${playerId}"]`);
    if (!seat) return;
    const existing = seat.querySelector('.bubble');
    if (existing) existing.remove();
    seat.appendChild(el('div', `bubble ${kind}`, text));
  }

  function floatEmote(playerId, emote) {
    const seat = document.querySelector(`[data-seat="${playerId}"]`);
    if (!seat) return;
    const box = seat.getBoundingClientRect();
    const node = el('div', 'floater', emote);
    const x = Math.min(window.innerWidth - 64, Math.max(64, box.left + box.width / 2));
    node.style.left = `${x}px`;
    node.style.top = `${Math.max(48, box.top - 4)}px`;
    $('floaters').appendChild(node);
    setTimeout(() => node.remove(), 2300);
  }

  function confetti() {
    const pieces = Array.from({ length: 90 }, (_, i) => {
      const piece = el('div', 'confetti');
      piece.style.left = `${Math.random() * 100}%`;
      piece.style.background = ['#e6c36a', '#f5efdc', '#e5484d', '#4ade80', '#6c8cff'][i % 5];
      piece.style.animationDuration = `${2 + Math.random() * 2}s`;
      piece.style.animationDelay = `${Math.random() * 0.8}s`;
      return piece;
    });
    $('confetti').replaceChildren(...pieces);
    setTimeout(() => $('confetti').replaceChildren(), 5000);
  }

  function handleFx(event) {
    switch (event.type) {
      case 'deal':
        dealPending = true;
        selected.clear();
        bubbles.clear();
        sound.play('deal');
        break;
      case 'play':
        setBubble(event.playerId, `${event.count}× ${event.rank}`);
        sound.play('play');
        break;
      case 'pass':
        setBubble(event.playerId, 'PASS');
        sound.play('pass');
        break;
      case 'bluff':
        setBubble(event.playerId, 'BLUFF!', 'bluff');
        sound.play('bluff');
        break;
      case 'reveal':
        setTimeout(() => sound.play(event.truthful ? 'truth' : 'lie'), 900);
        break;
      case 'discard':
        sound.play('deal');
        break;
      case 'win':
        sound.play('win');
        break;
      case 'emote':
        floatEmote(event.playerId, event.emote);
        break;
      default:
        break;
    }
  }

  /* ---------------- Boot ---------------- */
  window.addEventListener('resize', () => { if (state && state.game) layoutHand(); });
  // Block iOS rubber-banding and pull-to-refresh outside scrollable areas
  document.addEventListener('touchmove', (e) => {
    if (!e.target.closest('.hand, .emotes, .sheet, #screen-landing, #screen-lobby, .reveal-box')) e.preventDefault();
  }, { passive: false });

  buildPickers();
  renderMute();
  showScreen('landing');
})();
