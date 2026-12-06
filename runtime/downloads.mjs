/**
 * runtime/downloads.mjs — 下载会话与连接池（进程内唯一的一份）。
 *
 * 为什么所有任务挤在一个进程里：用户设的「总连接数」是所有任务加起来的数，
 * 跨进程没法共享。这个模块就是那份额度的所在地，同进程里的任务争同一张池。
 *
 * 任务状态只在内存里；跨重启能恢复的是「文件层面的续传」（下载器写下的
 * .part.json 分片进度），不是任务列表。页面看到的列表刷新后会清空——那是有意
 * 的取舍：落盘任务表要处理版本迁移与并发写，而这里的任务都是当场点的。
 */
import http from "node:http";
import https from "node:https";
import { rmSync } from "node:fs";
import path from "node:path";

/** 候选取样：每条源开四路、每路 512 KiB。 */
const RACE_CONNECTIONS = 4;
const RACE_BYTES_PER_CONNECTION = 512 * 1024;
const RACE_TIMEOUT_MS = 8000;

/**
 * @param {object} options
 * @param {object} options.pool  连接池（runtime/pool.mjs）
 * @param {Function} options.runTask 下载器入口（runtime/downloader.mjs 的 runTask）
 */
export function createDownloads({ pool, runTask }) {
  /**
   * 所有任务会话。key 是 "<tag>/<文件名>"。
   *
   * @type {Map<string, object>}
   */
  const sessions = new Map();

  /**
   * 对外状态。
   *
   * running 不够用：任务可能活着但一条连接也没拿到（别的任务占满了池），此时它
   * 并没有在下。这种「抢不到连接」要单独报出来，否则页面显示「下载中」而连接数
   * 是 0，看起来像在空转。
   */
  function serialize(session) {
    const conns = pool.heldBy(session.key);
    let state = session.state;
    if (state === "running" && conns === 0) state = "waiting";

    return {
      key: session.key,
      tag: session.tag,
      name: session.name,
      state,
      done: session.done,
      total: session.total,
      speed: state === "running" ? session.speed : null,
      connections: conns,
      startedAt: session.startedAt,
      finishedAt: session.finishedAt,
      error: session.error,
      path: session.path,
      verified: session.verified,
      destination: session.destination,
      // [start, length, written] 的数组；单连接下载时为空。
      segments: Array.isArray(session.segments) ? session.segments : null,
    };
  }

  /**
   * 启动一个任务。已经在跑或已经下完的 key 不再重复启动：页面上重复点下载不该
   * 变成两个任务。
   */
  function startSession(session) {
    if (session.promise) return session.promise;
    session.startedAt = Date.now();
    session.state = "running";
    session.error = null;
    // 续传时清掉上一轮的收尾时间，否则页面会看到一个「运行中」却已有结束时刻的任务。
    session.finishedAt = null;
    session.signal = { aborted: false };

    // 速度采样窗口。
    let lastSampleAt = Date.now();
    let lastSampleDone = session.done || 0;
    let smoothed = 0;

    session.promise = runTask(
      session.task,
      (record) => {
        if (record.type === "progress") {
          if (Number.isFinite(record.done)) session.done = record.done;
          if (Number.isFinite(record.total)) session.total = record.total;
          // 分片布局直接透传：页面要把每片画在它的文件位置上。
          if (Array.isArray(record.segments)) session.segments = record.segments;
          const now = Date.now();
          const dt = now - lastSampleAt;
          if (dt >= 500) {
            const instant = ((session.done - lastSampleDone) * 1000) / dt;
            // 指数平滑：网络速度抖得厉害，直接显示瞬时值会一直跳。
            smoothed = smoothed ? smoothed * 0.6 + instant * 0.4 : instant;
            session.speed = Math.max(0, Math.round(smoothed));
            lastSampleAt = now;
            lastSampleDone = session.done;
          }
        } else if (record.type === "done") {
          session.speed = null;
        }
      },
      { pool, taskKey: session.key, signal: session.signal },
    )
      .then((result) => {
        session.finishedAt = Date.now();
        session.speed = null;
        if (result?.stopped) {
          // 暂停/取消：状态由调用方设定，这里不覆盖。
          return;
        }
        if (result?.ok) {
          session.state = "completed";
          session.path = result.path ?? null;
          session.verified = result.verified === true;
          if (Number.isFinite(result.bytes)) session.done = result.bytes;
          session.done = session.total ?? session.done;
        } else {
          session.state = "failed";
          session.error = {
            code: result?.code ?? "DOWNLOAD_FAILED",
            message: result?.error ?? "下载失败",
          };
        }
      })
      .catch((error) => {
        session.state = "failed";
        session.finishedAt = Date.now();
        session.error = {
          code: error?.code ?? "DOWNLOAD_FAILED",
          message: String(error?.message ?? error),
        };
      })
      .finally(() => {
        session.promise = null;
      });

    return session.promise;
  }

  function status() {
    return { pool: pool.snapshot(), downloads: [...sessions.values()].map(serialize) };
  }

  /** 入队一个下载。已在跑或已暂停的 key 直接把手上的那份给出去。 */
  function enqueue({ key, tag, name, task }) {
    if (!task || typeof task !== "object" || !task.url || !task.destination) {
      return { ok: false, status: 400, error: "enqueue 需要 task.url 与 task.destination" };
    }
    const taskKey = String(key ?? task.destination);
    const existing = sessions.get(taskKey);
    if (existing && (existing.state === "running" || existing.state === "paused")) {
      return { ok: true, started: false, download: serialize(existing) };
    }

    const session = {
      key: taskKey,
      tag: String(tag ?? ""),
      name: String(name ?? path.basename(task.destination)),
      destination: task.destination,
      state: "queued",
      done: 0,
      total: Number.isFinite(Number(task.totalBytes)) ? Number(task.totalBytes) : null,
      speed: null,
      startedAt: Date.now(),
      finishedAt: null,
      error: null,
      path: null,
      verified: false,
      signal: { aborted: false },
      promise: null,
      task,
      segments: null,
    };
    sessions.set(taskKey, session);
    // 不 await：enqueue 要立刻返回，下载在后台跑。
    void startSession(session);
    return { ok: true, started: true, download: serialize(session), pool: pool.snapshot() };
  }

  function pause(key) {
    const session = sessions.get(key);
    if (!session) return { ok: false, status: 404, error: "没有这个任务：" + key };
    if (session.state !== "running") {
      return { ok: false, status: 409, error: "任务当前状态是 " + session.state + "，不能暂停" };
    }
    session.signal.aborted = true;
    session.signal.reason = "pause";
    // 排队等许可的 worker 要立刻退出，不然它们会一直挂着占位置。
    pool.cancelWaiting(key);
    session.state = "paused";
    session.speed = null;
    return { ok: true, download: serialize(session) };
  }

  async function resume(key) {
    const session = sessions.get(key);
    if (!session) return { ok: false, status: 404, error: "没有这个任务：" + key };
    if (session.state !== "paused") {
      return { ok: false, status: 409, error: "任务当前状态是 " + session.state + "，不能继续" };
    }
    // 等上一轮的 worker 真正收尾再起新的，否则两个会话会同时写同一个 .part。
    const previous = session.promise;
    if (previous) {
      try {
        await previous;
      } catch {
        // 已经结束。
      }
    }
    startSession(session);
    return { ok: true, download: serialize(session) };
  }

  async function cancel(key) {
    const session = sessions.get(key);
    if (!session) return { ok: false, status: 404, error: "没有这个任务：" + key };
    const wasRunning = session.state === "running";
    session.signal.aborted = true;
    session.signal.reason = "cancel";
    pool.cancelWaiting(key);
    session.state = "canceled";
    session.speed = null;
    session.finishedAt = Date.now();

    // 取消意味着「不要这个文件了」：等 worker 收尾再删半成品，不然它们还在写，
    // 删了会被重新创建出来。控制文件一起清：只删 .part 会留下一份「看起来还能
    // 续传」的进度记录，下次下同一个文件时会按它去接，而文件已经不在了。
    const previous = session.promise;
    if (wasRunning && previous) {
      try {
        await previous;
      } catch {
        // 已经结束。
      }
    }
    for (const suffix of [".part", ".part.json"]) {
      rmSync(session.destination + suffix, { force: true });
    }
    if (typeof session.task?.controlPath === "string" && session.task.controlPath) {
      rmSync(session.task.controlPath, { force: true });
    }
    return { ok: true, download: serialize(session) };
  }

  function setLimit(limit) {
    return { pool: pool.snapshot(), limit: pool.setLimit(limit) };
  }

  // ---------------------------------------------------------------- 竞速

  /** 发一个带 Range 的 GET，跟随重定向，只把响应头交回去。 */
  function openRange(url, { start, end, timeoutMs = RACE_TIMEOUT_MS, redirects = 0 } = {}) {
    return new Promise((resolve, reject) => {
      let target;
      try {
        target = new URL(url);
      } catch {
        reject(new Error("地址不合法：" + url));
        return;
      }
      const mod = target.protocol === "https:" ? https : http;
      const req = mod.request(
        target,
        {
          method: "GET",
          // identity：不要压缩，否则统计到的字节跟实际下载不是一回事。
          headers: { range: `bytes=${start}-${end}`, "accept-encoding": "identity" },
          timeout: timeoutMs,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          const location = res.headers.location;
          if ([301, 302, 303, 307, 308].includes(status) && location && redirects < 3) {
            res.resume();
            const next = new URL(location, target).toString();
            openRange(next, { start, end, timeoutMs, redirects: redirects + 1 }).then(resolve, reject);
            return;
          }
          resolve({ status, res });
        },
      );
      req.on("timeout", () => req.destroy(new Error("超时")));
      req.on("error", reject);
      req.end();
    });
  }

  /** 一路连接：收完这段字节就撒手。 */
  async function readOne(url, start, end) {
    const { status, res } = await openRange(url, { start, end });
    if (status !== 200 && status !== 206) {
      res.resume();
      throw new Error("HTTP " + status);
    }
    let bytes = 0;
    await new Promise((resolve, reject) => {
      res.on("data", (chunk) => {
        bytes += chunk.length;
      });
      res.on("end", resolve);
      res.on("error", reject);
      res.on("aborted", () => reject(new Error("连接被对端中断")));
    });
    return bytes;
  }

  /** 测一条源：四路并发，报聚合带宽。 */
  async function measureCandidate(candidate) {
    const started = Date.now();
    try {
      const parts = await Promise.all(
        Array.from({ length: RACE_CONNECTIONS }, (_, index) => {
          const start = index * RACE_BYTES_PER_CONNECTION;
          return readOne(candidate.url, start, start + RACE_BYTES_PER_CONNECTION - 1);
        }),
      );
      const bytes = parts.reduce((sum, n) => sum + n, 0);
      const ms = Math.max(1, Date.now() - started);
      return { id: candidate.id, ok: true, bytes, ms, bps: Math.round((bytes * 1000) / ms) };
    } catch (error) {
      return {
        id: candidate.id,
        ok: false,
        ms: Math.max(1, Date.now() - started),
        error: String(error?.message ?? error),
      };
    }
  }

  /**
   * 竞速取样。
   *
   * 为什么在这里而不是在 App 主进程：AppHost 的 network.fetch 与下载器走的不是
   * 同一条网络路径，实测同一个地址两边差几十倍。竞速要预测的是下载器能拿到多少，
   * 所以必须用下载器这套 http 栈来量。
   */
  async function race(candidates) {
    const list = Array.isArray(candidates)
      ? candidates.filter((item) => item && typeof item.url === "string" && item.url)
      : [];
    if (!list.length) return { ok: false, status: 400, error: "race 需要 candidates" };
    const results = await Promise.all(
      list.map((item) => measureCandidate({ id: String(item.id ?? item.url), url: item.url })),
    );
    return { ok: true, results };
  }

  function shutdown() {
    for (const session of sessions.values()) {
      if (session.state === "running") {
        session.signal.aborted = true;
        session.signal.reason = "pause";
      }
    }
    pool.close();
  }

  return { status, enqueue, pause, resume, cancel, setLimit, race, shutdown, sessions };
}
