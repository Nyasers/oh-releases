/**
 * runtime/service.mjs — App 的「身体」进程（local-machine 受管运行时）。
 *
 * 这个进程里装着一份 SQLite、一张连接池、全部下载会话、协议端动作队列，以及
 * 轮询/回填/发群的编排（见 runtime/body.mjs）。壳（bin/app.mjs）不碰数据，只
 * 通过 sdk.runtime.fetch(runtimeId, path) 打到这里。
 *
 * ## 怎么被拉起
 *
 * 壳调 sdk.runtime.start({ entry:"runtime/service.mjs", service:{ port, readyMarker } })。
 * 宿主等 stdout 上出现 readyMarker 才认为服务就绪；之后就绪前 fetch 一律会被拒。
 *
 * ## 参数
 *
 *   argv[2]  端口
 *   argv[3]  就绪标记
 *   argv[4]  数据目录（库文件在 <dataDir>/data.db）
 *
 * ## 接口
 *
 * 全部 JSON，路径即语义。清单见 body.mjs 里 routes 的 key。
 */
import http from "node:http";
import { createBody } from "./body.mjs";
import { createDownloads } from "./downloads.mjs";
import { createMilky } from "./milky.mjs";
import { createPool } from "./pool.mjs";
import { runTask } from "./downloader.mjs";
import { readSettings } from "../src/lib/settings.js";

const port = Number(process.argv[2]) || 46311;
const readyMarker = process.argv[3] ?? "OH_RELEASES_READY";
const dataDir = process.argv[4] ?? process.cwd();

/** 总连接数的默认值与界。 */
const DEFAULT_LIMIT = 8;
const MAX_LIMIT = 1024;

const pool = createPool({ limit: DEFAULT_LIMIT, maxLimit: MAX_LIMIT });
const downloads = createDownloads({ pool, runTask });

/**
 * 协议端动作队列。上游拒绝凭证或连不上时，让身体把入口标记为过期，下次重新问壳。
 * 身体还没建好时这个回调是空的，用一层可换的引用兜住顺序。
 */
let onUpstreamTrouble = null;
const milky = createMilky({ onUpstreamTrouble: (reason) => onUpstreamTrouble?.(reason) });

const body = createBody({ dataDir, downloads, milky });
onUpstreamTrouble = body.markEndpointStale;

/** 池的初值按库里的设置来：服务刚起来时不该先显示默认值再跳一次。 */
try {
  const settings = readSettings(body.store, dataDir);
  if (Number.isInteger(settings.poolLimit)) pool.setLimit(settings.poolLimit);
} catch {
  // 读不出来就用默认值，不影响功能。
}

const json = (res, status, payload) => {
  const text = JSON.stringify(payload);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(text);
};

/** 请求体只有小对象；超过 1 MiB 一定不对，截断保护。 */
const readJson = (req) =>
  new Promise((resolve) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 1024) req.destroy();
    });
    req.on("end", () => {
      if (!raw) return resolve(null);
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve(null);
      }
    });
    req.on("error", () => resolve(null));
  });

import { acceptWebSocket, isWebSocketUpgrade } from "./ws.mjs";
import { resolveOp } from "./ops.mjs";

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const route = url.pathname.replace(/\/+$/, "") || "/";
  const method = String(req.method ?? "GET").toUpperCase();

  // 事件长连：页面直连这里，不再经壳轮询。页面刷新、身体重起都会重连一次。
  if (method === "GET" && route === "/events/stream") {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
    });
    res.write(": connected\n\n");
    const off = body.subscribeEvents((type, payload) => {
      try {
        res.write("data: " + JSON.stringify({ type, payload }) + "\n\n");
      } catch {
        // 写失败说明客户端已经走了，close 会收尾。
      }
    });
    const beat = setInterval(() => {
      try {
        res.write(": ping\n\n");
      } catch {
        // 同上。
      }
    }, 15000);
    if (typeof beat.unref === "function") beat.unref();
    // 听 res 而不是 req：GET 的请求体在请求头读完时就结束了，req 上的 close 会立刻触发。
    res.on("close", () => {
      clearInterval(beat);
      off();
    });
    return;
  }

  const payload = method === "POST" || method === "PUT" || method === "PATCH" ? await readJson(req) : null;
  try {
    const out = await body.dispatch({ method, path: route, query: url.searchParams, body: payload });
    json(res, out.status ?? 200, out.payload ?? { ok: false, error: { code: "BAD_REPLY", message: "没有回包" } });
  } catch (error) {
    json(res, 500, { ok: false, error: { code: "SERVICE_FAILED", message: String(error?.message ?? error) } });
  }
});

/**
 * 事件长连的 WebSocket 入口。
 *
 * 宿主把 `_runtime/<runtimeId>/*` 的升级请求透传到这里，所以页面能一条连接收全部
 * 推送，不必再为每帧发一次 HTTP。上行先留着不用（阶段一只要下行）。
 */
server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const route = url.pathname.replace(/\/+$/, "") || "/";
  if (!isWebSocketUpgrade(req) || route !== "/events/stream") {
    socket.destroy();
    return;
  }

  let off = () => {};
  let beat = null;
  let client = null;

  /**
   * 上行：一条命令，结果按事件推回去。
   *
   * 页面不按 id 等回执：成功走 `emits` 指定的事件（与主动推送同一套处理，
   * 到两次也不会出问题），失败走 `command.failed`。
   */
  const handleMessage = async (text) => {
    let message = null;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    const cmd = String(message.cmd ?? message.op ?? "");
    const params = message.params ?? null;

    const failWith = (code, message) => {
      client?.send(
        JSON.stringify({ type: "command.failed", payload: { cmd, error: { code, message } } }),
      );
    };

    const call = resolveOp(cmd, params);
    if (call.error) {
      failWith(call.error, call.message);
      return;
    }

    try {
      const out = await body.dispatch({
        method: call.method,
        path: call.path,
        query: call.query,
        body: call.body,
      });
      const payload = out?.payload ?? null;
      const status = Number(out?.status) || 200;
      if (status >= 400 || payload?.ok === false) {
        const error = payload?.error ?? { code: "CMD_FAILED", message: "命令失败" };
        failWith(error.code ?? "CMD_FAILED", error.message ?? "命令失败");
        return;
      }
      // 身体各路由的回包自带 ok:true，与事件层重复；剥掉，只留数据。
      const data = payload && typeof payload === "object" ? { ...payload } : {};
      if (data && typeof data === "object") delete data.ok;
      // 事件是主路：页面订阅它更新状态，与主动推送同一套处理。
      if (call.emits) {
        client?.send(
          JSON.stringify({ type: call.emits, payload: { ...call.echo, ...data } }),
        );
      }
      // 带了 id 的老路径仍旧给一份回执，页面迁到纯事件后就能删掉。
      if (message.id !== undefined && message.id !== null) {
        client?.send(JSON.stringify({ id: message.id, ok: true, data }));
      }
    } catch (error) {
      failWith("CMD_FAILED", String(error?.message ?? error));
    }
  };

  client = acceptWebSocket(req, socket, head, {
    onText: (text) => {
      void handleMessage(text);
    },
    onClose: () => {
      if (beat) clearInterval(beat);
      beat = null;
      off();
    },
  });
  if (!client) return;

  off = body.subscribeEvents((type, payload) => {
    client.send(JSON.stringify({ type, payload }));
  });
  // 连上先给一份快照：页面首屏不必再发一串请求。
  try {
    client.send(JSON.stringify({ type: "snapshot", payload: body.snapshot() }));
  } catch {
    // 写失败就当对端已经走了，close 会收尾。
  }
  // 心跳用 WS 的 ping 帧：中间有一层宿主代理，空闲连接被回收时能尽早发现。
  beat = setInterval(() => client.ping(), 15000);
  if (typeof beat.unref === "function") beat.unref();
});

server.listen(port, "127.0.0.1", () => {
  // 宿主在等这一行。格式不敏感，出现这个词就算就绪。
  process.stdout.write(readyMarker + " " + port + "\n");
  void body.boot();
});
// 进程收到终止信号时把它当正常收尾：已经写下的分片进度会留在控制文件里。
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    downloads.shutdown();
    process.exit(0);
  });
}

// 父进程没了（宿主退出、App 卸载）就跟着走：这个进程的身份就是那个 App。
// 不跟的话它会变成一个没有任何人调用、却还在轮询、还在写库的孤儿。
process.on("disconnect", () => {
  downloads.shutdown();
  process.exit(0);
});
