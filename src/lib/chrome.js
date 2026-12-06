// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers

/**
 * src/lib/chrome.js — 把「有新版本没看」写到卡片按钮的状态点上（壳侧）。
 *
 * ## 为什么让后端去点这颗灯
 *
 * 状态点的写入 API 有两条路：页面里的 `hana.chrome.set`，和后端
 * `ctx.surfaces.setCardChrome`。两条都按 revision 严格递增裁决，同一个视图上
 * 两个写入者就得互相读对方的数，谁落后谁被拒。提醒这件事的真相本来就在库里
 * （未读数由身体算），所以只让壳写：页面读完说一声「我看过了」，点灯灭灯都由
 * 这里算。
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
 * 按未读数刷新状态点。
 *
 * 有未读就点，一个都不剩就灭。`unread` 是宿主那边的机器词（与「会话正在跑」同一套
 * 词表），不在这里另造一个。
 */
export async function refreshActivity(sdk, unreadCount) {
  const count = Number(unreadCount) || 0;
  const activity = count > 0 ? "unread" : null;
  const result = await writeCardActivity(sdk, activity);
  return { activity, ...result };
}
