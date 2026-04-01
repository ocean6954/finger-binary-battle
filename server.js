const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const crypto = require('crypto');

// --- Game State ---
const game = {
  state: 'lobby', // lobby | countdown | playing | between-rounds | finished
  players: new Map(), // ws -> Player
  hostId: null,
  currentRound: 0,
  totalRounds: 10,
  numbers: [],       // pre-shuffled question numbers
  currentNumber: null,
  roundStartTime: null,
  roundTimer: null,
  roundResults: [],
  betweenTimer: null,
};

const TIME_LIMIT = 15_000; // 15 seconds
const BETWEEN_DELAY = 2_000; // 2 seconds between rounds
const COUNTDOWN_SECONDS = 3;
const MAX_PLAYERS = 8;

// --- HTTP Server ---
const server = http.createServer((req, res) => {
  if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
    const filePath = path.join(__dirname, 'public', 'index.html');
    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(500);
        res.end('Server error');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(data);
    });
  } else {
    res.writeHead(404);
    res.end('Not found');
  }
});

// --- WebSocket Server ---
const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    handleMessage(ws, msg);
  });

  ws.on('close', () => {
    removePlayer(ws);
  });
});

// --- Message Handling ---
function handleMessage(ws, msg) {
  switch (msg.type) {
    case 'join':
      handleJoin(ws, msg);
      break;
    case 'start-game':
      handleStartGame(ws);
      break;
    case 'answer':
      handleAnswer(ws, msg);
      break;
  }
}

function handleJoin(ws, msg) {
  const name = (msg.name || '').trim().slice(0, 20);
  if (!name) {
    send(ws, { type: 'error', message: '名前を入力してください' });
    return;
  }
  if (game.players.has(ws)) {
    send(ws, { type: 'error', message: 'すでに参加しています' });
    return;
  }
  if (game.state !== 'lobby') {
    send(ws, { type: 'error', message: 'ゲーム中は参加できません' });
    return;
  }
  if (game.players.size >= MAX_PLAYERS) {
    send(ws, { type: 'error', message: '満員です（最大8人）' });
    return;
  }

  const player = {
    id: crypto.randomUUID(),
    name,
    score: 0,
    hasAnswered: false,
  };
  game.players.set(ws, player);

  // First player becomes host
  if (!game.hostId) {
    game.hostId = player.id;
  }

  const players = getPlayerList();
  send(ws, { type: 'joined', playerId: player.id, players, hostId: game.hostId });
  broadcast({ type: 'player-joined', player: { id: player.id, name: player.name }, players }, ws);
}

function handleStartGame(ws) {
  const player = game.players.get(ws);
  if (!player || player.id !== game.hostId) return;
  if (game.state !== 'lobby') return;

  // Generate shuffled numbers 0-1023
  game.numbers = shuffle([...Array(1024).keys()]).slice(0, game.totalRounds);
  game.currentRound = 0;
  game.roundResults = [];

  // Reset scores
  for (const p of game.players.values()) {
    p.score = 0;
  }

  startCountdown();
}

function handleAnswer(ws, msg) {
  const player = game.players.get(ws);
  if (!player) return;
  if (game.state !== 'playing') return;
  if (player.hasAnswered) return;

  const value = parseInt(msg.value, 10);
  if (isNaN(value) || value < 0 || value > 1023) return;

  player.hasAnswered = true;
  const correct = value === game.currentNumber;
  const responseTime = Date.now() - game.roundStartTime;

  broadcast({ type: 'player-answered', playerId: player.id, name: player.name, correct });

  if (correct) {
    // Check if this is the first correct answer
    const existingWinner = game.roundResults[game.currentRound - 1];
    if (!existingWinner.winnerId) {
      player.score++;
      existingWinner.winnerId = player.id;
      existingWinner.winnerName = player.name;
      existingWinner.winnerTime = responseTime;
      // First correct answer ends the round immediately
      endRound();
      return;
    }
  }

  // If no correct answer yet, check if all players have answered
  const allAnswered = [...game.players.values()].every(p => p.hasAnswered);
  if (allAnswered) {
    endRound();
  }
}

// --- Game Flow ---
function startCountdown() {
  game.state = 'countdown';
  let seconds = COUNTDOWN_SECONDS;
  broadcast({ type: 'countdown', seconds });

  const interval = setInterval(() => {
    seconds--;
    if (seconds <= 0) {
      clearInterval(interval);
      startRound();
    } else {
      broadcast({ type: 'countdown', seconds });
    }
  }, 1000);
}

function startRound() {
  game.currentRound++;
  game.state = 'playing';
  game.currentNumber = game.numbers[game.currentRound - 1];
  game.roundStartTime = Date.now();

  // Reset player answer flags
  for (const p of game.players.values()) {
    p.hasAnswered = false;
  }

  // Initialize round result
  game.roundResults.push({
    round: game.currentRound,
    number: game.currentNumber,
    winnerId: null,
    winnerName: null,
    winnerTime: null,
  });

  broadcast({
    type: 'round-start',
    round: game.currentRound,
    totalRounds: game.totalRounds,
    number: game.currentNumber,
    timeLimit: TIME_LIMIT / 1000,
  });

  // Round timer
  game.roundTimer = setTimeout(() => {
    if (game.state === 'playing') {
      endRound();
    }
  }, TIME_LIMIT);
}

function endRound() {
  if (game.state !== 'playing') return;
  game.state = 'between-rounds';
  clearTimeout(game.roundTimer);

  const result = game.roundResults[game.currentRound - 1];
  const scores = getScoreList();

  broadcast({
    type: 'round-end',
    round: game.currentRound,
    number: game.currentNumber,
    winnerId: result.winnerId,
    winnerName: result.winnerName,
    winnerTime: result.winnerTime,
    scores,
  });

  if (game.currentRound >= game.totalRounds) {
    // Game over
    game.betweenTimer = setTimeout(() => {
      endGame();
    }, BETWEEN_DELAY);
  } else {
    // Next round after delay
    game.betweenTimer = setTimeout(() => {
      startRound();
    }, BETWEEN_DELAY);
  }
}

function endGame() {
  game.state = 'finished';
  const scores = getScoreList();
  broadcast({
    type: 'game-end',
    scores,
    rounds: game.roundResults,
  });

  // Reset to lobby after a moment
  setTimeout(() => {
    resetToLobby();
  }, 1000);
}

function resetToLobby() {
  game.state = 'lobby';
  game.currentRound = 0;
  game.numbers = [];
  game.currentNumber = null;
  game.roundStartTime = null;
  game.roundResults = [];
  clearTimeout(game.roundTimer);
  clearTimeout(game.betweenTimer);

  for (const p of game.players.values()) {
    p.score = 0;
    p.hasAnswered = false;
  }

  broadcast({ type: 'back-to-lobby', players: getPlayerList(), hostId: game.hostId });
}

function removePlayer(ws) {
  const player = game.players.get(ws);
  if (!player) return;
  game.players.delete(ws);

  // Transfer host
  if (player.id === game.hostId) {
    const next = game.players.values().next().value;
    game.hostId = next ? next.id : null;
  }

  const players = getPlayerList();
  broadcast({ type: 'player-left', playerId: player.id, players, hostId: game.hostId });

  // If no players left, reset
  if (game.players.size === 0) {
    game.state = 'lobby';
    game.hostId = null;
    clearTimeout(game.roundTimer);
    clearTimeout(game.betweenTimer);
    return;
  }

  // If playing and all remaining answered, end round
  if (game.state === 'playing') {
    const allAnswered = [...game.players.values()].every(p => p.hasAnswered);
    if (allAnswered) {
      endRound();
    }
  }
}

// --- Utilities ---
function send(ws, data) {
  if (ws.readyState === 1) {
    ws.send(JSON.stringify(data));
  }
}

function broadcast(data, exclude) {
  const json = JSON.stringify(data);
  for (const ws of game.players.keys()) {
    if (ws !== exclude && ws.readyState === 1) {
      ws.send(json);
    }
  }
}

function getPlayerList() {
  return [...game.players.values()].map(p => ({
    id: p.id,
    name: p.name,
    score: p.score,
  }));
}

function getScoreList() {
  return [...game.players.values()]
    .map(p => ({ id: p.id, name: p.name, score: p.score }))
    .sort((a, b) => b.score - a.score);
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// --- Start ---
const os = require('os');

function getLocalIP() {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }
  return null;
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log('');
  console.log('  指バイナリバトル 起動中');
  console.log('  ─────────────────────────');
  console.log(`  Local:   http://localhost:${PORT}`);
  const ip = getLocalIP();
  if (ip) {
    console.log(`  Network: http://${ip}:${PORT}`);
  }
  console.log('');
});
