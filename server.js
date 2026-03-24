'use strict';

const express   = require('express');
const http      = require('http');
const WebSocket = require('ws');
const net       = require('net');
const DES       = require('des.js');
const pty       = require('node-pty');
const fs        = require('fs');
const { spawn, execSync } = require('child_process');
const path      = require('path');

const PORT           = 8080;
const VNC_HOST       = '127.0.0.1';
const VNC_PORT       = 5901;
const VNC_PASSWORD   = process.env.VNC_PASSWORD || '';
const V4L2_DEV       = '/dev/video10';
const MIC_SINK       = 'browser_mic';
const MIC_SOURCE     = 'browser_mic_source';
const SYS_AUDIO_SINK = 'system_audio';

// ── VNC DES password encryption (RFB spec section 6.2.2) ─────────────────────
function vncDesEncrypt(password, challenge) {
  const key = [];
  const pwd = password.padEnd(8, '\x00').slice(0, 8);
  for (let i = 0; i < 8; i++) {
    let b = pwd.charCodeAt(i), r = 0;
    for (let j = 0; j < 8; j++) { r = (r << 1) | (b & 1); b >>= 1; }
    key.push(r);
  }
  const enc = DES.DES.create({ type: 'encrypt', key });
  const r1  = enc.update([...challenge.slice(0, 8)]);
  const r2  = enc.update([...challenge.slice(8, 16)]);
  return Buffer.from([...r1, ...r2]);
}

// ── Shell helper ─────────────────────────────────────────────────────────────
function sh(cmd) {
  try { return execSync(cmd, { encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }).trim(); }
  catch (e) { return null; }
}

// ── Virtual Device Setup ─────────────────────────────────────────────────────
function setupAudio() {
  const sinks = sh('pactl list sinks short') || '';

  // System audio sink — all desktop app audio goes here
  if (!sinks.includes(SYS_AUDIO_SINK)) {
    const r = sh(`pactl load-module module-null-sink sink_name=${SYS_AUDIO_SINK} rate=44100 channels=2`);
    if (r) console.log(`  System audio sink ready: ${SYS_AUDIO_SINK}`);
    else   console.warn('  System audio sink setup failed');
  } else {
    console.log(`  System audio sink already loaded: ${SYS_AUDIO_SINK}`);
  }
  sh(`pactl set-default-sink ${SYS_AUDIO_SINK}`);

  // Browser mic sink — browser mic audio plays into here, apps record from the virtual source
  if (!sinks.includes(MIC_SINK)) {
    const r1 = sh(`pactl load-module module-null-sink sink_name=${MIC_SINK} rate=44100 channels=1`);
    const r2 = sh(
      `pactl load-module module-virtual-source ` +
      `source_name=${MIC_SOURCE} master=${MIC_SINK}.monitor`
    );
    if (r1 && r2) {
      sh(`pactl set-default-source ${MIC_SOURCE}`);
      console.log(`  Virtual mic ready: ${MIC_SINK} -> ${MIC_SOURCE} (default source)`);
    } else {
      console.warn('  Virtual mic setup failed');
    }
  } else {
    console.log(`  Virtual mic already loaded: ${MIC_SINK}`);
  }
}

function setupV4L2() {
  const loaded = sh('lsmod | grep v4l2loopback');
  if (!loaded) {
    const r = sh(
      `sudo modprobe v4l2loopback video_nr=10 ` +
      `card_label="Browser Camera" exclusive_caps=1`
    );
    if (r !== null) console.log(`  v4l2loopback loaded -> ${V4L2_DEV}`);
    else            console.warn(`  v4l2loopback load failed`);
  } else {
    console.log(`  v4l2loopback already loaded -> ${V4L2_DEV}`);
  }
}

console.log('\n[init] Setting up virtual devices...');
setupAudio();
setupV4L2();
console.log('[init] Done\n');

// ── Express + HTTP server ────────────────────────────────────────────────────
const app    = express();
const server = http.createServer(app);

// Allow getUserMedia through Tailscale proxy
app.use((_req, res, next) => {
  res.setHeader('Permissions-Policy', 'camera=*, microphone=*, display-capture=*');
  res.setHeader('Access-Control-Allow-Origin', '*');
  next();
});

app.use(express.static(path.join(__dirname, 'public')));

// Serve xterm assets from node_modules
app.use('/xterm', express.static(path.join(__dirname, 'node_modules/@xterm/xterm')));
app.use('/xterm-fit', express.static(path.join(__dirname, 'node_modules/@xterm/addon-fit')));
app.use('/xterm-weblinks', express.static(path.join(__dirname, 'node_modules/@xterm/addon-web-links')));

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', uptime: process.uptime() });
});

// ── File Browser API ─────────────────────────────────────────────────────────
const HOME = process.env.HOME || '/home/claw';

app.get('/api/files', (req, res) => {
  const reqPath = req.query.path || HOME;
  const absPath = path.resolve(reqPath);
  try {
    const entries = fs.readdirSync(absPath, { withFileTypes: true });
    const items = entries.map(e => ({
      name: e.name,
      type: e.isDirectory() ? 'dir' : e.isSymbolicLink() ? 'link' : 'file',
      path: path.join(absPath, e.name),
    })).sort((a, b) => {
      if (a.type === 'dir' && b.type !== 'dir') return -1;
      if (a.type !== 'dir' && b.type === 'dir') return 1;
      return a.name.localeCompare(b.name);
    });
    res.json({ path: absPath, parent: path.dirname(absPath), items });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get('/api/files/download', (req, res) => {
  const filePath = req.query.path;
  if (!filePath) return res.status(400).json({ error: 'path required' });
  const absPath = path.resolve(filePath);
  try {
    const stat = fs.statSync(absPath);
    if (stat.isDirectory()) return res.status(400).json({ error: 'cannot download directory' });
    res.download(absPath);
  } catch (e) {
    res.status(404).json({ error: e.message });
  }
});

app.get('/api/files/read', (req, res) => {
  const filePath = req.query.path;
  if (!filePath) return res.status(400).json({ error: 'path required' });
  const absPath = path.resolve(filePath);
  try {
    const stat = fs.statSync(absPath);
    if (stat.isDirectory()) return res.status(400).json({ error: 'is directory' });
    if (stat.size > 2 * 1024 * 1024) return res.status(400).json({ error: 'file too large (>2MB)' });
    const content = fs.readFileSync(absPath, 'utf8');
    res.json({ path: absPath, size: stat.size, content });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// File upload via multipart — simple raw body upload
app.put('/api/files/upload', express.raw({ type: '*/*', limit: '50mb' }), async (req, res) => {
  const filePath = req.query.path;
  if (!filePath) return res.status(400).json({ error: 'path required' });
  const absPath = path.resolve(filePath);
  try {
    await fs.promises.mkdir(path.dirname(absPath), { recursive: true });
    await fs.promises.writeFile(absPath, req.body);
    res.json({ ok: true, path: absPath, size: req.body.length });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.delete('/api/files', (req, res) => {
  const filePath = req.query.path;
  if (!filePath) return res.status(400).json({ error: 'path required' });
  const absPath = path.resolve(filePath);
  try {
    const stat = fs.statSync(absPath);
    if (stat.isDirectory()) fs.rmSync(absPath, { recursive: true });
    else fs.unlinkSync(absPath);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ── VNC WebSocket proxy (auth-terminating) ──────────────────────────────────
const vncWss = new WebSocket.Server({ noServer: true });

vncWss.on('connection', (ws) => {
  console.log('[vnc] browser connected');

  const tcp = net.createConnection(VNC_PORT, VNC_HOST);
  let tcpBuf   = Buffer.alloc(0);
  let wsBuf    = Buffer.alloc(0);
  let phase    = 'srv_version';
  let wsPhase  = 'ws_version';
  let dead     = false;

  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  function cleanup(reason) {
    if (dead) return;
    dead = true;
    console.log(`[vnc] closed -- ${reason}`);
    try { ws.close(); }    catch (_) {}
    try { tcp.destroy(); } catch (_) {}
  }

  function wsSend(buf) {
    if (!dead && ws.readyState === WebSocket.OPEN) ws.send(buf);
  }

  function processTcp() {
    while (true) {
      if (phase === 'srv_version') {
        if (tcpBuf.length < 12) break;
        tcp.write(Buffer.from('RFB 003.008\n'));
        tcpBuf = tcpBuf.slice(12);
        phase  = 'srv_sectypes';

      } else if (phase === 'srv_sectypes') {
        if (tcpBuf.length < 1) break;
        const n = tcpBuf[0];
        if (tcpBuf.length < 1 + n) break;
        const types = [...tcpBuf.slice(1, 1 + n)];
        tcpBuf = tcpBuf.slice(1 + n);
        console.log('[vnc] server security types:', types);
        if (types.includes(2)) {
          tcp.write(Buffer.from([2]));
          phase = 'srv_challenge';
        } else if (types.includes(1)) {
          tcp.write(Buffer.from([1]));
          phase = 'srv_authok';
          sendNoAuthToNoVNC();
        } else {
          cleanup(`no supported security type in [${types}]`); return;
        }

      } else if (phase === 'srv_challenge') {
        if (tcpBuf.length < 16) break;
        const challenge = tcpBuf.slice(0, 16);
        tcpBuf = tcpBuf.slice(16);
        tcp.write(vncDesEncrypt(VNC_PASSWORD, challenge));
        phase = 'srv_authresult';

      } else if (phase === 'srv_authresult') {
        if (tcpBuf.length < 4) break;
        const result = tcpBuf.readUInt32BE(0);
        tcpBuf = tcpBuf.slice(4);
        if (result !== 0) {
          cleanup(`VNC auth failed (result=${result})`); return;
        }
        console.log('[vnc] authenticated');
        phase = 'srv_authok';
        sendNoAuthToNoVNC();

      } else if (phase === 'proxy') {
        if (tcpBuf.length === 0) break;
        wsSend(tcpBuf);
        tcpBuf = Buffer.alloc(0);
        break;
      } else {
        break;
      }
    }
  }

  function sendNoAuthToNoVNC() {
    wsSend(Buffer.from('RFB 003.008\n'));
    wsSend(Buffer.from([1, 1]));
    wsPhase = 'ws_version';
    processWs();
  }

  function processWs() {
    while (true) {
      if (wsPhase === 'ws_version') {
        if (wsBuf.length < 12) break;
        wsBuf   = wsBuf.slice(12);
        wsPhase = 'ws_secselect';

      } else if (wsPhase === 'ws_secselect') {
        if (wsBuf.length < 1) break;
        wsBuf   = wsBuf.slice(1);
        wsPhase = 'ws_secresult';
        wsSend(Buffer.from([0, 0, 0, 0]));

      } else if (wsPhase === 'ws_secresult') {
        if (wsBuf.length < 1) break;
        const clientInit = wsBuf.slice(0, 1);
        wsBuf   = wsBuf.slice(1);
        wsPhase = 'proxy';
        phase   = 'proxy';
        tcp.write(clientInit);
        if (wsBuf.length > 0) { tcp.write(wsBuf); wsBuf = Buffer.alloc(0); }
        if (tcpBuf.length > 0) { wsSend(tcpBuf); tcpBuf = Buffer.alloc(0); }
        break;
      } else {
        break;
      }
    }
  }

  tcp.on('connect', () => console.log('[vnc] TCP :5901 connected'));
  tcp.on('data', (d) => {
    // ⚡ Bolt: Fast path for VNC proxy data, avoiding Buffer.concat
    if (phase === 'proxy' && tcpBuf.length === 0) {
      wsSend(d);
    } else {
      tcpBuf = Buffer.concat([tcpBuf, d]);
      processTcp();
    }
  });
  tcp.on('close', () => cleanup('VNC server closed'));
  tcp.on('error', (e) => cleanup(`TCP error: ${e.message}`));

  ws.on('message', (d) => {
    if (wsPhase === 'proxy') {
      tcp.write(d);
    } else {
      wsBuf = Buffer.concat([wsBuf, Buffer.isBuffer(d) ? d : Buffer.from(d)]);
      processWs();
    }
  });
  ws.on('close', () => cleanup('browser disconnected'));
  ws.on('error', (e) => cleanup(`WS error: ${e.message}`));
});

// WebSocket keepalive ping/pong
const wsKeepalive = setInterval(() => {
  for (const wss of [vncWss, audioInWss, audioOutWss, cameraWss, termWss]) {
    wss.clients.forEach((ws) => {
      if (ws.isAlive === false) return ws.terminate();
      ws.isAlive = false;
      ws.ping();
    });
  }
}, 30000);

// ── Microphone: browser -> PulseAudio virtual source ─────────────────────────
const audioInWss = new WebSocket.Server({ noServer: true });

audioInWss.on('connection', (ws) => {
  console.log('[mic] browser connected');
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  const sinkName = sh(`pactl list sinks short | grep -w ${MIC_SINK}`) ? MIC_SINK : 'auto_null';
  const pacat = spawn('pacat', [
    '--playback',
    `--device=${sinkName}`,
    '--rate=16000',
    '--channels=1',
    '--format=s16le',
    '--latency-msec=10',
    '--process-time-msec=5',
  ]);

  pacat.on('error', (e) => console.error('[mic] pacat error:', e.message));
  pacat.stderr.on('data', (d) => {
    const s = d.toString().trim();
    if (s) console.error('[mic] pacat stderr:', s);
  });

  ws.on('message', (data) => {
    if (!pacat.stdin.destroyed) pacat.stdin.write(data);
  });

  ws.on('close', () => {
    console.log('[mic] browser disconnected');
    pacat.stdin.end();
    pacat.kill();
  });
});

// ── System audio -> browser ──────────────────────────────────────────────────
const audioOutWss = new WebSocket.Server({ noServer: true });

audioOutWss.on('connection', (ws) => {
  console.log('[audio-out] browser connected');
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  const monitorDevice = `${SYS_AUDIO_SINK}.monitor`;
  const pacat = spawn('pacat', [
    '--record',
    `--device=${monitorDevice}`,
    '--rate=44100',
    '--channels=2',
    '--format=s16le',
    '--latency-msec=10',
    '--process-time-msec=5',
  ]);

  pacat.stdout.on('data', (d) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(d);
  });
  pacat.on('error', (e) => console.error('[audio-out] pacat error:', e.message));
  pacat.stderr.on('data', (d) => {
    const s = d.toString().trim();
    if (s) console.error('[audio-out] pacat stderr:', s);
  });

  ws.on('close', () => {
    console.log('[audio-out] browser disconnected');
    pacat.kill();
  });
});

// ── Camera: browser JPEG frames -> /dev/video10 (v4l2loopback) ───────────────
const cameraWss = new WebSocket.Server({ noServer: true });

let ffmpegProc   = null;
let cameraActive = false;
let mjpegClients = new Set();

function startFFmpeg() {
  if (ffmpegProc) return;

  ffmpegProc = spawn('ffmpeg', [
    '-loglevel', 'warning',
    '-f',         'image2pipe',
    '-framerate', '15',
    '-i',         'pipe:0',
    '-vf',        'scale=640:480:force_original_aspect_ratio=decrease,pad=640:480:(ow-iw)/2:(oh-ih)/2',
    '-pix_fmt',   'yuv420p',
    '-f',         'v4l2',
    V4L2_DEV,
  ]);

  ffmpegProc.stderr.on('data', (d) => {
    const s = d.toString().trim();
    if (s) console.error('[cam] ffmpeg:', s);
  });
  ffmpegProc.on('close', (code) => {
    console.log(`[cam] ffmpeg exited (${code})`);
    ffmpegProc = null;
    cameraActive = false;
  });
  ffmpegProc.on('error', (e) => {
    console.error('[cam] ffmpeg spawn error:', e.message);
    ffmpegProc = null;
    cameraActive = false;
  });

  cameraActive = true;
  console.log(`[cam] ffmpeg streaming -> ${V4L2_DEV}`);
}

function stopFFmpeg() {
  if (!ffmpegProc) return;
  ffmpegProc.stdin.end();
  ffmpegProc.kill();
  ffmpegProc   = null;
  cameraActive = false;
  console.log('[cam] ffmpeg stopped');
}

cameraWss.on('connection', (ws) => {
  console.log('[cam] browser connected');
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  startFFmpeg();

  ws.on('message', (data) => {
    if (ffmpegProc && !ffmpegProc.stdin.destroyed) {
      ffmpegProc.stdin.write(data);
    }
    for (const res of mjpegClients) {
      try {
        res.write('--frame\r\nContent-Type: image/jpeg\r\n\r\n');
        res.write(data);
        res.write('\r\n');
      } catch (e) { mjpegClients.delete(res); }
    }
  });

  ws.on('close', () => {
    console.log('[cam] browser disconnected');
    if (cameraWss.clients.size === 0) stopFFmpeg();
  });

  ws.on('error', (e) => console.error('[cam] ws error:', e.message));
});

app.get('/camera-preview', (req, res) => {
  res.setHeader('Content-Type', 'multipart/x-mixed-replace; boundary=frame');
  res.setHeader('Cache-Control', 'no-cache');
  mjpegClients.add(res);
  req.on('close', () => mjpegClients.delete(res));
});

// ── Direct TCP VNC proxy on :5900 (full-colour, 32bpp forced) ────────────────
const VNC_PROXY_PORT = 5900;

function makeTcpVncProxy(clientSock) {
  console.log('[vnc-tcp] client connected');

  const tcp      = net.createConnection(VNC_PORT, VNC_HOST);
  let tcpBuf     = Buffer.alloc(0);
  let clientBuf  = Buffer.alloc(0);
  let phase      = 'srv_version';
  let cPhase     = 'c_version';
  let dead       = false;

  function cleanup(reason) {
    if (dead) return; dead = true;
    console.log(`[vnc-tcp] closed -- ${reason}`);
    try { clientSock.destroy(); } catch (_) {}
    try { tcp.destroy(); }        catch (_) {}
  }

  function toClient(buf) {
    if (!dead) { try { clientSock.write(buf); } catch (e) { cleanup(`write error: ${e.message}`); } }
  }

  function processTcp() {
    while (true) {
      if (phase === 'srv_version') {
        if (tcpBuf.length < 12) break;
        tcp.write(Buffer.from('RFB 003.008\n'));
        tcpBuf = tcpBuf.slice(12); phase = 'srv_sectypes';

      } else if (phase === 'srv_sectypes') {
        if (tcpBuf.length < 1) break;
        const n = tcpBuf[0];
        if (tcpBuf.length < 1 + n) break;
        const types = [...tcpBuf.slice(1, 1 + n)];
        tcpBuf = tcpBuf.slice(1 + n);
        if (types.includes(2)) { tcp.write(Buffer.from([2])); phase = 'srv_challenge'; }
        else if (types.includes(1)) { tcp.write(Buffer.from([1])); phase = 'srv_authok'; sendHandshakeToClient(); }
        else { cleanup(`no supported security type [${types}]`); return; }

      } else if (phase === 'srv_challenge') {
        if (tcpBuf.length < 16) break;
        tcp.write(vncDesEncrypt(VNC_PASSWORD, tcpBuf.slice(0, 16)));
        tcpBuf = tcpBuf.slice(16); phase = 'srv_authresult';

      } else if (phase === 'srv_authresult') {
        if (tcpBuf.length < 4) break;
        const result = tcpBuf.readUInt32BE(0); tcpBuf = tcpBuf.slice(4);
        if (result !== 0) { cleanup(`VNC auth failed (result=${result})`); return; }
        console.log('[vnc-tcp] authenticated');
        phase = 'srv_authok'; sendHandshakeToClient();

      } else if (phase === 'proxy') {
        if (tcpBuf.length === 0) break;
        toClient(tcpBuf); tcpBuf = Buffer.alloc(0); break;
      } else { break; }
    }
  }

  function sendHandshakeToClient() {
    toClient(Buffer.from('RFB 003.008\n'));
    toClient(Buffer.from([1, 1]));
    cPhase = 'c_version';
    processClient();
  }

  function forcePixelFormat(msg) {
    const bpp = msg[4];
    if (bpp >= 24) return msg;
    const out = Buffer.from(msg);
    out[4]  = 32;  out[5]  = 24;  out[6]  = 0;  out[7]  = 1;
    out.writeUInt16BE(255, 8);  out.writeUInt16BE(255, 10);  out.writeUInt16BE(255, 12);
    out[14] = 16; out[15] = 8; out[16] = 0;
    out[17] = out[18] = out[19] = 0;
    console.log(`[vnc-tcp] SetPixelFormat ${bpp}bpp -> forced 32bpp`);
    return out;
  }

  function drainClientProxy() {
    while (clientBuf.length > 0) {
      const t = clientBuf[0];
      if (t === 0) {
        if (clientBuf.length < 20) break;
        tcp.write(forcePixelFormat(clientBuf.slice(0, 20)));
        clientBuf = clientBuf.slice(20);
      } else if (t === 2) {
        if (clientBuf.length < 4) break;
        const len = 4 + 4 * clientBuf.readUInt16BE(2);
        if (clientBuf.length < len) break;
        tcp.write(clientBuf.slice(0, len)); clientBuf = clientBuf.slice(len);
      } else if (t === 3) {
        if (clientBuf.length < 10) break;
        tcp.write(clientBuf.slice(0, 10)); clientBuf = clientBuf.slice(10);
      } else if (t === 4) {
        if (clientBuf.length < 8) break;
        tcp.write(clientBuf.slice(0, 8)); clientBuf = clientBuf.slice(8);
      } else if (t === 5) {
        if (clientBuf.length < 6) break;
        tcp.write(clientBuf.slice(0, 6)); clientBuf = clientBuf.slice(6);
      } else if (t === 6) {
        if (clientBuf.length < 8) break;
        const len = 8 + clientBuf.readUInt32BE(4);
        if (clientBuf.length < len) break;
        tcp.write(clientBuf.slice(0, len)); clientBuf = clientBuf.slice(len);
      } else {
        tcp.write(clientBuf); clientBuf = Buffer.alloc(0); break;
      }
    }
  }

  function processClient() {
    while (true) {
      if (cPhase === 'c_version') {
        if (clientBuf.length < 12) break;
        clientBuf = clientBuf.slice(12); cPhase = 'c_secselect';
      } else if (cPhase === 'c_secselect') {
        if (clientBuf.length < 1) break;
        clientBuf = clientBuf.slice(1); cPhase = 'c_secresult';
        toClient(Buffer.from([0, 0, 0, 0]));
      } else if (cPhase === 'c_secresult') {
        if (clientBuf.length < 1) break;
        tcp.write(clientBuf.slice(0, 1));
        clientBuf = clientBuf.slice(1);
        cPhase = 'proxy'; phase = 'proxy';
        drainClientProxy();
        if (tcpBuf.length > 0) { toClient(tcpBuf); tcpBuf = Buffer.alloc(0); }
        break;
      } else { break; }
    }
  }

  tcp.on('connect', () => console.log('[vnc-tcp] upstream :5901 connected'));
  tcp.on('data',  (d) => {
    // ⚡ Bolt: Fast path for TCP proxy data, avoiding Buffer.concat
    if (phase === 'proxy' && tcpBuf.length === 0) {
      toClient(d);
    } else {
      tcpBuf = Buffer.concat([tcpBuf, d]);
      processTcp();
    }
  });
  tcp.on('close', () => cleanup('upstream closed'));
  tcp.on('error', (e) => cleanup(`upstream error: ${e.message}`));

  clientSock.on('data', (d) => {
    if (cPhase === 'proxy') {
      // ⚡ Bolt: Fast path for TCP proxy client data
      if (clientBuf.length === 0) {
        clientBuf = d;
        drainClientProxy();
      } else {
        clientBuf = Buffer.concat([clientBuf, d]);
        drainClientProxy();
      }
    }
    else { clientBuf = Buffer.concat([clientBuf, d]); processClient(); }
  });
  clientSock.on('close', () => cleanup('client disconnected'));
  clientSock.on('error', (e) => cleanup(`client error: ${e.message}`));
}

net.createServer(makeTcpVncProxy).listen(VNC_PROXY_PORT, '0.0.0.0', () => {
  console.log(`[vnc-tcp] full-colour proxy -> :${VNC_PROXY_PORT}`);
});

// ── Terminal WebSocket (persistent shell via node-pty) ────────────────────────
const termWss = new WebSocket.Server({ noServer: true });

// Keep one persistent shell per session — reattach on reconnect
let persistentPty = null;
let ptyBuffer = '';        // scrollback buffer for reconnects
const PTY_BUFFER_MAX = 50000;

function getOrCreatePty() {
  if (persistentPty && !persistentPty.killed) return persistentPty;

  persistentPty = pty.spawn('/bin/zsh', [], {
    name: 'xterm-256color',
    cols: 120,
    rows: 40,
    cwd: process.env.HOME || '/home/claw',
    env: {
      ...process.env,
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      DISPLAY: ':1',
    },
  });

  persistentPty.killed = false;
  ptyBuffer = '';

  persistentPty.onData((data) => {
    ptyBuffer += data;
    if (ptyBuffer.length > PTY_BUFFER_MAX) {
      ptyBuffer = ptyBuffer.slice(-PTY_BUFFER_MAX);
    }
    // Broadcast to all connected terminal clients
    termWss.clients.forEach((ws) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(data);
    });
  });

  persistentPty.onExit(() => {
    console.log('[term] shell exited — will respawn on next connect');
    persistentPty.killed = true;
    persistentPty = null;
  });

  console.log('[term] spawned persistent shell (pid ' + persistentPty.pid + ')');
  return persistentPty;
}

termWss.on('connection', (ws) => {
  console.log('[term] browser connected');
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  const shell = getOrCreatePty();

  // Send scrollback buffer so reconnecting clients see history
  if (ptyBuffer.length > 0) ws.send(ptyBuffer);

  ws.on('message', (msg) => {
    const str = msg.toString();
    // Handle resize messages: JSON { type: 'resize', cols, rows }
    if (str.startsWith('{')) {
      try {
        const cmd = JSON.parse(str);
        if (cmd.type === 'resize' && cmd.cols && cmd.rows) {
          shell.resize(cmd.cols, cmd.rows);
          return;
        }
      } catch (_) {}
    }
    shell.write(str);
  });

  ws.on('close', () => console.log('[term] browser disconnected'));
  ws.on('error', (e) => console.error('[term] ws error:', e.message));
});

// ── WebSocket routing ────────────────────────────────────────────────────────
const wsRoutes = {
  '/websockify': vncWss,
  '/audio-in':   audioInWss,
  '/audio-out':  audioOutWss,
  '/camera':     cameraWss,
  '/terminal':   termWss,
};

server.on('upgrade', (req, socket, head) => {
  const wss = wsRoutes[req.url];
  if (wss) wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  else     socket.destroy();
});

// ── Start ────────────────────────────────────────────────────────────────────
server.listen(PORT, '0.0.0.0', () => {
  console.log(`claw.vnc  ->  http://0.0.0.0:${PORT}`);
  console.log(`Camera preview:  http://localhost:${PORT}/camera-preview\n`);
});

// ── Cleanup on exit ──────────────────────────────────────────────────────────
function shutdown() {
  clearInterval(wsKeepalive);
  for (const wss of [vncWss, audioInWss, audioOutWss, cameraWss, termWss]) {
    wss.clients.forEach((ws) => ws.close());
  }
  stopFFmpeg();
  server.close();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT',  shutdown);
