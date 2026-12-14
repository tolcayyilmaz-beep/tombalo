const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const MANUAL_TURN_SECONDS = 20;
const AUTO_DRAW_SECONDS = 3;
const RECONNECT_GRACE_MS = 120000;
const POOL_MAX_NUMBER = 80;
const BOARD_SIZE = 24;

const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: false }
    })
  : null;

let dbReady = false;
let dbLastError = null;

async function initDatabaseOnce() {
  if (!pool) {
    dbReady = false;
    dbLastError = 'DATABASE_URL tanımlı değil. Railway projesine PostgreSQL eklenmeli.';
    return false;
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS tombalo_users (
      id SERIAL PRIMARY KEY,
      username VARCHAR(24) UNIQUE NOT NULL,
      first_name VARCHAR(40) NOT NULL,
      last_name VARCHAR(40) NOT NULL,
      display_name VARCHAR(85) NOT NULL,
      password_hash TEXT NOT NULL,
      wins INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await pool.query(`
    ALTER TABLE tombalo_users
      ADD COLUMN IF NOT EXISTS first_name VARCHAR(40),
      ADD COLUMN IF NOT EXISTS last_name VARCHAR(40),
      ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP;
  `);

  dbReady = true;
  dbLastError = null;
  return true;
}

async function initDatabaseWithRetry(maxAttempts = 8, delayMs = 2000) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const ok = await initDatabaseOnce();
      if (ok) {
        console.log('PostgreSQL veritabanı hazır.');
        return;
      }
      break;
    } catch (err) {
      dbReady = false;
      dbLastError = err.message;
      console.error(`Veritabanı bağlantı denemesi ${attempt}/${maxAttempts} başarısız:`, err.message);
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  const parts = String(storedHash || '').split(':');
  if (parts.length !== 2) return false;
  const [salt, originalHex] = parts;
  const derivedBuf = crypto.scryptSync(password, salt, 64);
  const originalBuf = Buffer.from(originalHex, 'hex');
  if (derivedBuf.length !== originalBuf.length) return false;
  return crypto.timingSafeEqual(derivedBuf, originalBuf);
}

function normalizeUsername(raw) {
  return String(raw || '').trim().toLocaleLowerCase('tr');
}

async function ensureDbConnected() {
  if (dbReady && pool) return true;
  try {
    return await initDatabaseOnce();
  } catch (err) {
    dbReady = false;
    dbLastError = err.message;
    return false;
  }
}

async function checkUsernameAvailable(rawUsername) {
  const connected = await ensureDbConnected();
  if (!connected) {
    return { available: false, reason: dbLastError || 'Veritabanı bağlantısı kurulamadı.' };
  }

  const username = normalizeUsername(rawUsername);
  if (!username || username.length < 2) {
    return { available: false, reason: 'Kullanıcı adı en az 2 karakter olmalı.' };
  }
  if (username.length > 8) {
    return { available: false, reason: 'Kullanıcı adı en fazla 8 karakter olabilir.' };
  }
  const res = await pool.query(
    'SELECT 1 FROM tombalo_users WHERE username = $1 LIMIT 1',
    [username]
  );
  if (res.rows.length > 0) {
    return { available: false, reason: 'Bu kullanıcı adı zaten kullanılıyor.' };
  }
  return { available: true, username };
}

async function loginUser(rawUsername, rawPassword) {
  const connected = await ensureDbConnected();
  if (!connected) {
    return { ok: false, error: dbLastError || 'Veritabanı bağlantısı kurulamadı.' };
  }

  const username = normalizeUsername(rawUsername);
  const password = String(rawPassword || '');

  if (!username || !password) {
    return { ok: false, error: 'Lütfen kullanıcı adı ve şifreni gir.' };
  }

  const existing = await pool.query(
    'SELECT id, username, first_name, last_name, display_name, password_hash, created_at FROM tombalo_users WHERE username = $1',
    [username]
  );

  if (existing.rows.length === 0) {
    return { ok: false, error: 'Kullanıcı adı bulunamadı. Kayıt Ol butonuyla hesap açabilirsin.' };
  }

  const row = existing.rows[0];
  if (!verifyPassword(password, row.password_hash)) {
    return { ok: false, error: 'Şifre hatalı.' };
  }

  return {
    ok: true,
    user: {
      id: row.id,
      username: row.username,
      firstName: row.first_name || row.display_name,
      lastName: row.last_name || '',
      displayName: row.display_name,
      createdAt: row.created_at
    }
  };
}

async function registerUser({ username: rawUsername, firstName: rawFirst, lastName: rawLast, password, passwordConfirm }) {
  const connected = await ensureDbConnected();
  if (!connected) {
    return { ok: false, error: dbLastError || 'Veritabanı bağlantısı kurulamadı.' };
  }

  const username = normalizeUsername(rawUsername);
  const firstName = String(rawFirst || '').trim().slice(0, 40);
  const lastName = String(rawLast || '').trim().slice(0, 40);
  const pass = String(password || '');
  const passConfirm = String(passwordConfirm || '');

  if (!username || username.length < 2) {
    return { ok: false, error: 'Kullanıcı adı en az 2 karakter olmalı.' };
  }
  if (username.length > 8) {
    return { ok: false, error: 'Kullanıcı adı en fazla 8 karakter olabilir.' };
  }
  if (!firstName) {
    return { ok: false, error: 'Lütfen adını gir.' };
  }
  if (!lastName) {
    return { ok: false, error: 'Lütfen soyadını gir.' };
  }
  if (pass.length < 4) {
    return { ok: false, error: 'Şifre en az 4 karakter olmalı.' };
  }
  if (pass !== passConfirm) {
    return { ok: false, error: 'Girdiğin şifreler birbiriyle uyuşmuyor.' };
  }

  const check = await checkUsernameAvailable(username);
  if (!check.available) {
    return { ok: false, error: check.reason };
  }

  const displayName = `${firstName} ${lastName}`.trim().slice(0, 85);
  const passwordHash = hashPassword(pass);

  try {
    const inserted = await pool.query(
      `INSERT INTO tombalo_users (username, first_name, last_name, display_name, password_hash, wins, created_at)
       VALUES ($1, $2, $3, $4, $5, 0, CURRENT_TIMESTAMP)
       RETURNING id, username, first_name, last_name, display_name, created_at`,
      [username, firstName, lastName, displayName, passwordHash]
    );

    const row = inserted.rows[0];
    return {
      ok: true,
      user: {
        id: row.id,
        username: row.username,
        firstName: row.first_name,
        lastName: row.last_name,
        displayName: row.display_name,
        createdAt: row.created_at
      }
    };
  } catch (err) {
    if (err && err.code === '23505') {
      return { ok: false, error: 'Bu kullanıcı adı zaten kullanılıyor.' };
    }
    throw err;
  }
}

app.use(express.static(path.join(__dirname, 'public')));

const rooms = new Map();

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 5; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return rooms.has(code) ? generateRoomCode() : code;
}

function getOnlinePlayersCount() {
  const activeUserIds = new Set();
  for (const [, s] of io.sockets.sockets) {
    if (s.data && s.data.authUser && s.data.authUser.id) {
      activeUserIds.add(s.data.authUser.id);
    }
  }
  return activeUserIds.size;
}

function broadcastOnlineCount() {
  io.emit('online_count', { count: getOnlinePlayersCount() });
}

function getRoomsSummary() {
  const list = [];
  for (const room of rooms.values()) {
    const hostPlayer = room.players.find((p) => p.id === room.hostId) || room.players[0];
    list.push({
      roomCode: room.code,
      hostName: hostPlayer ? hostPlayer.username : 'Oda',
      mode: room.mode || 'manual',
      playerCount: room.players.length,
      maxPlayers: 8,
      started: Boolean(room.started),
      round: room.round || 1
    });
  }
  return list;
}

function broadcastLobbyRooms() {
  io.emit('rooms_list', getRoomsSummary());
}

function clearRoomTimers(room) {
  if (!room) return;
  if (room.turnTimer) {
    clearTimeout(room.turnTimer);
    room.turnTimer = null;
  }
  if (room.autoTimer) {
    clearTimeout(room.autoTimer);
    room.autoTimer = null;
  }
  room.turnDeadline = null;
}

function computeMarkedCount(board, pickedNumbers) {
  if (!Array.isArray(board) || board.length !== BOARD_SIZE) return 0;
  return board.filter((n) => pickedNumbers.includes(n)).length;
}

function declareWinner(roomCode, player) {
  const room = rooms.get(roomCode);
  if (!room || room.winner || !player) return;
  clearRoomTimers(room);
  room.winner = { id: player.id, name: player.username };
}

function pickRandomAvailableNumber(pickedNumbers) {
  const pickedSet = new Set(pickedNumbers);
  const available = [];
  for (let n = 1; n <= POOL_MAX_NUMBER; n++) {
    if (!pickedSet.has(n)) available.push(n);
  }
  if (available.length === 0) return null;
  return available[Math.floor(Math.random() * available.length)];
}

function applyPickedNumber(roomCode, number, pickedByName, isAutoPick = false) {
  const room = rooms.get(roomCode);
  if (!room || !room.started || room.winner) return;

  const num = Number(number);
  if (!Number.isInteger(num) || num < 1 || num > POOL_MAX_NUMBER) return;
  if (room.pickedNumbers.includes(num)) return;

  clearRoomTimers(room);
  room.pickedNumbers.push(num);

  io.to(roomCode).emit('number_flash', {
    number: num,
    pickedBy: pickedByName,
    autoPicked: isAutoPick
  });

  for (const p of room.players) {
    if (Array.isArray(p.board) && p.board.includes(num)) {
      p.markedCount = computeMarkedCount(p.board, room.pickedNumbers);
      if (p.markedCount === BOARD_SIZE && !room.winner) {
        declareWinner(roomCode, p);
      }
    }
  }

  if (!room.winner && room.players.length > 0) {
    if (room.mode === 'auto') {
      scheduleAutoDrawTimer(roomCode);
    } else {
      room.turnIndex = (room.turnIndex + 1) % room.players.length;
      scheduleTurnTimer(roomCode);
    }
  }

  broadcastRoomState(roomCode);
}

function scheduleTurnTimer(roomCode) {
  const room = rooms.get(roomCode);
  if (!room || !room.started || room.winner || room.players.length === 0 || room.mode === 'auto') {
    clearRoomTimers(room);
    return;
  }

  clearRoomTimers(room);
  room.turnDeadline = Date.now() + MANUAL_TURN_SECONDS * 1000;

  room.turnTimer = setTimeout(() => {
    const currentRoom = rooms.get(roomCode);
    if (!currentRoom || !currentRoom.started || currentRoom.winner || currentRoom.mode === 'auto') return;
    const currentPlayer = currentRoom.players[currentRoom.turnIndex];
    const randomNum = pickRandomAvailableNumber(currentRoom.pickedNumbers);
    if (randomNum !== null) {
      const label = currentPlayer ? `${currentPlayer.username} (Süre Doldu)` : 'Sistem';
      applyPickedNumber(roomCode, randomNum, label, true);
    }
  }, MANUAL_TURN_SECONDS * 1000);
}

function scheduleAutoDrawTimer(roomCode) {
  const room = rooms.get(roomCode);
  if (!room || !room.started || room.winner || room.players.length === 0 || room.mode !== 'auto') {
    clearRoomTimers(room);
    return;
  }

  clearRoomTimers(room);
  room.turnDeadline = Date.now() + AUTO_DRAW_SECONDS * 1000;

  room.autoTimer = setTimeout(() => {
    const currentRoom = rooms.get(roomCode);
    if (!currentRoom || !currentRoom.started || currentRoom.winner || currentRoom.mode !== 'auto') return;
    const randomNum = pickRandomAvailableNumber(currentRoom.pickedNumbers);
    if (randomNum !== null) {
      applyPickedNumber(roomCode, randomNum, 'Otomatik Çekiliş', true);
    }
  }, AUTO_DRAW_SECONDS * 1000);
}

function broadcastRoomState(roomCode) {
  const room = rooms.get(roomCode);
  if (!room) return;

  const isAuto = room.mode === 'auto';
  const activePlayer = !isAuto ? (room.players[room.turnIndex] || null) : null;
  const readyCount = room.players.filter((p) => p.ready).length;
  const allPlayersReady =
    room.players.length >= 2 &&
    room.players.length <= 8 &&
    room.players.every((p) => Array.isArray(p.board) && p.board.length === BOARD_SIZE && Boolean(p.ready));

  io.to(roomCode).emit('room_state', {
    gameName: 'Tombalo',
    roomCode: room.code,
    mode: room.mode || 'manual',
    hostId: room.hostId,
    started: room.started,
    winner: room.winner,
    round: room.round,
    readyCount,
    totalPlayers: room.players.length,
    allPlayersReady,
    turnSecondsTotal: isAuto ? AUTO_DRAW_SECONDS : MANUAL_TURN_SECONDS,
    turnDeadline: room.started && !room.winner ? room.turnDeadline : null,
    currentTurnId: activePlayer ? activePlayer.id : null,
    currentTurnName: activePlayer ? activePlayer.username : null,
    pickedNumbers: room.pickedNumbers,
    players: room.players.map((p) => {
      const marked = p.markedCount || 0;
      const remainingCount = Array.isArray(p.board) && p.board.length === BOARD_SIZE
        ? Math.max(0, BOARD_SIZE - marked)
        : BOARD_SIZE;
      return {
        id: p.id,
        username: p.username,
        isHost: p.id === room.hostId,
        connected: p.connected !== false,
        boardReady: Array.isArray(p.board) && p.board.length === BOARD_SIZE,
        ready: Boolean(p.ready),
        markedCount: marked,
        remainingCount,
        oneAway: marked === BOARD_SIZE - 1
      };
    })
  });
}

function cleanupEmptyRoom(roomCode) {
  const room = rooms.get(roomCode);
  if (!room) return;
  if (room.players.length === 0) {
    clearRoomTimers(room);
    rooms.delete(roomCode);
    broadcastLobbyRooms();
  }
}

function removePlayerExplicitly(socket) {
  const code = socket.data.roomCode;
  if (!code) return;
  const room = rooms.get(code);
  socket.data.roomCode = null;
  socket.leave(code);
  if (!room) return;

  const playerKey = socket.data.playerKey;
  const idx = room.players.findIndex((p) => p.id === playerKey);
  if (idx === -1) return;

  const removed = room.players[idx];
  if (removed.disconnectTimer) {
    clearTimeout(removed.disconnectTimer);
    removed.disconnectTimer = null;
  }

  room.players.splice(idx, 1);

  if (room.players.length === 0) {
    cleanupEmptyRoom(code);
    return;
  }

  if (room.hostId === removed.id) {
    room.hostId = room.players[0].id;
  }

  if (room.turnIndex >= room.players.length) {
    room.turnIndex = 0;
  }

  if (room.started && !room.winner) {
    if (room.mode === 'auto') {
      scheduleAutoDrawTimer(code);
    } else {
      scheduleTurnTimer(code);
    }
  }

  broadcastRoomState(code);
  broadcastLobbyRooms();
}

io.on('connection', (socket) => {
  socket.emit('rooms_list', getRoomsSummary());
  socket.emit('online_count', { count: getOnlinePlayersCount() });

  socket.on('get_rooms', () => {
    socket.emit('rooms_list', getRoomsSummary());
    socket.emit('online_count', { count: getOnlinePlayersCount() });
  });

  socket.on('check_username', async ({ username }) => {
    try {
      const check = await checkUsernameAvailable(username);
      socket.emit('username_check_result', check);
    } catch (err) {
      console.error('Kullanıcı adı kontrol hatası:', err.message);
      socket.emit('username_check_result', {
        available: false,
        reason: 'Kontrol sırasında veritabanı hatası oluştu.'
      });
    }
  });

  socket.on('auth_login', async ({ username, password }) => {
    try {
      const result = await loginUser(username, password);
      if (!result.ok) {
        socket.emit('auth_error', result.error);
        return;
      }

      const playerKey = `u_${result.user.id}`;
      socket.data.authUser = result.user;
      socket.data.playerKey = playerKey;

      broadcastOnlineCount();

      socket.emit('auth_success', {
        user: result.user,
        rooms: getRoomsSummary(),
        onlineCount: getOnlinePlayersCount()
      });
    } catch (err) {
      console.error('Giriş hatası:', err.message);
      socket.emit('auth_error', 'Veritabanı bağlantısı kurulamadı.');
    }
  });

  socket.on('auth_register', async (payload) => {
    try {
      const result = await registerUser(payload || {});
      if (!result.ok) {
        socket.emit('register_error', result.error);
        return;
      }

      const playerKey = `u_${result.user.id}`;
      socket.data.authUser = result.user;
      socket.data.playerKey = playerKey;

      broadcastOnlineCount();

      socket.emit('register_success', {
        user: result.user,
        rooms: getRoomsSummary(),
        onlineCount: getOnlinePlayersCount()
      });
    } catch (err) {
      console.error('Kayıt hatası:', err.message);
      socket.emit('register_error', 'Kayıt sırasında veritabanı hatası oluştu.');
    }
  });

  socket.on('create_room', ({ mode } = {}) => {
    const authUser = socket.data.authUser;
    if (!authUser) {
      socket.emit('auth_error', 'Önce giriş yapmalısın.');
      return;
    }

    removePlayerExplicitly(socket);
    const code = generateRoomCode();
    const playerKey = `u_${authUser.id}`;
    const roomMode = mode === 'auto' ? 'auto' : 'manual';

    const room = {
      code,
      mode: roomMode,
      hostId: playerKey,
      started: false,
      winner: null,
      round: 1,
      turnIndex: 0,
      turnDeadline: null,
      turnTimer: null,
      autoTimer: null,
      pickedNumbers: [],
      players: [
        {
          id: playerKey,
          dbUserId: authUser.id,
          socketId: socket.id,
          username: authUser.username,
          name: authUser.displayName,
          connected: true,
          disconnectTimer: null,
          board: null,
          ready: false,
          markedCount: 0
        }
      ]
    };

    rooms.set(code, room);
    socket.join(code);
    socket.data.roomCode = code;
    socket.data.playerKey = playerKey;

    socket.emit('session_bound', {
      roomCode: code,
      playerKey,
      board: null,
      ready: false
    });
    broadcastRoomState(code);
    broadcastLobbyRooms();
  });

  socket.on('join_room', ({ roomCode }) => {
    const authUser = socket.data.authUser;
    if (!authUser) {
      socket.emit('auth_error', 'Önce giriş yapmalısın.');
      return;
    }

    removePlayerExplicitly(socket);
    const code = String(roomCode || '').trim().toUpperCase();
    const room = rooms.get(code);

    if (!room) {
      socket.emit('error_msg', 'Oda bulunamadı.');
      socket.emit('rooms_list', getRoomsSummary());
      return;
    }

    const playerKey = `u_${authUser.id}`;
    const existing = room.players.find((p) => p.id === playerKey);

    if (existing) {
      if (existing.disconnectTimer) {
        clearTimeout(existing.disconnectTimer);
        existing.disconnectTimer = null;
      }
      existing.socketId = socket.id;
      existing.connected = true;
      existing.username = authUser.username;
      existing.name = authUser.displayName;
      existing.markedCount = computeMarkedCount(existing.board, room.pickedNumbers);

      socket.join(code);
      socket.data.roomCode = code;
      socket.data.playerKey = playerKey;

      socket.emit('session_bound', {
        roomCode: code,
        playerKey,
        board: existing.board,
        ready: Boolean(existing.ready)
      });
      broadcastRoomState(code);
      return;
    }

    if (room.started) {
      socket.emit('error_msg', 'Bu odada oyun başladı, yeni giriş yapılamaz.');
      return;
    }
    if (room.players.length >= 8) {
      socket.emit('error_msg', 'Oda en fazla 8 oyuncu alabilir.');
      return;
    }

    room.players.push({
      id: playerKey,
      dbUserId: authUser.id,
      socketId: socket.id,
      username: authUser.username,
      name: authUser.displayName,
      connected: true,
      disconnectTimer: null,
      board: null,
      ready: false,
      markedCount: 0
    });

    socket.join(code);
    socket.data.roomCode = code;
    socket.data.playerKey = playerKey;

    socket.emit('session_bound', {
      roomCode: code,
      playerKey,
      board: null,
      ready: false
    });
    broadcastRoomState(code);
    broadcastLobbyRooms();
  });

  socket.on('submit_board', ({ numbers }) => {
    const authUser = socket.data.authUser;
    const code = socket.data.roomCode;
    const room = rooms.get(code);
    if (!authUser || !room || room.winner) return;

    if (room.started) {
      socket.emit('error_msg', 'Oyun başladıktan sonra 6x4 kart değiştirilemez.');
      return;
    }

    const playerKey = `u_${authUser.id}`;
    const player = room.players.find((p) => p.id === playerKey);
    if (!player) return;

    if (player.ready) {
      socket.emit('error_msg', 'Hazırım dedikten sonra kart değiştirilemez.');
      return;
    }

    if (!Array.isArray(numbers) || numbers.length !== BOARD_SIZE) {
      socket.emit('error_msg', '6x4 kart için 24 rakam gerekli.');
      return;
    }

    const uniqueSet = new Set(numbers);
    const valid =
      uniqueSet.size === BOARD_SIZE &&
      numbers.every((n) => Number.isInteger(n) && n >= 1 && n <= POOL_MAX_NUMBER);

    if (!valid) {
      socket.emit('error_msg', `1 ile ${POOL_MAX_NUMBER} arasında 24 farklı rakam olmalı.`);
      return;
    }

    player.board = numbers;
    player.markedCount = computeMarkedCount(numbers, room.pickedNumbers);

    broadcastRoomState(code);
  });

  socket.on('set_ready', () => {
    const authUser = socket.data.authUser;
    const code = socket.data.roomCode;
    const room = rooms.get(code);
    if (!authUser || !room || room.started || room.winner) return;

    const playerKey = `u_${authUser.id}`;
    const player = room.players.find((p) => p.id === playerKey);
    if (!player) return;

    if (!Array.isArray(player.board) || player.board.length !== BOARD_SIZE) {
      socket.emit('error_msg', 'Hazırım demek için önce 6x4 kartını 24 rakamla doldurmalısın.');
      return;
    }

    player.ready = true;
    broadcastRoomState(code);
  });

  socket.on('start_game', () => {
    const authUser = socket.data.authUser;
    const code = socket.data.roomCode;
    const room = rooms.get(code);
    if (!authUser || !room || room.started || room.winner) return;

    const playerKey = `u_${authUser.id}`;
    if (room.hostId !== playerKey) {
      socket.emit('error_msg', 'Oyunu yalnızca oda yöneticisi başlatabilir.');
      return;
    }

    if (room.players.length < 2 || room.players.length > 8) {
      socket.emit('error_msg', 'Oyunu başlatmak için odada en az 2 oyuncu olmalı.');
      return;
    }

    const allReady = room.players.every(
      (p) => Array.isArray(p.board) && p.board.length === BOARD_SIZE && Boolean(p.ready)
    );
    if (!allReady) {
      socket.emit('error_msg', 'Tüm oyuncular kartını seçip Hazırım butonuna basmalı.');
      return;
    }

    room.started = true;
    room.winner = null;
    room.pickedNumbers = [];
    room.turnIndex = Math.floor(Math.random() * room.players.length);

    room.players.forEach((p) => {
      p.markedCount = 0;
    });

    if (room.mode === 'auto') {
      scheduleAutoDrawTimer(code);
    } else {
      scheduleTurnTimer(code);
    }

    broadcastRoomState(code);
    broadcastLobbyRooms();
  });

  socket.on('restart_game', () => {
    const code = socket.data.roomCode;
    const room = rooms.get(code);
    if (!room || !room.winner) return;

    clearRoomTimers(room);
    room.started = false;
    room.winner = null;
    room.pickedNumbers = [];
    room.turnIndex = 0;
    room.round = (room.round || 1) + 1;

    room.players.forEach((p) => {
      p.board = null;
      p.ready = false;
      p.markedCount = 0;
    });

    broadcastRoomState(code);
    broadcastLobbyRooms();
  });

  socket.on('leave_room', () => {
    removePlayerExplicitly(socket);
    socket.emit('returned_lobby', {
      rooms: getRoomsSummary(),
      onlineCount: getOnlinePlayersCount()
    });
  });

  socket.on('pick_number', ({ number }) => {
    const authUser = socket.data.authUser;
    const code = socket.data.roomCode;
    const room = rooms.get(code);
    if (!authUser || !room || !room.started || room.winner) return;

    if (room.mode === 'auto') {
      socket.emit('error_msg', 'Bu masa Otomatik modda; rakamlar 3 saniyede bir otomatik çekilir.');
      return;
    }

    const playerKey = `u_${authUser.id}`;
    const currentPlayer = room.players[room.turnIndex];
    if (!currentPlayer || currentPlayer.id !== playerKey) {
      socket.emit('error_msg', 'Şu an senin sıran değil.');
      return;
    }

    const num = Number(number);
    if (!Number.isInteger(num) || num < 1 || num > POOL_MAX_NUMBER) return;
    if (room.pickedNumbers.includes(num)) {
      socket.emit('error_msg', 'Bu rakam daha önce seçildi.');
      return;
    }

    applyPickedNumber(code, num, currentPlayer.username, false);
  });

  socket.on('disconnect', () => {
    broadcastOnlineCount();

    const code = socket.data.roomCode;
    const playerKey = socket.data.playerKey;
    if (!code || !playerKey) return;

    const room = rooms.get(code);
    if (!room) return;

    const player = room.players.find((p) => p.id === playerKey);
    if (!player) return;

    player.connected = false;
    player.socketId = null;

    if (player.disconnectTimer) {
      clearTimeout(player.disconnectTimer);
    }

    player.disconnectTimer = setTimeout(() => {
      const currentRoom = rooms.get(code);
      if (!currentRoom) return;
      const idx = currentRoom.players.findIndex((p) => p.id === playerKey && !p.connected);
      if (idx === -1) return;

      currentRoom.players.splice(idx, 1);

      if (currentRoom.players.length === 0) {
        cleanupEmptyRoom(code);
        return;
      }

      if (currentRoom.hostId === playerKey) {
        currentRoom.hostId = currentRoom.players[0].id;
      }

      if (currentRoom.turnIndex >= currentRoom.players.length) {
        currentRoom.turnIndex = 0;
      }

      if (currentRoom.started && !currentRoom.winner) {
        if (currentRoom.mode === 'auto') {
          scheduleAutoDrawTimer(code);
        } else {
          scheduleTurnTimer(code);
        }
      }

      broadcastRoomState(code);
      broadcastLobbyRooms();
    }, RECONNECT_GRACE_MS);

    broadcastRoomState(code);
  });
});

server.listen(PORT, () => {
  console.log(`Tombalo sunucusu ${PORT} portunda çalışıyor`);
  initDatabaseWithRetry().catch((err) => {
    console.error('Veritabanı başlatma hatası:', err.message);
  });
});
