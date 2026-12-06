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
 * ## 点灯不在这里
 *
 * 未读数是库侧（身体）算的，状态点却只能由壳写：卡片 chrome 是宿主运行态。
 * 所以这里只算数，写卡片的 `activity` 在 src/lib/chrome.js。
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
