/**
 * scripts/sim-group.mjs — 离线验证“发到群”的编排（不联网、不连 QQ）。
 *
 * 用一个假 sdk 扮演 HanaOneBot：`upload/start` 返回 job_id，`upload/job` 按预置
 * 的脚本逐步回 running → done，或者报失败。库里用真的 SQLite（临时目录），
 * 所以顺带验证了状态落库这件事。
 *
 * 覆盖的路径：
 *   1. 正常：两份文件依次传完，最后在群里发一句话
 *   2. 重复跑：已经传过的跳过，不再吆喝
 *   3. 入队就被拒（QQ 掉线）→ 一行 failed，不发消息
 *   4. 轮询抖动：前两次查询失败，第三次 done → 仍算成功
 *   5. 任务 unknown（协议端重启过）→ failed，明说原因
 *   6. 没配群 → GROUP_DISABLED，一次服务调用都不发生
 *   7. 本地拿不到文件 → failed，不进上传队列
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
 * 假 sdk。
 *
 * `plans` 是 jobId → 状态序列。每次 query 取一个，取完之后一直返回最后一个。
 * `startReply` 能覆盖入队结果（用来模拟掉线、拒绝）。
 */
function makeSdk({ plans = {}, startError = null, pollFailures = 0, selfUin = 1161722058 } = {}) {
  const calls = [];
  const counters = new Map();
  let remainingPollFailures = pollFailures;
  return {
    calls,
    bus: {
      async request(service, payload) {
        calls.push({ service, payload: JSON.parse(JSON.stringify(payload)) });
        if (payload.method === "status") {
          return { ok: true, online: true, loginState: "online", uin: selfUin, nickname: "NeNeko" };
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
          return { status: "ok", retcode: 0, data: { message_id: 778 } };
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
      title: { zh: "草稿保留" },
      summary: { zh: "草稿附件跨重启保留。" },
      details: [{ zh: "只有图片的草稿也能恢复。" }],
    },
    { id: "release-2", kind: "feature", title: { zh: "图片标注" }, summary: { zh: "发送前可以标注图片。" } },
    { id: "release-3", kind: "fix", title: { zh: "三处崩溃" }, summary: { zh: "修了三处崩溃。" } },
  ],
  assets: [
    { name: "HanaAgent-Setup-1.2.3.exe", size: 1000 },
    { name: "HanaAgent-1.2.3.zip", size: 2000 },
    { name: "latest.yml", size: 10 },
  ],
};

function settingsWithGroup(overrides = {}) {
  const base = defaultSettings("C:/tmp/sim");
  return {
    ...base,
    group: {
      id: "995019322",
      name: "测试群",
      suffixes: ["exe", "zip"],
      message: "HanaAgent {version} 已发布：\n{files}",
      ...overrides,
    },
  };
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
  await scenario("1. 两份文件传完，群里发一句话", async ({ store }) => {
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
    check("库里两行 done", rows.length === 2 && rows.every((r) => r.state === "done"), JSON.stringify(rows));
    check("file_id 落库", rows.every((r) => typeof r.fileId === "string" && r.fileId.startsWith("FILE-")), JSON.stringify(rows));

    const forward = sdk.calls.find((c) => c.payload.action === "send_group_forward_msg");
    check("发了一条合并转发", Boolean(forward), "没有 send_group_forward_msg");
    check("没有退成普通文字", !sdk.calls.some((c) => c.payload.action === "send_group_msg"));
    const nodes = forward?.payload?.params?.messages ?? [];
    check("节点数 = 概览 + 新功能 + 修复", nodes.length === 3, "实际 " + nodes.length);
    check(
      "节点作者是机器人自己",
      nodes.every((node) => node.data.uin === 1161722058),
      JSON.stringify(nodes.map((n) => n.data.uin)),
    );
    check(
      "节点名不带条数（手机端会被真昵称盖掉）",
      nodes[1].data.name === "新功能" && nodes[2].data.name === "修复",
      JSON.stringify(nodes.map((n) => n.data.name)),
    );
    const overview = nodes[0]?.data?.content?.[0]?.data?.text ?? "";
    check("概览里有版本号与文件名", overview.includes("1.2.3") && overview.includes("HanaAgent-Setup-1.2.3.exe"), overview);
    const featureText = nodes[1]?.data?.content?.[0]?.data?.text ?? "";
    check("分节名写在正文第一行", featureText.startsWith("【新功能 · 2 条】"), featureText.split("\n")[0]);
    check("新功能节点里有条目与细节", featureText.includes("1. 草稿保留") && featureText.includes("只有图片的草稿也能恢复"), featureText);
    check("latest.yml 不在名单里", !overview.includes("latest.yml"), overview);

    // 顺序：转发必须排在最后一个上传任务查完之后。
    const lastJob = sdk.calls.map((c) => c.payload.action).lastIndexOf("hana_get_upload_job");
    const forwardAt = sdk.calls.findIndex((c) => c.payload.action === "send_group_forward_msg");
    check("转发在上传全部结束之后", forwardAt > lastJob, forwardAt + " vs " + lastJob);
    check("推了进度事件", events.some((e) => e.payload.state === "uploading") && events.some((e) => e.payload.state === "done"));
  });

  await scenario("2. 再跑一次：跳过已传的，不再吆喝", async ({ store }) => {
    const seedSdk = makeSdk();
    const deps = {
      sdk: seedSdk,
      store,
      getSettings: () => settingsWithGroup(),
      ensureLocalFile: async ({ name }) => ({ ok: true, path: "D:/dl/" + name }),
    };
    await createGroupPusher(deps).pushVersion(VERSION, { source: "auto" });

    const sdk = makeSdk();
    const pusher = createGroupPusher({ ...deps, sdk });
    const out = await pusher.pushVersion(VERSION, { source: "auto" });
    check("没有新上传", out.uploaded.length === 0, JSON.stringify(out.uploaded));
    check(
      "没有发消息",
      !sdk.calls.some(
        (c) => c.payload.action === "send_group_msg" || c.payload.action === "send_group_forward_msg",
      ),
      JSON.stringify(sdk.calls.map((c) => c.payload.action)),
    );
    check("没有重新入队", !sdk.calls.some((c) => c.payload.action === "hana_upload_group_file"));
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
    check("两行都记失败", rows.length === 2 && rows.every((r) => r.state === "failed"), JSON.stringify(rows));
    check("失败原因写明未连接", rows.every((r) => /not connected|未连接|失败/.test(String(r.error))), JSON.stringify(rows.map((r) => r.error)));
    check(
      "没有发消息",
      !sdk.calls.some(
        (c) => c.payload.action === "send_group_msg" || c.payload.action === "send_group_forward_msg",
      ),
    );
  });

  await scenario("4. 轮询抖动：两次查询失败后照旧成功", async ({ store }) => {
    const sdk = makeSdk({ pollFailures: 2, plans: {} });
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
    const calls = [];
    const sdk = {
      bus: {
        async request(service, payload) {
          calls.push(payload);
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
      getSettings: () => ({ ...defaultSettings("C:/tmp/sim"), group: { id: "", name: "", suffixes: ["exe"], message: "" } }),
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
    check("没有入队", !sdk.calls.some((c) => c.payload.action === "hana_upload_group_file"));
    const row = store.getGroupUpload("v1.2.3", "HanaAgent-Setup-1.2.3.exe");
    check("记成 failed 且带原因", row?.state === "failed" && row?.error === "下载失败", JSON.stringify(row));
  });

  await scenario("8. 拿不到自己的 uin：退回一句话", async ({ store }) => {
    const sdk = makeSdk({ selfUin: null });
    const pusher = createGroupPusher({
      sdk,
      store,
      getSettings: () => settingsWithGroup({ suffixes: ["exe"], message: "HanaAgent {version} 已传：\n{files}" }),
      ensureLocalFile: async ({ name }) => ({ ok: true, path: "D:/dl/" + name }),
    });
    const out = await pusher.pushVersion(VERSION, { source: "auto" });
    check("上传没受影响", out.uploaded.length === 1, JSON.stringify(out));
    check("没发转发", !sdk.calls.some((c) => c.payload.action === "send_group_forward_msg"));
    const text = sdk.calls.find((c) => c.payload.action === "send_group_msg");
    check("退成一句话", Boolean(text), "没有 send_group_msg");
    check("那句话说清了版本与文件", String(text?.payload?.params?.message?.[0]?.data?.text ?? "").includes("1.2.3"), JSON.stringify(text?.payload?.params));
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
