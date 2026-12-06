/**
 * src/lib/host-endpoint.js — 问一次协议端在哪、凭什么（壳侧）。
 *
 * 只有壳能问：`app:hanaonebot/call` 是跨 App 服务调用，要宿主授权。身体拿不到这条
 * 通道，所以由壳注册成任务 handler「hanaonebot-endpoint」，身体用一次性的计划把它
 * 叫起来，从计划的 lastResult 取回 { url, token }。
 *
 * 这里留一层十秒缓存：协议端重启会换端口，但同一次编排里连着问十几次没有意义。
 */
export const SERVICE = "app:hanaonebot/call";

/** 入口缓存：url 与 JWT。换端口或重签时清掉即可；短 TTL 让协议端重启能自愈。 */
let cached = null;
let cachedAt = 0;
const TTL_MS = 10_000;

/**
 * 问一次入口。
 *
 * @returns {Promise<{url:string, token:string, uin:string|null}>}
 */
export async function resolveEndpoint(sdk, { force = false } = {}) {
  if (!force && cached && Date.now() - cachedAt < TTL_MS) return cached;
  const reply = await sdk.bus.request(SERVICE, { method: "endpoint" }, { timeout: 10000 }).catch(() => null);
  if (!reply || reply.ok !== true || typeof reply.url !== "string") {
    throw new Error(String(reply?.message ?? reply?.error ?? "协议端没有给出入口"));
  }
  cached = {
    url: reply.url,
    token: String(reply.token ?? ""),
    uin: reply.uin === undefined || reply.uin === null ? null : String(reply.uin),
  };
  cachedAt = Date.now();
  return cached;
}

/** 传输失败时清掉缓存，下回重新问（端口可能变了）。 */
export function resetEndpoint() {
  cached = null;
  cachedAt = 0;
}
