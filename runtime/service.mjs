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

import { Server as SocketServer } from "socket.io";
import { resolveOp } from "./ops.mjs";

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const route = url.pathname.replace(/\/+$/, "") || "/";
  const method = String(req.method ?? "GET").toUpperCase();

  const payload = method === "POST" || method === "PUT" || method === "PATCH" ? await readJson(req) : null;
  try {
    const out = await body.dispatch({ method, path: route, query: url.searchParams, body: payload });
    json(res, out.status ?? 200, out.payload ?? { ok: false, error: { code: "BAD_REPLY", message: "没有回包" } });
  } catch (error) {
    json(res, 500, { ok: false, error: { code: "SERVICE_FAILED", message: String(error?.message ?? error) } });
  }
});

/**
 * 事件长连：一条连接既收推送也发命令。
 *
 * socket.io 接管握手、心跳与重连；宿主把 `_runtime/<runtimeId>/events/stream`
 * 的请求透传到这个进程，页面不必自己维护这些。
 */
const io = new SocketServer(server, {
  path: "/events/stream",
  serveClient: false,
  // 只走 WS：经代理转发 polling 的多次往返没有意义。
  transports: ["websocket"],
});

io.on("connection", (socket) => {
  const off = body.subscribeEvents((type, payload) => {
    socket.emit(type, payload);
  });

  // 连上先给一份快照：页面首屏不必再发一串请求。
  socket.emit("snapshot", body.snapshot());

  /**
   * 上行：一条命令，结果按事件推回去。
   *
   * 成功走 ops 表里的 `emits`（与主动推送同一套处理，到两次也不会出问题），
   * 失败走 `command.failed`。
   */
  socket.on("cmd", async (message, ack) => {
    const cmd = String(message?.cmd ?? "");
    const params = message?.params ?? null;
    const respond = (reply) => {
      if (typeof ack === "function") ack(reply);
    };
    const failWith = (code, text) => {
      socket.emit("command.failed", { cmd, error: { code, message: text } });
      respond({ ok: false, error: { code, message: text } });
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
      if (call.emits) socket.emit(call.emits, { ...call.echo, ...data });
      // 带了 ack 的调用方顺手给一份回执，页面迁到纯事件后就不需要了。
      respond({ ok: true, data });
    } catch (error) {
      failWith("CMD_FAILED", String(error?.message ?? error));
    }
  });

  socket.on("disconnect", () => {
    off();
  });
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
