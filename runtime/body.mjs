/**
 * runtime/body.mjs — App 的「身体」：库、轮询、下载编排、发群、对外事件。
 *
 * 壳（bin/app.mjs）只做宿主集成：路由代理、卡片、定时计划、通知、任务 handler。
 * 数据、网络、下载、协议端动作都在这里，跑在 local-machine 受管运行时里。
 *
 * ## 为什么这么切
 *
 * · 库只有一个写者。浏览器与协议端都要读状态，两个进程同开一份 SQLite 就是
 *   两份写锁、两套缓存，迟早会出现「页面看到的和真在跑的不是一回事」。
 * · App 主进程只能给出站请求走宿主白名单，而镜像源是用户随手加的；这里
 *   （local-machine，无文件系统隔离、出站不受白名单约束）才是能真的下东西的地方。
 *
 * ## 与壳的两条通道
 *
 * · 壳 → 身体：sdk.runtime.fetch(runtimeId, path) 打到 runtime/service.mjs 的 HTTP。
 * · 身体 → 壳：App 任务。壳注册 handler "hana-milky-endpoint"，这里用一次性的
 *   schedule 把它叫起来，从计划的 lastResult 拿协议端入口。create 不派发 handler
 *   （实测：任务停在 running 且 handler 从不被调用），所以这里用 schedule。
 *
 * ## 事件
 *
 * 入库、下载、发群、通知都写进 events 表，壳按拍取走。落库是为了跨重启：身体
 * 重载时「新版本已入库」这件事不该悄悄消失。
 */
import { connectAppRuntime } from "@hana/app-sdk";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { runBackfill } from "../src/lib/backfill.js";
import {
  BUILTIN_SOURCES,
  raceCandidates,
  safeFileName,
  SCRATCH_DIR,
  SOURCE_CDN,
  SOURCE_GITHUB,
} from "../src/lib/download.js";
import { createGroupPusher, sweepStaleUploads } from "../src/lib/group-push.js";
import { listFolders, listGroups, probeService } from "../src/lib/group.js";
import { createJobs, downloadKey } from "../src/lib/jobs.js";
import { ensureAssets, notificationFor, pollOnce, readAssetsKnown } from "../src/lib/poll.js";
import {
  DEFAULT_INTERVAL_SEC,
  INTERVAL_PRESETS,
  MAX_INTERVAL_SEC,
  MAX_MIRRORS,
  MIN_INTERVAL_SEC,
  STATE_SETTINGS,
  defaultDownloadDir,
  groupUploadEnabled,
  readSettings,
  resolveDownloadDir,
  validateSettings,
  writeSettings,
} from "../src/lib/settings.js";
import { openStore, STATE_LAST_CHECK_AT, STATE_LAST_ETAG } from "../src/lib/store.js";
import { markSeenToLatest, unreadSnapshot } from "../src/lib/unread.js";
import {
  describeAsset,
  isVersionTag,
  makeClient,
  parseAtom,
  releaseUrl,
  REPO_NAME,
  REPO_OWNER,
} from "../src/lib/upstream.js";

/** 壳注册的协议端入口 handler。改它就是改两边约定的名字。 */
const ENDPOINT_HANDLER = "hana-milky-endpoint";

/** 协议端入口的复用时长：换端口或重签凭证才会变，十分钟够保守。 */
const ENDPOINT_TTL_MS = 10 * 60 * 1000;

/** 拉入口失败后多久不再重试：连着失败时别把宿主任务列表刷满。 */
const ENDPOINT_FAILURE_TTL_MS = 15000;

/** 等一次入口最长多久。宿主调度器的拍子大约一秒一拍。 */
const ENDPOINT_WAIT_MS = 8000;

/**
 * 官方 CDN 的首个字节最多等多久。
 *
 * 到点还没有任何字节就取消、换下一条：卡住的源实际上永远不会给数据。只判
 * 「有没有动静」，不判速度：弱网下慢但一直在动的不该被打断。
 */
const CDN_STALL_MS = 20000;

const RETRYABLE_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
  "ENOTFOUND",
  "DOWNLOAD_INTERRUPTED",
  "DOWNLOAD_FAILED",
]);

/** 自动下载的尝试次数（含首次）。 */
const AUTO_DOWNLOAD_ATTEMPTS = 4;

const PENDING_KEY = "auto_download_pending";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function messageOf(error) {
  if (!error) return "未知错误";
  if (typeof error === "string") return error;
  return String(error.message ?? error);
}

function codeOf(error, fallback) {
  if (error && typeof error.code === "string" && error.code) return error.code;
  return fallback;
}

function isRetryableFailure(result) {
  if (!result) return true;
  const code = typeof result.code === "string" ? result.code : null;
  // 不可重试的硬失败。
  if (code === "SHA256_MISMATCH" || code === "ASSET_NOT_FOUND" || code === "RANGE_UNAVAILABLE") {
    return false;
  }
  if (code && RETRYABLE_CODES.has(code)) return true;
  const message = messageOf(result.error ?? result.message ?? "");
  // 落盘类错误（磁盘满、无权限、路径非法）重试没用。
  if (/ENOSPC|EACCES|EPERM|EROFS|EISDIR|ENOTDIR/.test(message)) return false;
  if (/磁盘|不可写|无权限|路径/.test(message)) return false;
  // 剩下的当网络类处理：无从归类的失败重试一次比直接放弃好。
  return true;
}

/** 源 id → 人话。mirror:0 这类按序号说。 */
function labelOfSource(id) {
  if (id === SOURCE_CDN) return "官方 CDN";
  if (id === SOURCE_GITHUB) return "GitHub";
  const match = /^mirror:(\d+)$/.exec(String(id ?? ""));
  return match ? "镜像 " + (Number(match[1]) + 1) : "下载源";
}

/**
 * 竞速结果缓存多久：同一组源十分钟内不再重测。
 *
 * 取样开销不大但没必要每次都做：候选集合（官方两条 + 用户加的镜像）不变时，
 * 十分钟里的相对快慢不会翻盘。
 */
const RACE_CACHE_TTL_MS = 10 * 60 * 1000;

/**
 * @param {object} options
 * @param {string} options.dataDir
 * @param {{ status: Function, enqueue: Function, pause: Function, resume: Function,
 *           cancel: Function, setLimit: Function, race: Function }} options.downloads
 * @param {{ start: Function, job: Function }} options.milky
 */
export function createBody({ dataDir, downloads, milky }) {
  const store = openStore(dataDir);
  const jobs = createJobs();
  const client = makeClient((url, init) => {
    const { timeoutMs = 20000, ...rest } = init ?? {};
    return fetch(url, { ...rest, signal: AbortSignal.timeout(Number(timeoutMs) || 20000) });
  });

  const logWarn = (message) => {
    process.stdout.write("[warn] " + message + "\n");
  };
  const logInfo = (message) => {
    process.stdout.write("[info] " + message + "\n");
  };

  /** 写一条对外事件。壳按拍取走，通知与卡片都由它驱动。 */
  /** 长连订阅者：页面直连 /events/stream 时挂在这里。 */
  const streamClients = new Set();

  const publish = (type, payload) => {
    try {
      store.appendEvent(type, payload);
    } catch (error) {
      logWarn("事件没写进库：" + messageOf(error));
    }
    // 库是给「壳重启后补历史」用的，长连客户端要的是此刻这一条。
    for (const client of streamClients) {
      try {
        client(type, payload);
      } catch {
        // 一个客户端挂了不该影响别人。
      }
    }
  };

  const currentSettings = () => readSettings(store, dataDir);
  const downloadsDir = () => resolveDownloadDir(dataDir, currentSettings().downloadDir);

  // ------------------------------------------------------------ 协议端入口

  let appRuntime = null;
  let runtimeFailure = null;

  /** 与宿主 IPC 的连接。失败一次就记住原因，不每回都重试一遍。 */
  function runtimeTasks() {
    if (appRuntime) return appRuntime.tasks;
    if (runtimeFailure) throw runtimeFailure;
    try {
      appRuntime = connectAppRuntime();
      return appRuntime.tasks;
    } catch (error) {
      runtimeFailure = error;
      throw error;
    }
  }

  /** 缓存下来的入口。stale 时重拉。 */
  let endpoint = null;
  let endpointAt = 0;
  let endpointStale = true;
  let endpointError = null;
  let endpointErrorAt = 0;

  /**
   * 叫一次壳里的 handler 拿入口。
   *
   * 用一次性计划（runAt 在下一秒），从 lastResult 取结果：实测 create({handlerKey})
   * 只会造出一条永远 running 的任务，handler 一次都不会被叫起来；而计划派发确实
   * 会叫 handler。计划用完立刻删掉，不留在宿主的计划列表里。
   */
  async function askShellForEndpoint() {
    const tasks = runtimeTasks();
    const created = await tasks.schedule({
      handlerKey: ENDPOINT_HANDLER,
      scope: "app",
      label: "HanaMilky 入口",
      payload: {},
      runAt: Date.now() + 50,
    });
    const scheduleId = created?.scheduleId ?? null;
    if (!scheduleId) throw new Error("宿主没有给出计划 id");
    try {
      const deadline = Date.now() + ENDPOINT_WAIT_MS;
      for (;;) {
        const record = await tasks.getSchedule(scheduleId);
        if (record?.lastError) throw new Error(String(record.lastError));
        const result = record?.lastResult;
        if (result && typeof result.url === "string" && result.url) {
          return { url: result.url, token: String(result.token ?? "") };
        }
        if (Date.now() > deadline) throw new Error("等协议端入口超时");
        await sleep(80);
      }
    } finally {
      try {
        await tasks.unschedule(scheduleId);
      } catch {
        // 删不掉只是留一条无害的一次性计划。
      }
    }
  }

  async function endpointValue({ force = false } = {}) {
    if (!force && endpoint && !endpointStale && Date.now() - endpointAt < ENDPOINT_TTL_MS) return endpoint;
    if (!force && endpointError && Date.now() - endpointErrorAt < ENDPOINT_FAILURE_TTL_MS) throw endpointError;
    try {
      const value = await askShellForEndpoint();
      endpoint = value;
      endpointAt = Date.now();
      endpointStale = false;
      endpointError = null;
      return value;
    } catch (error) {
      endpointError = error;
      endpointErrorAt = Date.now();
      endpointStale = true;
      throw error;
    }
  }

  /** 上游拒绝凭证或连不上：下次重新问一次入口。 */
  const markEndpointStale = (reason) => {
    endpointStale = true;
    logWarn("协议端入口失效（" + reason + "），下次重新问");
  };

  /**
   * 给 src/lib/group.js 用的宿主外观。
   *
   * 它只用到两件事：bus.request({method:"endpoint"}) 拿入口，和 runtime.fetch 转发
   * Milky 动作。这里把后者映射成本进程里的队列调用——身体里的「运行时」就是自己。
   */
  const bodySdk = {
    dataDir,
    bus: {
      async request(_service, payload) {
        if (!payload || payload.method !== "endpoint") {
          return { ok: false, error: "unknown_method" };
        }
        try {
          const value = await endpointValue();
          return { ok: true, url: value.url, token: value.token };
        } catch (error) {
          return { ok: false, error: "endpoint_unavailable", message: messageOf(error) };
        }
      },
    },
    runtime: {
      async fetch(_runtimeId, route, init) {
        const target = String(route ?? "");
        if (target.startsWith("/milky/call")) {
          let body = {};
          try {
            body = JSON.parse(init?.body ?? "{}");
          } catch {
            return { json: async () => ({ ok: false, error: "bad_body" }) };
          }
          const started = milky.start(body);
          return { json: async () => started };
        }
        if (target.startsWith("/milky/job")) {
          const id = new URL(target, "http://127.0.0.1").searchParams.get("id") ?? "";
          const result = await milky.job(id);
          return { json: async () => result };
        }
        return { json: async () => ({ ok: false, error: "not_found" }) };
      },
    },
  };

  // ------------------------------------------------------------ 上游与入库

  /** 回填的起点：库里最新的一条；库空时向 atom 要第一个版本 tag。 */
  async function resolveStartTag() {
    if (store.countVersions() > 0) {
      const newest = store.listVersions({ limit: 1, offset: 0 }).items[0];
      if (newest && newest.tag) return { ok: true, tag: newest.tag, from: "store" };
    }
    const response = await client.fetchAtom(null);
    if (!response?.ok) {
      return {
        ok: false,
        code: "ATOM_FETCH_FAILED",
        message: "取 atom 失败：" + (response?.error ?? "HTTP " + response?.status),
      };
    }
    const parsed = parseAtom(response.text ?? "");
    for (const entry of parsed.entries) {
      if (entry && isVersionTag(entry.tag)) {
        return { ok: true, tag: entry.tag, from: "atom", etag: response.etag ?? null };
      }
    }
    return { ok: false, code: "NO_VERSION_TAG", message: "atom 里没有版本 tag" };
  }

  // ------------------------------------------------------------ 回填

  /**
   * 起一次回填。
   *
   * 已经在跑就不重复起——手动触发与轮询在同一时刻到达时，第二次调用拿到的是
   * 同一份工作，不会对同一条链并发写库。
   */
  async function startBackfillJob({ startTag, source }) {
    let tag = startTag;
    if (!tag) {
      const resolved = await resolveStartTag();
      if (!resolved.ok) return { ok: false, code: resolved.code, message: resolved.message };
      tag = resolved.tag;
    }

    const begun = jobs.beginBackfill(tag, source);
    if (!begun.started) {
      return {
        ok: true,
        started: false,
        jobId: begun.job.id,
        startTag: begun.job.startTag,
        message: "回填已经在跑，复用当前这一份",
      };
    }
    const job = begun.job;

    void (async () => {
      try {
        const summary = await runBackfill({
          store,
          client,
          startTag: tag,
          onProgress: (progress) => {
            jobs.progressBackfill(progress);
            // 每入库一版就推一次事件，页面不用轮询就能一条条长出来。
            // 只推 stored（「又一条进了库」）：链上有一半是缓存命中与 404 探测。
            if (progress?.action === "stored") {
              publish("oh-releases:backfill", {
                state: "progress",
                jobId: job.id,
                tag: progress.tag ?? null,
                stored: progress.stored ?? null,
                step: progress.step ?? null,
              });
            }
          },
        });
        jobs.finishBackfill(null, summary);
        publish("oh-releases:backfill", {
          state: "completed",
          jobId: job.id,
          steps: summary?.steps ?? null,
          stored: summary?.stored ?? null,
        });
        // 回填结束，库里多了东西：顶栏读数与设置页的附选项都跟着变。
        publish("state", stateSnapshot());
      } catch (error) {
        jobs.finishBackfill(error, null);
        publish("oh-releases:backfill", {
          state: "failed",
          jobId: job.id,
          error: messageOf(error),
        });
      }
    })();

    return { ok: true, started: true, jobId: job.id, startTag: tag };
  }

  // ------------------------------------------------------------ 下载

  /**
   * 按后缀列表挑出这个版本要自动下载的附件。
   *
   * 后缀决定这个文件是什么、能不能装，版本号只是同一种东西的不同变体，所以勾
   * "exe" 就是「以后每个版本的 Windows 安装包」。一份都匹配不上就返回空表，
   * 绝不回退到「随便挑一个当前平台的」。
   */
  function pickSelectedAssets(assets, selectedSuffixes) {
    const wanted = new Set(Array.isArray(selectedSuffixes) ? selectedSuffixes : []);
    if (wanted.size === 0) return [];
    return (assets || []).filter((asset) => {
      if (!asset || typeof asset.name !== "string" || !asset.name) return false;
      const described = describeAsset(asset.name, asset.size);
      if (!described.downloadable) return false;
      return wanted.has(described.suffix);
    });
  }

  /**
   * 全局进度同步器。
   *
   * 一次快照就给出所有任务的进度，所以只该有一个轮询循环，不该每个任务各开一个
   * 定时器。这个循环只在有任务在等的时候跑，没任务就停。
   */
  const watchers = new Map();

  /**
   * 下载进度事件。
   *
   * 页面靠它把进度条动起来，而不是每 600 毫秒拉一次全量快照。一次下载每秒可能
   * 回调十几次，直接推会把事件通道打满，所以按「百分比变了」且不久于 200 毫秒
   * 才发一帧，页面只处理真的动了的那几次。
   */
  const lastProgress = new Map();
  function publishDownloadProgress(key, item) {
    const now = Date.now();
    const total = Number(item?.total) || 0;
    const done = Number(item?.done) || 0;
    const percent = total > 0 ? Math.floor((done / total) * 100) : null;
    const prev = lastProgress.get(key);
    if (prev) {
      if (now - prev.at < 200) return;
      if (percent !== null && percent === prev.percent && now - prev.at < 1000) return;
    }
    lastProgress.set(key, { at: now, percent });
    // 带上连接池与总速度：任务页要这些东西，不然每一帧都得回头拉一份快照。
    let live = null;
    try {
      live = downloads.status();
    } catch {
      live = null;
    }
    const totalSpeed = (live?.downloads ?? []).reduce((sum, row) => sum + (Number(row.speed) || 0), 0);
    publish("oh-releases:download-progress", {
      key,
      done,
      total,
      percent,
      speed: Number(item?.speed) || 0,
      connections: Number(item?.connections) || 0,
      pool: live?.pool ?? null,
      totalSpeed,
    });
  }
  let syncTimer = null;
  let syncing = false;

  function stopSyncIfIdle() {
    if (watchers.size === 0 && syncTimer) {
      clearInterval(syncTimer);
      syncTimer = null;
    }
  }

  function ensureSync() {
    if (syncTimer) return;
    syncTimer = setInterval(() => {
      if (syncing || watchers.size === 0) return;
      syncing = true;
      try {
        const snapshot = downloads.status();
        for (const item of snapshot.downloads ?? []) {
          const waiting = watchers.get(item.key);
          if (!waiting) continue;
          waiting.onUpdate(item);
          if (item.state === "completed" || item.state === "failed" || item.state === "canceled") {
            watchers.delete(item.key);
            waiting.resolve(item);
          }
        }
      } catch {
        // 快照读不出来时下一拍再看，不把任务判死。
      } finally {
        syncing = false;
        stopSyncIfIdle();
      }
    }, 400);
    if (typeof syncTimer.unref === "function") syncTimer.unref();
  }

  /** 等一个任务走到终态。进度通过 onUpdate 转写给任务账簿。 */
  function waitForTerminal(key) {
    ensureSync();
    return new Promise((resolve) => {
      watchers.set(key, {
        resolve,
        onUpdate: (item) => {
          jobs.progressDownload(key, {
            kind: "progress",
            done: item.done,
            total: item.total ?? undefined,
            speed: item.speed ?? undefined,
            mode: "parallel",
          });
          publishDownloadProgress(key, item);
        },
      });
    });
  }

  /**
   * 决定这一份文件从哪下。
   *
   * 候选是官方 CDN、GitHub，以及用户加的镜像。竞速给出顺序，下载按序尝试。
   * CDN 上没有这个版本时它会 404，样本拉不回来，自然排到后面。
   */
  const raceCache = new Map();

  async function raceSources({ candidates }) {
    const key = candidates.map((item) => item.id).join(">");
    const cached = raceCache.get(key);
    if (cached && Date.now() - cached.at < RACE_CACHE_TTL_MS) {
      const order = (cached.order ?? [])
        .map((id) => candidates.find((item) => item.id === id))
        .filter(Boolean);
      if (order.length === candidates.length) return { order, ok: true, cached: true };
    }

    let measured;
    try {
      const result = await downloads.race(candidates.map((item) => ({ id: item.id, url: item.url })));
      const results = Array.isArray(result?.results) ? result.results : [];
      measured = candidates.map((candidate) => {
        const hit = results.find((item) => item.id === candidate.id);
        return { ...candidate, ...(hit ?? { ok: false, error: "没有结果" }) };
      });
    } catch (error) {
      measured = candidates.map((candidate) => ({
        ...candidate,
        ok: false,
        error: messageOf(error),
      }));
    }

    const usable = measured.filter((item) => item.ok && item.bps > 0);
    usable.sort((a, b) => b.bps - a.bps);
    const rest = measured.filter((item) => !usable.includes(item));
    // 一条都没测出来时保持原顺序（官方 CDN 在前），让下载去报真实错误。
    const order = usable.length ? [...usable, ...rest] : candidates;

    raceCache.set(key, {
      at: Date.now(),
      order: order.map((item) => item.id),
      measured: measured.map((item) => ({ id: item.id, ok: item.ok, bps: item.bps ?? null })),
    });
    return { order, ok: usable.length > 0, measured };
  }

  async function chooseSource({ settings, tag, asset }) {
    const candidates = raceCandidates({
      mirrors: settings.mirrors,
      owner: REPO_OWNER,
      repo: REPO_NAME,
      tag,
      asset,
    });
    const raced = await raceSources({ candidates });
    return {
      order: raced.order,
      source: raced.order[0].id,
      url: raced.order[0].url,
      measured: raced.measured,
    };
  }

  /** 竞速缓存快照，供 /state 诊断：为什么会先走某个源。 */
  function raceSnapshot() {
    const out = [];
    for (const [key, value] of raceCache) {
      out.push({ candidates: key, order: value.order ?? null, at: value.at, measured: value.measured ?? null });
    }
    return out;
  }

  /** 起一次下载。jobKey 是 "<tag>/<文件名>"，同一个 key 还在跑就不再起第二份。 */
  async function startDownloadJob({ tag, name, source }) {
    const settings = currentSettings();
    let assets = store.listAssets(tag);
    let asset = assets.find((item) => item.name === name);
    if (!asset) {
      return {
        ok: false,
        code: "ASSET_NOT_FOUND",
        message: "库里没有 " + tag + " 的附件 " + name,
      };
    }

    /**
     * 下载前先确保手上有官方 sha256。
     *
     * 回填只取 digest、不抓附件清单，所以历史版本第一次下载时 assets 表里可能只有
     * 名字而没有 sha256。带着空 sha256 去下，下载器就无从上手校验——那等于静默
     * 放弃官方校验。这里先补一次 expanded_assets（不占 API 配额）。
     */
    if (typeof asset.sha256 !== "string" || !asset.sha256) {
      try {
        await ensureAssets({ store, client, tag, now: Date.now() });
        assets = store.listAssets(tag);
        asset = assets.find((item) => item.name === name) ?? asset;
      } catch {
        // 取不到清单就按无 hash 处理，下载器会标 verified:false。
      }
    }
    const key = downloadKey(tag, asset.name);
    const begun = jobs.beginDownload({ tag, name: asset.name, total: asset.size });
    if (!begun.started) {
      return {
        ok: true,
        started: false,
        jobId: key,
        tag,
        name: asset.name,
        message: "这个文件已经在下载",
      };
    }

    // 开始也报一声：页面立刻把这一行挂出来，壳也能据此把取事件的间隔收紧。
    publish("oh-releases:download", { state: "started", tag, name: asset.name, source });

    const done = (async () => {
      try {
        const target = safeFileName(asset.name);
        const resolvedDownload = path.resolve(downloadsDir());
        const destination = path.join(resolvedDownload, target);
        const scratch = path.join(path.resolve(dataDir), SCRATCH_DIR);
        mkdirSync(scratch, { recursive: true });
        const stem = tag + "-" + target;
        // 竞速先给出顺序，再按这个顺序下。
        const chosen = await chooseSource({ settings, tag, asset: target });
        // 最多试两条：第一条不行再换下一条，不把等待拉成一条长链。
        const plan = chosen.order.slice(0, 2);
        if (plan.length && plan[0].id !== SOURCE_CDN) {
          logInfo("下载源竞速：先走 " + plan[0].id + "（" + tag + "/" + target + "）");
        }

        let final = null;
        let usedSource = plan[0].id;

        for (let index = 0; index < plan.length; index += 1) {
          const candidate = plan[index];
          usedSource = candidate.id;
          const task = {
            url: candidate.url,
            destination,
            resultPath: path.join(scratch, stem + ".result.json"),
            controlPath: path.join(scratch, stem + ".part.json"),
            expectedSha256: typeof asset.sha256 === "string" ? asset.sha256.toLowerCase() : null,
            totalBytes: Number.isFinite(asset.size) ? asset.size : null,
          };

          const enqueued = downloads.enqueue({ key, tag, name: asset.name, task });
          if (enqueued?.ok === false) {
            throw Object.assign(new Error(enqueued.error ?? "入队失败"), {
              code: enqueued.error === "enqueue 需要 task.url 与 task.destination" ? "TASK_INVALID" : "ENQUEUE_FAILED",
            });
          }
          jobs.progressDownload(key, {
            kind: "progress",
            done: enqueued.download?.done ?? 0,
            total: enqueued.download?.total ?? undefined,
            mode: "parallel",
          });

          // 卡住不能拖成总等待：到点还没有任何字节就取消，换下一条。
          let stalled = false;
          const stallTimer = setTimeout(() => {
            const row = jobs.listDownloads().find((item) => item.key === key);
            if (!row || row.state !== "running" || (Number(row.done) || 0) > 0) return;
            stalled = true;
            logWarn(candidate.id + " 上 " + tag + "/" + target + " 二十秒没有动静，取消并换下一条");
            void downloads.cancel(key);
          }, CDN_STALL_MS);
          if (typeof stallTimer.unref === "function") stallTimer.unref();

          try {
            final = await waitForTerminal(key);
          } finally {
            clearTimeout(stallTimer);
          }

          if (final.state === "completed") break;

          /**
           * 这一条不行就换下一条。
           *
           * 各条是同一份产物，校验还是同一把 sha256，换源不降低安全性。只在可重试
           * 的失败上换（网络类、卡住）：sha256 对不上、磁盘写不进去这类换一条也一样。
           */
          const networkFailure =
            final.state === "failed" &&
            isRetryableFailure({ code: final.error?.code, error: final.error?.message });
          if (index + 1 >= plan.length || !(stalled || networkFailure)) break;
          const reason = stalled ? "二十秒没有数据" : (final.error?.message ?? "未知失败");
          logWarn(candidate.id + " 下载 " + tag + "/" + target + " 失败（" + reason + "），换下一条");
        }

        const ok = final.state === "completed";
        // 失败时说清是哪个源：用户看到的「下载失败」可能已经是两个源都试过了。
        const sourceLabel = labelOfSource(usedSource);
        const failureText = ok ? null : sourceLabel + "下载失败：" + (final.error?.message ?? "下载中断");
        if (ok) {
          jobs.finishDownload(key, {
            ok: true,
            path: final.path,
            bytes: final.done,
            sha256: null,
            verified: final.verified,
            source: usedSource,
          });
        } else {
          jobs.finishDownload(key, {
            ok: false,
            code: final.error?.code ?? "DOWNLOAD_FAILED",
            error: failureText,
          });
        }
        lastProgress.delete(key);
        publish("oh-releases:download", {
          state: ok ? "completed" : "failed",
          tag,
          name: asset.name,
          source,
          usedSource,
          error: failureText,
        });
        return {
          ok,
          path: final.path ?? null,
          bytes: final.done ?? null,
          verified: final.verified === true,
          error: failureText,
          code: ok ? null : (final.error?.code ?? "DOWNLOAD_FAILED"),
        };
      } catch (error) {
        jobs.failDownload(key, error);
        lastProgress.delete(key);
        publish("oh-releases:download", {
          state: "failed",
          tag,
          name: asset.name,
          source,
          error: messageOf(error),
        });
        return { ok: false, error: messageOf(error) };
      }
    })();

    return { ok: true, started: true, jobId: key, tag, name: asset.name, done };
  }

  /**
   * 把一份安装包弄到本地，给发群用。
   *
   * 不另开一条下载链：能复用账簿里已完成的记录就直接用，否则走同一套下载队列
   * （镜像、断点续传、sha256 校验都在那里面）。已经在下方时就等它，不排斥。
   */
  async function ensureLocalFile({ tag, name }) {
    const key = downloadKey(tag, name);
    const findCompleted = () =>
      jobs.listDownloads().find((row) => row.key === key && row.state === "completed" && row.path) ?? null;

    const cached = findCompleted();
    if (cached) return { ok: true, path: cached.path, verified: cached.verified === true };

    const started = await startDownloadJob({ tag, name, source: "group" });
    if (!started.ok) return { ok: false, message: started.message ?? "下载没能开始" };
    if (started.done) {
      const result = await started.done;
      if (!result || !result.ok) return { ok: false, message: result?.error ?? "下载失败" };
      return { ok: true, path: result.path, verified: result.verified === true };
    }

    // 已经有一份在下：等它走到终态。下载本身有重试链，这里只负责等。
    const deadline = Date.now() + 30 * 60 * 1000;
    for (;;) {
      if (Date.now() > deadline) return { ok: false, message: "等本地下载超时" };
      const row = jobs.listDownloads().find((item) => item.key === key) ?? null;
      if (row && row.state === "completed" && row.path) {
        return { ok: true, path: row.path, verified: row.verified === true };
      }
      if (row && row.state === "failed") return { ok: false, message: row.error?.message ?? "下载失败" };
      if (!row) return { ok: false, message: "这份文件没有在下载，也没有落盘记录" };
      await sleep(1000);
    }
  }

  /** 发版到群的编排器。依赖全部从上面注入，离线测试时能换成假的。 */
  const groupPush = createGroupPusher({
    sdk: bodySdk,
    store,
    getSettings: currentSettings,
    ensureLocalFile,
    onEvent: (type, payload) => publish(type, payload),
    log: logWarn,
  });

  /** 群列表缓存：它一天也不变一次，而设置页每打开一次就问一遍。 */
  let groupListCache = { at: 0, value: null };

  /**
   * 群文件夹缓存，按群号分开。
   *
   * 设置页换群的时候要立刻换出那个群的文件夹，不能让人再点一次刷新；文件夹名又
   * 几乎不变，所以存着就行。刷新（refresh=1）会绕过它。
   */
  const folderCaches = new Map();

  async function foldersOf(groupId, { force = false } = {}) {
    const cached = folderCaches.get(groupId);
    if (!force && cached && Date.now() - cached.at < 60000) {
      return { folders: cached.folders, foldersError: null };
    }
    const listed = await listFolders(bodySdk, groupId);
    if (!listed.ok) {
      return {
        folders: null,
        foldersError: {
          code: listed.code ?? "FOLDER_LIST_FAILED",
          message: listed.message ?? "拿不到群文件夹",
        },
      };
    }
    folderCaches.set(groupId, { at: Date.now(), folders: listed.folders });
    return { folders: listed.folders, foldersError: null };
  }

  /** 读服务状态与群列表。force 为真时绕过缓存。 */
  async function groupSnapshot({ force = false, groupId = null } = {}) {
    const service = await probeService(bodySdk);
    const settings = currentSettings().group;
    let groups = null;
    let groupsError = null;
    if (service.reachable && service.online) {
      if (!force && groupListCache.value && Date.now() - groupListCache.at < 60000) {
        groups = groupListCache.value;
      } else {
        const listed = await listGroups(bodySdk);
        if (listed.ok) {
          groups = listed.groups;
          groupListCache = { at: Date.now(), value: groups };
        } else {
          groupsError = {
            code: listed.code ?? "GROUP_LIST_FAILED",
            message: listed.message ?? "拿不到群列表",
          };
        }
      }
    }

    // 群文件里的文件夹：设置页拿它当选项，不然名字只能靠手敲，敲错一个字符就传错地方。
    const wanted = typeof groupId === "string" && /^\d{5,12}$/.test(groupId) ? groupId : settings.id;
    let folders = null;
    let foldersError = null;
    if (service.reachable && service.online && /^\d{5,12}$/.test(wanted)) {
      const listed = await foldersOf(wanted, { force });
      folders = listed.folders;
      foldersError = listed.foldersError;
    }

    return { service, groups, groupsError, folders, foldersError, settings };
  }

  /** 自动下载的尝试次数（含首次）。首次之外最多再试 3 次。 */
  function autoRetryDelay(attempt) {
    return Math.min(10 * 60 * 1000, 30 * 1000 * 4 ** (attempt - 1));
  }

  /** 后台重试队列：不阻塞主链，一次抖动不该把后面排队的那几份一起拖住。 */
  const retryQueue = new Set();

  /**
   * 下完一份。返回首次的结果，失败的重试交给后台。
   *
   * 重试不跟着批次等：退避总时长可能十几分钟，等它就等于把这一批的收尾拖住。
   */
  async function downloadWithRetry({ tag, name }) {
    markPending(tag, name, { attempts: 0, nextAt: 0 });
    const started = await startDownloadJob({ tag, name, source: "auto" });
    let first;
    if (!started.ok || !started.done) {
      first = { ok: false, code: started.code ?? null, error: started.message ?? "下载未能启动" };
    } else {
      const result = await started.done;
      first =
        result && result.ok
          ? { ok: true, result }
          : { ok: false, code: result?.code ?? null, error: messageOf(result?.error) };
    }

    if (first.ok) {
      clearPending(tag, name);
      nudgeGroupPush(tag);
      return { ...first, attempts: 1 };
    }
    if (!isRetryableFailure(first)) {
      clearPending(tag, name);
      return { ...first, attempts: 1 };
    }

    scheduleRetry({ tag, name, attempt: 1, last: first });
    return { ...first, attempts: 1, retrying: true };
  }

  /** 把一份失败放到后台按退避重试，不再阻塞调用方。 */
  function scheduleRetry({ tag, name, attempt, last }) {
    const work = (async () => {
      const next = attempt + 1;
      if (next > AUTO_DOWNLOAD_ATTEMPTS) {
        clearPending(tag, name);
        await notifyAutoDownloadFailed([{ tag, name, error: last.error }]);
        return;
      }
      const delay = autoRetryDelay(attempt);
      markPending(tag, name, { attempts: attempt, nextAt: Date.now() + delay });
      logWarn(
        "自动下载 " +
          tag +
          "/" +
          name +
          " 第 " +
          attempt +
          " 次失败（" +
          (last.error ?? "未知") +
          "），" +
          Math.round(delay / 1000) +
          " 秒后重试",
      );
      await sleep(delay);

      const started = await startDownloadJob({ tag, name, source: "auto" });
      let outcome;
      if (!started.ok || !started.done) {
        outcome = { ok: false, code: started.code ?? null, error: started.message ?? "下载未能启动" };
      } else {
        const result = await started.done;
        outcome =
          result && result.ok
            ? { ok: true, result }
            : { ok: false, code: result?.code ?? null, error: messageOf(result?.error) };
      }

      if (outcome.ok) {
        clearPending(tag, name);
        nudgeGroupPush(tag);
        return;
      }
      if (!isRetryableFailure(outcome)) {
        clearPending(tag, name);
        return;
      }
      await scheduleRetry({ tag, name, attempt: next, last: outcome });
    })().catch((error) => logWarn("自动下载重试链断了：" + messageOf(error)));

    retryQueue.add(work);
    work.finally(() => retryQueue.delete(work));
  }

  /**
   * 自动下载的待办台账（存库，不存内存）。
   *
   * 重试链活在进程里：重载就断，那份文件就永远停在原处。所以哪几份还没落地、
   * 试过几次、下次什么时候再试，得写在库里；重启后接着用同一套退避。
   */
  function readPending() {
    const raw = store.getState(PENDING_KEY, null);
    if (typeof raw !== "string" || !raw) return {};
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  function writePending(next) {
    const keys = Object.keys(next);
    store.setState(PENDING_KEY, keys.length ? JSON.stringify(next) : null);
  }

  function markPending(tag, name, patch = {}) {
    const book = readPending();
    const key = tag + "/" + name;
    book[key] = { tag, name, attempts: 0, nextAt: 0, ...(book[key] ?? {}), ...patch };
    writePending(book);
  }

  function clearPending(tag, name) {
    const book = readPending();
    const key = tag + "/" + name;
    if (!book[key]) return;
    delete book[key];
    writePending(book);
  }

  /**
   * 一份文件落地后，把发群这件事再提一次。
   *
   * 发群要等整批下完，所以下完的那一刻才是发的时候。背景重试链落地时根本没人在
   * 轮询边上等，这里得自己把机会抓回来；小延一拍，给同批其他文件一个跟上的缝隙。
   */
  let landedPushTimer = null;
  function nudgeGroupPush(tag) {
    if (!groupUploadEnabled(currentSettings())) return;
    if (landedPushTimer) clearTimeout(landedPushTimer);
    landedPushTimer = setTimeout(() => {
      landedPushTimer = null;
      const version = store.getVersion(tag);
      if (!version) return;
      void groupPush
        .pushVersion(
          {
            tag,
            version: version.digest?.version ?? null,
            summary: version.digest?.summary ?? null,
            assets: version.assets,
          },
          { source: "auto" },
        )
        .catch((error) => logWarn("oh-releases 下完后补发群失败：" + messageOf(error)));
    }, 8000);
  }

  /** 这份到底落地了没有：先看内存账簿，再看下载会话快照。 */
  function isLanded(tag, name, serviceRows) {
    const key = downloadKey(tag, name);
    if (jobs.listDownloads().some((row) => row.key === key && row.state === "completed" && row.path)) return true;
    const row = serviceRows ? serviceRows.get(key) : null;
    return Boolean(row && row.state === "completed" && row.path);
  }

  /**
   * 把被中断的自动下载接上。
   *
   * 进程重启、宿主重载、下载服务掉线，都能让一份文件的下载「停在半路」：内存里
   * 的重试链没了，谁也不会再去碰它。这里按同一套退避接着试。
   */
  let resuming = false;
  async function resumeInterruptedDownloads() {
    if (resuming) return;
    const book = readPending();
    const entries = Object.values(book);
    if (!entries.length) return;
    resuming = true;
    try {
      let serviceRows = null;
      try {
        serviceRows = new Map((downloads.status().downloads ?? []).map((row) => [row.key, row]));
      } catch {
        serviceRows = null;
      }

      for (const entry of entries) {
        const tag = typeof entry.tag === "string" ? entry.tag : "";
        const name = typeof entry.name === "string" ? entry.name : "";
        if (!tag || !name) {
          clearPending(tag, name);
          continue;
        }
        const key = downloadKey(tag, name);
        if (isLanded(tag, name, serviceRows)) {
          clearPending(tag, name);
          continue;
        }
        // 正在跑就别插手。
        if (jobs.isDownloadRunning(key) || serviceRows?.get(key)?.state === "running") continue;

        const attempts = Number(entry.attempts) || 0;
        const nextAt = Number(entry.nextAt) || 0;
        if (Date.now() < nextAt) continue;
        if (attempts >= AUTO_DOWNLOAD_ATTEMPTS) {
          clearPending(tag, name);
          await notifyAutoDownloadFailed([{ tag, name, error: "多次中断后放弃" }]);
          continue;
        }

        // 刚发现被中断的那一份先等一下再动：开机、重载那几秒网往往还没就绪。
        if (attempts === 0) {
          const wait = autoRetryDelay(1);
          markPending(tag, name, { attempts: 0, nextAt: Date.now() + wait });
          setTimeout(() => {
            void resumeInterruptedDownloads().catch(() => {});
          }, wait + 50);
          continue;
        }

        const delay = autoRetryDelay(attempts);
        markPending(tag, name, { attempts: attempts + 1, nextAt: Date.now() + delay });
        logWarn("自动下载 " + tag + "/" + name + " 第 " + (attempts + 1) + " 次尝试（上一次被中断）");
        void (async () => {
          const started = await startDownloadJob({ tag, name, source: "auto" });
          if (!started.ok) return;
          const result = started.done ? await started.done : null;
          if (result && result.ok) {
            clearPending(tag, name);
            nudgeGroupPush(tag);
          }
        })().catch((error) => logWarn("自动下载重试没起来：" + messageOf(error)));
      }
    } finally {
      resuming = false;
    }
  }

  function autoDownload(version) {
    const selected = pickSelectedAssets(version.assets, currentSettings().autoDownloadSuffixes);
    if (!selected.length) return Promise.resolve({ skipped: "no-selected-asset" });

    // 先把整批记进待办：中途重载，还没落地的那几份也不会丢。
    for (const asset of selected) markPending(version.tag, asset.name, { attempts: 0, nextAt: 0 });

    // 一次全部发出去：每份各自入队、各自重试，互不牵连。
    const runs = selected.map(async (asset) => {
      try {
        const outcome = await downloadWithRetry({ tag: version.tag, name: asset.name });
        return { tag: version.tag, name: asset.name, ...outcome };
      } catch (error) {
        return { tag: version.tag, name: asset.name, ok: false, attempts: 1, error: messageOf(error) };
      }
    });
    return Promise.all(runs).then((results) => {
      // 会重试的那些已经交给后台，这里只报「当场就失败且不值得重试」的。
      const failed = results.filter((item) => !item.ok && !item.retrying);
      if (failed.length) {
        void notifyAutoDownloadFailed(failed);
      }
      return {
        started: results.length,
        failed: failed.length,
        retrying: results.filter((item) => item.retrying).length,
        results,
      };
    });
  }

  /** 自动下载彻底失败时发一条通知，带上文件名与原因。 */
  async function notifyAutoDownloadFailed(failed) {
    const names = failed.map((item) => item.name);
    const first = failed[0];
    publish("notify", {
      title: "有 " + names.length + " 个安装包没下下来",
      body:
        names.slice(0, 3).join("、") +
        (names.length > 3 ? " 等" : "") +
        "。原因：" +
        (first.error ?? "未知") +
        "。可以在卡片里手动重试。",
    });
  }

  // ------------------------------------------------------------ 轮询

  /**
   * 补传上次没成的。
   *
   * 自动流程只在新版本出现时跑一次；掉线、重启、限流都会留下 failed 的行。每次
   * 检查时对最新一版补一次，attempts 超过 2 次就停手。
   */
  async function retryFailedGroupUploads() {
    const newest = store.listVersions({ limit: 1, offset: 0 }).items[0];
    if (!newest) return null;
    sweepStaleUploads(store);
    const pending = store
      .listGroupUploadsForTag(newest.tag)
      .filter((row) => row.state === "failed" && row.attempts <= 2);
    if (!pending.length) return null;
    const version = store.getVersion(newest.tag);
    if (!version) return null;
    logWarn("oh-releases 补传发群：" + pending.map((row) => row.name).join("、"));
    try {
      return await groupPush.pushVersion(
        {
          tag: newest.tag,
          version: typeof version.digest?.version === "string" ? version.digest.version : null,
          summary: version.digest?.summary ?? null,
          assets: version.assets,
        },
        { source: "retry" },
      );
    } catch (error) {
      logWarn("oh-releases 补传失败：" + messageOf(error));
      return null;
    }
  }

  /**
   * 跑一次检查。有新版本就入库、发通知，必要时自动下载。
   *
   * 只看「入库」这一段：自动下载与发群是后台的，不拖住返回。检查本身在几十秒
   * 内能给出结果，而下载可能要几分钟——壳到身体的那一跳有 30 秒上限。
   */
  async function runPollCheck({ source }) {
    // 上一轮被中断的自动下载（重载、重启、服务掉线）在这里接着跑，按退避来。
    void resumeInterruptedDownloads().catch((error) => logWarn("接上中断的自动下载失败：" + messageOf(error)));
    const result = await pollOnce({ store, client, now: Date.now() });
    if (!result.ok) {
      logWarn("oh-releases 检查失败：" + messageOf(result.error));
      return result;
    }
    if (result.notModified) {
      // 没有新版本也可能有上一轮没传成的东西。
      if (groupUploadEnabled(currentSettings())) void retryFailedGroupUploads();
      return result;
    }

    for (const version of result.newVersions) {
      const note = notificationFor(version);
      publish("notify", { title: note.title, body: note.body });
      publish("oh-releases:release", {
        tag: version.tag,
        version: version.version,
        source,
      });
      // 下载与上传并行：下载一次全部入队，发群那边自己去等每份落地，落地一份就
      // 传一份。发卡仍旧等整版进群。
      const downloading =
        currentSettings().autoDownloadSuffixes.length > 0 ? autoDownload(version) : Promise.resolve(null);
      void (async () => {
        try {
          if (groupUploadEnabled(currentSettings())) {
            try {
              const pushed = await groupPush.pushVersion(version, { source: "auto" });
              if (pushed && pushed.ok === false && pushed.code !== "GROUP_DISABLED") {
                logWarn("oh-releases 发到群没完成：" + JSON.stringify(pushed.failed ?? pushed.code));
              }
            } catch (error) {
              logWarn("oh-releases 发到群失败：" + messageOf(error));
            }
          }
          await downloading;
        } catch (error) {
          logWarn("oh-releases 自动下载链失败：" + messageOf(error));
        }
      })();
    }

    // 入库了新版本就把卡片页按钮上的未读点点亮。页面没打开也照样点：提醒的意义
    // 就在于用户此刻不在这张卡上。
    if (result.newVersions.length > 0) {
      publish("activity", { unread: unreadSnapshot(store).count });
    }

    // 再补一遍之前没传成的（含新版本里失败的那几份），不阻塞返回。
    if (groupUploadEnabled(currentSettings())) void retryFailedGroupUploads();
    return result;
  }

  /**
   * 自动下载的可选项：以库里最新一版的附件清单为模板，按后缀归并。
   *
   * 用最新版而不是「曾经出现过的全部附件」：用户看到的是刚刚发布的东西发什么，
   * 勾选才有依据。已勾选但本版没出现的后缀仍列出（present:false）。
   */
  async function assetChoicesForLatest() {
    const newest = store.listVersions({ limit: 1, offset: 0 }).items[0] ?? null;
    if (!newest) return { tag: null, items: [] };
    const assets = store.listAssets(newest.tag);
    const items = [];
    const bySuffix = new Map();
    for (const asset of assets) {
      const described = describeAsset(asset.name, asset.size);
      if (!described.downloadable) continue;
      const existing = bySuffix.get(described.suffix);
      if (existing) {
        existing.names.push(asset.name);
        continue;
      }
      const item = {
        suffix: described.suffix,
        name: asset.name,
        names: [asset.name],
        platform: described.platform,
        arch: described.arch,
        format: described.format,
        size: described.size,
        present: true,
      };
      bySuffix.set(described.suffix, item);
      items.push(item);
    }
    for (const suffix of currentSettings().autoDownloadSuffixes) {
      if (bySuffix.has(suffix)) continue;
      items.push({
        suffix,
        name: "." + suffix,
        names: [],
        platform: null,
        arch: null,
        format: null,
        size: null,
        present: false,
      });
    }
    return { tag: newest.tag, items };
  }

  // ------------------------------------------------------------ 页面数据

  /** 设置页要的整份读数：校验用的常量、落点、可选项、发群状态都在这里。 */
  /**
   * 宿主侧的两项：计划快照与调度体检。
   *
   * 页面直连身体，读不到宿主的任务计划，所以壳把这两项推过来存着，state 与
   * settings 返回时顺手带上。壳没推过就是 null，页面按「宿主没报」处理。
   */
  let hostInfo = { schedule: null, scheduling: null, at: 0 };

  /** 上一次报出去的未读数：页面重载后卡片点靠这一比补回来。 */
  let lastUnreadCount = null;

  async function settingsPayload({ probeGroup = true } = {}) {
    const settings = currentSettings();
    return {
      ok: true,
      settings,
      schedule: hostInfo.schedule,
      scheduling: hostInfo.scheduling,
      scheduleActive:
        hostInfo.schedule !== null &&
        hostInfo.schedule?.enabled !== false &&
        !(Array.isArray(hostInfo.schedule?.suspension) && hostInfo.schedule.suspension.length > 0),
      intervals: INTERVAL_PRESETS,
      limits: {
        minIntervalSec: MIN_INTERVAL_SEC,
        maxIntervalSec: MAX_INTERVAL_SEC,
        defaultIntervalSec: DEFAULT_INTERVAL_SEC,
        maxMirrors: MAX_MIRRORS,
      },
      // 固定两条的模板由这里给：页面不自己拼一份地址，改模板只改一处。
      builtinSources: BUILTIN_SOURCES,
      downloadPath: downloadsDir(),
      // 供页面上的「恢复默认」用：默认落点是这里算出来的，界面不再拼一份。
      defaultDownloadDir: defaultDownloadDir(dataDir),
      assetChoices: await assetChoicesForLatest(),
      // 探测协议端要联网：快照里不带，设置页打开时单独请求一次。
      groupService: probeGroup ? await groupSnapshot() : null,
    };
  }

  /**
   * 下载任务的一份快照。
   *
   * 两个来源各有各的用处：账簿（jobs）记得住已经下完、重启后还在的条目；
   * 下载服务（downloads）只知道这一进程里的活任务，但它有连接数、分片布局和
   * 实时的 waiting 状态。页面上「这个附件下过没有」看账簿，「现在传到哪了」
   * 看服务，所以对外只给一份合并过的，不让两个视图各看各的。
   */
  function downloadsSnapshot(live) {
    const active = new Map((live?.downloads ?? []).map((row) => [row.key, row]));
    return jobs.listDownloads().map((row) => {
      const now = active.get(row.key);
      return now ? { ...row, ...now } : row;
    });
  }

  /**
   * 连上时先给一份当前快照。
   *
   * 页面首屏要的就是这些：状态、第一页列表、下载任务、待传的群任务。推一次
   * 比让页面连发四个请求实在；之后的变化由事件补，页面不再主动拉。
   */
  async function snapshotPayload() {
    const page = store.listVersions({ limit: 100, offset: 0 });
    const live = downloads.status();
    const list = downloadsSnapshot(live);
    const totalSpeed = list.reduce((sum, row) => sum + (Number(row.speed) || 0), 0);
    return {
      state: stateSnapshot(),
      releases: { items: page.items, total: page.total, limit: 100, offset: 0 },
      downloads: list,
      // 连接池与总速度在任务页顶部直接要用：一起给，省一次请求。
      pool: live?.pool ?? null,
      totalSpeed,
      uploads: store.listPendingGroupUploads(50),
      // 设置页要的整块（除协议端探测）：也是本地读，一并放在快照里。
      settings: await settingsPayload({ probeGroup: false }),
    };
  }

  function stateSnapshot() {
    const settings = currentSettings();
    const lastCheckRaw = store.getState(STATE_LAST_CHECK_AT, null);
    const lastCheckAt = Number(lastCheckRaw);
    return {
      ok: true,
      backfill_state: store.getBackfillState(),
      backfillStateText: store.getBackfillState() === 1 ? "已完成" : "未完成",
      last_check_at: Number.isFinite(lastCheckAt) ? lastCheckAt : null,
      last_etag: store.getState(STATE_LAST_ETAG, null),
      // 未读：库里比已读锚点新的条目数。页面据此决定「版本」标签上要不要带点。
      unread: unreadSnapshot(store),
      counts: {
        versions: store.countVersions(),
        absent: store.listAbsent().length,
      },
      backfill: jobs.backfillSnapshot(),
      schedule: hostInfo.schedule,
      scheduling: hostInfo.scheduling,
      downloads: downloadsSnapshot(downloads.status()),
      autoRetrying: retryQueue.size,
      settings: {
        pollIntervalSec: settings.pollIntervalSec,
        autoDownload: settings.autoDownload,
        autoDownloadSuffixes: settings.autoDownloadSuffixes,
        downloadDir: settings.downloadDir,
        mirrors: settings.mirrors,
        group: settings.group,
        groupEnabled: groupUploadEnabled(settings),
        limits: { minIntervalSec: MIN_INTERVAL_SEC, maxIntervalSec: MAX_INTERVAL_SEC },
      },
      downloadPath: downloadsDir(),
      // 竞速结果：哪组候选、谁胜出、样本带宽。页面不展示，排错时用得上。
      race: raceSnapshot(),
      platform: process.platform,
    };
  }

  /**
   * 版本详情。
   *
   * 正文就是库里存的 digest 原文，本地读，不碰网络。附件清单是唯一可能要联网的
   * 部分：回填只补 digest，清单等到有人真的打开这一版才抓，而且不 await——先把
   * 正文交付出去。同一个 tag 反复打开时不重复起第二次。
   */
  const refreshingRef = new Set();

  // ------------------------------------------------------------ 路由

  /**
   * 路由表。每个 handler 收到 { query, body }，返回 { status, payload }。
   *
   * 壳通过这些接口拿数据；HTTP 的解析与写回在 runtime/service.mjs。
   */
  const routes = {
    async "GET /health"() {
      return {
        status: 200,
        payload: {
          ok: true,
          dataDir,
          dbPath: store.dbPath,
          versions: store.countVersions(),
          backfillState: store.getBackfillState(),
        },
      };
    },

    async "GET /events"() {
      return { status: 200, payload: { ok: true, events: store.drainEvents(200) } };
    },

    async "GET /releases"({ query }) {
      const limit = Math.min(100, Math.max(1, Math.floor(Number(query.get("limit")) || 20)));
      const offset = Math.max(0, Math.floor(Number(query.get("offset")) || 0));
      const page = store.listVersions({ limit, offset });
      return {
        status: 200,
        payload: {
          ok: true,
          total: page.total,
          limit: page.limit,
          offset: page.offset,
          items: page.items.map((item) => ({
            ...item,
            releaseAt: store.getState("release_at:" + item.tag, null),
          })),
        },
      };
    },

    async "GET /releases/:tag"({ query, params }) {
      const tag = params.tag;
      const version = store.getVersion(tag);
      if (!version) {
        return {
          status: 404,
          payload: { ok: false, error: { code: "VERSION_NOT_FOUND", message: "库里没有版本 " + tag } },
        };
      }
      const digest = version.digest && typeof version.digest === "object" ? version.digest : {};
      const cachedAssets = store.listAssets(tag);
      const assetsKnown = readAssetsKnown(store);
      const wantRefresh = query.get("refresh") === "1";

      const assets = cachedAssets;
      const assetsLoaded = wantRefresh ? false : assetsKnown[tag] !== undefined;
      if (!assetsLoaded && !refreshingRef.has(tag)) {
        refreshingRef.add(tag);
        void ensureAssets({ store, client, tag, force: wantRefresh })
          .catch(() => {})
          .finally(() => refreshingRef.delete(tag));
      }

      // 上个进程断掉的上传先标成失败，页面才会给出重试入口，不再一直转圈。
      sweepStaleUploads(store);

      return {
        status: 200,
        payload: {
          ok: true,
          tag: version.tag,
          previousTag: version.previousTag,
          digestSha256: version.digestSha256,
          // 现算而不读库里存的：早期版本存的是 digest 文件地址，
          // 而这里要引到 Release 页面，旧数据也就不必迁移。
          sourceUrl: releaseUrl(version.tag),
          fetchedAt: version.fetchedAt,
          version: typeof digest.version === "string" ? digest.version : null,
          generatedAt: typeof digest.generatedAt === "string" ? digest.generatedAt : null,
          // GitHub Release 的时间（atom updated）：与 digest 生成时间不同，才是真正的发布时间。
          releaseAt: store.getState("release_at:" + tag, null),
          noUserFacingChanges:
            typeof digest.noUserFacingChanges === "boolean" ? digest.noUserFacingChanges : null,
          summary: digest.summary ?? null,
          counts: digest.counts ?? null,
          source: digest.source ?? null,
          items: Array.isArray(digest.items) ? digest.items : [],
          assets,
          assetsLoaded,
          // 这个版本各份文件发群发到哪一步了。页面据此在附件行上显状态。
          groupUploads: store.listGroupUploadsForTag(tag),
        },
      };
    },

    async "POST /backfill"({ body }) {
      const startTag = typeof body?.tag === "string" && body.tag ? body.tag : null;
      const started = await startBackfillJob({ startTag, source: "route" });
      if (!started.ok) {
        return { status: 502, payload: { ok: false, error: { code: started.code, message: started.message } } };
      }
      return { status: 200, payload: started };
    },

    async "GET /interval"() {
      return { status: 200, payload: { ok: true, intervalSec: currentSettings().pollIntervalSec } };
    },

    async "POST /interval"({ body }) {
      const wanted = Number(body?.pollIntervalSec);
      if (!Number.isInteger(wanted) || wanted < MIN_INTERVAL_SEC || wanted > MAX_INTERVAL_SEC) {
        return {
          status: 400,
          payload: {
            ok: false,
            error: {
              code: "SETTINGS_INVALID",
              message: "轮询间隔必须在 " + MIN_INTERVAL_SEC + " 到 " + MAX_INTERVAL_SEC + " 秒之间",
              field: "pollIntervalSec",
            },
          },
        };
      }
      return { status: 200, payload: { ok: true, intervalSec: wanted } };
    },

    async "GET /state"() {
      const payload = stateSnapshot();
      // 页面重载会把宿主 chrome 带回默认、卡片点也跟着没；未读数一变就推一条，壳据此重画。
      const count = Number(payload?.unread?.count) || 0;
      if (count !== lastUnreadCount) {
        lastUnreadCount = count;
        publish("activity", { unread: count });
      }
      return { status: 200, payload };
    },

    /** 壳把宿主侧的两项推过来；页面直连身体时靠它拿计划状态。 */
    async "POST /host-info"({ body }) {
      hostInfo = {
        schedule: body?.schedule ?? null,
        scheduling: body?.scheduling ?? null,
        at: Date.now(),
      };
      return { status: 200, payload: { ok: true } };
    },

    /**
     * 把「最新一版已读」写下来。
     *
     * 页面只在真的停在最新一版上时调它，所以这里不接受参数：客户端自己指定一个
     * tag 会让「已读」变成可以往回写的动作。
     */
    async "POST /seen"() {
      const seen = markSeenToLatest(store);
      if (!seen.ok) {
        return { status: 200, payload: { ok: true, unread: unreadSnapshot(store) } };
      }
      const unread = unreadSnapshot(store);
      publish("activity", { unread: unread.count });
      return {
        status: 200,
        payload: { ok: true, changed: seen.changed, seenTag: seen.seenTag, unread },
      };
    },

    async "GET /settings"() {
      return { status: 200, payload: await settingsPayload() };
    },

    async "PUT /settings"({ body }) {
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return {
          status: 400,
          payload: {
            ok: false,
            error: { code: "SETTINGS_INVALID", message: "请求体必须是 JSON 对象", field: "body" },
          },
        };
      }
      const checked = validateSettings(dataDir, body, currentSettings());
      if (!checked.ok) {
        return { status: 400, payload: { ok: false, error: checked.error } };
      }
      const saved = writeSettings(store, checked.value);
      return {
        status: 200,
        payload: { ok: true, settings: saved, assetChoices: await assetChoicesForLatest() },
      };
    },

    async "POST /check"({ body }) {
      const source = typeof body?.source === "string" ? body.source : "route";
      const result = await runPollCheck({ source });
      if (!result.ok) {
        return {
          status: 502,
          payload: {
            ok: false,
            error: { code: result.code ?? "POLL_FAILED", message: messageOf(result.error) },
          },
        };
      }
      // 手动检查也要让壳知道：计划节拍要从这次检查起算。
      publish("oh-releases:checked", { checkedAt: result.checkedAt ?? Date.now() });
      // 检查可能入库了新版本：顶栏读数（版本数、上次检查时间）由事件更新，
      // 页面就不必每次切页都去问一次 state。
      publish("state", stateSnapshot());
      return {
        status: 200,
        payload: {
          ok: true,
          notModified: result.notModified ?? false,
          newVersions: (result.newVersions || []).map((item) => item.tag),
          checkedAt: result.checkedAt ?? null,
        },
      };
    },
    async "POST /download"({ body }) {
      const tag = typeof body?.tag === "string" ? body.tag.trim() : "";
      const name = typeof body?.name === "string" ? body.name.trim() : "";
      if (!tag) {
        return { status: 400, payload: { ok: false, error: { code: "TAG_REQUIRED", message: "缺少 tag", field: "tag" } } };
      }
      if (!name) {
        return {
          status: 400,
          payload: { ok: false, error: { code: "ASSET_REQUIRED", message: "缺少附件名 name", field: "name" } },
        };
      }
      const started = await startDownloadJob({ tag, name, source: "manual" });
      if (!started.ok) {
        return {
          status: started.code === "ASSET_NOT_FOUND" ? 404 : 409,
          payload: { ok: false, error: { code: started.code, message: started.message } },
        };
      }
      // done 是内部等待句柄，不进响应。
      const { done, ...publicPart } = started;
      return { status: 200, payload: publicPart };
    },

    /**
     * 下载页的主数据。
     *
     * 任务列表以真实在跑的东西为准（下载会话），内存账簿只用来补历史字段。
     */
    async "GET /downloads"() {
      const snapshot = downloads.status();
      const list = downloadsSnapshot(snapshot);
      const totalSpeed = list.reduce((sum, d) => sum + (Number(d.speed) || 0), 0);
      return { status: 200, payload: { ok: true, available: true, pool: snapshot.pool, downloads: list, totalSpeed } };
    },

    async "POST /downloads/pool"({ body }) {
      const limit = Number(body?.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 1024) {
        return {
          status: 400,
          payload: {
            ok: false,
            error: { code: "POOL_INVALID", message: "总连接数必须是 1 到 1024 之间的整数", field: "limit" },
          },
        };
      }
      const result = downloads.setLimit(limit);
      // 记住它：服务重启后要按用户设的值来，不能跌回默认值。
      writeSettings(store, { ...currentSettings(), poolLimit: limit });
      return { status: 200, payload: { ok: true, pool: result.pool } };
    },

    async "POST /downloads/action"({ body }) {
      const key = typeof body?.key === "string" ? body.key : "";
      const action = typeof body?.action === "string" ? body.action : "";
      if (!key) {
        return { status: 400, payload: { ok: false, error: { code: "KEY_REQUIRED", message: "缺少任务 key", field: "key" } } };
      }
      if (!["pause", "resume", "cancel"].includes(action)) {
        return {
          status: 400,
          payload: {
            ok: false,
            error: { code: "ACTION_INVALID", message: "action 只能是 pause / resume / cancel", field: "action" },
          },
        };
      }
      const result =
        action === "pause"
          ? downloads.pause(key)
          : action === "resume"
            ? await downloads.resume(key)
            : await downloads.cancel(key);
      if (result.ok === false) {
        return {
          status: result.status ?? 409,
          payload: { ok: false, error: { code: "DOWNLOAD_ACTION_FAILED", message: result.error } },
        };
      }
      return { status: 200, payload: { ok: true, download: result.download } };
    },

    async "POST /race"({ body }) {
      const tag = typeof body?.tag === "string" && body.tag ? body.tag : null;
      const name = typeof body?.name === "string" && body.name ? body.name : null;
      if (!tag || !name) {
        return {
          status: 400,
          payload: { ok: false, error: { code: "TARGET_REQUIRED", message: "竞速需要一个真实的 tag 与附件名" } },
        };
      }
      const raced = await chooseSource({ settings: currentSettings(), tag, asset: name });
      return {
        status: 200,
        payload: {
          ok: true,
          order: raced.order.map((item) => item.id),
          measured: raced.measured ?? null,
        },
      };
    },

    /**
     * 发群这一块的状态：HanaMilky 在不在、QQ 登录没登录、群列表、当前设置。
     *
     * 没装 HanaMilky 时 reachable 为假，页面据此说「先去装一个」，而不是把一次
     * 失败的服务调用当网络错。
     */
    async "GET /group"({ query }) {
      const force = query.get("refresh") === "1";
      const asked = query.get("group");
      const askedId = typeof asked === "string" && asked ? asked : null;
      // 只要某一个群的文件夹：回包里不该再带一遍服务状态与群列表。
      if (askedId && !force) {
        const listed = await foldersOf(askedId, { force });
        return {
          status: 200,
          payload: { ok: true, groupId: askedId, folders: listed.folders, foldersError: listed.foldersError },
        };
      }
      const snapshot = await groupSnapshot({
        force,
        groupId: askedId,
      });
      sweepStaleUploads(store);
      return {
        status: 200,
        payload: {
          ok: true,
          enabled: groupUploadEnabled(currentSettings()),
          ...snapshot,
        },
      };
    },

    /**
     * 手动传一份（或一个版本的全部勾选项）。
     *
     * 上传本身要几分钟，不能在路由里等：起后台任务，立刻回。状态进库，页面靠
     * GET /group 与事件通道看进度。
     */
    async "POST /group/upload"({ body }) {
      const tag = typeof body?.tag === "string" ? body.tag.trim() : "";
      const name = typeof body?.name === "string" ? body.name.trim() : "";
      const force = body?.force === true;
      const settings = currentSettings();
      if (!groupUploadEnabled(settings)) {
        return {
          status: 409,
          payload: {
            ok: false,
            error: { code: "GROUP_DISABLED", message: "还没有选群，或者一份安装包都没勾", field: "group" },
          },
        };
      }
      if (!tag) {
        return { status: 400, payload: { ok: false, error: { code: "TAG_REQUIRED", message: "缺少 tag", field: "tag" } } };
      }

      const version = store.getVersion(tag);
      if (!version) {
        return {
          status: 404,
          payload: { ok: false, error: { code: "VERSION_NOT_FOUND", message: "库里没有版本 " + tag } },
        };
      }

      // 手动发可以只发一张卡：摘要卡（不传文件）或文件卡（传完再发）。
      const part = typeof body?.part === "string" ? body.part.trim() : "";
      if (part === "summary") {
        void groupPush
          .announceSummary(
            { tag, version: version.digest?.version ?? null, summary: version.digest?.summary ?? null },
            { force: true },
          )
          .catch((error) => logWarn("oh-releases 手动发摘要卡失败：" + messageOf(error)));
        return { status: 200, payload: { ok: true, started: true, tag, part: "summary", groupId: settings.group.id } };
      }
      if (part === "files") {
        void (async () => {
          try {
            if (currentSettings().autoDownloadSuffixes.length > 0) await autoDownload(version);
          } catch (error) {
            logWarn("oh-releases 手动发文件卡前补下载失败：" + messageOf(error));
          }
          await groupPush.pushVersion(
            {
              tag,
              version: version.digest?.version ?? null,
              summary: version.digest?.summary ?? null,
              assets: version.assets,
            },
            { source: "manual", force: true, withSummary: false },
          );
        })().catch((error) => logWarn("oh-releases 手动发文件卡失败：" + messageOf(error)));
        return { status: 200, payload: { ok: true, started: true, tag, part: "files", groupId: settings.group.id } };
      }

      // 不带 name：补一次整版。下载与上传并行，落地一份传一份。
      if (!name) {
        void (async () => {
          const downloading =
            currentSettings().autoDownloadSuffixes.length > 0
              ? autoDownload(version).catch((error) => {
                  logWarn("oh-releases 手动发版前补下载失败：" + messageOf(error));
                })
              : Promise.resolve(null);
          await groupPush.pushVersion(
            {
              tag,
              version: version.digest?.version ?? null,
              summary: version.digest?.summary ?? null,
              assets: version.assets,
            },
            // force 在这一路的意思是「卡也重发一张」：文件仍然去重，不重传。
            { source: "manual", force: true },
          );
          await downloading;
        })().catch((error) => logWarn("oh-releases 手动发版本失败：" + messageOf(error)));
        return { status: 200, payload: { ok: true, started: true, tag, groupId: settings.group.id } };
      }

      if (!version.assets.some((asset) => asset.name === name)) {
        return {
          status: 404,
          payload: { ok: false, error: { code: "ASSET_NOT_FOUND", message: "这一版没有附件 " + name, field: "name" } },
        };
      }
      void groupPush
        .pushAsset(tag, name, { source: "manual", force })
        .catch((error) => logWarn("oh-releases 手动传文件失败：" + messageOf(error)));
      return { status: 200, payload: { ok: true, started: true, tag, name, groupId: settings.group.id } };
    },

    /** 发群记录。按 tag 过滤，不带 tag 就给最近这些。 */
    async "GET /group/uploads"({ query }) {
      const tag = String(query.get("tag") ?? "").trim();
      const pendingOnly = String(query.get("pending") ?? "") === "1";
      sweepStaleUploads(store);
      const items = tag
        ? store.listGroupUploadsForTag(tag)
        : pendingOnly
          ? store.listPendingGroupUploads(50)
          : store.listGroupUploads(50);
      return { status: 200, payload: { ok: true, tag: tag || null, pending: pendingOnly, items } };
    },
  };

  /** 把一条 HTTP 请求派到路由。认不出的路径回 404，异常回 500。 */
  function matchRoute(method, pathname) {
    const exact = routes[method + " " + pathname];
    if (exact) return { handler: exact, params: {} };
    for (const [key, handler] of Object.entries(routes)) {
      if (!key.startsWith(method + " ")) continue;
      const target = key.slice(method.length + 1);
      if (!target.includes(":")) continue;
      const want = target.split("/");
      const got = pathname.split("/");
      if (want.length !== got.length) continue;
      const params = {};
      let ok = true;
      for (let i = 0; i < want.length; i += 1) {
        if (want[i].startsWith(":")) {
          params[want[i].slice(1)] = decodeURIComponent(got[i]);
          continue;
        }
        if (want[i] !== got[i]) {
          ok = false;
          break;
        }
      }
      if (ok) return { handler, params };
    }
    return null;
  }

  async function dispatch({ method, path, query, body }) {
    const found = matchRoute(method, path);
    if (!found) {
      return {
        status: 404,
        payload: { ok: false, error: { code: "ROUTE_UNKNOWN", message: "没有这个接口：" + method + " " + path } },
      };
    }
    try {
      return await found.handler({ params: found.params, query, body });
    } catch (error) {
      return {
        status: 500,
        payload: { ok: false, error: { code: codeOf(error, "ROUTE_FAILED"), message: messageOf(error) } },
      };
    }
  }

  /** 开机：补默认设置、清僵尸上传、预热入口、接着跑上次没做完的事。 */
  async function boot() {
    const settings = currentSettings();
    if (!store.getState(STATE_SETTINGS, null)) writeSettings(store, settings);
    sweepStaleUploads(store);

    // 预热协议端入口：设置页一打开就要，别等第一次点击才去问。
    void endpointValue().catch((error) => logWarn("协议端入口没拿到：" + messageOf(error)));

    // 上一次运行时没下完的自动下载，开机后接着试（按存下来的退避）。
    void resumeInterruptedDownloads().catch((error) => logWarn("接上中断的自动下载失败：" + messageOf(error)));

    // 上一次运行时没传完的发群任务：开机时对一次账。
    void groupPush
      .reconcileInterrupted()
      .then((result) => {
        if (!result || (!result.done && !result.failed)) return;
        logInfo(
          "oh-releases 发群记录对账：" +
            result.checked +
            " 条未完成，done " +
            result.done +
            " 条、failed " +
            result.failed +
            " 条",
        );
      })
      .catch((error) => logWarn("发群记录对账失败：" + messageOf(error)));

    logInfo(
      "oh-releases 身体已装载：dataDir=" +
        dataDir +
        "，库里 " +
        store.countVersions() +
        " 个版本，回填状态 " +
        store.getBackfillState(),
    );

    // 历史还没补完（首次安装，或上一次回填被重载打断）：开机自己接着补。
    // 页面不再发 backfill.start，这件事本来就是后端的活。
    if (store.getBackfillState() !== 1) {
      void startBackfillJob({ startTag: null, source: "boot" })
        .then((started) => {
          if (started?.started) logInfo("oh-releases 开机补历史：从 " + (started.startTag ?? "最近") + " 往前");
          else if (started?.ok === false) logWarn("开机补历史没起来：" + started.message);
        })
        .catch((error) => logWarn("开机补历史失败：" + messageOf(error)));
    }
  }

  return {
    dispatch,
    boot,
    store,
    jobs,
    /** 连接建立时推一份首屏快照。 */
    snapshot: snapshotPayload,
    /** 页面直连事件长连时挂上来；返回退订。 */
    subscribeEvents(listener) {
      streamClients.add(listener);
      return () => streamClients.delete(listener);
    },
    /** 上游拒绝凭证或连不上时，让下次重新问壳要入口。 */
    markEndpointStale,
    /** 出口状态：给 /health 与壳的巡检用。 */
    summary: () => ({ versions: store.countVersions(), backfillState: store.getBackfillState() }),
  };
}
