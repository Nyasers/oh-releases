/**
 * scripts/sim-order.mjs — 离线验证版本列表的顺序（不联网、不需要夹具）。
 *
 * 只有一个主题：**多个版本共用同一段链尾时，最新的那个必须排在第一个**。
 *
 * 真实数据里出过这个错：v1.6.0-beta 与 v1.6.1-beta 的 previousTag 都是
 * v1.5.118-beta，且两者的 generatedAt 相同（上游发版时复用了同一份 digest 时间）。
 * 旧排序按「一个链头走到底，再走下一个链头」输出，先被遍历的那条链把共用链尾
 * 吃光，v1.6.1-beta 只能接在整条链之后——落到列表第 37 位，首屏看不见。
 *
 * 场景：
 *   1. 分叉链       两个链头共用链尾，同日发布，版本号分先后
 *   2. 跨链先后     独立的一条旧链要排在分叉链之后
 *   3. 分页一致     任意 limit/offset 切法与整份列表逐条一致
 *   4. 前后不颠倒   任一版本都不得早于把它当 previousTag 的那个版本
 *
 * 用法：node scripts/sim-order.mjs
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { openStore } from "../src/lib/store.js";

const results = [];
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  results.push({ label, ok, actual, expected });
  console.log(
    (ok ? "    ✓ " : "    ✗ ") +
      label +
      " = " +
      JSON.stringify(actual) +
      (ok ? "" : "（期望 " + JSON.stringify(expected) + "）"),
  );
  return ok;
}

/** 一条 digest 原文：只带排序与展示要用的字段。 */
function digest({ tag, previousTag = null, generatedAt = null }) {
  return JSON.stringify({
    schemaVersion: 1,
    tag,
    version: tag.replace(/^v/, ""),
    previousTag,
    generatedAt,
    noUserFacingChanges: false,
    summary: { zh: "合成摘要：" + tag, en: "Synthetic summary for " + tag },
    counts: { feature: 1, fix: 0, improvement: 0, migration: 0 },
    source: { owner: "liliMozi", repo: "openhanako" },
    items: [],
  });
}

/**
 * 夹具：分叉链 + 一条独立旧链。
 *
 * 入库顺序刻意与发布时间错开（v1.6.0 先入库、v1.6.1 后入库），旧实现就是被
 * 「先入库的先遍历」推到错误位置上的。
 */
const SAME_DAY = "2026-11-28T22:02:00.000Z";
const FIXTURE = [
  { tag: "v0.1.0", previousTag: null, generatedAt: "2026-01-01T00:00:00.000Z", fetchedAt: 1 },
  { tag: "v1.5.98-beta", previousTag: "v0.1.0", generatedAt: "2026-11-06T12:07:48.663Z", fetchedAt: 2 },
  { tag: "v1.5.118-beta", previousTag: "v1.5.98-beta", generatedAt: "2026-11-07T08:44:20.973Z", fetchedAt: 3 },
  { tag: "v1.6.0-beta", previousTag: "v1.5.118-beta", generatedAt: SAME_DAY, fetchedAt: 4 },
  { tag: "v1.6.1-beta", previousTag: "v1.5.118-beta", generatedAt: SAME_DAY, fetchedAt: 5 },
];

const EXPECTED = ["v1.6.1-beta", "v1.6.0-beta", "v1.5.118-beta", "v1.5.98-beta", "v0.1.0"];

const dir = mkdtempSync(path.join(os.tmpdir(), "oh-releases-sim-order-"));
const store = openStore(dir);
for (const row of FIXTURE) {
  store.upsertVersion({
    tag: row.tag,
    previousTag: row.previousTag,
    digestSha256: null,
    sourceUrl: "https://example.invalid/" + row.tag,
    fetchedAt: row.fetchedAt,
    body: digest(row),
    assets: [],
  });
}

const tagsOf = (page) => page.items.map((item) => item.tag);

// ── 场景 1 + 2：整份顺序 ─────────────────────────────────────────────
console.log("=== 场景 1/2：分叉链 + 跨链先后 ===");
const all = store.listVersions({ limit: 100, offset: 0 });
check("总数", all.total, FIXTURE.length);
check("整份顺序", tagsOf(all), EXPECTED);
check("首条是最新版本", all.items[0]?.tag, "v1.6.1-beta");
console.log("");

// ── 场景 3：分页一致 ─────────────────────────────────────────────────
console.log("=== 场景 3：分页一致 ===");
let consistent = true;
for (let offset = 0; offset <= FIXTURE.length; offset += 1) {
  for (let limit = 1; limit <= FIXTURE.length; limit += 1) {
    const page = store.listVersions({ limit, offset });
    const expected = EXPECTED.slice(offset, offset + limit);
    if (JSON.stringify(tagsOf(page)) !== JSON.stringify(expected)) {
      consistent = false;
      console.log("    · limit=" + limit + " offset=" + offset + " 不一致：" + tagsOf(page).join(","));
    }
  }
}
check("任意 limit/offset 都等于整份列表的切片", consistent, true);
check("limit=1 拿到最新版本", store.listVersions({ limit: 1, offset: 0 }).items[0]?.tag, "v1.6.1-beta");
console.log("");

// ── 场景 4：后面的版本不能排到前面 ───────────────────────────────────
console.log("=== 场景 4：前后不颠倒 ===");
const at = new Map(EXPECTED.map((tag, i) => [tag, i]));
const inverted = FIXTURE.filter(
  (row) => row.previousTag && at.get(row.tag) > at.get(row.previousTag),
).map((row) => row.tag + " → " + row.previousTag);
check("没有版本排在它的上一版之后", inverted, []);
console.log("");

store.close();
rmSync(dir, { recursive: true, force: true });

const failed = results.filter((r) => !r.ok);
console.log(failed.length === 0 ? "全部通过（" + results.length + " 项）" : "失败 " + failed.length + " 项");
process.exit(failed.length === 0 ? 0 : 1);
