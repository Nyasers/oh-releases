/**
 * ui/src/bridge.js — 页面到身体的一条长连。
 *
 * 壳只管宿主集成与 runtime 生命周期：它告诉页面当前 runtimeId（`/runtime`），
 * 之后页面与身体之间只有一条 WebSocket。上行是 `{id, op, params}`，下行是
 * `{id, ok, data}` 或 `{id, ok, error}`，推送是 `{type, payload}`，不带 HTTP 的形状。
 *
 * 唯一的例外是 `shell()`：恢复定时检查这类纯宿主操作身体做不了，仍旧走壳的路由。
 */
import { hana } from "@hana/app-sdk/ui";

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
const pending = new Map();
let seq = 0;
let source = null;
let connecting = null;
let retryTimer = null;

function dispatch(data) {
  const type = String(data?.type ?? "");
  const set = listeners.get(type);
  if (!set) return;
  for (const handler of set) {
    try {
      handler(data.payload ?? {});
    } catch {
      // 一个订阅者出错不该影响别人。
    }
  }
}

function settle(data) {
  const entry = pending.get(data.id);
  if (!entry) return;
  pending.delete(data.id);
  clearTimeout(entry.timer);
  if (data.ok === false) {
    const error = new Error(data.error?.message ?? "操作失败");
    error.code = data.error?.code ?? "OP_FAILED";
    error.field = data.error?.field ?? null;
    entry.reject(error);
    return;
  }
  entry.resolve(data.data ?? null);
}

function reconnectLater() {
  if (retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (listeners.size || pending.size) void connect();
  }, 3000);
}

async function connect() {
  if (source) return true;
  if (connecting) return connecting;
  const task = (async () => {
    const base = await resolvePrefix();
    if (!base) return false;
    const url = hana.api.url(base + "/events/stream").replace(/^http/i, "ws");
    const socket = new WebSocket(url);
    const opened = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 5000);
      socket.onopen = () => {
        clearTimeout(timer);
        resolve(true);
      };
      socket.onerror = () => {
        clearTimeout(timer);
        resolve(false);
      };
    });
    if (!opened) {
      try {
        socket.close();
      } catch {
        // 已经关了。
      }
      return false;
    }
    socket.onmessage = (event) => {
      let data = null;
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }
      if (data?.type === "ping" || data?.type === "pong") return;
      if (data && data.id !== undefined && data.id !== null) settle(data);
      else dispatch(data);
    };
    socket.onclose = () => {
      source = null;
      // 断线时把等着回包的请求一并结束，免得页面一直转。
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error("连接已断开"));
      }
      pending.clear();
      forgetRuntime();
      reconnectLater();
    };
    socket.onerror = () => {
      // close 会跟着来，收尾放在那里做。
    };
    source = socket;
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
 * 发一条命令，不等回执。
 *
 * 结果按事件推回来（事件名见 `runtime/ops.mjs` 的 `emits`），失败则是一条
 * `command.failed`。页面订阅这些事件更新状态，与主动推送走同一套处理。
 */
export async function command(cmd, params) {
  if (!(await connect())) throw new Error("连不上身体，稍后重试");
  const socket = source;
  if (!socket || socket.readyState !== 1) throw new Error("连接未就绪");
  socket.send(JSON.stringify({ cmd, params: params ?? null }));
}

/**
 * 调一个身体的操作并等回执。
 *
 * `op` 是 `runtime/ops.mjs` 里登记过的名字，`params` 是一个普通对象。这条路径
 * 在页面全量迁到事件之前先留着。
 */
export async function call(op, params) {
  if (!(await connect())) throw new Error("连不上身体，稍后重试");
  const socket = source;
  if (!socket || socket.readyState !== 1) throw new Error("连接未就绪");
  return new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error("操作超时：" + op));
    }, 30000);
    pending.set(id, { resolve, reject, timer });
    try {
      socket.send(JSON.stringify({ id, op, params: params ?? null }));
    } catch (error) {
      clearTimeout(timer);
      pending.delete(id);
      reject(error);
    }
  });
}

/**
 * 订阅一条后端事件。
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
 *
 * 这条路径会先把 runtimeId 清掉，保证后面再建长连时重新问一次。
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
