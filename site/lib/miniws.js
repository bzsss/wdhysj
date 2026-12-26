// miniws.js — 最小 WebSocket 客户端（零依赖，仅 Node 内置模块）
// 支持：文本帧收发、二进制帧接收、掩码、分片、ping/pong、close
const net = require("net");
const tls = require("tls");
const crypto = require("crypto");
const { EventEmitter } = require("events");

class MiniWS extends EventEmitter {
  constructor(url, opts = {}) {
    super();
    const u = new URL(url);
    this.secure = u.protocol === "wss:";
    this.host = u.hostname;
    this.port = u.port || (this.secure ? 443 : 80);
    this.path = u.pathname + (u.search || "");
    this.opts = opts;
    this.maxFrameBytes = Math.max(1024, Number(opts.maxFrameBytes) || 8 * 1024 * 1024);
    this.sock = null;
    this.buf = Buffer.alloc(0);
    this._frag = null;
    this._fragOpcode = null;
    this.closed = false;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const key = crypto.randomBytes(16).toString("base64");
      const expect = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      const lines = [
        `GET ${this.path} HTTP/1.1`,
        `Host: ${this.host}:${this.port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${key}`,
        "Sec-WebSocket-Version: 13",
      ];
      for (const [k, v] of Object.entries(this.opts.headers || {})) lines.push(`${k}: ${v}`);
      const req = Buffer.from(lines.join("\r\n") + "\r\n\r\n", "utf8");

      const onConnect = () => {
        this.sock.write(req);
        let handshake = Buffer.alloc(0);
        const onData = (chunk) => {
          handshake = Buffer.concat([handshake, chunk]);
          const idx = handshake.indexOf("\r\n\r\n");
          if (idx < 0) return;
          this.sock.removeListener("data", onData);
          const head = handshake.slice(0, idx).toString("utf8");
          const statusLine = head.split("\r\n", 1)[0] || "";
          if (!/^HTTP\/1\.[01] 101(?:\s|$)/.test(statusLine)) {
            const error = new Error("ws handshake failed: " + head.split("\r\n")[0]);
            this.sock.destroy();
            reject(error);
            return;
          }
          const accept = head.match(/(?:^|\r\n)Sec-WebSocket-Accept:\s*([^\r\n]+)/i)?.[1]?.trim();
          if (accept !== expect) {
            this.sock.destroy();
            reject(new Error("ws accept key mismatch"));
            return;
          }
          this.buf = handshake.slice(idx + 4);
          this.sock.on("data", (c) => this._onData(c));
          // The server may send its first WebSocket frame in the same TCP
          // packet as the HTTP upgrade response; process that buffered tail.
          if (this.buf.length) this._onData(Buffer.alloc(0));
          resolve(this);
        };
        this.sock.on("data", onData);
      };
      const attach = () => {
        this.sock.on("error", (e) => { if (!this.closed) { this.emit("error", e); reject(e); } });
        this.sock.on("close", () => { this.closed = true; this.emit("close"); });
      };
      const proxyUrl = this.opts.proxy || process.env.GARDEN_WS_PROXY || "";
      if (proxyUrl) {
        // 经 HTTP CONNECT 代理隧道连接（服务器环境直连外网被拦时用本地 forwarder）
        let pu;
        try { pu = new URL(proxyUrl); } catch { reject(new Error("GARDEN_WS_PROXY 格式错误")); return; }
        const target = `${this.host}:${this.port}`;
        const raw = net.connect(Number(pu.port) || 80, pu.hostname, () => {
          let head = `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n`;
          if (pu.username) head += "Proxy-Authorization: Basic " +
            Buffer.from(decodeURIComponent(pu.username) + ":" + decodeURIComponent(pu.password)).toString("base64") + "\r\n";
          raw.write(head + "\r\n");
        });
        let buf = Buffer.alloc(0);
        const onProxyData = (chunk) => {
          buf = Buffer.concat([buf, chunk]);
          const idx = buf.indexOf("\r\n\r\n");
          if (idx < 0) return;
          raw.removeListener("data", onProxyData);
          const status = buf.slice(0, idx).toString("utf8").split("\r\n", 1)[0] || "";
          if (!/^HTTP\/1\.[01] 200(?:\s|$)/.test(status)) {
            raw.destroy();
            reject(new Error("proxy CONNECT failed: " + status));
            return;
          }
          const rest = buf.slice(idx + 4);
          if (rest.length) raw.unshift(rest);
          if (this.secure) {
            this.sock = tls.connect({
              socket: raw,
              servername: this.host,
              rejectUnauthorized: this.opts.rejectUnauthorized !== false,
            }, onConnect);
          } else {
            this.sock = raw;
            onConnect();
          }
          attach();
        };
        raw.on("data", onProxyData);
        raw.on("error", (e) => { if (!this.sock) reject(e); });
        return;
      }
      if (this.secure) {
        this.sock = tls.connect({
          host: this.host,
          port: this.port,
          servername: this.host,
          rejectUnauthorized: this.opts.rejectUnauthorized !== false,
        }, onConnect);
      } else {
        this.sock = net.connect(this.port, this.host, onConnect);
      }
      attach();
    });
  }

  _onData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    // 循环解帧
    for (;;) {
      const f = this._parseFrame();
      if (!f) break;
      if (f.opcode === -1) continue;
      if (f.opcode === 0x8) { this.closed = true; try { this.sock.end(); } catch {} this.emit("close"); break; }
      if (f.opcode === 0x9) { this._sendFrame(0xA, f.payload); continue; } // ping→pong
      if (f.opcode === 0xA) continue;
      this.emit("message", f.payload, f.opcode === 0x2);
    }
  }

  _parseFrame() {
    const b = this.buf;
    if (b.length < 2) return null;
    const fin = (b[0] & 0x80) !== 0;
    let opcode = b[0] & 0x0f;
    const masked = (b[1] & 0x80) !== 0;
    let len = b[1] & 0x7f;
    let off = 2;
    if (len === 126) { if (b.length < 4) return null; len = b.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (b.length < 10) return null; len = Number(b.readBigUInt64BE(2)); off = 10; }
    if (!Number.isSafeInteger(len) || len < 0 || len > this.maxFrameBytes) {
      const error = new Error(`websocket frame exceeds ${this.maxFrameBytes} bytes`);
      this.closed = true;
      try { this.sock?.destroy(error); } catch {}
      return null;
    }
    let mask = null;
    if (masked) { if (b.length < off + 4) return null; mask = b.slice(off, off + 4); off += 4; }
    if (b.length < off + len) return null;
    let payload = b.slice(off, off + len);
    if (mask) {
      const u = Buffer.alloc(len);
      for (let i = 0; i < len; i++) u[i] = payload[i] ^ mask[i % 4];
      payload = u;
    }
    this.buf = b.slice(off + len);
    if (!fin) {
      if (opcode !== 0) {
        if (this._frag !== null) {
          const error = new Error("unexpected nested websocket fragment");
          this.closed = true;
          try { this.sock?.destroy(error); } catch {}
          return null;
        }
        this._fragOpcode = opcode;
      } else if (this._frag === null) {
        const error = new Error("websocket continuation without a start frame");
        this.closed = true;
        try { this.sock?.destroy(error); } catch {}
        return null;
      }
      if ((this._frag?.length || 0) + payload.length > this.maxFrameBytes) {
        const error = new Error(`websocket message exceeds ${this.maxFrameBytes} bytes`);
        this.closed = true;
        try { this.sock?.destroy(error); } catch {}
        return null;
      }
      this._frag = Buffer.concat([this._frag || Buffer.alloc(0), payload]);
      return { opcode: -1, payload: Buffer.alloc(0) };
    }
    if (opcode === 0 && this._frag !== null) {
      if (this._frag.length + payload.length > this.maxFrameBytes) {
        const error = new Error(`websocket message exceeds ${this.maxFrameBytes} bytes`);
        this.closed = true;
        try { this.sock?.destroy(error); } catch {}
        return null;
      }
      payload = Buffer.concat([this._frag, payload]);
      opcode = this._fragOpcode ?? opcode;
      this._frag = null;
      this._fragOpcode = null;
    }
    return { opcode, payload };
  }

  _sendFrame(opcode, payload) {
    const mask = crypto.randomBytes(4);
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2); header[1] = 0x80 | len;
    } else if (len < 65536) {
      header = Buffer.alloc(4); header[1] = 0x80 | 126; header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10); header[1] = 0x80 | 127; header.writeBigUInt64BE(BigInt(len), 2);
    }
    header[0] = 0x80 | opcode;
    const masked = Buffer.alloc(len);
    for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i % 4];
    this.sock.write(Buffer.concat([header, mask, masked]));
  }

  send(textOrBuf) {
    const payload = Buffer.isBuffer(textOrBuf) ? textOrBuf : Buffer.from(textOrBuf, "utf8");
    this._sendFrame(0x1, payload); // 0x1 = text 帧（mo 协议走文本）
  }

  close() {
    this.closed = true;
    try { this._sendFrame(0x8, Buffer.alloc(0)); this.sock.end(); } catch {}
  }
}

module.exports = { MiniWS };
