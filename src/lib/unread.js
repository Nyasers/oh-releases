// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers

/**
 * src/lib/unread.js — 「有新版本没看」这件事的唯一计算处。
 *
 * ## 锚点是一个 tag
 *
 * 已读状态不存计数，存一个 tag：`last_seen_tag`，用户最后一次在版本视图里看到
 * 库里最新一版时写下的那个。之后库里从最新往回数到它为止的步数就是未读条数。
 *
 * 存计数会在两个方向上错：入库一版之后，昨天的「3 条未读」就说不清是哪三条；
 * 而 tag 是版本的身份证，跨重启、跨端都指得回同一条。链上数步数只沿
 * previous_tag 走，一次一列查询，不重排整张表。
 *
 * ## 为什么让后端去点那颗灯
 *
 * 状态点的写入 API 有两条路：页面里的 `hana.chrome.set`，和后端
 * `ctx.surfaces.setCardChrome`。两条都按 revision 严格递增裁决，同一个视图上
 * 两个写入者就得互相读对方的数，谁落后谁被拒。提醒这件事的真相本来就在库里，
 * 所以只让后端写：页面读完说一声「我看过了」（POST /seen），点灯灭灯都由这里算。
 *
 * 另一条好处是时机：轮询入库新版本时页面可能压根没打开，页面那条路那时什么也
 * 写不了；后端这条路只要有活卡视图就能点。
 *
 * ## 宿主不认识这套 API 时
 *
 * `sdk.surfaces` 与 activity 字段都是较新的宿主能力。老宿主上三个方法不存在、
 * 或者写回被拒，都只是「灯没点起来」，不该让检查、入库、通知跟着失败。
 * 所以这里一律返回结果对象，不抛。
 */
import { STATE_LAST_SEEN_TAG } from "./store.js";

/** 版本 tag 的形状判定与其它模块一致：非空字符串即算。 */
function normalizeTag(value) {
  return typeof value === "string" && value ? value : null;
}

/** 用户手里的已读锚点。没读过任何一版时为 null。 */
export function readSeenTag(store) {
  return normalizeTag(store.getState(STATE_LAST_SEEN_TAG, null));
}

/**
 * 未读快照。
 *
 * `count` 是「链上比已读锚点新的版本条数」。锚点不在这一条链上（版本被清掉、
 * 或者库是分段回填出来的多条链）时按数到的步数计，至少给 1：库里确实有比它新的
 * 东西，这个事实比精确条数重要。
 *
 * `baseline` 为假说明还没有锚点——全新安装、页面一次都没打开过。这时不报未读：
 * 没有参照物的「未读」只会让第一屏就顶着一个点。
 */
export function unreadSnapshot(store) {
  const seenTag = readSeenTag(store);
  const total = store.countVersions();
  if (total === 0) {
    return { count: 0, total: 0, latestTag: null, latestVersion: null, seenTag, baseline: Boolean(seenTag) };
  }

  // 与页面列表同源：最新那条就是用户眼里的「最新版本」，不另算一套顺序。
  const newest = store.listVersions({ limit: 1, offset: 0 }).items[0] ?? null;
  const latestTag = normalizeTag(newest?.tag);
  const latestVersion = typeof newest?.version === "string" ? newest.version : null;
  const base = { total, latestTag, latestVersion, seenTag, baseline: Boolean(seenTag) };
  if (!latestTag) return { ...base, count: 0 };
  if (!seenTag) return { ...base, count: 0 };
  if (seenTag === latestTag) return { ...base, count: 0 };

  let steps = 0;
  let cursor = latestTag;
  while (cursor && cursor !== seenTag && steps < total) {
    steps += 1;
    cursor = store.getLink(cursor)?.previousTag ?? null;
  }
  return { ...base, count: Math.max(steps, 1) };
}

/** 把「最新一版已读」写进库。库里没有版本时不动锚点。 */
export function markSeenToLatest(store) {
  const total = store.countVersions();
  if (total === 0) return { ok: false, code: "NO_VERSIONS", seenTag: readSeenTag(store) };
  const newest = store.listVersions({ limit: 1, offset: 0 }).items[0] ?? null;
  const tag = normalizeTag(newest?.tag);
  if (!tag) return { ok: false, code: "NO_VERSIONS", seenTag: readSeenTag(store) };
  const changed = readSeenTag(store) !== tag;
  if (changed) store.setState(STATE_LAST_SEEN_TAG, tag);
  return { ok: true, changed, seenTag: tag };
}

/**
 * 往一个活卡视图写 activity。
 *
 * 描述是整份替换：先读页面此刻持有的那一份，只改 revision 与 activity，别的键
 * 原样带回去。读完到写之间页面自己改过时宿主会拒，并给出它手上的 currentRevision；
 * 再读一次重来，不拿同一个数原样重试。
 */
async function writeToView(surfaces, view, activity) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const current = await surfaces.getCardChromeView({
      viewHandle: view.viewHandle,
      cardInstanceId: view.cardInstanceId,
    });
    if (!current || current.ok !== true) {
      return { ok: false, code: current?.code ?? "CHROME_READ_FAILED" };
    }

    const held = current.description && typeof current.description === "object" ? current.description : {};
    const heldRevision = Number.isInteger(held.revision) ? held.revision : Number(current.revision) || 0;
    if ((held.activity ?? null) === activity) return { ok: true, unchanged: true };

    const written = await surfaces.setCardChrome({
      viewHandle: view.viewHandle,
      cardInstanceId: view.cardInstanceId,
      description: { ...held, revision: heldRevision + 1, activity },
    });
    if (written && written.ok === true) return { ok: true, revision: written.revision };
    if (written?.code !== "RENDERER_REJECTED") {
      return { ok: false, code: written?.code ?? "CHROME_WRITE_FAILED" };
    }
  }
  return { ok: false, code: "CHROME_REVISION_CONFLICT" };
}

/**
 * 把 activity 写到本 App 所有活卡视图上。
 *
 * 本 App 只声明了一张卡，但用户可能同时开着几份（停靠、拆窗），所以按列表逐个写，
 * 不挑其中一个当代表：只亮一份、别的都不亮，看起来比不亮更奇怪。
 */
export async function writeCardActivity(sdk, activity) {
  const surfaces = sdk && sdk.surfaces;
  if (!surfaces || typeof surfaces.listCardChromeViews !== "function") {
    return { ok: false, code: "CHROME_UNSUPPORTED", views: 0 };
  }

  const listed = await surfaces.listCardChromeViews();
  if (!listed || listed.ok !== true) {
    return { ok: false, code: listed?.code ?? "CHROME_LIST_FAILED", views: 0 };
  }

  const views = Array.isArray(listed.views) ? listed.views : [];
  if (views.length === 0) return { ok: true, views: 0 };

  const results = [];
  for (const view of views) {
    try {
      results.push(await writeToView(surfaces, view, activity));
    } catch (error) {
      results.push({ ok: false, code: "CHROME_WRITE_THREW", error: String(error?.message ?? error) });
    }
  }
  const failed = results.filter((item) => item.ok !== true);
  return {
    ok: failed.length === 0,
    views: views.length,
    written: results.filter((item) => item.ok === true && item.unchanged !== true).length,
    ...(failed.length ? { code: failed[0].code } : {}),
  };
}

/**
 * 按库里当前的未读快照刷新状态点。
 *
 * 有未读就点，一个都不剩就灭。`unread` 是宿主那边的机器词（与「会话正在跑」同一套
 * 词表），不在这里另造一个。
 */
export async function refreshCardActivity(sdk, store) {
  const snapshot = unreadSnapshot(store);
  const activity = snapshot.count > 0 ? "unread" : null;
  const result = await writeCardActivity(sdk, activity);
  return { activity, ...result };
}
