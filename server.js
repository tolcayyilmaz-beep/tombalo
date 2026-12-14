const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const TURN_DURATION_SECONDS = 20;
const RECONNECT_GRACE_MS = 120000;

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

function generateSessionToken() {
  return crypto.randomBytes(12).toString('hex');
}

function clearRoomTurnTimer(room) {
  if (room && room.turnTimer) {
    clearTimeout(room.turnTimer);
    room.turnTimer = null;
  }
  if (room) {
    room.turnDeadline = null;
  }
}

function computeMarkedCount(board, pickedNumbers) {
  if (!Array.isArray(board) || board.length !== 25) return 0;
  return board.filter((n) => pickedNumbers.includes(n)).length;
}

function applyPickedNumber(roomCode, number, pickedByName, isAutoPick = false) {
  const room = rooms.get(roomCode);
  if (!room || !room.started || room.winner) return;

  const num = Number(number);
  if (!Number.isInteger(num) || num < 1 || num > 50) return;
  if (room.pickedNumbers.includes(num)) return;

  clearRoomTurnTimer(room);
  room.pickedNumbers.push(num);

  io.to(roomCode).emit('number_flash', {
    number: num,
    pickedBy: pickedByName,
    autoPicked: isAutoPick
  });

  for (const p of room.players) {
    if (Array.isArray(p.board) && p.board.includes(num)) {
      p.markedCount = computeMarkedCount(p.board, room.pickedNumbers);
      if (p.markedCount === 25 && !room.winner) {
        room.winner = { id: p.id, name: p.name };
      }
    }
  }

  if (!room.winner && room.players.length > 0) {
    room.turnIndex = (room.turnIndex + 1) % room.players.length;
    scheduleTurnTimer(roomCode);
  }

  broadcastRoomState(roomCode);
}

function pickRandomAvailableNumber(pickedNumbers) {
  const pickedSet = new Set(pickedNumbers);
  const available = [];
  for (let n = 1; n <= 50; n++) {
    if (!pickedSet.has(n)) available.push(n);
  }
  if (available.length === 0) return null;
  return available[Math.floor(Math.random() * available.length)];
}

function scheduleTurnTimer(roomCode) {
  const room = rooms.get(roomCode);
  if (!room || !room.started || room.winner || room.players.length === 0) {
    clearRoomTurnTimer(room);
    return;
  }

  clearRoomTurnTimer(room);
  room.turnDeadline = Date.now() + TURN_DURATION_SECONDS * 1000;

  room.turnTimer = setTimeout(() => {
    const currentRoom = rooms.get(roomCode);
    if (!currentRoom || !currentRoom.started || currentRoom.winner) return;
    const currentPlayer = currentRoom.players[currentRoom.turnIndex];
    const randomNum = pickRandomAvailableNumber(currentRoom.pickedNumbers);
    if (randomNum !== null) {
      const label = currentPlayer ? `${currentPlayer.name} (Süre Doldu)` : 'Sistem';
      applyPickedNumber(roomCode, randomNum, label, true);
    }
  }, TURN_DURATION_SECONDS * 1000);
}

function broadcastRoomState(roomCode) {
  const room = rooms.get(roomCode);
  if (!room) return;

  const activePlayer = room.players[room.turnIndex] || null;

  io.to(roomCode).emit('room_state', {
    gameName: 'Tombalo',
    roomCode: room.code,
    hostId: room.hostId,
    started: room.started,
    winner: room.winner,
    round: room.round,
    turnSecondsTotal: TURN_DURATION_SECONDS,
    turnDeadline: room.started && !room.winner ? room.turnDeadline : null,
    currentTurnId: activePlayer ? activePlayer.id : null,
    currentTurnName: activePlayer ? activePlayer.name : null,
    pickedNumbers: room.pickedNumbers,
    players: room.players.map((p) => ({
      id: p.id,
      name: p.name,
      connected: p.connected !== false,
      boardReady: Array.isArray(p.board) && p.board.length === 25,
      markedCount: p.markedCount || 0,
      oneAway: (p.markedCount || 0) === 24
    }))
  });
}

function cleanupEmptyRoom(roomCode) {
  const room = rooms.get(roomCode);
  if (!room) return;
  if (room.players.length === 0) {
    clearRoomTurnTimer(room);
    rooms.delete(roomCode);
  }
}

function removePlayerExplicitly(socket) {
  const code = socket.data.roomCode;
  if (!code) return;
  const room = rooms.get(code);
  socket.data.roomCode = null;
  socket.data.sessionToken = null;
  socket.leave(code);
  if (!room) return;

  const idx = room.players.findIndex((p) => p.id === socket.id);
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
    scheduleTurnTimer(code);
  }

  broadcastRoomState(code);
}

io.on('connection', (socket) => {
  socket.on('create_room', ({ playerName, sessionToken }) => {
    removePlayerExplicitly(socket);
    const cleanName = String(playerName || '').trim().slice(0, 24);
    if (!cleanName) {
      socket.emit('error_msg', 'Lütfen oyuncu adını gir.');
      return;
    }

    const code = generateRoomCode();
    const token =
      typeof sessionToken === 'string' && sessionToken.trim().length >= 6
        ? sessionToken.trim().slice(0, 48)
        : generateSessionToken();

    const room = {
      code,
      hostId: token,
      started: false,
      winner: null,
      round: 1,
      turnIndex: 0,
      turnDeadline: null,
      turnTimer: null,
      pickedNumbers: [],
      players: [
        {
          id: token,
          socketId: socket.id,
          name: cleanName,
          connected: true,
          disconnectTimer: null,
          board: null,
          markedCount: 0
        }
      ]
    };

    rooms.set(code, room);
    socket.join(code);
    socket.data.roomCode = code;
    socket.data.sessionToken = token;

    socket.emit('session_bound', {
      roomCode: code,
      sessionToken: token,
      board: null
    });
    broadcastRoomState(code);
  });

  socket.on('join_room', ({ roomCode, playerName, sessionToken }) => {
    removePlayerExplicitly(socket);
    const code = String(roomCode || '').trim().toUpperCase();
    const cleanName = String(playerName || '').trim().slice(0, 24);
    const room = rooms.get(code);

    if (!room) {
      socket.emit('error_msg', 'Tombalo masa kodu bulunamadı.');
      return;
    }

    // Aynı oturum anahtarıyla yeniden bağlanma kontrolü
    if (typeof sessionToken === 'string' && sessionToken.trim()) {
      const existing = room.players.find((p) => p.id === sessionToken.trim());
      if (existing) {
        if (existing.disconnectTimer) {
          clearTimeout(existing.disconnectTimer);
          existing.disconnectTimer = null;
        }
        existing.socketId = socket.id;
        existing.connected = true;
        if (cleanName) {
          existing.name = cleanName;
        }
        existing.markedCount = computeMarkedCount(existing.board, room.pickedNumbers);

        socket.join(code);
        socket.data.roomCode = code;
        socket.data.sessionToken = existing.id;

        socket.emit('session_bound', {
          roomCode: code,
          sessionToken: existing.id,
          board: existing.board
        });
        broadcastRoomState(code);
        return;
      }
    }

    if (!cleanName) {
      socket.emit('error_msg', 'Lütfen oyuncu adını gir.');
      return;
    }
    if (room.started) {
      socket.emit('error_msg', 'Oyun zaten başladı, yeni bir Tombalo masası açabilirsin.');
      return;
    }
    if (room.players.length >= 8) {
      socket.emit('error_msg', 'Tombalo masası en fazla 8 oyuncu alabilir.');
      return;
    }

    const token = generateSessionToken();
    room.players.push({
      id: token,
      socketId: socket.id,
      name: cleanName,
      connected: true,
      disconnectTimer: null,
      board: null,
      markedCount: 0
    });

    socket.join(code);
    socket.data.roomCode = code;
    socket.data.sessionToken = token;

    socket.emit('session_bound', {
      roomCode: code,
      sessionToken: token,
      board: null
    });
    broadcastRoomState(code);
  });

  socket.on('submit_board', ({ numbers }) => {
    const code = socket.data.roomCode;
    const token = socket.data.sessionToken;
    const room = rooms.get(code);
    if (!room || room.winner) return;

    if (room.started) {
      socket.emit('error_msg', 'Oyun başladıktan sonra 5x5 tablo değiştirilemez.');
      return;
    }

    if (!Array.isArray(numbers) || numbers.length !== 25) {
      socket.emit('error_msg', '5x5 tablo için 25 rakam gerekli.');
      return;
    }

    const uniqueSet = new Set(numbers);
    const valid =
      uniqueSet.size === 25 &&
      numbers.every((n) => Number.isInteger(n) && n >= 1 && n <= 50);

    if (!valid) {
      socket.emit('error_msg', '1 ile 50 arasında 25 farklı rakam olmalı.');
      return;
    }

    const player = room.players.find((p) => p.id === token);
    if (!player) return;

    player.board = numbers;
    player.markedCount = computeMarkedCount(numbers, room.pickedNumbers);

    if (player.markedCount === 25 && room.started && !room.winner) {
      clearRoomTurnTimer(room);
      room.winner = { id: player.id, name: player.name };
    }

    broadcastRoomState(code);
  });

  socket.on('start_game', () => {
    const code = socket.data.roomCode;
    const token = socket.data.sessionToken;
    const room = rooms.get(code);
    if (!room || room.hostId !== token) return;

    if (room.players.length < 2 || room.players.length > 8) {
      socket.emit('error_msg', 'Tombalo için en az 2, en fazla 8 oyuncu olmalı.');
      return;
    }

    const allReady = room.players.every((p) => Array.isArray(p.board) && p.board.length === 25);
    if (!allReady) {
      socket.emit('error_msg', 'Tüm oyuncular 5x5 tablosunu doldurmalı.');
      return;
    }

    room.started = true;
    room.winner = null;
    room.pickedNumbers = [];
    room.turnIndex = Math.floor(Math.random() * room.players.length);

    room.players.forEach((p) => {
      p.markedCount = 0;
    });

    scheduleTurnTimer(code);
    broadcastRoomState(code);
  });

  socket.on('restart_game', () => {
    const code = socket.data.roomCode;
    const room = rooms.get(code);
    if (!room || !room.winner) return;

    clearRoomTurnTimer(room);
    room.started = false;
    room.winner = null;
    room.pickedNumbers = [];
    room.turnIndex = 0;
    room.round = (room.round || 1) + 1;

    room.players.forEach((p) => {
      p.board = null;
      p.markedCount = 0;
    });

    broadcastRoomState(code);
  });

  socket.on('leave_room', () => {
    removePlayerExplicitly(socket);
    socket.emit('returned_lobby');
  });

  socket.on('pick_number', ({ number }) => {
    const code = socket.data.roomCode;
    const token = socket.data.sessionToken;
    const room = rooms.get(code);
    if (!room || !room.started || room.winner) return;

    const currentPlayer = room.players[room.turnIndex];
    if (!currentPlayer || currentPlayer.id !== token) {
      socket.emit('error_msg', 'Şu an senin sıran değil.');
      return;
    }

    const num = Number(number);
    if (!Number.isInteger(num) || num < 1 || num > 50) return;
    if (room.pickedNumbers.includes(num)) {
      socket.emit('error_msg', 'Bu rakam daha önce seçildi.');
      return;
    }

    applyPickedNumber(code, num, currentPlayer.name, false);
  });

  socket.on('disconnect', () => {
    const code = socket.data.roomCode;
    const token = socket.data.sessionToken;
    if (!code || !token) return;

    const room = rooms.get(code);
    if (!room) return;

    const player = room.players.find((p) => p.id === token);
    if (!player) return;

    player.connected = false;
    player.socketId = null;

    if (player.disconnectTimer) {
      clearTimeout(player.disconnectTimer);
    }

    player.disconnectTimer = setTimeout(() => {
      const currentRoom = rooms.get(code);
      if (!currentRoom) return;
      const idx = currentRoom.players.findIndex((p) => p.id === token && !p.connected);
      if (idx === -1) return;

      currentRoom.players.splice(idx, 1);

      if (currentRoom.players.length === 0) {
        cleanupEmptyRoom(code);
        return;
      }

      if (currentRoom.hostId === token) {
        currentRoom.hostId = currentRoom.players[0].id;
      }

      if (currentRoom.turnIndex >= currentRoom.players.length) {
        currentRoom.turnIndex = 0;
      }

      if (currentRoom.started && !currentRoom.winner) {
        scheduleTurnTimer(code);
      }

      broadcastRoomState(code);
    }, RECONNECT_GRACE_MS);

    broadcastRoomState(code);
  });
});

server.listen(PORT, () => {
  console.log(`Tombalo sunucusu ${PORT} portunda çalışıyor`);
});
