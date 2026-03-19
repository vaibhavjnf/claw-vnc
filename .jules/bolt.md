## 2024-05-24 - VNC Stream Hot Path Optimization
**Learning:** In Node.js streaming proxies, blindly accumulating incoming stream data with `Buffer.concat` inside `.on('data')` before processing creates immense garbage collection pressure, especially for high-throughput binary data like uncompressed VNC framebuffers.
**Action:** When acting as a dumb proxy pipe (after handshakes complete), check if the internal accumulator buffer is empty and directly write `d` to the destination socket instead of allocating a new merged buffer. If some data is queued, fallback to `Buffer.concat`.
