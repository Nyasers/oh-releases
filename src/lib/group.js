/**
 * src/lib/group.js — 与协议端打交道的那一层。
 *
 * 传输走 Milky：动作是 `POST <url>/api/<api>`，参数直接当 JSON body 发，带 x-hana-milky-session。
 * 服务 `app:hana-milky/call` 只用来问一次入口（`method: "endpoint"`），
 * 不再经它搬动作。
 *
 * 为什么动作要经身体：协议端动作是出站请求，而 App 主进程（壳）的出站受宿主
 * 白名单约束；「身体」跑在 local-machine 里，能直接连协议端。上传这类长任务不能
 * 同步等（壳到身体那一跳只有 30 秒），所以那边先收下、返回 jobId，这里按 jobId
 * 问结果。
 *
 * 失败一律翻成 `{ ok:false, code, message }`，不把异常抛给上层：
 * "没装 HanaMilky"、"没授权"、"QQ 没登录"、"群里没权限" 这几种要分开说，
 * 页面上才好给对应的下一步。
 */
import fs from "node:fs";

/**
 * 协议端动作的出口。
 *
 * 动作本身由「身体」进程代发：它跑在 local-machine 里，建得了出站连接，也没有
 * 30 秒上限。这里只按 sdk.runtime.fetch 的形状把请求交出去并拿回任务号。
 */
async function forwardMilky(sdk, { url, token, api, params, timeoutMs, size }) {
  const response = await sdk.runtime.fetch("self", "/milky/call", {
    method: "POST",
    body: JSON.stringify({ url, token, api, params, timeoutMs, size }),
    timeoutMs: 25000,
  });
  const envelope = await response.json();
  if (!envelope?.ok) {
    throw new Error(String(envelope?.message ?? envelope?.error ?? "转发失败"));
  }
  return { jobId: String(envelope.jobId ?? "") };
}

/** 问一次转发任务：state 是 running / done / failed。 */
async function queryMilky(sdk, jobId) {
  const response = await sdk.runtime.fetch(
    "self",
    `/milky/job?id=${encodeURIComponent(jobId)}`,
    { method: "GET", timeoutMs: 25000 },
  );
  const job = await response.json();
  if (!job?.ok) {
    return { ok: false, state: "unknown", error: String(job?.error ?? "任务不在了") };
  }
  return {
    ok: true,
    state: String(job.state ?? "unknown"),
    status: Number(job.status) || 0,
    body: String(job.body ?? ""),
    error: job.error ? String(job.error) : null,
    size: Number(job.size) || null,
    percent: typeof job.percent === "number" ? job.percent : null,
    total: Number(job.total) || null,
    startedAt: Number(job.startedAt) || null,
  };
}

/** 只用来拿入口；真正的动作不走它。 */
export const SERVICE = "app:hana-milky/call";

/**
 * 这一层用到的 Milky 动作名。
 * 标准名，不再有前缀：换实现时对不上的就是真的不支持。
 */
export const ACTIONS = {
  loginInfo: "get_login_info",
  groupList: "get_group_list",
  groupFiles: "get_group_files",
  createFolder: "create_group_folder",
  uploadFile: "upload_group_file",
  sendMessage: "send_group_message",
};

/**
 * 调一次服务。
 *
 * `sdk.bus.request` 在几种情况下会直接拒绝：提供方没装、没声明 allowCrossApp、
 * 调用方没有 app/services.call 授权、请求超时。它们都落到这里，翻成
 * SERVICE_UNAVAILABLE / REQUEST_TIMEOUT 这类码。
 */
async function request(sdk, payload, timeoutMs) {
  try {
    return await sdk.bus.request(SERVICE, payload, { timeout: timeoutMs });
  } catch (error) {
    const message = error && typeof error.message === "string" ? error.message : String(error);
    const code = /timed? ?out|timeout/i.test(message) ? "REQUEST_TIMEOUT" : "SERVICE_UNAVAILABLE";
    return { __busError: true, code, message };
  }
}

/**
 * 拆开协议端的回应。
 *
 * 服务层原样透传协议端的 `{ status, retcode, data }`；协议端自己出错时回到
 * `{ ok:false, error:"daemon_unavailable" }`。两种都要认。
 */
function unwrap(reply) {
  if (!reply || typeof reply !== "object") {
    return { ok: false, code: "BAD_REPLY", message: "HanaMilky 返回了非对象结果" };
  }
  if (reply.__busError) {
    return { ok: false, code: reply.code, message: reply.message };
  }
  if (reply.ok === false) {
    return {
      ok: false,
      code: reply.error === "daemon_unavailable" ? "PROTOCOL_UNAVAILABLE" : String(reply.error ?? "SERVICE_FAILED"),
      message: String(reply.message ?? reply.error ?? "HanaMilky 调用失败"),
    };
  }
  if (reply.status === "ok") {
    return { ok: true, data: reply.data ?? null };
  }
  if (reply.status === "failed") {
    const retcode = Number(reply.retcode) || 0;
    // -403 是 Milky 的「未登录」，和传输失败分开讲，页面才知道要提示去扫码
    const notConnected = retcode === -403;
    return {
      ok: false,
      code: notConnected ? "NOT_CONNECTED" : "ACTION_FAILED",
      retcode,
      message: String(reply.message ?? reply.error ?? "动作执行失败"),
    };
  }
  return { ok: false, code: "BAD_REPLY", message: "认不出的回应：" + JSON.stringify(reply).slice(0, 200) };
}

/** 入口缓存：url 与 JWT。换端口或重签时清掉即可；另设短 TTL，协议端重启换了端口也能自愈 */
let endpointCache = null;
let endpointAt = 0;
const ENDPOINT_TTL = 10_000;

/** 问一次协议端在哪、凭什么；之后短时间复用 */
async function resolveEndpoint(sdk) {
  if (endpointCache && Date.now() - endpointAt < ENDPOINT_TTL) return endpointCache;
  const reply = await sdk.bus.request(SERVICE, { method: "endpoint" }, { timeout: 10000 }).catch(() => null);
  if (!reply || reply.ok !== true || typeof reply.url !== "string") {
    throw new Error(String(reply?.message ?? reply?.error ?? "协议端没有给出入口"));
  }
  endpointCache = { url: reply.url, token: String(reply.token ?? "") };
  endpointAt = Date.now();
  return endpointCache;
}

/** 传输失败时重置入口，下回重新问（端口可能变了） */
export function resetEndpoint() {
  endpointCache = null;
  endpointAt = 0;
}

/**
 * 调一次协议端动作。
 *
 * 传输是 Milky，由常驻 runtime 代发。失败一律翻成 { ok:false, code, message }，不抛异常。
 */
async function callAction(sdk, api, params, timeoutMs) {
  let started = null;
  try {
    const { url, token } = await resolveEndpoint(sdk);
    started = await forwardMilky(sdk, { url, token, api, params, timeoutMs });
  } catch (error) {
    const message = error && typeof error.message === "string" ? error.message : String(error);
    const code = /timed? ?out|timeout/i.test(message) ? "REQUEST_TIMEOUT" : "SERVICE_UNAVAILABLE";
    resetEndpoint();
    return { ok: false, code, message };
  }

  const jobId = started?.jobId ?? "";
  if (!jobId) return { ok: false, code: "BAD_REPLY", message: "转发服务没有给出任务号" };

  const finished = await waitJob(sdk, jobId, timeoutMs);
  if (!finished.ok) {
    if (finished.state === "timeout") {
      return { ok: false, code: "REQUEST_TIMEOUT", message: finished.error ?? "等协议端回应超时" };
    }
    return { ok: false, code: "BAD_REPLY", message: finished.error ?? "转发任务失败了" };
  }

  if (finished.status === 401) {
    // 凭证过期或签名密钥换了：下次重新问一次
    resetEndpoint();
    return { ok: false, code: "UNAUTHORIZED", message: "协议端拒绝了凭证，已重置入口，重试一次" };
  }

  let reply = null;
  try {
    reply = JSON.parse(finished.body ?? "");
  } catch {
    return { ok: false, code: "BAD_REPLY", message: `认不出的回包：${String(finished.body).slice(0, 200)}` };
  }
  return unwrap(reply);
}

/** 等一个转发任务到终态。普通 API 一两百毫秒就回来，上传才需要久等。 */
async function waitJob(sdk, jobId, timeoutMs) {
  const deadline = Date.now() + Math.max(8000, Number(timeoutMs) || 30000);
  for (;;) {
    const job = await queryMilky(sdk, jobId);
    if (!job.ok) return { ok: false, state: "unknown", error: job.error };
    if (job.state !== "running") return job;
    if (Date.now() > deadline) return { ok: false, state: "timeout", error: "等协议端回应超时" };
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

/**
 * 问一次 HanaMilky 在不在、QQ 登没登录。
 *
 * 三种结果合成一个对象，让页面一次说清状态：
 *   { reachable:false, code, message }              —— 服务调不通
 *   { reachable:true, online:false, loginState }    —— 服务在，QQ 没上线
 *   { reachable:true, online:true, uin, nickname }  —— 可以传了
 */
export async function probeService(sdk) {
  const login = await callAction(sdk, ACTIONS.loginInfo, {}, 10000);
  if (!login.ok) {
    // -403 是「协议端在、QQ 没登录」，和服务本身调不通要分开讲
    const notLoggedIn = login.code === "NOT_CONNECTED";
    return {
      reachable: notLoggedIn || login.code !== "SERVICE_UNAVAILABLE",
      online: false,
      loginState: notLoggedIn ? "waiting" : null,
      loginMessage: notLoggedIn ? login.message : null,
      code: login.code,
      message: login.message,
    };
  }
  const data = login.data && typeof login.data === "object" ? login.data : {};
  const impl = await callAction(sdk, "get_impl_info", {}, 8000);
  const info = impl.ok && impl.data && typeof impl.data === "object" ? impl.data : null;
  return {
    reachable: true,
    online: true,
    loginState: "online",
    loginMessage: null,
    uin: data.uin ?? null,
    nickname: typeof data.nickname === "string" ? data.nickname : "",
    platform: info && typeof info.qq_protocol_type === "string" ? info.qq_protocol_type : null,
  };
}

/** 群列表。拿不到就返回失败码，让页面提示“先登录”。 */
export async function listGroups(sdk) {
  const result = await callAction(sdk, ACTIONS.groupList, {}, 15000);
  if (!result.ok) return result;
  const groups = Array.isArray(result.data?.groups) ? result.data.groups : [];
  return {
    ok: true,
    groups: groups
      .map((item) => ({
        id: String(item?.group_id ?? item?.groupId ?? ""),
        name: typeof item?.group_name === "string" ? item.group_name : String(item?.groupName ?? ""),
        memberCount: Number(item?.member_count ?? item?.memberCount) || null,
        maxMemberCount: Number(item?.max_member_count ?? item?.maxMemberCount) || null,
      }))
      .filter((item) => /^\d{5,12}$/.test(item.id)),
  };
}

/**
 * 起一次群文件上传，返回 job_id。
 *
 * `file` 必须是协议端能直接读的本机绝对路径：它跑在 local-machine 运行时里，
 * 有完整文件系统权限。给 http URL 也能传，但那会在入队前把整份文件下载进内存，
 * 30 秒的桥撑不住，所以调用方应当先自己下好再指路径。
 */
/** Milky 的 file_uri：本机路径要写成 file:///，http(s) 与 base64 原样传 */
function toFileUri(file) {
  const raw = String(file ?? "");
  if (/^(https?|file|base64):\/\//i.test(raw)) return raw;
  return `file:///${raw.replace(/\\/g, "/").replace(/^\/+/, "")}`;
}

export async function startUpload(sdk, { groupId, file, name, folder }) {
  const params = {
    group_id: Number(groupId),
    file_uri: toFileUri(file),
    parent_folder_id: folder ? String(folder) : "/",
  };
  if (name) params.file_name = name;
  // 本地文件的大小：协议端不上报进度，界面靠这个与时间说清楚“正在传多大的一份”
  let size = 0;
  try {
    size = fs.statSync(String(file)).size;
  } catch {
    size = 0;
  }
  try {
    const { url, token } = await resolveEndpoint(sdk);
    // 不等完：上传可能要几分钟，先取得任务号，进度用 uploadJob 问
    const started = await forwardMilky(sdk, {
      url,
      token,
      api: ACTIONS.uploadFile,
      params,
      size,
      timeoutMs: 45 * 60 * 1000,
    });
    if (!started.jobId) return { ok: false, code: "NO_JOB_ID", message: "转发服务没有给出任务号" };
    return { ok: true, jobId: started.jobId, state: "running", total: size || null, target: null };
  } catch (error) {
    const message = error && typeof error.message === "string" ? error.message : String(error);
    const code = /timed? ?out|timeout/i.test(message) ? "REQUEST_TIMEOUT" : "SERVICE_UNAVAILABLE";
    resetEndpoint();
    return { ok: false, code, message };
  }
}

/**
 * 查一次上传任务。
 *
 * `state` 是 queued / running / done / failed / canceled；协议端重启或任务被队列
 * 淘汰时是 `unknown`，那也是一种终态——继续等下去不会等出结果。
 */
export async function uploadJob(sdk, jobId) {
  const job = await queryMilky(sdk, jobId);
  if (!job.ok) {
    // 只有“任务不在服务里”才是终态；查询本身失败要能让调用方重试
    if (String(job.error ?? "").includes("job_unknown")) {
      return {
        ok: true,
        state: "unknown",
        terminal: true,
        sent: 0,
        total: null,
        result: null,
        error: "协议端已经不认识这个任务（可能重启过）",
      };
    }
    return { ok: false, code: "JOB_QUERY_FAILED", message: job.error ?? "查上传进度失败" };
  }
  if (job.state === "running") {
    // 进度由协议端从内部日志里捞出来：有就报真百分比，没有就只说在传与大小
    const total = Number(job.total ?? job.size ?? 0) || 0;
    const percent = typeof job.percent === "number" ? job.percent : null;
    return {
      ok: true,
      state: "running",
      terminal: false,
      percent,
      sent: percent !== null && total > 0 ? Math.round((total * percent) / 100) : 0,
      total: total || null,
      startedAt: job.startedAt ?? null,
      result: null,
      error: null,
    };
  }
  if (job.state === "failed") {
    return { ok: true, state: "failed", terminal: true, sent: 0, total: null, result: null, error: job.error ?? "上传失败" };
  }
  let reply = null;
  try {
    reply = JSON.parse(job.body ?? "");
  } catch {
    reply = null;
  }
  if (!reply || typeof reply !== "object") {
    return { ok: false, code: "BAD_REPLY", message: `认不出的回包：${String(job.body).slice(0, 200)}` };
  }
  if (reply.status === "ok") {
    return { ok: true, state: "done", terminal: true, sent: null, total: null, result: reply.data ?? {}, error: null };
  }
  return { ok: true, state: "failed", terminal: true, sent: null, total: null, result: null, error: String(reply.message ?? "上传失败") };
}

/**
 * 群里到底有哪些文件。
 *
 * 库里的 done 只是一份本地记账，群里可以被人删干净。真要判断“要不要再传”，
 * 只能看群文件本身。folderId 为 null 时列根目录。
 *
 * 返回 name → { fileId, md5, size } 的 Map（不是 Set）：跳过（秒传）时要用它把
 * 文件段补齐，所以除了“在不在”，还得带上每份文件的 md5 与大小。
 *
 * 拿不到时返回 null，调用方据此决定是“信记账”还是“当作不存在”。
 */
export async function listGroupFiles(sdk, groupId, folderId) {
  const params = { group_id: Number(groupId), parent_folder_id: folderId ? String(folderId) : "/" };
  const listing = await callAction(sdk, ACTIONS.groupFiles, params, 20000);
  if (!listing.ok) return null;
  const files = Array.isArray(listing.data?.files) ? listing.data.files : [];
  const map = new Map();
  for (const item of files) {
    const name = String(item?.file_name ?? "").trim();
    if (!name) continue;
    const fileId = typeof item?.file_id === "string" ? item.file_id : null;
    const size = Number.isFinite(Number(item?.file_size)) ? Number(item.file_size) : null;
    // Milky 的群文件实体没有 md5：判断“在不在”只能靠名字与大小
    map.set(name, { fileId, md5: null, size });
  }
  return map;
}

/**
 * 群文件根目录下的文件夹列表。设置页拿它当选项，发版时拿它把名字换成 id。
 * 拿不到不报错：调用方只需要知道“一个也没拿到”。
 */
export async function listFolders(sdk, groupId) {
  const listing = await callAction(sdk, ACTIONS.groupFiles, { group_id: Number(groupId), parent_folder_id: "/" }, 20000);
  if (!listing.ok) return { ok: false, code: listing.code ?? "FOLDER_LIST_FAILED", message: listing.message ?? "拿不到群文件目录", folders: [] };
  const folders = Array.isArray(listing.data?.folders) ? listing.data.folders : [];
  return {
    ok: true,
    folders: folders
      .map((item) => ({ id: String(item?.folder_id ?? ""), name: String(item?.folder_name ?? "").trim() }))
      .filter((item) => item.id && item.name),
  };
}

/**
 * 把文件传到群文件夹里。
 *
 * 设置里只填文件夹**名字**，所以每次发版前先拿根目录列表把名字换成 id：名字跨次
 * 稳定，id 不一定。名字对不上时尝试新建一份；新建被拒（需要管理员，或者协议端
 * 这边 0x6d7 暂时拿不到授权）就如实报错，不默默改成传根目录。
 */
export async function resolveFolder(sdk, groupId, folderName) {
  const name = String(folderName ?? "").trim();
  if (!name) return { ok: true, folderId: null, name: "" };

  const listing = await callAction(sdk, ACTIONS.groupFiles, { group_id: Number(groupId), parent_folder_id: "/" }, 20000);
  if (!listing.ok) {
    return { ok: false, code: "FOLDER_LIST_FAILED", message: "拿不到群文件目录：" + (listing.message ?? "") };
  }
  const folders = Array.isArray(listing.data?.folders) ? listing.data.folders : [];
  const hit = folders.find((item) => String(item?.folder_name ?? "").trim() === name);
  if (hit && hit.folder_id) return { ok: true, folderId: String(hit.folder_id), name };

  const created = await callAction(sdk, ACTIONS.createFolder, { group_id: Number(groupId), folder_name: name }, 25000);
  if (!created.ok) {
    return {
      ok: false,
      code: "FOLDER_MISSING",
      message:
        "群里没有文件夹「" +
        name +
        "」，新建也没成功（" +
        (created.message ?? "未知原因") +
        "）。先把文件夹建好，或把设置里的文件夹清空传根目录。",
    };
  }
  const folderId = created.data?.folder_id ?? null;
  return folderId
    ? { ok: true, folderId: String(folderId), name, created: true }
    : { ok: false, code: "FOLDER_MISSING", message: "新建了文件夹，但没拿到它的 id" };
}

/** 在群里发一段文字。 */
export async function sendGroupText(sdk, groupId, text) {
  const content = String(text ?? "").trim();
  if (!content) return { ok: true, skipped: true };
  const result = await callAction(
    sdk,
    ACTIONS.sendMessage,
    { group_id: Number(groupId), message: [{ type: "text", data: { text: content } }] },
    20000,
  );
  if (!result.ok) return result;
  return { ok: true, messageId: Number(result.data?.message_seq) || null };
}

/**
 * 内部节点 → Milky 的合并转发消息。
 *
 * text 节点包成 text 段；带 segments 的原样带走。文件段与嵌套的 forward 段都是
 * 从这条路上来的，所以嵌一层聊天记录不必另写一份构造代码。
 */
export function toMilkyMessages(nodes) {
  return (Array.isArray(nodes) ? nodes : []).map((node) => ({
    user_id: Number(node.uin),
    sender_name: String(node.name ?? "").slice(0, 40) || "HanaAgent",
    ...(Number.isFinite(node.time) && node.time > 0 ? { time: node.time } : {}),
    segments:
      Array.isArray(node.segments) && node.segments.length
        ? node.segments
        : [{ type: "text", data: { text: String(node.text ?? "") } }],
  }));
}

/**
 * 在群里发一条合并转发。
 *
 * 节点只给 text，名字用分节标签（桌面端显示它，手机端仍显示机器人昵称）；uin
 * 必须是机器人自己的真号——转发节点的发送者得是个正数，也只能是它本人。
 */
export async function sendGroupForward(sdk, groupId, nodes, preview) {
  const list = Array.isArray(nodes) ? nodes : [];
  if (list.length === 0) return { ok: true, skipped: true };
  const messages = toMilkyMessages(list);
  const data = { messages };
  // 卡片外观：标题行、预览行、底部那句。不给就由协议端从节点自己抽。
  if (preview && typeof preview === "object") {
    if (Array.isArray(preview.news) && preview.news.length) data.preview = preview.news.map(String).slice(0, 4);
    if (typeof preview.source === "string" && preview.source.trim()) data.title = preview.source.trim();
    if (typeof preview.summary === "string" && preview.summary.trim()) data.summary = preview.summary.trim();
  }
  const result = await callAction(
    sdk,
    ACTIONS.sendMessage,
    { group_id: Number(groupId), message: [{ type: "forward", data }] },
    30000,
  );
  if (!result.ok) return result;
  return { ok: true, resId: null, messageId: Number(result.data?.message_seq) || null };
}
