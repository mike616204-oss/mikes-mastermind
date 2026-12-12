(() => {
  const LEN = 4, COLORS = 6;
  const $ = (id) => document.getElementById(id);
  const socket = io();

  // ---- persistent identity (lets a player rejoin after refresh) ----
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch {} },
    del(k) { try { localStorage.removeItem(k); } catch {} }
  };
  let playerId = store.get('mm_pid');
  if (!playerId) {
    playerId = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + Date.now()).replace(/-/g, '');
    store.set('mm_pid', playerId);
  }

  let roomCode = null;
  let state = null;
  let draft = [];

  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const peg = (c) => el('div', c === null || c === undefined ? 'peg empty' : `peg c${c}`, c === null || c === undefined ? '' : String(c + 1));

  let toastTimer;
  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add('hidden'), 3000);
  }
  socket.on('toast', toast);

  // ---- joining / creating ----
  function showHome(err) {
    roomCode = null; state = null;
    store.del('mm_room');
    history.replaceState(null, '', location.pathname);
    $('game').classList.add('hidden');
    $('home').classList.remove('hidden');
    $('homeError').textContent = err || '';
  }

  function enterRoom(code) {
    roomCode = code;
    store.set('mm_room', code);
    history.replaceState(null, '', `?room=${code}`);
    $('home').classList.add('hidden');
    $('game').classList.remove('hidden');
  }

  function join(code, quiet) {
    socket.emit('join', { code, playerId }, (res) => {
      if (res.ok) enterRoom(res.code);
      else showHome(quiet ? '' : res.error);
    });
  }

  $('createBtn').onclick = () => {
    socket.emit('create', { playerId }, (res) => {
      if (res.ok) enterRoom(res.code); else $('homeError').textContent = res.error;
    });
  };
  const doJoin = () => {
    const code = $('codeInput').value.trim().toUpperCase();
    if (code.length !== 4) { $('homeError').textContent = 'Enter the 4-character room code.'; return; }
    $('homeError').textContent = '';
    join(code, false);
  };
  $('joinBtn').onclick = doJoin;
  $('codeInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') doJoin(); });

  $('copyBtn').onclick = async () => {
    const link = `${location.origin}/?room=${roomCode}`;
    try { await navigator.clipboard.writeText(link); toast('Invite link copied'); }
    catch { toast(link); }
  };

  // On first load and on every reconnect, re-seat ourselves in the room.
  const urlRoom = new URLSearchParams(location.search).get('room');
  socket.on('connect', () => {
    const code = roomCode || (urlRoom || store.get('mm_room') || '').toUpperCase();
    if (code) join(code, !roomCode && !urlRoom);
  });
  socket.on('disconnect', () => { if (roomCode) toast('Connection lost. Reconnecting…'); });

  // ---- game actions ----
  $('undoBtn').onclick = () => { draft.pop(); render(); };
  $('clearBtn').onclick = () => { draft = []; render(); };
  $('submitBtn').onclick = () => {
    if (draft.length !== LEN || !state) return;
    const isMaker = state.you === state.maker;
    socket.emit(isMaker ? 'setCode' : 'guess', draft.slice());
    draft = [];
    render();
  };
  $('nextBtn').onclick = () => socket.emit('nextRound');

  const palette = $('palette');
  for (let c = 0; c < COLORS; c++) {
    const b = el('button', `peg c${c}`, String(c + 1));
    b.type = 'button';
    b.setAttribute('aria-label', `Color ${c + 1}`);
    b.onclick = () => { if (draft.length < LEN) { draft.push(c); render(); } };
    palette.appendChild(b);
  }

  let lastKey = '';
  socket.on('state', (s) => {
    const key = `${s.roundNumber}-${s.status}-${s.guesses.length}`;
    if (key !== lastKey) draft = [];
    lastKey = key;
    state = s;
    render();
  });

  // ---- rendering ----
  function render() {
    if (!state) return;
    const s = state;
    const me = s.you, opp = 1 - me;
    const hasOpp = s.players.length === 2;
    const oppOnline = hasOpp && s.players[opp].connected;
    const isMaker = s.maker === me;

    $('roomCode').textContent = s.code;
    $('share').classList.toggle('hidden', hasOpp);

    // scores
    [0, 1].forEach((i) => {
      const box = $('score' + i);
      box.textContent = '';
      const p = s.players[i === 0 ? me : opp];
      const label = i === 0 ? 'You' : 'Opponent';
      box.className = 'score' + (i === 0 ? ' you' : '');
      box.append(label, el('small', '', p ? `${p.score} pts` : 'not joined'));
    });
    $('roundLabel').textContent = s.roundNumber ? `Round ${s.roundNumber}` : '';

    // connection banner
    const banner = $('banner');
    if (hasOpp && !oppOnline) {
      banner.textContent = 'Your opponent disconnected. The game resumes when they come back with the same link.';
      banner.classList.remove('hidden');
    } else banner.classList.add('hidden');

    // message
    let msg = '';
    if (!hasOpp) msg = 'Waiting for Player 2…';
    else if (s.status === 'setting') msg = isMaker ? 'Choose your secret code.' : 'Codemaker is choosing a code…';
    else if (s.status === 'guessing') msg = isMaker
      ? `Codebreaker is guessing (${s.guesses.length}/${s.max})…`
      : `Your turn to guess (attempt ${s.guesses.length + 1} of ${s.max}).`;
    else if (s.status === 'over') {
      if (s.result === 'cracked') msg = isMaker
        ? `Your code was cracked in ${s.guesses.length} ${s.guesses.length === 1 ? 'guess' : 'guesses'}.`
        : 'You cracked the code!';
      else msg = isMaker ? 'Your code survived. Bonus point!' : 'Out of attempts. The code is revealed below.';
    }
    $('message').textContent = msg;

    // secret
    const showSecret = !!s.secret;
    $('secretRow').classList.toggle('hidden', !showSecret);
    if (showSecret) {
      $('secretLabel').textContent = s.status === 'over' ? 'Secret code' : 'Your secret code';
      const box = $('secretPegs'); box.textContent = '';
      s.secret.forEach((c) => box.appendChild(peg(c)));
    }

    // board
    const board = $('board'); board.textContent = '';
    const guessing = s.status === 'guessing' && !isMaker;
    for (let i = 0; i < s.max; i++) {
      const g = s.guesses[i];
      const active = guessing && i === s.guesses.length;
      const row = el('div', 'row' + (active ? ' active' : ''));
      row.appendChild(el('span', 'n', String(i + 1)));
      const pegs = el('div', 'pegs');
      for (let k = 0; k < LEN; k++) pegs.appendChild(peg(g ? g.guess[k] : active ? draft[k] : null));
      row.appendChild(pegs);
      const fb = el('div', 'fb');
      for (let k = 0; k < LEN; k++) {
        const kind = g ? (k < g.black ? 'b' : k < g.black + g.white ? 'w' : '') : '';
        fb.appendChild(el('span', 'dot' + (kind ? ' ' + kind : '')));
      }
      row.appendChild(fb);
      board.appendChild(row);
    }

    // controls
    const canInput = hasOpp && oppOnline && ((s.status === 'setting' && isMaker) || guessing);
    $('controls').classList.toggle('hidden', !canInput);
    const d = $('draft'); d.textContent = '';
    for (let k = 0; k < LEN; k++) d.appendChild(peg(draft[k]));
    $('submitBtn').textContent = isMaker ? 'Lock in code' : 'Submit guess';
    $('submitBtn').disabled = draft.length !== LEN;

    $('nextBtn').classList.toggle('hidden', s.status !== 'over');
    if (s.status === 'over') $('nextBtn').disabled = !oppOnline;
  }
})();
