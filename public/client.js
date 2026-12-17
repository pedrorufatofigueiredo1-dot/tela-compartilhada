// Parte específica do SITE. A lógica da sala em si fica em room-core.js
// (o mesmo arquivo usado no app de mesa).

const socket = io();

// Quando o socket reconecta depois de cair, o room-core entra de novo na sala
let hadConnection = false;
const reconnectCallbacks = [];
socket.on('connect', () => {
  if (hadConnection) reconnectCallbacks.forEach((cb) => cb());
  hadConnection = true;
});

window.platform = {
  socket,
  serverUrl: '',

  async captureScreen(constraints) {
    if (!navigator.mediaDevices?.getDisplayMedia) {
      throw new Error('este navegador não permite compartilhar a tela (no celular isso não é suportado).');
    }
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia(constraints);
      return { stream, stop: () => stream.getTracks().forEach((t) => t.stop()) };
    } catch (err) {
      if (err.name === 'NotAllowedError' || err.name === 'AbortError') return null; // cancelou
      throw err;
    }
  },

  onReconnect: (cb) => reconnectCallbacks.push(cb),

  blackCapture: {
    text: 'Sua transmissão parece estar preta. Isso acontece com vídeos protegidos (Netflix, Disney+...) ' +
      'e janelas minimizadas. Tente compartilhar a tela inteira em vez de uma janela ou aba.'
  }
};
