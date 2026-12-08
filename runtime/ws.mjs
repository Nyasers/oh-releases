/**
 * runtime/ws.mjs — 够用的 WebSocket 服务端。
 *
 * 只做文本帧：不做分片、不做扩展协商、不做压缩。身体与页面之间的每条消息都是
 * 一条 JSON，用不到那些；少一层状态机就少一处出错的地方。
 *
 * 为什么手写而不引 ws：身体到现在是零运行时依赖（node:http + node:sqlite），
 * 为了一个单向推送引一个库不划算。代价是帧处理要自己保证正确，所以这里只认
 * 最小的一组：text / close / ping / pong。
 */
import crypto from "node:crypto";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** 单帧上限。下载详情那种几百 KB 的 JSON 也够用，再大就是出错了。 */
const MAX_FRAME = 8 * 1024 * 1024;

const OP_CONTINUATION = 0x0;
const OP_TEXT = 0x1;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

export function isWebSocketUpgrade(req) {
  return String(req.headers?.upgrade ?? "").toLowerCase() === "websocket";
}

/**
 * 完成握手，返回 `{ send, close }`。
 *
 * `onText` 收到客户端发来的每条文本消息，`onClose` 在连接消失时调用一次
 * （正常关闭、对端断开、写失败都会走到）。
 */
export function acceptWebSocket(req, socket, head, { onText, onClose } = {}) {
  const key = String(req.headers?.["sec-websocket-key"] ?? "");
  if (!key) {
    socket.destroy();
    return null;
  }

  const accept = crypto.createHash("sha1").update(key + GUID).digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      "Sec-WebSocket-Accept: " +
      accept +
      "\r\n\r\n",
  );
  socket.setNoDelay(true);

  let buffer = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
  let closed = false;
  let finished = false;

  const finish = () => {
    if (finished) return;
    finished = true;
    try {
      onClose?.();
    } catch {
      // 收尾出错不影响连接本身的状态。
    }
  };

  const writeFrame = (opcode, payload) => {
    if (closed || socket.destroyed) return;
    const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
    const len = body.length;
    let header;
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    try {
      socket.write(Buffer.concat([header, body]));
    } catch {
      // 写失败就当对端走了，close 事件会收尾。
    }
  };

  const close = (code = 1000) => {
    if (closed) return;
    closed = true;
    const body = Buffer.alloc(2);
    body.writeUInt16BE(code, 0);
    writeFrame(OP_CLOSE, body);
    try {
      socket.end();
    } catch {
      // 已经断了。
    }
    finish();
  };

  const handleFrame = (fin, opcode, payload) => {
    // 分片消息：这一版不支持，丢掉整条（客户端不会发分片，页面只发小 JSON）。
    if (!fin) return;
    if (opcode === OP_CLOSE) {
      close();
      return;
    }
    if (opcode === OP_PING) {
      writeFrame(OP_PONG, payload);
      return;
    }
    if (opcode === OP_PONG || opcode === OP_CONTINUATION) return;
    if (opcode !== OP_TEXT) return;
    try {
      onText?.(payload.toString("utf8"));
    } catch {
      // 处理方出错不该把连接带走。
    }
  };

  const parse = () => {
    for (;;) {
      if (buffer.length < 2) return;
      const first = buffer[0];
      const second = buffer[1];
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let len = second & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buffer.length < offset + 2) return;
        len = buffer.readUInt16BE(offset);
        offset += 2;
      } else if (len === 127) {
        if (buffer.length < offset + 8) return;
        len = Number(buffer.readBigUInt64BE(offset));
        offset += 8;
      }
      if (len > MAX_FRAME) {
        close(1009);
        return;
      }
      let maskKey = null;
      if (masked) {
        if (buffer.length < offset + 4) return;
        maskKey = buffer.subarray(offset, offset + 4);
        offset += 4;
      }
      if (buffer.length < offset + len) return;
      let payload = buffer.subarray(offset, offset + len);
      if (masked) {
        const unmasked = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i += 1) unmasked[i] = payload[i] ^ maskKey[i & 3];
        payload = unmasked;
      }
      buffer = buffer.subarray(offset + len);
      handleFrame(fin, opcode, payload);
      if (closed) return;
    }
  };

  socket.on("data", (chunk) => {
    if (closed) return;
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    parse();
  });
  socket.on("close", () => {
    closed = true;
    finish();
  });
  socket.on("error", () => {
    closed = true;
    finish();
  });

  parse();

  return {
    send: (text) => writeFrame(OP_TEXT, text),
    ping: () => writeFrame(OP_PING, Buffer.alloc(0)),
    close,
  };
}
