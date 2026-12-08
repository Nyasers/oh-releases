import { hana } from "@hana/app-sdk/ui";
import { request, onEvent } from "./bridge.js";
import React from "react";
import { EmptyState, ErrorState, Tooltip } from "@hana/app-sdk/components";
import { Busy, Button, Tabs } from "./m3.js";

/**
 * 任务视图（ui/src/releases.js 调用）。
 *
 * 两件事：下载到本地的文件、传到群里的文件。它们都是“正在干活、可能卡住、需要
 * 有人插手”的活，所以放在同一页里看，不分成两个入口。
 *
 * 下载数据来自 /downloads（透传常驻下载服务的快照，连接数是真开的连接数）；
 * 传群数据来自 /group/uploads（App 自己的表，一行一个文件）。
 *
 * ## 为什么不自己轮询
 *
 * 有任务在跑的时候才轮询（1 秒一拍），全部结束后慢下来。没任务还一直问，等于
 * 让一个看不见的定时器持续打后端。
 */

const h = React.createElement;

/** 有任务在跑时的刷新间隔。连接数和速度是活的，慢了看着就像卡住。 */
const POLL_MS = 1000;

/**
 * 没任务时的刷新间隔。
 *
 * 下载是从版本页发起的，本页没有事件可听时只能靠轮询发现新任务。
 * 两秒一次、一次只读内存快照，开销可以忽略。
 */
const IDLE_POLL_MS = 2000;

/** 事件通道能用时的兵底刷新间隔：只防事件丢失。 */
const FALLBACK_MS = 60000;

/**
 * 总连接数的档位：1、2、4、8 … 1024。
 *
 * 并发数差一倍才算一档，微调没有意义；而界面上只放一对普通的加减按钮，
 * 保持和别处一致，不必让人先理解“这是指数控件”。
 *
 * 值始终是一个 2 的幂：只有这两个按钮和设置页会改它，两处都只走档位。
 */
const LIMIT_MAX = 1024;

/** 下一个档位（已到上限就不动）。 */
function nextPowerOfTwo(cur) {
  const v = Math.max(1, Number(cur) || 1);
  return Math.min(LIMIT_MAX, v << 1);
}

/** 上一个档位（已到 1 就不动）。 */
function prevPowerOfTwo(cur) {
  const v = Math.max(1, Number(cur) || 1);
  return Math.max(1, v >> 1);
}

const STATE_LABEL = {
  queued: "排队中",
  waiting: "等连接",
  running: "下载中",
  paused: "已暂停",
  completed: "已完成",
  failed: "失败",
  canceled: "已取消",
};

/** 传群任务的阶段名。与库里 group_uploads.state 一一对应。 */
const UPLOAD_STATE_LABEL = {
  preparing: "准备中",
  uploading: "传群中",
  done: "已传完",
  failed: "失败",
};

/** 只有这几个状态还需要持续刷新。 */
const ACTIVE_STATES = new Set(["queued", "waiting", "running", "paused"]);
const ACTIVE_UPLOAD_STATES = new Set(["preparing", "uploading"]);

/**
 * 分片可视化。
 *
 * 横轴就是文件位置，每片画在它真正所在的地方。这样能看到几条连接各拿一段、
 * 一起往前推，而不是一根总进度条从 0 涨到 100%。
 *
 * 为什么不用「每片一根等宽柱」：片数会从 125 长到两三百，等宽柱后期会碎成一片，
 * 反而看不出在干什么。位置映射不会——片变小时它在那一段里变细，仍然对得上文件。
 *
 * 颜色分三种：已写完（实）、正在下（半透）、未开始（底）。
 * 「正在下」怎么分辨：有 written 但没写满的片。
 */
function SegmentBar({ segments, total, fallbackPct, mode }) {
  // 单连接下载没有分片表，退回普通进度条。
  const continuous = mode !== "segments";
  if (!Array.isArray(segments) || segments.length === 0 || !total) {
    return h(
      "div",
      { className: "or-dl-bar" },
      h("div", { className: "or-dl-bar__fill", style: { width: (fallbackPct ?? 0) + "%" } }),
    );
  }

  /**
   * 连续视图。
   *
   * 一根普通进度条，但把「正在被接管」的部分画出来——连续视图本来只能看出下了
   * 多少，看不出“谁在同时跑”。
   *
   * 位置不按分片真实位置铺，而是从左往右接在已下量后面：
   * 这个视图表达的是“一共下了多少”，不是“文件哪些区间写过了”。
   * 所以已完成量 + 各正在写的片已写量 = 填充宽度，一条接一条排。
   * 按真实位置铺会有空洞，看上去反而不像进度。
   */
  if (continuous) {
    const doneBytes = segments.reduce((sum, seg) => sum + Math.min(seg[2], seg[1]), 0);
    const live = segments.filter((seg) => seg[2] < seg[1] && seg[3] === 1);
    const donePct = total ? (doneBytes / total) * 100 : 0;

    // 先给底色，再从左往右依次盖：已下量、每个在写片的单独一段、片间空白。
    // 段与段之间用不同深浅区分，不叠加位置信息。
    return h(
      "div",
      { className: "or-dl-bar", role: "progressbar", "aria-valuenow": Math.round(fallbackPct ?? 0) },
      h("div", { className: "or-dl-bar__fill", style: { width: donePct + "%" } }),
      live.map((seg, i) => {
        const widthPct = total ? (Math.min(seg[2], seg[1]) / total) * 100 : 0;
        // 刚接手的片已写量为 0，也得占位：它就是“正在跑”的那一段，
        // 否则界面上的段数会比实际连接数少。给一条最细的可见宽度。
        return h("span", {
          key: i,
          className: "or-dl-bar__busy" + (widthPct <= 0 ? " is-idle" : ""),
          style: widthPct > 0 ? { width: widthPct + "%" } : undefined,
        });
      }),
    );
  }

  return h(
    "div",
    { className: "or-dl-segbar", role: "progressbar", "aria-valuenow": Math.round(fallbackPct ?? 0) },
    // 分片之间留一条缝：没这道缝，两片颜色相同的地方会粘成一片，看不出分段。
    // 缝用 background 的渐变做，比多几百个元素便宜。
    h(
      "div",
      { className: "or-dl-segbar__track" },
      segments.map((seg, i) => {
        const [start, length, written, busy] = seg;
        const left = (start / total) * 100;
        const width = (length / total) * 100;
        const filled = written >= length;
        // 是否被接管由后端直接给，不靠 written > 0 反推：
        // 刚领到手的片已写量还是 0，反推会漏报。
        const live = !filled && busy === 1;
        return h("span", {
          key: i,
          className:
            "or-dl-segbar__piece" +
            (filled ? " is-done" : live ? " is-live" : ""),
          style: {
            left: left + "%",
            width: width + "%",
            // 正在下的那片把一个内层宽度当进度用。
            ...(live ? { "--piece-fill": (written / length) * 100 + "%" } : null),
          },
        });
      }),
    ),
  );
}

/** 字节数按人读的方式写。一位小数够用，再多就是噪声。 */
function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = n;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return (unit === 0 ? Math.round(value) : value.toFixed(1)) + " " + units[unit];
}

/** 速度的写法：0 就是 0，不要显示成「0.0 B/s」那种半死不活的样子。 */
function formatSpeed(bytesPerSec) {
  const n = Number(bytesPerSec);
  if (!Number.isFinite(n) || n <= 0) return null;
  return formatBytes(n) + "/s";
}

function percentOf(done, total) {
  if (!Number.isFinite(total) || total <= 0) return null;
  return Math.max(0, Math.min(100, (Number(done) / total) * 100));
}

// ---------------------------------------------------------------- 汇总条

/**
 * 顶部汇总：总速度、连接占用、总连接数调节。
 *
 * 连接数是全局的，所以放在汇总条上而不是每个任务里——每个任务各调一个「连接数」
 * 只会让人以为那是加法。
 */
function SummaryBar({ pool, totalSpeed, activeCount, onLimitChange, onLimitStep, busy, mode, onModeChange }) {
  const limit = Number(pool?.limit) || 0;
  const inUse = Number(pool?.inUse) || 0;
  const speed = formatSpeed(totalSpeed);

  return h(
    "div",
    { className: "or-dl-summary" },
    h(
      "div",
      { className: "or-dl-summary__readings" },
      h(
        "span",
        { className: "or-dl-summary__speed" },
        speed ? speed : "—",
        h("span", { className: "or-dl-summary__unit" }, "总速度"),
      ),
      h(
        "span",
        { className: "or-dl-summary__stat" },
        "连接 ",
        h("strong", null, inUse),
        " / ",
        h("strong", null, limit),
      ),
      h(
        "span",
        { className: "or-dl-summary__stat" },
        activeCount > 0 ? activeCount + " 个任务在跑" : "没有任务在跑",
      ),
    ),
    h(
      "div",
      { className: "or-dl-summary__control" },
      // 显示方式：分片看出并行结构，连续看出整体进度。两者信息不同，不该只给一种。
      h(
        Tooltip,
        { content: "分片按文件位置分格显示，能看出多连接并行的样子；连续就是一根普通进度条" },
        h("span", { className: "or-dl-summary__label" }, "显示"),
      ),
      h(Tabs, {
        items: [
          { value: "segments", label: "分片" },
          { value: "continuous", label: "连续" },
        ],
        value: mode,
        onChange: onModeChange,
        ariaLabel: "切换进度显示方式",
        variant: "segmented",
        className: "or-dl-modes",
      }),
      h(
        Tooltip,
        { content: "所有下载任务加起来最多同时开多少条连接" },
        h("span", { className: "or-dl-summary__label" }, "总连接数"),
      ),
      h(
        "div",
        { className: "or-dl-steps" },
        // 就把当前值看成 2^n：左减指数、右加指数。
        //
        // 按钮写 −/+ 与实际行为一致（点一下确实变小/变大），
        // 而步长是翻倍/减半，不用一下一下磨。
        h(
          Button,
          {
            variant: "ghost",
            size: "sm",
            disabled: busy || limit <= 1,
            onClick: () => onLimitStep(-1),
            "aria-label": "减少总连接数",
          },
          "−",
        ),
        h("span", { className: "or-dl-steps__value" }, limit),
        h(
          Button,
          {
            variant: "ghost",
            size: "sm",
            disabled: busy || limit >= 1024,
            onClick: () => onLimitStep(1),
            "aria-label": "增加总连接数",
          },
          "+",
        ),
      ),
    ),
  );
}

// ---------------------------------------------------------------- 单条任务

function DownloadRow({ item, onAction, busyKey, mode }) {
  const state = item.state;
  const label = STATE_LABEL[state] ?? state;
  const pct = percentOf(item.done, item.total);
  const speed = state === "running" ? formatSpeed(item.speed) : null;
  const busy = busyKey === item.key;
  const conns = Number(item.connections) || 0;

  const canPause = state === "running" || state === "queued";
  const canResume = state === "paused";
  const canCancel = state === "running" || state === "queued" || state === "paused";

  return h(
    "div",
    { className: "or-dl-row or-dl-row--" + state },
    h(
      "div",
      { className: "or-dl-row__head" },
      h(
        "div",
        { className: "or-dl-row__title" },
        h("span", { className: "or-dl-row__name", title: item.name }, item.name),
        h("span", { className: "or-dl-row__tag" }, item.tag),
      ),
      h("span", { className: "or-dl-row__state or-dl-row__state--" + state }, label),
    ),

    h(SegmentBar, { segments: item.segments, total: item.total, fallbackPct: pct, mode }),

    h(
      "div",
      { className: "or-dl-row__foot" },
      h(
        "div",
        { className: "or-dl-row__meta" },
        h(
          "span",
          { className: "or-dl-row__size" },
          formatBytes(item.done),
          " / ",
          item.total ? formatBytes(item.total) : "未知",
          pct !== null ? "  ·  " + pct.toFixed(1) + "%" : null,
        ),
        // 速度与连接数是「正在下」才有意义的东西，别的状态显示出来只会让人困惑。
        speed ? h("span", { className: "or-dl-row__speed" }, speed) : null,
        state === "running" || state === "queued"
          ? h("span", { className: "or-dl-row__conns" }, conns + " 条连接")
          : null,
        state === "paused" && conns === 0
          ? h("span", { className: "or-dl-row__conns" }, "连接已释放")
          : null,
        item.error
          ? h("span", { className: "or-dl-row__error", title: item.error.message }, item.error.message ?? "失败")
          : null,
      ),

      // 按钮跟在读数同一行的右端：单独占一行会白费半张卡的高度。
      canPause || canResume || canCancel
        ? h(
            "div",
            { className: "or-dl-row__actions" },
            canPause
              ? h(
                  Button,
                  { variant: "secondary", size: "sm", loading: busy, onClick: () => onAction(item, "pause") },
                  "暂停",
                )
              : null,
            canResume
              ? h(
                  Button,
                  { variant: "primary", size: "sm", loading: busy, onClick: () => onAction(item, "resume") },
                  "继续",
                )
              : null,
            canCancel
              ? h(
                  Button,
                  { variant: "ghost", size: "sm", loading: busy, onClick: () => onAction(item, "cancel") },
                  "取消",
                )
              : null,
          )
        : null,
    ),
  );
}

/**
 * 一份文件在群里的状态。
 *
 * 传完的不列出来：那一列只在真出问题时才说话，页面上也一样。
 */
function UploadRow({ item, onRetry, busy }) {
  const state = item.state;
  const label = UPLOAD_STATE_LABEL[state] ?? state;
  const pct = percentOf(item.sent, item.total);

  return h(
    "div",
    { className: "or-dl-row or-dl-row--" + (state === "failed" ? "failed" : "running") },
    h(
      "div",
      { className: "or-dl-row__head" },
      h(
        "div",
        { className: "or-dl-row__title" },
        h("span", { className: "or-dl-row__name", title: item.name }, item.name),
        h("span", { className: "or-dl-row__tag" }, item.tag),
      ),
      h("span", { className: "or-dl-row__state or-dl-row__state--" + (state === "failed" ? "failed" : "running") }, label),
    ),
    h(
      "div",
      { className: "or-dl-bar", role: "progressbar", "aria-valuenow": Math.round(pct ?? 0) },
      h("div", { className: "or-dl-bar__fill", style: { width: (pct ?? 0) + "%" } }),
    ),
    h(
      "div",
      { className: "or-dl-row__foot" },
      h(
        "div",
        { className: "or-dl-row__meta" },
        h(
          "span",
          { className: "or-dl-row__size" },
          item.total ? formatBytes(item.sent ?? 0) + " / " + formatBytes(item.total) : "大小未知",
          pct !== null ? "  ·  " + pct.toFixed(1) + "%" : null,
        ),
        item.error
          ? h("span", { className: "or-dl-row__error", title: item.error }, String(item.error))
          : null,
      ),
      state === "failed"
        ? h(
            "div",
            { className: "or-dl-row__actions" },
            h(
              Button,
              { variant: "primary", size: "sm", loading: busy, onClick: () => onRetry(item) },
              "重传",
            ),
          )
        : null,
    ),
  );
}

// ---------------------------------------------------------------- 主体

export function TasksPanel({ onToast, refreshNonce, active = true }) {
  const [data, setData] = React.useState(null);
  const [error, setError] = React.useState(null);
  const [loading, setLoading] = React.useState(true);
  /** 进度显示方式。默认分片：它多给一层信息，看不惯的可以切回连续。 */
  const [mode, setMode] = React.useState(() => {
    try {
      const saved = localStorage.getItem("oh-releases:bar-mode");
      if (saved === "continuous" || saved === "segments") return saved;
    } catch {
      // 存储不可用就用默认值。
    }
    return "segments";
  });

  const changeMode = React.useCallback((next) => {
    setMode(next);
    try {
      localStorage.setItem("oh-releases:bar-mode", next);
    } catch {
      // 记不住就只在本次生效。
    }
  }, []);
  const [busyKey, setBusyKey] = React.useState(null);
  /** 传群那边的行，一行一份文件。 */
  const [uploads, setUploads] = React.useState([]);
  const [uploadBusy, setUploadBusy] = React.useState(null);
  const [limitBusy, setLimitBusy] = React.useState(false);
  /** 用户手动改了连接数后，用这个值覆盖服务返回的旧值，避免闪回。 */
  const [pendingLimit, setPendingLimit] = React.useState(null);

  const load = React.useCallback(async () => {
    try {
      const [next, uploadPage] = await Promise.all([
        request("downloads.list"),
        // 传群的任务读 App 自己的表；它读不到不该把下载一并砸了。
        request("group.uploads", { pending: 1 }).catch(() => null),
      ]);
      setData(next);
      if (uploadPage) setUploads(Array.isArray(uploadPage.items) ? uploadPage.items : []);
      setError(null);
      return next;
    } catch (loadError) {
      setError(loadError);
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  /** 进度事件只改那一行，不重拉：连接池与总速度也在事件里。 */
  const applyProgress = React.useCallback((payload) => {
    const key = String(payload?.key ?? "");
    if (!key) return;
    setData((prev) => {
      if (!prev) return prev;
      const downloads = Array.isArray(prev.downloads)
        ? prev.downloads.map((row) =>
            row && row.key === key
              ? {
                  ...row,
                  done: Number(payload.done) || 0,
                  total: Number(payload.total) || Number(row.total) || 0,
                  speed: Number(payload.speed) || 0,
                  connections: Number(payload.connections) || 0,
                }
              : row,
          )
        : prev.downloads;
      return {
        ...prev,
        downloads,
        pool: payload.pool ?? prev.pool,
        totalSpeed: Number(payload.totalSpeed) || 0,
      };
    });
  }, []);

  /** 事件通道能不能用：订阅成功就说明能用，轮询据此决定是兵底还是主路。 */
  const eventsLiveRef = React.useRef(false);

  /** 事件叫醒的重拉：下载进度一秒能来好几帧，这里压到 600 毫秒一次。 */
  const lastWakeRef = React.useRef(0);
  const wake = React.useCallback(() => {
    // 任务页没打开就不拉：事件照旧收着，但页面看不到，没必要每次都去查一遍。
    if (!active) return;
    const now = Date.now();
    if (now - lastWakeRef.current < 600) return;
    lastWakeRef.current = now;
    void load();
  }, [active, load]);

  /** 上传进度：直接改那一行的 sent/total/state；只有终态才回头对一次账。 */
  const applyUpload = React.useCallback(
    (payload) => {
      const tag = String(payload?.tag ?? "");
      const name = String(payload?.name ?? "");
      if (!tag || !name) return;
      const state = typeof payload?.state === "string" ? payload.state : null;
      const sent = Number(payload?.sent) || 0;
      const total = Number(payload?.total) || 0;
      setUploads((prev) =>
        prev.map((row) =>
          row.tag === tag && row.name === name ? { ...row, state: state ?? row.state, sent, total } : row,
        ),
      );
      // 终态要拿最终的 path 与 verified，回过头对一次账。
      if (state === "done" || state === "failed") void load();
    },
    [load],
  );

  /** 下载/发群的终态事件与上传状态变化要重拉；进度由 applyProgress 直接吃。 */
  React.useEffect(() => {
    const offs = [];
    let cancelled = false;
    const bind = (type, handler) => {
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
    bind("oh-releases:download-progress", applyProgress);
    bind("oh-releases:download", wake);
    // 上传进度每秒都在推，不能每次都回头拉一遍快照：直接改那一行。
    bind("oh-releases:group-upload", applyUpload);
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
  }, [applyProgress, applyUpload, wake]);

  /** 快照已经带下载列表、连接池、待传任务：连上就填，不再发 downloads.list。 */
  const seededRef = React.useRef(false);
  React.useEffect(() => {
    const live = onEvent("snapshot", (payload) => {
      if (!payload) return;
      seededRef.current = true;
      if (Array.isArray(payload.downloads)) {
        setData({
          available: true,
          pool: payload.pool ?? null,
          downloads: payload.downloads,
          totalSpeed: payload.totalSpeed ?? 0,
        });
      }
      if (Array.isArray(payload.uploads)) setUploads(payload.uploads);
      setError(null);
      setLoading(false);
    });
    return () => live.off();
  }, []);

  // 挂载与切回任务页时各拉一次；快照先到了就不拉。
  React.useEffect(() => {
    if (!active) return undefined;
    if (seededRef.current) return undefined;
    // 给长连一个先给的窗口，避免刚连上就重复请求同一份数据。
    const timer = setTimeout(() => {
      if (active && !seededRef.current) void load();
    }, 1500);
    return () => clearTimeout(timer);
  }, [active, load]);

  // 顶栏「刷新」按当前视图生效：任务页挂在这里时，nonce 一变就重拉一次。
  const refreshMark = React.useRef(refreshNonce);
  React.useEffect(() => {
    if (refreshNonce === refreshMark.current) return;
    refreshMark.current = refreshNonce;
    void load();
  }, [refreshNonce, load]);

  /**
   * 轮询。
   *
   * 不能只在「有任务在跑」时轮询：下载已完成、页面停在旧的空列表上，
   * 之后从版本页又发起一个下载，这里就得自己发现。事件通道会叫醒它（见上面的
   * 订阅），轮询只当兵底；通道不可用时才回到两秒这种密度。
   *
   * 所以：有活跃任务时快轮询（速度要跟得上），没有时慢轮询。慢轮询的代价
   * 很小：一次 /downloads 只是读内存快照。
   */
  const hasActive =
    (data?.downloads ?? []).some((item) => ACTIVE_STATES.has(item.state)) ||
    uploads.some((item) => ACTIVE_UPLOAD_STATES.has(item.state));
  React.useEffect(() => {
    if (!active) return undefined;
    // 事件负责即时更新，这里只兵底：连不上长连、或事件在页面外面发掉了。
    const timer = setInterval(() => {
      load();
    }, eventsLiveRef.current ? FALLBACK_MS : IDLE_POLL_MS);
    return () => clearInterval(timer);
  }, [active, load]);

  // 服务返回的 limit 与我们刚设的值一致时，撤掉覆盖。
  React.useEffect(() => {
    if (pendingLimit !== null && data?.pool?.limit === pendingLimit) setPendingLimit(null);
  }, [data, pendingLimit]);

  const changeLimit = React.useCallback(
    async (next) => {
      const limit = Math.max(1, Math.min(1024, Math.round(next)));
      if (limit === (pendingLimit ?? data?.pool?.limit)) return;
      setPendingLimit(limit);
      setLimitBusy(true);
      try {
        await request("downloads.pool", { limit });
        await load();
      } catch (limitError) {
        setPendingLimit(null);
        onToast?.("总连接数没改成：" + limitError.message, "error");
      } finally {
        setLimitBusy(false);
      }
    },
    [data, pendingLimit, load, onToast],
  );

  /**
   * 按档位走一步。dir=1 加倍，dir=-1 减半。
   *
   * 基准值取 pendingLimit（已在飞的那个目标）而不是屏幕上的 limit：
   * 连点两下时，第二下到达时第一次的响应往往还没回来，
   * 拿旧值算就会跳错档（曾经从 128 一下跳到 2）。
   * 同时把请求串成一列，不并发发。
   */
  const stepLimiter = React.useRef(Promise.resolve());
  const stepLimit = React.useCallback(
    (dir) => {
      stepLimiter.current = stepLimiter.current.then(() => {
        const base = pendingLimit ?? data?.pool?.limit ?? 1;
        const target = dir > 0 ? nextPowerOfTwo(base) : prevPowerOfTwo(base);
        if (target === base) return undefined;
        return changeLimit(target);
      });
      return stepLimiter.current;
    },
    [pendingLimit, data, changeLimit],
  );

  const act = React.useCallback(
    async (item, action) => {
      setBusyKey(item.key);
      try {
        await request("downloads.action", { key: item.key, action });
        await load();
      } catch (actionError) {
        onToast?.(actionError.message, "error");
      } finally {
        setBusyKey(null);
      }
    },
    [load, onToast],
  );

  /** 重传一份：走与主页同一套接口，同样的去重与卡券。 */
  const retryUpload = React.useCallback(
    async (item) => {
      setUploadBusy(item.tag + "/" + item.name);
      try {
        await request("group.upload", { tag: item.tag, name: item.name });
        await load();
      } catch (retryError) {
        onToast?.(retryError.message, "error");
      } finally {
        setUploadBusy(null);
      }
    },
    [load, onToast],
  );

  if (loading && !data) {
    return h("div", { className: "or-state" }, h(Busy, { label: "正在读取任务…" }));
  }

  if (error && !data) {
    return h(
      "div",
      { className: "or-state" },
      h(ErrorState, {
        title: "读不到任务",
        message: error.message,
        action: h(Button, { variant: "secondary", size: "sm", onClick: load }, "重试"),
      }),
    );
  }

  // 服务起不来：这是真故障，要说清楚，不能显示成「没有任务」。
  if (data && data.available === false) {
    return h(
      "div",
      { className: "or-state" },
      h(ErrorState, {
        title: "下载服务不可用",
        message: data.error ?? "下载服务没有起来，重新发起一次下载会再尝试拉起它。",
        action: h(Button, { variant: "secondary", size: "sm", onClick: load }, "再试一次"),
      }),
    );
  }

  const downloads = data?.downloads ?? [];
  const pool = { ...(data?.pool ?? {}), limit: pendingLimit ?? data?.pool?.limit };
  // 传完的不列出来：这一页只装还没完的活。
  const pendingUploads = uploads.filter((item) => item.state !== "done");
  const activeCount =
    downloads.filter((item) => item.state === "running").length +
    pendingUploads.filter((item) => ACTIVE_UPLOAD_STATES.has(item.state)).length;

  const sections = [];
  if (pendingUploads.length) {
    sections.push(
      h(
        "section",
        { className: "or-task-sec", key: "upload" },
        h(
          "div",
          { className: "or-task-sec__head" },
          h("span", { className: "or-task-sec__title" }, "传群"),
          h("span", { className: "or-task-sec__count" }, String(pendingUploads.length)),
        ),
        h(
          "div",
          { className: "or-dl-list" },
          pendingUploads.map((item) =>
            h(UploadRow, {
              key: item.tag + "/" + item.name,
              item,
              onRetry: retryUpload,
              busy: uploadBusy === item.tag + "/" + item.name,
            }),
          ),
        ),
      ),
    );
  }
  if (downloads.length) {
    sections.push(
      h(
        "section",
        { className: "or-task-sec", key: "download" },
        h(
          "div",
          { className: "or-task-sec__head" },
          h("span", { className: "or-task-sec__title" }, "下载"),
          h("span", { className: "or-task-sec__count" }, String(downloads.length)),
        ),
        h(
          "div",
          { className: "or-dl-list" },
          downloads.map((item) => h(DownloadRow, { key: item.key, item, onAction: act, busyKey, mode })),
        ),
      ),
    );
  }

  return h(
    "div",
    { className: "or-dl" },
    h(SummaryBar, {
      pool,
      totalSpeed: data?.totalSpeed ?? 0,
      activeCount,
      onLimitChange: changeLimit,
      onLimitStep: stepLimit,
      busy: limitBusy,
      mode,
      onModeChange: changeMode,
    }),

    sections.length
      ? sections
      : h(
          "div",
          { className: "or-state" },
          h(EmptyState, {
            title: "还没有任务",
            message: "在版本页选中文件点下载，或在设置里手动发一版，任务会出现在这里。",
          }),
        ),
  );
}
