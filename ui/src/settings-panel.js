import { hana } from "@hana/app-sdk/ui";
import React from "react";
import {
  ErrorState,
  Inline,
  SettingsPage,
  SettingsRow,
  SettingsSection,
  SettingsStack,
} from "@hana/app-sdk/components";
import { Busy, Button, Select, Switch, Tabs, TextInput } from "./m3.js";
import { request, shell } from "./bridge.js";
import { assetGroupOf, stripVersion } from "./asset-display.js";

/**
 * 主页里的设置视图（ui/src/releases.js 调用）。
 *
 * 读写都走本 App 自己的后端路由：GET /settings 取当前值与上限，PUT /settings 保存。
 * 配置的真相在 App 的库里（src/lib/settings.js）。
 *
 * 它是一个视图，不是独立页面：外层由主页给滚动容器，这里不自己管高度和滚动。
 */

const h = React.createElement;

function putSettings(payload) {
  return request("settings.update", payload);
}

// ---------------------------------------------------------------- 小工具

/** 后端把字段名放在 error.field 里；把它翻成人看得懂的那一栏。 */
const FIELD_LABEL = {
  pollIntervalSec: "轮询间隔",
  autoDownloadSuffixes: "自动下载",
  autoDownload: "自动下载",
  downloadDir: "下载目录",
  mirrors: "下载源",
  body: "请求体",
  group: "发到群",
  "group.id": "群号",
  "group.suffixes": "传到群的安装包",
};

function fieldLabel(field) {
  if (!field) return null;
  return FIELD_LABEL[String(field)] ?? String(field);
}

function formatInterval(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  const sec = Math.round(ms / 1000);
  if (sec < 60) return sec + " 秒";
  if (sec < 3600) return Math.round(sec / 60) + " 分钟";
  return (sec / 3600).toFixed(sec % 3600 === 0 ? 0 : 1) + " 小时";
}

/** 字节数 → “592 MB” 这类读数。用 1024 进制，与安装包页上 GitHub 显示的一致。 */
function formatBytes(bytes) {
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

/** 从 hana.resources.pick 的结果里取出一个目录路径。 */
function pathFromPick(result) {
  const list = Array.isArray(result?.resources) ? result.resources : [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    if (typeof item.path === "string" && item.path) return item.path;
    if (typeof item.filePath === "string" && item.filePath) return item.filePath;
  }
  return null;
}

// ---------------------------------------------------------------- 组件

/** 一条提示。tone: "info" | "warn" | "error"。 */
function Notice({ tone, title, children }) {
  if (!title && !children) return null;
  const cls =
    "or-set-notice" +
    (tone === "warn" ? " or-set-notice--warn" : "") +
    (tone === "error" ? " or-set-notice--error" : "");
  return h(
    "div",
    { className: cls },
    title ? h("div", { className: "or-set-notice__title" }, title) : null,
    children ? h("div", { className: "or-set-notice__body" }, children) : null,
  );
}

/** 时间戳 → “X 分钟前 / X 小时后”这类相对读数。解析不出来就返回 null。 */
function relativeTime(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const delta = Date.now() - ms;
  const abs = Math.abs(delta);
  const minutes = Math.floor(abs / 60000);
  const say =
    minutes < 1
      ? "刚刚"
      : minutes < 60
        ? minutes + " 分钟"
        : abs < 86400000
          ? Math.floor(minutes / 60) + " 小时"
          : Math.floor(abs / 86400000) + " 天";
  // “刚刚”开头的词接“前/后”都说不通：未来的“下次刚刚”读不成话，说“马上”。
  if (say === "刚刚") return delta >= 0 ? "刚刚" : "马上";
  return delta >= 0 ? say + "前" : say + "后";
}

/** 一句能说明“这条计划到底跑没跑”的读数：跑过几次、上一次什么时候。 */
function runSummary(schedule) {
  const runs = Number.isFinite(schedule?.runCount) ? schedule.runCount : 0;
  const last = relativeTime(Number(schedule?.lastRunAt));
  if (runs === 0) return "这条计划一次都没触发过。";
  return "已运行 " + runs + " 次" + (last ? "，上一次在 " + last : "") + "。";
}

/** 挂起理由的机器名 → 用户能看懂的说法。未知理由原样给。 */
const SUSPENSION_LABEL = {
  app_uninstalled: "App 曾被卸载过（重装后留下的旧标记）",
  app_disabled: "App 被停用了",
  crash_restart: "App 崩溃后等待重启",
  stopped: "App 已停止",
  permission_revoked: "app/tasks.manage 授权被收回了",
};

function suspensionText(reasons) {
  if (!Array.isArray(reasons) || reasons.length === 0) return null;
  return reasons.map((key) => SUSPENSION_LABEL[key] ?? key).join("、");
}

/**
 * 定时轮询能不能真的跑——用户设了间隔却什么都没发生时最需要看到的一句话。
 *
 * 只有拿到“确实跑过且没出错”的证据才说正常，所以正常那一条也带上运行次数，
 * 不拿一句空口白话充数。其余分支都给一个“恢复定时检查”的出口：用户看到的是
 * 异常，但修它的动作只有这一个。
 */
function SchedulingPanel({ scheduling, schedule, onResume, resuming }) {
  if (!scheduling) return null;

  const resumeButton = h(
    Button,
    { variant: "secondary", size: "sm", loading: resuming, onClick: onResume },
    "恢复定时检查",
  );

  if (scheduling.reason === "missing-permission") {
    return h(Notice, {
      tone: "error",
      title: "定时检查不会触发：缺少 app/tasks.manage 授权",
      children: h(
        "div",
        null,
        h("p", null, "间隔会照常保存，但这个授权没给时宿主不会到点唤起这个 App 的定时计划。"),
        h("p", null, "去 设置 → 应用 → 能力 里给 oh-releases 授予 app/tasks.manage，或者直接在这个页面用“检查”按钮手动更新。"),
      ),
    });
  }

  if (scheduling.reason === "no-schedule") {
    return h(Notice, {
      tone: "warn",
      title: "还没有定时计划",
      children: h(
        "div",
        null,
        h("p", null, "间隔已经保存，但计划尚未创建，到点不会检查。"),
        h("div", { className: "or-set-notice__action" }, resumeButton),
      ),
    });
  }

  if (scheduling.reason === "paused") {
    return h(Notice, {
      tone: "warn",
      title: "定时计划被暂停了",
      children: h(
        "div",
        null,
        h("p", null, "计划存在但当前是暂停状态，到点不会触发。" + runSummary(schedule)),
        h("div", { className: "or-set-notice__action" }, resumeButton),
      ),
    });
  }

  if (scheduling.reason === "suspended") {
    return h(Notice, {
      tone: "warn",
      title: "定时检查被宿主挂起了",
      children: h(
        "div",
        null,
        h("p", null, "原因：" + (suspensionText(scheduling.suspension) ?? scheduling.message ?? "未知") + "。"),
        h("p", null, "挂起期间计划仍是启用状态，宿主也会算出下次时间，但调度器每次都跳过它。" + runSummary(schedule)),
        h("div", { className: "or-set-notice__action" }, resumeButton),
      ),
    });
  }

  if (scheduling.reason === "never-ran") {
    return h(Notice, {
      tone: "warn",
      title: "定时检查到点了却没跑",
      children: h(
        "div",
        null,
        h(
          "p",
          null,
          "原定 " +
            (relativeTime(Number(schedule?.nextRunAt)) ?? "某个时间") +
            "该跑一次，但到现在一次都没触发过。",
        ),
        h("div", { className: "or-set-notice__action" }, resumeButton),
      ),
    });
  }

  if (scheduling.reason === "last-run-failed") {
    return h(Notice, {
      tone: "warn",
      title: "上一次定时检查失败了",
      children: h(
        "div",
        null,
        h("p", null, scheduling.message ?? "宿主没有给出更多信息。"),
        h("p", null, runSummary(schedule)),
      ),
    });
  }

  // 正常时不出声：顶栏已经写了“上次检查 X 前”，那是同一份事实。再给一块
  // “定时检查正常”只是把它换句话重复一遍，还占掉了页面上最显眼的位置。
  // 只有不正常（缺授权、没计划、被暂停、被挂起、到点未跑、上次失败）才需要
  // 一块地方解释原因并给恢复入口。
  return null;
}

/**
 * 下载源：一个列表。
 *
 * 前两项固定（官方 CDN、GitHub），不可删；下面能加任意条镜像，上限由后端给。
 * 两条固定项的地址也写成模板，与用户加的镜像走同一套展开，页面上直接照着模板展示。
 */
function SourceList({ builtinSources, mirrors, maxMirrors, onSave }) {
  const [draft, setDraft] = React.useState("");
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState(null);
  const list = Array.isArray(mirrors) ? mirrors : [];
  const builtins = Array.isArray(builtinSources) ? builtinSources : [];
  const full = list.length >= maxMirrors;

  const commit = React.useCallback(
    async (next) => {
      setSaving(true);
      setError(null);
      try {
        await onSave({ mirrors: next });
      } catch (err) {
        setError(err);
      } finally {
        setSaving(false);
      }
    },
    [onSave],
  );

  const add = () => {
    const value = draft.trim();
    if (!value || full) return;
    setDraft("");
    void commit([...list, value]);
  };

  return h(SettingsRow, {
    label: "下载源",
    hint: "这几条线路一起比速度，谁快用谁；某条下不动时换下一条。",
    layout: "stacked",
    control: h(
      "div",
      { className: "or-source-picker" },
      h(
        "div",
        { className: "or-source-list" },
        builtins.map((item) =>
          h(
            "div",
            { key: item.id, className: "or-source-item" },
            h("span", { className: "or-source-item__name" }, item.label),
            h("code", { className: "or-source-item__addr" }, item.template),
            h("span", { className: "or-source-item__tag" }, "固定"),
          ),
        ),
        list.map((prefix, index) =>
          h(
            "div",
            { key: "mirror-" + index, className: "or-source-item" },
            h("span", { className: "or-source-item__name" }, "镜像 " + (index + 1)),
            h("code", { className: "or-source-item__addr" }, prefix),
            h(
              Button,
              {
                variant: "ghost",
                size: "sm",
                onClick: () => void commit(list.filter((_, i) => i !== index)),
                "aria-label": "移除 " + prefix,
              },
              "移除",
            ),
          ),
        ),
      ),
      h(
        Inline,
        { gap: "sm", align: "center", wrap: true },
        h(TextInput, {
          value: draft,
          onChange: (event) => setDraft(event.target.value),
          spellCheck: false,
          placeholder: full ? "已达上限" : "https://mirror.example/${tag}/${asset}",
          "aria-label": "镜像前缀",
          className: "or-source-draft",
          disabled: full,
          onKeyDown: (event) => {
            if (event.key === "Enter") add();
          },
        }),
        h(
          Button,
          { variant: "secondary", size: "sm", loading: saving, disabled: full, onClick: add },
          "添加",
        ),
      ),
      full ? h("div", { className: "or-source-hint" }, "最多 " + maxMirrors + " 个镜像。") : null,
      error ? h("div", { className: "or-source-error" }, error.message) : null,
    ),
  });
}

/**
 * 按后缀多选安装包。自动下载与发到群用的是同一个控件：选项来自最近一次
 * 更新（库里最新那版）的安装包条目，勾的单位是后缀。
 *
 * 后缀决定这个文件是什么、能不能装，版本号只是同一种东西的不同变体，所以
 * 勾“exe”就是“以后每个版本的 Windows 安装包”。
 *
 * 展示沿下载页那套：按“安装包 / 压缩包”分组，名字去掉版本号（版本号已经不提供
 * 信息量，抹掉后剩下平台与架构才看得清），右侧给大小。同一个后缀下有多份时
 * 合一行并标出份数。已勾但本版没发的后缀仍然列出，否则用户以为配置被删了。
 */
function AssetSuffixRow({ title, hintIdle, hintActive, emptyHint, choices, selected, onChange }) {
  const items = Array.isArray(choices?.items) ? choices.items : [];
  const set = new Set(selected);

  const toggle = (suffix) => {
    const next = selected.includes(suffix)
      ? selected.filter((item) => item !== suffix)
      : [...selected, suffix];
    onChange(next);
  };

  if (!items.length) {
    return h(SettingsRow, {
      label: title,
      hint: emptyHint,
      control: h("span", { className: "or-set-muted" }, "暂无可选项"),
    });
  }

  const count = selected.length;
  const tag = choices?.tag ?? null;

  const row = (item) => {
    const checked = set.has(item.suffix);
    const shownName =
      item.present === false || !item.name ? "." + item.suffix : stripVersion(item.name, tag);
    const extras = [
      item.present === false ? "本版没有" : null,
      item.names && item.names.length > 1 ? "本版 " + item.names.length + " 份" : null,
    ].filter(Boolean);
    return h(
      "label",
      {
        key: item.suffix,
        className:
          "or-assetlist__row" +
          (checked ? " or-assetlist__row--on" : "") +
          (item.present === false ? " or-assetlist__row--missing" : ""),
        title: item.name ? "完整文件名：" + item.name : undefined,
      },
      h("input", {
        type: "checkbox",
        checked,
        onChange: () => toggle(item.suffix),
        className: "or-assetlist__check",
      }),
      h("span", { className: "or-assetlist__name" }, shownName),
      h(
        "span",
        { className: "or-assetlist__meta" },
        extras.length ? extras.join(" · ") : "",
      ),
      h("span", { className: "or-assetlist__size" }, item.size ? formatBytes(item.size) : ""),
    );
  };

  const installers = items.filter((item) => assetGroupOf(item.suffix) === "installer");
  const archives = items.filter((item) => assetGroupOf(item.suffix) === "archive");
  const others = items.filter((item) => assetGroupOf(item.suffix) === "extra");

  const groupHead = (title, hint, list) =>
    list.length
      ? h(
          "div",
          { className: "or-assetlist__group" },
          h(
            "div",
            { className: "or-assetlist__grouphead" },
            h("span", { className: "or-assetlist__grouptitle" }, title),
            h("span", { className: "or-assetlist__groupcount" }, String(list.length)),
            hint ? h("span", { className: "or-assetlist__grouphint" }, hint) : null,
          ),
          list.map(row),
        )
      : null;

  return h(SettingsRow, {
    label: title,
    hint: (count ? "已选 " + count + " 种后缀，" : "未勾选任何项，") + (count ? hintActive : hintIdle) + "清单取自 " + (tag ?? "最新版本") + "。",
    layout: "stacked",
    control: h(
      "div",
      { className: "or-assetlist", role: "group", "aria-label": title },
      groupHead("安装包", "双击安装", installers),
      groupHead("压缩包", "解压后使用", archives),
      groupHead("其他", null, others),
    ),
  });
}

/**
 * 发版到群：一个群 + 几种安装包 + 一句话。
 *
 * 三件事缺一不可，所以整块只在能真正发的时候才看起来是“开着的”：服务调不
 * 到、QQ 没登录、没选群、没勾安装包，都各自在提示里说清楚是哪一类。
 *
 * 群号存字符串：QQ 号在 JS 数字精度内也会在某些库/序列化里被改写成科学计数法，
 * 存字符串就不会有“看着是群号、发出去是 9.95e8”这种事。
 */
function GroupSection({ group, service, onPatch, onRefresh, refreshing, onOpenMilky }) {
  const groups = Array.isArray(service?.groups) ? service.groups : [];
  const reachable = service?.service?.reachable === true;
  const online = service?.service?.online === true;
  const currentId = group.id || "";
  // 文件夹跟着群走：切群立刻取那个群那一份，不等手动刷新。
  const [folders, setFolders] = React.useState(() => ({
    groupId: currentId,
    items: Array.isArray(service?.folders) ? service.folders : [],
    error: service?.foldersError ?? null,
    loading: false,
  }));

  // 上面把服务重新探了一遍（点了“刷新”）：采纳新的那份。
  React.useEffect(() => {
    if (!service?.service?.online) return;
    if (folders.groupId !== currentId) return;
    setFolders((prev) => ({
      ...prev,
      items: Array.isArray(service.folders) ? service.folders : prev.items,
      error: service.foldersError ?? null,
      loading: false,
    }));
  }, [service?.folders, service?.foldersError, service?.service?.online, currentId]);

  React.useEffect(() => {
    if (!currentId || !service?.service?.online) return;
    if (folders.groupId === currentId && (folders.items.length || Array.isArray(service?.folders))) return;
    let alive = true;
    setFolders((prev) => ({ ...prev, groupId: currentId, loading: true, error: null }));
    request("group.info", { group: currentId })
      .then((payload) => {
        if (!alive) return;
        setFolders({
          groupId: currentId,
          items: Array.isArray(payload?.folders) ? payload.folders : [],
          error: payload?.foldersError ?? null,
          loading: false,
        });
      })
      .catch((error) => {
        if (!alive) return;
        setFolders({ groupId: currentId, items: [], error: { message: error.message }, loading: false });
      });
    return () => {
      alive = false;
    };
  }, [currentId, service?.service?.online]);
  // 手动发一次：正常情况根本用不上，自动流程会在新版下完之后自己跑。
  const [pushing, setPushing] = React.useState(false);
  const [pushNote, setPushNote] = React.useState(null);

  const pushLatest = async (part) => {
    if (pushing) return;
    setPushing(true);
    setPushNote(null);
    try {
      const page = await request("releases.page", { limit: 1, offset: 0 });
      const latest = Array.isArray(page?.items) ? page.items[0] : null;
      if (!latest) {
        setPushNote("库里还没有任何版本，先跑一次检查。");
        return;
      }
      await request("group.upload", { tag: latest.tag, part });
      setPushNote(
        part === "summary"
          ? "已把 " + latest.tag + " 的摘要卡发到群里。"
          : "已把 " + latest.tag + " 的文件卡排上，传完会发。",
      );
    } catch (error) {
      setPushNote("没发起成功：" + (error?.message ?? "未知错误"));
    } finally {
      setPushing(false);
    }
  };

  const folderOptions = [{ value: "", label: "根目录" }];
  for (const item of folders.items) folderOptions.push({ value: item.name, label: item.name });
  // 已选但不在列表里（刚建、或列表没拉回来）：补一条，不然控件显示空白。
  if (group.folder && !folders.items.some((item) => item.name === group.folder)) {
    folderOptions.push({ value: group.folder, label: group.folder });
  }

  const options = [{ value: "", label: "不传到任何群" }];
  for (const item of groups) {
    options.push({
      value: item.id,
      // 人数会变，不当回事；群号写前面，扫一眼就知道是不是那个群。
      label: "[" + item.id + "] " + (item.name || item.id),
    });
  }
  // 已选但不在列表里（换号、退群、列表还没拉回来）：补一条，否则控件显示空白，
  // 而库里其实存着一个群号，看起来像被重置了。
  if (currentId && !groups.some((item) => item.id === currentId)) {
    options.push({ value: currentId, label: group.name ? group.name + " (" + currentId + ")" : currentId });
  }

  const statusNotice = (() => {
    if (!service) return null;
    if (!reachable) {
      const message = service.service?.message ?? service.service?.code ?? "服务调不到";
      return h(
        Notice,
        { tone: "error", title: "连不上 HanaMilky" },
        h(
          "div",
          null,
          h("p", null, message),
          h(
            "p",
            null,
            "要发到群，需要装 HanaMilky（用它的自研 NTQQ 协议端），并给 oh-releases 授予 app/services.call。",
          ),
          onOpenMilky
            ? h("div", { className: "or-set-notice__action" }, h(Button, { variant: "secondary", size: "sm", onClick: onOpenMilky }, "打开 HanaMilky"))
            : null,
        ),
      );
    }
    if (!online) {
      return h(Notice, {
        tone: "warn",
        title: "HanaMilky 的 QQ 还没登录",
        children: h(
          "div",
          null,
          h("p", null, "服务在，但协议端没上线（当前：" + (service.service?.loginState ?? "未知") + "）。"),
          h("p", null, "去 HanaMilky 卡片扫码；没登录前设置能存，但文件传不上去。"),
          onOpenMilky
            ? h("div", { className: "or-set-notice__action" }, h(Button, { variant: "secondary", size: "sm", onClick: onOpenMilky }, "打开 HanaMilky"))
            : null,
        ),
      });
    }
    return h(Notice, {
      tone: "info",
      title: "已连接 HanaMilky",
      children: h(
        "div",
        { className: "or-set-health" },
        h(
          "span",
          null,
          "登录账号 " +
            (service.service?.nickname || "（无名）") +
            " (" +
            (service.service?.uin ?? "?") +
            ")，能看到 " +
            (Array.isArray(service.groups) ? service.groups.length : 0) +
            " 个群。",
        ),
        h(
          Button,
          { variant: "ghost", size: "sm", loading: refreshing, onClick: onRefresh },
          "刷新",
        ),
      ),
    });
  })();

  return h(
    SettingsStack,
    { gap: "md", className: "or-set-stack" },
    statusNotice,
    service?.groupsError
      ? h(Notice, { tone: "warn", title: "群列表没拉到" }, service.groupsError.message)
      : null,
    h(SettingsRow, {
      label: "传到哪个群",
      hint:
        online
          ? "发之前先确认这个群里的人是该收到安装包的。"
          : "HanaMilky 上线后才能选群。先到它那边登录，再回来点“刷新”。",
      control: h(Select, {
        options,
        value: currentId,
        onChange: (next) => {
          const picked = groups.find((item) => item.id === next) ?? null;
          onPatch({ id: next, name: picked ? picked.name : next ? group.name : "" });
        },
        ariaLabel: "发到哪个群",
        className: "or-set-groupselect",
      }),
    }),
    h(SettingsRow, {
      label: "群里的文件夹",
      hint: "选不到想要的说明还没建。",
      control: h(
        Inline,
        { gap: "sm", align: "center", wrap: true },
        h(Select, {
          options: folderOptions,
          value: group.folder || "",
          onChange: (next) => onPatch({ folder: next }),
          ariaLabel: "群里的文件夹",
          className: "or-set-groupselect",
          disabled: !reachable || folders.loading,
        }),
        folders.loading ? h("span", { className: "or-set-muted" }, "正在读文件夹…") : null,
        folders.error
          ? h("span", { className: "or-set-muted" }, "文件夹列表没拿到：" + folders.error.message)
          : null,
      ),
    }),
    h(SettingsRow, {
      label: "发送更新内容",
      hint: group.announce ? "文件传完后在群里发一条合并转发：传上去的文件，外加一份内嵌的更新摘要。" : "只传文件，不在群里发消息。",
      control: h(Switch, {
        checked: group.announce !== false,
        onChange: (next) => onPatch({ announce: next }),
        ariaLabel: "发送更新内容",
      }),
    }),
    h(SettingsRow, {
      label: "手动发一次",
      hint: pushNote ?? "把最新一版单独发一张卡：摘要卡只发内容；文件卡等文件补齐后发，带 SHA256SUMS 与内嵌的更新摘要。",
      control: h(
        "div",
        { style: { display: "flex", gap: "8px" } },
        h(
          Button,
          {
            variant: "secondary",
            size: "sm",
            loading: pushing,
            disabled: !online || !group.id,
            onClick: () => pushLatest("summary"),
          },
          "发摘要卡",
        ),
        h(
          Button,
          {
            variant: "secondary",
            size: "sm",
            loading: pushing,
            disabled: !online || !group.id,
            onClick: () => pushLatest("files"),
          },
          "发文件卡",
        ),
      ),
    }),
  );
}

// ---------------------------------------------------------------- 面板

export function SettingsPanel({ onSaved, refreshNonce, initialPayload }) {
  const [loading, setLoading] = React.useState(!initialPayload);
  // 快照里的设置只填一次，之后以保存结果与重载为准。
  const seededRef = React.useRef(false);
  const [loadError, setLoadError] = React.useState(null);

  const [downloadPath, setDownloadPath] = React.useState("");
  // 默认落点由后端算（它才知道用户主目录在哪），页面只拿来展示与回退。
  const [defaultDir, setDefaultDir] = React.useState("");
  const [schedule, setSchedule] = React.useState(null);
  const [scheduling, setScheduling] = React.useState(null);

  // 表单值
  const [intervalSec, setIntervalSec] = React.useState(21600);
  const [autoDownloadSuffixes, setAutoDownloadSuffixes] = React.useState([]);
  const [downloadDir, setDownloadDir] = React.useState("");
  const [mirrors, setMirrors] = React.useState([]);
  const [builtinSources, setBuiltinSources] = React.useState([]);
  const [maxMirrors, setMaxMirrors] = React.useState(4);
  // 发到群：群号 / 群名 / 要传的后缀 / 附带那句话
  const [group, setGroup] = React.useState({ id: "", name: "", folder: "", suffixes: [], announce: true });
  // HanaMilky 的服务状态与群列表（直接拿后端探好的结果）
  const [groupService, setGroupService] = React.useState(null);
  const [groupRefreshing, setGroupRefreshing] = React.useState(false);

  // 可选项：检查间隔的档位、自动下载能勾的附件。
  const [intervals, setIntervals] = React.useState(null);
  const [assetChoices, setAssetChoices] = React.useState({ tag: null, items: [] });

  // 保存状态
  const [saveStatus, setSaveStatus] = React.useState("idle");
  const [saveError, setSaveError] = React.useState(null);
  const [notice, setNotice] = React.useState(null);
  const [picking, setPicking] = React.useState(false);
  const [resuming, setResuming] = React.useState(false);

  /**
   * 把服务端响应写回表单。
   *
   * 只覆盖响应里真实存在的字段：同一个函数被 GET /settings 与 PUT /settings 共用，
   * 两份响应带的东西不一样。以前缺字段时会被当成“清空”，保存一次就把可选项列表
   * 抹成空、提示“暂无可选项”。
   */
  const applyServerSettings = React.useCallback((payload) => {
    const settings = payload?.settings ?? {};
    if (typeof payload?.downloadPath === "string") setDownloadPath(payload.downloadPath);
    if (typeof payload?.defaultDownloadDir === "string") setDefaultDir(payload.defaultDownloadDir);
    if (payload?.schedule !== undefined) setSchedule(payload.schedule ?? null);
    if (payload?.scheduling !== undefined) setScheduling(payload.scheduling ?? null);
    if (Array.isArray(payload?.intervals) && payload.intervals.length) setIntervals(payload.intervals);
    if (payload?.assetChoices && Array.isArray(payload.assetChoices.items)) {
      setAssetChoices(payload.assetChoices);
    }

    const savedInterval = Number.isInteger(settings.pollIntervalSec) ? settings.pollIntervalSec : 21600;
    const savedSuffixes = Array.isArray(settings.autoDownloadSuffixes) ? settings.autoDownloadSuffixes : [];
    setIntervalSec(savedInterval);
    setAutoDownloadSuffixes(savedSuffixes);
    setDownloadDir(typeof settings.downloadDir === "string" ? settings.downloadDir : "");
    // 下载源是一个列表：官方 CDN 与 GitHub 固定在前，后面是用户加的镜像。
    setMirrors(Array.isArray(settings.mirrors) ? settings.mirrors.filter((item) => typeof item === "string") : []);
    if (Array.isArray(payload?.builtinSources)) setBuiltinSources(payload.builtinSources);
    if (Number.isInteger(payload?.limits?.maxMirrors)) setMaxMirrors(payload.limits.maxMirrors);
    if (settings.group && typeof settings.group === "object") {
      const saved = settings.group;
      setGroup({
        id: typeof saved.id === "string" ? saved.id : "",
        name: typeof saved.name === "string" ? saved.name : "",
        folder: typeof saved.folder === "string" ? saved.folder : "",
        suffixes: Array.isArray(saved.suffixes) ? saved.suffixes : [],
        announce: saved.announce !== false,
      });
    }
    // 服务状态只在带了这一块时覆盖：PUT 的响应不带它，不该把已有的探测结果抹掉。
    if (payload?.groupService !== undefined) setGroupService(payload.groupService ?? null);
  }, []);

  const load = React.useCallback(async (soft = false) => {
    // 重试按钮直接把 onClick 交给 load，第一个参数会是事件对象；只有显式传 true 才算软重载。
    const isSoft = soft === true;
    if (!isSoft) setLoading(true);
    setLoadError(null);
    try {
      const payload = await request("settings.get");
      applyServerSettings(payload);
    } catch (error) {
      setLoadError(error);
    } finally {
      if (!isSoft) setLoading(false);
    }
  }, [applyServerSettings]);

  React.useEffect(() => {
    // 快照里带了整块设置，直接拿来填表；settings.get 不再发。
    if (seededRef.current || !initialPayload) return;
    seededRef.current = true;
    applyServerSettings(initialPayload);
    setLoading(false);
  }, [initialPayload, applyServerSettings]);

  /** 只探测协议端与群列表：快照里带不了这个（它要联网）。 */
  const probeGroup = React.useCallback(async () => {
    try {
      // 不强制重探：身体那边有 60 秒缓存，打开设置页不必再压一次协议端。
      const payload = await request("group.info");
      setGroupService(payload);
    } catch (error) {
      setGroupService({
        service: { reachable: false, code: error.code ?? "REQUEST_FAILED", message: error.message },
        groups: null,
        groupsError: null,
      });
    }
  }, []);

  React.useEffect(() => {
    // 设置主体已经由快照给了：只需要补一次协议端探测。
    if (initialPayload) {
      void probeGroup();
      return;
    }
    load();
  }, [load, initialPayload, probeGroup]);
  // 顶栏「刷新」按当前视图生效：设置页挂在这里时，nonce 一变就软重载一次，
  // 不切回整页的「正在读取设置…」。
  const refreshMark = React.useRef(refreshNonce);
  React.useEffect(() => {
    if (refreshNonce === refreshMark.current) return;
    refreshMark.current = refreshNonce;
    void load(true);
  }, [refreshNonce, load]);

  // ---- 恢复定时检查

  /**
   * 只动计划，不动设置。
   *
   * 它是“我看到上面那句话了，帮我修好”的出口：后端清掉过期挂起标记、必要时把
   * 计划建起来，然后把新快照回传，这一块提示自己就会变。
   */
  const resumeSchedule = React.useCallback(async () => {
    setResuming(true);
    setNotice(null);
    try {
      const payload = await shell("schedule/resume", { method: "POST" });
      setSchedule(payload?.schedule ?? null);
      setScheduling(payload?.scheduling ?? null);
      setNotice({
        tone: "info",
        title: "定时检查已恢复",
        message: "宿主已重新认可这条计划。下一次触发时间见上方读数。",
      });
      if (typeof onSaved === "function") onSaved(payload);
    } catch (error) {
      setNotice({ tone: "error", title: "恢复失败", message: error.message });
    } finally {
      setResuming(false);
    }
  }, [onSaved]);

  // ---- 选目录

  const pickDirectory = React.useCallback(async () => {
    setPicking(true);
    setNotice(null);
    try {
      // 弹窗一出现，“多久选完”就完全取决于用户，不该有任何截止时间。
      // SDK 的请求默认 10 秒超时，慢慢翻两下目录就报 “Plugin host request
      // timed out”；它也不提供取消通道，只能把 timeoutMs 调到实际上等于
      // 不超时（一小时，远超任何人真会花的时间，又不碰 setTimeout 的上限）。
      const result = await hana.resources.pick(
        { mode: "directory" },
        { timeoutMs: 60 * 60 * 1000 },
      );
      const picked = pathFromPick(result);
      if (!picked) return; // 用户取消：resources 是空数组，什么都不改
      setDownloadDir(picked);
      // 选目录是明确动作，不必等防抖。这里直接写，成功与否在提示里说清楚。
      setSaveStatus("saving");
      try {
        const payload = await putSettings({ downloadDir: picked });
        applyServerSettings(payload);
        setSaveStatus("saved");
        setNotice({ tone: "info", title: "已保存", message: "以后的安装包会落到这个目录。" });
        if (typeof onSaved === "function") onSaved(payload);
      } catch (error) {
        setSaveStatus("idle");
        setNotice({
          tone: "error",
          title: "目录没能保存",
          message: (error.field ? fieldLabel(error.field) + "：" : "") + error.message,
        });
      }
    } catch (error) {
      setNotice({ tone: "error", title: "选择目录失败", message: error.message });
    } finally {
      setPicking(false);
    }
  }, [applyServerSettings, onSaved]);

  // ---- 自动保存
  //
  // 任何一项改动都立刻写回去，不再靠用户记得点“保存”。输入框（下载目录）
  // 要防抖：逐字发请求会一下子把好几个半截路径写进库里。
  //
  // 只传发生改变的那一个字段，不凑一整份设置：PUT 是部分更新，凑全量就得读
  // 闭包里的其他值，而闭包会滞后于用户的最近一次操作，会把刚改好的字段写回旧值。

  const commit = React.useCallback(
    async (patch) => {
      setSaveStatus("saving");
      setSaveError(null);
      try {
        const payload = await putSettings(patch);
        applyServerSettings(payload);
        setSaveStatus("saved");
        if (payload?.warning) {
          setNotice({ tone: "warn", title: "已保存，但计划没能建起来", message: payload.warning });
        }
        if (typeof onSaved === "function") onSaved(payload);
      } catch (error) {
        setSaveStatus("idle");
        setSaveError(error);
        setNotice({
          tone: "error",
          title: "保存失败",
          message: (error.field ? fieldLabel(error.field) + "：" : "") + error.message,
        });
      }
    },
    [applyServerSettings, onSaved],
  );

  /** 选档位 / 勾条目这种离散操作：即时存。 */
  const saveNow = React.useCallback(
    (patch) => {
      void commit(patch);
    },
    [commit],
  );

  /** 文本输入：停下来 600ms 再存，不跟用户的击键赛跑。 */
  const pending = React.useRef(null);
  const pendingPatch = React.useRef(null);
  const saveDebounced = React.useCallback(
    (patch) => {
      pendingPatch.current = patch;
      if (pending.current) clearTimeout(pending.current);
      pending.current = setTimeout(() => {
        pending.current = null;
        const queued = pendingPatch.current;
        pendingPatch.current = null;
        void commit(queued ?? patch);
      }, 600);
    },
    [commit],
  );

  // 离开页面前把还在防抖里的写入补上：用户输完就切视图，不该丢。
  React.useEffect(
    () => () => {
      if (!pending.current) return;
      clearTimeout(pending.current);
      pending.current = null;
      const queued = pendingPatch.current;
      pendingPatch.current = null;
      if (queued) void commit(queued);
    },
    [commit],
  );

  /** 下载源列表单独保存：它是一行即改即存的设置，不跟下面的草稿混在一起。 */
  const saveMirrors = React.useCallback(
    async (patch) => {
      setNotice(null);
      const payload = await putSettings(patch);
      applyServerSettings(payload);
      if (typeof onSaved === "function") onSaved(payload);
    },
    [applyServerSettings, onSaved],
  );

  /** 发到群的字段：先改本地状态，再写回去。文字类走防抖，勾选类即时存。 */
  const patchGroup = React.useCallback(
    (patch, options) => {
      setGroup((prev) => ({ ...prev, ...patch }));
      const body = { group: patch };
      if (options && options.debounce) saveDebounced(body);
      else saveNow(body);
    },
    [saveNow, saveDebounced],
  );

  /** 重新问一遍 HanaMilky 在不在、群有哪些。 */
  const refreshGroups = React.useCallback(async () => {
    setGroupRefreshing(true);
    try {
      const payload = await request("group.info", { refresh: 1 });
      setGroupService(payload);
    } catch (error) {
      setGroupService({
        service: { reachable: false, code: error.code ?? "REQUEST_FAILED", message: error.message },
        groups: null,
        groupsError: null,
      });
    } finally {
      setGroupRefreshing(false);
    }
  }, []);

  // ---- 渲染

  if (loading) {
    return h("div", { className: "or-set-state" }, h(Busy, { label: "正在读取设置…" }));
  }

  if (loadError) {
    return h(
      "div",
      { className: "or-set-state" },
      h(ErrorState, {
        title: "读不到设置",
        message: loadError.message,
        action: h(Button, { variant: "secondary", size: "sm", onClick: load }, "重试"),
      }),
    );
  }

  // 提示交给区块说明与四档按钮本身：这一行原来写“最勤 1 分钟，最懒 24 小时”，
  // 那是校验区间的上下界，不是可选范围（页面上一共只四个按钮），写成上下界
  // 会让人以为能填任意秒数。
  const intervalHint = null;

  // 档位：后端给的四个可选值；当前值不在里面时（旧库里的 2 小时之类）补一个，
  // 否则用户会看到一个没有任何选项被选中的控件，而他其实存着一个有效值。
  const presetIntervals =
    Array.isArray(intervals) && intervals.length ? intervals : [1800, 3600, 21600, 86400];
  const intervalItems = presetIntervals.map((sec) => ({
    value: String(sec),
    label: formatInterval(sec * 1000),
  }));
  if (!presetIntervals.includes(intervalSec)) {
    intervalItems.push({ value: String(intervalSec), label: formatInterval(intervalSec * 1000) });
  }

  return h(
    SettingsPage,
    { tab: "oh-releases", className: "or-set-root" },
    h(
      SettingsStack,
      { gap: "lg" },

      h(SchedulingPanel, { scheduling, schedule, onResume: resumeSchedule, resuming }),

      h(
        SettingsSection,
        {
          title: "更新检查",
          description: "应用多久问一次有没有新版本。",
        },
        h(
          SettingsStack,
          { gap: "md", className: "or-set-stack" },
          h(SettingsRow, {
            label: "检查间隔",
            hint: intervalHint,
            control: h(
              "div",
              { className: "or-interval-tabs" },
              h(Tabs, {
                items: intervalItems,
                value: String(intervalSec),
                onChange: (next) => {
                  const sec = Number(next);
                  if (!Number.isFinite(sec)) return;
                  setIntervalSec(sec);
                  saveNow({ pollIntervalSec: sec });
                },
                ariaLabel: "检查间隔",
                variant: "segmented",
              }),
            ),
          }),
          h(AssetSuffixRow, {
            title: "自动下载安装包",
            hintIdle: "发现新版本时不会自动下任何东西。",
            hintActive: "发现新版本时把这类文件各下一份，后缀跨版本不变。",
            emptyHint: "还没有可选的安装包：先跑一次检查，等最新版本的附件清单入库后，这里会按后缀列出条目。",
            choices: assetChoices,
            selected: autoDownloadSuffixes,
            onChange: (next) => {
              setAutoDownloadSuffixes(next);
              saveNow({ autoDownloadSuffixes: next });
            },
          }),
        ),
      ),

      h(
        SettingsSection,
        {
          title: "下载",
          description: "安装包从哪来、落到哪去。",
          variant: "list",
        },
        h(
          SettingsStack,
          { gap: "md", className: "or-set-stack" },
          h(SourceList, { builtinSources, mirrors, maxMirrors, onSave: saveMirrors }),
          h(SettingsRow, {
            label: "保存位置",
            hint: downloadPath ? "实际落盘位置：" + downloadPath : "可以是任意可写目录。",
            layout: "stacked",
            control: h(
              Inline,
              { gap: "sm", align: "center", wrap: true },
              h(TextInput, {
                value: downloadDir,
                onChange: (event) => {
                  const value = event.target.value;
                  setDownloadDir(value);
                  saveDebounced({ downloadDir: value });
                },
                spellCheck: false,
                placeholder: "选择或填写一个目录",
                className: "or-set-dirinput",
                "aria-label": "下载目录",
              }),
              h(
                Button,
                { variant: "secondary", size: "sm", loading: picking, onClick: pickDirectory },
                "选择",
              ),
              // 只在当前值不是默认值时才出现：已经用着默认目录的话，
              // 这个按钮按下去什么都不会变。
              defaultDir && downloadDir !== defaultDir
                ? h(
                    Button,
                    {
                      variant: "ghost",
                      size: "sm",
                      onClick: () => {
                        // 点按钮是明确动作，不必等防抖。
                        setDownloadDir(defaultDir);
                        saveNow({ downloadDir: defaultDir });
                      },
                    },
                    "恢复默认",
                  )
                : null,
            ),
          }),
        ),
      ),

      h(
        SettingsSection,
        {
          title: "发到群",
          description: "新版本出现时，把安装包传到 QQ 群文件，并在群里说一声。走 HanaMilky 的服务。",
        },
        h(GroupSection, {
          group,
          service: groupService,
          onPatch: patchGroup,
          onRefresh: refreshGroups,
          refreshing: groupRefreshing,
        }),
      ),

      h(Notice, { tone: notice?.tone ?? "info", title: notice?.title }, notice?.message ?? null),

      saveError
        ? h(
            "div",
            { className: "or-set-error" },
            h("div", { className: "or-set-error__title" }, "保存失败"),
            saveError.field
              ? h("div", { className: "or-set-error__field" }, "字段：" + fieldLabel(saveError.field))
              : null,
            h("div", { className: "or-set-error__body" }, saveError.message),
          )
        : null,
    ),

    // 自动保存不需要一个“已保存”的牌位：安静生效就是预期行为。
    // 只在两种时候出声：正在写、或者写失败了。其余时候整行不占位。
    saveStatus === "saving" || saveError
      ? h(
          "div",
          { className: "or-set-savehint-row" },
          h(
            "span",
            { className: "or-set-savehint" + (saveError ? " or-set-savehint--error" : "") },
            saveError ? "改动没能保存" : "正在保存…",
          ),
        )
      : null,
  );
}
