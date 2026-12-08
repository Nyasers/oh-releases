import { hana } from "@hana/app-sdk/ui";
import React from "react";
import { createRoot } from "react-dom/client";
import {
  AnimatedList,
  AnimatedListItem,
  AppUiProvider,
  EmptyState,
  ErrorState,
  FadeIn,
  Tooltip,
} from "@hana/app-sdk/components";
import { Busy, Button, Tabs } from "./m3.js";
import "@hana/app-sdk/components.css";
import "./hana-card-style.css";
import "./page.css";
import "./settings.css";
import "./downloads.css";
import "./releases.css";
import "./material.css";
import { assetGroupOf, stripVersion } from "./asset-display.js";
import { call, onEvent } from "./bridge.js";
import { SettingsPanel } from "./settings-panel.js";
import { TasksPanel } from "./downloads-panel.js";

/**
 * 主页（ui/releases.html 的脚本）。
 *
 * 三个视图共用这一张卡：
 *   · 版本 —— 一页翻一个版本，最新的在前
 *   · 任务 —— 正在下载的、正在传到群的，混在一页
 *   · 设置 —— 轮询间隔、自动下载、下载目录、镜像源、发到群
 *
 * 设置不再作为宿主设置窗里的独立标签页存在（manifest 里没有 contributes.settings），
 * 而是这一页的一个视图：它们读写的都是本 App 自己的库，放在一起比拆成两处更近。
 *
 * 数据只从本 App 的后端路由取（hana.api.fetch 会把路径拼成
 * /api/apps/oh-releases/routes/…），页面不直连 GitHub。
 *
 * 卡面被宿主裁四个角，所以最外层三件（html / body / #root）保持方形铺满，
 * 圆角只出现在内层面板与徽标上——见 releases.css 顶部。
 */

const h = React.createElement;

/**
 * 一次取多少条。
 *
 * 整条链实测 50 条，后端 limit 上限是 100，所以一次取全，不分页。
 * 分页在这里没好处：侧栏就是个列表，而且要把“首次回填时逐条长出来”的过程
 * 显给用户看，分页反而会把那个过程截断。
 */
const FETCH_LIMIT = 100;

/**
 * 兵底轮询间隔。
 *
 * 正常路径是事件驱动（后端每入库一版推一次事件）。轮询只是防事件丢失的兵底，
 * 所以不需要密——密了反而会和内容请求抢通道，正是之前详情卡住的诱因之一。
 */
const FALLBACK_POLL_MS = 3000;

const KIND_LABEL = {
  feature: "新功能",
  fix: "修复",
  improvement: "改进",
  migration: "迁移",
};

const IMPORTANCE_LABEL = {
  high: "重要",
  medium: "一般",
  normal: "常规",
  low: "次要",
};

/**
 * 区分「可安装的程序」与「数据产物」。
 *
 * release 的 assets 里混着两类东西（实测 v1.1.7-beta 共 13 个）：
 *
 *   可装：.exe / .dmg / .zip / .deb / .AppImage
 *   数据：.blockmap（差分元数据）、latest*.yml（自动更新清单）、
 *         release-digest.v1.json（本 App 的数据源）、SHA256SUMS.txt（校验）
 *
 * 把后一类也叫「安装包」会让人以为下载下来双击就能装。所以分两组列。
 */
/**
 * 附件分三类，分别成组展示。
 *
 * 实测一个版本带 13–18 个文件，混在一起看很吵，而且“能装”与“能下载”是
 * 两回事：exe/dmg/deb/AppImage 双击就能装；zip/tar.gz 要先解压；剩下的
 * 是给自动更新和校验用的，根本不需要手动下载。
 */
const isInstaller = (asset) =>
  Boolean(asset?.name) && assetGroupOf(suffixOf(asset.name)) === "installer";
const isArchive = (asset) =>
  Boolean(asset?.name) && assetGroupOf(suffixOf(asset.name)) === "archive";

/** 文件名 → 小写后缀。 */
function suffixOf(name) {
  const match = /\.([A-Za-z0-9]+)$/.exec(String(name ?? ""));
  return match ? match[1].toLowerCase() : "";
}

/** 把附件分成安装包 / 压缩包 / 清单三组，顺序固定。 */
function groupAssets(assets) {
  const named = (Array.isArray(assets) ? assets : []).filter((a) => Boolean(a?.name));
  return {
    installers: named.filter(isInstaller),
    archives: named.filter((a) => !isInstaller(a) && isArchive(a)),
    extras: named.filter((a) => !isInstaller(a) && !isArchive(a)),
  };
}

/**
 * 去掉文件名里重复的版本段，便于在窄栏里区分。
 *
 * 规则与下载页共用 asset-display.js 里的 stripVersion。
 */

// ---------------------------------------------------------------- 网络

// ---------------------------------------------------------------- 小工具

/** digest 里的文案都是 {zh, en}：中文优先，没有就用英文，都没有返回 null。 */
function pickText(value) {
  if (!value || typeof value !== "object") return null;
  const zh = typeof value.zh === "string" ? value.zh.trim() : "";
  if (zh) return zh;
  const en = typeof value.en === "string" ? value.en.trim() : "";
  return en || null;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return bytes + " B";
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return (value >= 10 ? value.toFixed(0) : value.toFixed(1)) + " " + units[unit];
}

function formatTime(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return null;
  const pad = (n) => String(n).padStart(2, "0");
  return (
    date.getFullYear() +
    "-" +
    pad(date.getMonth() + 1) +
    "-" +
    pad(date.getDate()) +
    " " +
    pad(date.getHours()) +
    ":" +
    pad(date.getMinutes())
  );
}

/** ISO 时间串（digest.generatedAt）→ 可读文本。解析不出来就原样给出。 */
function formatIso(text) {
  if (typeof text !== "string" || !text) return null;
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) return text;
  return formatTime(ms);
}

function relativeTime(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const delta = Date.now() - ms;
  if (delta < 0) return "刚刚";
  const minutes = Math.floor(delta / 60000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return minutes + " 分钟前";
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + " 小时前";
  const days = Math.floor(hours / 24);
  return days + " 天前";
}

/** 下载进度百分比。没有 total 就返回 null，由调用方画不确定态。 */
function percentOf(done, total) {
  if (!Number.isFinite(done) || !Number.isFinite(total) || total <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((done / total) * 100)));
}

/** 侧栏里显示的版本号：与 tag 原文一致，不做任何简写。 */
function shortTagOf(tag) {
  return String(tag ?? "");
}

/** 侧栏行尾日期：只要年月日。 */
function dateOf(text) {
  if (typeof text !== "string" || !text) return null;
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
}

/** 侧栏行尾徽标：变更条数。零条就不给徽标。 */
/**
 * 侧栏行尾的变更条数。
 *
 * 零返回 null（不占位）：日期在它右边，如果这里撑一个 "00"，每行都会多一个
 * 物体，视觉上比空着重。计数为零的版本本来就少，空着不影响列宽——真正会
 * 挤出日期位移的是位数从 1 变 2，那是数字变多时的天然代价，可接受。
 */
function countBadge(counts) {
  let total = 0;
  if (counts) {
    for (const key of ["feature", "fix", "improvement", "migration"]) {
      total += Number(counts[key]) || 0;
    }
  }
  return total > 0 ? String(total) : null;
}

// ---------------------------------------------------------------- 组件

/** 视图标识：版本内容与设置面板。 */
const VIEW_RELEASES = "releases";
const VIEW_TASKS = "tasks";
const VIEW_SETTINGS = "settings";

/**
 * 下载进度：只有圆环，百分比放在悬停提示里。
 *
 * 不带文字是有意的：右侧那一格要和“下载”按钮同形，多几个字符就会把宽度撑开；
 * 圆环自己会随者 dashoffset 走，静着看一眼也看得出来到哪了。
 *
 * 半径 8（直径 20px）：壳高 34px，环与上下边各留 7px，既不满也不至于缩成一点。
 */
const RING_RADIUS = 8;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
const RING_SIZE = 20;

function ProgressRing({ ratio }) {
  const known = typeof ratio === "number" && Number.isFinite(ratio);
  const clamped = known ? Math.max(0, Math.min(1, ratio)) : 0;
  const percent = Math.round(clamped * 100);

  return h(
    "span",
    {
      className: "or-ring" + (known ? "" : " or-ring--spin"),
      role: "progressbar",
      "aria-valuenow": known ? percent : undefined,
      "aria-valuemin": known ? 0 : undefined,
      "aria-valuemax": known ? 100 : undefined,
      title: known ? "下载中 " + percent + "%" : "下载中",
    },
    h(
      "svg",
      {
        className: "or-ring__svg",
        viewBox: "0 0 " + RING_SIZE + " " + RING_SIZE,
        width: RING_SIZE,
        height: RING_SIZE,
        "aria-hidden": "true",
      },
      h("circle", {
        className: "or-ring__track",
        cx: RING_SIZE / 2,
        cy: RING_SIZE / 2,
        r: RING_RADIUS,
      }),
      h("circle", {
        className: "or-ring__fill" + (known ? "" : " or-ring__fill--indeterminate"),
        cx: RING_SIZE / 2,
        cy: RING_SIZE / 2,
        r: RING_RADIUS,
        style: known
          ? { strokeDasharray: RING_CIRCUMFERENCE, strokeDashoffset: RING_CIRCUMFERENCE * (1 - clamped) }
          : { strokeDasharray: RING_CIRCUMFERENCE * 0.3 + " " + RING_CIRCUMFERENCE },
      }),
    ),
    // 百分比：等宽数字 + 固定最小宽度，9% 与 100% 之间切换时胶囊不抖。
    h("span", { className: "or-ring__pct" }, known ? percent + "%" : ""),
  );
}

/** 一条提示。warn 用于"这次没成功"，普通用于说明现状。 */
function Notice({ tone, children }) {
  if (!children) return null;
  return h("div", { className: "or-notice" + (tone === "warn" ? " or-notice--warn" : "") }, children);
}


/**
 * 错误边界：单个版本渲染出错时只换掉内容区，不把整张卡变成白屏。
 *
 * React 一旦有组件在渲染中抛异常，默认会卸载整棵树，用户看到的就是一片空白，
 * 连翻页按钮都没了——卡死在那一版也退不出去。这里把错接住，报出具体是哪个
 * tag、什么错，并给一个“回第一版”的出口。
 */
class CardErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidUpdate(prevProps) {
    // 换到别的版本时重新尝试渲染，不把刚才的错带到下一版。
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return h(
      "div",
      { className: "or-state" },
      h(ErrorState, {
        title: "这一版没能显示出来",
        message: String(error?.message ?? error),
        action: h(
          Button,
          { variant: "secondary", size: "sm", onClick: this.props.onReset },
          "回第一版",
        ),
      }),
    );
  }
}

/** 版本头：tag、版本号、发布时间、变更计数。 */
function VersionHeader({ item, detail, isFresh }) {
  const counts = detail?.counts ?? item?.counts ?? null;
  const parts = [];
  if (counts) {
    for (const key of ["feature", "fix", "improvement", "migration"]) {
      const n = Number(counts[key]);
      if (Number.isFinite(n) && n > 0) parts.push((KIND_LABEL[key] ?? key) + " " + n);
    }
  }
  const generated = formatIso(detail?.generatedAt ?? item?.generatedAt ?? null);
  const released = formatIso(detail?.releaseAt ?? item?.releaseAt ?? null);

  // digest 里的 version 与 tag 是同一件事的两种写法（"1.1.7-beta" 与 "v1.1.7-beta"）。
  // 只有两者确实不同时才单独列出来，否则标题下面会重复一遍版本号。
  const tagTail = String(item.tag ?? "").replace(/^v/i, "");
  const distinctVersion = item.version && item.version !== tagTail ? item.version : null;

  return h(
    "div",
    { className: "or-version" },
    h(
      "h1",
      { className: "or-version__tag" },
      item.tag,
      isFresh ? h("span", { className: "or-version__new" }, "刚到") : null,
    ),
    h(
      "div",
      { className: "or-version__sub" },
      distinctVersion ? h("span", null, "版本 " + distinctVersion) : null,
      generated ? h("span", null, "更新于 " + generated) : null,
      released ? h("span", null, "发布于 " + released) : null,
      parts.length ? h("span", { className: "hs-badge" }, parts.join(" · ")) : null,
      item.previousTag ? h("span", null, "上一版 " + item.previousTag) : null,
    ),
  );
}

/** 条目：标题 + 类型徽标 + 正文 + 可折叠的补充细节。 */
function ItemEntry({ item, index }) {
  const title = pickText(item?.title) ?? item?.id ?? "变更 " + (index + 1);
  const body = pickText(item?.summary);
  const kind = typeof item?.kind === "string" ? item.kind : null;
  const importance = typeof item?.importance === "string" ? item.importance : null;
  const details = Array.isArray(item?.details) ? item.details.map(pickText).filter(Boolean) : [];

  return h(
    AnimatedListItem,
    { className: "or-item" + (importance === "high" ? " or-item--high" : importance === "low" ? " or-item--low" : "") },
    h(
      "div",
      { className: "or-item__head" },
      h("h3", { className: "or-item__title" }, title),
      kind ? h("span", { className: "hs-badge" }, KIND_LABEL[kind] ?? kind) : null,
      // 只在两端标出来：绝大多数变更都是中间档，逐条挂个徽章只是噪声。
      importance === "high" || importance === "low"
        ? h(
            "span",
            { className: "hs-badge" + (importance === "high" ? " hs-badge--warn" : "") },
            IMPORTANCE_LABEL[importance],
          )
        : null,
    ),
    body ? h("p", { className: "or-item__body" }, body) : null,
    details.length
      ? h(
          "div",
          { className: "or-item__details" },
          h(
            "details",
            { className: "hs-disclosure" },
            h("summary", null, "补充说明（" + details.length + "）"),
            h(
              "div",
              { className: "hs-disclosure-body" },
              details.map((text, i) => h("p", { className: "or-item__detail", key: i }, text)),
            ),
          ),
        )
      : null,
  );
}

/** 附件行：文件名、大小、下载按钮、进度；开了发群时还多一颗“传群”。 */
function AssetRow({ tag, asset, progress, onDownload, downloading, upload, onUpload, groupEnabled }) {
  const size = formatBytes(asset.size);
  const state = progress?.state ?? null;
  const percent = progress ? percentOf(progress.done, progress.total ?? asset.size) : null;

  // 显示时去掉重复的版本段，悬停始终给完整名字。
  const shown = stripVersion(asset.name, tag);

  // 三种状态共用同一个丸壳，只换里面的内容。
  // 壳子的高度与圆角一致，所以从“下载”到圆环再到“已完成”，行高与右缘都不动。
  // 四种状态都是同一只胶囊，只有内容和底色不同。
  //
  // 胶囊宽度由 CSS 固定（--or-pill-w），不由内容撑开：
  // “已完成”三个字、圆环一个圈、两个字的重试，宽度各不相同，
  // 让内容决定宽度就只能得到四个大小不一的壳。
  // 还没拿到服务端记录时（只是刚点下去）也显示圆环，走不确定态。
  const inFlight = state === "running" || (downloading && !state);

  let action;
  if (inFlight) {
    action = h(
      "span",
      { className: "or-pill or-pill--busy", title: percent === null ? "下载中" : "下载中 " + percent + "%" },
      h(ProgressRing, { ratio: percent === null ? null : percent / 100 }),
    );
  } else if (state === "completed") {
    action = h("span", { className: "or-pill or-pill--done", title: "已下载完成" }, "已完成");
  } else if (state === "failed") {
    action = h(
      Tooltip,
      { content: progress?.error?.message ?? "下载失败" },
      h(
        "button",
        { type: "button", className: "or-pill or-pill--failed", onClick: () => onDownload(tag, asset) },
        "重试",
      ),
    );
  } else {
    action = h(
      "button",
      { type: "button", className: "or-pill or-pill--idle", onClick: () => onDownload(tag, asset) },
      "下载",
    );
  }

  /**
   * 发群那颗丸子。
   *
   * 只管“这份文件在群里的状态”，与下载状态无关：一份文件可以已经下好、
   * 但没有传群，也可能没下载却已经在传（发群会自己先把文件弄下来）。
   * 所以它是独立的一颗，不跟下载挤在同一个位置。
   *
   * 传成功的什么都不显示：正常状态下这一列不占位置，只有真出了问题才说话。
   */
  const uploadState = upload?.state ?? null;
  const uploadPercent =
    upload && Number.isFinite(upload.total) && upload.total > 0 && Number.isFinite(upload.sent)
      ? Math.round((upload.sent / upload.total) * 100)
      : null;
  let uploadAction = null;
  if (uploadState === "preparing" || uploadState === "uploading") {
    uploadAction = h(
      "span",
      {
        className: "or-pill or-pill--busy",
        title:
          uploadState === "preparing"
            ? "正在准备传到群"
            : "传群中" + (uploadPercent === null ? "" : " " + uploadPercent + "%"),
      },
      h(ProgressRing, { ratio: uploadPercent === null ? null : uploadPercent / 100 }),
    );
  } else if (uploadState === "failed") {
    uploadAction = h(
      Tooltip,
      { content: upload?.error ?? "传到群失败" },
      h(
        "button",
        { type: "button", className: "or-pill or-pill--failed", onClick: () => onUpload(tag, asset) },
        "重传",
      ),
    );
  // 发群是自动任务：这里不提供“现在就传”的入口。只有真出过错时才给重试，
  // 而且只给那一份——用户不需要知道怎么手动发起一轮发版。
  }

  return h(
    "li",
    { className: "or-asset" },
    h(
      "div",
      { className: "or-asset__row" },
      // 手写一行而不是用 ListRow：文件名很长（版本号 + 平台 + 架构），窄栏里
      // 会被截断。要让“悬停看全名”只发生在文件名上、不连带影响右侧按钮，
      // title 属性必须只挂在文件名那一个元素上——ListRow 的 title 是字符串
      // 且 Omit 掉了原生 title 属性，做不到这一点。
      h("span", { className: "or-asset__file", title: asset.name }, shown),
      h(
        "div",
        { className: "or-asset__trailing" },
        size ? h("span", { className: "or-asset__size" }, size) : null,
        uploadAction ? h("span", { className: "or-asset__slot" }, uploadAction) : null,
        h("span", { className: "or-asset__slot" }, action),
      ),
    ),
  );
}

/**
 * 整理数据来源地址：保留协议头，去掉末尾斜杠。
 * 不在 JS 里截断——宽度截断交给 CSS 的省略号，按实际可用宽度算，
 * 比按字符数硬切更准（硬切会把版本号那块砍掉）。
 */
function formatSourceUrl(url) {
  if (typeof url !== "string" || !url) return "上游";
  return url.replace(/\/+$/, "");
}

/**
 * 顶部：标题与状态。
 *
 * 卡体本身不再带宿主标题栏（cardForm: edge-to-edge + titleMode: hide），
 * 所以这里自己承担“这是哪个 App”和那排操作。两个按钮放在第二行右侧，
 * 不占标题行——标题行留给版本状态，带宽更寛。
 */
/**
 * 「版本」标签。有未读新版本时在标题右边带一颗点。
 *
 * 与宿主卡片页按钮上那颗点是同一个事实（库里比已读锚点新的版本数），只是用户
 * 已经在页面里时只看得到标签栏这一颗。
 */
function VersionTabLabel({ unread }) {
  const count = Number(unread?.count) || 0;
  if (count <= 0) return "版本";
  return h(
    "span",
    {
      className: "or-tab",
      title: count > 1 ? "有 " + count + " 个新版本没看" : "有新版本没看",
    },
    "版本",
    h("span", { className: "or-tab__dot", "aria-hidden": "true" }),
  );
}

function StatusHead({ state, counts, unread, onRefresh, onCheck, refreshing, checking, view, onViewChange }) {
  const backfillRunning = state?.backfill?.state === "running";
  const backfillState = state?.backfill_state ?? 0;
  const lastCheck = relativeTime(Number(state?.last_check_at));

  // 定时检查到底跑没跑。enabled 只是用户意图，被宿主挂起的计划也是 enabled 为真
  // 但永远不会触发，所以两个都得看。
  const schedule = state?.schedule ?? null;
  const suspended = Array.isArray(schedule?.suspension) && schedule.suspension.length > 0;
  const scheduleTrouble = suspended
    ? "定时检查被挂起"
    : schedule && schedule.enabled === false
      ? "定时检查已暂停"
      : null;

  return h(
    "div",
    { className: "or-head" },
    h(
      "div",
      { className: "or-head__inner" },
      h(
        "div",
        { className: "or-head__eyebrow" },
        h("h1", { className: "or-head__title" }, "OH Releases"),
        h(
          "span",
          { className: "hs-badge" + (backfillState === 1 ? " hs-badge--good" : " hs-badge--pending") },
          backfillState === 1 ? "已同步" : backfillRunning ? "同步中" : "未同步",
        ),
      ),
      // 第二行是工具栏：左边是读数，右边是一组开关与动作。
      // 读数不随视图变：它描述的是同一份数据（多少版本、上次何时检查），
      // 在哪个视图都一样。隐藏它只会留下空白，再让设置页把同样的数字另说一遍。
      h(
        "div",
        { className: "or-head__meta" },
        h("span", null, "共 " + (counts?.versions ?? 0) + " 个版本"),
        lastCheck ? h("span", null, "上次检查 " + lastCheck) : h("span", null, "还没检查过"),
        scheduleTrouble ? h("span", { className: "or-head__warn" }, scheduleTrouble) : null,
        // 动作与导航包成一组靠右。两者都不随视图变：检查与刷新动的是同一份数据，
        // 在下载页或设置页也成立；把它们藏起来只会让用户要先切回版本页。
        h(
          "div",
          { className: "or-head__tools" },
          h(
            "div",
            { className: "or-head__actions" },
            h(
              Tooltip,
              { content: "检查有没有新版本" },
              h(
                Button,
                { variant: "secondary", size: "sm", loading: checking, onClick: onCheck },
                "检查",
              ),
            ),
            h(
              Tooltip,
              { content: "重新读取本地数据" },
              h(
                Button,
                { variant: "ghost", size: "sm", loading: refreshing, onClick: onRefresh },
                "刷新",
              ),
            ),
          ),
          h(
            "div",
            { className: "or-head__views" },
            h(Tabs, {
              items: [
                { value: VIEW_RELEASES, label: h(VersionTabLabel, { unread }) },
                { value: VIEW_TASKS, label: "任务" },
                { value: VIEW_SETTINGS, label: "设置" },
              ],
              value: view,
              onChange: onViewChange,
              ariaLabel: "切换版本、任务与设置",
              variant: "segmented",
            }),
          ),
        ),
      ),
    ),
  );
}

// ---------------------------------------------------------------- 主组件

function ReleasesCard() {
  const [view, setView] = React.useState(VIEW_RELEASES);
  const [list, setList] = React.useState({ items: [], total: 0, offset: 0 });
  const [index, setIndex] = React.useState(0);
  const [details, setDetails] = React.useState({});
  const [appState, setAppState] = React.useState(null);
  /**
   * 未读快照：库里比已读锚点新的版本数。真相在后端，这里只是它的镜像，
   * 用来说「版本」标签要不要带点，以及判断用户此刻是不是已经看到最新一版。
   */
  const [unread, setUnread] = React.useState({
    count: 0,
    latestTag: null,
    seenTag: null,
    baseline: false,
  });
  const [status, setStatus] = React.useState("loading");
  const [error, setError] = React.useState(null);
  const [detailError, setDetailError] = React.useState(null);
  const [checking, setChecking] = React.useState(false);
  const [refreshing, setRefreshing] = React.useState(false);
  /**
   * 顶栏「刷新」的序号。版本页自己重拉 boot/loadState，设置页与任务页
   * 各自监听这个值，切到哪一页就刷新哪一页，而不是只刷主页。
   */
  const [refreshNonce, setRefreshNonce] = React.useState(0);
  const [downloading, setDownloading] = React.useState({});
  const [downloadingVersion, setDownloadingVersion] = React.useState(false);
  /**
   * 操作结果的反馈走宿主 toast，不占版面。
   *
   * 这些是一次性事件（检查完了、下载失败了、已排队），用完就该消失；
   * 放在卡片里会一直占着版面，而它们不是页面的稳定状态。
   * 页面本身的稳定状态（没有变更、附件还在取）仍然用内联 Notice。
   *
   * toast.show 是宿主唯一对 card 槽位开放、且不需授权的交互能力，正好用在这。
   */
  const setNotice = React.useCallback((message, tone) => {
    if (!message) return;
    const type = tone === "warn" ? "warning" : tone === "ok" ? "success" : "info";
    try {
      hana.toast.show({ message, type });
    } catch {
      // toast 通道不可用时也不能把流程挂住，这条消息只是没弹出来。
    }
  }, []);

  /**
   * 冷启动只自动发起一次回填。
   *
   * 用 ref 而不是 state：发起动作会改 state，而 state 进依赖数组就会重启 effect，
   * 每一轮都多排一个定时器。后端自己也会去重（已在跑就返回 started:false），
   * 但这个门让页面这边也不会反复发请求。
   */
  const coldStartRef = React.useRef(false);

  /**
   * 列表、选中位置与“库里最新版本数”的最新值。
   *
   * mergeList 与哨兵轮询都靠它们判断“哪一条是新的、当前停在哪一版、库变了没有”，
   * 而这两个回调被 useCallback([]) 固定住：读 state 只会读到挂载那一刻的闭包值。
   */
  const listRef = React.useRef(list);
  listRef.current = list;
  const indexRef = React.useRef(index);
  indexRef.current = index;
  const seenCountRef = React.useRef(null);
  const unreadRef = React.useRef(unread);
  unreadRef.current = unread;

  const currentItem = list.items[index] ?? null;
  const currentTag = currentItem?.tag ?? null;
  const currentDetail = currentTag ? details[currentTag] ?? null : null;

  /** 状态与列表各一份在飞的请求：同一时刻重复调用就复用，不重发。 */
  const stateInFlight = React.useRef(null);
  const pageInFlight = React.useRef(null);

  const loadState = React.useCallback(async () => {
    if (stateInFlight.current) return stateInFlight.current;
    const task = call("state.get");
    stateInFlight.current = task;
    task.then(
      (next) => {
        stateInFlight.current = null;
        setAppState(next);
        if (next?.unread) setUnread(next.unread);
      },
      () => {
        stateInFlight.current = null;
      },
    );
    try {
      return await task;
    } catch {
      return null;
    }
  }, []);

  const loadPage = React.useCallback(async () => {
    if (pageInFlight.current) return pageInFlight.current;
    const task = call("releases.list", { limit: FETCH_LIMIT, offset: 0 });
    pageInFlight.current = task;
    task.then(
      () => {
        pageInFlight.current = null;
      },
      () => {
        pageInFlight.current = null;
      },
    );
    return task;
  }, []);

  /**
   * 已取回的详情缓存。
   *
   * 用 ref 而不是直接读 details state：loadDetail 若依赖 details，它每次缓存写入
   * 都会换一个新函数，而 boot 又依赖 loadDetail、挂载 effect 又依赖 boot —— 三者
   * 串成一个闭环，页面会无限重拉。ref 让 loadDetail 保持稳定。
   */
  const detailsRef = React.useRef({});

  /**
   * 正在飞的详情请求。
   *
   * 同一个 tag 可能同时被首屏、侧栏选择、列表重排各要一次，三个请求打同一条路由
   * 只会浪费一次往返，还让后来的覆盖先到的。同一时刻只留一份，其余等它。
   */
  const inflightRef = React.useRef(new Map());

  const loadDetail = React.useCallback(async (tag, force) => {
    if (!tag) return null;
    if (!force && detailsRef.current[tag]) return detailsRef.current[tag];
    if (!force) {
      const pending = inflightRef.current.get(tag);
      if (pending) return pending;
    }
    const request = call("releases.get", { tag, refresh: force ? 1 : null })
      .then((detail) => {
        detailsRef.current = { ...detailsRef.current, [tag]: detail };
        setDetails(detailsRef.current);
        return detail;
      })
      .finally(() => {
        inflightRef.current.delete(tag);
      });
    inflightRef.current.set(tag, request);
    return request;
  }, []);

  /** 首屏：列表、状态、第一版详情一起拉。 */
  /**
   * 首屏：列表与状态并行，详情单独发。
   *
   * 详情不当成就绪的前提：它只是一个次要请求，挂了也不该让整张卡停在
   * “正在读”。所以三个都并行发，列表和状态一到就把卡置为 ready，详情回来
   * 再填进去。
   */
  const boot = React.useCallback(async () => {
    setStatus("loading");
    setError(null);
    setNotice(null);
    try {
      const [page, state] = await Promise.all([loadPage(), call("state.get")]);
      setList({ items: page.items ?? [], total: page.total ?? 0, offset: 0 });
      setAppState(state);
      // 哨兵的基线：这一次列表与库里的版本数已经对齐，下一次发现不同才是“库变了”。
      seenCountRef.current = Number.isFinite(Number(state?.counts?.versions))
        ? Number(state.counts.versions)
        : null;
      setIndex(0);
      setStatus("ready");

      const first = page.items?.[0];
      if (first?.tag) {
        // 不 await：详情晚到就晚渲染，不拦住任何东西。
        loadDetail(first.tag, false).catch((err) => setDetailError(err));
      }
    } catch (err) {
      setError(err);
      setStatus("error");
    }
  }, [loadPage, loadDetail]);

  /** 快照到了就不必再拉首屏；没到才回落到请求。 */
  const snapshotRef = React.useRef(false);

  React.useEffect(() => {
    const live = onEvent("snapshot", (payload) => {
      if (!payload) return;
      snapshotRef.current = true;
      if (payload.state) {
        setAppState(payload.state);
        if (payload.state.unread) setUnread(payload.state.unread);
        // 哨兵的基线：这份快照与库里的版本数已经对齐。
        seenCountRef.current = Number.isFinite(Number(payload.state.counts?.versions))
          ? Number(payload.state.counts.versions)
          : null;
      }
      if (Array.isArray(payload.releases?.items)) {
        setList({ items: payload.releases.items, total: payload.releases.total ?? 0, offset: 0 });
        setIndex(0);
      }
      setStatus("ready");
      const first = payload.releases?.items?.[0];
      if (first?.tag) loadDetail(first.tag, false).catch((err) => setDetailError(err));
    });
    return () => live.off();
  }, [loadDetail]);

  React.useEffect(() => {
    // 长连没给快照（还在连、或者已经断了）才自己请求一次。
    const timer = setTimeout(() => {
      if (!snapshotRef.current) boot();
    }, 2500);
    return () => clearTimeout(timer);
  }, [boot]);

  React.useEffect(() => {
    if (currentDetail || detailError || !currentTag) {
      setDetailSlow(false);
      return undefined;
    }
    const timer = setTimeout(() => setDetailSlow(true), 3000);
    return () => clearTimeout(timer);
  }, [currentDetail, detailError, currentTag]);

  /**
   * 附件清单是后台补的：正文先到，清单晚一步。
   *
   * 这里在“正文到了但清单还没到”时再拉一次详情，把清单接上。只补一次，
   * 避免清单真的取不到时无限重试。
   */
  const assetsRetryRef = React.useRef(new Set());
  React.useEffect(() => {
    if (!currentTag || !currentDetail) return undefined;
    if (currentDetail.assetsLoaded !== false) return undefined;
    if (assetsRetryRef.current.has(currentTag)) return undefined;
    assetsRetryRef.current.add(currentTag);

    const timer = setTimeout(() => {
      loadDetail(currentTag, true).catch(() => {});
    }, 1200);
    return () => clearTimeout(timer);
  }, [currentTag, currentDetail, loadDetail]);

  /**
   * 本次会话里“刚长出来”的 tag，用于入场动画。几秒后自动清空。
   *
   * 回填是从最新往旧一条条入库的，所以每轮 /state 回来时列表都会多几条。
   * 把新增的标记出来做个淡入，用户就能看见“一条条长出来”而不是“整表一闪”。
   */
  const [justArrived, setJustArrived] = React.useState(() => new Set());
  const freshTimer = React.useRef(null);

  /**
   * 详情读得比平时久时把重试入口露出来。
   *
   * 正常一个详情请求是毫秒级。如果它一直不回来，界面就卡在“正在读”上、什么
   * 出口也没有。超过这个时限就把“重试”摆出来。
   */
  const [detailSlow, setDetailSlow] = React.useState(false);

  React.useEffect(
    () => () => {
      if (freshTimer.current) clearTimeout(freshTimer.current);
    },
    [],
  );

  /**
   * 合并新拉到的列表，并按 diff 标出新增项。
   *
   * 内容完全没变就什么也不做，避免无意义的 re-render（面板推送也会跟着少一次）。
   */
  const mergeList = React.useCallback((incoming, total) => {
    const prev = listRef.current;
    const next = Array.isArray(incoming) ? incoming : [];
    if (next.length === prev.items.length && next[0]?.tag === prev.items[0]?.tag) return;

    const known = new Set(prev.items.map((item) => item?.tag));
    const fresh = next.filter((item) => item?.tag && !known.has(item.tag)).map((item) => item.tag);

    if (fresh.length > 0) {
      setJustArrived((old) => {
        const merged = new Set(old);
        for (const tag of fresh) merged.add(tag);
        return merged;
      });
      if (freshTimer.current) clearTimeout(freshTimer.current);
      freshTimer.current = setTimeout(() => {
        setJustArrived(new Set());
        freshTimer.current = null;
      }, 4000);
    }

    /*
     * index 记的是位置，列表一重排就会指到别人身上。
     *
     * 停在最新一版（index 0）时跟着新的第一版走，这就是用户期待的“有新版本就
     * 显示新版本”；翻在旧版时按 tag 重新定位，不要把人悄悄换到一条没读过的版本上。
     */
    const prevTag = prev.items[indexRef.current]?.tag ?? null;
    if (prevTag && indexRef.current !== 0) {
      const at = next.findIndex((item) => item?.tag === prevTag);
      if (at >= 0 && at !== indexRef.current) setIndex(at);
    }

    setList({ items: next, total: Number(total) || next.length, offset: 0 });
  }, []);

  /**
   * 每次打开页面都跑一次回填。
   *
   * 库里已有的版本是本地读（不发请求），没有的才去取 digest 并落库，所以这个
   * 动作天然幂等：链完整时一遍下来只花一次状态查询。
   *
   * 首轮拉列表、然后**只等事件**：后端每入库一版推一次 oh-releases:backfill，
   * 前端收到就查一次库。新增条目的节奏就等于回填的入库节奏，不多一层定时器。
   * 定时器只在“事件通道完全不可用”时才上路，那时候只能靠它。
   */
  React.useEffect(() => {
    if (status !== "ready") return undefined;

    let cancelled = false;
    let timer = null;
    let stopped = false;

    /** 兵底：只在事件没到时定期自查。 */
    const armFallback = () => {
      if (cancelled || stopped) return;
      timer = setTimeout(async () => {
        if (cancelled || stopped) return;
        const state = await loadState();
        if (cancelled || stopped) return;
        if (state?.backfill?.state === "running") {
          const page = await loadPage();
          if (!cancelled && !stopped) mergeList(page.items, page.total);
          armFallback();
        }
      }, FALLBACK_POLL_MS);
    };

    /** 回填停下来之后收尾：把尾巴上的条目补齐，启定时检查。 */
    const settle = async () => {
      if (cancelled || stopped) return;
      const page = await loadPage();
      if (cancelled || stopped) return;
      mergeList(page.items, page.total);
      const state = await loadState();
      if (cancelled || stopped) return;
      if (state?.backfill?.state === "running") armFallback();
    };

    // 同一个页面生命周期内只起一次回填，避免重渲染反复打这个接口。
    // 回填期间的新条目由事件推过来；定时器只当兵底，所以起回填后不马上开始转。
    if (!coldStartRef.current) {
      coldStartRef.current = true;
      call("backfill.start")
        .then(() => armFallback())
        .catch((err) => {
          setNotice("获取历史版本失败：" + err.message, "warn");
          stopped = true;
        });
    } else {
      settle();
    }

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [status, loadState, loadPage, mergeList]);

  /**
   * 下载进度。
   *
   * 进度是服务端内存里的计数（jobs.progressDownload 写入）。有事件通道时由
   * oh-releases:download-progress 推过来，这里只当兵底；通道不可用时（没授权、
   * 或者事件在页面没打开时发掉了）才回到 600 毫秒那种密度。
   *
   * 只在真有未完成的下载时转，没下载时完全不占轮询。
   */
  /**
   * 下载进行中时定时拉一次状态。
   *
   * 进度是服务端内存里的计数（jobs.progressDownload 写入），前端不会自己知道，
   * 而 loadState 只在明确动作后才调，所以不轮询就只能看到开始时的 0% 和
   * 结束时的“已完成”，中间那段永远是空的。
   *
   * 定时器只建一次，不看状态变化；每跳一下自己判断该不该停。
   * 否则依赖进状态会变成“每次刷新都重建定时器”，而状态从 running 变 completed
   * 时条目数没变，effect 根本不重跑，定时器停不下来。
   */
  const downloadsRef = React.useRef([]);
  downloadsRef.current = Array.isArray(appState?.downloads) ? appState.downloads : [];

  const isActiveDownload = (list) =>
    list.some((item) => item && (item.state === "running" || item.state === "waiting"));

  React.useEffect(() => {
    if (!isActiveDownload(downloadsRef.current)) return undefined;

    let stopped = false;
    const timer = setInterval(() => {
      if (stopped) return;
      if (!isActiveDownload(downloadsRef.current)) {
        stopped = true;
        clearInterval(timer);
        return;
      }
      // 事件通道在时，进度由 oh-releases:download-progress 推过来，这里只做兵底；
      // 通道不可用（没授权、或事件在页面外面发掉了）才回到 600 毫秒那种密度。
      loadState().catch(() => {});
    }, eventsLiveRef.current ? 60000 : 600);

    return () => {
      stopped = true;
      clearInterval(timer);
    };
    // 只看条目数：开始时建一次，到最终态时自己停。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appState?.downloads?.length, loadState]);

  const goTo = React.useCallback(
    async (next) => {
      if (next < 0 || next >= list.total) return;
      setIndex(next);
      setDetailError(null);

      const item = list.items[next];
      if (item?.tag && !detailsRef.current[item.tag]) {
        try {
          await loadDetail(item.tag, false);
        } catch (err) {
          setDetailError(err);
        }
      }
    },
    [list, loadDetail],
  );

  /**
   * 功能面板（侧栏）：把版本列表推给宿主，由宿主用内置原语画。
   *
   * 面板是主卡的一块投影，不是第二个页面。用声明式契约推 sections，不必另写
   * 一份 html/js/css，也不必开一个第三方文档安全面。用户点哪一条由
   * panel.onEvent 回传，在这里转成 goTo。
   *
   * 面板只在卡片表面可用，拿不到 hana.panel 时就安静地跳过。
   */
  React.useEffect(() => {
    const panel = hana.panel;
    if (!panel || typeof panel.set !== "function") return undefined;

    // 槽位顺序（从宿主实际渲染反推）：title → meta → badge，badge 靠最右。
    // 要的排列是「版本 计数 日期」，所以计数走 meta、日期走 badge，
    // 两者对调才能得到计数在左、日期在右的结果。
    const items = list.items.slice(0, 200).map((item) => ({
      id: item.tag,
      title: shortTagOf(item.tag),
      subtitle: null,
      meta: countBadge(item.counts),
      badge: dateOf(item.generatedAt),
      selected: item.tag === currentTag,
    }));

    const sections = [{ kind: "list", id: "versions", items, emptyText: "还没有版本数据。" }];
    if (list.total > 0) {
      sections.push({ kind: "meta", id: "total", text: "共 " + list.total + " 个版本" });
    }

    panel.set({ sections }).catch(() => {
      // 面板不可用（不在卡片表面、宿主拒绝）时不影响主卡。
    });

    const off = panel.onEvent((event) => {
      if (!event || event.kind !== "select") return;
      const tag = event.itemId;
      if (!tag) return;
      const at = list.items.findIndex((item) => item.tag === tag);
      if (at < 0) return;
      // 侧栏列的是版本，点一下就该看到那个版本：正在设置里也要切回去，
      // 否则点了没反应。
      setView(VIEW_RELEASES);
      goTo(at);
    });
    return typeof off === "function" ? off : undefined;
  }, [list, currentTag, goTo]);

  const onCheck = React.useCallback(async () => {
    setChecking(true);
    setNotice(null);
    try {
      const result = await call("check.run");
      const fresh = result?.newVersions ?? [];
      if (result?.notModified) {
        setNotice("上游没有变化（304，零字节）。");
      } else if (fresh.length) {
        setNotice("发现 " + fresh.length + " 个新版本：" + fresh.join("、"), "ok");
        await boot();
      } else {
        setNotice("没有新版本。");
      }
      await loadState();
    } catch (err) {
      setNotice("检查失败：" + err.message, "warn");
    } finally {
      setChecking(false);
    }
  }, [boot, loadState]);

  const onRefresh = React.useCallback(async () => {
    setRefreshing(true);
    setNotice(null);
    try {
      setRefreshNonce((n) => n + 1);
      await boot();
      await loadState();
    } finally {
      setRefreshing(false);
    }
  }, [boot, loadState]);

  const onDownload = React.useCallback(
    async (tag, asset) => {
      const key = tag + "/" + asset.name;
      setDownloading((prev) => ({ ...prev, [key]: true }));
      setNotice(null);
      try {
        const result = await call("download.start", { tag, name: asset.name });
        setNotice(
          result?.started === false
            ? asset.name + " 已经在下载。"
            : "已开始下载 " + asset.name + "。",
        );
      } catch (err) {
        setNotice("下载失败：" + err.message, "warn");
      } finally {
        setDownloading((prev) => ({ ...prev, [key]: false }));
        await loadState();
      }
    },
    [loadState],
  );

  /**
   * 把一帧发群进度写进缓存里的详情。
   *
   * 后端每 2 秒推一次，重拉整份详情（含 digest、变更条目、附件清单）只为换
   * 一行状态太奢侈。这里只改 groupUploads 那一列。
   */
  const applyUploadEvent = React.useCallback((payload) => {
    const tag = payload?.tag;
    const name = payload?.name;
    const state = payload?.state;
    if (!tag || !name || !state) return;
    const detail = detailsRef.current[tag];
    if (!detail) return;
    const rows = Array.isArray(detail.groupUploads) ? detail.groupUploads.slice() : [];
    const at = rows.findIndex((row) => row && row.name === name);
    const prev = at >= 0 ? rows[at] : { tag, name, groupId: null, attempts: 0 };
    const next = {
      ...prev,
      state,
      sent: Number.isFinite(payload.sent) ? payload.sent : prev.sent ?? null,
      total: Number.isFinite(payload.total) ? payload.total : prev.total ?? null,
      fileId: typeof payload.fileId === "string" ? payload.fileId : prev.fileId ?? null,
      error: typeof payload.error === "string" ? payload.error : null,
      updatedAt: Date.now(),
    };
    if (at >= 0) rows[at] = next;
    else rows.push(next);
    detailsRef.current = { ...detailsRef.current, [tag]: { ...detail, groupUploads: rows } };
    setDetails(detailsRef.current);
  }, []);

  /** 一次把整张发群状态表盖到缓存里（轮询路径用）。 */
  const applyUploadRows = React.useCallback((tag, rows) => {
    if (!tag || !Array.isArray(rows)) return;
    const detail = detailsRef.current[tag];
    if (!detail) return;
    detailsRef.current = { ...detailsRef.current, [tag]: { ...detail, groupUploads: rows } };
    setDetails(detailsRef.current);
  }, []);

  /**
   * 上传期间自己轮询状态表。
   *
   * 事件通道要 app/events.emit 授权，本 App 没声明它（见 README 的“未读提醒”一节），
   * 所以进度不能只靠事件：只要有任务在跑，就每 2.5 秒拉一小张表。传完自动停。
   */
  React.useEffect(() => {
    if (!currentTag || !currentDetail) return undefined;
    const rows = Array.isArray(currentDetail.groupUploads) ? currentDetail.groupUploads : [];
    const busy = rows.some(
      (row) => row && (row.state === "preparing" || row.state === "uploading"),
    );
    if (!busy) return undefined;
    const timer = setInterval(() => {
      call("group.uploads", { tag: currentTag })
        .then((payload) => applyUploadRows(currentTag, payload?.items))
        .catch(() => {
          // 拉不到就先不更新：下一拍再试，不把状态判死。
        });
    }, eventsLiveRef.current ? 60000 : 2500);
    return () => clearInterval(timer);
  }, [currentTag, currentDetail, applyUploadRows]);

  /** 手上传一份。传多少、传多久都在后台，这里只负责把意图发出去。 */
  const onUpload = React.useCallback(
    async (tag, asset) => {
      setNotice(null);
      try {
        await call("group.upload", { tag, name: asset.name });
        setNotice("已重新排上 " + asset.name + "，传完会在群里说一声。");
        // 先本地标一步，那一行的丸子立刻回到“传中”，还顺手启动进度轮询。
        applyUploadEvent({ tag, name: asset.name, state: "preparing" });
      } catch (err) {
        setNotice("重试失败：" + err.message, "warn");
      }
    },
    [applyUploadEvent],
  );

  /**
   * 重试发群：把这一版里失败的、以及没开始的都重排一遍。
   *
   * 页面上不提供“现在就传”：发群是自动化的事。但中断或失败之后总得有个出口，
   * 这个按钮就是那个出口。后端会跳过已经传成功的，只补缺的。
   */
  const [retryingGroup, setRetryingGroup] = React.useState(false);
  const onRetryGroup = React.useCallback(async () => {
    if (!currentTag) return;
    setRetryingGroup(true);
    setNotice(null);
    try {
      await call("group.upload", { tag: currentTag });
      const rows = await call("group.uploads", { tag: currentTag });
      applyUploadRows(currentTag, rows?.items);
      setNotice("已重新把这一版排上传，进度会自己更新。");
    } catch (err) {
      setNotice("重试失败：" + err.message, "warn");
    } finally {
      setRetryingGroup(false);
    }
  }, [currentTag, applyUploadRows]);

  /** 下载所有可安装的程序：只拿安装包，不含压缩包与清单。 */
  const onDownloadAll = React.useCallback(async () => {
    const assets = (currentDetail?.assets ?? []).filter(
      (a) => Boolean(a?.name) && isInstaller(a),
    );
    if (!assets.length || !currentTag) return;
    setDownloadingVersion(true);
    setNotice(null);
    try {
      for (const asset of assets) {
        await call("download.start", { tag: currentTag, name: asset.name });
      }
      setNotice("已排队下载 " + assets.length + " 个文件。", "ok");
    } catch (err) {
      setNotice("批量下载失败：" + err.message, "warn");
    } finally {
      setDownloadingVersion(false);
      await loadState();
    }
  }, [currentDetail, currentTag, loadState]);

  /**
   * 后端事件：回填入库一版就拉一次列表，不靠定时轮询。
   *
   * 后端在 onProgress 里每入库一版推一次 oh-releases:backfill（state=progress），
   * 所以这里的节奏就是后端的真实入库节奏——一条推一次，没新条目就一条也不会来。
   * 轮询留着只当兵底：事件通道不可用、或者事件在页面没打开时发掉了，还能靠它
   * 把状态拉齐（见下一个 effect）。
   */
  /** 事件通道能不能用：订阅成功就说明能用，轮询据此决定是兵底还是主路。 */
  const eventsLiveRef = React.useRef(false);

  /** 下载进度：事件只带进度，按 key 合进本地快照，不重拉整份状态。 */
  const applyDownloadProgress = React.useCallback((payload) => {
    const key = String(payload?.key ?? "");
    if (!key) return;
    setAppState((prev) => {
      if (!prev || !Array.isArray(prev.downloads)) return prev;
      let touched = false;
      const downloads = prev.downloads.map((row) => {
        if (!row || row.key !== key) return row;
        touched = true;
        return {
          ...row,
          done: Number(payload.done) || 0,
          total: Number(payload.total) || Number(row.total) || 0,
          speed: Number(payload.speed) || 0,
        };
      });
      return touched ? { ...prev, downloads } : prev;
    });
  }, []);

  /** 未读：事件只带一个数，换掉 count，其余字段留着。 */
  const applyUnreadEvent = React.useCallback((payload) => {
    const count = Number(payload?.unread);
    if (!Number.isFinite(count)) return;
    setUnread((prev) => ({ ...prev, count }));
  }, []);

  React.useEffect(() => {
    const offs = [];
    let cancelled = false;
    const subscribe = (type, handler) => {
      const live = onEvent(type, handler);
      offs.push(live.off);
      live.ready.then((ok) => {
        if (cancelled) {
          live.off();
          return;
        }
        if (ok) eventsLiveRef.current = true;
      });
    };

    subscribe("oh-releases:backfill", () => {
      // 不依赖 payload 的形状：收到就查库。后端只在“入库了一版”和“整个回填
      // 结束”时推这个事件，两种都该重拉一次列表，所以不需要分辨。
      loadState();
      loadPage()
        .then((page) => mergeList(page.items, page.total))
        .catch(() => {});
    });
    subscribe("oh-releases:download", () => loadState());
    // 进度：事件带 done/total/speed，直接改那一行，不重拉整份状态。
    subscribe("oh-releases:download-progress", (payload) => applyDownloadProgress(payload));
    // 未读：定时检查入库新版本时推一次，页面不用自己守哨兵。
    subscribe("oh-releases:activity", (payload) => applyUnreadEvent(payload));
    // 发群进度只改附件行的状态，不重拉详情：后端每 2 秒推一次，整份重拉太奢侈。
    subscribe("oh-releases:group-upload", (payload) => applyUploadEvent(payload));
    subscribe("oh-releases:release", () => {
      loadState();
      loadPage()
        .then((page) => mergeList(page.items, page.total))
        .catch(() => {});
    });

    return () => {
      cancelled = true;
      for (const off of offs) {
        try {
          off();
        } catch {
          // 已经解绑。
        }
      }
    };
  }, [loadState, loadPage, mergeList, applyUploadEvent, applyDownloadProgress, applyUnreadEvent]);

  /**
   * 当前版本换了、手头却没有它的详情时去取。
   *
   * 详情只由 goTo 与首屏发，而列表会因新版本入库而重排：index 0 换人、按 tag
   * 重定位到别的行，currentTag 都跟着变。少了这一步，新版本出现后正文会一直
   * 停在“正在读这一版的内容…”。
   */
  React.useEffect(() => {
    if (status !== "ready" || !currentTag) return;
    if (detailsRef.current[currentTag]) return;
    setDetailError(null);
    loadDetail(currentTag, false).catch((err) => setDetailError(err));
  }, [status, currentTag, loadDetail]);

  /**
   * 数据哨兵：页面可见时对一次库里的版本数。
   *
   * 后端的 oh-releases:release / oh-releases:backfill 事件要 app/events.emit
   * 授权（默认关闭），拿不到授权时一条也送不到页面。那时如果没有自己的轮询，
   * 新版本就只能靠用户点“刷新”或重开卡才出现；而下载页自己在轮询，照常更新，
   * 看上去就像“只有下载页是活的”。
   *
   * 一跳只读一次 /state（本进程内查库计数），拿到 counts.versions 与上次对一下，
   * 变了才去拉列表。页面不可见时不发请求；切回可见时补一拍。
   */
  const SENTINEL_MS = 10000;

  React.useEffect(() => {
    if (status !== "ready") return undefined;
    let stopped = false;

    const tick = async () => {
      if (stopped) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      const state = await loadState();
      if (stopped || !state) return;
      const count = Number(state?.counts?.versions);
      if (!Number.isFinite(count)) return;
      const seen = seenCountRef.current;
      seenCountRef.current = count;
      // 第一拍只对齐基线：boot 刚拉过列表，这时候重拉一次没有信息量。
      if (seen === null || seen === count) return;
      const page = await loadPage();
      if (stopped) return;
      mergeList(page.items, page.total);
    };

    // 事件通道在时这一拍只是兵底（新版本已经由事件推过来了），放宽到一分钟；
    // 没有通道时保持十秒。
    // 新版本由事件推过来，这一拍只兵底：防止事件在页面没开时发掉了。
    const timer = setInterval(() => {
      void tick();
    }, eventsLiveRef.current ? 300000 : SENTINEL_MS);
    const onVisibility = () => {
      if (document.visibilityState === "visible") void tick();
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [status, loadState, loadPage, mergeList]);

  /**
   * 页面是否在前台。
   *
   * 卡可能挂在后台（切到别的应用时 iframe 还在），React 不因此停渲染。已读判定
   * 得看人是不是真在看：不可见时到了新版本也照样点亮，不要替人翻过那一页。
   */
  const [pageVisible, setPageVisible] = React.useState(() =>
    typeof document === "undefined" ? true : document.visibilityState !== "hidden",
  );

  React.useEffect(() => {
    if (typeof document === "undefined") return undefined;
    const onVisibility = () => setPageVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  /**
   * 停在最新一版就算看过。
   *
   * 判据是「视图在版本、位置是第一版、页面在前台、列表已经就绪」。翻在旧版时
   * 不算：那一刻用户在看历史，没有理由替他把更新的那些标成已读。
   *
   * 「已读」只有后端那一条路：前端不存标记，也不自己算数量，发一个 POST /seen
   * 让后端把锚点写进库，顺带把宿主卡片页按钮上那颗点灭掉。
   */
  const seenSentRef = React.useRef(null);
  React.useEffect(() => {
    if (status !== "ready" || view !== VIEW_RELEASES || index !== 0) return;
    if (!pageVisible) return;
    const latestTag = list.items[0]?.tag ?? null;
    if (!latestTag) return;
    const current = unreadRef.current;
    // 已经对齐（无未读、且锚点就是这一版）就不必再问一次。
    if (current?.latestTag === latestTag && Number(current?.count) === 0) return;
    // 同一个 tag 只发一次：/state 每十秒回来一次，不能每跳一下都写库。
    if (seenSentRef.current === latestTag) return;
    seenSentRef.current = latestTag;
    call("seen.mark")
      .then((result) => {
        if (result?.unread) setUnread(result.unread);
      })
      .catch(() => {
        // 没写成不是用户的错：松开这个门，下次 /state 回来再试一次。
        if (seenSentRef.current === latestTag) seenSentRef.current = null;
      });
  }, [status, view, index, list.items, pageVisible]);

  // ---- 渲染

  /**
   * 切视图时顺手把新视图该拉的也拉一遍。
   *
   * 设置/任务面板本就会在挂载时自拉，但顶栏读数（版本数、上次检查）只在
   * loadState 里更新；切页不重拉就会停在上一次的读数上。
   */
  const onViewChange = React.useCallback(
    (next) => {
      setView(next);
      loadState().catch(() => {});
    },
    [loadState],
  );

  const head = h(StatusHead, {
    state: appState,
    counts: appState?.counts ?? { versions: list.total },
    unread,
    onRefresh,
    onCheck,
    refreshing,
    checking,
    view,
    onViewChange,
  });

  /**
   * 下载 / 设置 / 版本三页常驻，切页只换显示的那一层，不卸载重建。
   *
   * 这样顶栏的「刷新」能一次把三份数据都重拉（nonce 一变，三个面板都会响应），
   * 也保住各自的面板状态：设置页的镜像草稿、任务页的滚动位置、版本页的翻页位置。
   */
  const tasksView = h(
    "div",
    { className: "or-view" + (view === VIEW_TASKS ? "" : " or-view-hidden") },
    h(
      "div",
      { className: "or-set-body" },
      h(
        "div",
        { className: "or-set-view" },
        h(TasksPanel, {
          key: "tasks-" + refreshNonce,
          active: view === VIEW_TASKS,
          onToast: (message, tone) => setNotice(message, tone),
          refreshNonce,
        }),
      ),
    ),
  );

  const settingsView = h(
    "div",
    { className: "or-view" + (view === VIEW_SETTINGS ? "" : " or-view-hidden") },
    h(
      "div",
      { className: "or-set-body" },
      h(
        "div",
        { className: "or-set-view" },
        h(SettingsPanel, {
          key: "settings-" + refreshNonce,
          onSaved: () => loadState().catch(() => {}),
          refreshNonce,
        }),
      ),
    ),
  );

  if (status === "loading") {
    return h(
      "div",
      { className: "or-card" },
      head,
      h(
        "div",
        { className: "or-view" + (view === VIEW_RELEASES ? "" : " or-view-hidden") },
        h("div", { className: "or-state" }, h(Busy, { label: "正在载入版本…" })),
      ),
      tasksView,
      settingsView,
    );
  }

  if (status === "error") {
    return h(
      "div",
      { className: "or-card" },
      head,
      h(
        "div",
        { className: "or-view" + (view === VIEW_RELEASES ? "" : " or-view-hidden") },
        h(
          "div",
          { className: "or-state" },
          h(ErrorState, {
            title: "读不到版本数据",
            message: error?.message ?? "未知错误",
            action: h(Button, { variant: "secondary", size: "sm", onClick: boot }, "重试"),
          }),
        ),
      ),
      tasksView,
      settingsView,
    );
  }

  const downloads = Array.isArray(appState?.downloads) ? appState.downloads : [];
  const backfillRunning = appState?.backfill?.state === "running";

  // 只在真的没有任何数据时才用空态占位。回填进行中已经有条目时照常展示，
  // 不逼用户等它跑完——回填可能走上百步，干等一张空卡没有道理。
  if (list.total === 0) {
    const progress = appState?.backfill?.progress ?? null;
    const storedCount = Number.isFinite(progress?.stored) ? progress.stored : null;
    return h(
      "div",
      { className: "or-card" },
      head,
      h(
        "div",
        { className: "or-view" + (view === VIEW_RELEASES ? "" : " or-view-hidden") },
        h(
          "div",
          { className: "or-body" },
          h(
            "div",
            { className: "or-inner" },
            h(
              "div",
              { className: "or-state" },
              h(EmptyState, {
                title: backfillRunning ? "正在获取历史版本" : "还没有版本数据",
                description: backfillRunning
                  ? "首条版本取回来就会出现在这里，不必等它全部跑完。"
                  : "点“检查”手动取一次，或等定时检查到点。",
                action: h(
                  Button,
                  { variant: "secondary", size: "sm", onClick: onRefresh },
                  "刷新看看",
                ),
              }),
              backfillRunning && storedCount === null
                ? h(Busy, { label: "正在回填…" })
                : null,
            ),
          ),
        ),
      ),
      tasksView,
      settingsView,
    );
  }

  const assetProgress = {};
  for (const record of downloads) {
    if (record && typeof record.key === "string") assetProgress[record.key] = record;
  }

  /** 这个版本各份文件的发群状态，按文件名索引。 */
  const uploadsByName = {};
  for (const row of Array.isArray(currentDetail?.groupUploads) ? currentDetail.groupUploads : []) {
    if (row && typeof row.name === "string") uploadsByName[row.name] = row;
  }
  /** 失败或中断的那几份：只有它们才需要重试入口。 */
  const failedUploads = (Array.isArray(currentDetail?.groupUploads) ? currentDetail.groupUploads : []).filter(
    (row) => row && row.state === "failed",
  );

  /**
   * 资产区：安装包 / 压缩包 / 清单与校验，三组平行。
   *
   * 独立成一个元素而不是塞在版本内容的 FadeIn 里：宽屏时它要作为右栏单独
   * 定位（见 releases.css 的 @media 段），只有独立的直接子元素才能进 grid。
   */
  const assetsBlock = (() => {
    if (!Array.isArray(currentDetail?.assets) || currentDetail.assets.length === 0) return null;
    const groups = groupAssets(currentDetail.assets);

    /** 一组附件：小标题 + 计数 + 用途 + 行。空组不渲染。 */
    const group = (key, title, hint, list, action) =>
      list.length
        ? h(
            "div",
            { className: "or-asset-group", key },
            h(
              "div",
              { className: "or-asset-group__head" },
              h("h3", { className: "or-asset-group__title" }, title),
              h("span", { className: "hs-caption" }, String(list.length)),
              hint ? h("span", { className: "or-asset-group__hint" }, hint) : null,
              action ? h("span", { className: "or-asset-group__action" }, action) : null,
            ),
            h(
              "ul",
              { className: "or-assets" },
              list.map((asset) =>
                h(AssetRow, {
                  key: asset.name,
                  tag: currentTag,
                  asset,
                  progress: assetProgress[currentTag + "/" + asset.name] ?? null,
                  onDownload,
                  downloading: Boolean(downloading[currentTag + "/" + asset.name]),
                  upload: uploadsByName[asset.name] ?? null,
                  onUpload,
                }),
              ),
            ),
          )
        : null;

    return h(
      "div",
      { className: "hs-section or-assets-aside" },
      h(
        "div",
        { className: "hs-section-head" },
        h("h2", { className: "hs-heading" }, "资产"),
        h("span", { className: "hs-caption" }, currentDetail.assets.length + " 个文件"),
      ),
      // 发群是自动任务，平时这里不出声；有失败或中断才给一行提示与重试。
      failedUploads.length
        ? h(
            "div",
            { className: "or-asset-retry" },
            h(
              "span",
              { className: "or-asset-retry__text" },
              failedUploads.length + " 份没传进群" + (failedUploads[0]?.error ? "：" + failedUploads[0].error : ""),
            ),
            h(
              Button,
              { variant: "secondary", size: "sm", loading: retryingGroup, onClick: onRetryGroup },
              "重试发群",
            ),
          )
        : null,
      group(
        "installers",
        "安装包",
        "双击安装",
        groups.installers,
        groups.installers.length
          ? h(
              Button,
              { variant: "ghost", size: "sm", loading: downloadingVersion, onClick: onDownloadAll },
              "全部下载",
            )
          : null,
      ),
      group("archives", "压缩包", "解压后使用", groups.archives, null),
      group("extras", "清单与校验", "自动更新与校验用", groups.extras, null),
    );
  })();

  // 版本头与摘要固定在卡片上部，不在滚动区里——这样它和资产栏不会
  // 在同一个滚动层里争位置。
  const pinned = h(
    CardErrorBoundary,
    { resetKey: currentTag, onReset: () => goTo(0) },
    h(
      "div",
      { className: "or-pinned" },
      h(
        "div",
        { className: "or-pinned__inner" },
        h(
          FadeIn,
          { key: currentTag ?? "empty", preset: "paperGentle", className: "or-fade" },
          h(VersionHeader, {
            item: currentItem,
            detail: currentDetail,
            isFresh: Boolean(currentItem?.tag && justArrived.has(currentItem.tag)),
          }),
          currentDetail
            ? h(
                "div",
                { className: "or-panel" },
                h("p", { className: "or-summary" }, pickText(currentDetail.summary) ?? "这一版没有摘要。"),
              )
            : null,
          detailError
            ? h(ErrorState, {
                title: "这一版的详情读不出来",
                message: detailError.message,
                action: h(
                  Button,
                  {
                    variant: "secondary",
                    size: "sm",
                    onClick: () => {
                      setDetailError(null);
                      loadDetail(currentTag, true).catch((err) => setDetailError(err));
                    },
                  },
                  "重试",
                ),
              })
            : null,
          !currentDetail && !detailError
            ? h(
                "div",
                { className: "or-state" },
                h(Busy, { label: "正在读这一版的内容…" }),
                detailSlow
                  ? h(
                      "div",
                      { className: "or-slow" },
                      "比平时久了一些。",
                      h(
                        Button,
                        {
                          variant: "secondary",
                          size: "sm",
                          onClick: () => {
                            setDetailError(null);
                            loadDetail(currentTag, true).catch((err) => setDetailError(err));
                          },
                        },
                        "重试",
                      ),
                    )
                  : null,
              )
            : null,
        ),
      ),
    ),
  );

  const body = h(
    "div",
    { className: "or-body" },
    h(
      CardErrorBoundary,
      { resetKey: currentTag, onReset: () => goTo(0) },
      h(
        "div",
        { className: "or-inner" },
        // 变更条目在左栏。
        h(
          "div",
          { className: "or-main" },
          h(
            "div",
            { className: "or-scroll" },
            Array.isArray(currentDetail?.items) && currentDetail.items.length
              ? h(
                  "div",
                  { className: "hs-section" },
                  h(
                    "div",
                    { className: "hs-section-head" },
                    h("h2", { className: "hs-heading" }, "变更"),
                    h("span", { className: "hs-caption" }, currentDetail.items.length + " 条"),
                  ),
                  /* 自己包一层来管条间距：AnimatedList 内部会再套动效元素，
                     它的 className 落在哪一层不可控。 */
                  h(
                    "div",
                    { className: "or-items" },
                    h(
                      AnimatedList,
                      { layoutId: "or-items-" + currentTag },
                      currentDetail.items.map((item, i) => h(ItemEntry, { key: item?.id ?? i, item, index: i })),
                    ),
                  ),
                )
              : null,
            Array.isArray(currentDetail?.items) && currentDetail.items.length === 0
              ? h(Notice, null, "这一版没有分条列出变更，看看上面的摘要。")
              : null,
            currentDetail?.noUserFacingChanges === true
              ? h(Notice, null, "这一版没有面向使用者的变化。")
              : null,
          ),
        ),
        assetsBlock,
        h(
          "div",
          { className: "or-aside-notes" },
          currentDetail && currentDetail.assetsLoaded === false && !currentDetail.assets?.length
            ? h(Notice, null, "附件清单还在取……")
            : null,
          currentDetail && currentDetail.assetsError
            ? h(Notice, { tone: "warn" }, "附件清单没取到：" + (currentDetail.assetsError.message ?? "网络问题"))
            : null,
          currentDetail &&
          Array.isArray(currentDetail.assets) &&
          currentDetail.assets.length === 0 &&
          currentDetail.assetsLoaded
            ? h(Notice, null, "这一版没有上传附件。")
            : null,
        ),
      ),
    ),
  );

  // 数据来源钉在卡底：它是常驻的低价值信息，跟着正文滚动会一直占着视线。
  // 只展示不做成链接：宿主的界面能力白名单里，external.open 不含 card 槽位，
  // 而这面卡就是 card 槽位；服务端与客户端分开部署后，让服务器开浏览器也不对。
  const foot = currentDetail
    ? h(
        "div",
        { className: "or-source" },
        h(
          "div",
          { className: "or-source__inner" },
          h("span", { className: "or-source__label" }, "数据来源："),
          h(
            "span",
            { className: "or-source__url", title: currentDetail.sourceUrl ?? "" },
            formatSourceUrl(currentDetail.sourceUrl),
          ),
        ),
      )
    : null;

  return h(
    "div",
    { className: "or-card" },
    head,
    h("div", { className: "or-view" + (view === VIEW_RELEASES ? "" : " or-view-hidden") }, pinned, body, foot),
    tasksView,
    settingsView,
  );
}

// ---------------------------------------------------------------- 挂载

/** 整卡级错误边界：任何未捕获的渲染/生命周期错误都在这里停下来，给出可见的错误。 */
class RootBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error) {
    // 控制台也留一份，方便在开发者工具里看完整堆栈。
    try {
      console.error("[oh-releases] 页面出错：", error);
    } catch {
      // 忽略
    }
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return h(
      "div",
      { className: "or-crash" },
      h("div", { className: "or-crash__title" }, "OH Releases 没能显示出来"),
      h("div", { className: "or-crash__body" }, String(error?.message ?? error)),
      h(
        "div",
        { className: "or-crash__hint" },
        "这是页面自身的问题，不影响已经取回的版本数据。点下面重试，或者去设置页看状态。",
      ),
      h(
        "button",
        {
          type: "button",
          className: "or-crash__btn",
          onClick: () => window.location.reload(),
        },
        "重新加载",
      ),
    );
  }
}

const container = document.getElementById("root");

if (container) {
  container.textContent = "";
  // AppUiProvider 是必需的：它挂出 [data-hana-app-ui]，而 @hana/app-sdk/components.css
  // 的规则全部限定在这个属性下面。少了它，宿主控件会渲染出没有样式的裸元素。
  //
  // 它自己也渲染一层 div（默认只带 min-width:0，高度是 auto）。卡面要撑满整块，
  // 就必须把这一层也铺满，否则 .or-card 的 height:100% 无从解析、底部的翻页条会
  // 跑到可见区外面去。样式写在 releases.css 的 .or-host 里。
  //
  // 错误边界必须包在**整张卡外面**：卡自己的 effect、事件处理、数据装载都可能
  // 抛异常，只包住内容区接不住它们，整页依旧变白屏。
  createRoot(container).render(
    h(
      RootBoundary,
      null,
      h(AppUiProvider, { className: "or-host" }, h(ReleasesCard)),
    ),
  );
}

