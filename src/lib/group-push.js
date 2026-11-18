/**
 * src/lib/group-push.js — 把某个版本的安装包传到 QQ 群的编排。
 *
 * 一段完整的发版推送有四步，每一步都可能失败，失败点不同、下一步也不同：
 *
 *   1. 本地要有文件    —— 没下过就先下（复用下载队列，不另开一条）
 *   2. 入队            —— 拿 job_id，这之后协议端在后台传，不再占用本 App
 *   3. 轮询进度        —— 每 2 秒问一次，直到 done / failed / canceled
 *   4. 群里发一句话    —— 只在真的有文件传上去时发，避免重复吆喝
 *
 * 状态落库（group_uploads 表），因为轮询会跨很多秒、App 也可能在中途重载；
 * 页面读库就知道每一份到哪一步了。
 *
 * 这里的依赖全部由调用方注入（sdk、store、下载、日志），所以离线也能跑测试，
 * 不必连真实的 QQ。
 */
import { describeAsset } from "./upstream.js";
import { groupUploadEnabled } from "./settings.js";
import { probeService, renderMessage, sendGroupForward, sendGroupText, startUpload, uploadJob } from "./group.js";

/** 进度轮询间隔：协议端的进度按已发送字节回报，2 秒够用又不吵。 */
const POLL_INTERVAL_MS = 2000;

/** 单个文件最长等多久。150 MB 安装包在慢链路上也要几分钟，给足 45 分钟。 */
const UPLOAD_TIMEOUT_MS = 45 * 60 * 1000;

/** 轮询本身失败的容忍次数：服务端偶发一次 502 不代表这次上传失败了。 */
const POLL_FAILURES_TOLERATED = 5;

/** 按后缀挑出要传的附件。规则与自动下载一致：后缀决定这是什么。 */
export function pickAssetsBySuffix(assets, suffixes) {
  const wanted = new Set(Array.isArray(suffixes) ? suffixes : []);
  if (wanted.size === 0) return [];
  return (assets || []).filter((asset) => {
    if (!asset || typeof asset.name !== "string" || !asset.name) return false;
    const described = describeAsset(asset.name, asset.size);
    if (!described.downloadable) return false;
    return wanted.has(described.suffix);
  });
}

/** 终态：这些状态不会再变，继续轮询没有意义。 */
const TERMINAL = new Set(["done", "failed", "canceled", "unknown"]);

/** 变更类型的显示顺序与名字。与 digest 里的 kind 一一对应。 */
const KIND_ORDER = ["feature", "fix", "improvement", "migration"];
const KIND_LABEL = { feature: "新功能", fix: "修复", improvement: "改进", migration: "迁移" };

/** 单个转发节点最多多少字。QQ 单条消息装得下更多，但一节太长就没人读了。 */
const NODE_TEXT_MAX = 1600;

/** digest 里的文案是 { zh, en }；中文优先，认不出就用空串。 */
function pickZh(value) {
  if (typeof value === "string") return value.trim();
  if (value && typeof value === "object" && typeof value.zh === "string") return value.zh.trim();
  return "";
}

/** 超长就截断，不把多字节字符切一半。 */
function clampText(text, max) {
  const value = String(text ?? "");
  if (value.length <= max) return value;
  return value.slice(0, max - 1) + "…";
}

/**
 * 把一个版本的更新内容摊成合并转发的节点。
 *
 * 节点的划分按“一节一个话题”：第一条是概览（版本、摘要、传上去的文件），
 * 之后每种变更类型一节。每节内容都是纯文本行，不搞嵌套格式——合并转发在
 * 手机上是逐条展开的，一条里塞满结构反而难读。
 *
 * 分节名写在**正文第一行**，不只写节点名：节点里同时带 uin 和 name，两边客户端的
 * 读法不一样——桌面端读 name，手机端先去解析 uin 对应的真实昵称，只有号认不出来时
 * 才回退用我们给的 name。我们挂的是机器人自己的真号，所以手机上作者一律显示成它的
 * 昵称，本节是什么必须让正文自己说清楚。节点名还是给上，桌面端靠它。
 *
 * 没有 items（早期版本没抽出来）时就只给概览那一节，不编内容。
 */
export function buildForwardNodes({ tag, version, summary, items, intro, senderName, senderUin }) {
  const uin = Number(senderUin) || 0;
  const label = version ? version : tag;
  const name = String(senderName ?? "HanaAgent").slice(0, 40);
  const nodes = [];

  const overview = [String(intro ?? "").trim(), pickZh(summary)].filter(Boolean).join("\n\n");
  if (overview) {
    nodes.push({
      name: label ? name + " " + label : name,
      uin,
      text: clampText(overview, NODE_TEXT_MAX),
    });
  }

  const list = Array.isArray(items) ? items : [];
  for (const kind of KIND_ORDER) {
    const group = list.filter((item) => item && item.kind === kind);
    if (!group.length) continue;
    const header = "【" + (KIND_LABEL[kind] ?? kind) + " · " + group.length + " 条】";
    const lines = [header];
    group.forEach((item, index) => {
      const title = pickZh(item.title);
      const brief = pickZh(item.summary);
      lines.push(index + 1 + ". " + (title || "（无标题）"));
      if (brief) lines.push(brief);
      for (const detail of Array.isArray(item.details) ? item.details : []) {
        const line = pickZh(detail);
        if (line) lines.push("· " + line);
      }
    });
    nodes.push({
      name: KIND_LABEL[kind] ?? kind,
      uin,
      text: clampText(lines.join("\n"), NODE_TEXT_MAX),
    });
  }

  return nodes;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {object} deps
 * @param {object} deps.sdk         宿主上下文（发服务请求、写日志）
 * @param {object} deps.store       库
 * @param {Function} deps.getSettings 读当前设置
 * @param {Function} deps.ensureLocalFile ({ tag, name }) => { ok, path, error, verified }
 * @param {Function} [deps.onEvent] (type, payload) => void  推给页面的进度事件
 * @param {Function} [deps.log]     (message) => void
 */
export function createGroupPusher({ sdk, store, getSettings, ensureLocalFile, onEvent, log }) {
  const emit = typeof onEvent === "function" ? onEvent : () => {};
  const warn = typeof log === "function" ? log : () => {};

  /** 同一个文件不要同时传两次：页面点了按钮，自动流程也可能同时到了这里。 */
  const inflight = new Map();

  function describeGroup() {
    const settings = getSettings();
    const group = settings.group || {};
    return { settings, group, enabled: groupUploadEnabled(settings) };
  }

  /** 写一行状态，并推一条事件。库里写失败不该让上传流程断掉。 */
  function record(patch) {
    try {
      const saved = store.saveGroupUpload(patch);
      return saved;
    } catch (error) {
      warn("群上传状态没写进库：" + (error && error.message ? error.message : String(error)));
      return null;
    }
  }

  /** 进度事件：页面据此刷新列表，不必自己轮询。 */
  function progressEvent(tag, name, state, extra) {
    emit("oh-releases:group-upload", { tag, name, state, ...(extra || {}) });
  }

  /**
   * 轮询一个任务到终态。
   *
   * 轮询请求本身失败（服务端抖一下、App 刚好被重载）不该把任务判死：任务还在
   * 协议端跑，隔一会儿再问就是了。连续失败到上限才认输。
   */
  async function pollUntilTerminal({ jobId, tag, name, groupId }) {
    const deadline = Date.now() + UPLOAD_TIMEOUT_MS;
    let failures = 0;
    let last = null;
    for (;;) {
      if (Date.now() > deadline) {
        return { state: "failed", error: "等待上传结果超时（" + Math.round(UPLOAD_TIMEOUT_MS / 60000) + " 分钟）" };
      }
      const job = await uploadJob(sdk, jobId);
      if (!job.ok) {
        failures += 1;
        if (failures >= POLL_FAILURES_TOLERATED) {
          return { state: "failed", error: "查上传进度失败：" + (job.message ?? job.code ?? "未知错误") };
        }
        await sleep(POLL_INTERVAL_MS);
        continue;
      }
      failures = 0;
      last = job;
      if (job.state === "running" || job.state === "queued") {
        record({
          tag,
          name,
          groupId,
          state: "uploading",
          jobId,
          sent: job.sent,
          total: job.total,
          updatedAt: Date.now(),
        });
        progressEvent(tag, name, "uploading", { sent: job.sent, total: job.total });
      }
      if (TERMINAL.has(job.state)) return job;
      await sleep(POLL_INTERVAL_MS);
    }
  }

  /**
   * 传一份文件。
   *
   * force 为真时即便库里记着 done 也重传：用户在页面上明确点了这一份，说明他
   * 想要群里再有一份（协议端会把同名文件标成 existed，不会真的重复占空间）。
   */
  async function pushAsset(tag, name, { source = "manual", force = false } = {}) {
    const { group, enabled } = describeGroup();
    if (!enabled) {
      return { ok: false, code: "GROUP_DISABLED", message: "还没有选群，或者一份安装包都没勾" };
    }
    const key = tag + "/" + name;
    if (inflight.has(key)) return { ok: true, started: false, already: true, key, message: "这份文件正在传" };

    const existing = store.getGroupUpload(tag, name);
    if (
      !force &&
      existing &&
      existing.state === "done" &&
      String(existing.groupId) === String(group.id)
    ) {
      return { ok: true, skipped: "already-uploaded", tag, name, fileId: existing.fileId };
    }

    const attempts = (existing && String(existing.groupId) === String(group.id) ? existing.attempts : 0) + 1;
    record({
      tag,
      name,
      groupId: group.id,
      state: "preparing",
      attempts,
      error: null,
      updatedAt: Date.now(),
    });
    progressEvent(tag, name, "preparing", {});

    const work = (async () => {
      // 1. 本地文件
      const local = await ensureLocalFile({ tag, name });
      if (!local || local.ok !== true) {
        const message = (local && local.message) || "拿不到本地文件";
        record({
          tag,
          name,
          groupId: group.id,
          state: "failed",
          attempts,
          error: message,
          updatedAt: Date.now(),
        });
        progressEvent(tag, name, "failed", { error: message });
        return { ok: false, code: "LOCAL_FILE_UNAVAILABLE", message, tag, name };
      }

      // 2. 入队
      const started = await startUpload(sdk, { groupId: group.id, file: local.path, name });
      if (!started.ok) {
        const message = started.message ?? "上传没能开始";
        record({
          tag,
          name,
          groupId: group.id,
          state: "failed",
          attempts,
          error: message,
          updatedAt: Date.now(),
        });
        progressEvent(tag, name, "failed", { error: message });
        return { ok: false, code: started.code ?? "UPLOAD_START_FAILED", message, tag, name };
      }
      record({
        tag,
        name,
        groupId: group.id,
        state: "uploading",
        jobId: started.jobId,
        total: started.total,
        attempts,
        error: null,
        updatedAt: Date.now(),
      });
      progressEvent(tag, name, "uploading", { jobId: started.jobId, total: started.total });

      // 3. 等它跑完
      const job = await pollUntilTerminal({ jobId: started.jobId, tag, name, groupId: group.id });
      if (job.state === "done") {
        const fileId = job.result && typeof job.result.file_id === "string" ? job.result.file_id : null;
        record({
          tag,
          name,
          groupId: group.id,
          state: "done",
          jobId: started.jobId,
          fileId,
          sent: job.sent,
          total: job.total,
          attempts,
          error: null,
          updatedAt: Date.now(),
        });
        progressEvent(tag, name, "done", { fileId });
        return { ok: true, tag, name, fileId, source, existed: job.result?.existed === true };
      }
      const message =
        job.error ??
        (job.state === "canceled" ? "上传被取消" : job.state === "unknown" ? "协议端已经不认识这个任务（可能重启过）" : "上传失败");
      record({
        tag,
        name,
        groupId: group.id,
        state: "failed",
        jobId: started.jobId,
        sent: job.sent,
        total: job.total,
        attempts,
        error: message,
        updatedAt: Date.now(),
      });
      progressEvent(tag, name, "failed", { error: message });
      return { ok: false, code: "UPLOAD_FAILED", message, tag, name };
    })();

    inflight.set(key, work);
    try {
      return await work;
    } finally {
      inflight.delete(key);
    }
  }

  /** 机器人自己的 uin 与昵称：合并转发的每个节点都挂它。 */
  let selfCache = null;
  async function resolveSelf() {
    if (selfCache && selfCache.uin > 0) return selfCache;
    const probe = await probeService(sdk);
    selfCache = { uin: Number(probe.uin) || 0, nickname: probe.nickname || "HanaAgent" };
    return selfCache;
  }

  /**
   * 在群里讲一句“新版来了”。
   *
   * 主路是合并转发：节点名自带分节（版本概览 / 新功能 / 修复 …），在手机上是
   * 可展开的一叠，比一大段文字好读，也不会把群聊刷成半屏。
   *
   * 拿不到自己的 uin（服务刚重启、还没登绿）或者转发被拒时退回一句话，
   * 至少让群里知道这版传上去了。
   */
  async function announce({ version, group, files }) {
    const intro =
      group.message && String(group.message).trim()
        ? renderMessage(group.message, {
            version: typeof version.version === "string" ? version.version : null,
            tag: version.tag,
            files: files.map((name) => "· " + name).join("\n"),
            summary: version.summary?.zh ?? "",
          })
        : "";

    const detail = store.getVersion(version.tag);
    const items = Array.isArray(version.items)
      ? version.items
      : Array.isArray(detail?.digest?.items)
        ? detail.digest.items
        : [];
    const uin = await resolveSelf();
    const nodes = buildForwardNodes({
      tag: version.tag,
      version: typeof version.version === "string" ? version.version : null,
      summary: version.summary?.zh ?? detail?.digest?.summary?.zh ?? "",
      items,
      intro,
      // 节点里的名字手机端会被真实昵称覆盖，所以直接用自己的昵称，
      // 桌面端看到的与手机端一致。
      senderName: uin.nickname,
      senderUin: uin.uin,
    });

    if (uin.uin > 0 && nodes.length > 0) {
      const sent = await sendGroupForward(sdk, group.id, nodes);
      if (sent.ok) return { ok: true, kind: "forward", resId: sent.resId ?? null, nodes: nodes.length };
      warn("合并转发没发出去，退回一句话：" + (sent.message ?? sent.code ?? "未知错误"));
    }

    if (!intro) return null;
    const sent = await sendGroupText(sdk, group.id, intro);
    return sent.ok
      ? { ok: true, kind: "text", messageId: sent.messageId ?? null }
      : { ok: false, code: sent.code ?? "SEND_FAILED", message: sent.message ?? "群里那句话没发出去" };
  }

  /**
   * 传一个版本里勾选的全部安装包，然后发一句话。
   *
   * 串行：协议端的上传通道是独占的，并发只会互相拖慢，而且这些文件本来就是
   * 同一个版本的配套件，没有并行必要。
   */
  async function pushVersion(version, { source = "auto" } = {}) {
    const { group, enabled } = describeGroup();
    if (!enabled) return { ok: false, code: "GROUP_DISABLED", tag: version?.tag ?? null };
    if (!version || typeof version.tag !== "string" || !version.tag) {
      return { ok: false, code: "TAG_REQUIRED", message: "缺少版本" };
    }
    const assets = pickAssetsBySuffix(version.assets, group.suffixes);
    if (!assets.length) {
      return { ok: true, tag: version.tag, skipped: "no-matching-asset", results: [] };
    }

    const results = [];
    for (const asset of assets) {
      results.push(await pushAsset(version.tag, asset.name, { source }));
    }

    const uploaded = results.filter((item) => item.ok && !item.skipped);
    const failed = results.filter((item) => !item.ok);

    // 4. 通知群：只在这次真的传上去东西时发。
    let announced = null;
    if (uploaded.length > 0) {
      announced = await announce({ version, group, files: uploaded.map((item) => item.name) });
      if (announced && announced.ok === false) warn("发版通知没发出去：" + (announced.message ?? ""));
    }

    return {
      ok: failed.length === 0,
      tag: version.tag,
      groupId: group.id,
      uploaded: uploaded.map((item) => item.name),
      failed: failed.map((item) => ({ name: item.name, message: item.message })),
      announced,
      results,
    };
  }

  return { pushVersion, pushAsset, enabled: () => describeGroup().enabled };
}
