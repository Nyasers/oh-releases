/**
 * src/app.js — oh-releases 的 App 入口（壳）。
 *
 * 壳只做宿主集成：把页面要的路由转给「身体」，管定时计划、通知、卡片状态点，
 * 并把身体报上来的事件分发给宿主。数据、网络、下载、发群都在 runtime/body.mjs。
 *
 * ## 为什么要这么切
 *
 * · 库只有一个写者。壳若也开一份 data.db，页面看到的与真在跑的就是两套状态。
 * · 发到群要先连协议端、下安装包要连镜像，而壳的出站受宿主白名单约束；身体跑
 *   在 local-machine 里，出站不受限，能真的把东西拉下来。
 * · 身体会随 App 重载换进程，宿主资源（定时计划、通知、卡片 chrome）却要长期
 *   存在，所以它们必须留在这里。
 *
 * ## 三条通道
 *
 * · 壳 → 身体：sdk.runtime.fetch(runtimeId, path)，封在 src/lib/body-client.js。
 * · 身体 → 壳：App 任务。壳注册 handler "hana-milky-endpoint"，身体用一次性
 *   schedule 叫它，从计划的 lastResult 取协议端入口（见 runtime/body.mjs）。
 * · 身体 → 壳（事件）：身体把事件写进库，这里每两秒取一次，转成通知、卡片点、
 *   appEvents。落库是为了跨重启不丢。
 *
 * ## 错误一律结构化
 *
 * 路由与工具都不把异常抛给宿主：宿主会把未捕获的异常变成 500 或一条失败的工具
 * 调用，页面拿不到「哪个字段不对」这种信息。这里统一回 { ok:false, error:{...} }。
 */
import { defineApp } from "@hana/app-sdk/server";
import { bodyCall, bodyIdentity } from "./lib/body-client.js";
import { refreshActivity } from "./lib/chrome.js";
import { resolveEndpoint } from "./lib/host-endpoint.js";
import {
  alignScheduleClock,
  ensureSchedule,
  HANDLER_BACKFILL,
  HANDLER_ENDPOINT,
  HANDLER_POLL,
  readLastCheckAt,
  resumeExistingSchedule,
  scheduleSnapshot,
  schedulingHealth,
  sweepEndpointSchedules,
} from "./lib/host-schedule.js";

/** 事件的取件间隔：有进度就密，有事件就中，闲着就疏。 */
const EVENT_POLL_MS = 2000;
const EVENT_PROGRESS_POLL_MS = 300;
const EVENT_IDLE_POLL_MS = 10000;

function messageOf(error) {
  if (!error) return "未知错误";
  if (typeof error === "string") return error;
  return String(error.message ?? error);
}

function codeOf(error, fallback) {
  if (error && typeof error.code === "string" && error.code) return error.code;
  return fallback;
}

/** 路由层的结构化拒绝。 */
function fail(c, status, code, message, field) {
  return c.json(
    { ok: false, error: { code, message, ...(field ? { field } : {}) } },
    status,
  );
}

/** 每个路由都包一层：handler 里抛出的任何异常都变成一条可读的失败响应。 */
function route(handler) {
  return async (c) => {
    try {
      return await handler(c);
    } catch (error) {
      return fail(c, 500, codeOf(error, "ROUTE_FAILED"), messageOf(error));
    }
  };
}

/**
 * 读请求体。
 *
 * 解析失败返回 null，不是「空对象」——空对象会让 PUT /settings 看起来像一次
 * 合法的「全部用默认值」，把用户配置悄悄重置掉。
 */
async function readJson(c) {
  try {
    const body = await c.req.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) return null;
    return body;
  } catch {
    return null;
  }
}

export default defineApp(async (sdk) => {
  const dataDir = sdk.dataDir;

  /**
   * 两个「发了就不等」的宿主调用。
   *
   * sdk.logger.* 与 sdk.appEvents.emit 经过 SDK 的 domain 适配器后都是 Promise：
   * 裸调用留下的 rejection 会变成未处理的拒绝。日志与事件都是观察者，不该让业务
   * 流程跟着断，所以在这里各自吞掉自己的失败。
   */
  const logWarn = (message) => {
    sdk.logger.warn(message).catch(() => {});
  };
  const logInfo = (message) => {
    sdk.logger.info(message).catch(() => {});
  };

  /**
   * 事件通道失败只报一次。
   *
   * appEvents 要 app/events.emit 授权（默认关闭）。没有授权时每次 emit 都拒绝，
   * 页面就收不到任何「入库了一版」的推送，只能靠自己的低频轮询发现变化。这条事实
   * 该在日志里出现一次，而不是每条事件刷一行，也不是彻底静默。
   */
  let eventChannelReported = false;

  const emitEvent = (type, payload) => {
    sdk.appEvents.emit(type, payload).catch((error) => {
      if (eventChannelReported) return;
      eventChannelReported = true;
      logWarn(
        "oh-releases 事件通道不可用（缺 app/events.emit 授权），页面改用低频轮询发现新版本：" +
          messageOf(error),
      );
    });
  };

  /** 调身体。失败统一抛一条能读懂的错误。 */
  const callBody = (route, init) => bodyCall(sdk, dataDir, route, init);

  /** 把身体的应答原样交给页面：形状与状态码都是身体定的。 */
  const relay = async (c, route, init) => {
    const out = await callBody(route, init);
    return c.json(out.payload ?? { ok: false, error: { code: "BAD_BODY_REPLY", message: "身体没有回包" } }, out.status);
  };

  /**
   * 把宿主侧的两项推给身体。
   *
   * 页面直连身体读 state，读不到宿主的任务计划，所以壳定期（以及会改计划的事件之后）
   * 把计划快照与调度体检灌进去，身体的 state / settings 顺手带上。
   */
  async function pushHostInfo() {
    try {
      const out = await callBody("/state").catch(() => null);
      const lastCheckAt = Number(out?.payload?.last_check_at) || null;
      await callBody("/host-info", {
        method: "POST",
        body: {
          schedule: await scheduleSnapshot(sdk),
          scheduling: await schedulingHealth(sdk, { lastCheckAt }),
        },
        timeoutMs: 8000,
      });
    } catch (error) {
      logWarn("宿主信息没推给身体：" + messageOf(error));
    }
  }

  // ------------------------------------------------------------ 通知与状态点

  /**
   * 身体报上来的一条事件。
   *
   * · notify  —— 发一条宿主通知（新版本、自动下载失败之类）
   * · activity —— 未读数变了，重画卡片点
   * · 其余     —— 转给页面的事件通道，页面据此增量刷新
   */
  async function handleEvent(event) {
    const type = String(event.type ?? "");
    const payload = event.payload && typeof event.payload === "object" ? event.payload : {};
    if (type === "notify") {
      try {
        await sdk.notifications.show({
          title: String(payload.title ?? "OH Releases"),
          body: String(payload.body ?? ""),
        });
      } catch (error) {
        logWarn("oh-releases 通知没发出去：" + messageOf(error));
      }
      return;
    }
    if (type === "oh-releases:checked") {
      // 手动检查现在直连身体，壳不知道；收到这条就把计划节拍推后，并刷新宿主信息。
      await alignScheduleClock(sdk);
      void pushHostInfo();
      return;
    }
    if (type === "activity") {
      const unread = Number(payload.unread) || 0;
      await syncActivity(unread);
      // 未读也推给页面：拿到授权后，页面不用再自己守着哨兵轮询。
      emitEvent("oh-releases:activity", { unread });
      return;
    }
    if (type === "oh-releases:backfill" && payload?.state === "completed") {
      // 回填现在也是页面直连身体发起的：结束一次就把计划对齐、宿主信息刷新。
      void (async () => {
        const out = await callBody("/interval").catch(() => null);
        const sec = Number(out?.payload?.intervalSec);
        if (Number.isInteger(sec) && sec > 0) await ensureSchedule(sdk, sec).catch(() => {});
      })();
      void pushHostInfo();
    }
    emitEvent(type, payload);
  }

  /** 按未读数重画卡片点。写不进去只是灯不亮，不该让别的动作跟着失败。 */
  async function syncActivity(unreadCount) {
    try {
      await refreshActivity(sdk, unreadCount);
    } catch (error) {
      logWarn("oh-releases 未读状态点没写上：" + messageOf(error));
    }
  }

  /** 从身体取一次未读数再点灯。 */
  async function syncActivityFromBody() {
    try {
      const out = await callBody("/state");
      const unread = out.payload?.unread?.count;
      await syncActivity(Number(unread) || 0);
    } catch (error) {
      logWarn("oh-releases 未读状态点没写上：" + messageOf(error));
    }
  }

  // ------------------------------------------------------------ 事件取件

  let pumping = false;
  let pumpTimer = null;
  let pumpDelay = EVENT_POLL_MS;
  let pumpTicks = 0;

  async function pumpEvents() {
    if (pumping) return;
    pumping = true;
    try {
      const out = await callBody("/events", { timeoutMs: 8000 });
      const events = Array.isArray(out.payload?.events) ? out.payload.events : [];
      for (const event of events) await handleEvent(event);
      // 下载进度是最密的一路：它来了就把下一拍压到 300 毫秒，进度条才不一格一格跳。
      // 这是壳到身体这段的上限（runtime.fetch 单次不超 30 秒），页面那侧不用再轮询。
      const hasProgress = events.some(
        (event) =>
          event?.type === "oh-releases:download-progress" ||
          (event?.type === "oh-releases:download" && event?.payload?.state === "started"),
      );
      pumpDelay = hasProgress
        ? EVENT_PROGRESS_POLL_MS
        : events.length > 0
          ? EVENT_POLL_MS
          : EVENT_IDLE_POLL_MS;
      // 计划状态不常变，但也得让直连的页面看到：几拍推一次就够。
      pumpTicks += 1;
      if (pumpTicks % 5 === 0) void pushHostInfo();
    } catch {
      // 身体还没起来、或在重载中：下一拍再密一点试。
      pumpDelay = EVENT_POLL_MS;
    } finally {
      pumping = false;
    }
  }

  const schedulePump = () => {
    pumpTimer = setTimeout(() => {
      void pumpEvents().then(schedulePump);
    }, pumpDelay);
    if (typeof pumpTimer.unref === "function") pumpTimer.unref();
  };

  schedulePump();
  // 页面一打开就要看计划状态：装载时先灌一次，之后靠 pump 的节奏补。
  void pushHostInfo();

  // ------------------------------------------------------------ 任务 handler

  await sdk.tasks.registerHandler(HANDLER_POLL, {
    async run() {
      // 手动检查也算一次：距上次成功检查还不到一个间隔，这一轮不必再打上游。
      const state = await callBody("/state").catch(() => null);
      const lastCheckAt = Number(state?.payload?.last_check_at) || null;
      const intervalMs =
        (Number(state?.payload?.settings?.pollIntervalSec) || 21600) * 1000;
      // 留一点余量：定时器本身会抖，卡满一个间隔再判会把每一轮都跳掉。
      const slack = Math.min(60000, intervalMs * 0.05);
      if (lastCheckAt && Date.now() - lastCheckAt < intervalMs - slack) {
        return {
          ok: true,
          skipped: true,
          reason: "checked-recently",
          notModified: true,
          newVersions: [],
          error: null,
          checkedAt: lastCheckAt,
        };
      }
      const out = await callBody("/check", { body: { source: "schedule" }, timeoutMs: 30000 });
      const payload = out.payload ?? {};
      if (out.status >= 400 || payload.ok === false) {
        return {
          ok: false,
          notModified: false,
          newVersions: [],
          error: payload.error?.message ?? "检查失败",
          checkedAt: null,
        };
      }
      return {
        ok: true,
        notModified: payload.notModified ?? false,
        newVersions: payload.newVersions ?? [],
        error: null,
        checkedAt: payload.checkedAt ?? null,
      };
    },
  });

  await sdk.tasks.registerHandler(HANDLER_BACKFILL, {
    async run(context) {
      const input = context && typeof context.input === "object" && context.input ? context.input : {};
      const out = await callBody("/backfill", {
        body: { tag: typeof input.startTag === "string" ? input.startTag : null },
        timeoutMs: 30000,
      });
      return out.payload ?? { ok: false, error: { code: "BODY_FAILED", message: "回填没能开始" } };
    },
  });

  /**
   * 协议端入口。
   *
   * 身体拿不到 bus，所以由这里问一次、把 { url, token } 放进任务结果。身体用一次性
   * 计划叫它，从计划的 lastResult 取走；结果不投递到任何会话（计划的 runAt 用完即删）。
   */
  await sdk.tasks.registerHandler(HANDLER_ENDPOINT, {
    async run() {
      const endpoint = await resolveEndpoint(sdk, { force: true });
      return { url: endpoint.url, token: endpoint.token, uin: endpoint.uin };
    },
  });

  // 上次进程留下的入口计划（身体被中途杀掉时会剩一条）——开机清掉。
  void sweepEndpointSchedules(sdk);
  // 卸载重装会给轮询计划挂上 app_uninstalled，宿主自己不清；开机时把已有的那条唤醒。
  void resumeExistingSchedule(sdk).then((out) => {
    if (out?.resumed) logInfo("oh-releases 轮询计划已从卸载挂起中恢复：" + out.scheduleId);
    else if (out?.error) logWarn("oh-releases 轮询计划没能唤醒：" + out.error);
  });

  // ------------------------------------------------------------ 后端路由

  const routeApp = (app) => {
    app.get(
      "/releases",
      route(async (c) => {
        const limit = c.req.query("limit");
        const offset = c.req.query("offset");
        const search = new URLSearchParams();
        if (limit !== undefined) search.set("limit", String(limit));
        if (offset !== undefined) search.set("offset", String(offset));
        const suffix = search.toString() ? "?" + search.toString() : "";
        return relay(c, "/releases" + suffix);
      }),
    );

    app.get(
      "/releases/:tag",
      route(async (c) => {
        const tag = String(c.req.param("tag") ?? "");
        if (!tag) return fail(c, 400, "TAG_REQUIRED", "缺少 tag");
        const refresh = c.req.query("refresh") === "1" ? "?refresh=1" : "";
        return relay(c, "/releases/" + encodeURIComponent(tag) + refresh);
      }),
    );

    app.post(
      "/backfill",
      route(async (c) => {
        const body = (await readJson(c)) ?? {};
        const startTag = typeof body.tag === "string" && body.tag ? body.tag : null;
        const out = await callBody("/backfill", { body: { tag: startTag }, timeoutMs: 30000 });
        if (out.status >= 400 || out.payload?.ok === false) {
          return fail(
            c,
            502,
            out.payload?.error?.code ?? "BACKFILL_FAILED",
            out.payload?.error?.message ?? "回填没能开始",
          );
        }
        // 用户在这里明确要求回填，顺带把轮询计划对齐到当前设置。
        let schedule = await scheduleSnapshot(sdk);
        try {
          const interval = await readInterval();
          await ensureSchedule(sdk, interval);
          schedule = await scheduleSnapshot(sdk);
        } catch (error) {
          logWarn("oh-releases 轮询计划未就绪：" + messageOf(error));
        }
        return c.json({ ...out.payload, schedule });
      }),
    );

    /** 取一次当前的轮询间隔。身体是设置的唯一来源，这里不另存一份。 */
    async function readInterval() {
      const out = await callBody("/interval");
      const value = Number(out.payload?.intervalSec);
      return Number.isInteger(value) && value > 0 ? value : 21600;
    }

    app.post(
      "/schedule",
      route(async (c) => {
        const body = (await readJson(c)) ?? {};
        let intervalSec;
        if (Number.isInteger(body.pollIntervalSec)) {
          // 校验留在身体里：那套区间只该有一份。
          const checked = await callBody("/interval", { body: { pollIntervalSec: body.pollIntervalSec } });
          if (checked.status >= 400 || checked.payload?.ok === false) {
            return fail(
              c,
              400,
              checked.payload?.error?.code ?? "SETTINGS_INVALID",
              checked.payload?.error?.message ?? "轮询间隔不合法",
              checked.payload?.error?.field,
            );
          }
          intervalSec = checked.payload.intervalSec;
        } else {
          intervalSec = await readInterval();
        }
        return c.json(await ensureSchedule(sdk, intervalSec));
      }),
    );

    /**
     * 把定时检查重新拉起来。
     *
     * 不动间隔，只做两件事：清掉宿主留下的过期挂起标记，一个计划都没有时把它建起来。
     * 设置页那个「恢复定时检查」的按钮走这里：用户的意图是「让它真的跑起来」，而他
     * 不需要知道要去比对哪些字段。回完一并给刷新过的快照与体检结果。
     */
    app.post(
      "/schedule/resume",
      route(async (c) => {
        const result = await ensureSchedule(sdk, await readInterval());
        void pushHostInfo();
        return c.json({
          ...result,
          schedule: await scheduleSnapshot(sdk),
          scheduling: await schedulingHealth(sdk, { lastCheckAt: await readLastCheckAt(sdk, dataDir) }),
        });
      }),
    );

    /**
     * 页面问一次当前身体的 runtimeId。
     *
     * 拿到它之后，页面就直接打宿主的 `_runtime` 挂载，不再经这里中转数据。
     * 身体重起会换 id，页面那边打不通时会重新问。
     */
    app.get(
      "/runtime",
      route(async (c) => {
        const identity = await bodyIdentity(sdk, dataDir);
        return c.json({ ok: true, runtimeId: identity.runtimeId, port: identity.port });
      }),
    );

    app.get(
      "/state",
      route(async (c) => {
        const out = await callBody("/state");        return c.json({
          ...(out.payload ?? {}),
          schedule: await scheduleSnapshot(sdk),
          scheduling: await schedulingHealth(sdk, {
            lastCheckAt: Number(out.payload?.last_check_at) || null,
          }),
        });
      }),
    );

    /**
     * 把「最新一版已读」写下来。
     *
     * 页面只在真的停在最新一版上时调它，所以这里不接受参数：客户端自己指定一个
     * tag 会让「已读」变成可以往回写的动作，翻一页旧版就能把一堆未读清掉。
     */
    app.post(
      "/seen",
      route(async (c) => {
        const out = await callBody("/seen", { body: {} });
        const unread = Number(out.payload?.unread?.count) || 0;
        await syncActivity(unread);
        return c.json({
          ok: true,
          changed: out.payload?.changed ?? false,
          seenTag: out.payload?.seenTag ?? null,
          unread: out.payload?.unread ?? null,
          activity: unread > 0 ? "unread" : null,
          scheduling: await schedulingHealth(sdk, { lastCheckAt: await readLastCheckAt(sdk, dataDir) }),
        });
      }),
    );

    /**
     * 按库里的快照重画一次状态点。
     *
     * 页面在启动、以及看到未读数变化时调。页面重载会把宿主那边的 chrome 描述
     * 带回 manifest 默认，点也跟着没，而库里还存着未读——这一跳就是为了把它们
     * 重新对上。已经对齐时只读一次就返回，不写。
     */
    app.post(
      "/activity",
      route(async (c) => {
        try {
          const out = await callBody("/state");
          const unread = out.payload?.unread ?? null;
          const count = Number(unread?.count) || 0;
          const written = await refreshActivity(sdk, count);
          // views / written 是排查用的读数：点没亮起来时先看有没有活卡视图，
          // 再看写没写出去。页面不拿它做分支。
          return c.json({
            ok: true,
            activity: written.activity,
            views: written.views ?? 0,
            written: written.written ?? 0,
            unread,
          });
        } catch (error) {
          return c.json({
            ok: false,
            activity: null,
            unread: null,
            error: { code: "CHROME_WRITE_FAILED", message: messageOf(error) },
          });
        }
      }),
    );

    app.get(
      "/settings",
      route(async (c) => {
        const out = await callBody("/settings", { timeoutMs: 30000 });
        const payload = out.payload ?? {};
        const schedule = await scheduleSnapshot(sdk);
        return c.json({
          ...payload,
          schedule,
          // 设置视图据此提示「定时轮询还没建起来」：间隔存好了但计划不存在时，
          // 光看 settings 是看不出来的。被挂起的计划也算没在跑。
          scheduleActive:
            schedule !== null &&
            schedule.enabled !== false &&
            !(Array.isArray(schedule.suspension) && schedule.suspension.length > 0),
          // 计划是否存在、是否被暂停、有没有 app/tasks.manage 授权，都在这。
          scheduling: await schedulingHealth(sdk, { lastCheckAt: await readLastCheckAt(sdk, dataDir) }),
        });
      }),
    );

    app.put(
      "/settings",
      route(async (c) => {
        const body = await readJson(c);
        if (!body) {
          return fail(c, 400, "SETTINGS_INVALID", "请求体必须是 JSON 对象", "body");
        }
        const out = await callBody("/settings", { method: "PUT", body });
        if (out.status >= 400 || out.payload?.ok === false) {
          return fail(
            c,
            out.status >= 400 ? out.status : 400,
            out.payload?.error?.code ?? "SETTINGS_INVALID",
            out.payload?.error?.message ?? "设置没能保存",
            out.payload?.error?.field,
          );
        }
        const saved = out.payload?.settings ?? null;
        let schedule = await scheduleSnapshot(sdk);
        // 保存设置是用户明确授权的入口：间隔变了才去动计划。
        if (body.pollIntervalSec !== undefined || body.applySchedule === true) {
          try {
            const interval = Number.isInteger(saved?.pollIntervalSec)
              ? saved.pollIntervalSec
              : await readInterval();
            await ensureSchedule(sdk, interval);
            schedule = await scheduleSnapshot(sdk);
          } catch (error) {
            return c.json({
              ok: true,
              settings: saved,
              schedule,
              scheduling: await schedulingHealth(sdk, { lastCheckAt: await readLastCheckAt(sdk, dataDir) }),
              warning: "设置已保存，但轮询计划未能创建：" + messageOf(error),
            });
          }
        }
        return c.json({
          ok: true,
          settings: saved,
          schedule,
          scheduling: await schedulingHealth(sdk, { lastCheckAt: await readLastCheckAt(sdk, dataDir) }),
          // 保存后页面会用这份响应刷新状态，所以它必须带上可选项：
          // 不带的话页面会把列表置空，看起来像「保存把选项弄丢了」。
          assetChoices: out.payload?.assetChoices ?? null,
        });
      }),
    );

    app.post(
      "/download",
      route(async (c) => {
        const body = (await readJson(c)) ?? {};
        return relay(c, "/download", { body });
      }),
    );

    /**
     * 下载页的主数据。
     *
     * 身体起不来是真实故障，得让页面能说出来，不假装「没有任务」。
     */
    app.get(
      "/downloads",
      route(async (c) => {
        try {
          const out = await callBody("/downloads", { timeoutMs: 15000 });
          return c.json(out.payload);
        } catch (error) {
          return c.json({
            ok: true,
            available: false,
            error: messageOf(error),
            pool: { limit: 8, inUse: 0, waiting: 0 },
            downloads: [],
            totalSpeed: 0,
          });
        }
      }),
    );

    app.post(
      "/downloads/pool",
      route(async (c) => {
        const body = (await readJson(c)) ?? {};
        return relay(c, "/downloads/pool", { body });
      }),
    );

    app.post(
      "/downloads/action",
      route(async (c) => {
        const body = (await readJson(c)) ?? {};
        return relay(c, "/downloads/action", { body });
      }),
    );

    /**
     * 发群这一块的状态：HanaMilky 在不在、QQ 登录没登录、群列表、当前设置。
     *
     * 设置页和版本详情都读它。没装 HanaMilky 时 reachable 为假，页面据此说
     * 「先去装一个」，而不是把一次失败的服务调用当网络错。
     */
    app.get(
      "/group",
      route(async (c) => {
        const search = new URLSearchParams();
        if (c.req.query("refresh") === "1") search.set("refresh", "1");
        const asked = c.req.query("group");
        if (typeof asked === "string" && asked) search.set("group", asked);
        const suffix = search.toString() ? "?" + search.toString() : "";
        return relay(c, "/group" + suffix, { timeoutMs: 30000 });
      }),
    );

    /**
     * 手动传一份（或一个版本的全部勾选项）。
     *
     * 上传本身要几分钟，不能在路由里等：身体起后台任务立刻回，状态进库，页面靠
     * GET /group 与事件通道看进度。
     */
    app.post(
      "/group/upload",
      route(async (c) => {
        const body = (await readJson(c)) ?? {};
        return relay(c, "/group/upload", { body });
      }),
    );

    app.get(
      "/group/uploads",
      route(async (c) => {
        const tag = String(c.req.query("tag") ?? "").trim();
        return relay(c, "/group/uploads" + (tag ? "?tag=" + encodeURIComponent(tag) : ""));
      }),
    );

    app.post(
      "/check",
      route(async (c) => {
        const out = await callBody("/check", { body: { source: "route" }, timeoutMs: 30000 });
        if (out.status >= 400 || out.payload?.ok === false) {
          return fail(
            c,
            502,
            out.payload?.error?.code ?? "POLL_FAILED",
            out.payload?.error?.message ?? "检查失败",
          );
        }
        // 手动检查成功后把计划节拍推后一个间隔：刚查过的数据不该几分钟后又查一遍。
        await alignScheduleClock(sdk);
        return c.json(out.payload);
      }),
    );

    app.post(
      "/race",
      route(async (c) => {
        const body = (await readJson(c)) ?? {};
        return relay(c, "/race", { body, timeoutMs: 30000 });
      }),
    );

    return undefined;
  };

  try {
    await sdk.routes.register(routeApp);
  } catch (error) {
    // 路由没注册上意味着两个页面拿不到数据，这是要让人看见的故障，不是静默降级。
    logWarn("oh-releases 后端路由未注册：" + messageOf(error));
  }

  // ------------------------------------------------------------ 就绪

  logInfo("oh-releases 壳已装载：dataDir=" + dataDir + "（数据与下载在 runtime/ 里）");

  // 卡片页按钮上的未读点是宿主的运行态，App 重载后回到默认；库里还留着未读。
  // 这里重画一次，视图还没起来时它什么也不做，页面启动时会再要一次。
  void syncActivityFromBody();
});
