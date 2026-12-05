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
 *  12. 中断的上传扫成失败，才有人能重试
 *  13. 同一版只吆喝一次（含“传哪些文件看实际下载”、“最后一份补齐才发卡”）
 *  14. 关掉发送更新内容：只传文件
 *  15. 传完了但没人记账：开机对账把行扶成 done，真没传成的才判中断
 *  16. 重试一份群里已有的文件：假失败回写成 done，不重传
 *
 * 用法：node scripts/sim-group.mjs
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createGroupPusher, sweepStaleUploads } from "../src/lib/group-push.js";
import { defaultSettings } from "../src/lib/settings.js";
import { openStore } from "../src/lib/store.js";

/** 群文件列表里给每份文件造一个确定的 md5，用来测“跳过也从列表补 md5”。 */
const md5Of = (name) => createHash("md5").update(String(name)).digest("hex");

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
  failForward = false,
  filesByFolder = {},
  withMd5 = false,
  listMd5 = false,
} = {}) {
  const calls = [];
  const counters = new Map();
  let remainingPollFailures = pollFailures;
  let messageCount = 0;
  // 群文件是真实的：传完一份就多一份，被人删了就没了。发卡与去重都看它。
  const remote = new Map();
  const filesOf = (folder) => {
    const key = String(folder ?? "");
    if (!remote.has(key)) remote.set(key, new Set());
    return remote.get(key);
  };
  for (const [folder, names] of Object.entries(filesByFolder)) {
    for (const name of names) filesOf(folder).add(name);
  }
  const jobTarget = new Map();
  const listOf = (folder) => ({
    status: "ok",
    retcode: 0,
    data: {
      files: [...filesOf(folder)].map((name) =>
        listMd5
          ? { name, file_id: "LIST-" + name, md5: md5Of(name), size: 123 }
          : { name },
      ),
    },
  });
  const api = {
    calls,
    bus: {
      async request(service, payload) {
        calls.push({ service, payload: JSON.parse(JSON.stringify(payload)) });

        // 指路：动作本身不再走 bus，这里只回答入口在哪
        if (payload.method === "endpoint") {
          return { ok: true, url: "http://127.0.0.1:46311/onebot/v12", eventsUrl: "http://127.0.0.1:46311/onebot/v12/events", token: "sim-token", uin: "1161722058" };
        }

        if (payload.method === "status") {
          return { ok: true, online: true, loginState: "online", uin: 1161722058, nickname: "NeNeko" };
        }
        // 标准动作：客户端现在问的是 get_status
        if (payload.method === "call" && payload.action === "get_status") {
          return {
            status: "ok",
            retcode: 0,
            data: {
              good: true,
              online: true,
              bots: [{ self: { platform: "qq", user_id: "1161722058", user_name: "NeNeko" }, online: true }],
            },
          };
        }
        if (payload.method === "call" && payload.action === "qq.get_group_root_files") {
          return { status: "ok", retcode: 0, data: { ...listOf(null).data, folders } };
        }
        if (payload.method === "call" && payload.action === "qq.get_group_files_by_folder") {
          return listOf(payload.params.folder_id);
        }
        if (payload.method === "call" && payload.action === "qq.create_group_file_folder") {
          if (!createFolderOk) {
            return { status: "failed", retcode: 1400, data: null, error: "新建目录被拒：154" };
          }
          return { status: "ok", retcode: 0, data: { folderId: "/NEW", name: payload.params.name } };
        }
        if (payload.method === "call" && payload.action === "hana.upload_group_file") {
          if (startError) {
            return { status: "failed", retcode: 1503, data: null, error: startError };
          }
          const jobId = "job-" + (calls.length + 1);
          jobTarget.set(jobId, { name: payload.params.name, folder: payload.params.folder ?? "" });
          return {
            status: "ok",
            retcode: 0,
            data: { job_id: jobId, state: "queued", target: "群 995019322 test.exe", total: 1000 },
          };
        }
        if (payload.method === "call" && payload.action === "hana.get_upload_job") {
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
          if (state === "done") {
            const target = jobTarget.get(jobId);
            if (target) filesOf(target.folder).add(target.name);
          }
          return {
            status: "ok",
            retcode: 0,
            data: {
              job_id: jobId,
              state,
              sent: state === "done" ? 1000 : 400,
              total: 1000,
              ...(state === "done"
                ? {
                    result: {
                      file_id: "FILE-" + jobId,
                      file_name: "test.exe",
                      existed: false,
                      ...(withMd5 ? { md5: "d41d8cd98f00b204e9800998ecf8427e" } : {}),
                    },
                  }
                : {}),
              ...(state === "failed" ? { error: "群文件上传被拒" } : {}),
            },
          };
        }
        if (payload.method === "call" && payload.action === "send_message") {
          messageCount += 1;
          if (failMessageAt > 0 && messageCount === failMessageAt) {
            return { status: "failed", retcode: 1400, data: null, error: "发送失败：被限流" };
          }
          return { status: "ok", retcode: 0, data: { message_id: 700 + messageCount } };
        }
        if (payload.method === "call" && payload.action === "qq.send_group_forward_msg") {
          if (failForward) {
            return { status: "failed", retcode: 1400, data: null, error: "转发被拒" };
          }
          return { status: "ok", retcode: 0, data: { res_id: "RES-1", message_id: 900 } };
        }
        return { status: "failed", retcode: 1400, data: null, error: "unexpected action " + payload.action };
      },
    },
  };

  // 常驻运行时：动作调用的出口。模拟里把它当成一个转接器，回包形状与真实一致。
  api.runtime = {
    async get() {
      return { runtimeId: "rt-sim", state: "ready", service: { state: "ready", port: 46311 } };
    },
    async start() {
      return { runtimeId: "rt-sim", state: "ready", service: { state: "ready", port: 46311 } };
    },
    async stop() {},
    async fetch(runtimeId, path, init) {
      if (path !== "/onebot/call") {
        return { json: async () => ({ ok: false, error: "not_found" }) };
      }
      const body = JSON.parse(init?.body ?? "{}");
      const reply = await api.bus.request(body.url ? "app:hanaonebot/call" : "app:hanaonebot/call", {
        method: "call",
        action: body.action,
        params: body.params ?? {},
      });
      return { json: async () => ({ ok: true, status: 200, body: JSON.stringify(reply) }) };
    },
  };

  return api;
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
    {
      name: "HanaAgent-Setup-1.2.3.exe",
      size: 598 * 1024 * 1024,
      sha256: "a".repeat(64),
    },
    {
      name: "HanaAgent-1.2.3-macOS-arm64.zip",
      size: 537 * 1024 * 1024,
      sha256: "b".repeat(64),
    },
    { name: "latest.yml", size: 380, sha256: "c".repeat(64) },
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
    .filter((call) => call.payload.action === "send_message")
    .map((call) => call.payload.params.message?.[0]?.data?.text ?? "");
}

/** 所有合并转发调用。 */
function forwardsOf(sdk) {
  return sdk.calls.filter((call) => call.payload.action === "qq.send_group_forward_msg");
}

/** 一条转发的所有文本节点。 */
function textsOf(call) {
  return (call?.payload?.params?.messages ?? [])
    .map((node) => node.data.content?.[0]?.data?.text)
    .filter((text) => typeof text === "string");
}

/** 摘要卡：带「完整更新日志」链接的那张。 */
function summaryCardOf(sdk) {
  return forwardsOf(sdk).find((call) => textsOf(call).some((text) => text.includes("完整更新日志："))) ?? null;
}

/** 文件卡：节点里有 file 段或附了 SHA256SUMS 的那张。 */
function filesCardOf(sdk) {
  return (
    forwardsOf(sdk).find((call) => {
      const nodes = call.payload?.params?.messages ?? [];
      return (
        nodes.some((node) => node.data.content?.[0]?.type === "file") ||
        textsOf(call).some((text) => text.startsWith("SHA256SUMS"))
      );
    }) ?? null
  );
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

    check("没有退成普通文字", !sdk.calls.some((call) => call.payload.action === "send_message"));
    const forward = sdk.calls.find((call) => call.payload.action === "qq.send_group_forward_msg");
    check("发了一条合并转发", Boolean(forward), "没有 send_group_forward_msg");
    const preview = forward?.payload?.params?.preview ?? {};
    const filesCard = filesCardOf(sdk);
    const filesPreview = filesCard?.payload?.params?.preview ?? {};
    check("卡片标题是版本号", preview.source === "HanaAgent 1.2.3", JSON.stringify(preview));
    check("摘要卡写条数", JSON.stringify(preview.news) === JSON.stringify(["共 3 项更新"]), JSON.stringify(preview.news));
    check(
      "文件卡摘要列文件名与大小",
      JSON.stringify(filesPreview.news) === JSON.stringify(["Setup-1.2.3.exe (598.0 MB)", "macOS-arm64.zip (537.0 MB)"]),
      JSON.stringify(filesPreview.news),
    );
    check("底部是入口文案", preview.summary === "查看更新详情", String(preview.summary));
    const nodes = forward?.payload?.params?.messages ?? [];
    const texts = nodes.map((node) => node.data.content[0].data.text);
    check("节点作者是机器人自己", nodes.every((node) => node.data.uin === 1161722058), JSON.stringify(nodes.map((n) => n.data.uin)));
    check(
      "每个节点的名字都是昵称，不用 name 字段做表述",
      nodes.every((node) => node.data.name === "NeNeko"),
      JSON.stringify(nodes.map((n) => n.data.name)),
    );

    check("没有发布信息条", !texts.some((text) => text.startsWith("发布于")), JSON.stringify(texts));
    check("没有计数条", !texts.some((text) => text.startsWith("这次")), JSON.stringify(texts));
    check("没有分节标题条", !texts.some((text) => /^【(新功能|修复|改进|迁移)/.test(text)), JSON.stringify(texts));

    check("开头是这一版的摘要", texts[0] === "修了三处崩溃，换了新图标。", JSON.stringify(texts[0]));
    check("一条变更一个节点", texts[1] === "[新功能] 草稿保留\n草稿附件跨重启保留。", JSON.stringify(texts[1]));
    check("不带补充说明", !texts.some((text) => text.includes("只有图片的草稿也能恢复")), JSON.stringify(texts));
    check("不标重要", !texts.some((text) => text.includes("[重要]")), JSON.stringify(texts));
    check("第二条接着来", texts[2] === "[新功能] 图片标注\n发送前可以标注图片。", JSON.stringify(texts[2]));
    check("顺序照 digest 来", texts[3] === "[修复] 三处崩溃\n修了三处崩溃。", JSON.stringify(texts[3]));

    const filesTexts = textsOf(filesCard);
    const sumsText = filesTexts.find((text) => text.startsWith("SHA256SUMS")) ?? "";
    check(
      "Assets 按 SHA256SUMS 的格式一条一份",
      sumsText.includes("a".repeat(64) + "  HanaAgent-Setup-1.2.3.exe") &&
        sumsText.includes("b".repeat(64) + "  HanaAgent-1.2.3-macOS-arm64.zip"),
      sumsText,
    );
    check("不写文件大小", !texts.some((text) => /\d+(\.\d+)? ?(MB|GB|KB)/.test(text)), JSON.stringify(texts));
    check("没传的 latest.yml 不出现", !texts.some((text) => text.includes("latest.yml")), JSON.stringify(texts));
    check(
      "摘要卡最后是链接",
      texts[texts.length - 1] === "完整更新日志：\nhttps://github.com/liliMozi/openhanako/releases/tag/v1.2.3",
      JSON.stringify(texts.slice(-2)),
    );
    check("文件卡带 SHA256SUMS", sumsText.startsWith("SHA256SUMS"), sumsText.slice(0, 40));
    check("没有 Assets 标题条", !texts.some((text) => text.startsWith("【Assets")), JSON.stringify(texts));

    const lastUploadJob = sdk.calls.map((call) => call.payload.action).lastIndexOf("hana.get_upload_job");
    const filesCardAt = sdk.calls.findIndex((call) => call === filesCard);
    check("文件卡在上传全部结束之后", filesCardAt > lastUploadJob, filesCardAt + " vs " + lastUploadJob);
    check("推了进度事件", events.some((e) => e.payload.state === "uploading") && events.some((e) => e.payload.state === "done"));
  });

  await scenario("2. 再跑一次：跳过已传的，不再刷屏", async ({ store }) => {
    const sdk = makeSdk();
    const deps = {
      sdk,
      store,
      getSettings: () => settingsWithGroup(),
      ensureLocalFile: async ({ name }) => ({ ok: true, path: "D:/dl/" + name }),
    };
    await createGroupPusher(deps).pushVersion(VERSION, { source: "auto" });

    const before = sdk.calls.length;
    const out = await createGroupPusher(deps).pushVersion(VERSION, { source: "auto" });
    const actions = sdk.calls.slice(before).map((call) => call.payload.action);
    check("没有新上传", out.uploaded.length === 0, JSON.stringify(out.uploaded));
    check("没有发转发也没发文字", !actions.includes("qq.send_group_forward_msg") && !actions.includes("send_message"));
    check("没有重新入队", !actions.includes("hana.upload_group_file"));

    // 手动发一版不是重传：已传的不动，但卡要重发一张。
    const manualBefore = sdk.calls.length;
    const manual = await createGroupPusher(deps).pushVersion(VERSION, { source: "manual", force: true });
    const manualActions = sdk.calls.slice(manualBefore).map((call) => call.payload.action);
    check("手动发不重传已传的", manual.uploaded.length === 0, JSON.stringify(manual.uploaded));
    check("手动发跳过全部文件", manual.results.every((item) => item.skipped), JSON.stringify(manual.results));
    check("手动发重发一张卡", manualActions.includes("qq.send_group_forward_msg"), JSON.stringify(manualActions));
  });

  await scenario("2b. 群文件被删了：库里记着 done 也重传", async ({ store }) => {
    const settings = settingsWithGroup({ suffixes: ["exe"] });
    const first = makeSdk();
    await createGroupPusher({
      sdk: first,
      store,
      getSettings: () => settings,
      ensureLocalFile: async ({ name }) => ({ ok: true, path: "D:/dl/" + name }),
    }).pushVersion(VERSION, { source: "auto" });
    check("库里记成 done", store.getGroupUpload("v1.2.3", "HanaAgent-Setup-1.2.3.exe")?.state === "done");

    // 换一个“群文件已经被清空”的协议端：本地还记着 done，但群里没了。
    const empty = makeSdk();
    const out = await createGroupPusher({
      sdk: empty,
      store,
      getSettings: () => settings,
      ensureLocalFile: async ({ name }) => ({ ok: true, path: "D:/dl/" + name }),
    }).pushVersion(VERSION, { source: "auto" });
    check("看群文件，不盲信记账，重传了", out.uploaded.length === 1, JSON.stringify(out.uploaded));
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
    check("没有发文件卡", !filesCardOf(sdk), "上传被拒就不该有文件卡");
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
          // 入口指路：动作本身已经走 runtime 了
          if (payload.method === "endpoint") {
            return { ok: true, url: "http://127.0.0.1:46311/onebot/v12", token: "sim-token", uin: "1161722058" };
          }
          return { status: "failed", retcode: 1400, data: null, error: "unexpected" };
        },
      },
      runtime: {
        async get() {
          return { runtimeId: "rt-sim", state: "ready", service: { state: "ready", port: 46311 } };
        },
        async start() {
          return { runtimeId: "rt-sim", state: "ready", service: { state: "ready", port: 46311 } };
        },
        async stop() {},
        async fetch(runtimeId, path, init) {
          const body = JSON.parse(init?.body ?? "{}");
          let reply;
          if (body.action === "hana.upload_group_file") {
            reply = { status: "ok", retcode: 0, data: { job_id: "missing", state: "queued", total: 1000 } };
          } else if (body.action === "hana.get_upload_job") {
            reply = { status: "ok", retcode: 0, data: { job_id: "missing", state: "unknown" } };
          } else {
            reply = { status: "failed", retcode: 1400, data: null, error: "unexpected" };
          }
          return { json: async () => ({ ok: true, status: 200, body: JSON.stringify(reply) }) };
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
    check("没有入队", !sdk.calls.some((call) => call.payload.action === "hana.upload_group_file"));
    const row = store.getGroupUpload("v1.2.3", "HanaAgent-Setup-1.2.3.exe");
    check("记成 failed 且带原因", row?.state === "failed" && row?.error === "下载失败", JSON.stringify(row));
  });

  await scenario("8. 转发被拒：退成普通消息", async ({ store }) => {
    const sdk = makeSdk({ failForward: true });
    const pusher = createGroupPusher({
      sdk,
      store,
      getSettings: () => settingsWithGroup({ suffixes: ["exe"] }),
      ensureLocalFile: async ({ name }) => ({ ok: true, path: "D:/dl/" + name }),
    });
    const out = await pusher.pushVersion(VERSION, { source: "auto" });
    check("上传仍然成功", out.uploaded.length === 1, JSON.stringify(out));
    check("退成普通消息", out.announced?.kind === "text", JSON.stringify(out.announced));
    const messages = sentMessages(sdk);
    check("正文逐条发全了", messages.length >= 5, "实际 " + messages.length);
    check("退路里也有 Assets", messages.some((text) => text.includes("HanaAgent-Setup-1.2.3.exe")), JSON.stringify(messages.slice(-3)));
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
    const upload = sdk.calls.find((call) => call.payload.action === "hana.upload_group_file");
    check("入队时带了目录 id", upload?.payload?.params?.folder === "/F1", JSON.stringify(upload?.payload?.params));
    const listCalls = sdk.calls.filter((call) => call.payload.action === "qq.get_group_root_files");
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
    check("没有入队", !sdk.calls.some((call) => call.payload.action === "hana.upload_group_file"));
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
    // GitHub Release 时间（poll 时从 atom 记下）：与 digest 生成时间不同。
    store.setState("release_at:v1.2.3", "2026-11-07T09:15:00.000Z");
    const sdk = makeSdk();
    const pusher = createGroupPusher({
      sdk,
      store,
      getSettings: () => settingsWithGroup({ suffixes: ["exe"] }),
      ensureLocalFile: async ({ name }) => ({ ok: true, path: "D:/dl/" + name }),
    });
    await pusher.pushVersion(VERSION, { source: "auto" });
    const forward = sdk.calls.find((call) => call.payload.action === "qq.send_group_forward_msg");
    const first = forward?.payload?.params?.messages?.[0]?.data?.content?.[0]?.data?.text ?? "";
    check("开头是这一版的摘要", first === "修了三处崩溃，换了新图标。", first);
    const expected = Math.floor(Date.parse("2026-11-07T09:15:00.000Z") / 1000);
    const nodes = forward?.payload?.params?.messages ?? [];
    check(
      "节点时间用这一版的发布时间",
      nodes.length > 0 && nodes.every((node) => node.data.time === expected),
      JSON.stringify(nodes.map((node) => node.data.time)),
    );
    const preview = forward?.payload?.params?.preview ?? {};
    check("卡片标题是版本号", preview.source === "HanaAgent 1.2.3", preview.source);
    check(
      "摘要卡正面写条数与两行时间",
      JSON.stringify(preview.news) ===
        JSON.stringify(["自 v1.2.2 起 3 项更新", "更新于 2026-11-07 16:44", "发布于 2026-11-07 17:15"]),
      JSON.stringify(preview.news),
    );
    const filesPreview = filesCardOf(sdk)?.payload?.params?.preview ?? {};
    check("文件卡摘要列文件名", JSON.stringify(filesPreview.news) === JSON.stringify(["HanaAgent-Setup-1.2.3.exe (598.0 MB)"]), JSON.stringify(filesPreview.news));
    check("底部是入口文案", preview.summary === "查看更新详情", String(preview.summary));
    check(
      "正文第一条不再重复日期",
      !/发布$/.test(nodes[0].data.content[0].data.text),
      JSON.stringify(nodes[0].data.content[0].data.text),
    );
  });

  await scenario("12. 中断的上传扫成失败，才有人能重试", async ({ store }) => {
    const old = Date.now() - 60 * 60 * 1000;
    store.saveGroupUpload({ tag: "v1.2.3", name: "a.exe", groupId: "995019322", state: "uploading", jobId: "j1", sent: 10, total: 100, updatedAt: old });
    store.saveGroupUpload({ tag: "v1.2.3", name: "b.exe", groupId: "995019322", state: "preparing", updatedAt: old });
    store.saveGroupUpload({ tag: "v1.2.3", name: "c.exe", groupId: "995019322", state: "uploading", jobId: "j2", updatedAt: Date.now() });
    const changed = sweepStaleUploads(store);
    check("扫到两条", changed === 2, String(changed));
    const rows = store.listGroupUploadsForTag("v1.2.3");
    const byName = Object.fromEntries(rows.map((row) => [row.name, row]));
    check("旧的 uploading 变 failed", byName["a.exe"]?.state === "failed", JSON.stringify(byName["a.exe"]));
    check("旧的 preparing 变 failed", byName["b.exe"]?.state === "failed", JSON.stringify(byName["b.exe"]));
    check("还在跑的不动", byName["c.exe"]?.state === "uploading");
    check("失败原因说清是中断", /中断/.test(String(byName["a.exe"]?.error)), String(byName["a.exe"]?.error));
  });

  await scenario("13. 同一版只吆喝一次", async ({ store }) => {
    const first = makeSdk();
    const base = {
      store,
      sdk: first,
      ensureLocalFile: async ({ name }) => ({ ok: true, path: "D:/dl/" + name }),
    };
    await createGroupPusher({ ...base, getSettings: () => settingsWithGroup({ suffixes: ["exe"] }) }).pushVersion(VERSION, {
      source: "auto",
    });
    check("第一次发了转发", first.calls.some((call) => call.payload.action === "qq.send_group_forward_msg"));
    check("库里记下已通知", store.getState("group_announced:995019322:v1.2.3", null) === "1");

    // 后来把 zip 也勾上了：补传成功，但不再重发一张卡。
    const second = first;
    const mark = second.calls.length;
    const out = await createGroupPusher({
      ...base,
      sdk: second,
      getSettings: () => settingsWithGroup({ suffixes: ["exe", "zip"] }),
    }).pushVersion(VERSION, { source: "retry" });
    check("补传了 zip", out.uploaded.length === 1 && out.uploaded[0].includes(".zip"), JSON.stringify(out.uploaded));
    check(
      "没有再发转发",
      !second.calls.slice(mark).some((call) => call.payload.action === "qq.send_group_forward_msg"),
      JSON.stringify(second.calls.slice(mark).map((call) => call.payload.action)),
    );

    // 换一个群发布：同一版在新群里也该有那张卡。
    const third = makeSdk();
    await createGroupPusher({
      ...base,
      sdk: third,
      getSettings: () => settingsWithGroup({ id: "1134314543", suffixes: ["exe", "zip"] }),
    }).pushVersion(VERSION, { source: "auto" });
    check("换群会再发一张卡", third.calls.some((call) => call.payload.action === "qq.send_group_forward_msg"));
  });

  await scenario("13b. 传哪些文件看实际下载，不看后缀", async ({ store }) => {
    const sdk = makeSdk();
    const downloaded = new Set(["HanaAgent-Setup-1.2.3.exe"]);
    const out = await createGroupPusher({
      sdk,
      store,
      getSettings: () => settingsWithGroup({ suffixes: ["exe", "zip"] }),
      ensureLocalFile: async ({ name }) => ({ ok: true, path: "D:/dl/" + name }),
      isDownloaded: ({ name }) => downloaded.has(name),
    }).pushVersion(VERSION, { source: "auto" });
    check("只传下载完成的那一份", out.uploaded.length === 1 && out.uploaded[0].endsWith(".exe"), JSON.stringify(out.uploaded));

    // 一份都没下到本地：什么都不传，也不发卡。
    const quietSdk = makeSdk();
    const quiet = await createGroupPusher({
      sdk: quietSdk,
      store,
      getSettings: () => settingsWithGroup({ suffixes: ["exe", "zip"] }),
      ensureLocalFile: async ({ name }) => ({ ok: true, path: "D:/dl/" + name }),
      isDownloaded: () => false,
    }).pushVersion(VERSION, { source: "manual", force: true });
    check("没下载就不传", quiet.skipped === "nothing-downloaded", JSON.stringify(quiet));
    check("没传也就不发卡", !quietSdk.calls.some((call) => call.payload.action === "qq.send_group_forward_msg"));

    // 配了下载清单但还没下完：整批先不发，等下完再发。
    const partialSdk = makeSdk();
    const partial = await createGroupPusher({
      sdk: partialSdk,
      store,
      getSettings: () => ({ ...settingsWithGroup(), autoDownloadSuffixes: ["exe", "zip"] }),
      ensureLocalFile: async ({ name }) => ({ ok: true, path: "D:/dl/" + name }),
      isDownloaded: ({ name }) => name.endsWith(".exe"),
    }).pushVersion(VERSION, { source: "auto" });
    check("下完之前整批不发", partial.skipped === "waiting-download", JSON.stringify(partial));
    check("缺的那份写清楚", Array.isArray(partial.missing) && partial.missing.length === 1, JSON.stringify(partial.missing));
    check("一个文件也没传", !partialSdk.calls.some((call) => call.payload.action === "hana.upload_group_file"));
    check("也没发卡", !partialSdk.calls.some((call) => call.payload.action === "qq.send_group_forward_msg"));
  });

  await scenario("13c. 最后一份补齐时才发卡，补传不重传", async ({ store }) => {
    const EXE = "HanaAgent-Setup-1.2.3.exe";
    const ZIP = "HanaAgent-1.2.3-macOS-arm64.zip";
    // 上一轮只把 exe 传上去了：库里记 done，群里也真的有它。
    const sdk = makeSdk({ filesByFolder: { "": [EXE] } });
    store.saveGroupUpload({ tag: "v1.2.3", name: EXE, groupId: "995019322", state: "done", fileId: "FILE-old" });

    const out = await createGroupPusher({
      sdk,
      store,
      getSettings: () => settingsWithGroup({ suffixes: ["exe", "zip"] }),
      ensureLocalFile: async ({ name }) => ({ ok: true, path: "D:/dl/" + name }),
    }).pushVersion(VERSION, { source: "retry" });

    check("只补了缺的那一份", out.uploaded.length === 1 && out.uploaded[0] === ZIP, JSON.stringify(out.uploaded));
    check("已传的那份没重传", out.results.some((item) => item.skipped === "already-uploaded"), JSON.stringify(out.results));
    const filesCard = filesCardOf(sdk);
    check("补齐时才发文件卡", Boolean(filesCard), "没有文件卡");
    const cardTexts = textsOf(filesCard);
    check("文件卡里列全两份", cardTexts.some((text) => text.includes(EXE)) && cardTexts.some((text) => text.includes(ZIP)), JSON.stringify(cardTexts));

    // 再跑一遍：什么都不缺，也不再发卡。
    const before = sdk.calls.length;
    await createGroupPusher({
      sdk,
      store,
      getSettings: () => settingsWithGroup({ suffixes: ["exe", "zip"] }),
      ensureLocalFile: async ({ name }) => ({ ok: true, path: "D:/dl/" + name }),
    }).pushVersion(VERSION, { source: "retry" });
    check(
      "没东西可传就不再发卡",
      !sdk.calls.slice(before).some((call) => call.payload.action === "qq.send_group_forward_msg"),
      JSON.stringify(sdk.calls.slice(before).map((call) => call.payload.action)),
    );

    // 库里没记录、但群里已经有这份文件（换群、清库、重装之后常见）：也不重传。
    const bare = makeSdk({ filesByFolder: { "": [EXE, ZIP] } });
    const bareOut = await createGroupPusher({
      sdk: bare,
      store,
      getSettings: () => settingsWithGroup({ suffixes: ["exe", "zip"] }),
      ensureLocalFile: async ({ name }) => ({ ok: true, path: "D:/dl/" + name }),
    }).pushVersion({ ...VERSION, tag: "v9.9.9" }, { source: "auto" });
    check(
      "群文件在就不重传（不看本地记账）",
      bareOut.uploaded.length === 0 && bareOut.results.every((item) => item.skipped),
      JSON.stringify(bareOut.results),
    );
    check("这一个还没发过卡，补发一张", bare.calls.some((call) => call.payload.action === "qq.send_group_forward_msg"));
  });

  await scenario("15. 传完了但没人记账：开机对账把三行扶正", async ({ store }) => {
    const STAMP = Date.now() - 5 * 60 * 1000;
    // a：协议端说 done（传完了，进程早就不在了）
    store.saveGroupUpload({ tag: "v1.2.3", name: "a.exe", groupId: "995019322", state: "uploading", jobId: "j1", sent: 400, total: 1000, updatedAt: STAMP });
    // b：协议端已经不认得这个 job 了，但群文件里有同名文件
    store.saveGroupUpload({ tag: "v1.2.3", name: "b.exe", groupId: "995019322", state: "uploading", jobId: "missing", sent: 400, total: 1000, updatedAt: STAMP });
    // c：两样都没有——真的没传成
    store.saveGroupUpload({ tag: "v1.2.3", name: "c.exe", groupId: "995019322", state: "preparing", updatedAt: STAMP });

    const sdk = makeSdk({ plans: { j1: ["done"] }, filesByFolder: { "": ["b.exe"] } });
    const events = [];
    const pusher = createGroupPusher({
      sdk,
      store,
      getSettings: () => settingsWithGroup(),
      ensureLocalFile: async ({ name }) => ({ ok: true, path: "D:/dl/" + name }),
      onEvent: (type, payload) => events.push({ type, payload }),
    });

    const result = await pusher.reconcileInterrupted();
    check("三条都查了", result.checked === 3, JSON.stringify(result));
    check("两条被确认为已传完", result.done === 2, JSON.stringify(result));
    check("一条真的是中断", result.failed === 1, JSON.stringify(result));

    const byName = Object.fromEntries(store.listGroupUploadsForTag("v1.2.3").map((row) => [row.name, row]));
    check("job 说 done 的那行带着 file_id", byName["a.exe"]?.state === "done" && byName["a.exe"]?.fileId === "FILE-j1", JSON.stringify(byName["a.exe"]));
    check("finish 后的 sent/total 用协议端的数", byName["a.exe"]?.sent === 1000 && byName["a.exe"]?.total === 1000, JSON.stringify(byName["a.exe"]));
    check("群文件里有的那行也扶成 done", byName["b.exe"]?.state === "done", JSON.stringify(byName["b.exe"]));
    check("真没传成的那行报中断", byName["c.exe"]?.state === "failed" && /中断/.test(String(byName["c.exe"]?.error)), JSON.stringify(byName["c.exe"]));
  });

  await scenario("16. 重试一份群里已有的文件：假失败回写成 done", async ({ store }) => {
    // 传完之后进程重载，行停在 failed（已被扫过）；此时群里其实已经有这份文件。
    store.saveGroupUpload({ tag: "v1.2.3", name: "a.exe", groupId: "995019322", state: "failed", attempts: 1, error: "上传中断（进程重启或任务丢失），可以重试", updatedAt: Date.now() - 1000 });
    const sdk = makeSdk({ filesByFolder: { "": ["a.exe"] } });
    const pusher = createGroupPusher({
      sdk,
      store,
      getSettings: () => settingsWithGroup({ suffixes: ["exe"] }),
      ensureLocalFile: async ({ name }) => ({ ok: true, path: "D:/dl/" + name }),
    });
    const out = await pusher.pushAsset("v1.2.3", "a.exe");
    check("不重传", out.ok === true && out.skipped === "already-uploaded", JSON.stringify(out));
    check("状态回写成 done", store.getGroupUpload("v1.2.3", "a.exe")?.state === "done", JSON.stringify(store.getGroupUpload("v1.2.3", "a.exe")));
    check("错误原因清掉", store.getGroupUpload("v1.2.3", "a.exe")?.error === null);
    check("没有真的入队", !sdk.calls.some((call) => call.payload.action === "hana.upload_group_file"));
  });

  await scenario("14. 关掉发送更新内容：只传文件", async ({ store }) => {
    const sdk = makeSdk();
    const pusher = createGroupPusher({
      sdk,
      store,
      getSettings: () => settingsWithGroup({ suffixes: ["exe"], announce: false }),
      ensureLocalFile: async ({ name }) => ({ ok: true, path: "D:/dl/" + name }),
    });
    const out = await pusher.pushVersion(VERSION, { source: "auto" });
    check("文件照常传上去", out.uploaded.length === 1, JSON.stringify(out));
    check("没有发转发", !sdk.calls.some((call) => call.payload.action === "qq.send_group_forward_msg"));
    check("也没有退成普通消息", !sdk.calls.some((call) => call.payload.action === "send_message"));
  });

  await scenario("15. 传得上的文件在合并转发里变成文件条目", async ({ store }) => {
    const sdk = makeSdk({ withMd5: true });
    const pusher = createGroupPusher({
      sdk,
      store,
      getSettings: () => settingsWithGroup({ suffixes: ["exe", "zip"] }),
      ensureLocalFile: async ({ name }) => ({ ok: true, path: "D:/dl/" + name }),
    });
    const out = await pusher.pushVersion(VERSION, { source: "auto" });
    check("整体成功", out.ok === true, JSON.stringify(out.failed));
    const forward = filesCardOf(sdk);
    check("发了文件卡", Boolean(forward), "没有文件卡");
    const nodes = forward?.payload?.params?.messages ?? [];
    const fileNodes = nodes.filter((node) => node.data.content?.[0]?.type === "file");
    check("两份文件都成了文件条目", fileNodes.length === 2, JSON.stringify(nodes.map((node) => node.data.content?.[0]?.type)));
    const byName = Object.fromEntries(fileNodes.map((node) => [node.data.content[0].data.name, node.data.content[0].data]));
    check(
      "文件名对上",
      Boolean(byName["HanaAgent-Setup-1.2.3.exe"]) && Boolean(byName["HanaAgent-1.2.3-macOS-arm64.zip"]),
      JSON.stringify(Object.keys(byName)),
    );
    const exe = byName["HanaAgent-Setup-1.2.3.exe"] ?? {};
    check("file_id 来自上传结果", typeof exe.file_id === "string" && exe.file_id.startsWith("FILE-"), String(exe.file_id));
    check("md5 来自上传结果", exe.md5 === "d41d8cd98f00b204e9800998ecf8427e", String(exe.md5));
    check("size 来自资产", exe.size === 598 * 1024 * 1024, String(exe.size));
    const summaryTexts = textsOf(summaryCardOf(sdk));
    check("摘要与变更仍在摘要卡", summaryTexts[0] === "修了三处崩溃，换了新图标。", JSON.stringify(summaryTexts.slice(0, 2)));
  });

  await scenario("16. 跳过（秒传）的文件也从列表补 md5，仍进文件段", async ({ store }) => {
    const EXE = "HanaAgent-Setup-1.2.3.exe";
    const ZIP = "HanaAgent-1.2.3-macOS-arm64.zip";
    const sdk = makeSdk({ filesByFolder: { "": [EXE, ZIP] }, listMd5: true });
    const out = await createGroupPusher({
      sdk,
      store,
      getSettings: () => settingsWithGroup({ suffixes: ["exe", "zip"] }),
      ensureLocalFile: async ({ name }) => ({ ok: true, path: "D:/dl/" + name }),
    }).pushVersion({ ...VERSION, tag: "v9.9.8" }, { source: "auto" });
    check("两份都跳过", out.uploaded.length === 0 && out.results.every((i) => i.skipped === "already-uploaded"), JSON.stringify(out.results));
    check("跳过的也带 md5", out.results.every((i) => typeof i.md5 === "string" && i.md5.length === 32), JSON.stringify(out.results.map((i) => i.md5)));
    const forward = filesCardOf(sdk);
    check("发了文件卡", Boolean(forward), "没有文件卡");
    const nodes = forward?.payload?.params?.messages ?? [];
    const fileNodes = nodes.filter((n) => n.data.content?.[0]?.type === "file");
    check("跳过的两份仍是文件条目", fileNodes.length === 2, JSON.stringify(nodes.map((n) => n.data.content?.[0]?.type)));
    const byName = Object.fromEntries(fileNodes.map((n) => [n.data.content[0].data.name, n.data.content[0].data]));
    check("md5 来自群文件列表", byName[EXE]?.md5 === md5Of(EXE), String(byName[EXE]?.md5));
    check("file_id 来自群文件列表", byName[EXE]?.file_id === "LIST-" + EXE, String(byName[EXE]?.file_id));
  });

  await scenario("17. 单个文件也用类型名（按版本切，不靠公共前缀）", async ({ store }) => {
    const NAME = "HanaAgent-1.6.20-beta-Linux-amd64.deb";
    const sdk = makeSdk();
    await createGroupPusher({
      sdk,
      store,
      getSettings: () => settingsWithGroup({ suffixes: ["deb"] }),
      ensureLocalFile: async ({ name }) => ({ ok: true, path: "D:/dl/" + name }),
    }).pushVersion(
      {
        tag: "v1.6.20-beta",
        version: "1.6.20-beta",
        summary: { zh: "x" },
        assets: [{ name: NAME, size: 372845704, sha256: "a".repeat(64) }],
      },
      { source: "manual", force: true },
    );
    const preview = filesCardOf(sdk)?.payload?.params?.preview ?? {};
    check(
      "单个文件摘要用类型名",
      JSON.stringify(preview.news) === JSON.stringify(["Linux-amd64.deb (355.6 MB)"]),
      JSON.stringify(preview.news),
    );
    check("底部写文件数", preview.summary === "查看 1 个文件", String(preview.summary));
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
