# claw-vnc

A self-hosted, browser-based remote desktop client with **mic relay**, **camera relay**, **clipboard sync**, **terminal**, and **file browser** — all in one web app. Designed for headless VPS/cloud servers running Linux with XFCE.

Works on **iOS Safari**, **Android Chrome**, and all desktop browsers. Add to Home Screen for a native-like PWA experience.

![License](https://img.shields.io/badge/license-MIT-green)

## Features

| Feature | Description |
|---------|-------------|
| **VNC Desktop** | Full remote desktop via noVNC with auto-reconnect and exponential backoff |
| **Terminal** | Persistent shell (survives page refresh) via xterm.js + node-pty |
| **File Browser** | Browse, upload, download, and preview files on the server |
| **Mic Relay** | Stream your browser's microphone to the server as a virtual PulseAudio source — apps like `sox`, Claude Code `/voice`, Discord, etc. hear it as a real mic |
| **System Audio** | Stream the server's desktop audio back to your browser |
| **Camera Relay** | Stream your browser's camera to `/dev/video10` via v4l2loopback — apps see it as a real webcam |
| **Clipboard Sync** | Bidirectional clipboard between browser and VNC desktop |
| **Keyboard Panel** | On-screen keyboard with special keys (Ctrl+C, Super, Alt+F4, etc.) for mobile |
| **D-Pad** | Virtual mouse pad for fullscreen mobile use |
| **PWA** | Installable as a home screen app on iOS/Android |
| **iOS Compatible** | Full support for Safari — AudioWorklet, safe-area insets, touch handling |

## Architecture

```
┌─────────────────────────────────────────────────┐
│  Browser (any device)                           │
│  ┌──────┐ ┌──────┐ ┌──────┐ ┌───┐ ┌───┐ ┌───┐ │
│  │noVNC │ │xterm │ │Files │ │Mic│ │Aud│ │Cam│ │
│  └──┬───┘ └──┬───┘ └──┬───┘ └─┬─┘ └─┬─┘ └─┬─┘ │
└─────┼────────┼────────┼───────┼─────┼─────┼───┘
      │ws      │ws      │http   │ws   │ws   │ws
┌─────┼────────┼────────┼───────┼─────┼─────┼───┐
│  server.js (:8080)                              │
│  ┌──┴───┐ ┌──┴───┐ ┌──┴──┐ ┌─┴──┐ ┌┴──┐ ┌┴──┐ │
│  │VNC   │ │node- │ │REST │ │pac │ │pac│ │ffm│ │
│  │proxy │ │pty   │ │API  │ │-at │ │-at│ │peg│ │
│  └──┬───┘ └──┬───┘ └─────┘ └─┬──┘ └┬──┘ └┬──┘ │
│     │        │                │     │     │    │
│  ┌──┴────┐ ┌─┴──┐    ┌───────┴──┐ ┌┴──┐ ┌┴───┐│
│  │Tiger  │ │zsh │    │PulseAudio│ │PA │ │v4l2││
│  │VNC    │ │    │    │null-sink │ │mon│ │loop││
│  │:5901  │ │    │    │(virtual  │ │   │ │back││
│  └───────┘ └────┘    │ mic)     │ └───┘ └────┘│
└─────────────────────────────────────────────────┘
```

## Quick Start

### Prerequisites

- Ubuntu/Debian server with XFCE desktop
- TigerVNC server running on `:5901`
- Node.js 18+
- PulseAudio
- `pacat` (comes with PulseAudio)
- `ffmpeg` (for camera relay)
- `v4l2loopback` kernel module (for camera relay, optional)

### Install

```bash
git clone https://github.com/vaibhavjnf/claw-vnc.git
cd claw-vnc
npm install
```

### Configure

Edit the constants at the top of `server.js`:

```js
const PORT         = 8080;        // Web UI port
const VNC_HOST     = '127.0.0.1'; // VNC server host
const VNC_PORT     = 5901;        // VNC server port
const VNC_PASSWORD = process.env.VNC_PASSWORD || 'your-vnc-password';
```

Or use environment variables:

```bash
export VNC_PASSWORD=your-vnc-password
```

### Run

```bash
node server.js
```

The app will:
1. Create PulseAudio virtual devices (mic sink + system audio sink)
2. Load v4l2loopback if available
3. Start the web server on port 8080
4. Start the TCP VNC proxy on port 5900

### Access

Open `http://your-server:8080` in a browser.

> **Important:** For mic/camera access, you MUST use HTTPS. Use a reverse proxy (nginx, Caddy) or Tailscale Serve:
>
> ```bash
> tailscale serve --bg --https 8443 http://localhost:8080
> # Access at https://your-machine.tailnet-name.ts.net:8443/
> ```

## Deployment

### Systemd Service

```bash
sudo tee /etc/systemd/system/claw-vnc.service << 'EOF'
[Unit]
Description=claw-vnc web remote desktop
After=network.target

[Service]
Type=simple
User=your-user
WorkingDirectory=/path/to/claw-vnc
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=5
Environment=VNC_PASSWORD=your-vnc-password
Environment=HOME=/home/your-user
Environment=DISPLAY=:1

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl enable --now claw-vnc
```

### Docker

```dockerfile
FROM node:20-slim

RUN apt-get update && apt-get install -y \
    pulseaudio-utils ffmpeg \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package*.json ./
RUN npm ci --production
COPY . .

EXPOSE 8080 5900
CMD ["node", "server.js"]
```

### With Tailscale (recommended for personal use)

```bash
# Serve over HTTPS on your tailnet — no port forwarding needed
tailscale serve --bg --https 8443 http://localhost:8080
```

### With nginx (for public access)

```nginx
server {
    listen 443 ssl;
    server_name vnc.yourdomain.com;

    ssl_certificate /etc/letsencrypt/live/vnc.yourdomain.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/vnc.yourdomain.com/privkey.pem;

    location / {
        proxy_pass http://localhost:8080;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_read_timeout 86400;
    }
}
```

## VNC Server Setup

If you don't have TigerVNC running yet:

```bash
sudo apt install tigervnc-standalone-server tigervnc-xorg-extension xfce4

# Set VNC password
vncpasswd

# Start VNC on display :1
vncserver :1 -geometry 1920x1080 -depth 24
```

## How Mic Relay Works

This is particularly useful for **Claude Code `/voice` mode** or any app that records from the default audio source.

1. Browser captures mic via `getUserMedia` (16kHz mono, low-latency)
2. AudioWorklet encodes to s16le PCM
3. PCM chunks stream over WebSocket to server
4. `pacat` plays audio into a PulseAudio null-sink (`browser_mic`)
5. A virtual source (`browser_mic_source`) mirrors the null-sink's monitor
6. `browser_mic_source` is set as the default recording source
7. Any app that records audio (sox, arecord, Discord, etc.) hears your browser mic

**Latency:** ~25-35ms end-to-end.

## FAQ

### Why not just use a regular VNC client?

claw-vnc adds mic/camera/audio relay, a persistent terminal, and a file browser on top of VNC — features no standard VNC client provides. It also runs in a browser, so you can access your desktop from any device without installing anything.

### Does it work on iPhone/iPad?

Yes. Safari on iOS 15+ is fully supported. Add to Home Screen for a fullscreen PWA experience. Mic, camera, and all other features work over HTTPS.

### Why do I need HTTPS for mic/camera?

Browser security policy (`getUserMedia`) requires a [secure context](https://developer.mozilla.org/en-US/docs/Web/Security/Secure_Contexts). Use Tailscale Serve, nginx with Let's Encrypt, or Caddy for automatic HTTPS.

### Can I use this without a VNC server?

The terminal and file browser work without VNC. The Desktop tab requires a VNC server (TigerVNC, x11vnc, etc.) running on the target display.

### How do I use it with Claude Code /voice?

1. Open claw-vnc in your browser (HTTPS)
2. Click **Mic** button (turns green)
3. In the Terminal tab, run `claude` then `/voice`
4. Speak into your device — audio routes through PulseAudio virtual source to sox

### The VNC desktop shows a grey screen

Your VNC server might not have a desktop environment running. Start one:
```bash
DISPLAY=:1 startxfce4 &
```

### Audio isn't working

Check PulseAudio sinks:
```bash
pactl list sinks short
# Should show: browser_mic and system_audio
pactl info | grep "Default"
# Default Sink: system_audio
# Default Source: browser_mic_source
```

### Camera relay doesn't work

You need the `v4l2loopback` kernel module:
```bash
sudo apt install v4l2loopback-dkms
sudo modprobe v4l2loopback video_nr=10 card_label="Browser Camera" exclusive_caps=1
```

### Can multiple users connect simultaneously?

Yes. VNC, terminal, and audio all support multiple simultaneous connections. The terminal shares a single persistent shell session.

### How do I change the VNC password?

Set the `VNC_PASSWORD` environment variable before starting the server:
```bash
VNC_PASSWORD=new-password node server.js
```

## Ports

| Port | Protocol | Purpose |
|------|----------|---------|
| 8080 | HTTP | Web UI, REST API, WebSocket endpoints |
| 5900 | TCP | VNC proxy (auth-terminating, forces 32bpp) |
| 5901 | TCP | Upstream TigerVNC (not exposed, proxied) |

## WebSocket Endpoints

| Path | Purpose |
|------|---------|
| `/websockify` | VNC proxy (noVNC ↔ TigerVNC) |
| `/terminal` | Persistent shell (xterm.js ↔ node-pty) |
| `/audio-in` | Browser mic → PulseAudio virtual source |
| `/audio-out` | System audio → browser speaker |
| `/camera` | Browser camera → /dev/video10 |

## REST API

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/files?path=` | List directory contents |
| GET | `/api/files/read?path=` | Read file content (text, <2MB) |
| GET | `/api/files/download?path=` | Download file |
| PUT | `/api/files/upload?path=` | Upload file (raw body) |
| DELETE | `/api/files?path=` | Delete file or directory |
| GET | `/health` | Health check |
| GET | `/camera-preview` | MJPEG camera preview stream |

## Tech Stack

- **Server:** Node.js, Express, ws, node-pty, des.js
- **Client:** noVNC, xterm.js, Web Audio API (AudioWorklet), WebSocket
- **Audio:** PulseAudio (pacat, module-null-sink, module-virtual-source)
- **Video:** ffmpeg, v4l2loopback
- **VNC:** TigerVNC, RFB protocol with auth-terminating proxy

## License

MIT
