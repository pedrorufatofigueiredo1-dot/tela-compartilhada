// =============================================================================
// room-core.js: lógica das salas (entrar, transmitir tela/câmera, assistir).
//
// ESTE ARQUIVO É IGUAL NO SITE (tela-compartilhada/public/room-core.js) E NO
// APP (tela-compartilhada-app/src/room-core.js). Se mudar um, copie pro outro.
//
// O que muda entre site e app fica em `window.platform`, definido antes deste
// arquivo (client.js no site, renderer.js no app):
//   socket          { emit(nome, dados, ack?), on(nome, cb) }
//   serverUrl       endereço do servidor ('' no site = mesmo endereço)
//   captureScreen(constraints) -> { stream, stop() } | null (cancelou)
//   onReconnect(cb) chama cb quando o socket reconecta depois de cair
//   onSharingChanged(compartilhando)   (opcional)
//   blackCapture    { text, actionLabel?, action? }   (opcional)
// =============================================================================
(function () {
  const P = window.platform;
  const socket = P.socket;

  // ---------- Servidores ICE (STUN/TURN vêm do servidor, em /ice) ----------

  let iceServers = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' }
  ];
  // As credenciais do TURN vencem: busca de novo ao entrar numa sala se a
  // lista tiver mais de 1 hora (o app pode ficar aberto por dias).
  let iceFetchedAt = 0;
  function refreshIceServers() {
    if (Date.now() - iceFetchedAt < 60 * 60 * 1000) return;
    iceFetchedAt = Date.now();
    fetch((P.serverUrl || '') + '/ice')
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data && Array.isArray(data.iceServers) && data.iceServers.length > 0) iceServers = data.iceServers;
      })
      .catch(() => { iceFetchedAt = 0; });
  }
  refreshIceServers();

  const QUALITY_PRESETS = {
    low: { width: 1280, height: 720, frameRateIdeal: 15, frameRateMax: 24, bitrate: 1_200_000 },
    medium: { width: 1600, height: 900, frameRateIdeal: 24, frameRateMax: 30, bitrate: 3_000_000 },
    high: { width: 1920, height: 1080, frameRateIdeal: 30, frameRateMax: 60, bitrate: 6_000_000 }
  };
  const CAMERA_BITRATE = 1_500_000;
  const MAX_CONNECT_FAILURES = 3;
  const NAME_KEY = 'tela-compartilhada:nome';

  // ---------- Elementos ----------

  const $ = (id) => document.getElementById(id);
  const joinScreen = $('join-screen');
  const roomScreen = $('room-screen');
  const nameInput = $('name-input');
  const roomInput = $('room-input');
  const joinBtn = $('join-btn');
  const joinError = $('join-error');
  const roomNameLabel = $('room-name-label');
  const peopleCount = $('people-count');
  const shareBtn = $('share-btn');
  const cameraBtn = $('camera-btn');
  const qualitySelect = $('quality-select');
  const leaveBtn = $('leave-btn');
  const grid = $('grid');
  const emptyState = $('empty-state');

  // ---------- Estado ----------

  let roomId = null;
  let myId = null;
  let myName = null;

  const local = new Map();    // 'screen'|'camera' -> { stream, stop, quality }
  const users = new Map();    // id -> nome (outras pessoas na sala)
  const sources = new Map();  // chave -> transmissão exibida na grade (ver addSource)
  const viewers = new Map();  // chave -> [{ id, name }] quem está assistindo
  const outgoing = new Map(); // "espectadorId|tipo" -> RTCPeerConnection (minhas transmissões)
  const incoming = new Map(); // "donoId|tipo" -> RTCPeerConnection (o que eu assisto)

  // Chave de uma transmissão: "donoId|tipo"; as minhas usam "self|tipo"
  const keyOf = (id, kind) => `${id}|${kind}`;
  const normKind = (kind) => (kind === 'camera' ? 'camera' : 'screen');

  // ---------- Nome salvo ----------

  try {
    const saved = localStorage.getItem(NAME_KEY);
    if (saved) {
      nameInput.value = saved;
      roomInput.focus();
    }
  } catch {}

  // ---------- Candidatos ICE que chegam antes da hora ----------
  // Ficam guardados até a descrição remota estar pronta. Chave "in:"/"out:" +
  // chave da conexão, pra nunca aplicar na conexão errada.
  const pendingIce = new Map();

  function queueOrApplyIce(key, pc, candidate) {
    if (pc.remoteDescription) {
      pc.addIceCandidate(candidate).catch((err) => console.warn('Erro ao adicionar ICE candidate:', err));
    } else {
      if (!pendingIce.has(key)) pendingIce.set(key, []);
      pendingIce.get(key).push(candidate);
    }
  }

  async function flushIce(key, pc) {
    const queued = pendingIce.get(key);
    if (!queued) return;
    pendingIce.delete(key);
    for (const candidate of queued) {
      try {
        await pc.addIceCandidate(candidate);
      } catch (err) {
        console.warn('Erro ao adicionar ICE candidate (fila):', err);
      }
    }
  }

  // ---------- Avisos rápidos (toast) ----------

  let toastBox = null;
  function showToast(text, { actionLabel, action, duration = 9000 } = {}) {
    if (!toastBox) {
      toastBox = document.createElement('div');
      toastBox.className = 'toast-box';
      document.body.appendChild(toastBox);
    }
    const toast = document.createElement('div');
    toast.className = 'toast';
    const span = document.createElement('span');
    span.textContent = text;
    toast.appendChild(span);
    if (actionLabel && action) {
      const btn = document.createElement('button');
      btn.textContent = actionLabel;
      btn.addEventListener('click', () => { toast.remove(); action(); });
      toast.appendChild(btn);
    }
    const close = document.createElement('button');
    close.className = 'toast-close';
    close.textContent = '✕';
    close.title = 'Fechar';
    close.addEventListener('click', () => toast.remove());
    toast.appendChild(close);
    toastBox.appendChild(toast);
    if (duration) setTimeout(() => toast.remove(), duration);
  }

  // ---------- Entrar na sala ----------

  joinBtn.addEventListener('click', joinRoom);
  roomInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') joinRoom(); });
  nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') roomInput.focus(); });

  function joinRoom() {
    const name = nameInput.value.trim();
    const room = roomInput.value.trim();
    if (!room) {
      joinError.textContent = 'Digite um código de sala.';
      return;
    }
    joinBtn.disabled = true;
    joinError.textContent = '';
    refreshIceServers();
    socket.emit('join-room', { roomId: room, name }, (res) => {
      joinBtn.disabled = false;
      if (!res || res.error) {
        joinError.textContent = res?.error || 'Não foi possível entrar na sala.';
        return;
      }
      try { localStorage.setItem(NAME_KEY, name); } catch {}
      roomId = room;
      applyJoinResult(res);

      joinScreen.style.display = 'none';
      roomScreen.style.display = 'flex';
      roomNameLabel.textContent = roomId;
    });
  }

  function applyJoinResult(res) {
    myId = res.self.id;
    myName = res.self.name;
    users.clear();
    res.users.forEach((u) => {
      users.set(u.id, u.name);
      if (u.sharing) addSource(u.id, 'screen');
      if (u.camera) addSource(u.id, 'camera');
    });
    updatePeopleCount();
  }

  // Se a conexão com o servidor cair e voltar, o servidor já esqueceu a gente:
  // entra de novo na mesma sala e volta a anunciar o que estava transmitindo.
  P.onReconnect(() => {
    if (!roomId) return;
    closeAllConnections();
    for (const key of Array.from(sources.keys())) {
      if (!key.startsWith('self|')) removeSource(key);
    }
    socket.emit('join-room', { roomId, name: myName }, (res) => {
      if (!res || res.error) {
        leaveRoom();
        joinError.textContent = res?.error || 'A conexão caiu. Entre na sala de novo.';
        return;
      }
      applyJoinResult(res);
      if (local.has('screen')) socket.emit('start-sharing');
      if (local.has('camera')) socket.emit('start-camera');
    });
  });

  function updatePeopleCount() {
    const n = users.size + 1;
    peopleCount.textContent = `${n} pessoa${n !== 1 ? 's' : ''}`;
  }

  function updateEmptyState() {
    emptyState.style.display = sources.size ? 'none' : 'block';
  }

  function updateButtons() {
    const sharing = local.has('screen');
    shareBtn.textContent = sharing ? 'Parar compartilhamento' : 'Compartilhar minha tela';
    shareBtn.classList.toggle('sharing', sharing);
    qualitySelect.disabled = sharing;
    P.onSharingChanged?.(sharing);

    const cameraOn = local.has('camera');
    cameraBtn.textContent = cameraOn ? 'Desligar câmera' : 'Ligar câmera';
    cameraBtn.classList.toggle('on', cameraOn);
  }

  // ---------- Transmitir minha tela ----------

  shareBtn.addEventListener('click', async () => {
    if (local.has('screen')) {
      stopLocal('screen');
      return;
    }
    const quality = QUALITY_PRESETS[qualitySelect.value] || QUALITY_PRESETS.high;
    let capture;
    shareBtn.disabled = true;
    try {
      capture = await P.captureScreen({
        video: {
          width: { ideal: quality.width },
          height: { ideal: quality.height },
          frameRate: { ideal: quality.frameRateIdeal, max: quality.frameRateMax }
        },
        audio: true
      });
    } catch (err) {
      alert('Não foi possível iniciar o compartilhamento de tela: ' + err.message);
      return;
    } finally {
      shareBtn.disabled = false;
    }
    if (!capture) return; // cancelou

    const track = capture.stream.getVideoTracks()[0];
    track.contentHint = 'detail'; // prioriza nitidez (texto/código)
    local.set('screen', { stream: capture.stream, stop: capture.stop, quality });
    track.addEventListener('ended', () => stopLocal('screen'));

    addSource('self', 'screen');
    updateButtons();
    socket.emit('start-sharing');
    watchForBlackCapture(track);
  });

  // ---------- Câmera ----------

  cameraBtn.addEventListener('click', async () => {
    if (local.has('camera')) {
      stopLocal('camera');
      return;
    }
    let stream;
    cameraBtn.disabled = true;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
        audio: false
      });
    } catch (err) {
      const msg = {
        NotAllowedError: 'Permissão da câmera negada. Libere a câmera nas configurações (no Windows: Configurações → Privacidade → Câmera).',
        NotFoundError: 'Nenhuma câmera encontrada neste computador.',
        NotReadableError: 'A câmera está sendo usada por outro programa. Feche-o e tente de novo.'
      }[err.name] || 'Não foi possível ligar a câmera: ' + err.message;
      showToast(msg);
      return;
    } finally {
      cameraBtn.disabled = false;
    }

    const track = stream.getVideoTracks()[0];
    track.contentHint = 'motion';
    local.set('camera', { stream, stop: () => stream.getTracks().forEach((t) => t.stop()) });
    track.addEventListener('ended', () => stopLocal('camera'));

    addSource('self', 'camera');
    updateButtons();
    socket.emit('start-camera');
  });

  function stopLocal(kind) {
    const l = local.get(kind);
    if (!l) return;
    local.delete(kind);
    try { l.stop(); } catch (err) { console.warn('Erro ao parar captura:', err); }

    for (const [k, pc] of Array.from(outgoing)) {
      if (k.endsWith('|' + kind)) {
        pc.close();
        outgoing.delete(k);
        pendingIce.delete('out:' + k);
      }
    }
    removeSource(keyOf('self', kind));
    updateButtons();
    socket.emit(kind === 'screen' ? 'stop-sharing' : 'stop-camera');
  }

  // Captura preta (placa de vídeo, janela minimizada, vídeo protegido...):
  // confere os primeiros segundos e avisa a pessoa, em vez de ela transmitir
  // preto sem saber.
  function watchForBlackCapture(track) {
    if (!P.blackCapture) return;
    const video = document.createElement('video');
    video.muted = true;
    video.srcObject = new MediaStream([track]);
    video.play().catch(() => {});
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 36;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    let checks = 0;
    let blackStreak = 0;

    const timer = setInterval(() => {
      const current = local.get('screen');
      if (track.readyState !== 'live' || !current || current.stream.getVideoTracks()[0] !== track) return done();
      checks++;
      let black = true;
      if (video.readyState >= 2 && video.videoWidth) {
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        for (let i = 0; i < data.length; i += 4) {
          if (data[i] + data[i + 1] + data[i + 2] > 30) { black = false; break; }
        }
      }
      blackStreak = black ? blackStreak + 1 : 0;
      if (blackStreak >= 4) {
        done();
        const b = P.blackCapture;
        showToast(b.text, { actionLabel: b.actionLabel, action: b.action, duration: 0 });
      } else if (checks >= 10) {
        done();
      }
    }, 1000);

    function done() {
      clearInterval(timer);
      video.srcObject = null;
    }
  }

  // ---------- Sair da sala ----------

  leaveBtn.addEventListener('click', leaveRoom);

  function closeAllConnections() {
    outgoing.forEach((pc) => pc.close());
    outgoing.clear();
    incoming.forEach((pc) => pc.close());
    incoming.clear();
    pendingIce.clear();
  }

  function leaveRoom() {
    stopLocal('screen');
    stopLocal('camera');
    closeAllConnections();
    for (const key of Array.from(sources.keys())) removeSource(key);
    users.clear();
    viewers.clear();

    socket.emit('leave-room');

    roomId = null;
    myId = null;

    roomScreen.style.display = 'none';
    joinScreen.style.display = 'flex';
    roomInput.value = '';
    joinError.textContent = '';
  }

  window.addEventListener('beforeunload', () => {
    stopLocal('screen');
    stopLocal('camera');
  });

  // ---------- Eventos da sala ----------

  socket.on('user-joined', ({ id, name }) => {
    users.set(id, name || 'Participante');
    updatePeopleCount();
  });

  socket.on('user-left', ({ id }) => {
    users.delete(id);
    updatePeopleCount();
    for (const map of [outgoing, incoming]) {
      for (const [k, pc] of Array.from(map)) {
        if (k.startsWith(id + '|')) {
          pc.close();
          map.delete(k);
          pendingIce.delete((map === outgoing ? 'out:' : 'in:') + k);
        }
      }
    }
    removeSource(keyOf(id, 'screen'));
    removeSource(keyOf(id, 'camera'));
  });

  socket.on('user-started-sharing', ({ id, name }) => {
    if (name) users.set(id, name);
    addSource(id, 'screen');
  });
  socket.on('user-stopped-sharing', ({ id }) => removeSource(keyOf(id, 'screen')));

  socket.on('user-started-camera', ({ id, name }) => {
    if (name) users.set(id, name);
    addSource(id, 'camera');
  });
  socket.on('user-stopped-camera', ({ id }) => removeSource(keyOf(id, 'camera')));

  socket.on('viewers-update', ({ id, kind, viewers: list }) => {
    const key = keyOf(id === myId ? 'self' : id, normKind(kind));
    viewers.set(key, Array.isArray(list) ? list : []);
    const src = sources.get(key);
    if (src) renderViewers(src);
  });

  // ---------- Assistir (só quando a pessoa clica no card) ----------

  function startWatching(src) {
    if (src.self || src.watching) return;
    src.watching = true;
    src.status = src.failures > 0 ? 'reconnecting' : 'connecting';
    renderTile(src);
    socket.emit('offer', { to: src.ownerId, kind: src.kind, offer: { type: 'request-connection' } });
  }

  function stopWatching(src, { notify = true } = {}) {
    if (!src.watching) return;
    src.watching = false;
    src.failures = 0;
    src.status = 'idle';
    const pc = incoming.get(src.key);
    if (pc) {
      pc.close();
      incoming.delete(src.key);
    }
    pendingIce.delete('in:' + src.key);
    detachVideo(src);
    renderTile(src);
    if (notify) socket.emit('stop-watching', { to: src.ownerId, kind: src.kind });
  }

  function handleWatchFailure(src) {
    if (!src.watching) return;
    src.failures++;
    if (src.failures >= MAX_CONNECT_FAILURES) {
      // Provavelmente a rede de alguém bloqueia conexão direta (precisa de TURN)
      stopWatching(src);
      src.status = 'failed';
      renderTile(src);
      return;
    }
    src.watching = false;
    startWatching(src);
  }

  // Quem transmite: cria uma conexão de saída para um espectador
  function connectToViewer(viewerId, kind) {
    const l = local.get(kind);
    if (!l) return;
    const k = keyOf(viewerId, kind);
    outgoing.get(k)?.close();
    pendingIce.delete('out:' + k);

    const pc = new RTCPeerConnection({ iceServers });
    outgoing.set(k, pc);

    l.stream.getTracks().forEach((track) => pc.addTrack(track, l.stream));

    pc.onicecandidate = (e) => {
      if (e.candidate) socket.emit('ice-candidate', { to: viewerId, candidate: e.candidate, role: 'outgoing', kind });
    };

    // Se a conexão cair de vez, limpa; o espectador detecta a mesma falha e
    // pede de novo sozinho.
    pc.oniceconnectionstatechange = () => {
      if (pc.iceConnectionState === 'failed' && outgoing.get(k) === pc) {
        outgoing.delete(k);
        pendingIce.delete('out:' + k);
        pc.close();
      }
    };

    pc.createOffer()
      .then((offer) => pc.setLocalDescription(offer))
      .then(() => socket.emit('offer', { to: viewerId, offer: pc.localDescription, kind }))
      .catch((err) => console.warn('Erro ao criar offer:', err));
  }

  // Bitrate máximo + prioridade (nitidez pra tela, fluidez pra câmera).
  // Aplicado depois da negociação, quando os parâmetros já existem.
  async function tuneVideoSender(sender, kind) {
    try {
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) return;
      const l = local.get(kind);
      params.encodings[0].maxBitrate = kind === 'camera' ? CAMERA_BITRATE : (l?.quality?.bitrate || QUALITY_PRESETS.high.bitrate);
      params.degradationPreference = kind === 'camera' ? 'balanced' : 'maintain-resolution';
      await sender.setParameters(params);
    } catch (err) {
      console.warn('Não foi possível ajustar a transmissão:', err);
    }
  }

  socket.on('offer', async ({ from, offer, name, kind }) => {
    kind = normKind(kind);
    if (offer && offer.type === 'request-connection') {
      if (local.has(kind)) connectToViewer(from, kind);
      return;
    }

    if (name) users.set(from, name);
    const k = keyOf(from, kind);
    const src = sources.get(k);
    if (!src || !src.watching) return; // não pedimos pra assistir isso

    incoming.get(k)?.close();
    pendingIce.delete('in:' + k);

    const pc = new RTCPeerConnection({ iceServers });
    incoming.set(k, pc);

    pc.onicecandidate = (e) => {
      if (e.candidate) socket.emit('ice-candidate', { to: from, candidate: e.candidate, role: 'incoming', kind });
    };

    pc.ontrack = (e) => {
      if (incoming.get(k) !== pc) return;
      attachVideo(src, e.streams[0] || new MediaStream([e.track]));
    };

    pc.oniceconnectionstatechange = () => {
      if (incoming.get(k) !== pc) return;
      const state = pc.iceConnectionState;
      if (state === 'connected' || state === 'completed') src.failures = 0;
      if (state === 'failed') {
        incoming.delete(k);
        pendingIce.delete('in:' + k);
        pc.close();
        handleWatchFailure(src);
      }
    };

    try {
      await pc.setRemoteDescription(new RTCSessionDescription(offer));
      await flushIce('in:' + k, pc);

      // Prefere VP9 quando disponível (texto/código mais nítido no mesmo bitrate)
      try {
        const transceiver = pc.getTransceivers().find((t) => t.receiver?.track?.kind === 'video');
        const caps = window.RTCRtpReceiver?.getCapabilities?.('video');
        if (transceiver?.setCodecPreferences && caps) {
          const vp9 = caps.codecs.filter((c) => /VP9/i.test(c.mimeType));
          const others = caps.codecs.filter((c) => !/VP9/i.test(c.mimeType));
          if (vp9.length > 0) transceiver.setCodecPreferences([...vp9, ...others]);
        }
      } catch (err) {
        console.warn('Não foi possível preferir VP9:', err);
      }

      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      socket.emit('answer', { to: from, answer: pc.localDescription, kind });
    } catch (err) {
      console.warn('Erro ao processar offer:', err);
    }
  });

  socket.on('answer', async ({ from, answer, kind }) => {
    kind = normKind(kind);
    const k = keyOf(from, kind);
    const pc = outgoing.get(k);
    // Ignora respostas atrasadas de uma oferta antiga
    if (!pc || pc.signalingState !== 'have-local-offer') return;
    try {
      await pc.setRemoteDescription(new RTCSessionDescription(answer));
      await flushIce('out:' + k, pc);
      pc.getSenders().forEach((s) => { if (s.track?.kind === 'video') tuneVideoSender(s, kind); });
    } catch (err) {
      console.warn('Erro ao processar answer:', err);
    }
  });

  // "role" diz de qual conexão, do lado de quem mandou, o candidato veio:
  // 'outgoing' = ela está me transmitindo → minha conexão de entrada;
  // 'incoming' = ela está me assistindo → minha conexão de saída.
  socket.on('ice-candidate', ({ from, candidate, role, kind }) => {
    const k = keyOf(from, normKind(kind));
    let pc, key;
    if (role === 'outgoing') {
      pc = incoming.get(k); key = 'in:' + k;
    } else if (role === 'incoming') {
      pc = outgoing.get(k); key = 'out:' + k;
    } else if (outgoing.has(k)) {
      pc = outgoing.get(k); key = 'out:' + k;
    } else {
      pc = incoming.get(k); key = 'in:' + k;
    }
    if (pc) queueOrApplyIce(key, pc, candidate);
  });

  // Alguém parou de assistir uma transmissão minha
  socket.on('viewer-left', ({ from, kind }) => {
    const k = keyOf(from, normKind(kind));
    const pc = outgoing.get(k);
    if (pc) {
      pc.close();
      outgoing.delete(k);
    }
    pendingIce.delete('out:' + k);
  });

  // ---------- Grade de cards ----------

  const ICONS = {
    volumeOn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="4 9 9 9 13 5 13 19 9 15 4 15 4 9"/><path d="M17 8a5 5 0 0 1 0 8"/><path d="M19.5 5.5a9 9 0 0 1 0 13"/></svg>',
    volumeOff: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="4 9 9 9 13 5 13 19 9 15 4 15 4 9"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>',
    fullscreenOpen: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M21 8V5a2 2 0 0 0-2-2h-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/></svg>',
    fullscreenClose: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3v3a2 2 0 0 1-2 2H3"/><path d="M21 8h-3a2 2 0 0 1-2-2V3"/><path d="M3 16h3a2 2 0 0 1 2 2v3"/><path d="M16 21v-3a2 2 0 0 1 2-2h3"/></svg>',
    pin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="14" height="10" rx="2"/><path d="M22 8v6a2 2 0 0 1-2 2h-4"/><path d="M6 20v-4"/><path d="M12 20v-2"/></svg>',
    close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
    eye: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>',
    screen: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>',
    camera: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2"/></svg>',
    play: '<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="7 4 20 12 7 20 7 4"/></svg>'
  };

  function ownerName(src) {
    return src.self ? myName : (users.get(src.ownerId) || 'Participante');
  }

  function addSource(ownerId, kind) {
    const key = keyOf(ownerId, kind);
    if (sources.has(key)) return sources.get(key);
    const src = {
      key,
      ownerId,
      kind,
      self: ownerId === 'self',
      watching: false,
      status: ownerId === 'self' ? 'live' : 'idle', // idle | connecting | reconnecting | live | failed
      failures: 0,
      el: null
    };
    sources.set(key, src);
    buildTile(src);
    if (src.self) attachVideo(src, local.get(kind).stream);
    renderTile(src);
    renderViewers(src);
    updateEmptyState();
    return src;
  }

  function removeSource(key) {
    const src = sources.get(key);
    if (!src) return;
    if (src.watching) stopWatching(src, { notify: false });
    sources.delete(key);
    viewers.delete(key);
    if (document.fullscreenElement === src.el.tile) document.exitFullscreen().catch(() => {});
    if (document.pictureInPictureElement === src.el.video) document.exitPictureInPicture().catch(() => {});
    src.el.video.srcObject = null;
    src.el.tile.remove();
    updateEmptyState();
  }

  function attachVideo(src, stream) {
    const video = src.el.video;
    if (video.srcObject === stream) return;
    video.srcObject = stream;
    video.play().catch(() => {
      // Navegador bloqueou tocar com som sem interação: toca mudo e deixa o
      // botão de som indicando isso
      if (!src.self) {
        video.muted = true;
        src.el.syncVolumeUi?.();
        video.play().catch(() => {});
      }
    });
  }

  function detachVideo(src) {
    src.el.video.srcObject = null;
    src.el.tile.style.aspectRatio = '';
  }

  function buildTile(src) {
    const tile = document.createElement('div');
    tile.className = `tile kind-${src.kind}` + (src.self ? ' self' : '');

    const video = document.createElement('video');
    video.autoplay = true;
    video.playsInline = true;
    if (src.self) {
      // A própria transmissão fica SEMPRE muda (senão dá eco/retorno)
      video.muted = true;
      video.volume = 0;
    }
    video.addEventListener('loadedmetadata', () => {
      if (video.videoWidth && video.videoHeight) tile.style.aspectRatio = `${video.videoWidth} / ${video.videoHeight}`;
    });
    video.addEventListener('playing', () => {
      if (!src.self && src.watching && src.status !== 'live') {
        src.status = 'live';
        renderTile(src);
      }
    });

    // Card "clique para assistir" (e estados de conexão)
    const placeholder = document.createElement('div');
    placeholder.className = 'tile-placeholder';
    const avatar = document.createElement('div');
    avatar.className = 'ph-avatar';
    avatar.innerHTML = src.kind === 'camera' ? ICONS.camera : ICONS.screen;
    const phName = document.createElement('div');
    phName.className = 'ph-name';
    const phSub = document.createElement('div');
    phSub.className = 'ph-sub';
    phSub.textContent = src.kind === 'camera' ? 'está com a câmera ligada' : 'está compartilhando a tela';
    const phAction = document.createElement('div');
    phAction.className = 'ph-action';
    placeholder.append(avatar, phName, phSub, phAction);
    placeholder.addEventListener('click', () => {
      if (src.status === 'idle' || src.status === 'failed') {
        src.failures = 0;
        startWatching(src);
      }
    });

    // Topo: nome + quem está assistindo
    const overlay = document.createElement('div');
    overlay.className = 'tile-overlay';
    const top = document.createElement('div');
    top.className = 'tile-top';
    const nameTag = document.createElement('div');
    nameTag.className = 'name-tag';

    const badge = document.createElement('div');
    badge.className = 'viewers-badge';
    const badgeCount = document.createElement('span');
    const pop = document.createElement('div');
    pop.className = 'viewers-pop';
    const popTitle = document.createElement('div');
    popTitle.className = 'vp-title';
    const popList = document.createElement('ul');
    pop.append(popTitle, popList);
    badge.innerHTML = ICONS.eye;
    badge.append(badgeCount, pop);
    top.append(nameTag, badge);

    // Barra de controles
    const controls = document.createElement('div');
    controls.className = 'controls-bar';
    let syncVolumeUi = null;

    if (!src.self) {
      const volumeGroup = document.createElement('div');
      volumeGroup.className = 'volume-group';
      const muteBtn = document.createElement('button');
      muteBtn.className = 'ctrl-btn';
      const slider = document.createElement('input');
      slider.type = 'range';
      slider.className = 'volume-slider';
      slider.min = '0';
      slider.max = '100';
      slider.value = '100';
      slider.title = 'Volume';
      const value = document.createElement('span');
      value.className = 'volume-value';

      syncVolumeUi = () => {
        const shown = video.muted ? 0 : Math.round(video.volume * 100);
        slider.value = String(shown);
        slider.style.setProperty('--vol', shown + '%');
        value.textContent = shown + '%';
        muteBtn.innerHTML = video.muted || shown === 0 ? ICONS.volumeOff : ICONS.volumeOn;
        muteBtn.title = video.muted ? 'Ativar som' : 'Mutar';
        muteBtn.classList.toggle('active', video.muted);
      };
      muteBtn.addEventListener('click', () => {
        if (video.muted && video.volume === 0) video.volume = 1;
        video.muted = !video.muted;
        syncVolumeUi();
      });
      slider.addEventListener('input', () => {
        const vol = Number(slider.value) / 100;
        video.volume = vol;
        video.muted = vol === 0;
        syncVolumeUi();
      });
      volumeGroup.append(muteBtn, slider, value);
      controls.appendChild(volumeGroup);
    }

    const spacer = document.createElement('div');
    spacer.className = 'spacer';
    controls.appendChild(spacer);

    const fullscreenBtn = document.createElement('button');
    fullscreenBtn.className = 'ctrl-btn';
    fullscreenBtn.title = 'Tela cheia';
    fullscreenBtn.innerHTML = ICONS.fullscreenOpen;
    fullscreenBtn.addEventListener('click', () => {
      if (document.fullscreenElement === tile) document.exitFullscreen();
      else tile.requestFullscreen?.();
    });
    tile.addEventListener('fullscreenchange', () => {
      const isFs = document.fullscreenElement === tile;
      fullscreenBtn.innerHTML = isFs ? ICONS.fullscreenClose : ICONS.fullscreenOpen;
      fullscreenBtn.title = isFs ? 'Sair da tela cheia' : 'Tela cheia';
      showControls();
    });
    tile.addEventListener('dblclick', (e) => {
      if (src.status === 'live' && !controls.contains(e.target)) fullscreenBtn.click();
    });
    controls.appendChild(fullscreenBtn);

    const pipBtn = document.createElement('button');
    pipBtn.className = 'ctrl-btn';
    pipBtn.title = 'Fixar em mini janela';
    pipBtn.innerHTML = ICONS.pin;
    if (document.pictureInPictureEnabled) {
      pipBtn.addEventListener('click', async () => {
        try {
          if (document.pictureInPictureElement === video) await document.exitPictureInPicture();
          else await video.requestPictureInPicture();
        } catch (err) {
          console.warn('Erro ao ativar mini janela (PiP):', err);
        }
      });
      video.addEventListener('enterpictureinpicture', () => pipBtn.classList.add('active'));
      video.addEventListener('leavepictureinpicture', () => pipBtn.classList.remove('active'));
    } else {
      pipBtn.disabled = true;
      pipBtn.title = 'Mini janela não suportada aqui';
    }
    controls.appendChild(pipBtn);

    if (!src.self) {
      const stopBtn = document.createElement('button');
      stopBtn.className = 'ctrl-btn stop-watch';
      stopBtn.title = 'Parar de assistir';
      stopBtn.innerHTML = ICONS.close;
      stopBtn.addEventListener('click', () => {
        if (document.fullscreenElement === tile) document.exitFullscreen().catch(() => {});
        stopWatching(src);
      });
      controls.appendChild(stopBtn);
    }

    overlay.append(top, controls);
    tile.append(video, placeholder, overlay);
    grid.appendChild(tile);

    // Controles somem depois de um tempo sem mexer o mouse (tipo YouTube),
    // inclusive em tela cheia, junto com o cursor
    let hideTimer = null;
    function showControls() {
      tile.classList.add('controls-visible');
      clearTimeout(hideTimer);
      hideTimer = setTimeout(hideControls, 2500);
    }
    function hideControls() {
      if (controls.matches(':hover') || pop.matches(':hover')) {
        hideTimer = setTimeout(hideControls, 2500);
        return;
      }
      tile.classList.remove('controls-visible');
    }
    tile.addEventListener('mousemove', showControls);
    tile.addEventListener('mouseleave', () => {
      clearTimeout(hideTimer);
      tile.classList.remove('controls-visible');
    });

    src.el = { tile, video, phName, phAction, nameTag, badge, badgeCount, popTitle, popList, syncVolumeUi };
    syncVolumeUi?.();
  }

  function renderTile(src) {
    const { tile, phName, phAction, nameTag } = src.el;
    const name = ownerName(src);
    tile.classList.remove('state-idle', 'state-connecting', 'state-reconnecting', 'state-live', 'state-failed');
    tile.classList.add('state-' + src.status);

    const kindIcon = src.kind === 'camera' ? ICONS.camera : ICONS.screen;
    const label = src.self
      ? `Você · ${src.kind === 'camera' ? 'câmera' : 'tela'}`
      : `${name}${src.kind === 'camera' ? ' · câmera' : ''}`;
    nameTag.innerHTML = kindIcon;
    const nameSpan = document.createElement('span');
    nameSpan.textContent = label;
    nameTag.appendChild(nameSpan);

    phName.textContent = name;
    phAction.innerHTML = '';
    if (src.status === 'idle') {
      phAction.innerHTML = ICONS.play;
      phAction.append('Clique para assistir');
    } else if (src.status === 'connecting') {
      phAction.textContent = 'Conectando...';
    } else if (src.status === 'reconnecting') {
      phAction.textContent = 'Reconectando...';
    } else if (src.status === 'failed') {
      phAction.textContent = 'Não foi possível conectar (a rede pode estar bloqueando). Clique para tentar de novo.';
    }
  }

  function renderViewers(src) {
    const list = viewers.get(src.key) || [];
    const { badge, badgeCount, popTitle, popList } = src.el;
    badge.classList.toggle('empty', list.length === 0);
    badgeCount.textContent = String(list.length);
    popTitle.textContent = src.self
      ? (list.length ? 'Assistindo você' : 'Ninguém assistindo ainda')
      : `Assistindo ${ownerName(src)}`;
    popList.innerHTML = '';
    list.forEach((v) => {
      const li = document.createElement('li');
      li.textContent = v.id === myId ? `${myName} (você)` : v.name;
      popList.appendChild(li);
    });
    badge.title = list.length ? list.map((v) => (v.id === myId ? 'Você' : v.name)).join(', ') : '';
  }

  updateButtons();
})();
