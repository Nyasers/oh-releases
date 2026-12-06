/**
 * runtime/service.mjs — 常驻下载服务。
 *
 * 为什么要有它：原来一次下载起一个进程，各自的连接数各算各的，「总连接数」
 * 根本无从谈起。要让用户设的那个数真的是总数，所有任务必须在同一个进程里，
 * 共享同一个连接池。这个文件就是那个进程。
 *
 * ## 怎么被拉起
 *
 * App 侧 runtime.start({ entry:"runtime/service.mjs", service:{ port, readyMarker } })。
 * 宿主等 stdout 上出现 readyMarker 才认为服务就绪，之后 App 用
 * runtime.fetch(runtimeId, path, init) 调它 —— 那是唯一被授权的双向通道。
 *
 * ## 接口（都是 JSON）
 *
 *   GET  /status              连接池与所有任务的快照
 *   POST /enqueue             开始一个下载任务
 *   POST /cancel?key=...      取消并删掉半成品
 *   POST /pause?key=...       暂停（保留半成品，可续传）
 *   POST /resume?key=...      继续
 *   POST /pool                调总连接数
 *   POST /shutdown            退出
 *
 * ## 任务生命周期
 *
 * enqueue 之后立刻返回，下载在后台跑。状态保存在内存里，进度另外每秒写一次
 * 控制文件 —— 那是跨进程重启的唯一依据（这个进程被杀掉后，App 会重新拉起它，
 * 靠控制文件里的分片进度接着下）。
 */
import http from "node:http";
import https from "node:https";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { createPool } from "./pool.mjs";
import { runTask } from "./downloader.mjs";

const port = Number(process.argv[2]) || 46311;
const readyMarker = process.argv[3] ?? "OH_RELEASES_READY";

/**
 * Milky 动作转发：长任务留在本进程跑，App 只拿 jobId 来问结果。
 *
 * 为什么不在请求里等完：App 侧的 runtime.fetch 只有 30 秒，而上传一份安装包
 * 可能几分钟。先收下、后台跑、回头查，才能绕过那个上限。
 */
const milkyJobs = new Map();
let milkySeq = 0;

/** 总连接数的默认值与界。 */
const DEFAULT_LIMIT = 8;
const MAX_LIMIT = 1024;

const pool = createPool({ limit: DEFAULT_LIMIT, maxLimit: MAX_LIMIT });

/**
 * 所有任务会话。key 是 "<tag>/<文件名>"。
 *
 * @type {Map<string, {
 *   key: string, tag: string, name: string, destination: string,
 *   state: string, done: number, total: number|null,
 *   speed: number|null, connections: number,
 *   startedAt: number, finishedAt: number|null,
 *   error: object|null, path: string|null, verified: boolean,
 *   signal: {aborted: boolean, reason?: string},
 *   promise: Promise<void>|null,
 *   task: object,
 * }>}
 */
const sessions = new Map();

/** 速度采样：用最近几秒的增量算，不用「总量/总时长」——后者会把暂停时间也算进去。 */
const speedOf = (session) => session.speed;

function serialize(session) {
  const conns = pool.heldBy(session.key);
  /**
   * 对外状态。
   *
   * running 不够用：任务可能活着但一条连接也没拿到（别的任务占满了池），
   * 此时它并没有在下。这种“抢不到连接”要单独报出来，否则页面显示
   * “下载中”而连接数是 0，看起来像在空转。
   */
  let state = session.state;
  if (state === "running" && conns === 0) state = "waiting";

  return {
    key: session.key,
    tag: session.tag,
    name: session.name,
    state,
    done: session.done,
    total: session.total,
    speed: state === "running" ? speedOf(session) : null,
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
 * 启动一个任务。
 *
 * 已经在跑或已经下完的 key 不再重复启动：页面上重复点下载不该变成两个任务。
 */
function startSession(session) {
  if (session.promise) return session.promise;
  const startedAt = Date.now();
  session.startedAt = startedAt;
  session.state = "running";
  session.error = null;
  // 续传时清掉上一轮的收尾时间，否则页面会看到一个“运行中”却已有结束时刻的任务。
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
        session.error = { code: result?.code ?? "DOWNLOAD_FAILED", message: result?.error ?? "下载失败" };
      }
    })
    .catch((error) => {
      session.state = "failed";
      session.finishedAt = Date.now();
      session.error = { code: error?.code ?? "DOWNLOAD_FAILED", message: String(error?.message ?? error) };
    })
    .finally(() => {
      session.promise = null;
    });

  return session.promise;
}

// ---------------------------------------------------------------- HTTP

const json = (res, status, payload) => {
  const body = JSON.stringify(payload);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(body);
};

const readBody = (req) =>
  new Promise((resolve) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      // 请求体只有小对象，超过这个量一定不对，截断保护。
      if (raw.length > 1024 * 1024) req.destroy();
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({});
      }
    });
    req.on("error", () => resolve({}));
  });

const readJson = readBody;

// ---------------------------------------------------------------- 竞速

/**
 * 竞速取样：每条源开四路、每路 512 KiB，算聚合吞吐。
 *
 * 为什么放在这里而不是 App 里：AppHost 的 network.fetch 与下载器走的不是同一条
 * 网络路径，实测同一个地址两边差几十倍。竞速要预测的是下载器能拿到多少，所以
 * 必须用下载器这套 http 栈来量。
 */
const RACE_CONNECTIONS = 4;
const RACE_BYTES_PER_CONNECTION = 512 * 1024;
const RACE_TIMEOUT_MS = 8000;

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
    return { id: candidate.id, ok: false, ms: Math.max(1, Date.now() - started), error: String(error?.message ?? error) };
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const route = url.pathname.replace(/\/+$/, "") || "/";
  const key = url.searchParams.get("key") ?? "";

  try {
    // ---- Milky 动作转发 ----
    // App 进程建不了出站连接，协议端的动作调用就由这里代发。
    // 每次请求自带 url / token，不在进程里存状态：换了端口或重签凭证
    // 也不需要重启这个服务。
    if (route === "/milky/call" && req.method === "POST") {
      const body = await readJson(req);
      const target = String(body?.url ?? "").replace(/\/+$/, "");
      const token = String(body?.token ?? "");
      const api = String(body?.api ?? "");
      if (!target || !api) return json(res, 400, { ok: false, error: "url_and_api_required" });
      const id = `m${(++milkySeq).toString(36)}${Date.now().toString(36)}`;
      const size = Number(body?.size) || 0;
      const params = body?.params ?? {};
      const job = {
        id,
        state: "running",
        status: 0,
        body: "",
        error: null,
        startedAt: Date.now(),
        size,
        // 内部用：查上传进度时要打回同一个端点
        upstream: target,
        upstreamToken: token,
        fileName: String(params.file_name ?? ""),
      };
      milkyJobs.set(id, job);
      void (async () => {
        try {
          const upstream = await fetch(`${target}/api/${encodeURIComponent(api)}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(token ? { authorization: `Bearer ${token}` } : {}),
            },
            body: JSON.stringify(body?.params ?? {}),
            signal: AbortSignal.timeout(Number(body?.timeoutMs) || 45 * 60 * 1000),
          });
          job.status = upstream.status;
          job.body = await upstream.text();
          job.state = "done";
        } catch (error) {
          job.state = "failed";
          job.error = String(error?.message ?? error);
        } finally {
          job.finishedAt = Date.now();
        }
      })();
      return json(res, 200, { ok: true, jobId: id });
    }

    if (route === "/milky/job" && req.method === "GET") {
      const id = new URL(req.url, `http://127.0.0.1:${port}`).searchParams.get("id") ?? "";
      const job = milkyJobs.get(id);
      if (!job) return json(res, 200, { ok: false, error: "job_unknown" });
      // 已经完成的留十分钟：够 App 收尾，又不会把内存占着
      if (job.state !== "running" && Date.now() - (job.finishedAt ?? 0) > 10 * 60 * 1000) {
        milkyJobs.delete(id);
        return json(res, 200, { ok: false, error: "job_unknown" });
      }
      const { upstream, upstreamToken, fileName, ...visible } = job;
      // 上传时顺带问一次真进度：协议端把它从内部日志里捞出来放在 get_upload_progress
      if (job.state === "running" && upstream) {
        try {
          const probe = await fetch(`${upstream}/api/get_upload_progress`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(upstreamToken ? { authorization: `Bearer ${upstreamToken}` } : {}),
            },
            body: "{}",
            signal: AbortSignal.timeout(4000),
          });
          const data = await probe.json().catch(() => null);
          const progress = data?.data;
          // 只在确实在传同一个文件时采用，別把上一个任务的百分比搬过来
          if (progress?.active && (!fileName || progress.name === fileName)) {
            visible.percent = Math.max(0, Math.min(100, Number(progress.percent) || 0));
            visible.total = Number(progress.total) || visible.size || 0;
          }
        } catch {
          // 取不到进度不影响任务本身
        }
      }
      return json(res, 200, { ok: true, ...visible });
    }

    if (route === "/status" && req.method === "GET") {
      return json(res, 200, {
        ok: true,
        pool: pool.snapshot(),
        downloads: [...sessions.values()].map(serialize),
      });
    }

    if (route === "/race" && req.method === "POST") {
      const body = await readJson(req);
      const list = Array.isArray(body?.candidates)
        ? body.candidates.filter((item) => item && typeof item.url === "string" && item.url)
        : [];
      if (!list.length) return json(res, 400, { ok: false, error: "race 需要 candidates" });
      const results = await Promise.all(
        list.map((item) => measureCandidate({ id: String(item.id ?? item.url), url: item.url })),
      );
      return json(res, 200, { ok: true, results });
    }

    if (route === "/enqueue" && req.method === "POST") {
      const body = await readBody(req);
      const task = body?.task;
      if (!task || typeof task !== "object" || !task.url || !task.destination) {
        return json(res, 400, { ok: false, error: "enqueue 需要 task.url 与 task.destination" });
      }
      const taskKey = String(body.key ?? task.destination);
      const existing = sessions.get(taskKey);
      if (existing && (existing.state === "running" || existing.state === "paused")) {
        return json(res, 200, { ok: true, started: false, download: serialize(existing) });
      }

      const session = {
        key: taskKey,
        tag: String(body.tag ?? ""),
        name: String(body.name ?? path.basename(task.destination)),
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
      startSession(session);
      return json(res, 200, {
        ok: true,
        started: true,
        download: serialize(session),
        pool: pool.snapshot(),
      });
    }

    if (route === "/pause" && req.method === "POST") {
      const session = sessions.get(key);
      if (!session) return json(res, 404, { ok: false, error: "没有这个任务：" + key });
      if (session.state !== "running") {
        return json(res, 409, { ok: false, error: "任务当前状态是 " + session.state + "，不能暂停" });
      }
      session.signal.aborted = true;
      session.signal.reason = "pause";
      // 排队等许可的 worker 要立刻退出，不然它们会一直挂着占位置。
      pool.cancelWaiting(key);
      session.state = "paused";
      session.speed = null;
      return json(res, 200, { ok: true, download: serialize(session) });
    }

    if (route === "/resume" && req.method === "POST") {
      const session = sessions.get(key);
      if (!session) return json(res, 404, { ok: false, error: "没有这个任务：" + key });
      if (session.state !== "paused") {
        return json(res, 409, { ok: false, error: "任务当前状态是 " + session.state + "，不能继续" });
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
      return json(res, 200, { ok: true, download: serialize(session) });
    }

    if (route === "/cancel" && req.method === "POST") {
      const session = sessions.get(key);
      if (!session) return json(res, 404, { ok: false, error: "没有这个任务：" + key });
      const wasRunning = session.state === "running";
      session.signal.aborted = true;
      session.signal.reason = "cancel";
      pool.cancelWaiting(key);
      session.state = "canceled";
      session.speed = null;
      session.finishedAt = Date.now();
      // 取消意味着"不要这个文件了"：等 worker 收尾再删半成品，
      // 不然它们还在写，删了会被重新创建出来。
      const previous = session.promise;
      const cleanup = async () => {
        if (wasRunning && previous) {
          try {
            await previous;
          } catch {
            // 已经结束。
          }
        }
        // 半成品与控制文件一起清。只删 .part 会留下一份“看起来还能续传”
        // 的进度记录，下次下同一个文件时会按它去接，而文件已经不在了。
        for (const suffix of [".part", ".part.json"]) {
          rmSync(session.destination + suffix, { force: true });
        }
        if (typeof session.task?.controlPath === "string" && session.task.controlPath) {
          rmSync(session.task.controlPath, { force: true });
        }
      };
      await cleanup();
      return json(res, 200, { ok: true, download: serialize(session) });
    }

    if (route === "/pool" && req.method === "POST") {
      const body = await readBody(req);
      const limit = pool.setLimit(body?.limit);
      return json(res, 200, { ok: true, pool: pool.snapshot(), limit });
    }

    if (route === "/shutdown" && req.method === "POST") {
      pool.close();
      json(res, 200, { ok: true });
      // 给响应一点时间发出去再退。
      setTimeout(() => process.exit(0), 50);
      return undefined;
    }

    return json(res, 404, { ok: false, error: "没有这个接口：" + route });
  } catch (error) {
    return json(res, 500, { ok: false, error: String(error?.message ?? error) });
  }
});

server.listen(port, "127.0.0.1", () => {
  // 宿主在等这一行。格式不敏感，出现这个词就算就绪。
  process.stdout.write(readyMarker + " " + port + "\n");
});

// 进程收到终止信号时把它当正常的收尾：已经写下的分片进度会留在控制文件里。
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    for (const session of sessions.values()) {
      if (session.state === "running") {
        session.signal.aborted = true;
        session.signal.reason = "pause";
      }
    }
    pool.close();
    process.exit(0);
  });
}

export { server, sessions, pool };
