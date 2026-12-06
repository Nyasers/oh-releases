/**
 * src/lib/download.js — 下载源的地址拼装（纯函数，不碰网络也不碰文件）。
 *
 * 谁在哪下、下几路、怎么续传都在 runtime/ 里；这里只剩「这个版本的这份文件在
 * 各条源上分别是什么地址」。竞速与下载都用同一套模板展开，所以镜像文档只写一遍。
 */
export const OFFICIAL_CDN = "https://dl.openhanako.com";

/** 下载源的三种取值，存在 settings.source。 */
export const SOURCE_CDN = "cdn";
export const SOURCE_GITHUB = "github";
export const SOURCE_MIRROR = "mirror";

export const SOURCE_KINDS = [SOURCE_CDN, SOURCE_GITHUB, SOURCE_MIRROR];

/**
 * 内建的下载源。两条都用模板写，与用户填的镜像走同一个展开函数。
 *
 * 官方 CDN 的目录是 `<根>/<tag>/<文件名>`，没有 owner/repo 那两段，所以它
 * 不能按「前缀 + GitHub 路径」拼，但可以写成一份模板。
 */
export const BUILTIN_SOURCES = [
  {
    id: SOURCE_CDN,
    label: "官方 CDN",
    template: "https://dl.openhanako.com/${tag}/${asset}",
    fixed: true,
  },
  {
    id: SOURCE_GITHUB,
    label: "GitHub",
    template: "https://github.com/${owner}/${repo}/releases/download/${tag}/${asset}",
    fixed: true,
  },
];

/**
 * 镜像模板里能用的占位符。
 *
 * 两种写法都认：`${tag}` 与 `{tag}`。`host` 是 github.com，方便写
 * 「自己的路径 + 官方那几段」这种镜像。
 */
export const PLACEHOLDERS = ["owner", "repo", "tag", "asset", "host"];

/** 把模板里的占位符填上，认不出的原样留着。 */
function fillPlaceholders(template, { owner, repo, tag, asset }) {
  const values = {
    owner: encodeURIComponent(owner),
    repo: encodeURIComponent(repo),
    tag: encodeURIComponent(tag),
    asset: encodeURIComponent(asset),
    host: "github.com",
  };
  return String(template).replace(/\$\{(\w+)\}|\{(\w+)\}/g, (whole, dollar, plain) => {
    const name = dollar ?? plain;
    return Object.prototype.hasOwnProperty.call(values, name) ? values[name] : whole;
  });
}

/**
 * 展开一条下载地址。内建两条与用户加的镜像走同一个函数。
 *
 * 全是模板：`${tag}` `${asset}` `${owner}` `${repo}` `${host}` 按需填。
 * 不带占位符的就原样返回（校验层已经不容许镜像写成纯前缀）。
 */
export function expandTemplate(template, target) {
  const base = typeof template === "string" ? template.trim() : "";
  if (!base) return "";
  return fillPlaceholders(base, target);
}

/**
 * 按一条命名的源拼地址。未命名的一律当镜像模板。
 *
 * mirror 填空等价 github：旧库里只有 mirror 一项，留空就是直连。
 */
export function resolveSourceUrl({ source, mirror, ...target }) {
  const builtin = BUILTIN_SOURCES.find((item) => item.id === source);
  if (builtin) return expandTemplate(builtin.template, target);
  const template = typeof mirror === "string" && mirror.trim() ? mirror : BUILTIN_SOURCES[1].template;
  return expandTemplate(template, target);
}

/**
 * 竞速候选：同一个文件在各条线路上的地址。
 *
 * 内建两条固定在前，后面跟用户自己加的镜像，全部用同一套模板展开。CDN 上没有
 * 这个版本时它会 404，样本拉不回来，自然被淘汰。
 */
export function raceCandidates({ mirrors, ...target }) {
  const list = BUILTIN_SOURCES.map((item) => ({
    id: item.id,
    label: item.label,
    template: item.template,
    url: expandTemplate(item.template, target),
  }));
  const templates = Array.isArray(mirrors) ? mirrors : [];
  templates.forEach((template, index) => {
    const trimmed = typeof template === "string" ? template.trim() : "";
    if (!trimmed) return;
    list.push({ id: "mirror:" + index, template: trimmed, url: expandTemplate(trimmed, target) });
  });
  return list;
}

/**
 * 任务文件与结果的暂存目录（在 dataDir 下）。
 *
 * 名字跟宿主的约定一致：App 数据目录下的临时产物统一放在 .runtime-tmp。
 * 这里只放传给下载器的 control/result 文件，真正的安装包落在用户配置的下载目录。
 */
export const SCRATCH_DIR = ".runtime-tmp";

/** 文件名安全化：只留最后一段，挡掉路径穿越与非法字符。 */
export function safeFileName(name) {
  const base = String(name ?? "").split(/[\\/]/).pop() ?? "";
  const cleaned = base.replace(/[\x00-\x1f<>:"|?*]/g, "_").replace(/^\.+/, "").trim();
  return cleaned || "download.bin";
}
