const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

const COLORS = 6;      // number of peg colors
const LEN = 4;         // pegs in the code
const MAX = 10;        // attempts per round
const ROOM_TTL = 2 * 60 * 60 * 1000; // drop abandoned rooms after 2h
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I

const rooms = new Map();

// ---------- game logic ----------
function feedback(secret, guess) {
  let black = 0;
  const s = Array(COLORS).fill(0);
  const g = Array(COLORS).fill(0);
  for (let i = 0; i < LEN; i++) {
    if (secret[i] === guess[i]) black++;
    else { s[secret[i]]++; g[guess[i]]++; }
  }
  let white = 0;
  for (let c = 0; c < COLORS; c++) white += Math.min(s[c], g[c]);
  return { black, white };
}

const validCode = (c) =>
  Array.isArray(c) && c.length === LEN &&
  c.every((n) => Number.isInteger(n) && n >= 0 && n < COLORS);

function makeRoomCode() {
  let code;
  do {
    code = '';
    for (let i = 0; i < 4; i++) code += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
  } while (rooms.has(code));
  return code;
}

function startRound(room) {
  room.roundNumber++;
  room.round = {
    maker: (room.roundNumber - 1) % 2, // roles swap every round
    secret: null,
    guesses: [],
    status: 'setting', // setting -> guessing -> over
    result: null       // 'cracked' | 'failed'
  };
}

// Personalised view: the secret is only included for the codemaker, or once the round is over.
function view(room, idx) {
  const r = room.round;
  const reveal = r && r.secret && (idx === r.maker || r.status === 'over');
  return {
    code: room.code,
    you: idx,
    players: room.players.map((p) => ({ score: p.score, connected: p.connected })),
    roundNumber: room.roundNumber,
    status: r ? r.status : 'waiting',
    maker: r ? r.maker : null,
    guesses: r ? r.guesses : [],
    max: MAX,
    secret: reveal ? r.secret : null,
    result: r ? r.result : null
  };
}

function broadcast(room) {
  room.updated = Date.now();
  room.players.forEach((p, i) => {
    if (p.socketId) io.to(p.socketId).emit('state', view(room, i));
  });
}

// ---------- sockets ----------
io.on('connection', (socket) => {
  const getCtx = () => {
    const room = rooms.get(socket.data.code);
    if (!room) return {};
    const idx = room.players.findIndex((p) => p.id === socket.data.pid);
    return idx === -1 ? {} : { room, idx };
  };

  const seat = (room, pid) => {
    let p = room.players.find((x) => x.id === pid);
    if (!p) {
      p = { id: pid, score: 0, socketId: null, connected: false };
      room.players.push(p);
    }
    p.socketId = socket.id;
    p.connected = true;
    socket.data.code = room.code;
    socket.data.pid = pid;
    socket.join(room.code);
    if (room.players.length === 2 && !room.round) startRound(room);
    broadcast(room);
  };

  const validPid = (pid) => typeof pid === 'string' && pid.length >= 8 && pid.length <= 64;

  socket.on('create', ({ playerId } = {}, cb) => {
    if (typeof cb !== 'function') return;
    if (!validPid(playerId)) return cb({ ok: false, error: 'Invalid player id.' });
    const room = { code: makeRoomCode(), players: [], round: null, roundNumber: 0, updated: Date.now() };
    rooms.set(room.code, room);
    seat(room, playerId);
    cb({ ok: true, code: room.code });
  });

  socket.on('join', ({ code, playerId } = {}, cb) => {
    if (typeof cb !== 'function') return;
    if (!validPid(playerId)) return cb({ ok: false, error: 'Invalid player id.' });
    const key = String(code || '').toUpperCase().trim();
    const room = rooms.get(key);
    if (!room) return cb({ ok: false, error: 'Room not found. Check the code and try again.' });
    const known = room.players.some((p) => p.id === playerId);
    if (!known && room.players.length >= 2) return cb({ ok: false, error: 'This room is already full.' });
    seat(room, playerId);
    cb({ ok: true, code: room.code });
  });

  // Shared guard: both players must be present for any move.
  const guard = (cb) => {
    const { room, idx } = getCtx();
    if (!room) { socket.emit('toast', 'You are not in a room.'); return null; }
    if (room.players.length < 2 || room.players.some((p) => !p.connected)) {
      socket.emit('toast', 'Waiting for your opponent to be connected.');
      return null;
    }
    return { room, idx, r: room.round };
  };

  socket.on('setCode', (code) => {
    const c = guard();
    if (!c) return;
    const { room, idx, r } = c;
    if (r.status !== 'setting' || idx !== r.maker) return;
    if (!validCode(code)) return socket.emit('toast', 'Invalid code.');
    r.secret = code.slice();
    r.status = 'guessing';
    broadcast(room);
  });

  socket.on('guess', (guess) => {
    const c = guard();
    if (!c) return;
    const { room, idx, r } = c;
    if (r.status !== 'guessing' || idx === r.maker) return;
    if (!validCode(guess)) return socket.emit('toast', 'Invalid guess.');
    if (r.guesses.length >= MAX) return;

    const fb = feedback(r.secret, guess);
    r.guesses.push({ guess: guess.slice(), black: fb.black, white: fb.white });

    const cracked = fb.black === LEN;
    if (cracked || r.guesses.length >= MAX) {
      r.status = 'over';
      r.result = cracked ? 'cracked' : 'failed';
      // Codemaker scores 1 point per guess used, +1 bonus if the code survived.
      room.players[r.maker].score += r.guesses.length + (cracked ? 0 : 1);
    }
    broadcast(room);
  });

  socket.on('nextRound', () => {
    const c = guard();
    if (!c) return;
    if (c.r.status !== 'over') return;
    startRound(c.room);
    broadcast(c.room);
  });

  socket.on('disconnect', () => {
    const { room, idx } = getCtx();
    if (!room) return;
    const p = room.players[idx];
    if (p.socketId !== socket.id) return; // a newer tab took over this seat
    p.connected = false;
    p.socketId = null;
    broadcast(room);
  });
});

// Clean up rooms nobody has touched for a while.
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (now - room.updated > ROOM_TTL && room.players.every((p) => !p.connected)) rooms.delete(code);
  }
}, 10 * 60 * 1000);

const PORT = process.env.PORT || 3000;
if (require.main === module) {
  server.listen(PORT, () => console.log(`Mastermind running on http://localhost:${PORT}`));
}

module.exports = { feedback };
