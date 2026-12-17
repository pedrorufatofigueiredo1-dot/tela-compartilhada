const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' }
});

const MAX_ROOM_SIZE = 10;
const rooms = new Map(); // roomId -> Set(socketId)

// Cada pessoa pode ter até duas "transmissões": a tela e a câmera. Quem não
// manda o tipo (app 1.0.0) está sempre falando da tela.
const normKind = (kind) => (kind === 'camera' ? 'camera' : 'screen');

// Aviso de atualização pra quem ainda usa o app de mesa 1.0.0. Fica desligado
// até existir uma versão nova pra baixar. Pra ligar, no Render: Environment →
// adicionar a variável AVISO_ATUALIZACAO com o valor "sim" (não precisa mexer
// no código nem subir nada pro GitHub).
// (aceita espaços/quebra de linha e maiúsculas no valor, ex: "Sim\n")
const MOSTRAR_AVISO_ATUALIZACAO = (process.env.AVISO_ATUALIZACAO || '').trim().toLowerCase() === 'sim';
const TEXTO_AVISO_ATUALIZACAO =
  '⚠️ Saiu uma versão nova do app! Entre no site tela-compartilhada-qyg2.onrender.com ' +
  'e clique em "Baixar o app". Para entrar mesmo assim, clique em Entrar de novo.';

// O app 1.0.0 conecta pelo Node (não por um navegador) e não informa versão.
// Todo navegador manda um User-Agent com "Mozilla"; o app antigo não (no
// máximo algum proxy no caminho coloca outro). O app 1.1.0+ manda
// `auth: { appVersion }`.
function isAppDeMesaAntigo(socket) {
  const ua = socket.handshake.headers['user-agent'] || '';
  const appVersion = socket.handshake.auth?.appVersion || socket.handshake.query?.appVersion;
  return !appVersion && !/mozilla/i.test(ua);
}

app.use(express.static(path.join(__dirname, 'public')));

// Pra conferir rapidamente se o aviso de atualização está ligado
app.get('/status', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, avisoAtualizacao: MOSTRAR_AVISO_ATUALIZACAO });
});

// Lista de servidores ICE (STUN/TURN) usada pelo site e pelo app. Sem TURN,
// quem está atrás de CGNAT (comum em operadoras e no 4G), rede de empresa ou
// faculdade muitas vezes não consegue conectar e vê a tela preta. Configure no
// Render (Environment):
//   TURN_URLS        ex: turn:global.relay.metered.ca:80,turns:global.relay.metered.ca:443?transport=tcp
//   TURN_USERNAME    usuário do serviço de TURN
//   TURN_CREDENTIAL  senha do serviço de TURN
app.get('/ice', (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Cache-Control', 'no-store');
  const iceServers = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  const turnUrls = (process.env.TURN_URLS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (turnUrls.length > 0) {
    iceServers.push({
      urls: turnUrls,
      username: process.env.TURN_USERNAME || '',
      credential: process.env.TURN_CREDENTIAL || ''
    });
  }
  res.json({ iceServers });
});

function getSocket(id) {
  return io.sockets.sockets.get(id);
}

function isLive(socketId, kind) {
  const s = getSocket(socketId);
  if (!s) return false;
  return kind === 'camera' ? !!s.data.camera : !!s.data.sharing;
}

// Quem está assistindo a transmissão (tela ou câmera) de uma pessoa
function viewersOf(roomId, ownerId, kind) {
  const room = rooms.get(roomId);
  if (!room) return [];
  const key = `${ownerId}|${kind}`;
  const list = [];
  for (const id of room) {
    const s = getSocket(id);
    if (s?.data.watching?.has(key)) list.push({ id, name: s.data.name });
  }
  return list;
}

function emitViewers(roomId, ownerId, kind, target = null) {
  const payload = { id: ownerId, kind, viewers: viewersOf(roomId, ownerId, kind) };
  (target || io.to(roomId)).emit('viewers-update', payload);
}

// Quando alguém para de transmitir, ninguém mais está assistindo aquilo
function clearWatchersOf(roomId, ownerId, kind) {
  const room = rooms.get(roomId);
  if (!room) return;
  const key = `${ownerId}|${kind}`;
  for (const id of room) getSocket(id)?.data.watching?.delete(key);
}

io.on('connection', (socket) => {
  let currentRoom = null;
  socket.data.watching = new Set(); // "donoId|tipo" de tudo que esta pessoa assiste

  const inMyRoom = (id) => !!currentRoom && !!rooms.get(currentRoom)?.has(id);

  // Entrar em uma sala
  socket.on('join-room', (payload, callback) => {
    if (typeof callback !== 'function') return;
    const { roomId, name } = payload || {};
    if (!roomId || typeof roomId !== 'string') {
      return callback({ error: 'Código de sala inválido.' });
    }

    // Mostra o aviso só na primeira tentativa de cada vez que o app é aberto;
    // na segunda a pessoa entra normalmente (ninguém fica travado).
    if (MOSTRAR_AVISO_ATUALIZACAO && !socket.data.avisoAtualizacaoMostrado && isAppDeMesaAntigo(socket)) {
      socket.data.avisoAtualizacaoMostrado = true;
      return callback({ error: TEXTO_AVISO_ATUALIZACAO });
    }

    // Se já estava em outra sala, sai dela antes
    if (currentRoom) leaveCurrentRoom();

    const room = rooms.get(roomId) || new Set();

    if (room.size >= MAX_ROOM_SIZE) {
      return callback({ error: `Sala cheia (máximo ${MAX_ROOM_SIZE} pessoas).` });
    }

    currentRoom = roomId;
    const userName = (typeof name === 'string' ? name : '').trim().slice(0, 30) || `Usuário-${socket.id.slice(0, 4)}`;
    socket.data.name = userName;
    socket.data.room = roomId;
    socket.data.sharing = false;
    socket.data.camera = false;
    socket.data.watching.clear();

    room.add(socket.id);
    rooms.set(roomId, room);
    socket.join(roomId);

    // Lista de quem já está na sala (e quem já está transmitindo)
    const otherUsers = Array.from(room)
      .filter((id) => id !== socket.id)
      .map((id) => {
        const s = getSocket(id);
        return { id, name: s?.data?.name || 'Usuário', sharing: !!s?.data?.sharing, camera: !!s?.data?.camera };
      });

    callback({ ok: true, users: otherUsers, self: { id: socket.id, name: userName } });
    socket.to(roomId).emit('user-joined', { id: socket.id, name: userName });

    // Manda pra quem acabou de entrar quem está assistindo cada transmissão
    for (const u of otherUsers) {
      if (u.sharing) emitViewers(roomId, u.id, 'screen', socket);
      if (u.camera) emitViewers(roomId, u.id, 'camera', socket);
    }
  });

  // Avisa a sala que este usuário começou/parou de compartilhar a tela
  socket.on('start-sharing', () => {
    if (!currentRoom) return;
    socket.data.sharing = true;
    socket.to(currentRoom).emit('user-started-sharing', { id: socket.id, name: socket.data.name });
  });

  socket.on('stop-sharing', () => {
    if (!currentRoom) return;
    socket.data.sharing = false;
    clearWatchersOf(currentRoom, socket.id, 'screen');
    socket.to(currentRoom).emit('user-stopped-sharing', { id: socket.id });
  });

  // Mesma coisa para a câmera (o app 1.0.0 não conhece esses eventos e
  // simplesmente os ignora)
  socket.on('start-camera', () => {
    if (!currentRoom) return;
    socket.data.camera = true;
    socket.to(currentRoom).emit('user-started-camera', { id: socket.id, name: socket.data.name });
  });

  socket.on('stop-camera', () => {
    if (!currentRoom) return;
    socket.data.camera = false;
    clearWatchersOf(currentRoom, socket.id, 'camera');
    socket.to(currentRoom).emit('user-stopped-camera', { id: socket.id });
  });

  // Repasse de sinalização WebRTC (ponto a ponto entre quem transmite e quem assiste)
  socket.on('offer', ({ to, offer, kind } = {}) => {
    if (!inMyRoom(to)) return;
    const k = normKind(kind);
    // "request-connection" = esta pessoa clicou pra assistir
    if (offer?.type === 'request-connection' && isLive(to, k)) {
      socket.data.watching.add(`${to}|${k}`);
      emitViewers(currentRoom, to, k);
    }
    io.to(to).emit('offer', { from: socket.id, offer, name: socket.data.name, kind: k });
  });

  socket.on('answer', ({ to, answer, kind } = {}) => {
    if (!inMyRoom(to)) return;
    io.to(to).emit('answer', { from: socket.id, answer, kind: normKind(kind) });
  });

  // "role" precisa ir junto: é ele que diz se o candidato é da conexão de
  // entrada ou de saída. Sem ele, quando duas pessoas transmitem uma pra
  // outra, os candidatos iam pra conexão errada (tela preta).
  socket.on('ice-candidate', ({ to, candidate, role, kind } = {}) => {
    if (!inMyRoom(to)) return;
    io.to(to).emit('ice-candidate', { from: socket.id, candidate, role, kind: normKind(kind) });
  });

  // Parou de assistir (só o app novo / site novo mandam isso)
  socket.on('stop-watching', ({ to, kind } = {}) => {
    if (!currentRoom) return;
    const k = normKind(kind);
    if (socket.data.watching.delete(`${to}|${k}`)) emitViewers(currentRoom, to, k);
    if (inMyRoom(to)) io.to(to).emit('viewer-left', { from: socket.id, kind: k });
  });

  function leaveCurrentRoom() {
    if (!currentRoom) return;
    const roomId = currentRoom;
    const room = rooms.get(roomId);
    const watched = Array.from(socket.data.watching);
    socket.data.watching.clear();

    // Ninguém mais está assistindo as transmissões de quem saiu
    clearWatchersOf(roomId, socket.id, 'screen');
    clearWatchersOf(roomId, socket.id, 'camera');

    if (room) {
      room.delete(socket.id);
      if (room.size === 0) rooms.delete(roomId);
    }
    socket.to(roomId).emit('user-left', { id: socket.id });
    socket.leave(roomId);
    socket.data.sharing = false;
    socket.data.camera = false;
    currentRoom = null;

    // Atualiza a lista de quem assiste o que esta pessoa estava vendo
    for (const key of watched) {
      const [ownerId, kind] = key.split('|');
      if (rooms.get(roomId)?.has(ownerId)) emitViewers(roomId, ownerId, kind);
    }
  }

  // Sair da sala sem desconectar (pra poder entrar em outra sala em seguida)
  socket.on('leave-room', leaveCurrentRoom);

  socket.on('disconnect', leaveCurrentRoom);
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Servidor rodando na porta ${PORT}`));
