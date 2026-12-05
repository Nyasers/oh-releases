/**
 * src/app.js — oh-releases 的 App 入口。
 *
 * 一个订阅 HanaAgent Release 的 App：后台定时问一次 atom，有新版本就入库、发通知，
 * 可选自动下载安装包；页面读自己的后端路由把更新内容和安装包列出来。
 *
 * ## 三个后台动作
 *
 *   · 轮询  —— 走 ctx.tasks.schedule 的定时计划，dispatch 到本文件的 poll handler。
 *   · 回填  —— runBackfill 把 tag 链从最新往旧补到闭合。手动触发（路由/工具）
 *              与轮询都可能要它，靠 jobs 账簿做互斥：同一时刻只有一份。
 *   · 下载  —— startDownload 起受管运行时跑 runtime/downloader.mjs。
 *
 * ## 为什么 schedule 不在 apply 里建
 *
 * 宿主文档明确要求不要在 apply 里自动登记定时计划。apply 里建的话，App 每次重载
 * 都会新登记一条，重启一次多一条。所以只在用户明确授权的入口（保存设置、
 * 手动回填）里先 listSchedules 再决定是新建还是改间隔。
 *
 * ## 错误一律结构化
 *
 * 路由与工具都不把异常抛给宿主：宿主会把未捕获的异常变成 500 或一条失败的工具
 * 调用，页面拿不到"哪个字段不对"这种信息。这里统一回 { ok:false, error:{...} }。
 */
import { defineApp } from "@hana/app-sdk/server";
import path from "node:path";
import { runBackfill } from "./lib/backfill.js";
import { BUILTIN_SOURCES, raceCandidates, safeFileName, SCRATCH_DIR, SOURCE_CDN, SOURCE_GITHUB } from "./lib/download.js";
import {
  cancelDownload,
  enqueueDownload,
  pauseDownload,
  raceSources as raceRemote,
  resumeDownload,
  serviceStatus,
  setPoolLimit,
} from "./lib/download-service.js";
import { createJobs, downloadKey } from "./lib/jobs.js";
import { createGroupPusher, sweepStaleUploads } from "./lib/group-push.js";
import { listFolders, listGroups, probeService } from "./lib/group.js";
import { ensureAssets, notificationFor, pollOnce, readAssetsKnown } from "./lib/poll.js";
import {
  MIN_INTERVAL_SEC,
  MAX_INTERVAL_SEC,
  DEFAULT_INTERVAL_SEC,
  INTERVAL_PRESETS,
  MAX_MIRRORS,
  STATE_SETTINGS,
  groupUploadEnabled,
  readSettings,
  resolveDownloadDir,
  defaultDownloadDir,
  validateSettings,
  writeSettings,
} from "./lib/settings.js";
import { openStore, STATE_LAST_CHECK_AT, STATE_LAST_ETAG } from "./lib/store.js";
import { markSeenToLatest, refreshCardActivity, unreadSnapshot } from "./lib/unread.js";
import {
  describeAsset,
  isVersionTag,
  makeClient,
  parseAtom,
  releaseUrl,
  REPO_NAME,
  REPO_OWNER,
} from "./lib/upstream.js";

/** 轮询计划的 handlerKey。改它就是改库里已存计划认得的名字。 */
const HANDLER_POLL = "poll";
/** 回填计划的 handlerKey。手动回填走同一份工作，这个 key 供计划任务复用。 */
const HANDLER_BACKFILL = "backfill";

const SCHEDULE_LABEL = "OH Releases 轮询";

const nowMs = () => Date.now();

/**
 * 正在后台补附件清单的 tag。
 *
 * 详情路由不阻塞正文，附件清单改成后台拉，那同一个 tag 被反复打开时就会
 * 反复发请求。这个集合防重入：已经在拉就不再起第二份。
 */
const refreshingRef = new Set();

function messageOf(error) {
  if (!error) return "未知错误";
  if (typeof error === "string") return error;
  return String(error.message ?? error);
}

function codeOf(error, fallback) {
  if (error && typeof error.code === "string" && error.code) return error.code;
  return fallback;
}

/**
 * 这次失败重试还有没有意义。
 *
 * 网络波动、镜像限流、连接被对端断掉：等一会儿就能过，值得重试。
 * 文件内容对不上 sha256、附件本身不存在、磁盘写不进去：重试多少次都是同一个
 * 结果，只白白拖时间与带宽。
 */

/**
 * 官方 CDN 的首个字节最多等多久。
 *
 * 到点还没有任何字节就取消、换 GitHub：两个源各自超时会让总等待翻倍，而卡住
 * 的源实际上永远不会给数据。只判“有没有动静”，不判速度：弱网下慢但一直在动
 * 的下载不该被打断。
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

/** 路由层的结构化拒绝。 */function fail(c, status, code, message, field) {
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

function toInteger(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.floor(n);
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
  const store = openStore(dataDir);
  const jobs = createJobs();
  const client = makeClient((url, init) => sdk.network.fetch(url, init));

  /**
   * 三个"发了就不等"的宿主调用。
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
   * 页面就收不到任何“入库了一版”的推送，只能靠自己的低频轮询发现变化。这条事实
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

  const currentSettings = () => readSettings(store, dataDir);

  const downloadsDir = () => resolveDownloadDir(dataDir, currentSettings().downloadDir);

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
            // 只推 stored（“又一条进了库”），其余动作不推——链上有一半是
            // 本地缓存命中与 404 探测，推它们只会让页面做无用的重拉。
            if (progress?.action === "stored") {
              emitEvent("oh-releases:backfill", {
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
        emitEvent("oh-releases:backfill", {
          state: "completed",
          jobId: job.id,
          steps: summary?.steps ?? null,
          stored: summary?.stored ?? null,
        });
      } catch (error) {
        jobs.finishBackfill(error, null);
        emitEvent("oh-releases:backfill", {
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
   * "exe" 就是“以后每个版本的 Windows 安装包”。一份都匹配不上就返回空表，
   * 绝不回退到“随便挑一个当前平台的”：用户没勾的东西不该因为一个新版本就自己
   * 开始下载。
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

  /** 起一次下载。jobKey 是 "<tag>/<文件名>"，同一个 key 还在跑就不再起第二份。 */

  /**
   * 全局进度同步器。
   *
   * 常驻服务用一次 /status 就能给出所有任务的进度，所以只该有一个轮询循环，
   * 不该每个任务各开一个定时器，十几个任务就是十几个并发请求打同一个服务。
   *
   * 这个循环只在有任务在等的时候跑，没任务就停。
   */
  const watchers = new Map();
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
    syncTimer = setInterval(async () => {
      if (syncing || watchers.size === 0) return;
      syncing = true;
      try {
        const status = await serviceStatus(sdk, dataDir);
        for (const item of status.downloads ?? []) {
          const waiting = watchers.get(item.key);
          if (!waiting) continue;
          waiting.onUpdate(item);
          if (item.state === "completed" || item.state === "failed" || item.state === "canceled") {
            watchers.delete(item.key);
            waiting.resolve(item);
          }
        }
      } catch {
        // 服务短暂不可用（重启中）：不把任务判死，下一拍再看。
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
        },
      });
    });
  }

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
     *
     * 补不到也不拦：上游确实有些版本没给 sha256。但结果会标 verified:false。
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

    const done = (async () => {
      try {
        // 下载不再起一次性进程，而是交给常驻服务排队：连接池要跨任务共享，
        // 「总连接数」才是用户设的那个数。enqueue 立即返回。
        const target = safeFileName(asset.name);
        const resolvedDownload = path.resolve(downloadsDir());
        const destination = path.join(resolvedDownload, target);
        const scratch = path.join(path.resolve(dataDir), SCRATCH_DIR);
        const stem = tag + "-" + target;
        // 竞速先给出顺序，再按这个顺序下。
        const chosen = await chooseSource(sdk, { dataDir, settings, tag, asset: target });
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

          const enqueued = await enqueueDownload(sdk, dataDir, {
            key,
            tag,
            name: asset.name,
            task,
            // 服务刚起时池是默认值：把用户设的数目带过去，
            // 不做就会变成“设置里写 20、实际只跑 12”。
            poolLimit: Number(settings.poolLimit),
          });
          jobs.progressDownload(key, {
            kind: "progress",
            done: enqueued.download?.done ?? 0,
            total: enqueued.download?.total ?? undefined,
            mode: "parallel",
          });

          // 卡住不能拖成总等待：到点还没有任何字节就取消，换下一条。
          // 只判“有没有动静”，不判速度：弱网下慢但一直在动的不该被打断。
          let stalled = false;
          let stallTimer = setTimeout(() => {
            const row = jobs.listDownloads().find((item) => item.key === key);
            if (!row || row.state !== "running" || (Number(row.done) || 0) > 0) return;
            stalled = true;
            logWarn(candidate.id + " 上 " + tag + "/" + target + " 二十秒没有动静，取消并换下一条");
            cancelDownload(sdk, dataDir, key).catch(() => {});
          }, CDN_STALL_MS);
          if (typeof stallTimer.unref === "function") stallTimer.unref();

          try {
            final = await waitForTerminal(key);
          } finally {
            clearTimeout(stallTimer);
            stallTimer = null;
          }

          if (final.state === "completed") break;

          /**
           * 这一条不行就换下一条。
           *
           * 各条是同一份产物，校验还是同一把 sha256，换源不降低安全性。只在
           * 可重试的失败上换（网络类、卡住）：sha256 对不上、磁盘写不进去这类
           * 换一条也一样。半成品留着继续用，最终仍由 sha256 判定。
           */
          const networkFailure =
            final.state === "failed" &&
            isRetryableFailure({ code: final.error?.code, error: final.error?.message });
          if (index + 1 >= plan.length || !(stalled || networkFailure)) break;
          const reason = stalled ? "二十秒没有数据" : (final.error?.message ?? "未知失败");
          logWarn(candidate.id + " 下载 " + tag + "/" + target + " 失败（" + reason + "），换下一条");
        }

        const ok = final.state === "completed";
        // 失败时说清是哪个源：用户看到的“下载失败”可能已经是两个源都试过了。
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
        emitEvent("oh-releases:download", {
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
        emitEvent("oh-releases:download", {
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
   *
   * 不在 App 主进程里摸文件：它可以被配置到 dataDir 以外的盘符，而主进程的
   * 文件权限只到 dataDir。能不能读写由跑在 local-machine 里的下载器与协议端说
   * 了算，这里只传路径。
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
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }

  /** 发版到群的编排器。依赖全部从上面注入，离线测试时能换成假的。 */
  const groupPush = createGroupPusher({
    sdk,
    store,
    getSettings: currentSettings,
    ensureLocalFile,
    onEvent: (type, payload) => emitEvent(type, payload),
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
    const listed = await listFolders(sdk, groupId);
    if (!listed.ok) {
      return {
        folders: null,
        foldersError: { code: listed.code ?? "FOLDER_LIST_FAILED", message: listed.message ?? "拿不到群文件夹" },
      };
    }
    folderCaches.set(groupId, { at: Date.now(), folders: listed.folders });
    return { folders: listed.folders, foldersError: null };
  }

  /** 读服务状态与群列表。force 为真时绕过缓存。 */
  async function groupSnapshot({ force = false, groupId = null } = {}) {
    const service = await probeService(sdk);
    const settings = currentSettings().group;
    let groups = null;
    let groupsError = null;
    if (service.reachable && service.online) {
      if (!force && groupListCache.value && Date.now() - groupListCache.at < 60000) {
        groups = groupListCache.value;
      } else {
        const listed = await listGroups(sdk);
        if (listed.ok) {
          groups = listed.groups;
          groupListCache = { at: Date.now(), value: groups };
        } else {
          groupsError = { code: listed.code ?? "GROUP_LIST_FAILED", message: listed.message ?? "拿不到群列表" };
        }
      }
    }

    // 群文件里的文件夹：设置页拿它当选项，不然名字只能靠手敲，敲错一个字符就传错地方。
    // groupId 给了就看那个群（设置页换群时立刻要新的那份），否则看已保存的那个。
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

  /**
   * 自动下载：新版本入库后，把用户勾过的附件一次全部入队。
   *
   * 入队而不是丢弃：一次检查可能带来多个新版本、一个版本也可能勾了好几份，
   * 丢弃就等于永远不下载它。
   *
   * 不排成一条链：每份各自 enqueue，跟手动点「全部下载」走的是同一条路。带宽
   * 的闸门是常驻服务里的连接池，池里的总连接数由所有任务共用，并发几份不会
   * 多占额度，只是把同一份额度摊开。排成链反而会空转：单份的连接需求小于总额
   * 度时（小附件只要 2 到 4 条），剩下的额度没人用。
   *
   * 单份失败会退避重试几次：自动下载本就是在用户不在场时跑的，一次网络抖动就
   * 放弃，用户只能等到下个版本或自己去手动点。但碰上内容对不上 sha256、附件
   * 不存在这类硬失败就不重试，重多少次都是同一个结果。
   */

  /** 自动下载的尝试次数（含首次）。首次之外最多再试 3 次。 */
  const AUTO_DOWNLOAD_ATTEMPTS = 4;

  /** 第 n 次失败后的等待：30s / 2min / 8min，翻倍封顶 10 分钟。 */
  function autoRetryDelay(attempt) {
    return Math.min(10 * 60 * 1000, 30 * 1000 * 4 ** (attempt - 1));
  }

  /** 后台重试队列：不阻塞主链，一次抖动不该把后面排队的那几份一起拖住。 */
  const retryQueue = new Set();

  /**
   * 下完一份。返回首次的结果，失败的重试交给后台。
   *
   * 重试不跟着批次等：退避总时长可能十几分钟，等它就等于把这一批的收尾拖住。
   * 重试不抢谁的位置，自己在后台等时间到就行。
   */
  async function downloadWithRetry({ tag, name }) {
    markPending(tag, name, { attempts: 0, nextAt: 0 });
    const started = await startDownloadJob({ tag, name, source: "auto" });
    let first;
    if (!started.ok || !started.done) {
      first = { ok: false, code: started.code ?? null, error: started.message ?? "下载未能启动" };
    } else {
      const { done } = started;
      const result = await done;
      first = result && result.ok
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
      await new Promise((resolve) => setTimeout(resolve, delay));

      const started = await startDownloadJob({ tag, name, source: "auto" });
      let outcome;
      if (!started.ok || !started.done) {
        outcome = { ok: false, code: started.code ?? null, error: started.message ?? "下载未能启动" };
      } else {
        const result = await started.done;
        outcome = result && result.ok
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
   * 重试链本身活在进程里：App 一重载就断，那份文件就永远停在原处。所以哪几份还
   * 没落地、试过几次、下次什么时候再试，得写在库里；重启后接着用同一套退避。
   */
  const PENDING_KEY = "auto_download_pending";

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

  /** 这份到底落地了没有：先看内存账簿，再看下载服务自己的快照。 */
  async function isLanded(tag, name, serviceRows) {
    const key = downloadKey(tag, name);
    if (jobs.listDownloads().some((row) => row.key === key && row.state === "completed" && row.path)) return true;
    const row = serviceRows ? serviceRows.get(key) : null;
    return Boolean(row && row.state === "completed" && row.path);
  }

  /**
   * 把被中断的自动下载接上。
   *
   * 进程重启、宿主重载、下载服务掉线，都能让一份文件的下载“停在半路”：内存
   * 里的重试链没了，谁也不会再去碰它。这里按同一套退避接着试：下一文到点才
   * 动手，次数用完就销账并通知，不无限循环。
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
        const snapshot = await serviceStatus(sdk, dataDir, { poolLimit: Number(currentSettings().poolLimit) });
        serviceRows = new Map((snapshot.downloads ?? []).map((row) => [row.key, row]));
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
        if (await isLanded(tag, name, serviceRows)) {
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

        // 刚发现被中断的那一份先等一下再动：开机、重载那几秒网往往还没就舏。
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

    // 先把整批记进待办：中途 App 重载，还没落地的那几份也不会丢。
    for (const asset of selected) markPending(version.tag, asset.name, { attempts: 0, nextAt: 0 });

    // 一次全部发出去：每份各自入队、各自重试，互不牵连。一份抛错只影响它自己，
    // 不能让 Promise.all 把整批变成拒绝。
    const runs = selected.map(async (asset) => {
      try {
        const outcome = await downloadWithRetry({ tag: version.tag, name: asset.name });
        return { tag: version.tag, name: asset.name, ...outcome };
      } catch (error) {
        return { tag: version.tag, name: asset.name, ok: false, attempts: 1, error: messageOf(error) };
      }
    });
    return Promise.all(runs).then((results) => {
      // 会重试的那些已经交给后台，这里只报“当场就失败且不值得重试”的。
      const failed = results.filter((item) => !item.ok && !item.retrying);
      if (failed.length) {
        notifyAutoDownloadFailed(failed).catch(() => {});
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
    try {
      await sdk.notifications.show({
        title: "有 " + names.length + " 个安装包没下下来",
        body:
          names.slice(0, 3).join("、") +
          (names.length > 3 ? " 等" : "") +
          "。原因：" +
          (first.error ?? "未知") +
          "。可以在卡片里手动重试。",
      });
    } catch (error) {
      logWarn("自动下载失败通知没发出去：" + messageOf(error));
    }
  }

  // ------------------------------------------------------------ 轮询

  /**
   * 补传上次没成的。
   *
   * 自动流程只在新版本出现时跑一次；掉线、重启、限流都会留下 failed 的行。每次
   * 检查时对最新一版补一次，attempts 超过 2 次就停手——剩下的交给页面上的手动重试，
   * 不把一个真发不出去的文件反复往群里撞。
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
   * 通知失败（没授权、桌面不可用）不影响入库：能看到的更新内容比一条通知重要。
   */
  async function runPollCheck({ source }) {
    // 上一轮被中断的自动下载（重载、重启、服务掉线）在这里接着跑，按退避来。
    void resumeInterruptedDownloads().catch((error) => logWarn("接上中断的自动下载失败：" + messageOf(error)));
    const result = await pollOnce({ store, client, now: nowMs() });
    if (!result.ok) {
      logWarn("oh-releases 检查失败：" + messageOf(result.error));
      return result;
    }
    if (result.notModified) {
      // 没有新版本也可能有上一轮没传成的东西。
      if (groupUploadEnabled(currentSettings())) await retryFailedGroupUploads();
      return result;
    }

    for (const version of result.newVersions) {
      const note = notificationFor(version);
      try {
        await sdk.notifications.show({ title: note.title, body: note.body });
      } catch (error) {
        logWarn("oh-releases 通知失败：" + messageOf(error));
      }
      emitEvent("oh-releases:release", {
        tag: version.tag,
        version: version.version,
        source,
      });
      // 下载与上传并行：下载一次全部入队，发群那边自己去等每份落地，落地一份
      // 就传一份。发卡仍旧等整版进群，不等的是“开始传”这一刻。
      const downloading =
        currentSettings().autoDownloadSuffixes.length > 0
          ? autoDownload(version)
          : Promise.resolve(null);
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
        // 这一轮检查结束前把下载收尾，下一轮开始时不会还挂着一批在跑。
        await downloading;
      } catch (error) {
        logWarn("oh-releases 自动下载链失败：" + messageOf(error));
      }
    }

    // 入库了新版本就把卡片页按钮上的未读点点亮。页面没打开也照样点：提醒的意义
    // 就在于用户此刻不在这张卡上。写不进去只是灯没亮，不影响这一轮检查的结果。
    if (result.newVersions.length > 0) {
      try {
        await refreshCardActivity(sdk, store);
      } catch (error) {
        logWarn("oh-releases 未读状态点没写上：" + messageOf(error));
      }
    }

    // 最后再补一遍之前没传成的（含新版本里失败的那几份）。
    if (groupUploadEnabled(currentSettings())) await retryFailedGroupUploads();
    return result;
  }

  // ------------------------------------------------------------ 定时计划

  /** 计划上被宿主打上的暂停标记。空数组表示没被挂起。 */
  function suspensionReasons(schedule) {
    const raw = schedule && typeof schedule === "object" ? schedule.suspension : null;
    if (!raw || typeof raw !== "object") return [];
    return Object.keys(raw).filter((key) => raw[key] === true);
  }

  /**
   * 清掉宿主留下的 app_uninstalled 挂起标记。
   *
   * 卸载重装（开发期很常见）会让宿主给这个 App 名下的计划打上 app_uninstalled。
   * 重新加载时宿主会清 app_disabled / crash_restart / stopped / permission_revoked，
   * 唯独不清这一种：它只认 App 主动调 resumeSchedule 时做的那次 owner 校验。
   * 不清的结果是计划存在、enabled 为真、nextRunAt 也算得出来，但调度器每次都跳过它。
   *
   * 只清这一个理由。其余理由是宿主按当前状态实时打上去的，硬清等于把真实故障盖掉。
   * resumeSchedule 顺带会把 enabled 置真，所以只在用户没有主动暂停时调用。
   */
  async function clearStaleSuspension(schedule) {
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
  async function ensureSchedule(intervalSec) {
    const sec = Number.isInteger(intervalSec) ? intervalSec : currentSettings().pollIntervalSec;
    const safeSec = Math.min(MAX_INTERVAL_SEC, Math.max(MIN_INTERVAL_SEC, sec));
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
      const resumed = await clearStaleSuspension(updated);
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

  /** 当前轮询计划的可读快照，给 /state 与 /settings 用。 */
  async function scheduleSnapshot() {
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

  /**
   * 定时轮询到底能不能跑。
   *
   * 宿主把"这个 App 的计划能不能触发"绑在 app/tasks.manage 授权上（按授权实时
   * 开关）。没有这个授权时，间隔存得进去、计划也可能建得出来，但到点不会触发
   * ——用户会以为 App 坏了。所以页面要能说出这件事，而不是只显示一个存下来的数字。
   *
   * listSchedules 本身就要这项授权，它的拒绝就是最直接的证据。能列出来之后还要
   * 看计划本身：不存在、被暂停、被挂起、一次都没跑过、或者上一次跑失败了，都算
   * "没在跑"。
   *
   * enabled 与 suspension 是两套独立的开关：enabled 是用户意图，suspension 是
   * 宿主按当前状态（卸载、崩溃、权限被收）打上的。两个都是 0 的时候调度器才跑，
   * 所以这里必须两个都看。只看 enabled 会把一条永远不触发的计划报成"正常"。
   */
  async function schedulingHealth() {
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
    if (own.lastError) {
      return {
        available: false,
        reason: "last-run-failed",
        code: null,
        message: own.lastError,
      };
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
      return {
        available: false,
        reason: "never-ran",
        code: null,
        overdueByMs,
        message: null,
      };
    }
    return { available: true, reason: "ok", code: null, message: null };
  }

  /**
   * 自动下载的可选项：以库里最新一版的附件清单为模板，按后缀归并。
   *
   * 匹配单位是后缀而不是文件名：后缀决定这个文件是什么、能不能装，版本号只是
   * 同一种东西的不同变体。所以一个后缀一行，勾了就是“以后每个版本都下这种”。
   *
   * 用最新版而不是“曾经出现过的全部附件”：用户看到的是刚刚发布的东西发什么，
   * 勾选才有依据。已勾选但本版没出现的后缀仍列出（present:false），否则旧
   * 配置里那些项在界面上会默不作声地消失，用户以为被删了。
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

  // ------------------------------------------------------------ 任务 handler

  await sdk.tasks.registerHandler(HANDLER_POLL, {
    async run() {
      const result = await runPollCheck({ source: "schedule" });
      return {
        ok: result.ok,
        notModified: result.notModified ?? false,
        newVersions: (result.newVersions || []).map((item) => item.tag),
        error: result.ok ? null : messageOf(result.error),
        checkedAt: result.checkedAt ?? null,
      };
    },
  });

  await sdk.tasks.registerHandler(HANDLER_BACKFILL, {
    async run(context) {
      const input = context && typeof context.input === "object" && context.input ? context.input : {};
      const started = await startBackfillJob({
        startTag: typeof input.startTag === "string" ? input.startTag : null,
        source: "handler",
      });
      return started;
    },
  });

  // ------------------------------------------------------------ 模型工具

  /** 注册失败不拖垮整个 App：少了这一个工具，页面与定时检查仍然该能用。 */
  const registerTool = async (registration) => {
    try {
      await sdk.tools.register(registration);
      return true;
    } catch (error) {
      logWarn("oh-releases 工具 " + registration.name + " 未注册：" + messageOf(error));
      return false;
    }
  };

  await registerTool({
    name: "get_releases",
    description:
      "读取已采集的 HanaAgent 版本列表，最新的在前。每条含 tag、版本号、中英文摘要与变更计数。",
    parameters: {
      type: "object",
      properties: {
        limit: { type: "integer", description: "返回几条，默认 10，最多 50。" },
        offset: { type: "integer", description: "跳过几条，默认 0。" },
      },
      additionalProperties: false,
    },
    async execute(args) {
      const input = args && typeof args === "object" ? args : {};
      const limit = Math.min(50, Math.max(1, toInteger(input.limit, 10)));
      const offset = Math.max(0, toInteger(input.offset, 0));
      const page = store.listVersions({ limit, offset });
      return {
        ok: true,
        total: page.total,
        limit: page.limit,
        offset: page.offset,
        backfillState: store.getBackfillState(),
        items: page.items.map((item) => ({
          tag: item.tag,
          previousTag: item.previousTag,
          version: item.version,
          generatedAt: item.generatedAt,
          summary: item.summary,
          counts: item.counts,
          itemCount: item.itemCount,
        })),
      };
    },
  });

  await registerTool({
    name: "trigger_backfill",
    description:
      "手动触发一次版本回填：从最新版本沿 previousTag 往旧补，直到链闭合。已经在跑就复用当前那一份。",
    parameters: {
      type: "object",
      properties: {
        tag: { type: "string", description: "从哪个 tag 开始，默认库里最新的一条。" },
      },
      additionalProperties: false,
    },
    async execute(args) {
      const input = args && typeof args === "object" ? args : {};
      const startTag = typeof input.tag === "string" && input.tag ? input.tag : null;
      return startBackfillJob({ startTag, source: "tool" });
    },
  });

  await registerTool({
    name: "upload_release_to_group",
    description:
      "把某个版本的安装包传到已配置的 QQ 群（经 HanaOneBot 服务）。上传在后台跑，立即返回；进度可用 oh-releases 卡片看。",
    parameters: {
      type: "object",
      properties: {
        tag: { type: "string", description: "版本 tag，例如 v1.5.118-beta。" },
        name: {
          type: "string",
          description: "只传这一份附件的文件名；不传则传这个版本里勾选的全部安装包。",
        },
      },
      required: ["tag"],
      additionalProperties: false,
    },
    async execute(args) {
      const input = args && typeof args === "object" ? args : {};
      const tag = typeof input.tag === "string" ? input.tag.trim() : "";
      const name = typeof input.name === "string" ? input.name.trim() : "";
      const settings = currentSettings();
      if (!groupUploadEnabled(settings)) {
        return { ok: false, error: { code: "GROUP_DISABLED", message: "还没有选群，或者一份安装包都没勾" } };
      }
      const version = tag ? store.getVersion(tag) : null;
      if (!version) {
        return { ok: false, error: { code: "VERSION_NOT_FOUND", message: "库里没有版本 " + (tag || "(空)") } };
      }
      if (name) {
        if (!version.assets.some((asset) => asset.name === name)) {
          return { ok: false, error: { code: "ASSET_NOT_FOUND", message: "这一版没有附件 " + name } };
        }
        void groupPush
          .pushAsset(tag, name, { source: "tool" })
          .catch((error) => logWarn("oh-releases 工具发文件失败：" + messageOf(error)));
        return { ok: true, started: true, tag, name, groupId: settings.group.id };
      }
      void groupPush
        .pushVersion(
          {
            tag,
            version: version.digest?.version ?? null,
            summary: version.digest?.summary ?? null,
            assets: version.assets,
          },
          { source: "tool" },
        )
        .catch((error) => logWarn("oh-releases 工具发版本失败：" + messageOf(error)));
      return { ok: true, started: true, tag, groupId: settings.group.id };
    },
  });

  // ------------------------------------------------------------ 后端路由

  const routeApp = (app) => {
    app.get(
      "/releases",
      route(async (c) => {
        const limit = Math.min(100, Math.max(1, toInteger(c.req.query("limit"), 20)));
        const offset = Math.max(0, toInteger(c.req.query("offset"), 0));
        const page = store.listVersions({ limit, offset });
        return c.json({
          ok: true,
          total: page.total,
          limit: page.limit,
          offset: page.offset,
          items: page.items.map((item) => ({
            ...item,
            releaseAt: store.getState("release_at:" + item.tag, null),
          })),
        });
      }),
    );

    app.get(
      "/releases/:tag",
      route(async (c) => {
        const tag = String(c.req.param("tag") ?? "");
        if (!tag) return fail(c, 400, "TAG_REQUIRED", "缺少 tag");
        const version = store.getVersion(tag);
        if (!version) return fail(c, 404, "VERSION_NOT_FOUND", "库里没有版本 " + tag);

        // 正文就是库里存的 digest 原文，本地读，不碰网络。
        const digest = version.digest && typeof version.digest === "object" ? version.digest : {};

        // 附件清单是唯一可能要联网的部分：回填只补 digest，附件清单等到有人
        // 真的打开这一版才抓。但它不该把正文一起拖住——先看看能不能不联网就
        // 交付：已缓存就直接用。
        const cachedAssets = store.listAssets(tag);
        const assetsKnown = readAssetsKnown(store);
        const wantRefresh = c.req.query("refresh") === "1";

        let assets = cachedAssets;
        let assetsLoaded = wantRefresh ? false : assetsKnown[tag] !== undefined;
        // 没缓存且需要联网时，先发请求但不 await——先把正文交付出去，把附件
        // 清单当后台动作。翻页时正文不再等那一次网络往返。
        let assetsError = null;
        if (!assetsLoaded && !refreshingRef.has(tag)) {
          refreshingRef.add(tag);
          void ensureAssets({ store, client, tag, force: wantRefresh })
            .catch(() => {})
            .finally(() => refreshingRef.delete(tag));
        }

        // 上个进程断掉的上传先标成失败，页面才会给出重试入口，不再一直转圈。
        sweepStaleUploads(store);

        return c.json({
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
          ...(assetsError ? { assetsError } : {}),
        });
      }),
    );

    app.post(
      "/backfill",
      route(async (c) => {
        const body = (await readJson(c)) ?? {};
        const startTag = typeof body.tag === "string" && body.tag ? body.tag : null;
        const started = await startBackfillJob({ startTag, source: "route" });
        if (!started.ok) {
          return fail(c, 502, started.code, started.message);
        }
        // 用户在这里明确要求回填，顺带把轮询计划对齐到当前设置。
        let schedule = await scheduleSnapshot();
        try {
          await ensureSchedule(currentSettings().pollIntervalSec);
          schedule = await scheduleSnapshot();
        } catch (error) {
          logWarn("oh-releases 轮询计划未就绪：" + messageOf(error));
        }
        return c.json({ ...started, schedule });
      }),
    );

    app.post(
      "/schedule",
      route(async (c) => {
        const body = (await readJson(c)) ?? {};
        const intervalSec = Number.isInteger(body.pollIntervalSec)
          ? body.pollIntervalSec
          : currentSettings().pollIntervalSec;
        if (intervalSec < MIN_INTERVAL_SEC || intervalSec > MAX_INTERVAL_SEC) {
          return fail(
            c,
            400,
            "SETTINGS_INVALID",
            "轮询间隔必须在 " + MIN_INTERVAL_SEC + " 到 " + MAX_INTERVAL_SEC + " 秒之间",
            "pollIntervalSec",
          );
        }
        return c.json(await ensureSchedule(intervalSec));
      }),
    );

    /**
     * 把定时检查重新拉起来。
     *
     * 不动间隔，只做两件事：清掉宿主留下的过期挂起标记，一个计划都没有时把它建起来。
     * 设置页那个“恢复定时检查”的按钮走这里：用户的意图是“让它真的跑起来”，而他
     * 不需要知道要去比对哪些字段。回完一并给刷新过的快照与体检结果，页面不用再多
     * 发两个请求。
     */
    app.post(
      "/schedule/resume",
      route(async (c) => {
        const result = await ensureSchedule(currentSettings().pollIntervalSec);
        return c.json({
          ...result,
          schedule: await scheduleSnapshot(),
          scheduling: await schedulingHealth(),
        });
      }),
    );

    app.get(
      "/state",
      route(async (c) => {
        const settings = currentSettings();
        const lastCheckRaw = store.getState(STATE_LAST_CHECK_AT, null);
        const lastCheckAt = Number(lastCheckRaw);
        return c.json({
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
          downloads: jobs.listDownloads(),
          autoRetrying: retryQueue.size,
          schedule: await scheduleSnapshot(),
          scheduling: await schedulingHealth(),
          settings: {
            pollIntervalSec: settings.pollIntervalSec,
            autoDownload: settings.autoDownload,
            autoDownloadSuffixes: settings.autoDownloadSuffixes,
            downloadDir: settings.downloadDir,
            mirrors: settings.mirrors,
            group: settings.group,
            groupEnabled: groupUploadEnabled(settings),
          },
          downloadPath: downloadsDir(),
          // 竞速结果：哪组候选、谁胜出、样本带宽。页面不展示，排错时用得上。
          race: raceSnapshot(),
          platform: process.platform,
        });
      }),
    );

    /**
     * 把「最新一版已读」写下来。
     *
     * 页面只在真的停在最新一版上时调它，所以这里不接受参数：客户端自己指定
     * 一个 tag 会让「已读」变成可以往回写的动作，翻一页旧版就能把一堆未读清掉。
     */
    app.post(
      "/seen",
      route(async (c) => {
        const seen = markSeenToLatest(store);
        if (!seen.ok) return c.json({ ok: true, unread: unreadSnapshot(store), activity: null });
        let activity = null;
        try {
          const refreshed = await refreshCardActivity(sdk, store);
          activity = refreshed.activity;
        } catch (error) {
          logWarn("oh-releases 未读状态点没写上：" + messageOf(error));
        }
        return c.json({ ok: true, changed: seen.changed, seenTag: seen.seenTag, unread: unreadSnapshot(store), activity });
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
          const refreshed = await refreshCardActivity(sdk, store);
          // views / written 是排查用的读数：点没亮起来时先看有没有活卡视图，
          // 再看写没写出去。页面不拿它做分支。
          return c.json({
            ok: true,
            activity: refreshed.activity,
            views: refreshed.views ?? 0,
            written: refreshed.written ?? 0,
            unread: unreadSnapshot(store),
          });
        } catch (error) {
          return c.json({
            ok: false,
            activity: null,
            unread: unreadSnapshot(store),
            error: { code: "CHROME_WRITE_FAILED", message: messageOf(error) },
          });
        }
      }),
    );

    app.get(
      "/settings",
      route(async (c) => {
        const settings = currentSettings();
        const schedule = await scheduleSnapshot();
        const scheduling = await schedulingHealth();
        return c.json({
          ok: true,
          settings,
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
          // 供页面上的“恢复默认”用：默认落点是 App 自己算出来的，不该让界面
          // 再拼一份同样的路径逻辑。
          defaultDownloadDir: defaultDownloadDir(dataDir),
          // 自动下载的可选项：拿库里最新一版的附件清单当模板。
          assetChoices: await assetChoicesForLatest(),
          // 发群这一块要的服务状态与群列表。设置页打开就要，否则用户选不了群。
          groupService: await groupSnapshot(),
          schedule,
          // 设置视图据此提示"定时轮询还没建起来"：间隔存好了但计划不存在时，
          // 光看 settings 是看不出来的。被挂起的计划也算没在跑：enabled 为真
          // 但它永远不会被调度器唤起。
          scheduleActive:
            schedule !== null &&
            schedule.enabled !== false &&
            !(Array.isArray(schedule.suspension) && schedule.suspension.length > 0),
          // 计划是否存在、是否被暂停、有没有 app/tasks.manage 授权，都在这。
          scheduling,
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
        const checked = validateSettings(dataDir, body, currentSettings());
        if (!checked.ok) {
          return fail(c, 400, checked.error.code, checked.error.message, checked.error.field);
        }
        const saved = writeSettings(store, checked.value);
        let schedule = await scheduleSnapshot();
        // 保存设置是用户明确授权的入口：间隔变了才去动计划。
        if (body.pollIntervalSec !== undefined || body.applySchedule === true) {
          try {
            await ensureSchedule(saved.pollIntervalSec);
            schedule = await scheduleSnapshot();
          } catch (error) {
            return c.json({
              ok: true,
              settings: saved,
              schedule,
              scheduling: await schedulingHealth(),
              warning: "设置已保存，但轮询计划未能创建：" + messageOf(error),
            });
          }
        }
        return c.json({
          ok: true,
          settings: saved,
          schedule,
          scheduling: await schedulingHealth(),
          // 保存后页面会用这份响应刷新状态，所以它必须带上可选项：
          // 不带的话页面会把列表置空，看起来像“保存把选项弄丢了”。
          assetChoices: await assetChoicesForLatest(),
        });
      }),
    );

    app.post(
      "/download",
      route(async (c) => {
        const body = (await readJson(c)) ?? {};
        const tag = typeof body.tag === "string" ? body.tag.trim() : "";
        const name = typeof body.name === "string" ? body.name.trim() : "";
        if (!tag) return fail(c, 400, "TAG_REQUIRED", "缺少 tag", "tag");
        if (!name) return fail(c, 400, "ASSET_REQUIRED", "缺少附件名 name", "name");
        const started = await startDownloadJob({ tag, name, source: "manual" });
        if (!started.ok) {
          return fail(c, started.code === "ASSET_NOT_FOUND" ? 404 : 409, started.code, started.message);
        }
        // done 是内部等待句柄，不进响应：序列化成一个空对象只会让页面误以为有字段。
        const { done, ...publicPart } = started;
        return c.json(publicPart);
      }),
    );

    /**
     * 下载页的主数据。
     *
     * 直接透传常驻服务的快照，并补上一层页面需要的东西：总连接数上限、
     * 当前占用、汇总速度。任务列表以服务里的为准（那才是真实在跑的东西），
     * 内存账簿只用来补一些历史字段。
     */
    app.get(
      "/downloads",
      route(async (c) => {
        let snapshot;
        try {
          snapshot = await serviceStatus(sdk, dataDir, { poolLimit: Number(currentSettings().poolLimit) });
        } catch (error) {
          // 服务起不来是真实故障，得让页面能说出来，不假装“没有任务”。
          return c.json({
            ok: true,
            available: false,
            error: messageOf(error),
            pool: { limit: 8, inUse: 0, waiting: 0 },
            downloads: [],
            totalSpeed: 0,
          });
        }
        const downloads = snapshot.downloads ?? [];
        const totalSpeed = downloads.reduce((sum, d) => sum + (Number(d.speed) || 0), 0);
        return c.json({
          ok: true,
          available: true,
          pool: snapshot.pool,
          downloads,
          totalSpeed,
        });
      }),
    );

    /** 调总连接数。 */
    app.post(
      "/downloads/pool",
      route(async (c) => {
        const body = (await readJson(c)) ?? {};
        const limit = Number(body.limit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 1024) {
          return fail(c, 400, "POOL_INVALID", "总连接数必须是 1 到 1024 之间的整数", "limit");
        }
        const result = await setPoolLimit(sdk, dataDir, limit);
        // 记住它：服务重启后要按用户设的值来，不能跌回默认的 12。
        writeSettings(store, { ...currentSettings(), poolLimit: limit });
        return c.json({ ok: true, pool: result.pool });
      }),
    );

    /** 暂停 / 继续 / 取消。三个动作只差一个服务端接口，用一个处理器。 */
    app.post(
      "/downloads/action",
      route(async (c) => {
        const body = (await readJson(c)) ?? {};
        const key = typeof body.key === "string" ? body.key : "";
        const action = typeof body.action === "string" ? body.action : "";
        if (!key) return fail(c, 400, "KEY_REQUIRED", "缺少任务 key", "key");
        if (!["pause", "resume", "cancel"].includes(action)) {
          return fail(c, 400, "ACTION_INVALID", "action 只能是 pause / resume / cancel", "action");
        }
        try {
          const result =
            action === "pause"
              ? await pauseDownload(sdk, dataDir, key)
              : action === "resume"
                ? await resumeDownload(sdk, dataDir, key)
                : await cancelDownload(sdk, dataDir, key);
          return c.json({ ok: true, download: result.download });
        } catch (error) {
          // 状态不允许（已暂停又暂停）是 409，其他是 502。
          const message = messageOf(error);
          const status = /不能|状态/.test(message) ? 409 : 502;
          return fail(c, status, "DOWNLOAD_ACTION_FAILED", message);
        }
      }),
    );

    /**
     * 发群这一块的状态：HanaOneBot 在不在、QQ 登录没登录、群列表、当前设置。
     *
     * 设置页和版本详情都读它。没装 HanaOneBot 时 reachable 为假，页面据此说
     * “先去装一个”，而不是把一次失败的服务调用当网络错。
     */
    app.get(
      "/group",
      route(async (c) => {
        const force = c.req.query("refresh") === "1";
        const asked = c.req.query("group");
        const snapshot = await groupSnapshot({
          force,
          groupId: typeof asked === "string" && asked ? asked : null,
        });
        sweepStaleUploads(store);
        return c.json({
          ok: true,
          enabled: groupUploadEnabled(currentSettings()),
          ...snapshot,
          uploads: store.listGroupUploads(20),
        });
      }),
    );

    /**
     * 手动传一份（或一个版本的全部勾选项）。
     *
     * 上传本身要几分钟，不能在路由里等：起后台任务，立刻回。状态进库，页面
     * 靠 GET /group 与事件通道看进度。
     */
    app.post(
      "/group/upload",
      route(async (c) => {
        const body = (await readJson(c)) ?? {};
        const tag = typeof body.tag === "string" ? body.tag.trim() : "";
        const name = typeof body.name === "string" ? body.name.trim() : "";
        const force = body.force === true;
        const settings = currentSettings();
        if (!groupUploadEnabled(settings)) {
          return fail(c, 409, "GROUP_DISABLED", "还没有选群，或者一份安装包都没勾", "group");
        }
        if (!tag) return fail(c, 400, "TAG_REQUIRED", "缺少 tag", "tag");

        const version = store.getVersion(tag);
        if (!version) return fail(c, 404, "VERSION_NOT_FOUND", "库里没有版本 " + tag);

        // 手动发可以只发一张卡：摘要卡（不传文件）或文件卡（传完再发）。
        const part = typeof body.part === "string" ? body.part.trim() : "";
        if (part === "summary") {
          void groupPush
            .announceSummary(
              { tag, version: version.digest?.version ?? null, summary: version.digest?.summary ?? null },
              { force: true },
            )
            .catch((error) => logWarn("oh-releases 手动发摘要卡失败：" + messageOf(error)));
          return c.json({ ok: true, started: true, tag, part: "summary", groupId: settings.group.id });
        }
        if (part === "files") {
          void (async () => {
            try {
              if (currentSettings().autoDownloadSuffixes.length > 0) await autoDownload(version);
            } catch (error) {
              logWarn("oh-releases 手动发文件卡前补下载失败：" + messageOf(error));
            }
            await groupPush.pushVersion(
              { tag, version: version.digest?.version ?? null, summary: version.digest?.summary ?? null, assets: version.assets },
              { source: "manual", force: true, withSummary: false },
            );
          })().catch((error) => logWarn("oh-releases 手动发文件卡失败：" + messageOf(error)));
          return c.json({ ok: true, started: true, tag, part: "files", groupId: settings.group.id });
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
              // force 在这一路的意思是“卡也重发一张”：文件仍然去重，不重传。
              { source: "manual", force: true },
            );
            await downloading;
          })().catch((error) => logWarn("oh-releases 手动发版本失败：" + messageOf(error)));
          return c.json({ ok: true, started: true, tag, groupId: settings.group.id });
        }

        if (!version.assets.some((asset) => asset.name === name)) {
          return fail(c, 404, "ASSET_NOT_FOUND", "这一版没有附件 " + name, "name");
        }
        void groupPush
          .pushAsset(tag, name, { source: "manual", force })
          .catch((error) => logWarn("oh-releases 手动传文件失败：" + messageOf(error)));
        return c.json({ ok: true, started: true, tag, name, groupId: settings.group.id });
      }),
    );

    /** 发群记录。按 tag 过滤，不带 tag 就给最近这些。 */
    app.get(
      "/group/uploads",
      route(async (c) => {
        const tag = String(c.req.query("tag") ?? "").trim();
        sweepStaleUploads(store);
        const items = tag ? store.listGroupUploadsForTag(tag) : store.listGroupUploads(50);
        return c.json({ ok: true, tag: tag || null, items });
      }),
    );

    app.post(
      "/check",
      route(async (c) => {
        const result = await runPollCheck({ source: "route" });
        if (!result.ok) {
          return fail(c, 502, result.code ?? "POLL_FAILED", messageOf(result.error));
        }
        return c.json({
          ok: true,
          notModified: result.notModified ?? false,
          newVersions: (result.newVersions || []).map((item) => item.tag),
          checkedAt: result.checkedAt ?? null,
        });
      }),
    );

    app.post(
      "/race",
      route(async (c) => {
        const body = (await readJson(c)) ?? {};
        const tag = typeof body.tag === "string" && body.tag ? body.tag : null;
        const name = typeof body.name === "string" && body.name ? body.name : null;
        if (!tag || !name) {
          return fail(c, 400, "TARGET_REQUIRED", "竞速需要一个真实的 tag 与附件名");
        }
        const settings = currentSettings();
        const raced = await chooseSource(sdk, { dataDir, settings, tag, asset: name });
        return c.json({
          ok: true,
          order: raced.order.map((item) => item.id),
          measured: raced.measured ?? null,
        });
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

  // ------------------------------------------------------------ 就绪日志

  logInfo(
    "oh-releases 已装载：dataDir=" + dataDir + "，库里 " + store.countVersions() + " 个版本，回填状态 " + store.getBackfillState(),
  );

  // 冷启动不预置任何版本：库空、backfill_state=0，等用户点回填或等轮询到点。
  // 只把设置补齐——缺项回落到默认值（默认镜像是空表里没有 probe 的初值）。
  const settings = currentSettings();
  if (!store.getState(STATE_SETTINGS, null)) {
    writeSettings(store, settings);
  }

  // 卡片页按钮上的未读点是宿主的运行态，App 重载后回到默认；库里还留着未读。
  // 这里重画一次，视图还没起来时它什么也不做，页面启动时会再要一次。
  void refreshCardActivity(sdk, store).catch((error) => {
    logWarn("oh-releases 未读状态点没写上：" + messageOf(error));
  });

  // 上一次运行时没下完的自动下载，开机后接着试（按存下来的退避）。
  void resumeInterruptedDownloads().catch((error) => {
    logWarn("接上中断的自动下载失败：" + messageOf(error));
  });

  // 上一次运行时没传完的发群任务：开机时对一次账。
  // 传输在协议端跑，进程重启后它可能早就传完了，库里那一行却还停在 uploading。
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
    .catch((error) => {
      logWarn("发群记录对账失败：" + messageOf(error));
    });
});

/** 源 id → 人话。mirror:0 这类按序号说。 */
function labelOfSource(id) {
  if (id === SOURCE_CDN) return "官方 CDN";
  if (id === SOURCE_GITHUB) return "GitHub";
  const match = /^mirror:(\d+)$/.exec(String(id ?? ""));
  return match ? "镜像 " + (Number(match[1]) + 1) : "下载源";
}

/**
 * 竞速取样：每条源开四路、每路 512 KiB。
 *
 * 不用单连接取样：实测同一个 CDN 单连接 0.84 MB/s、四连接聚合 1.45 MB/s，而另一条
 * 源单连接 0.35、四连接 2.06 —— 单连接会把两条的地位弄反。下载器本来就是分片并发，
 * 取样就得按并发的形态量。
 */
const RACE_CONNECTIONS = 4;
const RACE_SAMPLE_BYTES = 512 * 1024;
/** 单条候选的竞速时限。 */
const RACE_TIMEOUT_MS = 8000;
/** 竞速结果缓存多久：同一组源十分钟内不再重测。 */
const RACE_CACHE_TTL_MS = 10 * 60 * 1000;

const raceCache = new Map();

/**
 * 从一条源拉一段样本（一路连接），读到预期字节或流结束为止。
 */
async function readSample(sdk, url, start, length) {
  try {
    const response = await sdk.network.fetch(url, {
      method: "GET",
      headers: { range: `bytes=${start}-${start + length - 1}` },
      timeoutMs: RACE_TIMEOUT_MS,
    });
    if (response.status !== 200 && response.status !== 206) {
      try {
        await response.arrayBuffer();
      } catch {
        // 读不掉就算了。
      }
      return { ok: false, status: response.status, error: "HTTP " + response.status };
    }
    const reader = response.body && typeof response.body.getReader === "function" ? response.body.getReader() : null;
    if (!reader) {
      try {
        await response.arrayBuffer();
      } catch {
        // 同上。
      }
      return { ok: false, status: response.status, error: "响应没有流" };
    }
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value?.byteLength ?? 0;
      if (bytes >= length) break;
    }
    try {
      await reader.cancel();
    } catch {
      // 已经关了。
    }
    return { ok: true, bytes };
  } catch (error) {
    return { ok: false, error: messageOf(error) };
  }
}

/**
 * 测一条源的并发带宽。
 *
 * 四路同时拉，算聚合吞吐。任一路失败就当这条源不可用：404 或连接被拒时，
 * 另外几路也没意义。
 */
async function measureSource(sdk, candidate) {
  const started = nowMs();
  const parts = await Promise.all(
    Array.from({ length: RACE_CONNECTIONS }, (_, index) =>
      readSample(sdk, candidate.url, index * RACE_SAMPLE_BYTES, RACE_SAMPLE_BYTES),
    ),
  );
  const failed = parts.find((part) => !part.ok);
  if (failed) {
    return { ok: false, status: failed.status, error: failed.error, ms: Math.max(1, nowMs() - started) };
  }
  const bytes = parts.reduce((sum, part) => sum + part.bytes, 0);
  const ms = Math.max(1, nowMs() - started);
  return { ok: true, bytes, ms, bps: Math.round((bytes * 1000) / ms) };
}

/**
 * 多源竞速：同一份文件的所有线路同时起跑，快的排前面。
 *
 * 返回的 order 是完整队列：先测得的按带宽降序，失败或没测出来的接在后面。
 * 下载先试 order[0]，不行再试下一条。代价是每组候选（十分钟内第一次）多拉
 * 几份样本，结果按候选集合缓存。
 */
async function raceSources(sdk, { dataDir, candidates, poolLimit }) {
  const key = candidates.map((item) => item.id).join(">");
  const cached = raceCache.get(key);
  if (cached && nowMs() - cached.at < RACE_CACHE_TTL_MS) {
    const order = (cached.order ?? [])
      .map((id) => candidates.find((item) => item.id === id))
      .filter(Boolean);
    // 用户刚改过镜像列表时 ids 对不上，缓存作废。
    if (order.length === candidates.length) return { order, ok: true, cached: true };
  }

  let measured;
  try {
    // 交给常驻服务测：它用与下载相同的 http 栈。
    const results = await raceRemote(
      sdk,
      dataDir,
      candidates.map((item) => ({ id: item.id, url: item.url })),
      { poolLimit },
    );
    measured = candidates.map((candidate) => {
      const hit = results.find((item) => item.id === candidate.id);
      return { ...candidate, ...(hit ?? { ok: false, error: "没有结果" }) };
    });
  } catch (error) {
    // 服务起不来（授权、端口被占）：退回 AppHost 自己测。数值不代表下载通道，
    // 但各条在同一条件下比，排序仍能说明问题。
    measured = await Promise.all(
      candidates.map(async (candidate) => ({ ...candidate, ...(await measureSource(sdk, candidate)) })),
    );
  }

  const usable = measured.filter((item) => item.ok && item.bps > 0);
  usable.sort((a, b) => b.bps - a.bps);
  const rest = measured.filter((item) => !usable.includes(item));
  // 一条都没测出来时保持原顺序（官方 CDN 在前），让下载去报真实错误。
  const order = usable.length ? [...usable, ...rest] : candidates;

  raceCache.set(key, {
    at: nowMs(),
    order: order.map((item) => item.id),
    measured: measured.map((item) => ({ id: item.id, ok: item.ok, bps: item.bps ?? null })),
  });
  return { order, ok: usable.length > 0, measured };
}

/** 竞速缓存快照，供 /state 诊断：为什么会先走某个源。 */
function raceSnapshot() {
  const out = [];
  for (const [key, value] of raceCache) {
    out.push({ candidates: key, order: value.order ?? null, at: value.at, measured: value.measured ?? null });
  }
  return out;
}

/**
 * 决定这一份文件从哪下。
 *
 * 候选是官方 CDN、GitHub，以及用户加的镜像。竞速给出顺序，下载按序尝试。
 * CDN 上没有这个版本时它会 404，样本拉不回来，自然排到后面。
 */
async function chooseSource(sdk, { dataDir, settings, tag, asset }) {
  const candidates = raceCandidates({
    mirrors: settings.mirrors,
    owner: REPO_OWNER,
    repo: REPO_NAME,
    tag,
    asset,
  });
  const raced = await raceSources(sdk, {
    dataDir,
    candidates,
    poolLimit: Number(settings.poolLimit),
  });
  return {
    order: raced.order,
    source: raced.order[0].id,
    url: raced.order[0].url,
    raced: true,
    measured: raced.measured,
  };
}
