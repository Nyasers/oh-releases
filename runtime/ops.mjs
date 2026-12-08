/**
 * runtime/ops.mjs — 长连上的命令表。
 *
 * 页面发的每条消息都是一个命令 `{cmd, params}`；结果不按 id 配对，而是按事件
 * 推回去：`emits` 指定成功时用哪个事件名，失败一律 `command.failed`。页面收到
 * 事件就更新本地状态，与主动推送（snapshot 与各种变更事件）走同一套处理，
 * 所以同一条事件到两次也不会出问题。
 *
 * 加新动作时先在这里登记：没登记的 cmd 一律回 `command.failed`。
 */

/**
 * @typedef {object} OpSpec
 * @property {"GET"|"POST"|"PUT"|"DELETE"} method
 * @property {string} path 身体的路由模板
 * @property {string[]} [pathKeys] 需要从 params 填进路径的键
 * @property {string[]} [query] 需要从 params 拼成查询串的键
 * @property {string} [emits] 成功后推的事件名；不写就只靠身体自己发的事件
 */

/** @type {Record<string, OpSpec>} */
export const OPS = {
  "state.get": { method: "GET", path: "/state", emits: "state" },
  "settings.get": { method: "GET", path: "/settings", emits: "settings" },
  "settings.update": { method: "PUT", path: "/settings", emits: "settings" },

  "releases.page": { method: "GET", path: "/releases", query: ["limit", "offset"], emits: "releases.page" },
  "releases.get": {
    method: "GET",
    path: "/releases/:tag",
    pathKeys: ["tag"],
    query: ["refresh"],
    emits: "releases.detail",
  },

  "check.run": { method: "POST", path: "/check" },
  "backfill.start": { method: "POST", path: "/backfill" },
  "seen.mark": { method: "POST", path: "/seen" },

  "download.start": { method: "POST", path: "/download" },
  "downloads.list": { method: "GET", path: "/downloads", emits: "downloads" },
  "downloads.pool": { method: "POST", path: "/downloads/pool" },
  "downloads.action": { method: "POST", path: "/downloads/action" },

  "group.info": { method: "GET", path: "/group", query: ["group", "refresh"], emits: "group.info" },
  "group.upload": { method: "POST", path: "/group/upload" },
  "group.uploads": { method: "GET", path: "/group/uploads", query: ["tag", "pending"], emits: "group.uploads" },
};

/**
 * 把一条命令翻成身体路由的参数。
 *
 * 失败时返回 `{ error, message }`：没登记与参数不够是两回事，页面看到的不该
 * 都是「没有这个命令」。
 */
export function resolveOp(cmd, params) {
  const spec = OPS[String(cmd ?? "")];
  if (!spec) return { error: "UNKNOWN_CMD", message: "没有这个命令：" + cmd };
  const input = params && typeof params === "object" ? params : {};
  let path = spec.path;
  for (const key of spec.pathKeys ?? []) {
    const value = input[key];
    if (value === undefined || value === null || value === "") {
      return { error: "MISSING_PARAM", message: cmd + " 缺参数 " + key };
    }
    path = path.replace(":" + key, encodeURIComponent(String(value)));
  }
  const query = new URLSearchParams();
  const echo = {};
  for (const key of spec.query ?? []) {
    const value = input[key];
    if (value === undefined || value === null || value === "") continue;
    query.set(key, String(value));
    echo[key] = value;
  }
  const writing = spec.method !== "GET";
  return {
    method: spec.method,
    path,
    query,
    echo,
    body: writing ? (input.body ?? input) : null,
    emits: spec.emits ?? null,
  };
}
