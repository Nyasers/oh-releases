/**
 * ui/src/bridge.js — 页面到身体的一条长连。
 *
 * 壳只管宿主集成与 runtime 生命周期：它告诉页面当前 runtimeId（`/runtime`），
 * 之后页面与身体之间只有一条 socket.io 连接。上行是命令 `{cmd, params}`，下行
 * 是事件 `{type, payload}`；事件与主动推送走同一套处理，收到两次也不会出问题。
 *
 * 唯一的例外是 `shell()`：恢复定时检查这类纯宿主操作身体做不了，仍旧走壳的路由。
 */
import { hana } from "@hana/app-sdk/ui";
import { io } from "socket.io-client";
// 命令表与身体共用一份，免得页面与身体对不上命令名／事件名。
import { OPS } from "../../runtime/ops.mjs";

/** 当前的挂载前缀，例如 `_runtime/<runtimeId>`。 */
let prefix = "";
let resolving = null;

async function resolvePrefix() {
  if (prefix) return prefix;
  if (resolving) return resolving;
  resolving = (async () => {
    try {
      const response = await hana.api.fetch("runtime");
      const body = await response.json();
      const id = String(body?.runtimeId ?? "").trim();
      prefix = id ? "_runtime/" + encodeURIComponent(id) : "";
    } catch {
      prefix = "";
    }
    resolving = null;
    return prefix;
  })();
  return resolving;
}

/** 身体重起会换 runtimeId：连接断了就丢掉缓存，下次重新问。 */
export function forgetRuntime() {
  prefix = "";
}

/* ——— 长连 ——— */

const listeners = new Map();
let socket = null;
let connecting = null;
let retryTimer = null;

function dispatch(type, payload) {
  const set = listeners.get(String(type ?? ""));
  if (!set) return;
  for (const handler of set) {
    try {
      handler(payload ?? {});
    } catch {
      // 一个订阅者出错不该影响别人。
    }
  }
}

function reconnectLater() {
  if (retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (listeners.size) void connect();
  }, 3000);
}

/** 把代理前缀折成 socket.io 的连接目标：路径要带上整段代理前缀。 */
function resolveTarget(base) {
  const url = new URL(hana.api.url(base + "/events/stream"));
  const query = {};
  for (const [key, value] of url.searchParams) query[key] = value;
  return {
    uri: url.protocol + "//" + url.host,
    options: {
      // 服务端声明的 path 是 /events/stream，经代理后前面多了整段前缀。
      path: url.pathname + "/",
      query,
      transports: ["websocket"],
      // 重连由我们自己管：身体换了 runtimeId 时 URL 要重算。
      reconnection: false,
      forceNew: true,
      timeout: 6000,
    },
  };
}

async function connect() {
  if (socket?.connected) return true;
  if (connecting) return connecting;
  const task = (async () => {
    const base = await resolvePrefix();
    if (!base) return false;
    const target = resolveTarget(base);
    const client = io(target.uri, target.options);
    const opened = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 6000);
      client.on("connect", () => {
        clearTimeout(timer);
        resolve(true);
      });
      client.on("connect_error", () => {
        clearTimeout(timer);
        resolve(false);
      });
    });
    if (!opened) {
      try {
        client.close();
      } catch {
        // 已经关了。
      }
      return false;
    }
    client.onAny((type, payload) => dispatch(type, payload));
    client.on("disconnect", () => {
      socket = null;
      forgetRuntime();
      reconnectLater();
    });
    socket = client;
    return true;
  })();
  connecting = task;
  task.then(
    () => {
      connecting = null;
    },
    () => {
      connecting = null;
    },
  );
  return task;
}

/**
 * 发一条命令，等它对应的那条事件回来。
 *
 * 没有 ack：服务端成功就推 `emits` 里的事件（没登记 emits 的用命令名），
 * 失败推 `command.failed`。这里只把「等一次事件」包成 Promise。
 *
 * 事件与主动推送同源，所以可能会提前被一条主动推送叫醒；同一条数据到两次
 * 不会出问题，这是整套设计的前提。
 */
export async function request(cmd, params, timeoutMs = 30000) {
  const expect = OPS[String(cmd ?? "")]?.emits ?? String(cmd ?? "");
  if (!(await connect())) throw new Error("连不上身体，稍后重试");
  if (!socket?.connected) throw new Error("连接未就绪");
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanups = [];
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const off of cleanups) off();
      fn(value);
    };
    const timer = setTimeout(() => finish(reject, new Error("命令超时：" + cmd)), timeoutMs);
    cleanups.push(
      once(expect, (payload) => finish(resolve, payload)),
      once("command.failed", (payload) => {
        if (String(payload?.cmd ?? "") !== String(cmd)) return;
        const error = new Error(payload?.error?.message ?? "命令失败");
        error.code = payload?.error?.code ?? "CMD_FAILED";
        error.field = payload?.error?.field ?? null;
        finish(reject, error);
      }),
    );
    socket.emit("cmd", { [String(cmd)]: params ?? {} });
  });
}

/** 挂一个一次性监听；返回注销函数。 */
function once(type, handler) {
  const set = listeners.get(type) ?? new Set();
  set.add(handler);
  listeners.set(type, set);
  return () => {
    set.delete(handler);
    if (set.size === 0) listeners.delete(type);
  };
}

/**
 *
 * 返回 `{ off, ready }`：`ready` 在长连真的建起来之后才变真。
 */
export function onEvent(type, handler) {
  const set = listeners.get(type) ?? new Set();
  set.add(handler);
  listeners.set(type, set);
  return {
    off: () => {
      set.delete(handler);
      if (set.size === 0) listeners.delete(type);
    },
    ready: connect(),
  };
}

/**
 * 走壳：只有身体做不了的事才用（恢复定时检查这类宿主操作）。
 */
export async function shell(path, init) {
  const response = await hana.api.fetch(path, init);
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (!response.ok) {
    const error = new Error(body?.error?.message ?? "请求失败（" + response.status + "）");
    error.code = body?.error?.code ?? "HTTP_" + response.status;
    throw error;
  }
  return body;
}
