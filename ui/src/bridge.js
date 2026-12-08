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

/** 直连身体：高频只读数据，不经过壳。 */
export function bodyApi(path, init) {
  return request(path, init, { direct: true });
}

export function postJson(path, payload) {
  return api(path, {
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
let source = null;
let connecting = null;
let retryTimer = null;

function dispatch(message) {
  let data = null;
  try {
    data = JSON.parse(message.data);
  } catch {
    return;
  }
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
    const stream = new EventSource(url);
    const opened = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 5000);
      stream.onopen = () => {
        clearTimeout(timer);
        resolve(true);
      };
      stream.onerror = () => {
        clearTimeout(timer);
        resolve(false);
      };
    });
    if (!opened) {
      try {
        stream.close();
      } catch {
        // 已经关了。
      }
      return false;
    }
    stream.onmessage = dispatch;
    stream.onerror = () => {
      try {
        stream.close();
      } catch {
        // 已经关了。
      }
      source = null;
      // 身体换了 runtimeId，或者断网了：下一次重问再连。
      forgetRuntime();
      reconnectLater();
    };
    source = stream;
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
