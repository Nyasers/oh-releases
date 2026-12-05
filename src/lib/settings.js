/**
 * src/lib/settings.js — 设置项的定义、默认值与校验。
 *
 * 设置存在库里的 state 表（一个 JSON），不走 sdk.config：manifest 的
 * contributes.settings 已撤（设置是主页的一个视图），没有 schema，而 sdk.config.set
 * 对未在 schema 里声明的键一律报"unknown key"。所以配置的真相在库里，页面读写
 * 都走 App 自己的路由。
 *
 * 每一项的校验都集中在这里，路由层只负责把结果转成 HTTP。
 */
import path from "node:path";
import { assetSuffix } from "./upstream.js";
import { PLACEHOLDERS } from "./download.js";

/** state 表里存整份设置的键。 */
export const STATE_SETTINGS = "settings";

/** 轮询间隔的合法区间（秒）。 */
export const MIN_INTERVAL_SEC = 60;
export const MAX_INTERVAL_SEC = 86400;

/**
 * 页面上可选的检查间隔：30 分钟、1 小时、6 小时、24 小时。
 *
 * 后端仍接受区间内的任意整数秒——旧库里可能存着不在四档里的值（比如早期的
 * 默认 2 小时），那是用户的真实配置，不该因为改了选项就被静默改写。
 */
export const INTERVAL_PRESETS = [1800, 3600, 21600, 86400];

export const DEFAULT_INTERVAL_SEC = 21600;

/**
 * 默认落点：App 自己的数据目录下的 downloads。
 *
 * 用 dataDir 而不是用户主目录：这是宿主分配给 App 的目录，一定存在、一定可写，
 * 卸载时也能一并清掉；不必去猜各操作系统的下载文件夹在哪，也不受用户把
 * “下载”改到别的盘影响。
 *
 * 想放到别处是用户的权利，设置里改一下就行。
 */
export function defaultDownloadDir(dataDir) {
  return path.resolve(dataDir, "downloads");
}

/**
 * 默认设置。自动下载默认一项都不勾，镜像列表默认空。
 *
 * autoDownloadSuffixes 存的是安装包后缀（exe / dmg / deb 这类），不是文件名，
 * 也不是全名。后缀跨版本不变，所以勾一次就管以后每个版本。
 *
 * 下载源不再是一个单选项：官方 CDN 与 GitHub 恒在候选里，mirrors 存用户自己加
 * 的反代前缀。它们一起排队竞速，谁快用谁（见 app.js 的 chooseSource）。
 */
export function defaultSettings(dataDir) {
  return {
    pollIntervalSec: DEFAULT_INTERVAL_SEC,
    autoDownloadSuffixes: [],
    autoDownload: false,
    downloadDir: defaultDownloadDir(dataDir),
    // 自定义镜像前缀：官方 CDN 与 GitHub 之外的额外线路。
    mirrors: [],
    // 总连接数：所有下载任务加起来的并发连接上限。
    poolLimit: 8,
    // 发版到 QQ 群：要传到哪个群、哪个文件夹、传哪几种后缀，以及传完要不要
    // 发一条更新内容（合并转发）。id 为空表示没开这项功能，与 suffixes 是否为空
    // 一起决定“要不要传”。folder 为空就传群文件根目录。
    group: { id: "", name: "", folder: "", suffixes: [], announce: true },
  };
}

/**
 * 归一化一份后缀列表。
 *
 * 容忍带点、带大写、前后有空白：用户从文件名里拷一段进来不该报错。
 * 两个地方用同一套规则（自动下载、发到群），所以抽出来，不各写一份。
 */
function normalizeSuffixList(input, field, maxItems) {
  if (!Array.isArray(input)) {
    return reject(field, "后缀列表必须是数组");
  }
  const suffixes = [];
  for (const item of input) {
    if (typeof item !== "string") {
      return reject(field, "后缀列表必须是字符串数组");
    }
    const suffix = item.trim().replace(/^\.+/, "").toLowerCase();
    if (!suffix) continue;
    if (!/^[a-z0-9]+$/.test(suffix)) {
      return reject(field, "后缀只能包含字母与数字，收到 " + JSON.stringify(item));
    }
    if (!suffixes.includes(suffix)) suffixes.push(suffix);
  }
  if (suffixes.length > maxItems) {
    return reject(field, "最多同时勾选 " + maxItems + " 种后缀");
  }
  return { ok: true, value: suffixes };
}

/** 一个结构化的拒绝：路由层据此返回 400，而不是把异常抛给宿主。 */
function reject(field, message) {
  return { ok: false, error: { code: "SETTINGS_INVALID", field, message } };
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 把落点规范化成绝对路径。
 *
 * 绝对路径直接用（下载器跑在 local-machine 里，没有文件系统隔离，任意盘位都能写）；
 * 相对路径当作 dataDir 下的名字，兼容旧库里存的 "downloads"。
 *
 * 这里只做形态检查，不试探能不能写。App 主进程自己受 --permission 约束，只能写
 * dataDir：拿它的访问能力去测盘外路径，得到的永远是“不可写”，会把合法的 E:\… 也
 * 判成错的。真正能不能写要问下载器子进程——它才是有完整文件系统权限的那个。
 */
export function normalizeDownloadDir(dataDir, value) {
  const dataRoot = path.resolve(dataDir);
  if (typeof value !== "string" || !value.trim()) {
    return reject("downloadDir", "下载落点必须是非空字符串");
  }
  const trimmed = value.trim();
  if (trimmed.includes("\0")) return reject("downloadDir", "下载落点不能含 NUL 字符");
  const absolute = path.isAbsolute(trimmed) ? path.normalize(trimmed) : path.resolve(dataRoot, trimmed);
  return { ok: true, value: absolute };
}

/** 落点 → 绝对路径。绝对路径原样返回，相对值按 dataDir 解析（旧数据的兼容面）。 */
export function resolveDownloadDir(dataDir, value) {
  const dataRoot = path.resolve(dataDir);
  const name = typeof value === "string" && value.trim() ? value.trim() : defaultDownloadDir(dataDir);
  if (path.isAbsolute(name)) return path.normalize(name);
  return path.resolve(dataRoot, name);
}

/**
 * 校验一份设置（PUT 的入参）。任何一个字段不合规就整体拒绝。
 *
 * base 是当前已存的设置：PUT 的语义是改哪项就传哪项，没传的必须原样保留。
 * 拿默认值当 base 会把未传字段静默重置——存一次镜像源就把检查间隔和下载目录
 * 一起打回出厂值，用户根本看不出来。base 故意不自动去读库，由调用方显式传入。
 */
export function validateSettings(dataDir, input, base = defaultSettings(dataDir)) {
  if (!isPlainObject(input)) {
    return reject("body", "设置必须是一个 JSON 对象");
  }
  const out = { ...defaultSettings(dataDir), ...base };

  if (input.pollIntervalSec !== undefined) {
    const raw = Number(input.pollIntervalSec);
    if (!Number.isFinite(raw) || !Number.isInteger(raw)) {
      return reject("pollIntervalSec", "轮询间隔必须是整数秒");
    }
    if (raw < MIN_INTERVAL_SEC || raw > MAX_INTERVAL_SEC) {
      return reject(
        "pollIntervalSec",
        "轮询间隔必须在 " + MIN_INTERVAL_SEC + " 到 " + MAX_INTERVAL_SEC + " 秒之间，收到 " + raw,
      );
    }
    out.pollIntervalSec = raw;
  }

  if (input.autoDownloadSuffixes !== undefined) {
    const parsed = normalizeSuffixList(input.autoDownloadSuffixes, "autoDownloadSuffixes", 32);
    if (!parsed.ok) return parsed;
    out.autoDownloadSuffixes = parsed.value;
  }

  if (input.autoDownload !== undefined) {
    if (typeof input.autoDownload !== "boolean") {
      return reject("autoDownload", "自动下载必须是布尔值");
    }
    out.autoDownload = input.autoDownload;
  }

  // 开关注定由后缀列表派生：只要传了列表，布尔位就跟着它走。
  out.autoDownload = out.autoDownloadSuffixes.length > 0;

  if (input.downloadDir !== undefined) {
    const normalized = normalizeDownloadDir(dataDir, input.downloadDir);
    if (!normalized.ok) return normalized;
    out.downloadDir = normalized.value;
  }

  if (input.mirrors !== undefined) {
    const parsed = normalizeMirrors(input.mirrors);
    if (!parsed.ok) return parsed;
    out.mirrors = parsed.value;
  }

  if (input.poolLimit !== undefined) {
    const raw = Number(input.poolLimit);
    if (!Number.isInteger(raw) || raw < 1 || raw > 1024) {
      return reject("poolLimit", "总连接数必须是 1 到 1024 之间的整数");
    }
    out.poolLimit = raw;
  }

  if (input.group !== undefined) {
    if (!isPlainObject(input.group)) return reject("group", "群设置必须是一个对象");
    const next = { ...(isPlainObject(out.group) ? out.group : {}) };
    if (input.group.id !== undefined) {
      const raw = String(input.group.id ?? "").replace(/\s+/g, "");
      if (raw && !/^\d{5,12}$/.test(raw)) {
        return reject("group.id", "群号必须是 5 到 12 位数字，收到 " + JSON.stringify(input.group.id));
      }
      next.id = raw;
    }
    if (input.group.name !== undefined) {
      next.name = typeof input.group.name === "string" ? input.group.name.trim().slice(0, 80) : "";
    }
    if (input.group.folder !== undefined) {
      if (typeof input.group.folder !== "string") {
        return reject("group.folder", "群文件夹名必须是字符串");
      }
      const folder = input.group.folder.trim();
      if (folder.length > 40) return reject("group.folder", "群文件夹名最多 40 个字");
      if (/[\\/]/.test(folder)) return reject("group.folder", "群文件夹名不能含斜杠，它只比名字，不认路径");
      next.folder = folder;
    }
    if (input.group.suffixes !== undefined) {
      const parsed = normalizeSuffixList(input.group.suffixes, "group.suffixes", 32);
      if (!parsed.ok) return parsed;
      next.suffixes = parsed.value;
    }
    if (input.group.announce !== undefined) {
      if (typeof input.group.announce !== "boolean") {
        return reject("group.announce", "发送更新内容必须是布尔值");
      }
      next.announce = input.group.announce;
    }
    out.group = {
      id: typeof next.id === "string" ? next.id : "",
      name: typeof next.name === "string" ? next.name : "",
      folder: typeof next.folder === "string" ? next.folder : "",
      suffixes: Array.isArray(next.suffixes) ? next.suffixes : [],
      announce: typeof next.announce === "boolean" ? next.announce : true,
    };
  }

  return { ok: true, value: out };
}

/**
 * 校验镜像前缀。
 *
 * 空串合法（等于没填）。非空时必须带 http(s):// 协议头，且不能带查询串与片段。
 * 可以是一段纯前缀，也可以是一份带占位符的模板；模板里的占位符只认白名单。
 */
export function normalizeMirror(value) {
  if (typeof value !== "string") return reject("mirrors", "镜像地址必须是字符串");
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, value: "" };
  if (!/^https?:\/\//i.test(trimmed)) {
    return reject("mirrors", "镜像地址必须以 http:// 或 https:// 开头");
  }

  // 占位符先看：认不出的是写错了，让它当场报错，别等拼出坏地址才失败。
  const used = [];
  const unknown = [];
  for (const match of trimmed.matchAll(/\$\{(\w+)\}|\{(\w+)\}/g)) {
    const name = match[1] ?? match[2];
    if (PLACEHOLDERS.includes(name)) {
      if (!used.includes(name)) used.push(name);
    } else if (!unknown.includes(name)) {
      unknown.push(name);
    }
  }
  if (unknown.length) {
    return reject(
      "mirrors",
      "未知占位符 " +
        unknown.map((name) => "${" + name + "}").join("、") +
        "，可用：" +
        PLACEHOLDERS.map((name) => "${" + name + "}").join(" "),
    );
  }
  // 只填前缀不再支持：那条路会把一个大活人带回“镜像根地址该不该带尾斜线”这种问题上。
  if (!used.length) {
    return reject(
      "mirrors",
      "镜像要写成含占位符的完整地址，例如 https://m.example/${tag}/${asset}",
    );
  }

  let parsed;
  try {
    parsed = new URL(trimmed.replace(/\$\{(\w+)\}|\{(\w+)\}/g, "x"));
  } catch {
    return reject("mirrors", "镜像地址不是合法 URL：" + trimmed);
  }
  if (parsed.search || parsed.hash) {
    return reject("mirrors", "镜像地址不能带查询串或片段");
  }
  return { ok: true, value: trimmed.replace(/\/+$/, "") };
}

/** 自定义镜像最多几个：再多的话竞速取样开销就不划算了。 */
export const MAX_MIRRORS = 4;

/**
 * 归一化一份镜像前缀列表。
 *
 * 空串直接丢掉（等于没填），重复的只留第一条。上限卡在 MAX_MIRRORS。
 */
function normalizeMirrors(input) {
  if (!Array.isArray(input)) return reject("mirrors", "镜像列表必须是数组");
  const out = [];
  for (const item of input) {
    const checked = normalizeMirror(item);
    if (!checked.ok) return reject("mirrors", checked.error.message);
    if (!checked.value) continue;
    if (!out.includes(checked.value)) out.push(checked.value);
  }
  if (out.length > MAX_MIRRORS) return reject("mirrors", "最多加 " + MAX_MIRRORS + " 个镜像");
  return { ok: true, value: out };
}

/** 从库里读设置。缺项与坏值一律回落到默认值，不让一处坏数据拖垮整个页面。 */
export function readSettings(store, dataDir) {
  const base = defaultSettings(dataDir);
  const raw = store.getState(STATE_SETTINGS, null);
  if (typeof raw !== "string" || !raw) return base;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return base;
  }
  if (!isPlainObject(parsed)) return base;
  const out = { ...base };
  if (Number.isInteger(parsed.pollIntervalSec)) {
    const sec = parsed.pollIntervalSec;
    if (sec >= MIN_INTERVAL_SEC && sec <= MAX_INTERVAL_SEC) out.pollIntervalSec = sec;
  }
  if (typeof parsed.autoDownload === "boolean") out.autoDownload = parsed.autoDownload;
  if (Array.isArray(parsed.autoDownloadSuffixes)) {
    const suffixes = [];
    for (const item of parsed.autoDownloadSuffixes) {
      if (typeof item !== "string") continue;
      const suffix = item.trim().replace(/^\.+/, "").toLowerCase();
      if (suffix && /^[a-z0-9]+$/.test(suffix) && !suffixes.includes(suffix)) suffixes.push(suffix);
    }
    out.autoDownloadSuffixes = suffixes;
  } else if (Array.isArray(parsed.autoDownloadAssets)) {
    // 旧库存的是剔过版本号的文件名，从里面把后缀摘出来。摘不出来就丢掉，
    // 页面会展示成“一项都没选”——这比拿一个猜出来的后缀去静默下载安全。
    const suffixes = [];
    for (const item of parsed.autoDownloadAssets) {
      if (typeof item !== "string") continue;
      const suffix = assetSuffix(item);
      if (suffix && !suffixes.includes(suffix)) suffixes.push(suffix);
    }
    out.autoDownloadSuffixes = suffixes;
  }
  // 旧库只有布尔开关：开着就等用户重新勾选，不自作主张挑一个平台。读成空列表，
  // 页面会把它展示成“一项都没选”，这是实话。
  out.autoDownload = out.autoDownloadSuffixes.length > 0;
  if (typeof parsed.downloadDir === "string" && parsed.downloadDir.trim()) {
    out.downloadDir = parsed.downloadDir.trim();
  }
  // 镜像列表：新库直接读 mirrors；旧库只有一个 mirror，搬进来。
  const mirrorSource = Array.isArray(parsed.mirrors)
    ? parsed.mirrors
    : typeof parsed.mirror === "string"
      ? [parsed.mirror]
      : [];
  const mirrors = [];
  for (const item of mirrorSource) {
    const raw = typeof item === "string" ? item.trim() : "";
    if (!raw) continue;
    // 旧库里的纯前缀升成模板：展开后的地址与原来的“前缀 + GitHub 路径”一致。
    const candidate = /\$\{|\{/.test(raw)
      ? raw
      : raw.replace(/\/+$/, "") + "/${host}/${owner}/${repo}/releases/download/${tag}/${asset}";
    const checked = normalizeMirror(candidate);
    if (checked.ok && checked.value && !mirrors.includes(checked.value)) mirrors.push(checked.value);
  }
  out.mirrors = mirrors.slice(0, MAX_MIRRORS);
  if (Number.isInteger(parsed.poolLimit) && parsed.poolLimit >= 1 && parsed.poolLimit <= 1024) {
    out.poolLimit = parsed.poolLimit;
  }
  if (isPlainObject(parsed.group)) {
    const group = parsed.group;
    const id = typeof group.id === "string" ? group.id.replace(/\s+/g, "") : String(group.id ?? "");
    const suffixes = [];
    if (Array.isArray(group.suffixes)) {
      for (const item of group.suffixes) {
        if (typeof item !== "string") continue;
        const suffix = item.trim().replace(/^\.+/, "").toLowerCase();
        if (suffix && /^[a-z0-9]+$/.test(suffix) && !suffixes.includes(suffix)) suffixes.push(suffix);
      }
    }
    out.group = {
      // 群号坏掉就当没配：拿一串乱七八糟的号码去发消息只会得到一个失败。
      id: /^\d{5,12}$/.test(id) ? id : "",
      name: typeof group.name === "string" ? group.name.slice(0, 80) : "",
      folder: typeof group.folder === "string" ? group.folder.slice(0, 40) : "",
      suffixes,
      // 没存过就默认开：发版不带说明反而奇怪。
      announce: typeof group.announce === "boolean" ? group.announce : true,
    };
  }
  return out;
}

/** 发到群这项功能到底开没开：既要有群号，也要勾了至少一种安装包。 */
export function groupUploadEnabled(settings) {
  const group = settings && typeof settings === "object" ? settings.group : null;
  // 传哪些文件由自动下载决定，所以这里只看“有没有选群”。
  return Boolean(group && typeof group.id === "string" && /^\d{5,12}$/.test(group.id));
}

/** 写回一份已经校验过的设置。 */
export function writeSettings(store, settings) {
  store.setState(STATE_SETTINGS, JSON.stringify(settings));
  return settings;
}
