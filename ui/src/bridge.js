/**
 * ui/src/bridge.js — 页面到身体的两条路。
 *
 * 壳只管宿主集成与 runtime 生命周期：它告诉页面当前 runtimeId（`/runtime`），
 * 高频数据与长连由页面自己打到宿主的 `_runtime` 挂载上。这条挂载与页面同源、
 * 自带 surface 凭据，也支持长连接，所以进度不必再经壳中转。
 *
 * 会动宿主资源的动作（定时计划、通知、卡片点）仍旧走壳：那些只有 App 主进程
 * 能碰，页面直连身体反而会把它们丢掉。
 */
import { hana } from "@hana/app-sdk/ui";

/** 当前的挂载前缀，例如 `_runtime/<runtimeId>`。空串表示退回壳的路由。 */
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

/** 身体重起会换 runtimeId：这一条打不通就丢掉缓存，下次重新问。 */
export function forgetRuntime() {
  prefix = "";
}

function join(prefixValue, path) {
  const tail = String(path ?? "").replace(/^\/+/, "");
  return prefixValue ? prefixValue + "/" + tail : tail;
}

async function request(path, init, { direct }) {
  const base = direct ? await resolvePrefix() : "";
  const response = await hana.api.fetch(join(base, path), init);
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (!response.ok) {
    // 404 / 401 多半是身体换了 runtimeId：下一次调用重新问一遍。
    if (direct && (response.status === 401 || response.status === 404)) forgetRuntime();
    const code = body?.error?.code ?? "HTTP_" + response.status;
    const message = body?.error?.message ?? "请求失败（" + response.status + "）";
    const error = new Error(message);
    error.code = code;
    error.status = response.status;
    error.field = body?.error?.field ?? null;
    throw error;
  }
  return body;
}

/** 走壳：需要宿主资源或需要壳合并过的视图。 */
export function api(path, init) {
  return request(path, init, { direct: false });
}

/** 直连身体：高频只读数据，不经过壳。连接在时走同一条长连，不在时退回 HTTP。 */
export async function bodyApi(path, init) {
  if (await connect()) {
    try {
      return await overStream(path, init);
    } catch (error) {
      // 业务错误直接抛；只有传输层面的失败才值得换条路重试。
      if (error?.status) throw error;
    }
  }
  return request(path, init, { direct: true });
}

/** 在同一条长连上发一次请求，按 id 等回包。 */
function overStream(path, init) {
  const socket = source;
  if (!socket || socket.readyState !== 1) return Promise.reject(new Error("连接未就绪"));
  return new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error("请求超时"));
    }, 30000);
    pending.set(id, { resolve, reject, timer });
    let body = null;
    if (typeof init?.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = null;
      }
    }
    try {
      socket.send(
        JSON.stringify({
          id,
          method: String(init?.method ?? "GET").toUpperCase(),
          path,
          body,
        }),
      );
    } catch (error) {
      clearTimeout(timer);
      pending.delete(id);
      reject(error);
    }
  });
}

export function postJson(path, payload) {
  return api(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload ?? {}),
  });
}

/** 直连身体的写操作（起下载、改连接池、发群）：不需要宿主资源，走同一条长连。 */
export function bodyPostJson(path, payload) {
  return bodyApi(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload ?? {}),
  });
}

/** 长连地址（SSE），直连身体。拿不到 runtimeId 时返回 null，调用方回落到轮询。 */
export async function bodyStreamUrl(path) {
  const base = await resolvePrefix();
  if (!base) return null;
  try {
    return hana.api.url(join(base, path));
  } catch {
    return null;
  }
}

/* ——— 事件长连 ——— */

const listeners = new Map();
const pending = new Map();
let seq = 0;
let source = null;
let connecting = null;
let retryTimer = null;

/** 同一个连接上两种消息：带 id 的是请求回包，其余是推送。 */
function handleMessage(data) {
  if (data && data.id !== undefined && data.id !== null) {
    const entry = pending.get(data.id);
    if (!entry) return;
    pending.delete(data.id);
    clearTimeout(entry.timer);
    const status = Number(data.status) || 0;
    const payload = data.payload ?? null;
    if (status >= 400 || payload?.ok === false) {
      const error = new Error(payload?.error?.message ?? "请求失败（" + status + "）");
      error.code = payload?.error?.code ?? "HTTP_" + status;
      error.status = status;
      error.field = payload?.error?.field ?? null;
      entry.reject(error);
      return;
    }
    entry.resolve(payload);
    return;
  }
  dispatch(data);
}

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

function reconnectLater() {
  if (retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (listeners.size) void connect();
  }, 3000);
}

async function connect() {
  if (source) return true;
  if (connecting) return connecting;
  const task = (async () => {
    const url = await bodyStreamUrl("events/stream");
    if (!url) return false;
    const socket = new WebSocket(url.replace(/^http/i, "ws"));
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
      // 心跳帧不需要往下发。
      if (data?.type === "ping" || data?.type === "pong") return;
      handleMessage(data);
    };
    socket.onclose = () => {
      source = null;
      // 断线时把等着回包的请求一并结束，免得页面一直转。
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error("连接已断开"));
      }
      pending.clear();
      // 身体换了 runtimeId，或者断网了：下一次重问再连。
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
 * 订阅一条后端事件。
 *
 * 返回 `{ off, ready }`：`ready` 在长连真的建起来之后才变真，调用方据此决定
 * 还要不要保留壳的广播通道作为回落。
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
