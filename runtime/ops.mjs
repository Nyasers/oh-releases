/**
 * runtime/ops.mjs — 长连上的操作表。
 *
 * 页面与身体之间一条 WebSocket，消息不带 HTTP 的形状：上行是 `{id, op, params}`，
 * 下行是 `{id, ok, data}` 或 `{id, ok, error}`。这张表把 op 映射到身体里已有的
 * 路由，省得为同一个动作写两套入口。
 *
 * 加新动作时先在这里登记：没有登记的 op 一律回 `UNKNOWN_OP`，不会摸到内部路由。
 */

/**
 * @typedef {object} OpSpec
 * @property {"GET"|"POST"|"PUT"|"DELETE"} method
 * @property {string} path 身体的路由模板
 * @property {string[]} [pathKeys] 需要从 params 填进路径的键
 * @property {string[]} [query] 需要从 params 拼成查询串的键
 */

/** @type {Record<string, OpSpec>} */
export const OPS = {
  "state.get": { method: "GET", path: "/state" },
  "settings.get": { method: "GET", path: "/settings" },
  "settings.update": { method: "PUT", path: "/settings" },

  "releases.list": { method: "GET", path: "/releases", query: ["limit", "offset"] },
  "releases.get": { method: "GET", path: "/releases/:tag", pathKeys: ["tag"], query: ["refresh"] },

  "check.run": { method: "POST", path: "/check" },
  "backfill.start": { method: "POST", path: "/backfill" },
  "seen.mark": { method: "POST", path: "/seen" },

  "download.start": { method: "POST", path: "/download" },
  "downloads.list": { method: "GET", path: "/downloads" },
  "downloads.pool": { method: "POST", path: "/downloads/pool" },
  "downloads.action": { method: "POST", path: "/downloads/action" },

  "group.info": { method: "GET", path: "/group", query: ["group", "refresh"] },
  "group.upload": { method: "POST", path: "/group/upload" },
  "group.uploads": { method: "GET", path: "/group/uploads", query: ["tag", "pending"] },
};

/**
 * 把一次 op 调用翻成身体路由的参数。
 *
 * 失败时返回 `{ error, message }`：没登记与参数不够是两回事，页面看到的不该
 * 都是「没有这个操作」。
 */
export function resolveOp(op, params) {
  const spec = OPS[String(op ?? "")];
  if (!spec) return { error: "UNKNOWN_OP", message: "没有这个操作：" + op };
  const input = params && typeof params === "object" ? params : {};
  let path = spec.path;
  for (const key of spec.pathKeys ?? []) {
    const value = input[key];
    if (value === undefined || value === null || value === "") {
      return { error: "MISSING_PARAM", message: op + " 缺参数 " + key };
    }
    path = path.replace(":" + key, encodeURIComponent(String(value)));
  }
  const query = new URLSearchParams();
  for (const key of spec.query ?? []) {
    const value = input[key];
    if (value === undefined || value === null || value === "") continue;
    query.set(key, String(value));
  }
  const writing = spec.method !== "GET";
  return {
    method: spec.method,
    path,
    query,
    body: writing ? (input.body ?? input) : null,
  };
}
