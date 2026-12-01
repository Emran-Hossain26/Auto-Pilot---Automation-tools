// TaskPilot — মিনিমাল WebSocket ক্লায়েন্ট (RFC 6455, zero-dependency)
// CDP (Chrome DevTools Protocol) এর সাথে কথা বলার জন্য। ws:// (unsecured, localhost) যথেষ্ট।
import net from 'node:net';
import crypto from 'node:crypto';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export function wsConnect(url, { connectTimeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    if (u.protocol !== 'ws:') {
      reject(new Error(`Only ws:// is supported (CDP is localhost): ${url}`));
      return;
    }
    const port = Number(u.port) || 80;
    const socket = net.connect({ host: u.hostname, port });
    socket.setTimeout(connectTimeoutMs, () => socket.destroy(new Error('WebSocket connect timeout')));

    const key = crypto.randomBytes(16).toString('base64');
    let buffer = Buffer.alloc(0);
    let upgraded = false;
    let settled = false;
    const inbox = [];   // সার্ভার থেকে আসা টেক্সট মেসেজ
    const waiters = []; // অপেক্ষমাণ receive() রিজলভার

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
      socket.destroy();
    };

    socket.on('error', fail);

    socket.on('connect', () => {
      socket.write(
        `GET ${u.pathname}${u.search} HTTP/1.1\r\n` +
        `Host: ${u.host}\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${key}\r\n` +
        `Sec-WebSocket-Version: 13\r\n\r\n`
      );
    });

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!upgraded) {
        const idx = buffer.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const head = buffer.slice(0, idx).toString('utf8');
        const statusLine = head.split('\r\n')[0];
        if (!/HTTP\/1\.1 101/i.test(statusLine)) {
          fail(new Error(`WebSocket upgrade failed: ${statusLine}`));
          return;
        }
        const acceptLine = head.split('\r\n').find((l) => /^sec-websocket-accept:/i.test(l));
        const expected = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
        const got = acceptLine ? acceptLine.split(':')[1].trim() : '';
        if (got !== expected) {
          fail(new Error('WebSocket accept key mismatch'));
          return;
        }
        upgraded = true;
        socket.setTimeout(0); // হ্যান্ডশেকের পরে idle-timeout বাতিল (ধীর পেজেও সকেট বাঁচবে)
        buffer = buffer.slice(idx + 4);
        if (!settled) {
          settled = true;
          resolve(api);
        }
      }
      consumeFrames();
    });

    function consumeFrames() {
      for (;;) {
        if (buffer.length < 2) return;
        const b0 = buffer[0];
        const b1 = buffer[1];
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buffer.length < 4) return;
          len = buffer.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buffer.length < 10) return;
          const big = buffer.readBigUInt64BE(2);
          len = Number(big);
          off = 10;
        }
        let maskKey = null;
        if (masked) {
          if (buffer.length < off + 4) return;
          maskKey = buffer.slice(off, off + 4);
          off += 4;
        }
        if (buffer.length < off + len) return;
        const payload = Buffer.from(buffer.slice(off, off + len));
        buffer = buffer.slice(off + len);
        if (masked) {
          for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i % 4];
        }

        if (opcode === 0x1) {
          // টেক্সট ফ্রেম
          const text = payload.toString('utf8');
          const w = waiters.shift();
          if (w) w(text);
          else inbox.push(text);
        } else if (opcode === 0x8) {
          socket.end();
        } else if (opcode === 0x9) {
          // ping → pong (ক্লায়েন্ট ফ্রেম অবশ্যই masked)
          socket.write(buildFrame(0x0a, payload));
        }
        // 0x2 (binary) ও 0xa (pong) এড়িয়ে যাওয়া হয় — CDP-তে লাগে না
      }
    }

    function buildFrame(opcode, payload) {
      const mask = crypto.randomBytes(4);
      const maskedPayload = Buffer.from(payload);
      for (let i = 0; i < maskedPayload.length; i++) maskedPayload[i] ^= mask[i % 4];
      let header;
      const len = maskedPayload.length;
      if (len < 126) {
        header = Buffer.alloc(2);
        header[1] = 0x80 | len;
      } else if (len < 65536) {
        header = Buffer.alloc(4);
        header[1] = 0x80 | 126;
        header.writeUInt16BE(len, 2);
      } else {
        header = Buffer.alloc(10);
        header[1] = 0x80 | 127;
        header.writeBigUInt64BE(BigInt(len), 2);
      }
      header[0] = 0x80 | opcode;
      return Buffer.concat([header, mask, maskedPayload]);
    }

    const api = {
      socket,
      send(text) {
        socket.write(buildFrame(0x1, Buffer.from(text, 'utf8')));
      },
      receive(timeoutMs = 15000) {
        if (inbox.length) return Promise.resolve(inbox.shift());
        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            const i = waiters.indexOf(fn);
            if (i !== -1) waiters.splice(i, 1);
            rej(new Error('WebSocket message receive timeout'));
          }, timeoutMs);
          const fn = (text) => {
            clearTimeout(timer);
            res(text);
          };
          waiters.push(fn);
        });
      },
      close() {
        try {
          socket.write(buildFrame(0x8, Buffer.alloc(0)));
        } catch { /* ignore */ }
        socket.end();
      },
    };
  });
}

// request/response সুবিধা — CDP এর {id, method} কলের জন্য
export async function wsRequest(ws, payload, { timeoutMs = 15000 } = {}) {
  ws.send(JSON.stringify(payload));
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const remain = deadline - Date.now();
    if (remain <= 0) throw new Error(`CDP response timeout: ${payload.method}`);
    const text = await ws.receive(remain);
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      continue; // অন্য ধরনের মেসেজ — পরেরটা দেখি
    }
    if (msg.id === payload.id) return msg;
    // event মেসেজ (id নেই) হলে চালিয়ে যাই
  }
}
