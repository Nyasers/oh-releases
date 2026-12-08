/**
 * scripts/sim-group.mjs — 离线验证“发到群”的编排（不联网、不连 QQ）。
 *
 * 用一个假 sdk 扮演 HanaMilky：上传拆成「入队拿 job_id → 轮询」，群消息按顺序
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
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildFileNodes, createGroupPusher, sweepStaleUploads } from "../src/lib/group-push.js";
import { defaultSettings } from "../src/lib/settings.js";
import { openStore } from "../src/lib/store.js";

/** 群文件列表里给每份文件造一个确定的 md5，用来测“跳过也从列表补 md5”。 */
const md5Of = (name) => createHash("md5").update(String(name)).digest("hex");

/**
 * 本地文件就是真的文件：内容写成文件名本身，所以 md5 就是 md5Of(name)，
 * 文件卡里的 md5 能直接对得上。文件段要求本地能算出 md5。
 */
const FIXTURE_DIR = mkdtempSync(path.join(os.tmpdir(), "oh-releases-fixtures-"));
const ensureLocalFile = async ({ name }) => {
  const target = path.join(FIXTURE_DIR, String(name));
  writeFileSync(target, String(name), "utf8");
  return { ok: true, path: target, size: Buffer.byteLength(String(name)), verified: true };
};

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
 * 假 sdk：扮演 HanaMilky 的服务端。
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
    // 根目录在 Milky 里写成 "/"，模拟里预置数据用空串，两者归一
    const key = String(folder ?? "") === "/" ? "" : String(folder ?? "");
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
  const jobs = new Map();
  let jobSeq = 0;

  /** 协议端：按 Milky 的 api 名作答，回包形状与标准一致 */
  const handle = (apiName, params) => {
    if (apiName === "get_login_info") {
      return { status: "ok", retcode: 0, data: { uin: 1161722058, nickname: "NeNeko" } };
    }
    if (apiName === "get_impl_info") {
      return {
        status: "ok",
        retcode: 0,
        data: { impl_name: "sim", impl_version: "0.1.0", qq_protocol_version: "3.2.26-46494", qq_protocol_type: "linux", milky_version: "1.3" },
      };
    }
    if (apiName === "get_group_list") {
      return {
        status: "ok",
        retcode: 0,
        data: { groups: [{ group_id: 995019322, group_name: "测试群", member_count: 3, max_member_count: 200 }] },
      };
    }
    if (apiName === "get_group_files") {
      const folder = String(params.parent_folder_id ?? "/");
      return {
        status: "ok",
        retcode: 0,
        data: {
          files: [...filesOf(folder)].map((name) => ({ file_name: name, file_id: "LIST-" + name, file_size: 123 })),
          folders,
        },
      };
    }
    if (apiName === "create_group_folder") {
      if (!createFolderOk) return { status: "failed", retcode: -404, data: null, message: "新建目录被拒：154" };
      return { status: "ok", retcode: 0, data: { folder_id: "/NEW" } };
    }
    if (apiName === "upload_group_file") {
      if (startError) return { status: "failed", retcode: -404, data: null, message: startError };
      const name = String(params.file_name ?? "");
      const folder = String(params.parent_folder_id ?? "/");
      const uri = String(params.file_uri ?? "");
      filesOf(folder).add(name || uri.split("/").pop() || "");
      return { status: "ok", retcode: 0, data: { file_id: "FILE-" + (name || uri) } };
    }
    if (apiName === "send_group_message") {
      messageCount += 1;
      if (failMessageAt > 0 && messageCount === failMessageAt) {
        return { status: "failed", retcode: -404, data: null, message: "发送失败：被限流" };
      }
      const segment = Array.isArray(params.message) ? params.message[0] : null;
      if (segment?.type === "forward" && failForward) {
        return { status: "failed", retcode: -404, data: null, message: "转发被拒" };
      }
      return { status: "ok", retcode: 0, data: { message_seq: 700 + messageCount, time: 1700000000 } };
    }
    return { status: "failed", retcode: -404, data: null, message: "unexpected api " + apiName };
  };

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
        // 协议端：Milky 的动作，回包是 {status, retcode, data, message}
        if (payload.method === "call") {
          return handle(payload.api, payload.params ?? {});
        }
        return { ok: false, error: "unknown_method" };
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
      if (path === "/milky/call") {
        const body = JSON.parse(init?.body ?? "{}");
        const apiName = String(body.api ?? "");
        const params = JSON.parse(JSON.stringify(body.params ?? {}));
        calls.push({ api: apiName, params });
        const jobId = "job-" + (++jobSeq);
        jobs.set(jobId, { api: apiName, params });
        return { json: async () => ({ ok: true, jobId }) };
      }
      if (path.startsWith("/milky/job")) {
        const id = new URL(path, "http://127.0.0.1").searchParams.get("id") ?? "";
        // 对账用例直接给 jobId 编一个结局（这些 id 不来自本次进程的 jobs）
        const plan = plans[id];
        if (Array.isArray(plan) && plan.length) {
          const state = plan[0];
          if (state === "done") {
            return {
              json: async () => ({
                ok: true,
                state: "done",
                status: 200,
                body: JSON.stringify({ status: "ok", retcode: 0, data: { file_id: "FILE-" + id } }),
              }),
            };
          }
          if (state === "failed") {
            return {
              json: async () => ({ ok: true, state: "done", status: 200, body: JSON.stringify({ status: "failed", retcode: -404, message: "上传被拒" }) }),
            };
          }
          return { json: async () => ({ ok: true, state: "running", status: 0, body: "" }) };
        }
        const job = jobs.get(id);
        if (!job) return { json: async () => ({ ok: false, error: "job_unknown" }) };
        if (job.api === "upload_group_file" && remainingPollFailures > 0) {
          remainingPollFailures -= 1;
          return { json: async () => ({ ok: false, error: "daemon_unavailable" }) };
        }
        const reply = handle(job.api, job.params);
        return { json: async () => ({ ok: true, state: "done", status: 200, body: JSON.stringify(reply) }) };
      }
      return { json: async () => ({ ok: false, error: "not_found" }) };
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
    .filter((call) => call.api === "send_group_message")
    .map((call) => call.params.message?.[0]?.data?.text ?? "");
}

/** 所有合并转发调用。Milky 的合并转发是 send_group_message 里的 forward 段。 */
function forwardsOf(sdk) {
  return sdk.calls.filter((call) => call.api === "send_group_message" && call.params.message?.[0]?.type === "forward");
}

/** 一条转发里的所有节点。 */
function nodesOf(call) {
  return call?.params?.message?.[0]?.data?.messages ?? [];
}

/** 一条转发的所有文本节点（只取顶层节点的文本段）。 */
function textsOf(call) {
  return nodesOf(call)
    .map((node) => (Array.isArray(node.segments) ? node.segments.find((seg) => seg.type === "text")?.data?.text : null))
    .filter((text) => typeof text === "string");
}

/** 递归收集一条转发里所有文本：文件卡的文字藏在小卡里。 */
function allTextsOf(call) {
  const out = [];
  const walk = (segments) => {
    for (const seg of Array.isArray(segments) ? segments : []) {
      if (seg.type === "text" && typeof seg.data?.text === "string") out.push(seg.data.text);
      if (seg.type === "forward") for (const message of seg.data?.messages ?? []) walk(message.segments);
    }
  };
  for (const node of nodesOf(call)) walk(node.segments);
  return out;
}

/** 摘要卡：带嵌套、但嵌套里没有任何文件的那张。 */
function summaryCardOf(sdk) {
  return (
    forwardsOf(sdk).find((call) => nestedForwardsOf(call).length > 0 && fileSegmentsOf(call).length === 0) ?? null
  );
}

/** 文件卡（汇总卡）：带嵌套、且里面能找到文件段或“已传到群文件”的那张。 */
function filesCardOf(sdk) {
  return (
    forwardsOf(sdk).find(
      (call) =>
        nestedForwardsOf(call).length > 0 &&
        (allTextsOf(call).some((text) => text.includes("已传到群文件")) || fileSegmentsOf(call).length > 0),
    ) ?? null
  );
}

/** 一条转发里递归找到的所有文件段。 */
function fileSegmentsOf(call) {
  const out = [];
  const walk = (segments) => {
    for (const seg of Array.isArray(segments) ? segments : []) {
      if (seg.type === "file") out.push(seg);
      else if (seg.type === "forward") for (const message of seg.data?.messages ?? []) walk(message.segments);
    }
  };
  for (const node of nodesOf(call)) walk(node.segments);
  return out;
}

/** 顶层节点里的嵌套转发段（汇总卡的变更、文件两条总卡）。 */
function nestedForwardsOf(call) {
  return nodesOf(call).flatMap((node) =>
    (Array.isArray(node.segments) ? node.segments : []).filter((seg) => seg.type === "forward"),
  );
}

/** 一张小卡里第 index 条消息的文本段内容。 */
function cardTextOf(seg, index = 0) {
  return seg?.data?.messages?.[index]?.segments?.[0]?.data?.text ?? null;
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
      ensureLocalFile,
      onEvent: (type, payload) => events.push({ type, payload }),
    });
    const out = await pusher.pushVersion(VERSION, { source: "auto" });
    check("整体成功", out.ok === true, JSON.stringify(out.failed));
    check("传上去两份", out.uploaded.length === 2, JSON.stringify(out.uploaded));

    const rows = store.listGroupUploadsForTag("v1.2.3");
    check("库里两行 done", rows.length === 2 && rows.every((row) => row.state === "done"), JSON.stringify(rows));
    check("file_id 落库", rows.every((row) => typeof row.fileId === "string" && row.fileId.startsWith("FILE-")), JSON.stringify(rows));

    check("没有退成普通文字", !sdk.calls.some((call) => call.api === "send_group_message" && call.params.message?.[0]?.type === "text"));
    const forward = sdk.calls.find((call) => (call.api === "send_group_message" && call.params.message?.[0]?.type === "forward"));
    check("发了一条合并转发", Boolean(forward), "没有 send_group_forward_msg");
    const preview = forward?.params?.message?.[0]?.data ?? {};
    const filesCard = filesCardOf(sdk);
    const filesPreview = filesCard?.params?.message?.[0]?.data ?? {};
    check("卡片标题是版本号", preview.title === "HanaAgent 1.2.3", JSON.stringify(preview));
    check("摘要卡写条数", JSON.stringify(preview.preview) === JSON.stringify(["共 3 项更新"]), JSON.stringify(preview.preview));
    check(
      "汇总卡正面写条数与文件数",
      JSON.stringify(filesPreview.preview) === JSON.stringify(["共 3 项更新", "已上传 2 个文件"]),
      JSON.stringify(filesPreview.preview),
    );
    const nodes = forward?.params?.message?.[0]?.data?.messages ?? [];
    const texts = textsOf(forward);
    check("节点作者是机器人自己", nodes.every((node) => node.user_id === 1161722058), JSON.stringify(nodes.map((n) => n.user_id)));
    check(
      "每个节点的名字都是昵称，不用 name 字段做表述",
      nodes.every((node) => node.sender_name === "NeNeko"),
      JSON.stringify(nodes.map((n) => n.sender_name)),
    );

    check("没有发布信息条", !texts.some((text) => text.startsWith("发布于")), JSON.stringify(texts));
    check("没有计数条", !texts.some((text) => text.startsWith("这次")), JSON.stringify(texts));
    check("没有分节标题条", !texts.some((text) => /^【(新功能|修复|改进|迁移)/.test(text)), JSON.stringify(texts));

    check("开头是这一版的摘要", texts[0] === "修了三处崩溃，换了新图标。", JSON.stringify(texts[0]));
    check("摘要卡顶层三条节点", nodes.length === 3, JSON.stringify(nodes.length));
    const summaryNested = nestedForwardsOf(forward);
    check(
      "摘要卡第二条收变更",
      summaryNested.length === 1 && summaryNested[0]?.data?.title === "变更详情",
      JSON.stringify(summaryNested.map((seg) => seg.data.title)),
    );
    const summaryChangeCards = summaryNested[0]?.data?.messages ?? [];
    check("一条变更一张小卡", summaryChangeCards.length === 3, JSON.stringify(summaryChangeCards.length));
    check(
      "顺序跟 digest 来",
      JSON.stringify(summaryChangeCards.map((card) => card.segments?.[0]?.data?.title)) ===
        JSON.stringify(["草稿保留", "图片标注", "三处崩溃"]),
      JSON.stringify(summaryChangeCards.map((card) => card.segments?.[0]?.data?.title)),
    );
    check("不带补充说明", !texts.some((text) => text.includes("只有图片的草稿也能恢复")), JSON.stringify(texts));
    check("不标重要", !texts.some((text) => text.includes("[重要]")), JSON.stringify(texts));

    const filesTexts = textsOf(filesCard);
    const fileSegments = fileSegmentsOf(filesCard);
    check("每份文件一个文件段", fileSegments.length === 2, JSON.stringify(fileSegments));
    check(
      "文件段的 file_id 来自上传结果",
      fileSegments.every((seg) => typeof seg.data.file_id === "string" && seg.data.file_id.startsWith("FILE-")),
      JSON.stringify(fileSegments.map((seg) => seg.data.file_id)),
    );
    check(
      "文件段带名字、大小与本地算出的 md5",
      fileSegments.every((seg) => seg.data.md5 === md5Of(seg.data.name)) &&
        fileSegments.some((seg) => seg.data.size === 598 * 1024 * 1024),
      JSON.stringify(fileSegments.map((seg) => [seg.data.name, seg.data.size, seg.data.md5])),
    );
    check(
      "文件段不走纯文字",
      !filesTexts.some((text) => text.includes("已传到群文件")),
      JSON.stringify(filesTexts),
    );
    check("不写文件大小", !texts.some((text) => /\d+(\.\d+)? ?(MB|GB|KB)/.test(text)), JSON.stringify(texts));
    check("没传的 latest.yml 不出现", !texts.some((text) => text.includes("latest.yml")), JSON.stringify(texts));
    check(
      "摘要卡最后是链接",
      texts[texts.length - 1] === "https://github.com/liliMozi/openhanako/releases/tag/v1.2.3",
      JSON.stringify(texts.slice(-2)),
    );

    // 顶层固定四条：摘要、变更、文件、链接。变更细则全收在第二条里。
    const cardNodes = nodesOf(filesCard);
    check("汇总卡顶层四条节点", cardNodes.length === 4, JSON.stringify(cardNodes.length));
    check(
      "第一条是摘要",
      String(cardNodes[0]?.segments?.[0]?.data?.text ?? "").startsWith("修了三处崩溃，换了新图标。"),
      String(cardNodes[0]?.segments?.[0]?.data?.text ?? "").slice(0, 40),
    );
    check(
      "第四条是链接",
      String(cardNodes[3]?.segments?.[0]?.data?.text ?? "").startsWith("https://github.com/"),
      String(cardNodes[3]?.segments?.[0]?.data?.text ?? "").slice(0, 40),
    );
    const nested = nestedForwardsOf(filesCard);
    check("第二条收变更、第三条收文件", nested.length === 2, JSON.stringify(nested.length));
    check("第二条是变更详情卡", nested[0]?.data?.title === "变更详情", String(nested[0]?.data?.title));
    check("第三条是文件列表卡", nested[1]?.data?.title === "文件列表", String(nested[1]?.data?.title));
    check(
      "变更详情预览与摘要卡一致",
      JSON.stringify(nested[0]?.data?.preview ?? null) === JSON.stringify(["共 3 项更新"]),
      JSON.stringify(nested[0]?.data?.preview),
    );
    check(
      "文件列表预览是短名与大小",
      JSON.stringify(nested[1]?.data?.preview ?? null) ===
        JSON.stringify(["HanaAgent-Setup-1.2.3.exe (598.0 MB)", "macOS-arm64.zip (537.0 MB)"]),
      JSON.stringify(nested[1]?.data?.preview),
    );

    const changeCards = nested[0]?.data?.messages ?? [];
    check("变更整组收起，每条一张小卡", changeCards.length === 3, JSON.stringify(changeCards.length));
    const firstCard = changeCards[0]?.segments?.[0]?.data ?? {};
    check(
      "小卡卡面是标题与标签",
      firstCard.title === "草稿保留" && JSON.stringify(firstCard.preview) === JSON.stringify(["新功能 (重要)"]),
      JSON.stringify([firstCard.title, firstCard.preview]),
    );
    check(
      "有补充说明就连同正文一起列",
      (firstCard.messages ?? []).length === 3 &&
        String(firstCard.messages[2]?.segments?.[0]?.data?.text ?? "").startsWith("· "),
      JSON.stringify((firstCard.messages ?? []).map((msg) => String(msg.segments?.[0]?.data?.text ?? "").slice(0, 16))),
    );
    check(
      "小卡展开才有描述",
      firstCard.messages?.[0]?.segments?.[0]?.data?.text === "草稿保留" &&
        firstCard.messages?.[1]?.segments?.[0]?.data?.text === "草稿附件跨重启保留。",
      JSON.stringify((firstCard.messages ?? []).map((msg) => msg.segments?.[0]?.data?.text)),
    );
    check(
      "小卡作者也是机器人自己",
      changeCards.every((card) => card.user_id === 1161722058),
      JSON.stringify(changeCards.map((card) => card.user_id)),
    );

    const fileCards = nested[1]?.data?.messages ?? [];
    check("文件整组收起，每份一张小卡", fileCards.length === 2, JSON.stringify(fileCards.length));
    const firstFileCard = fileCards[0]?.segments?.[0]?.data ?? {};
    check(
      "文件小卡标题用短名、预览三行",
      firstFileCard.title === "HanaAgent-Setup-1.2.3.exe" &&
        JSON.stringify(firstFileCard.preview) ===
          JSON.stringify(["HanaAgent-Setup-1.2.3.exe", "sha256 " + "a".repeat(64), "598.0 MB"]),
      JSON.stringify([firstFileCard.title, firstFileCard.preview]),
    );
    check(
      "文件小卡里三条：文件名、hash、文件卡",
      (firstFileCard.messages ?? []).length === 3 &&
        firstFileCard.messages[0]?.segments?.[0]?.data?.text === "HanaAgent-Setup-1.2.3.exe" &&
        String(firstFileCard.messages[1]?.segments?.[0]?.data?.text ?? "").startsWith("sha256 ") &&
        firstFileCard.messages[2]?.segments?.[0]?.type === "file",
      JSON.stringify((firstFileCard.messages ?? []).map((msg) => msg.segments?.[0]?.type)),
    );
    check(
      "版本号后面的那段切出来当标题",
      fileCards[1]?.segments?.[0]?.data?.title === "macOS-arm64.zip",
      String(fileCards[1]?.segments?.[0]?.data?.title),
    );
    check(
      "层三不再嵌套",
      changeCards
        .concat(fileCards)
        .flatMap((card) => card.segments?.[0]?.data?.messages ?? [])
        .every((msg) => (msg.segments ?? []).every((seg) => seg.type !== "forward")),
      JSON.stringify(changeCards.concat(fileCards).map((card) => card.segments?.[0]?.data?.messages?.length)),
    );
    check(
      "每份文件小卡都带 sha256 行",
      fileCards.every((card) =>
        (card.segments?.[0]?.data?.messages ?? []).some((msg) =>
          String(msg.segments?.[0]?.data?.text ?? "").startsWith("sha256 "),
        ),
      ),
      JSON.stringify(fileCards.map((card) => (card.segments?.[0]?.data?.messages ?? []).length)),
    );
    check("没有 Assets 标题条", !texts.some((text) => text.startsWith("【Assets")), JSON.stringify(texts));

    const lastUploadJob = sdk.calls.map((call) => call.api).lastIndexOf("hana.get_upload_job");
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
      ensureLocalFile,
    };
    await createGroupPusher(deps).pushVersion(VERSION, { source: "auto" });

    const before = sdk.calls.length;
    const out = await createGroupPusher(deps).pushVersion(VERSION, { source: "auto" });
    const actions = sdk.calls.slice(before).map((call) => call.api);
    check("没有新上传", out.uploaded.length === 0, JSON.stringify(out.uploaded));
    check("没有发转发也没发文字", !actions.includes("send_group_message") && !actions.includes("send_group_message"));
    check("没有重新入队", !actions.includes("upload_group_file"));

    // 手动发一版不是重传：已传的不动，但卡要重发一张。
    const manualBefore = sdk.calls.length;
    const manual = await createGroupPusher(deps).pushVersion(VERSION, { source: "manual", force: true });
    const manualActions = sdk.calls.slice(manualBefore).map((call) => call.api);
    check("手动发不重传已传的", manual.uploaded.length === 0, JSON.stringify(manual.uploaded));
    check("手动发跳过全部文件", manual.results.every((item) => item.skipped), JSON.stringify(manual.results));
    check("手动发重发一张卡", manualActions.includes("send_group_message"), JSON.stringify(manualActions));
  });

  await scenario("2b. 群文件被删了：库里记着 done 也重传", async ({ store }) => {
    const settings = settingsWithGroup({ suffixes: ["exe"] });
    const first = makeSdk();
    await createGroupPusher({
      sdk: first,
      store,
      getSettings: () => settings,
      ensureLocalFile,
    }).pushVersion(VERSION, { source: "auto" });
    check("库里记成 done", store.getGroupUpload("v1.2.3", "HanaAgent-Setup-1.2.3.exe")?.state === "done");

    // 换一个“群文件已经被清空”的协议端：本地还记着 done，但群里没了。
    const empty = makeSdk();
    const out = await createGroupPusher({
      sdk: empty,
      store,
      getSettings: () => settings,
      ensureLocalFile,
    }).pushVersion(VERSION, { source: "auto" });
    check("看群文件，不盲信记账，重传了", out.uploaded.length === 1, JSON.stringify(out.uploaded));
  });

  await scenario("3. 入队就被拒（QQ 掉线）", async ({ store }) => {
    const sdk = makeSdk({ startError: "not connected" });
    const pusher = createGroupPusher({
      sdk,
      store,
      getSettings: () => settingsWithGroup(),
      ensureLocalFile,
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
      ensureLocalFile,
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
          if (path === "/milky/call") {
            return { json: async () => ({ ok: true, jobId: "missing" }) };
          }
          if (path.startsWith("/milky/job")) {
            // 服务重启后已经不认得这个任务
            return { json: async () => ({ ok: false, error: "job_unknown" }) };
          }
          return { json: async () => ({ ok: false, error: "not_found" }) };
        },
      },
    };
    const pusher = createGroupPusher({
      sdk,
      store,
      getSettings: () => settingsWithGroup({ suffixes: ["exe"] }),
      ensureLocalFile,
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
    check("没有入队", !sdk.calls.some((call) => call.api === "upload_group_file"));
    const row = store.getGroupUpload("v1.2.3", "HanaAgent-Setup-1.2.3.exe");
    check("记成 failed 且带原因", row?.state === "failed" && row?.error === "下载失败", JSON.stringify(row));
  });

  await scenario("8. 转发被拒：退成普通消息", async ({ store }) => {
    const sdk = makeSdk({ failForward: true });
    const pusher = createGroupPusher({
      sdk,
      store,
      getSettings: () => settingsWithGroup({ suffixes: ["exe"] }),
      ensureLocalFile,
    });
    const out = await pusher.pushVersion(VERSION, { source: "auto" });
    check("上传仍然成功", out.uploaded.length === 1, JSON.stringify(out));
    check("退成普通消息", out.announced?.kind === "text", JSON.stringify(out.announced));
    const messages = sentMessages(sdk);
    check("正文逐条发全了", messages.length >= 5, "实际 " + messages.length);
    check("退路里也有 Assets", messages.some((text) => text.includes("HanaAgent-Setup-1.2.3.exe")), JSON.stringify(messages.slice(-3)));
  });

  await scenario("9. 指定的群文件夹：先换成 id 再传", async ({ store }) => {
    const sdk = makeSdk({ folders: [{ folder_id: "/F1", folder_name: "HanaAgent安装包" }] });
    const pusher = createGroupPusher({
      sdk,
      store,
      getSettings: () => settingsWithGroup({ suffixes: ["exe"], folder: "HanaAgent安装包" }),
      ensureLocalFile,
    });
    const out = await pusher.pushVersion(VERSION, { source: "auto" });
    check("上传成功", out.uploaded.length === 1, JSON.stringify(out));
    const upload = sdk.calls.find((call) => call.api === "upload_group_file");
    check("入队时带了目录 id", upload?.params?.parent_folder_id === "/F1", JSON.stringify(upload?.params));
    const listCalls = sdk.calls.filter((call) => call.api === "get_group_files" && String(call.params.parent_folder_id ?? "/") === "/");
    check("只列一次根目录", listCalls.length === 1, listCalls.length + " " + JSON.stringify(listCalls.map((call) => call.params)));
  });

  await scenario("10. 文件夹不存在且建不出来：报清楚，不改传根目录", async ({ store }) => {
    const sdk = makeSdk({ folders: [] });
    const pusher = createGroupPusher({
      sdk,
      store,
      getSettings: () => settingsWithGroup({ suffixes: ["exe"], folder: "不存在的文件夹" }),
      ensureLocalFile,
    });
    const out = await pusher.pushVersion(VERSION, { source: "auto" });
    check("整体失败", out.ok === false);
    check("没有入队", !sdk.calls.some((call) => call.api === "upload_group_file"));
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
      ensureLocalFile,
    });
    await pusher.pushVersion(VERSION, { source: "auto" });
    const forward = sdk.calls.find((call) => (call.api === "send_group_message" && call.params.message?.[0]?.type === "forward"));
    const first = forward?.params?.message?.[0]?.data?.messages?.[0]?.segments?.[0]?.data?.text ?? "";
    check("开头是这一版的摘要", first === "修了三处崩溃，换了新图标。", first);
    const expected = Math.floor(Date.parse("2026-11-07T09:15:00.000Z") / 1000);
    const nodes = forward?.params?.message?.[0]?.data?.messages ?? [];
    check(
      "节点时间用这一版的发布时间",
      nodes.length > 0 && nodes.every((node) => node.time === expected),
      JSON.stringify(nodes.map((node) => node.time)),
    );
    const preview = forward?.params?.message?.[0]?.data ?? {};
    check("卡片标题是版本号", preview.title === "HanaAgent 1.2.3", preview.source);
    check(
      "摘要卡正面写条数与两行时间",
      JSON.stringify(preview.preview) ===
        JSON.stringify(["自 v1.2.2 起 3 项更新", "更新于 2026-11-07 16:44", "发布于 2026-11-07 17:15"]),
      JSON.stringify(preview.preview),
    );
    const filesPreview = filesCardOf(sdk)?.params?.message?.[0]?.data ?? {};
    check(
      "汇总卡正面与摘要卡对齐，末尾加一行文件数",
      JSON.stringify(filesPreview.preview) ===
        JSON.stringify(["自 v1.2.2 起 3 项更新", "更新于 2026-11-07 16:44", "发布于 2026-11-07 17:15", "已上传 1 个文件"]),
      JSON.stringify(filesPreview.preview),
    );
    check("底部不再自己写", preview.summary === undefined, String(preview.summary));
    check(
      "正文第一条不再重复日期",
      !/发布$/.test(nodes[0].segments[0].data.text),
      JSON.stringify(nodes[0].segments[0].data.text),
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
      ensureLocalFile,
    };
    await createGroupPusher({ ...base, getSettings: () => settingsWithGroup({ suffixes: ["exe"] }) }).pushVersion(VERSION, {
      source: "auto",
    });
    check("第一次发了转发", first.calls.some((call) => (call.api === "send_group_message" && call.params.message?.[0]?.type === "forward")));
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
      !second.calls.slice(mark).some((call) => (call.api === "send_group_message" && call.params.message?.[0]?.type === "forward")),
      JSON.stringify(second.calls.slice(mark).map((call) => call.api)),
    );

    // 换一个群发布：同一版在新群里也该有那张卡。
    const third = makeSdk();
    await createGroupPusher({
      ...base,
      sdk: third,
      getSettings: () => settingsWithGroup({ id: "1134314543", suffixes: ["exe", "zip"] }),
    }).pushVersion(VERSION, { source: "auto" });
    check("换群会再发一张卡", third.calls.some((call) => (call.api === "send_group_message" && call.params.message?.[0]?.type === "forward")));
  });

  await scenario("13b. 落地一份就传一份，不等整批", async ({ store }) => {
    // 清单里两份，只有 exe 落得了地：那份先传，另一份记失败，整版不齐就不发卡。
    const partialSdk = makeSdk();
    const partial = await createGroupPusher({
      sdk: partialSdk,
      store,
      getSettings: () => ({ ...settingsWithGroup(), autoDownloadSuffixes: ["exe", "zip"] }),
      ensureLocalFile: (args) =>
        String(args.name).endsWith(".exe") ? ensureLocalFile(args) : { ok: false, message: "还没下完" },
    }).pushVersion(VERSION, { source: "auto" });
    check(
      "落地的那份先传",
      partial.uploaded.length === 1 && partial.uploaded[0].endsWith(".exe"),
      JSON.stringify(partial.uploaded),
    );
    check(
      "没落地的那份记成失败",
      partial.failed.length === 1 && partial.failed[0].name.endsWith(".zip"),
      JSON.stringify(partial.failed),
    );
    check("整版不齐就不发文件卡", !filesCardOf(partialSdk));

    // 两份都落不了地：什么都不传，也不发卡。
    const quietSdk = makeSdk();
    const quiet = await createGroupPusher({
      sdk: quietSdk,
      store,
      getSettings: () => settingsWithGroup({ suffixes: ["exe", "zip"] }),
      ensureLocalFile: async () => ({ ok: false, message: "还没下完" }),
    }).pushVersion(VERSION, { source: "manual", force: true });
    check("没本地文件就不传", quiet.uploaded.length === 0 && quiet.ok === false, JSON.stringify(quiet));
    check("也没发文件卡", !filesCardOf(quietSdk));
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
      ensureLocalFile,
    }).pushVersion(VERSION, { source: "retry" });

    check("只补了缺的那一份", out.uploaded.length === 1 && out.uploaded[0] === ZIP, JSON.stringify(out.uploaded));
    check("已传的那份没重传", out.results.some((item) => item.skipped === "already-uploaded"), JSON.stringify(out.results));
    const filesCard = filesCardOf(sdk);
    check("补齐时才发文件卡", Boolean(filesCard), "没有文件卡");
    const cardTexts = textsOf(filesCard);
    const cardNames = fileSegmentsOf(filesCard).map((seg) => seg.data.name);
    check("文件卡里列全两份", cardNames.includes(EXE) && cardNames.includes(ZIP), JSON.stringify(cardNames));

    // 再跑一遍：什么都不缺，也不再发卡。
    const before = sdk.calls.length;
    await createGroupPusher({
      sdk,
      store,
      getSettings: () => settingsWithGroup({ suffixes: ["exe", "zip"] }),
      ensureLocalFile,
    }).pushVersion(VERSION, { source: "retry" });
    check(
      "没东西可传就不再发卡",
      !sdk.calls.slice(before).some((call) => (call.api === "send_group_message" && call.params.message?.[0]?.type === "forward")),
      JSON.stringify(sdk.calls.slice(before).map((call) => call.api)),
    );

    // 库里没记录、但群里已经有这份文件（换群、清库、重装之后常见）：也不重传。
    const bare = makeSdk({ filesByFolder: { "": [EXE, ZIP] } });
    const bareOut = await createGroupPusher({
      sdk: bare,
      store,
      getSettings: () => settingsWithGroup({ suffixes: ["exe", "zip"] }),
      ensureLocalFile,
    }).pushVersion({ ...VERSION, tag: "v9.9.9" }, { source: "auto" });
    check(
      "群文件在就不重传（不看本地记账）",
      bareOut.uploaded.length === 0 && bareOut.results.every((item) => item.skipped),
      JSON.stringify(bareOut.results),
    );
    check("这一个还没发过卡，补发一张", bare.calls.some((call) => (call.api === "send_group_message" && call.params.message?.[0]?.type === "forward")));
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
      ensureLocalFile,
      onEvent: (type, payload) => events.push({ type, payload }),
    });

    const result = await pusher.reconcileInterrupted();
    check("三条都查了", result.checked === 3, JSON.stringify(result));
    check("两条被确认为已传完", result.done === 2, JSON.stringify(result));
    check("一条真的是中断", result.failed === 1, JSON.stringify(result));

    const byName = Object.fromEntries(store.listGroupUploadsForTag("v1.2.3").map((row) => [row.name, row]));
    check("job 说 done 的那行带着 file_id", byName["a.exe"]?.state === "done" && byName["a.exe"]?.fileId === "FILE-j1", JSON.stringify(byName["a.exe"]));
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
      ensureLocalFile,
    });
    const out = await pusher.pushAsset("v1.2.3", "a.exe");
    check("不重传", out.ok === true && out.skipped === "already-uploaded", JSON.stringify(out));
    check("状态回写成 done", store.getGroupUpload("v1.2.3", "a.exe")?.state === "done", JSON.stringify(store.getGroupUpload("v1.2.3", "a.exe")));
    check("错误原因清掉", store.getGroupUpload("v1.2.3", "a.exe")?.error === null);
    check("没有真的入队", !sdk.calls.some((call) => call.api === "upload_group_file"));
  });

  await scenario("14. 关掉发送更新内容：只传文件", async ({ store }) => {
    const sdk = makeSdk();
    const pusher = createGroupPusher({
      sdk,
      store,
      getSettings: () => settingsWithGroup({ suffixes: ["exe"], announce: false }),
      ensureLocalFile,
    });
    const out = await pusher.pushVersion(VERSION, { source: "auto" });
    check("文件照常传上去", out.uploaded.length === 1, JSON.stringify(out));
    check("没有发转发", !sdk.calls.some((call) => (call.api === "send_group_message" && call.params.message?.[0]?.type === "forward")));
    check("也没有退成普通消息", !sdk.calls.some((call) => call.api === "send_group_message"));
  });

  await scenario("15. 合并转发里的文件卡是文件段", async ({ store }) => {
    const sdk = makeSdk();
    const pusher = createGroupPusher({
      sdk,
      store,
      getSettings: () => settingsWithGroup({ suffixes: ["exe", "zip"] }),
      ensureLocalFile,
    });
    const out = await pusher.pushVersion(VERSION, { source: "auto" });
    check("整体成功", out.ok === true, JSON.stringify(out.failed));
    const forward = filesCardOf(sdk);
    check("发了文件卡", Boolean(forward), "没有文件卡");
    const segments = fileSegmentsOf(forward);
    const names = segments.map((seg) => seg.data.name);
    check("两份文件各一个文件段", segments.length === 2, JSON.stringify(segments));
    check(
      "文件名对上",
      names.includes("HanaAgent-Setup-1.2.3.exe") && names.includes("HanaAgent-1.2.3-macOS-arm64.zip"),
      JSON.stringify(names),
    );
    check(
      "带大小与 md5",
      segments.some((seg) => seg.data.size === 598 * 1024 * 1024) &&
        segments.every((seg) => /^[0-9a-f]{32}$/.test(String(seg.data.md5))),
      JSON.stringify(segments.map((seg) => [seg.data.size, seg.data.md5])),
    );
    const summaryTexts = textsOf(summaryCardOf(sdk));
    check("摘要与变更仍在摘要卡", summaryTexts[0] === "修了三处崩溃，换了新图标。", JSON.stringify(summaryTexts.slice(0, 2)));
  });

  await scenario("16. 群里已有的文件直接跳过，不再上传", async ({ store }) => {
    const EXE = "HanaAgent-Setup-1.2.3.exe";
    const ZIP = "HanaAgent-1.2.3-macOS-arm64.zip";
    const sdk = makeSdk({ filesByFolder: { "": [EXE, ZIP] } });
    const out = await createGroupPusher({
      sdk,
      store,
      getSettings: () => settingsWithGroup({ suffixes: ["exe", "zip"] }),
      ensureLocalFile,
    }).pushVersion({ ...VERSION, tag: "v9.9.8" }, { source: "auto" });
    check("两份都跳过", out.uploaded.length === 0 && out.results.every((i) => i.skipped === "already-uploaded"), JSON.stringify(out.results));
    const forward = filesCardOf(sdk);
    check("发了文件卡", Boolean(forward), "没有文件卡");
    const segments = fileSegmentsOf(forward);
    check("跳过的两份仍出现在卡里", segments.length === 2, JSON.stringify(segments));
    check(
      "跳过的两份也从列表拿 file_id，md5 本地算",
      segments.every((seg) => seg.data.file_id === "LIST-" + seg.data.name) &&
        segments.every((seg) => seg.data.md5 === md5Of(seg.data.name)),
      JSON.stringify(segments.map((seg) => [seg.data.file_id, seg.data.md5])),
    );
  });

  await scenario("17. 汇总卡正面只写数量，不列文件名", async ({ store }) => {
    const NAME = "HanaAgent-1.6.20-beta-Linux-amd64.deb";
    const sdk = makeSdk();
    await createGroupPusher({
      sdk,
      store,
      getSettings: () => settingsWithGroup({ suffixes: ["deb"] }),
      ensureLocalFile,
    }).pushVersion(
      {
        tag: "v1.6.20-beta",
        version: "1.6.20-beta",
        summary: { zh: "x" },
        assets: [{ name: NAME, size: 372845704, sha256: "a".repeat(64) }],
      },
      { source: "manual", force: true },
    );
    const preview = filesCardOf(sdk)?.params?.message?.[0]?.data ?? {};
    check(
      "单个文件也只写数量",
      JSON.stringify(preview.preview) === JSON.stringify(["已上传 1 个文件"]),
      JSON.stringify(preview.preview),
    );
    check("底部不再自己写", preview.summary === undefined, String(preview.summary));
  });

  await scenario("18. 汇总卡三条节点，嵌套发不出去时退成正文", async () => {
    const nodes = buildFileNodes({
      publishedAt: "2026-11-07T09:15:00.000Z",
      files: [{ name: "a.exe", size: 1024, file_id: "FILE-a", md5: "d".repeat(32), sha256: "e".repeat(64) }],
      senderName: "NeNeko",
      senderUin: 1161722058,
      summary: "修了三处崩溃。",
      items: [{ kind: "fix", title: { zh: "崩溃" }, summary: { zh: "启动不再闪退。" }, importance: "high" }],
      tag: "v1.2.3",
    });
    check("固定四条节点", nodes.length === 4, JSON.stringify(nodes.map((node) => (node.text ?? "forward").slice(0, 10))));
    check(
      "第一条只是摘要",
      nodes[0]?.text === "修了三处崩溃。",
      String(nodes[0]?.text ?? "").slice(0, 40),
    );
    check(
      "第二条退成文字时带描述",
      String(nodes[1]?.text ?? "").includes("[修复] 崩溃") && String(nodes[1]?.text ?? "").includes("启动不再闪退。"),
      String(nodes[1]?.text ?? ""),
    );
    check(
      "第三条退成文字时是 SHA256SUMS",
      String(nodes[2]?.text ?? "").startsWith("SHA256SUMS") && String(nodes[2]?.text ?? "").includes("e".repeat(64) + "  a.exe"),
      String(nodes[2]?.text ?? "").slice(0, 60),
    );
    check(
      "第四条是链接",
      String(nodes[3]?.text ?? "").startsWith("https://github.com/") && String(nodes[3]?.text ?? "").includes("/releases/tag/v1.2.3"),
      String(nodes[3]?.text ?? "").slice(0, 60),
    );
    const changeCard = nodes[1]?.segments?.[0]?.data?.messages?.[0] ?? {};
    const cardPayload = changeCard?.segments?.[0]?.data ?? {};
    check(
      "变更小卡卡面带重要",
      JSON.stringify(cardPayload.preview) === JSON.stringify(["修复 (重要)"]),
      JSON.stringify(cardPayload.preview),
    );
    check(
      "变更小卡展开是标题与描述",
      (cardPayload.messages ?? []).map((msg) => msg.segments?.[0]?.data?.text).join(" | ") === "崩溃 | 启动不再闪退。",
      JSON.stringify((cardPayload.messages ?? []).map((msg) => msg.segments?.[0]?.data?.text)),
    );
  });

  console.log("");
  rmSync(FIXTURE_DIR, { recursive: true, force: true });
  const failed = results.filter((item) => !item.ok);
  console.log(failed.length === 0 ? "全部通过（" + results.length + " 项）" : failed.length + " 项失败");
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
