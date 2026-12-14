const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;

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

function broadcastRoomState(roomCode) {
  const room = rooms.get(roomCode);
  if (!room) return;

  io.to(roomCode).emit('room_state', {
    gameName: 'Tombalo',
    roomCode: room.code,
    hostId: room.hostId,
    started: room.started,
    winner: room.winner,
    round: room.round,
    currentTurnId: room.players[room.turnIndex]?.id || null,
    currentTurnName: room.players[room.turnIndex]?.name || null,
    pickedNumbers: room.pickedNumbers,
    players: room.players.map((p) => ({
      id: p.id,
      name: p.name,
      boardReady: Array.isArray(p.board) && p.board.length === 25,
      markedCount: p.markedCount || 0
    }))
  });
}

function removePlayerFromRoom(socket) {
  const code = socket.data.roomCode;
  if (!code) return;
  const room = rooms.get(code);
  socket.data.roomCode = null;
  socket.leave(code);
  if (!room) return;

  const idx = room.players.findIndex((p) => p.id === socket.id);
  if (idx === -1) return;

  room.players.splice(idx, 1);

  if (room.players.length === 0) {
    rooms.delete(code);
    return;
  }

  if (room.hostId === socket.id) {
    room.hostId = room.players[0].id;
  }

  if (room.turnIndex >= room.players.length) {
    room.turnIndex = 0;
  }

  broadcastRoomState(code);
}

io.on('connection', (socket) => {
  socket.on('create_room', ({ playerName }) => {
    removePlayerFromRoom(socket);
    const cleanName = String(playerName || '').trim().slice(0, 24);
    if (!cleanName) {
      socket.emit('error_msg', 'Lütfen oyuncu adını gir.');
      return;
    }

    const code = generateRoomCode();
    const room = {
      code,
      hostId: socket.id,
      started: false,
      winner: null,
      round: 1,
      turnIndex: 0,
      pickedNumbers: [],
      players: [
        {
          id: socket.id,
          name: cleanName,
          board: null,
          markedCount: 0
        }
      ]
    };

    rooms.set(code, room);
    socket.join(code);
    socket.data.roomCode = code;
    broadcastRoomState(code);
  });

  socket.on('join_room', ({ roomCode, playerName }) => {
    removePlayerFromRoom(socket);
    const code = String(roomCode || '').trim().toUpperCase();
    const cleanName = String(playerName || '').trim().slice(0, 24);
    const room = rooms.get(code);

    if (!room) {
      socket.emit('error_msg', 'Tombalo masa kodu bulunamadı.');
      return;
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

    room.players.push({
      id: socket.id,
      name: cleanName,
      board: null,
      markedCount: 0
    });

    socket.join(code);
    socket.data.roomCode = code;
    broadcastRoomState(code);
  });

  socket.on('submit_board', ({ numbers }) => {
    const code = socket.data.roomCode;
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

    const player = room.players.find((p) => p.id === socket.id);
    if (!player) return;

    player.board = numbers;
    player.markedCount = numbers.filter((n) => room.pickedNumbers.includes(n)).length;

    if (player.markedCount === 25 && room.started && !room.winner) {
      room.winner = { id: player.id, name: player.name };
    }

    broadcastRoomState(code);
  });

  socket.on('start_game', () => {
    const code = socket.data.roomCode;
    const room = rooms.get(code);
    if (!room || room.hostId !== socket.id) return;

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

    broadcastRoomState(code);
  });

  socket.on('restart_game', () => {
    const code = socket.data.roomCode;
    const room = rooms.get(code);
    if (!room || !room.winner) return;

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
    removePlayerFromRoom(socket);
    socket.emit('returned_lobby');
  });

  socket.on('pick_number', ({ number }) => {
    const code = socket.data.roomCode;
    const room = rooms.get(code);
    if (!room || !room.started || room.winner) return;

    const currentPlayer = room.players[room.turnIndex];
    if (!currentPlayer || currentPlayer.id !== socket.id) {
      socket.emit('error_msg', 'Şu an senin sıran değil.');
      return;
    }

    const num = Number(number);
    if (!Number.isInteger(num) || num < 1 || num > 50) return;
    if (room.pickedNumbers.includes(num)) {
      socket.emit('error_msg', 'Bu rakam daha önce seçildi.');
      return;
    }

    room.pickedNumbers.push(num);
    io.to(code).emit('number_flash', {
      number: num,
      pickedBy: currentPlayer.name
    });

    for (const p of room.players) {
      if (Array.isArray(p.board) && p.board.includes(num)) {
        p.markedCount = p.board.filter((n) => room.pickedNumbers.includes(n)).length;
        if (p.markedCount === 25 && !room.winner) {
          room.winner = { id: p.id, name: p.name };
        }
      }
    }

    if (!room.winner) {
      room.turnIndex = (room.turnIndex + 1) % room.players.length;
    }

    broadcastRoomState(code);
  });

  socket.on('disconnect', () => {
    removePlayerFromRoom(socket);
  });
});

server.listen(PORT, () => {
  console.log(`Tombalo sunucusu ${PORT} portunda çalışıyor`);
});
