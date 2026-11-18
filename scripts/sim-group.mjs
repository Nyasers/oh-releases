/**
 * scripts/sim-group.mjs — 离线验证“发到群”的编排（不联网、不连 QQ）。
 *
 * 用一个假 sdk 扮演 HanaOneBot：上传拆成「入队拿 job_id → 轮询」，群消息按顺序
 * 记账；库里用真的 SQLite（临时目录），所以顺带验证了状态落库这件事。
 *
 * 覆盖的路径：
 *   1. 正常：两份文件依次传完，然后在群里发一串文字（摘要 / 变更 / Assets）
 *   2. 重复跑：已经传过的跳过，不再刷屏
 *   3. 入队就被拒（QQ 掉线）→ 一行 failed，不发消息
 *   4. 轮询抖动：前两次查询失败，第三次 done → 仍算成功
 *   5. 任务 unknown（协议端重启过）→ failed，明说原因
 *   6. 没配群 → GROUP_DISABLED，一次服务调用都不发生
 *   7. 本地拿不到文件 → failed，不进上传队列
 *   8. 发到一半被拒：如实报已发几条
 *   9. 指定的群文件夹：先换成 id 再传，且只列一次根目录
 *  10. 文件夹不存在且建不出来：报清楚，不改传根目录
 *  11. 日期、计数、上一版都进第一条消息
 *
 * 用法：node scripts/sim-group.mjs
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createGroupPusher } from "../src/lib/group-push.js";
import { defaultSettings } from "../src/lib/settings.js";
import { openStore } from "../src/lib/store.js";

const results = [];
function check(name, condition, detail) {
  results.push({ name, ok: Boolean(condition), detail });
  console.log((condition ? "  ok   " : "  FAIL ") + name + (condition || !detail ? "" : "  ← " + detail));
}

function tempStore() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "oh-releases-sim-group-"));
  const store = openStore(dir);
  return { dir, store, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * 假 sdk：扮演 HanaOneBot 的服务端。
 *
 * `plans` 是 jobId → 状态序列，每次 query 取一个，取完之后一直返回最后一个。
 * `startError` 覆盖入队结果（模拟掉线、拒绝）。
 * `failMessageAt` 让第 N 条群消息失败（从 1 数）。
 */
function makeSdk({
  plans = {},
  startError = null,
  pollFailures = 0,
  folders = [],
  createFolderOk = false,
  failMessageAt = 0,
} = {}) {
  const calls = [];
  const counters = new Map();
  let remainingPollFailures = pollFailures;
  let messageCount = 0;
  return {
    calls,
    bus: {
      async request(service, payload) {
        calls.push({ service, payload: JSON.parse(JSON.stringify(payload)) });

        if (payload.method === "status") {
          return { ok: true, online: true, loginState: "online", uin: 1161722058, nickname: "NeNeko" };
        }
        if (payload.method === "call" && payload.action === "get_group_root_files") {
          return { status: "ok", retcode: 0, data: { files: [], folders } };
        }
        if (payload.method === "call" && payload.action === "create_group_file_folder") {
          if (!createFolderOk) {
            return { status: "failed", retcode: 1400, data: null, error: "新建目录被拒：154" };
          }
          return { status: "ok", retcode: 0, data: { folderId: "/NEW", name: payload.params.name } };
        }
        if (payload.method === "call" && payload.action === "hana_upload_group_file") {
          if (startError) {
            return { status: "failed", retcode: 1503, data: null, error: startError };
          }
          const jobId = "job-" + (calls.length + 1);
          return {
            status: "ok",
            retcode: 0,
            data: { job_id: jobId, state: "queued", target: "群 995019322 test.exe", total: 1000 },
          };
        }
        if (payload.method === "call" && payload.action === "hana_get_upload_job") {
          const jobId = payload.params.job_id;
          if (jobId === "missing") {
            return { status: "ok", retcode: 0, data: { job_id: jobId, state: "unknown" } };
          }
          if (remainingPollFailures > 0) {
            remainingPollFailures -= 1;
            return { ok: false, error: "daemon_unavailable", message: "协议端暂时不可用" };
          }
          const plan = plans[jobId] ?? ["done"];
          const index = counters.get(jobId) ?? 0;
          const state = plan[Math.min(index, plan.length - 1)];
          counters.set(jobId, index + 1);
          return {
            status: "ok",
            retcode: 0,
            data: {
              job_id: jobId,
              state,
              sent: state === "done" ? 1000 : 400,
              total: 1000,
              ...(state === "done" ? { result: { file_id: "FILE-" + jobId, file_name: "test.exe", existed: false } } : {}),
              ...(state === "failed" ? { error: "群文件上传被拒" } : {}),
            },
          };
        }
        if (payload.method === "call" && payload.action === "send_group_msg") {
          messageCount += 1;
          if (failMessageAt > 0 && messageCount === failMessageAt) {
            return { status: "failed", retcode: 1400, data: null, error: "发送失败：被限流" };
          }
          return { status: "ok", retcode: 0, data: { message_id: 700 + messageCount } };
        }
        if (payload.method === "call" && payload.action === "send_group_forward_msg") {
          return { status: "ok", retcode: 0, data: { res_id: "RES-1", message_id: 900 } };
        }
        return { status: "failed", retcode: 1400, data: null, error: "unexpected action " + payload.action };
      },
    },
  };
}

const VERSION = {
  tag: "v1.2.3",
  version: "1.2.3",
  summary: { zh: "修了三处崩溃，换了新图标。" },
  items: [
    {
      id: "release-1",
      kind: "feature",
      importance: "high",
      title: { zh: "草稿保留" },
      summary: { zh: "草稿附件跨重启保留。" },
      details: [{ zh: "只有图片的草稿也能恢复。" }],
    },
    { id: "release-2", kind: "feature", title: { zh: "图片标注" }, summary: { zh: "发送前可以标注图片。" } },
    { id: "release-3", kind: "fix", title: { zh: "三处崩溃" }, summary: { zh: "修了三处崩溃。" } },
  ],
  assets: [
    { name: "HanaAgent-Setup-1.2.3.exe", size: 598 * 1024 * 1024 },
    { name: "HanaAgent-1.2.3-macOS-arm64.zip", size: 537 * 1024 * 1024 },
    { name: "latest.yml", size: 380 },
  ],
};

function settingsWithGroup(overrides = {}) {
  const base = defaultSettings("C:/tmp/sim");
  return {
    ...base,
    group: {
      id: "995019322",
      name: "测试群",
      folder: "",
      suffixes: ["exe", "zip"],
      ...overrides,
    },
  };
}

/** 把这一轮发出去的群消息文本取出来，按发送顺序。 */
function sentMessages(sdk) {
  return sdk.calls
    .filter((call) => call.payload.action === "send_group_msg")
    .map((call) => call.payload.params.message?.[0]?.data?.text ?? "");
}

async function scenario(name, fn) {
  console.log("\n" + name);
  const ctx = tempStore();
  try {
    await fn(ctx);
  } catch (error) {
    check(name + " 不抛异常", false, error && error.stack ? error.stack.split("\n")[0] : String(error));
  } finally {
    ctx.store.close();
    ctx.cleanup();
  }
}

async function main() {
  await scenario("1. 两份文件传完，群里发一串文字", async ({ store }) => {
    const sdk = makeSdk();
    const events = [];
    const pusher = createGroupPusher({
      sdk,
      store,
      getSettings: () => settingsWithGroup(),
      ensureLocalFile: async ({ name }) => ({ ok: true, path: "D:/dl/" + name, verified: true }),
      onEvent: (type, payload) => events.push({ type, payload }),
    });
    const out = await pusher.pushVersion(VERSION, { source: "auto" });
    check("整体成功", out.ok === true, JSON.stringify(out.failed));
    check("传上去两份", out.uploaded.length === 2, JSON.stringify(out.uploaded));

    const rows = store.listGroupUploadsForTag("v1.2.3");
    check("库里两行 done", rows.length === 2 && rows.every((row) => row.state === "done"), JSON.stringify(rows));
    check("file_id 落库", rows.every((row) => typeof row.fileId === "string" && row.fileId.startsWith("FILE-")), JSON.stringify(rows));

    check("没有用合并转发", !sdk.calls.some((call) => call.payload.action === "send_group_forward_msg"));
    const messages = sentMessages(sdk);
    check("发了 4 条：概览 / 新功能 / 修复 / Assets", messages.length === 4, "实际 " + messages.length);
    check("第一条是版本与摘要", messages[0].startsWith("HanaAgent 1.2.3") && messages[0].includes("修了三处崩溃，换了新图标。"), messages[0]);
    check("计数写在第一条", messages[0].includes("新功能 2 · 修复 1"), messages[0]);
    check("第二节是变更", messages[1].startsWith("新功能 · 2 条"), messages[1].split("\n")[0]);
    check("重要条目带标记", messages[1].includes("1. 草稿保留 ［重要］"), messages[1]);
    check("条目里有补充细节", messages[1].includes("· 只有图片的草稿也能恢复。"), messages[1]);
    check("最后一条是 Assets", messages[3].startsWith("Assets · 3 个文件"), messages[3].split("\n")[0]);
    check("Assets 带大小", messages[3].includes("HanaAgent-Setup-1.2.3.exe  598 MB"), messages[3]);
    check("Assets 里安装包排在前面", messages[3].indexOf(".exe") < messages[3].indexOf(".zip"), messages[3]);

    const lastUploadJob = sdk.calls.map((call) => call.payload.action).lastIndexOf("hana_get_upload_job");
    const firstMessageAt = sdk.calls.findIndex((call) => call.payload.action === "send_group_msg");
    check("消息在全部上传结束之后", firstMessageAt > lastUploadJob, firstMessageAt + " vs " + lastUploadJob);
    check("推了进度事件", events.some((e) => e.payload.state === "uploading") && events.some((e) => e.payload.state === "done"));
  });

  await scenario("2. 再跑一次：跳过已传的，不再刷屏", async ({ store }) => {
    const deps = {
      sdk: makeSdk(),
      store,
      getSettings: () => settingsWithGroup(),
      ensureLocalFile: async ({ name }) => ({ ok: true, path: "D:/dl/" + name }),
    };
    await createGroupPusher(deps).pushVersion(VERSION, { source: "auto" });

    const sdk = makeSdk();
    const out = await createGroupPusher({ ...deps, sdk }).pushVersion(VERSION, { source: "auto" });
    check("没有新上传", out.uploaded.length === 0, JSON.stringify(out.uploaded));
    check("没有发消息", sentMessages(sdk).length === 0);
    check("没有重新入队", !sdk.calls.some((call) => call.payload.action === "hana_upload_group_file"));
  });

  await scenario("3. 入队就被拒（QQ 掉线）", async ({ store }) => {
    const sdk = makeSdk({ startError: "not connected" });
    const pusher = createGroupPusher({
      sdk,
      store,
      getSettings: () => settingsWithGroup(),
      ensureLocalFile: async ({ name }) => ({ ok: true, path: "D:/dl/" + name }),
    });
    const out = await pusher.pushVersion(VERSION, { source: "auto" });
    check("整体失败", out.ok === false);
    const rows = store.listGroupUploadsForTag("v1.2.3");
    check("两行都记失败", rows.length === 2 && rows.every((row) => row.state === "failed"), JSON.stringify(rows));
    check("没有发消息", sentMessages(sdk).length === 0);
  });

  await scenario("4. 轮询抖动：两次查询失败后照旧成功", async ({ store }) => {
    const sdk = makeSdk({ pollFailures: 2 });
    const pusher = createGroupPusher({
      sdk,
      store,
      getSettings: () => settingsWithGroup({ suffixes: ["exe"] }),
      ensureLocalFile: async ({ name }) => ({ ok: true, path: "D:/dl/" + name }),
    });
    const out = await pusher.pushVersion(VERSION, { source: "auto" });
    check("抖动不影响结局", out.ok === true, JSON.stringify(out));
    const rows = store.listGroupUploadsForTag("v1.2.3");
    check("记成 done", rows.length === 1 && rows[0].state === "done", JSON.stringify(rows));
  });

  await scenario("5. 任务丢了（协议端重启过）", async ({ store }) => {
    const sdk = {
      bus: {
        async request(service, payload) {
          if (payload.action === "hana_upload_group_file") {
            return { status: "ok", retcode: 0, data: { job_id: "missing", state: "queued", total: 1000 } };
          }
          if (payload.action === "hana_get_upload_job") {
            return { status: "ok", retcode: 0, data: { job_id: "missing", state: "unknown" } };
          }
          return { status: "failed", retcode: 1400, data: null, error: "unexpected" };
        },
      },
    };
    const pusher = createGroupPusher({
      sdk,
      store,
      getSettings: () => settingsWithGroup({ suffixes: ["exe"] }),
      ensureLocalFile: async ({ name }) => ({ ok: true, path: "D:/dl/" + name }),
    });
    const out = await pusher.pushVersion(VERSION, { source: "auto" });
    check("整体失败", out.ok === false);
    const row = store.getGroupUpload("v1.2.3", "HanaAgent-Setup-1.2.3.exe");
    check("记成 failed", row?.state === "failed", JSON.stringify(row));
    check("原因说清是任务丢了", /重启|不认识/.test(String(row?.error)), String(row?.error));
  });

  await scenario("6. 没配群：一次服务调用都不发生", async ({ store }) => {
    const sdk = makeSdk();
    const pusher = createGroupPusher({
      sdk,
      store,
      getSettings: () => ({ ...defaultSettings("C:/tmp/sim"), group: { id: "", name: "", folder: "", suffixes: ["exe"] } }),
      ensureLocalFile: async () => ({ ok: false, message: "不该被调用" }),
    });
    const out = await pusher.pushVersion(VERSION, { source: "auto" });
    check("返回 GROUP_DISABLED", out.code === "GROUP_DISABLED", JSON.stringify(out));
    check("没有调用服务", sdk.calls.length === 0, JSON.stringify(sdk.calls));
  });

  await scenario("7. 本地拿不到文件", async ({ store }) => {
    const sdk = makeSdk();
    const pusher = createGroupPusher({
      sdk,
      store,
      getSettings: () => settingsWithGroup({ suffixes: ["exe"] }),
      ensureLocalFile: async () => ({ ok: false, message: "下载失败" }),
    });
    const out = await pusher.pushVersion(VERSION, { source: "auto" });
    check("整体失败", out.ok === false);
    check("没有入队", !sdk.calls.some((call) => call.payload.action === "hana_upload_group_file"));
    const row = store.getGroupUpload("v1.2.3", "HanaAgent-Setup-1.2.3.exe");
    check("记成 failed 且带原因", row?.state === "failed" && row?.error === "下载失败", JSON.stringify(row));
  });

  await scenario("8. 发到第三条被拒：如实报已发几条", async ({ store }) => {
    const sdk = makeSdk({ failMessageAt: 3 });
    const pusher = createGroupPusher({
      sdk,
      store,
      getSettings: () => settingsWithGroup({ suffixes: ["exe"] }),
      ensureLocalFile: async ({ name }) => ({ ok: true, path: "D:/dl/" + name }),
    });
    const out = await pusher.pushVersion(VERSION, { source: "auto" });
    check("上传仍然成功", out.uploaded.length === 1, JSON.stringify(out));
    check("通知记成失败", out.announced?.ok === false, JSON.stringify(out.announced));
    check("说了已发 2 条 / 共 4 条", out.announced?.sent === 2 && out.announced?.total === 4, JSON.stringify(out.announced));
  });

  await scenario("9. 指定的群文件夹：先换成 id 再传", async ({ store }) => {
    const sdk = makeSdk({ folders: [{ folderId: "/F1", name: "HanaAgent安装包" }] });
    const pusher = createGroupPusher({
      sdk,
      store,
      getSettings: () => settingsWithGroup({ suffixes: ["exe"], folder: "HanaAgent安装包" }),
      ensureLocalFile: async ({ name }) => ({ ok: true, path: "D:/dl/" + name }),
    });
    const out = await pusher.pushVersion(VERSION, { source: "auto" });
    check("上传成功", out.uploaded.length === 1, JSON.stringify(out));
    const upload = sdk.calls.find((call) => call.payload.action === "hana_upload_group_file");
    check("入队时带了目录 id", upload?.payload?.params?.folder === "/F1", JSON.stringify(upload?.payload?.params));
    const listCalls = sdk.calls.filter((call) => call.payload.action === "get_group_root_files");
    check("只列一次根目录", listCalls.length === 1, String(listCalls.length));
  });

  await scenario("10. 文件夹不存在且建不出来：报清楚，不改传根目录", async ({ store }) => {
    const sdk = makeSdk({ folders: [] });
    const pusher = createGroupPusher({
      sdk,
      store,
      getSettings: () => settingsWithGroup({ suffixes: ["exe"], folder: "不存在的文件夹" }),
      ensureLocalFile: async ({ name }) => ({ ok: true, path: "D:/dl/" + name }),
    });
    const out = await pusher.pushVersion(VERSION, { source: "auto" });
    check("整体失败", out.ok === false);
    check("没有入队", !sdk.calls.some((call) => call.payload.action === "hana_upload_group_file"));
    const row = store.getGroupUpload("v1.2.3", "HanaAgent-Setup-1.2.3.exe");
    check("行上写明文件夹缺失", row?.state === "failed" && /文件夹/.test(String(row?.error)), JSON.stringify(row));
  });

  await scenario("11. 日期、计数、上一版都进第一条消息", async ({ store }) => {
    store.upsertVersion({
      tag: "v1.2.3",
      previousTag: "v1.2.2",
      sourceUrl: "https://example.com/v1.2.3",
      fetchedAt: Date.now(),
      body: JSON.stringify({
        version: "1.2.3",
        generatedAt: "2026-11-07T08:44:00.000Z",
        summary: { zh: "修了三处崩溃，换了新图标。" },
        counts: { feature: 2, fix: 1, improvement: 0, migration: 0 },
        items: VERSION.items,
      }),
    });
    const sdk = makeSdk();
    const pusher = createGroupPusher({
      sdk,
      store,
      getSettings: () => settingsWithGroup({ suffixes: ["exe"] }),
      ensureLocalFile: async ({ name }) => ({ ok: true, path: "D:/dl/" + name }),
    });
    await pusher.pushVersion(VERSION, { source: "auto" });
    const first = sentMessages(sdk)[0] ?? "";
    check("开头是版本号", first.startsWith("HanaAgent 1.2.3"), first.split("\n")[0]);
    check("带发布日期", /发布于 \d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(first), first);
    check("带上一版", first.includes("上一版 v1.2.2"), first);
    check("带各类计数", first.includes("新功能 2 · 修复 1"), first);
  });

  console.log("");
  const failed = results.filter((item) => !item.ok);
  console.log(failed.length === 0 ? "全部通过（" + results.length + " 项）" : failed.length + " 项失败");
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
