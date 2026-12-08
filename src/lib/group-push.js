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
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { describeAsset, releaseUrl } from "./upstream.js";
import { groupUploadEnabled } from "./settings.js";
import {
  listGroupFiles,
  probeService,
  resolveFolder,
  sendGroupForward,
  sendGroupText,
  startUpload,
  toMilkyMessages,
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

/** 变更类型的名字。与 digest 里的 kind 一一对应。 */
const KIND_LABEL = { feature: "新功能", fix: "修复", improvement: "改进", migration: "迁移" };

/** 单个节点最多多少字。节点就是一整条消息，太长在手机客户端会被截断。 */
const NODE_TEXT_MAX = 3000;

/** 一条变更的概括最多多少字：卡片上只放一句，细节在 Release 页面里。 */
const ITEM_BRIEF_MAX = 160;

/** digest 里的文案是 { zh, en }；中文优先，认不出就用空串。 */
function pickZh(value) {
  if (typeof value === "string") return value.trim();
  if (value && typeof value === "object" && typeof value.zh === "string") return value.zh.trim();
  return "";
}

/** 变更卡里描述的上限。卡片页的条目描述一般两百字内，给得下就不截。 */
const ITEM_DETAIL_MAX = 600;

/** 超长就截断，不把多字节字符切一半。 */
function clampText(text, max) {
  const value = String(text ?? "");
  if (value.length <= max) return value;
  return value.slice(0, max - 1) + "…";
}

/** ISO 时间 → “2026-11-07 16:44”（本机时区）。解析不出来返回 null。 */
function formatDateTime(iso) {
  const ms = Date.parse(String(iso ?? ""));
  if (!Number.isFinite(ms)) return null;
  const at = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return (
    at.getFullYear() + "-" + pad(at.getMonth() + 1) + "-" + pad(at.getDate()) +
    " " + pad(at.getHours()) + ":" + pad(at.getMinutes())
  );
}

/** 字节数 → “390.5 MB”。0 或非法值返回 null。 */
function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return null;
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = n;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return (unit === 0 ? Math.round(value).toString() : value.toFixed(1)) + " " + units[unit];
}

/** 上一版的 tag：版本记录里没有就退回 digest 里那份。 */
function previousTagOf(version, detail) {
  const value = version?.previousTag ?? detail?.previousTag ?? null;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** ISO 时间 → unix 秒。合并转发的节点时间要的是秒，不是毫秒。 */
function unixSeconds(iso) {
  const ms = Date.parse(String(iso ?? ""));
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

/**
 * 一张卡的正文：摘要、变更详情、链接。
 *
 * 摘要卡与汇总卡共用这套：第一条把这场更新讲清楚，第二条收着全部变更，
 * 最后一条是 Release 页面。汇总卡在前三条后面再加一条文件列表。
 *
 * 作者就是机器人自己：每个节点的 name 都写它的昵称。版本号由卡片标题带着，
 * 发布时间由卡片顶部带着，正文里不重复。
 *
 * 每个节点的时间都写成这一版的发布时间，而不是转发的发送时间。
 */
export function buildSummaryNodes({
  tag,
  version,
  publishedAt,
  summary,
  items,
  senderName,
  senderUin,
  news,
}) {
  const uin = Number(senderUin) || 0;
  const name = String(senderName ?? "HanaAgent").slice(0, 40);
  const nodes = [];
  // 节点的发送时间统一用这一版的发布时间。缺时间就不填，协议端会用自己的当前时间。
  const stamp = unixSeconds(publishedAt);
  const at = stamp ? { time: stamp } : {};

  // ---- 第一条：这版干了什么
  const brief = pickZh(summary);
  if (brief) nodes.push({ name, uin, ...at, text: clampText(brief, NODE_TEXT_MAX) });

  // ---- 第二条：变更整组收一层
  const list = (Array.isArray(items) ? items : []).filter(Boolean);
  if (list.length) nodes.push(changeClusterNode(list, { name, uin, at, news }));

  // ---- 第三条：这一版在 GitHub 上的页面
  const link = linkNode(tag, { name, uin, at });
  if (link) nodes.push(link);

  return nodes;
}

/** 一张小卡里的消息：Milky 的转发消息形状。 */
function cardMessage(segments, { name, uin, at }) {
  return { user_id: uin, sender_name: name, ...(at.time ? { time: at.time } : {}), segments };
}

/** 一条只包一层 forward 段的节点：列表里显示它自己那张小卡，点开才是内容。 */
function cardNode({ messages, title, preview, summary, name, uin, at }) {
  const data = { messages };
  if (title) data.title = title;
  if (preview && preview.length) data.preview = preview.slice(0, 4);
  if (summary) data.summary = summary;
  return { name, uin, ...at, segments: [{ type: "forward", data }] };
}

/**
 * 一条变更 → 一张小卡。
 *
 * 卡面是标题与一行类型标签（重要的跟在后面写成“新功能 (重要)”），展开后是标题、正文，
 * 有补充说明再跟上（卡片页里那个折叠块）。只在两端标重要性：大部分变更都是中间档，
 * 逐条挂一个没用的徽标只是噪声。
 */
function changeCardNode(item, { name, uin, at }) {
  const kindLabel = KIND_LABEL[item.kind] ?? item.kind ?? "变更";
  const title = pickZh(item.title) || kindLabel;
  const brief = clampText(pickZh(item.summary), ITEM_DETAIL_MAX);
  const importance = typeof item.importance === "string" ? item.importance : "";
  const tag = importance === "high" ? kindLabel + " (重要)" : importance === "low" ? kindLabel + " (次要)" : kindLabel;
  const details = (Array.isArray(item.details) ? item.details : []).map((detail) => pickZh(detail)).filter(Boolean);
  const preview = [tag];
  const messages = [cardMessage([{ type: "text", data: { text: title } }], { name, uin, at })];
  if (brief) messages.push(cardMessage([{ type: "text", data: { text: brief } }], { name, uin, at }));
  if (details.length) {
    const text = clampText(details.map((detail) => "· " + detail).join("\n"), ITEM_DETAIL_MAX);
    messages.push(cardMessage([{ type: "text", data: { text } }], { name, uin, at }));
  }
  return cardNode({ messages, title, preview, name, uin, at });
}

/** 变更整组收一层：总卡标题固定，预览与摘要卡一致，里面一条一张小卡。 */
function changeClusterNode(items, { name, uin, at, news }) {
  const cards = items.map((item) => changeCardNode(item, { name, uin, at }));
  const flat = items.map((item) => {
    const kindLabel = KIND_LABEL[item.kind] ?? item.kind ?? "变更";
    const title = pickZh(item.title);
    const desc = pickZh(item.summary);
    const details = (Array.isArray(item.details) ? item.details : []).map((detail) => pickZh(detail)).filter(Boolean);
    return ["[" + kindLabel + "]" + (title ? " " + title : ""), desc, ...details.map((detail) => "· " + detail)]
      .filter(Boolean)
      .join("\n");
  });
  return {
    name,
    uin,
    ...at,
    text: clampText(changeListText(flat), NODE_TEXT_MAX),
    segments: [
      {
        type: "forward",
        data: {
          messages: toMilkyMessages(cards),
          title: "变更详情",
          preview: (Array.isArray(news) ? news : []).slice(0, 4),
        },
      },
    ],
  };
}

/** 这一版在 GitHub 上的页面：裸链接，QQ 里会变成可点的蓝色链接。 */
function linkNode(tag, { name, uin, at }) {
  const tagText = typeof tag === "string" ? tag.trim() : "";
  if (!tagText) return null;
  return { name, uin, ...at, text: clampText(releaseUrl(tagText), NODE_TEXT_MAX) };
}

/**
 * 文件名的短名：切掉产品名与版本号，只留平台、架构与扩展名。
 *
 * HanaAgent-1.6.40-beta-Windows-x64.exe → Windows-x64.exe
 * 按版本号切，单个文件也能用，不靠同类文件的公共前缀。切不出来就用完整名。
 */
function shortNameOf(name, version) {
  const full = String(name ?? "");
  const v = String(version ?? "").trim().replace(/^v/i, "");
  if (!v) return full;
  const idx = full.toLowerCase().indexOf(v.toLowerCase());
  if (idx < 0) return full;
  const rest = full.slice(idx + v.length).replace(/^[-_.]+/, "");
  return rest.length >= 4 && !rest.startsWith(".") ? rest : full;
}

/**
 * 一份文件 → 一张小卡：卡面标题是短名，预览三行是完整名、hash 与大小。
 *
 * 点开里面固定三条：文件名、hash、文件卡。文件卡放最后，前面两行先把“这是哪一份、
 * 对不对”交代完。
 */
function fileCardNode(file, { name, uin, at, version }) {
  const size = formatBytes(file.size);
  const messages = [cardMessage([{ type: "text", data: { text: file.name } }], { name, uin, at })];
  if (typeof file.sha256 === "string" && file.sha256) {
    messages.push(cardMessage([{ type: "text", data: { text: "sha256 " + file.sha256 } }], { name, uin, at }));
  }
  if (file.file_id && file.md5) {
    messages.push(
      cardMessage(
        [{ type: "file", data: { file_id: file.file_id, name: file.name, size: Number(file.size) || 0, md5: file.md5 } }],
        { name, uin, at },
      ),
    );
  } else {
    const lines = ["已传到群文件"];
    if (size) lines.push(size);
    messages.push(cardMessage([{ type: "text", data: { text: lines.join("\n") } }], { name, uin, at }));
  }
  return cardNode({
    messages,
    title: shortNameOf(file.name, version),
    preview: [file.name, ...(file.sha256 ? ["sha256 " + file.sha256] : []), ...(size ? [size] : [])],
    name,
    uin,
    at,
  });
}

/** 变更整组退成普通消息时的文字：一条一段，类型与标题在前，正文与补充说明在后。 */
function changeListText(changes) {
  return changes
    .map((text) => String(text ?? "").trim())
    .filter(Boolean)
    .join("\n\n");
}

/**
 * 文件卡（汇总卡）：一条卡说清这一版。
 *
 * 顶层固定四条，多一版变更也不会让群卡变胖：
 *   1. 摘要：这版干了什么，整段铺开
 *   2. 变更：整组收一层，展开后每条一张小卡（标题 + 标签，再展开才是描述）
 *   3. 文件：整组收一层，展开后每份一对 file 段与 sha256
 *   4. 链接：这一版在 GitHub 上的页面
 *
 * 每条节点同时带 text：嵌套发不出去时退成普通消息，这一条仍有东西可发。
 */
export function buildFileNodes({ publishedAt, files, senderName, senderUin, summary, items, tag, news, version }) {
  const uin = Number(senderUin) || 0;
  const name = String(senderName ?? "HanaAgent").slice(0, 40);
  const nodes = [];
  // 节点时间同样用这一版的发布时间。
  const stamp = unixSeconds(publishedAt);
  const at = stamp ? { time: stamp } : {};

  // ---- 第一条：摘要
  const brief = pickZh(summary);
  if (brief) nodes.push({ name, uin, ...at, text: clampText(brief, NODE_TEXT_MAX) });

  // ---- 第二条：变更整组一层，每条一张小卡
  const items2 = (Array.isArray(items) ? items : []).filter(Boolean);
  if (items2.length) nodes.push(changeClusterNode(items2, { name, uin, at, news }));

  // ---- 第三条：文件整组一层，每份一对 file 与 sha256
  const uploaded = Array.isArray(files) ? files.filter((file) => file && file.name) : [];
  if (uploaded.length) {
    const cards = uploaded.map((file) => fileCardNode(file, { name, uin, at, version }));
    const sums = uploaded
      .filter((file) => typeof file.sha256 === "string" && file.sha256)
      .map((file) => String(file.sha256) + "  " + file.name);
    const flat = sums.length
      ? "SHA256SUMS\n" + sums.join("\n")
      : uploaded.map((file) => file.name).join("\n");
    nodes.push({
      name,
      uin,
      ...at,
      text: clampText(flat, NODE_TEXT_MAX),
      segments: [
        {
          type: "forward",
          data: {
            messages: toMilkyMessages(cards),
            // 预览与里面那张小卡的标题保持一致，后面跟大小：短名才放得下一行。
            title: "文件列表",
            preview: uploaded.slice(0, 4).map((file) => {
              const size = formatBytes(file.size);
              const short = shortNameOf(file.name, version);
              return size ? short + " (" + size + ")" : short;
            }),
          },
        },
      ],
    });
  }

  // ---- 第四条：这一版在 GitHub 上的页面
  const link = linkNode(tag, { name, uin, at });
  if (link) nodes.push(link);

  return nodes;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 正在跑的上传超过这么久没更新，就当它断了（进程重启、任务被队列淘汰）。 */
export const STALE_UPLOAD_MS = 15 * 60 * 1000;

/**
 * 把“看着还在传、其实已经没人推着”的记录改成失败。
 *
 * App 重载、协议端重启都会把轮询链断掉，而那些行会永远停在 preparing /
 * uploading：页面上转圈不动，自动流程也不会重跑它。启动时与每次读状态前扫
 * 一遍，让它们变成可重试的 failed。
 */
export function sweepStaleUploads(store, { now = Date.now(), maxAgeMs = STALE_UPLOAD_MS } = {}) {
  const rows = store.listGroupUploads(200);
  let changed = 0;
  for (const row of rows) {
    if (row.state !== "preparing" && row.state !== "uploading") continue;
    const stamp = Number(row.updatedAt ?? 0);
    if (Number.isFinite(stamp) && now - stamp < maxAgeMs) continue;
    store.saveGroupUpload({
      ...row,
      state: "failed",
      error: "上传中断（进程重启或任务丢失），可以重试",
      updatedAt: now,
    });
    changed += 1;
  }
  return changed;
}

/**
 * @param {object} deps
 * @param {object} deps.sdk         宿主上下文（发服务请求、写日志）
 * @param {object} deps.store       库
 * @param {Function} deps.getSettings 读当前设置
 * @param {Function} deps.ensureLocalFile ({ tag, name }) => { ok, path, error, verified }
 *   拿不到就先把这份下下来；正在下就等它落地。传一个版本时每份并行调这一份。
 * @param {Function} [deps.onEvent] (type, payload) => void  推给页面的进度事件
 * @param {Function} [deps.log]     (message) => void
 */
export function createGroupPusher({ sdk, store, getSettings, ensureLocalFile, onEvent, log }) {
  const emit = typeof onEvent === "function" ? onEvent : () => {};
  const warn = typeof log === "function" ? log : () => {};

  /** 同一个文件不要同时传两次：页面点了按钮，自动流程也可能同时到了这里。 */
  const inflight = new Map();

  /**
   * 本地这份文件的 md5。
   *
   * Milky 的上传结果与群文件列表都不带 md5，而文件段必须有：只能读本地那份自己算。
   * 读不到（还没下、文件被删）就返回 null，那份退回纯文字条目。
   * 按路径、大小、修改时间缓存：同一份文件重发卡片时不重算。
   */
  const md5Cache = new Map();
  async function md5OfFile(tag, name) {
    let local = null;
    try {
      local = await ensureLocalFile({ tag, name });
    } catch {
      return null;
    }
    const file = local && local.ok === true ? String(local.path ?? "") : "";
    if (!file) return null;
    try {
      const info = await stat(file);
      const key = file + "|" + info.size + "|" + Math.floor(info.mtimeMs);
      const cached = md5Cache.get(key);
      if (cached) return cached;
      const md5 = await new Promise((resolve, reject) => {
        const hash = createHash("md5");
        createReadStream(file)
          .on("data", (chunk) => hash.update(chunk))
          .on("error", reject)
          .on("end", () => resolve(hash.digest("hex")));
      });
      md5Cache.set(key, md5);
      return md5;
    } catch {
      return null;
    }
  }

  /**
   * 上传闸：协议端的上传通道是独占的，多份同时推只会互相拖慢。
   *
   * 闸门只拦“开始上传”这一步，不拦前面的等落地：几份文件可以同时在下、同时
   * 等它们落地，谁先落地谁先进队列，然后一份一份往外推。
   */
  let uploadChain = Promise.resolve();
  function serialUpload(work) {
    const next = uploadChain.then(work, work);
    // 一份失败不能把闸卡死：链上只留一个已处理的副本。
    uploadChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /**
   * 同一版只跑一套编排。
   *
   * 一次发版可能被三处同时叫起来：轮询发现新版本、每份下载落地后的补发、
   * 以及页面上的手动按钮。它们要的是同一件事，各跑一遍只会重复问群文件、
   * 重复排队。force 的手动重发不受这个限制。
   */
  const versionRuns = new Map();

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
        progressEvent(tag, name, "uploading", { sent: job.sent, total: job.total, startedAt: job.startedAt ?? null });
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
   * 群里现有的文件名。一次发版里多份文件共用一份清单，传完一份就作废。
   *
   * 拿不到就返回 null：这时候调用方应该回到“信本地记账”，而不是当作群里没有。
   */
  let remoteCache = null;
  async function remoteNames(group, { fresh = false } = {}) {
    const folder = await folderFor(group);
    if (!folder.ok) return null;
    const key = String(group.id) + "/" + String(folder.folderId ?? "");
    if (!fresh && remoteCache && remoteCache.key === key) return remoteCache.names;
    const names = await listGroupFiles(sdk, group.id, folder.folderId ?? null);
    if (names) remoteCache = { key, names };
    return names;
  }

  /** 这份文件在群里到底在不在。true / false / null（问不到）。 */
  async function remoteHas(group, name) {
    const names = await remoteNames(group);
    return names ? names.has(name) : null;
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
    const sameGroupDone = Boolean(existing) && existing.state === "done" && String(existing.groupId) === String(group.id);
    // 到底传过没有，看群里有没有这份文件，不看本地记账：记账会被换群、清理、
    // 重装弄乱，而群文件是实打实的。问不到时才退回信记账。
    const wasPresent = await remoteHas(group, name);
    if (!force && (wasPresent === true || (wasPresent === null && sameGroupDone))) {
      // 幂等 + 对账：群里已经有这份，从列表补 file_id/md5/size（让跳过的也能进文件段）；
      // 同时把卡在 uploading 的行顺手扶正成 done（进程重载、假失败那摊）。
      const names = wasPresent === true ? await remoteNames(group) : null;
      const info = names ? names.get(name) : null;
      if (existing && existing.state !== "done") {
        record({
          tag,
          name,
          groupId: group.id,
          state: "done",
          jobId: existing.jobId ?? null,
          fileId: info?.fileId ?? existing.fileId ?? null,
          sent: existing.sent ?? null,
          total: existing.total ?? null,
          attempts: existing.attempts ?? 0,
          error: null,
          updatedAt: Date.now(),
        });
        progressEvent(tag, name, "done", { fileId: info?.fileId ?? existing.fileId ?? null });
      }
      return {
        ok: true,
        skipped: "already-uploaded",
        tag,
        name,
        fileId: info?.fileId ?? existing?.fileId ?? null,
        md5: info?.md5 ?? null,
        fileSize: info?.size ?? null,
        wasPresent: true,
      };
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
        // Milky 不返回 md5；大小用本地那份，省得列表里显示空
        const md5 = null;
        const fileSize = Number.isFinite(Number(local?.size)) ? Number(local.size) : null;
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
        remoteCache = null;
        return { ok: true, tag, name, fileId, md5, fileSize, source, existed: job.result?.existed === true, wasPresent };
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
   * 收尾上一轮进程留下的未完成行。
   *
   * 进度是 App 进程自己轮询写库的，而传输在协议端跑。进程在传的过程中重载或崩溃，
   * 协议端照样把文件传完，库里那一行却永远停在 uploading：页面一直转圈，十五分钟后
   * 被 sweepStaleUploads 扫成「中断，可以重试」，可文件早在群里了。
   *
   * 这里做一次对账，证据优先：
   *   1. 协议端还认得这个 job 且已 done  → done（带上 file_id 与真实大小）
   *   2. 协议端说还在跑                  → 不动，让它自己的轮询收尾
   *   3. 群文件里有同名文件              → done（传完了但没人记账）
   *   4. 都问不到、也都没有              → failed，页面给出重试入口
   *
   * 开机时 maxAgeMs 取 0：这一刻所有 preparing/uploading 都必然是本进程之前留下的。
   * 查到「已经进了群」而库里还挂着失败的行，也一并扶正成 done。
   */
  async function reconcileInterrupted({ maxAgeMs = 0, now = Date.now() } = {}) {
    const { group, enabled } = describeGroup();
    const rows = store
      .listGroupUploads(200)
      .filter((row) => row.state === "preparing" || row.state === "uploading")
      .filter((row) => now - Number(row.updatedAt ?? 0) >= maxAgeMs);
    if (!rows.length) return { checked: 0, done: 0, failed: 0, running: 0 };

    const sameGroup = (row) => enabled && String(row.groupId) === String(group.id);
    let remote = null; // 群文件清单一次就够，各行共用
    let done = 0;
    let failed = 0;
    let running = 0;

    for (const row of rows) {
      if (row.jobId) {
        const job = await uploadJob(sdk, row.jobId);
        if (job.ok && job.state === "done") {
          const fileId =
            job.result && typeof job.result.file_id === "string" ? job.result.file_id : row.fileId ?? null;
          record({
            tag: row.tag,
            name: row.name,
            groupId: row.groupId,
            state: "done",
            jobId: row.jobId,
            fileId,
            sent: job.sent ?? row.sent ?? null,
            total: job.total ?? row.total ?? null,
            attempts: row.attempts ?? 0,
            error: null,
            updatedAt: now,
          });
          done += 1;
          continue;
        }
        // 还在传：交给它自己的轮询写结果，这里不插手。
        if (job.ok && (job.state === "running" || job.state === "queued")) {
          running += 1;
          continue;
        }
      }

      // 任务号已经问不到（协议端重启、队列淘汰）时，以群文件为准。
      if (sameGroup(row)) {
        if (remote === null) remote = await remoteNames(group, { fresh: true });
        if (remote && remote.has(row.name)) {
          const total = Number.isFinite(row.total) ? row.total : null;
          record({
            tag: row.tag,
            name: row.name,
            groupId: row.groupId,
            state: "done",
            jobId: row.jobId ?? null,
            fileId: row.fileId ?? null,
            sent: total,
            total,
            attempts: row.attempts ?? 0,
            error: null,
            updatedAt: now,
          });
          done += 1;
          continue;
        }
      }

      record({
        tag: row.tag,
        name: row.name,
        groupId: row.groupId,
        state: "failed",
        jobId: row.jobId ?? null,
        sent: row.sent ?? null,
        total: row.total ?? null,
        attempts: row.attempts ?? 0,
        error: "上传中断（进程重启或任务丢失），可以重试",
        updatedAt: now,
      });
      failed += 1;
    }

    remoteCache = null;
    return { checked: rows.length, done, failed, running };
  }

  /** 机器人自己的 uin 与昵称：合并转发的节点只能挂它。 */
  let selfCache = null;
  async function resolveSelf() {
    if (selfCache && selfCache.uin > 0) return selfCache;
    const probe = await probeService(sdk);
    selfCache = { uin: Number(probe.uin) || 0, nickname: probe.nickname || "HanaAgent" };
    return selfCache;
  }

  /**
   * 摘要卡正面的那几行：条数与两行时间。
   *
   * 文件卡也用它：同一份正面先讲一遍，末尾再加一行文件数，两张卡看上去就是一件事的
   * 两个阶段。最多三行，给文件卡留一格。
   */
  function summaryNewsOf(version) {
    const detail = store.getVersion(version.tag);
    const digest = detail?.digest ?? {};
    const items = Array.isArray(version.items)
      ? version.items
      : Array.isArray(digest.items)
        ? digest.items
        : [];
    const previousTag = previousTagOf(version, detail);
    // 发布时间取自 GitHub Release（poll 时从 atom 记下的 release_at）；取不到就不提。
    const releaseAt = store.getState("release_at:" + version.tag, null);
    // 两种时间分开：更新于 = digest 生成时间，发布于 = GitHub Release 的时间。
    const updatedText = formatDateTime(digest.generatedAt);
    const releasedText = formatDateTime(releaseAt);
    const news = [];
    if (items.length > 0) {
      news.push(previousTag ? "自 " + previousTag + " 起 " + items.length + " 项更新" : "共 " + items.length + " 项更新");
    }
    if (updatedText) news.push("更新于 " + updatedText);
    if (releasedText) news.push("发布于 " + releasedText);
    return { detail, digest, items, releaseAt, news };
  }

  /**
   * 这一版的摘要节点：一句概括、一条变更一个节点、最后是 Release 链接。
   * 摘要卡整份发它，文件卡把它嵌成一条聊天记录。
   */
  async function summaryNodesFor(version, self, info) {
    const ctx = info ?? summaryNewsOf(version);
    const who = self ?? (await resolveSelf());
    return buildSummaryNodes({
      tag: version.tag,
      version: typeof version.version === "string" ? version.version : null,
      publishedAt: ctx.releaseAt ?? ctx.digest.generatedAt ?? null,
      summary: version.summary?.zh ?? ctx.digest.summary?.zh ?? "",
      items: ctx.items,
      senderName: who.nickname,
      senderUin: who.uin,
      news: ctx.news,
    });
  }

  /**
   * 摘要卡：这一版改了什么。检测到更新就先发它，不等人把文件传完。
   *
   * 一版只发一次（group_summary 记账），force 才重发。拿不到 uin 或转发被拒时
   * 退成逐条正文。
   */
  async function announceSummary(version, { group, force = false } = {}) {
    const target = group ?? describeGroup().group;
    const key = "group_summary:" + target.id + ":" + version.tag;
    // 摘要卡一版只发一次：它是「检测到更新」的卡，不跟着 force 重发。
    // pushVersion 里调用时固定传 force:false；手动「发摘要卡」按钮传 force:true 才重发。
    if (!force && store.getState(key, null) === "1") return { ok: true, skipped: "already-summarized" };

    const info = summaryNewsOf(version);
    const self = await resolveSelf();
    const nodes = await summaryNodesFor(version, self, info);
    if (!nodes.length) return null;

    const label = typeof version.version === "string" ? version.version : version.tag;
    const preview = { source: "HanaAgent " + label, news: info.news.slice(0, 3) };

    if (self.uin > 0) {
      const sent = await sendGroupForward(sdk, target.id, nodes, preview);
      if (sent.ok) {
        store.setState(key, "1");
        return { ok: true, kind: "forward", resId: sent.resId ?? null, nodes: nodes.length };
      }
      warn("摘要卡没发出去，退成普通消息：" + (sent.message ?? sent.code ?? "未知错误"));
    }

    let done = 0;
    for (const node of nodes) {
      const result = await sendGroupText(sdk, target.id, node.text);
      if (!result.ok) {
        return { ok: false, code: result.code ?? "SEND_FAILED", message: result.message ?? "摘要卡没发出去", sent: done, total: nodes.length };
      }
      done += 1;
      if (done < nodes.length) await sleep(900);
    }
    if (done > 0) store.setState(key, "1");
    return { ok: true, kind: "text", messages: done };
  }

  /**
   * 文件卡：这一版的安装包。传完了再发，文件条目可点开下载，末尾附一份更新摘要与 SHA256SUMS。
   *
   * 清单以群文件列表为准：这一轮可能一份没传（早就传过），也可能部分失败。
   * 跳过的那份从列表拿 file_id，md5 没有就本地算，仍然进文件条目。
   */
  async function announceFiles({ version, group, files, meta }) {
    const info = summaryNewsOf(version);
    const assets =
      Array.isArray(info.detail?.assets) && info.detail.assets.length > 0 ? info.detail.assets : version.assets ?? [];
    const byName = new Map(assets.map((asset) => [asset.name, asset]));
    const wanted = (Array.isArray(files) ? files : []).filter((name) => typeof name === "string" && name);
    const pool = wanted.length ? wanted : assets.map((asset) => asset.name).filter(Boolean);
    const remote = await remoteNames(group, { fresh: true });
    const present = remote ? pool.filter((name) => remote.has(name)) : wanted;
    const uploaded = present.map((name) => {
      const asset = byName.get(name) ?? {};
      const info = (meta && typeof meta.get === "function" ? meta.get(name) : null) ?? {};
      // 群文件列表兜底：这份是这一轮跳过（早就在群里）的，meta 里缺 file_id/md5，
      // 就地从列表取，保证跳过的那份也能当文件段发出去，而不是退回纯文字。
      const listed = remote ? remote.get(name) : null;
      return {
        name,
        // 大小以 Release 里声明的为准：群里那份与它应当是同一份文件
        size: Number.isFinite(asset.size)
          ? asset.size
          : Number.isFinite(info.size)
            ? info.size
            : Number.isFinite(listed?.size)
              ? listed.size
              : null,
        sha256: typeof asset.sha256 === "string" ? asset.sha256 : null,
        file_id: typeof info.file_id === "string" ? info.file_id : typeof listed?.fileId === "string" ? listed.fileId : null,
        md5: typeof info.md5 === "string" ? info.md5 : typeof listed?.md5 === "string" ? listed.md5 : null,
      };
    });
    // 文件段必须带 md5：Milky 不给，就从本地那份算；算不出来这份退回纯文字条目。
    for (const file of uploaded) {
      if (typeof file.md5 === "string" && file.md5) continue;
      file.md5 = await md5OfFile(version.tag, file.name);
    }

    const self = await resolveSelf();
    const label = typeof version.version === "string" ? version.version : version.tag;
    const nodes = buildFileNodes({
      publishedAt: info.releaseAt ?? info.digest.generatedAt ?? null,
      files: uploaded,
      senderName: self.nickname,
      senderUin: self.uin,
      summary: version.summary?.zh ?? info.digest.summary?.zh ?? "",
      items: info.items,
      tag: version.tag,
      news: info.news,
      version: label,
    });
    if (!nodes.length) return null;

    // 汇总卡正面：摘要那三行原样，第四行写这次传上去了几个文件。
    const preview = {
      source: "HanaAgent " + label,
      news: [...info.news, "已上传 " + uploaded.length + " 个文件"].slice(0, 4),
    };

    if (self.uin > 0) {
      const sent = await sendGroupForward(sdk, group.id, nodes, preview);
      if (sent.ok) return { ok: true, kind: "forward", resId: sent.resId ?? null, nodes: nodes.length };
      warn("文件卡没发出去，退成普通消息：" + (sent.message ?? sent.code ?? "未知错误"));
    }

    let done = 0;
    for (const node of nodes) {
      const result = await sendGroupText(sdk, group.id, node.text);
      if (!result.ok) {
        return { ok: false, code: result.code ?? "SEND_FAILED", message: result.message ?? "群消息没发出去", sent: done, total: nodes.length };
      }
      done += 1;
      if (done < nodes.length) await sleep(900);
    }
    return { ok: true, kind: "text", messages: done };
  }

  /** 这一版的这几份是不是都已经在群里了。问不到就返回 null（当作不知道）。 */
  async function groupHasAll(group, names) {
    const list = Array.isArray(names) ? names.filter(Boolean) : [];
    if (!list.length) return null;
    const remote = await remoteNames(group, { fresh: true });
    if (!remote) return null;
    return list.every((name) => remote.has(name));
  }

  async function runPush(version, { source = "auto", force = false, withSummary = true } = {}) {
    const { settings, group, enabled } = describeGroup();
    if (!enabled) return { ok: false, code: "GROUP_DISABLED", tag: version?.tag ?? null };
    if (!version || typeof version.tag !== "string" || !version.tag) {
      return { ok: false, code: "TAG_REQUIRED", message: "缺少版本" };
    }

    // 摘要卡：一检测到就先发，不等文件下载、上传。一版只发一次（pushVersion 不重发摘要，
    // 手动重发走 announceSummary 直接传 force），withSummary 为假时跳过。
    let summary = null;
    if (withSummary && group.announce !== false) {
      try {
        summary = await announceSummary(version, { group, force: false });
      } catch (error) {
        warn("摘要卡没发出去：" + (error && error.message ? error.message : String(error)));
      }
    }
    const autoSuffixes = Array.isArray(settings.autoDownloadSuffixes) ? settings.autoDownloadSuffixes : [];
    const all = (Array.isArray(version.assets) ? version.assets : []).filter(
      (asset) => asset && typeof asset.name === "string" && asset.name,
    );

    // 传哪些文件：有下载清单就以清单为准，没配就按群设置的后缀。
    const assets = autoSuffixes.length ? pickAssetsBySuffix(all, autoSuffixes) : pickAssetsBySuffix(all, group.suffixes);
    if (!assets.length) {
      return { ok: true, tag: version.tag, skipped: "no-matching-asset", results: [] };
    }

    /**
     * 一份一份传，但不一份一份等。
     *
     * 每份先各自等它落地（下载本来就是并行的），落地那一刻就进上传队列。所以
     * 第一份下完就开传，后面的还在下也不影响；上传自己仍然是串行的，一份收尾
     * 才轮到下一份。
     */
    const tasks = assets.map((asset) =>
      (async () => {
        const local = await ensureLocalFile({ tag: version.tag, name: asset.name });
        if (!local || local.ok !== true) {
          const message = (local && local.message) || "拿不到本地文件";
          record({
            tag: version.tag,
            name: asset.name,
            groupId: group.id,
            state: "failed",
            error: message,
            updatedAt: Date.now(),
          });
          progressEvent(version.tag, asset.name, "failed", { error: message });
          return { ok: false, code: "LOCAL_FILE_UNAVAILABLE", message, tag: version.tag, name: asset.name };
        }
        return await serialUpload(() => pushAsset(version.tag, asset.name, { source }));
      })().catch((error) => ({
        ok: false,
        code: "PUSH_FAILED",
        message: String(error && error.message ? error.message : error),
        tag: version.tag,
        name: asset.name,
      })),
    );
    const results = await Promise.all(tasks);

    const uploaded = results.filter((item) => item.ok && !item.skipped);
    const failed = results.filter((item) => !item.ok);

    // 4. 通知群：要等整版都进了群才发卡。判据是群文件本身，不是“这一轮传了几份”：
    //    前几轮传的也算数，这一轮只在补最后一份时也会发。传一半不发，免得群里
    //    先看到一张不完整的清单，过半小时再看到另一张。
    const names = assets.map((asset) => asset.name);
    const complete = await groupHasAll(group, names);
    const announcedKey = "group_announced:" + group.id + ":" + version.tag;
    const alreadyAnnounced = store.getState(announcedKey, null) === "1";
    let announced = null;
    const ready = complete === true || (complete === null && uploaded.length > 0);
    if (ready && group.announce !== false && (!alreadyAnnounced || force)) {
      // force 只在这里生效：手动发一版时即便发过卡也再发一张，但文件一份不重传。
      const meta = new Map();
      for (const item of results) {
        if (item && item.ok && item.name && item.fileId) {
          meta.set(item.name, { file_id: item.fileId, md5: item.md5 ?? null, size: item.fileSize ?? null });
        }
      }
      announced = await announceFiles({
        version,
        group,
        files: complete === true ? names : uploaded.map((item) => item.name),
        meta,
      });
      if (announced && announced.ok) store.setState(announcedKey, "1");
      if (announced && announced.ok === false) warn("发版通知没发出去：" + (announced.message ?? ""));
    } else if (complete === false) {
      warn("这一版还没全部进群，先不发卡");
    }

    return {
      ok: failed.length === 0,
      tag: version.tag,
      groupId: group.id,
      uploaded: uploaded.map((item) => item.name),
      failed: failed.map((item) => ({ name: item.name, message: item.message })),
      summary,
      announced,
      results,
    };
  }

  /**
   * 传一个版本里勾选的全部安装包，并等这一版进群后发一张卡。
   *
   * 下载是并行的，上传是串行的：每份落地就进队列，不等整批下完；最后一份进群
   * 之后才发卡，群里不会先看到一张不完整的清单。
   *
   * 同一版被多处同时叫起来时（轮询发现新版本、每份落地后的补发、页面上的
   * 按钮），共用同一次编排；force 的手动重发不共用。
   */
  function pushVersion(version, options = {}) {
    const tag = version && typeof version.tag === "string" ? version.tag : "";
    if (options.force !== true && tag) {
      const running = versionRuns.get(tag);
      if (running) return running;
    }
    const run = runPush(version, options);
    if (tag) {
      versionRuns.set(tag, run);
      const clear = () => {
        if (versionRuns.get(tag) === run) versionRuns.delete(tag);
      };
      run.then(clear, clear);
    }
    return run;
  }

  return { pushVersion, pushAsset, announceSummary, reconcileInterrupted, enabled: () => describeGroup().enabled };
}
