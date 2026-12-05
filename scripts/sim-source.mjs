/**
 * scripts/sim-source.mjs — 离线验证下载源列表的地址拼接与设置兼容。
 *
 * 候选是三类：
 *   官方 CDN   https://dl.openhanako.com/<tag>/<asset>
 *   GitHub     https://github.com/<owner>/<repo>/releases/download/<tag>/<asset>
 *   镜像       <前缀>/github.com/<owner>/<repo>/releases/download/<tag>/<asset>
 *
 * 这里只比对字符串，不联网。另外验证两件与老数据有关的事：
 *   · 旧库只有一个 mirror 时，怎么搬进新的 mirrors 列表
 *   · 非法、重复、超量的镜像怎么被拒
 *
 * 用法：node scripts/sim-source.mjs
 */
import os from "node:os";
import path from "node:path";
import {
  BUILTIN_SOURCES,
  expandTemplate,
  OFFICIAL_CDN,
  raceCandidates,
  resolveSourceUrl,
  SOURCE_CDN,
  SOURCE_GITHUB,
  SOURCE_MIRROR,
} from "../src/lib/download.js";
import { defaultSettings, MAX_MIRRORS, readSettings, validateSettings } from "../src/lib/settings.js";

const results = [];
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  results.push({ label, ok });
  console.log(
    (ok ? "    ✓ " : "    ✗ ") +
      label +
      " = " +
      JSON.stringify(actual) +
      (ok ? "" : "（期望 " + JSON.stringify(expected) + "）"),
  );
}

const TAG = "v1.6.13";
const ASSET = "HanaAgent-1.6.13-Windows-x64.exe";
const TARGET = { owner: "liliMozi", repo: "openhanako", tag: TAG, asset: ASSET };
const GITHUB_PATH = "/liliMozi/openhanako/releases/download/" + TAG + "/" + ASSET;

/** 一份只实现 getState/setState 的假库，够 readSettings/validateSettings 用。 */
function fakeStore(initial) {
  let value = initial;
  return {
    getState: (_key, fallback) => (value === undefined ? fallback : value),
    setState: (_key, next) => {
      value = next;
      return next;
    },
    peek: () => value,
  };
}

const dataDir = path.join(os.tmpdir(), "oh-releases-sim-source");

// ── 1. 内建两条也是模板 ────────────────────────────────────────–
console.log("=== 1. 内建两条的模板与展开 ===");
{
  const [cdn, github] = BUILTIN_SOURCES;
  check("CDN 模板", cdn.template, "https://dl.openhanako.com/${tag}/${asset}");
  check("GitHub 模板", github.template, "https://github.com/${owner}/${repo}/releases/download/${tag}/${asset}");
  check("CDN 展开", expandTemplate(cdn.template, TARGET), OFFICIAL_CDN + "/" + TAG + "/" + ASSET);
  check("GitHub 展开", expandTemplate(github.template, TARGET), "https://github.com" + GITHUB_PATH);
  check(
    "source=cdn 走 CDN",
    resolveSourceUrl({ source: SOURCE_CDN, ...TARGET }),
    OFFICIAL_CDN + "/" + TAG + "/" + ASSET,
  );
  // beta 通道的版本也在 CDN 上，而且 tag 里带 -beta，拼地址时不能把它弄丢。
  const BETA = "v1.6.9-beta";
  const BETA_ASSET = "HanaAgent-1.6.9-beta-Windows-x64.exe";
  check(
    "beta tag 的地址",
    resolveSourceUrl({ source: SOURCE_CDN, tag: BETA, asset: BETA_ASSET }),
    OFFICIAL_CDN + "/" + BETA + "/" + BETA_ASSET,
  );
}
console.log("");

// ── 2. GitHub 与镜像模板 ────────────────────────────────────────–
console.log("=== 2. GitHub 与镜像模板 ===");
{
  check(
    "source=github 直连",
    resolveSourceUrl({ source: SOURCE_GITHUB, ...TARGET }),
    "https://github.com" + GITHUB_PATH,
  );
  check(
    "镜像用 ${tag}/${asset}",
    resolveSourceUrl({ source: SOURCE_MIRROR, mirror: "https://mirror.example/${tag}/${asset}", ...TARGET }),
    "https://mirror.example/" + TAG + "/" + ASSET,
  );
  check(
    "模板 ${tag}/${asset}",
    resolveSourceUrl({ source: SOURCE_MIRROR, mirror: "https://dl.example/${tag}/${asset}", ...TARGET }),
    "https://dl.example/" + TAG + "/" + ASSET,
  );
  check(
    "单花括号写法",
    resolveSourceUrl({ source: SOURCE_MIRROR, mirror: "https://m.example/{tag}/{asset}", ...TARGET }),
    "https://m.example/" + TAG + "/" + ASSET,
  );
  check(
    "${host} 与 ${owner}",
    resolveSourceUrl({ source: SOURCE_MIRROR, mirror: "https://m.example/${host}/${owner}/${repo}/${tag}/${asset}", ...TARGET }),
    "https://m.example/github.com/liliMozi/openhanako/" + TAG + "/" + ASSET,
  );
  // 不再有“前缀 + 自动拼路径”这回事：没有占位符就原样返回。
  check(
    "纯前缀不再被拼路径",
    resolveSourceUrl({ source: SOURCE_MIRROR, mirror: "https://ghproxy.net", ...TARGET }),
    "https://ghproxy.net",
  );
  check(
    "前缀留空等同 GitHub",
    resolveSourceUrl({ source: SOURCE_MIRROR, mirror: "", ...TARGET }),
    "https://github.com" + GITHUB_PATH,
  );
}
console.log("");

// ── 3. 竞速候选 ──────────────────────────────────────────────────────
console.log("=== 3. 竞速候选 ===");
{
  const plain = raceCandidates({ mirrors: [], ...TARGET });
  check("默认两条", plain.length, 2);
  check("第一条是 CDN", plain[0].id, SOURCE_CDN);
  check("第一条地址", plain[0].url, OFFICIAL_CDN + "/" + TAG + "/" + ASSET);
  check("第二条是 GitHub", plain[1].id, SOURCE_GITHUB);
  check("第二条地址", plain[1].url, "https://github.com" + GITHUB_PATH);

  const withMirrors = raceCandidates({
    mirrors: ["https://m1.example/${host}/${owner}/${repo}/${tag}/${asset}", "https://m2.example/${tag}/${asset}"],
    ...TARGET,
  });
  check("加两个镜像变四条", withMirrors.length, 4);
  check("镜像 id 带序号", withMirrors[2].id, "mirror:0");
  check(
    "${host}/${owner} 镜像地址",
    withMirrors[2].url,
    "https://m1.example/github.com/liliMozi/openhanako/" + TAG + "/" + ASSET,
  );
  check("${tag}/${asset} 镜像地址", withMirrors[3].url, "https://m2.example/" + TAG + "/" + ASSET);

  check("空串被跳过", raceCandidates({ mirrors: ["", "https://m.example/${tag}"], ...TARGET }).length, 3);
  check("非数组当空", raceCandidates({ mirrors: null, ...TARGET }).length, 2);
}
console.log("");

// ── 4. 设置：默认值与校验 ───────────────────────────────────────────
console.log("=== 4. 设置里的下载源列表 ===");
{
  const base = defaultSettings(dataDir);
  check("默认镜像列表为空", base.mirrors, []);

  const added = validateSettings(dataDir, { mirrors: ["https://m.example/${tag}/${asset}"] }, base);
  check("接受一个模板", added.ok && added.value.mirrors, ["https://m.example/${tag}/${asset}"]);

  const prefixOnly = validateSettings(dataDir, { mirrors: ["https://ghproxy.net"] }, base);
  check("纯前缀被拒", prefixOnly.ok, false);
  check("提示要写占位符", /占位符/.test(prefixOnly.ok ? "" : prefixOnly.error.message), true);

  const bad = validateSettings(dataDir, { mirrors: ["ftp://mirror.example"] }, base);
  check("拒绝非 http 前缀", bad.ok, false);
  check("错误字段", bad.ok ? null : bad.error.field, "mirrors");

  const dup = validateSettings(
    dataDir,
    { mirrors: ["https://a.example/${tag}", "https://a.example/${tag}"] },
    base,
  );
  check("重复只留一条", dup.ok && dup.value.mirrors.length, 1);

  const empty = validateSettings(dataDir, { mirrors: ["  "] }, base);
  check("空白项被丢掉", empty.ok && empty.value.mirrors, []);

  const tooMany = validateSettings(
    dataDir,
    { mirrors: Array.from({ length: MAX_MIRRORS + 1 }, (_, i) => "https://m" + i + ".example") },
    base,
  );
  check("超过上限被拒", tooMany.ok, false);

  const template = validateSettings(dataDir, { mirrors: ["https://m.example/${tag}/${asset}"] }, base);
  check("接受模板", template.ok && template.value.mirrors, ["https://m.example/${tag}/${asset}"]);

  const unknown = validateSettings(dataDir, { mirrors: ["https://m.example/${nope}/${tag}"] }, base);
  check("未知占位符被拒", unknown.ok, false);
  check("提到了未知的名字", /nope/.test(unknown.ok ? "" : unknown.error.message), true);
}
console.log("");

// ── 5. 旧库兼容 ─────────────────────────────────────────────────────
console.log("=== 5. 旧库（只有一个 mirror 字段）===");
{
  const oldMirror = fakeStore(JSON.stringify({ mirror: "https://old.example" }));
  check(
    "旧前缀升成模板",
    readSettings(oldMirror, dataDir).mirrors,
    ["https://old.example/${host}/${owner}/${repo}/releases/download/${tag}/${asset}"],
  );

  const oldEmpty = fakeStore(JSON.stringify({ mirror: "" }));
  check("旧值为空 → 空列表", readSettings(oldEmpty, dataDir).mirrors, []);

  const newList = fakeStore(JSON.stringify({ mirrors: ["https://a.example/${tag}", ""] }));
  check("新列表原样读", readSettings(newList, dataDir).mirrors, ["https://a.example/${tag}"]);

  const badType = fakeStore(JSON.stringify({ mirrors: "nope" }));
  check("坏类型回落到空", readSettings(badType, dataDir).mirrors, []);

  const emptyDb = fakeStore(undefined);
  check("空库 → 空列表", readSettings(emptyDb, dataDir).mirrors, []);
}
console.log("");

// ── 汇总 ────────────────────────────────────────────────────────────
const failed = results.filter((r) => !r.ok);
console.log("=== 汇总 ===");
console.log("    断言 " + results.length + " 条，通过 " + (results.length - failed.length) + "，失败 " + failed.length);
if (failed.length) {
  for (const f of failed) console.log("    ✗ " + f.label);
  process.exitCode = 1;
} else {
  console.log("    全部通过。");
}
