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
import {
  resolveFolder,
  sendGroupText,
  startUpload,
  uploadJob,
} from "./group.js";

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

/** 资产分类，与卡片页那三组一致：双击能装的 / 解压能用的 / 其余配套件。 */
const INSTALLER_SUFFIXES = new Set(["exe", "msi", "dmg", "pkg", "deb", "rpm", "appimage"]);
const ARCHIVE_SUFFIXES = new Set(["zip", "tgz", "tar", "7z", "gz", "xz"]);

/** 单个节点最多多少字。节点就是一整条消息，太长在手机客户端会被截断。 */
const NODE_TEXT_MAX = 3000;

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

/** ISO 时间 → “2026-11-07 16:44”（本机时区）。解析不出来返回 null。 */
export function formatPublished(iso) {
  const ms = Date.parse(String(iso ?? ""));
  if (!Number.isFinite(ms)) return null;
  const at = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return (
    at.getFullYear() + "-" + pad(at.getMonth() + 1) + "-" + pad(at.getDate()) +
    " " + pad(at.getHours()) + ":" + pad(at.getMinutes())
  );
}

/** 字节数 → “525 MB”。与卡片页同一套 1024 进制。 */
export function formatSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const rounded = unit === 0 ? Math.round(value) : Math.round(value * 10) / 10;
  return rounded + " " + units[unit];
}

/**
 * 把一批行切成若干段，每段不超过字数上限。宁可多一条消息，也不切在半句话上。
 */
function packLines(lines, max = NODE_TEXT_MAX) {
  const out = [];
  let buffer = [];
  let used = 0;
  for (const line of lines) {
    const size = String(line).length + 1;
    if (used + size > max && buffer.length) {
      out.push(buffer.join("\n"));
      buffer = [];
      used = 0;
    }
    buffer.push(line);
    used += size;
  }
  if (buffer.length) out.push(buffer.join("\n"));
  return out;
}

/**
 * 把一个版本摊成几条纯文本消息，也就是 GitHub 发版说明的机读版。
 *
 * 一条消息一节，顺序与 Release 页一致：
 *   1. 版本标题、发布信息、摘要、各类计数
 *   2. 新功能 / 修复 / 改进 / 迁移，各一条（有才发）
 *   3. 最后一节 Assets：文件名与大小
 *
 * 为什么不用合并转发：节点里同时带 uin 和 name，手机端拿 uin 去解析真昵称，
 * 想给节点起名就只能编造一个号。几条普通消息没这个问题——谁发的就是谁发的。
 *
 * 数据全来自 digest：标题、摘要、条目、计数；文件大小取附件表。
 */
export function buildReleaseMessages({ tag, version, publishedAt, previousTag, summary, items, assets }) {
  const label = version ? version : tag;
  const list = Array.isArray(items) ? items : [];
  const messages = [];

  // ---- 第一节：标题与摘要
  const meta = [];
  const published = formatPublished(publishedAt);
  if (published) meta.push("发布于 " + published);
  if (previousTag) meta.push("上一版 " + previousTag);

  const overview = [];
  if (label) overview.push("HanaAgent " + label);
  if (meta.length) overview.push(meta.join(" ｜ "));
  const brief = pickZh(summary);
  if (brief) overview.push("", brief);
  const counts = [];
  for (const kind of KIND_ORDER) {
    const n = list.filter((item) => item && item.kind === kind).length;
    if (n > 0) counts.push((KIND_LABEL[kind] ?? kind) + " " + n);
  }
  if (counts.length) overview.push("", counts.join(" · "));
  messages.push(...packLines(overview));

  // ---- 变更：一种类型一条
  for (const kind of KIND_ORDER) {
    const group = list.filter((item) => item && item.kind === kind);
    if (!group.length) continue;
    const lines = [(KIND_LABEL[kind] ?? kind) + " · " + group.length + " 条"];
    group.forEach((item, index) => {
      const title = pickZh(item.title);
      const itemBrief = pickZh(item.summary);
      const marker = item.importance === "high" ? " ［重要］" : "";
      lines.push(index + 1 + ". " + (title || "（无标题）") + marker);
      if (itemBrief) lines.push(itemBrief);
      for (const detail of Array.isArray(item.details) ? item.details : []) {
        const line = pickZh(detail);
        if (line) lines.push("· " + line);
      }
    });
    messages.push(...packLines(lines));
  }

  // ---- 最后一节：Assets，扁平一列文件名 + 大小，与 Release 页面右下角一个意思
  const rows = (Array.isArray(assets) ? assets : []).filter((asset) => asset && typeof asset.name === "string" && asset.name);
  if (rows.length) {
    const ordered = [...rows].sort((a, b) => {
      const rank = (asset) => {
        const suffix = describeAsset(asset.name, asset.size).suffix;
        return INSTALLER_SUFFIXES.has(suffix) ? 0 : ARCHIVE_SUFFIXES.has(suffix) ? 1 : 2;
      };
      return rank(a) - rank(b) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    });
    const lines = ["Assets · " + ordered.length + " 个文件"];
    for (const row of ordered) {
      const size = formatSize(row.size);
      lines.push("· " + row.name + (size ? "  " + size : ""));
    }
    messages.push(...packLines(lines));
  }

  return messages.filter((text) => String(text).trim());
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
   * 文件夹名字 → id。
   *
   * 同一轮发版里多个文件共用一个目录，不该每份都去列一次根目录。成功的结果
   * 缓在内存里（目录名不常变），失败不缓存：用户可能刚在 QQ 里把文件夹建好。
   */
  let folderCache = null;
  async function folderFor(group) {
    const wanted = String(group.folder ?? "").trim();
    if (!wanted) return { ok: true, folderId: null, name: "" };
    if (folderCache && folderCache.groupId === String(group.id) && folderCache.name === wanted) {
      return folderCache.result;
    }
    const resolved = await resolveFolder(sdk, group.id, wanted);
    if (resolved.ok) {
      folderCache = { groupId: String(group.id), name: wanted, result: resolved };
    }
    return resolved;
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

      // 2. 目录：设置里填了群文件夹就先把它解成 id（不存在时试一次新建）
      const folder = await folderFor(group);
      if (!folder.ok) {
        record({
          tag,
          name,
          groupId: group.id,
          state: "failed",
          attempts,
          error: folder.message,
          updatedAt: Date.now(),
        });
        progressEvent(tag, name, "failed", { error: folder.message });
        return { ok: false, code: folder.code ?? "FOLDER_UNAVAILABLE", message: folder.message, tag, name };
      }

      // 3. 入队
      const started = await startUpload(sdk, {
        groupId: group.id,
        file: local.path,
        name,
        folder: folder.folderId,
      });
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

      // 4. 等它跑完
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

  /**
   * 在群里讲一遍新版。
   *
   * 一条消息一节：标题与摘要、各类变更、最后一条 Assets 清单。逐条发而不是
   * 合并转发——不用给节点编造作者，QQ 里就是机器人自己在说话。
   *
   * 两条之间留一点间隔：QQ 对短时间连发很敏感，连发容易被限流。
   */
  async function announce({ version, group }) {
    const detail = store.getVersion(version.tag);
    const digest = detail?.digest ?? {};
    const assets = Array.isArray(detail?.assets) && detail.assets.length > 0 ? detail.assets : version.assets ?? [];
    const items = Array.isArray(version.items)
      ? version.items
      : Array.isArray(digest.items)
        ? digest.items
        : [];

    const messages = buildReleaseMessages({
      tag: version.tag,
      version: typeof version.version === "string" ? version.version : null,
      publishedAt: digest.generatedAt ?? null,
      previousTag: detail?.previousTag ?? version.previousTag ?? null,
      summary: version.summary?.zh ?? digest.summary?.zh ?? "",
      items,
      assets,
    });
    if (!messages.length) return null;

    let sent = 0;
    for (const text of messages) {
      const result = await sendGroupText(sdk, group.id, text);
      if (!result.ok) {
        return {
          ok: false,
          code: result.code ?? "SEND_FAILED",
          message: result.message ?? "群消息没发出去",
          sent,
          total: messages.length,
        };
      }
      sent += 1;
      if (sent < messages.length) await sleep(900);
    }
    return { ok: true, kind: "text", messages: sent };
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
      announced = await announce({ version, group });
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
