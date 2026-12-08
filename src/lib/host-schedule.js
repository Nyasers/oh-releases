// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers

/**
 * src/lib/host-schedule.js — 定时轮询的宿主侧（只活在壳里）。
 *
 * 为什么不能放进身体：定时计划是宿主资源，只有 App 主进程能登记。身体每次重载
 * 都会换进程，计划却要长期存在，所以这份逻辑必须留在壳里。
 *
 * ## 为什么不在装载时自动建计划
 *
 * 宿主文档明确要求不要在 apply 里自动登记定时计划。apply 里建的话，App 每次重载
 * 都会新登记一条，重启一次多一条。所以只在用户明确授权的入口（保存设置、手动
 * 回填）里先 listSchedules 再决定是新建还是改间隔。
 */
import { bodyCall } from "./body-client.js";
export const HANDLER_POLL = "poll";
export const HANDLER_BACKFILL = "backfill";
/** 身体问协议端入口用的 handler。一次性计划，用完即删。 */
export const HANDLER_ENDPOINT = "hana-milky-endpoint";

const SCHEDULE_LABEL = "OH Releases 轮询";

const nowMs = () => Date.now();

function messageOf(error) {
  if (!error) return "未知错误";
  if (typeof error === "string") return error;
  return String(error.message ?? error);
}

function codeOf(error, fallback) {
  if (error && typeof error.code === "string" && error.code) return error.code;
  return fallback;
}

/** 计划上被宿主打上的暂停标记。空数组表示没被挂起。 */
export function suspensionReasons(schedule) {
  const raw = schedule && typeof schedule === "object" ? schedule.suspension : null;
  if (!raw || typeof raw !== "object") return [];
  return Object.keys(raw).filter((key) => raw[key] === true);
}

/**
 * 清掉宿主留下的 app_uninstalled 挂起标记。
 *
 * 卸载重装（开发期很常见）会让宿主给这个 App 名下的计划打上 app_uninstalled。
 * 重新加载时宿主会清 app_disabled / crash_restart / stopped / permission_revoked，
 * 唯独不清这一种：它只认 App 主动调 resumeSchedule 时做的那次 owner 校验。不清的
 * 结果是计划存在、enabled 为真、nextRunAt 也算得出来，但调度器每次都跳过它。
 *
 * 只清这一个理由。其余理由是宿主按当前状态实时打上去的，硬清等于把真实故障盖掉。
 */
async function clearStaleSuspension(sdk, schedule) {
  if (!suspensionReasons(schedule).includes("app_uninstalled")) return false;
  if (schedule.enabled === false) return false;
  await sdk.tasks.resumeSchedule(schedule.scheduleId);
  return true;
}

/**
 * 让轮询计划与当前设置一致。
 *
 * 先 listSchedules：已经有一条由本 App 登记的轮询计划就改它的间隔并清掉过期的
 * 挂起标记，没有才新建。只在用户明确授权的入口调用，绝不在 apply 里调用。
 */
export async function ensureSchedule(sdk, intervalSec) {
  const safeSec = Number.isInteger(intervalSec) && intervalSec > 0 ? intervalSec : 21600;
  const intervalMs = safeSec * 1000;
  const schedules = await sdk.tasks.listSchedules();
  const existing = (schedules || []).find(
    (item) => item && item.handlerKey === HANDLER_POLL && item.scope === "app",
  );
  if (existing) {
    // updateSchedule 不动 enabled 与 suspension，两件事互不覆盖；先改间隔只是
    // 为了让接下来算出的 nextRunAt 已经是新间隔。
    const updated =
      existing.intervalMs === intervalMs
        ? existing
        : await sdk.tasks.updateSchedule(existing.scheduleId, { intervalMs });
    const resumed = await clearStaleSuspension(sdk, updated);
    return { ok: true, created: false, resumed, scheduleId: updated.scheduleId, intervalMs };
  }
  const created = await sdk.tasks.schedule({
    handlerKey: HANDLER_POLL,
    scope: "app",
    label: SCHEDULE_LABEL,
    intervalMs,
  });
  return { ok: true, created: true, scheduleId: created.scheduleId, intervalMs };
}

/**
 * 装载时把被宿主挂起的轮询计划唤醒。
 *
 * 卸载重装会给计划打上 app_uninstalled，宿主自己不清这一种（它只认 App 主动调
 * resumeSchedule 时做的那次 owner 校验）。不唤醒的话计划看着在、enabled 也为真，
 * 但调度器每次都跳过，重启一次就少一条腿。
 *
 * 只唤醒已有的计划，不新建：装载时建计划会让每次重载多登记一条。
 */
export async function resumeExistingSchedule(sdk, { attempts = 4, delayMs = 2000 } = {}) {
  let last = { resumed: false, reason: "unknown" };
  for (let i = 0; i < attempts; i += 1) {
    last = await resumeOnce(sdk);
    // 成功了，或者本来就没东西可恢复，就不再试。
    if (last.resumed || last.reason === "no-schedule" || last.reason === "not-suspended") return last;
    if (i < attempts - 1) await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return last;
}

/**
 * 试一次。装载早期宿主还没把本 App 登记成 task owner，那会儿 resume 会回
 * “owner is unavailable”，所以外面要重试。
 */
async function resumeOnce(sdk) {
  try {
    const schedules = await sdk.tasks.listSchedules();
    const own = (schedules || []).find((item) => item && item.handlerKey === HANDLER_POLL && item.scope === "app");
    if (!own) return { resumed: false, reason: "no-schedule" };
    if (!suspensionReasons(own).includes("app_uninstalled")) return { resumed: false, reason: "not-suspended" };
    await sdk.tasks.resumeSchedule(own.scheduleId);
    return { resumed: true, scheduleId: own.scheduleId };
  } catch (error) {
    return { resumed: false, error: String((error && error.message) || error) };
  }
}

/** 当前轮询计划的可读快照，给 /state 与 /settings 用。 */
export async function scheduleSnapshot(sdk) {
  try {
    const schedules = await sdk.tasks.listSchedules();
    const own = (schedules || []).find(
      (item) => item && item.handlerKey === HANDLER_POLL && item.scope === "app",
    );
    if (!own) return null;
    return {
      scheduleId: own.scheduleId,
      intervalMs: own.intervalMs,
      enabled: own.enabled,
      nextRunAt: own.nextRunAt ?? null,
      lastRunAt: own.lastRunAt ?? null,
      lastError: own.lastError ?? null,
      runCount: own.runCount ?? 0,
      suspension: suspensionReasons(own),
    };
  } catch (error) {
    return { error: messageOf(error) };
  }
}

/** 身体的最近一次成功检查是否晚于计划上次运行：晚于就说明那条失败记录已经过期。 */
function checkedAfter(checkedAt, lastRunAt) {
  return Number.isFinite(checkedAt) && Number.isFinite(lastRunAt) && checkedAt > lastRunAt;
}

/**
 * 身体记的「最近一次成功检查」时刻。
 *
 * 手动「检查」与定时触发走同一个 pollOnce，成功都会推进它；宿主只把失败记在
 * 计划上。拿它跟计划的 lastRunAt 比，才知道那条失败是不是已经被一次成功的检查覆盖。
 */
export async function readLastCheckAt(sdk, dataDir) {
  try {
    const out = await bodyCall(sdk, dataDir, "/state", { timeoutMs: 8000 });
    const at = Number(out.payload?.last_check_at);
    return Number.isFinite(at) && at > 0 ? at : null;
  } catch {
    return null;
  }
}

/**
 * 把计划的下一次运行推到「这次检查 + 一个间隔」。
 *
 * 宿主只按自己的节拍跑，不知道手动检查也查了一次；不推的话，刚手动刷新完
 * 过几分钟到点又查一遍。手动与定时是同一件事，节拍就该从最后一次检查起算。
 */
export async function alignScheduleClock(sdk) {
  try {
    const schedules = await sdk.tasks.listSchedules();
    const own = (schedules || []).find(
      (item) => item && item.handlerKey === HANDLER_POLL && item.scope === "app",
    );
    if (!own || own.enabled === false) return null;
    const intervalMs = Number(own.intervalMs);
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) return null;
    return await sdk.tasks.updateSchedule(own.scheduleId, { runAt: nowMs() + intervalMs });
  } catch {
    // 推不动只是节拍不准，不该让检查本身失败。
    return null;
  }
}

/**
 * 定时轮询到底能不能跑。
 *
 * 宿主把「这个 App 的计划能不能触发」绑在 app/tasks.manage 授权上（按授权实时
 * 开关）。没有这个授权时，间隔存得进去、计划也可能建得出来，但到点不会触发
 * ——用户会以为 App 坏了。所以页面要能说出这件事。
 *
 * enabled 与 suspension 是两套独立的开关：enabled 是用户意图，suspension 是宿主
 * 按当前状态（卸载、崩溃、权限被收）打上的。两个都是空的时候调度器才跑。
 */
export async function schedulingHealth(sdk, { lastCheckAt: checkedAt = null } = {}) {
  let schedules;
  try {
    schedules = await sdk.tasks.listSchedules();
  } catch (error) {
    return {
      available: false,
      reason: "missing-permission",
      code: codeOf(error, "TASKS_UNAVAILABLE"),
      message: messageOf(error),
    };
  }
  const own = (schedules || []).find(
    (item) => item && item.handlerKey === HANDLER_POLL && item.scope === "app",
  );
  if (!own) {
    return { available: false, reason: "no-schedule", code: null, message: null };
  }
  if (own.enabled === false) {
    return { available: false, reason: "paused", code: null, message: null };
  }
  const suspended = suspensionReasons(own);
  if (suspended.length > 0) {
    return {
      available: false,
      reason: "suspended",
      code: null,
      suspension: suspended,
      message: suspended.join("、"),
    };
  }
  if (own.lastError && !checkedAfter(checkedAt, own.lastRunAt)) {
    return { available: false, reason: "last-run-failed", code: null, message: own.lastError };
  }
  // 到点该跑却没跑的第二个证据：nextRunAt 已经过了整整一个周期，而 runCount 还是 0。
  // 刚装载、计时器尚未支棱起来的头一个周期不该被抱怨，所以留出一个周期的宽限。
  const overdueByMs = typeof own.nextRunAt === "number" ? nowMs() - own.nextRunAt : null;
  if (
    typeof own.nextRunAt === "number" &&
    own.intervalMs &&
    overdueByMs > own.intervalMs &&
    (own.runCount ?? 0) === 0
  ) {
    return { available: false, reason: "never-ran", code: null, overdueByMs, message: null };
  }
  return { available: true, reason: "ok", code: null, message: null };
}

/**
 * 清掉上次进程留下的入口计划。
 *
 * 身体问入口时建的是一次性计划，用完立刻删；但身体可能在等待中途被杀（App 重载），
 * 那样会留下一条 inert 的计划。装载时扫一遍清掉，别让宿主的计划列表越攒越脏。
 */
export async function sweepEndpointSchedules(sdk) {
  try {
    const schedules = await sdk.tasks.listSchedules();
    for (const item of schedules || []) {
      if (item && item.handlerKey === HANDLER_ENDPOINT) {
        await sdk.tasks.unschedule(item.scheduleId).catch(() => {});
      }
    }
  } catch {
    // 列不出来就算了：这些计划本来就是一次性的，留着也无害。
  }
}
