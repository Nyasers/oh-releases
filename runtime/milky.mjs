/**
 * runtime/milky.mjs — 协议端动作的转发与进度查询。
 *
 * 为什么要有这一层：上传一份安装包可能几分钟。App 侧的 runtime.fetch 上限 30 秒，
 * 而这里是同一进程里的调用，没有这条限制；但进度还得「边传边问」，所以请求先进
 * 队列、后台跑，调用方只拿 jobId 回头查。
 *
 * 调用方（src/lib/group.js）通过 sdk.runtime.fetch 的形状接进来：身体里的 sdk 是
 * 一个适配器，把 "/milky/call" 与 "/milky/job" 直接映射到这里的两个方法。
 */
const DEFAULT_TIMEOUT_MS = 45 * 60 * 1000;

/** 终态任务留多久：够调用方收尾，又不会把内存占着。 */
const FINISHED_TTL_MS = 10 * 60 * 1000;

/**
 * @param {object} [options]
 * @param {(reason: string) => void} [options.onUpstreamTrouble] 上游拒绝凭证或连不上时回调
 */
export function createMilky({ onUpstreamTrouble } = {}) {
  /** @type {Map<string, object>} */
  const jobs = new Map();
  let sequence = 0;

  const trouble = (reason) => {
    try {
      onUpstreamTrouble?.(reason);
    } catch {
      // 通知失败不影响任务本身
    }
  };

  /**
   * 起一次动作。长任务立刻返回 jobId，真正的请求在后台跑。
   *
   * 每次请求自带 url / token：换端口或重签凭证不需要重启进程。
   */
  function start({ url, token, api, params, size, timeoutMs } = {}) {
    const target = String(url ?? "").replace(/\/+$/, "");
    const name = String(api ?? "");
    if (!target || !name) return { ok: false, error: "url_and_api_required" };

    const id = `m${(++sequence).toString(36)}${Date.now().toString(36)}`;
    const job = {
      id,
      state: "running",
      status: 0,
      body: "",
      error: null,
      startedAt: Date.now(),
      size: Number(size) || 0,
      // 内部用：查上传进度还要打回同一个端点
      upstream: target,
      upstreamToken: String(token ?? ""),
      fileName: String(params?.file_name ?? ""),
    };
    jobs.set(id, job);

    void (async () => {
      try {
        const upstream = await fetch(`${target}/api/${encodeURIComponent(name)}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(job.upstreamToken ? { authorization: `Bearer ${job.upstreamToken}` } : {}),
          },
          body: JSON.stringify(params ?? {}),
          signal: AbortSignal.timeout(Number(timeoutMs) || DEFAULT_TIMEOUT_MS),
        });
        job.status = upstream.status;
        job.body = await upstream.text();
        job.state = "done";
        if (upstream.status === 401 || upstream.status === 403) trouble("unauthorized:" + upstream.status);
      } catch (error) {
        job.state = "failed";
        job.error = String(error?.message ?? error);
        trouble("transport:" + job.error);
      } finally {
        job.finishedAt = Date.now();
      }
    })();

    return { ok: true, jobId: id };
  }

  /**
   * 问一次任务。顺带问一次真进度：协议端把它从内部日志里捞出来放在
   * get_upload_progress，只在确实在传同一个文件时采用。
   */
  async function job(jobId) {
    const id = String(jobId ?? "");
    const found = jobs.get(id);
    if (!found) return { ok: false, error: "job_unknown" };
    if (found.state !== "running" && Date.now() - (found.finishedAt ?? 0) > FINISHED_TTL_MS) {
      jobs.delete(id);
      return { ok: false, error: "job_unknown" };
    }

    const { upstream, upstreamToken, fileName, ...visible } = found;
    if (found.state === "running" && upstream) {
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
        // 只在确实在传同一个文件时采用，别把上一个任务的百分比搬过来
        if (progress?.active && (!fileName || progress.name === fileName)) {
          visible.percent = Math.max(0, Math.min(100, Number(progress.percent) || 0));
          visible.total = Number(progress.total) || visible.size || 0;
        }
      } catch {
        // 取不到进度不影响任务本身
      }
    }
    return { ok: true, ...visible };
  }

  return { start, job };
}
