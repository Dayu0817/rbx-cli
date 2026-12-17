'use strict';
const bridge = chrome.webview,
  $ = (id) => document.getElementById(id);
const post = (data) => bridge.postMessage(data);
const act = (op, ...args) => post({ op, args });
let library,
  current,
  source,
  elapsed = 0,
  started = 0,
  playing = false,
  peaks = [];
const context = new AudioContext(),
  gain = context.createGain();
gain.connect(context.destination);
const buffers = new Map(),
  pending = new Map();
async function decode(id) {
  if (buffers.has(id)) return buffers.get(id);
  if (pending.has(id)) return pending.get(id);
  const task = (async () => {
    try {
      const response = await fetch('https://cache.example/' + id, { cache: 'no-store' });
      if (!response.ok) throw Error('Audio file unavailable');
      const buffer = await context.decodeAudioData(await response.arrayBuffer());
      if (!library.tracks.some((t) => t.id === id && t.state === 'ready')) throw Error('Cache cleared');
      if (buffers.size >= 8) buffers.delete(buffers.keys().next().value);
      buffers.set(id, buffer);
      post({ meta: id, duration: buffer.duration });
      return buffer;
    } catch (e) {
      post({ meta: id, failed: true });
      throw e;
    } finally {
      pending.delete(id);
    }
  })();
  pending.set(id, task);
  return task;
}
let scanning = false;
async function scan() {
  if (scanning) return;
  scanning = true;
  for (const t of library.tracks) {
    if (t.kind !== 'image' && t.state === 'ready' && !t.duration) await decode(t.id).catch(() => {});
  }
  scanning = false;
  if (library.tracks.some((t) => t.state === 'ready' && !t.duration && !buffers.has(t.id))) setTimeout(scan, 200);
}
function position() {
  const pos = elapsed + (playing ? context.currentTime - started : 0);
  return current && library.loop ? pos % current.duration : Math.min(pos, current?.duration || 0);
}
function report(extra = {}) {
  post({
    ...extra,
    playback: {
      id: current?.id,
      state: playing ? 'playing' : current ? 'paused' : 'stopped',
      seconds: position(),
      duration: current?.duration,
      context: context.state,
    },
  });
}
function halt(reset = false) {
  elapsed = reset ? 0 : position();
  if (source) {
    source.onended = null;
    source.stop();
    source.disconnect();
    source = null;
  }
  playing = false;
  if (reset) {
    current = null;
    peaks = [];
  }
}
async function start() {
  await context.resume();
  if (elapsed >= current.duration) elapsed = 0;
  source = context.createBufferSource();
  source.buffer = current.buffer;
  source.loop = library.loop;
  source.connect(gain);
  source.onended = () => {
    halt(true);
    report();
    render();
  };
  started = context.currentTime;
  source.start(0, elapsed);
  playing = true;
}
async function control({ op, value, seq }) {
  try {
    if (op === 'stop') halt(true);
    else if (op === 'play') {
      halt(true);
      const buffer = await decode(value);
      current = { id: value, buffer, duration: buffer.duration };
      const samples = buffer.getChannelData(0);
      peaks = Array.from({ length: 160 }, (_, i) => {
        let top = 0;
        for (let j = Math.floor((i * samples.length) / 160); j < ((i + 1) * samples.length) / 160; j++)
          top = Math.max(top, Math.abs(samples[j]));
        return top;
      });
      await start();
    } else {
      if (!current) throw Error('请先播放音效');
      if (op === 'pause') halt();
      if (op === 'resume' && !playing) await start();
      if (op === 'seek') {
        const restart = playing;
        halt();
        elapsed = Math.min(+value, current.duration);
        if (restart) await start();
      }
    }
    render();
    report({ seq });
    if (op === 'play') reveal(value);
  } catch (e) {
    report({ seq, error: e.message });
  }
}
bridge.addEventListener('message', ({ data }) => {
  if (data.library) {
    library = data.library;
    gain.gain.value = library.volume / 100;
    if (source && source.loop !== library.loop) {
      if (source.loop) {
        elapsed = (elapsed + context.currentTime - started) % current.duration;
        started = context.currentTime;
      }
      source.loop = library.loop;
    }
    for (const id of buffers.keys())
      if (!library.tracks.some((t) => t.id === id && t.state === 'ready')) buffers.delete(id);
    render();
    scan();
  }
  if (data.seq) control(data);
  if (data.error) toast(data.error);
  if (data.reveal) reveal(data.reveal);
});
setInterval(() => {
  if (playing) report();
}, 150);
const canvas = document.querySelector('canvas'),
  pen = canvas.getContext('2d');
function draw() {
  const w = canvas.clientWidth * devicePixelRatio,
    h = canvas.clientHeight * devicePixelRatio;
  if (canvas.width !== Math.floor(w) || canvas.height !== Math.floor(h)) {
    canvas.width = w;
    canvas.height = h;
  }
  pen.clearRect(0, 0, w, h);
  const duration = current?.duration || 0,
    pos = position(),
    progress = duration ? pos / duration : 0;
  $('time').textContent = pos.toFixed(2) + ' / ' + duration.toFixed(2) + ' s';
  const max = Math.max(0.01, ...peaks);
  for (let i = 0; i < 160; i++) {
    const size = Math.max(2, ((peaks[i] || 0) * h) / max);
    pen.fillStyle = i / 160 < progress ? '#6deec0' : '#5a5e62';
    pen.fillRect((i * w) / 160, (h - size) / 2, w / 240, size);
  }
  if (current) {
    pen.fillStyle = 'white';
    pen.fillRect(progress * w, 0, 2, h);
  }
  requestAnimationFrame(draw);
}
canvas.onclick = (e) => {
  if (current) act('seek', String((e.offsetX / canvas.clientWidth) * current.duration));
};
draw();
