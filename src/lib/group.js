/**
 * src/lib/group.js — 与协议端打交道的那一层。
 *
 * 传输走标准 OneBot 12：动作是 `POST <url> {action, params, echo}`，带 Bearer JWT。
 * 服务 `app:hanaonebot/call` 只用来问一次入口（`method: "endpoint"`），
 * 不再经它搬动作。
 *
 * 为什么动作名还带前缀：`qq.*` 是 QQ 平台能力、`hana.*` 是本实现的分片任务，
 * 两者都是 v12 允许的扩展动作，换实现时自然找不到，不会让人误以为是标准。
 *
 * 为什么要经 runtime：App 进程建不了出站连接，转发由常驻下载服务里的
 * `/onebot/call` 代发。
 *
 * 失败一律翻成 `{ ok:false, code, message }`，不把异常抛给上层：
 * "没装 HanaOneBot"、"没授权"、"QQ 没登录"、"群里没权限" 这几种要分开说，
 * 页面上才好给对应的下一步。
 */
import { oneBotForward } from "./download-service.js";

/** 只用来拿入口；真正的动作不走它。 */
export const SERVICE = "app:hanaonebot/call";

/**
 * 这一层用到的动作名。
 * 标准动作裸名；扩展动作按归属分前缀：qq. 是 QQ 平台能力，hana. 是实现自己的机制。
 */
export const ACTIONS = {
  uploadStart: "hana.upload_group_file",
  uploadJob: "hana.get_upload_job",
  uploadCancel: "hana.cancel_upload",
  groupList: "get_group_list",
  rootFiles: "qq.get_group_root_files",
  filesInFolder: "qq.get_group_files_by_folder",
  createFolder: "qq.create_group_file_folder",
  sendMessage: "send_message",
  sendForward: "qq.send_group_forward_msg",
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
    return { ok: false, code: "BAD_REPLY", message: "HanaOneBot 返回了非对象结果" };
  }
  if (reply.__busError) {
    return { ok: false, code: reply.code, message: reply.message };
  }
  if (reply.ok === false) {
    return {
      ok: false,
      code: reply.error === "daemon_unavailable" ? "PROTOCOL_UNAVAILABLE" : String(reply.error ?? "SERVICE_FAILED"),
      message: String(reply.message ?? reply.error ?? "HanaOneBot 调用失败"),
    };
  }
  if (reply.status === "ok") {
    return { ok: true, data: reply.data ?? null };
  }
  if (reply.status === "failed") {
    const retcode = Number(reply.retcode) || 0;
    const notConnected = retcode === 1503 || /not connected/i.test(String(reply.error ?? ""));
    return {
      ok: false,
      code: notConnected ? "NOT_CONNECTED" : "ACTION_FAILED",
      retcode,
      message: String(reply.error ?? "动作执行失败"),
    };
  }
  return { ok: false, code: "BAD_REPLY", message: "认不出的回应：" + JSON.stringify(reply).slice(0, 200) };
}

/** 入口缓存：url 与 JWT。换端口或重签时清掉即可 */
let endpointCache = null;

/** 问一次协议端在哪、凭什么；之后复用 */
async function resolveEndpoint(sdk) {
  if (endpointCache) return endpointCache;
  const reply = await sdk.bus.request(SERVICE, { method: "endpoint" }, { timeout: 10000 }).catch(() => null);
  if (!reply || reply.ok !== true || typeof reply.url !== "string") {
    throw new Error(String(reply?.message ?? reply?.error ?? "协议端没有给出入口"));
  }
  endpointCache = { url: reply.url, token: String(reply.token ?? "") };
  return endpointCache;
}

/** 传输失败时重置入口，下回重新问（端口可能变了） */
export function resetEndpoint() {
  endpointCache = null;
}

/**
 * 调一次协议端动作。
 *
 * 传输是标准 OneBot 12，由常驻 runtime 代发：App 进程建不了出站连接。
 * 失败一律翻成 { ok:false, code, message }，不抛异常。
 */
async function callAction(sdk, action, params, timeoutMs) {
  let forwarded;
  try {
    const { url, token } = await resolveEndpoint(sdk);
    forwarded = await oneBotForward(sdk, sdk.dataDir ?? ".", { url, token, action, params, timeoutMs });
  } catch (error) {
    const message = error && typeof error.message === "string" ? error.message : String(error);
    const code = /timed? ?out|timeout/i.test(message) ? "REQUEST_TIMEOUT" : "SERVICE_UNAVAILABLE";
    resetEndpoint();
    return { ok: false, code, message };
  }

  if (forwarded.status === 401) {
    // 凭证过期或签名密钥换了：下次重新问一次
    resetEndpoint();
    return { ok: false, code: "UNAUTHORIZED", message: "协议端拒绝了凭证，已重置入口，重试一次" };
  }

  let reply = null;
  try {
    reply = JSON.parse(forwarded.text);
  } catch {
    return { ok: false, code: "BAD_REPLY", message: `认不出的回包：${String(forwarded.text).slice(0, 200)}` };
  }
  return unwrap(reply);
}

/**
 * 问一次 HanaOneBot 在不在、QQ 登没登录。
 *
 * 三种结果合成一个对象，让页面一次说清状态：
 *   { reachable:false, code, message }              —— 服务调不通
 *   { reachable:true, online:false, loginState }    —— 服务在，QQ 没上线
 *   { reachable:true, online:true, uin, nickname }  —— 可以传了
 */
export async function probeService(sdk) {
  const result = await callAction(sdk, "get_status", {}, 10000);
  if (!result.ok) {
    return {
      reachable: result.code !== "SERVICE_UNAVAILABLE",
      online: false,
      code: result.code,
      message: result.message,
    };
  }
  const data = result.data && typeof result.data === "object" ? result.data : {};
  const bot = Array.isArray(data.bots) ? data.bots[0] : null;
  const self = bot && typeof bot.self === "object" ? bot.self : null;
  const online = bot ? bot.online === true : data.online === true;
  return {
    reachable: true,
    online,
    loginState: online ? "online" : data.good === false ? "offline" : null,
    loginMessage: null,
    uin: self?.user_id ?? null,
    nickname: typeof self?.user_name === "string" ? self.user_name : "",
    platform: typeof self?.platform === "string" ? self.platform : null,
  };
}

/** 群列表。拿不到就返回失败码，让页面提示“先登录”。 */
export async function listGroups(sdk) {
  const result = await callAction(sdk, ACTIONS.groupList, {}, 15000);
  if (!result.ok) return result;
  const groups = Array.isArray(result.data) ? result.data : [];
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
export async function startUpload(sdk, { groupId, file, name, folder }) {
  // 字段名跟 HanaOneBot 的 v12 对齐：type + path / url，不再靠一个 file 字段猜
  const remote = /^https?:\/\//i.test(String(file));
  const params = { group_id: Number(groupId), type: remote ? "url" : "path", ...(remote ? { url: file } : { path: file }) };
  if (name) params.name = name;
  // folder 接受目录 id（/xxx）或名字；给名字时协议端自己反查，这里优先给 id。
  if (folder) params.folder = folder;
  const result = await callAction(sdk, ACTIONS.uploadStart, params, 30000);
  if (!result.ok) return result;
  const data = result.data && typeof result.data === "object" ? result.data : {};
  const jobId = typeof data.job_id === "string" ? data.job_id : "";
  if (!jobId) {
    return { ok: false, code: "NO_JOB_ID", message: "协议端没有给出上传任务号：" + JSON.stringify(data).slice(0, 200) };
  }
  return {
    ok: true,
    jobId,
    state: typeof data.state === "string" ? data.state : "queued",
    total: Number(data.total) || null,
    target: typeof data.target === "string" ? data.target : null,
  };
}

/**
 * 查一次上传任务。
 *
 * `state` 是 queued / running / done / failed / canceled；协议端重启或任务被队列
 * 淘汰时是 `unknown`，那也是一种终态——继续等下去不会等出结果。
 */
export async function uploadJob(sdk, jobId) {
  const result = await callAction(sdk, ACTIONS.uploadJob, { job_id: jobId }, 12000);
  if (!result.ok) return result;
  const data = result.data && typeof result.data === "object" ? result.data : {};
  const state = typeof data.state === "string" ? data.state : "unknown";
  return {
    ok: true,
    state,
    terminal: state === "done" || state === "failed" || state === "canceled" || state === "unknown",
    sent: Number(data.sent) || 0,
    total: Number(data.total) || null,
    result: data.result && typeof data.result === "object" ? data.result : null,
    error: typeof data.error === "string" ? data.error : null,
    target: typeof data.target === "string" ? data.target : null,
  };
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
  const params = { group_id: Number(groupId) };
  if (folderId) params.folder_id = String(folderId);
  const action = folderId ? ACTIONS.filesInFolder : ACTIONS.rootFiles;
  const listing = await callAction(sdk, action, params, 20000);
  if (!listing.ok) return null;
  const files = Array.isArray(listing.data?.files) ? listing.data.files : [];
  const map = new Map();
  for (const item of files) {
    const name = String(item?.name ?? item?.file_name ?? "").trim();
    if (!name) continue;
    const fileId = typeof item?.fileId === "string" ? item.fileId : typeof item?.file_id === "string" ? item.file_id : null;
    const md5 = typeof item?.md5 === "string" ? item.md5 : null;
    const size = Number.isFinite(Number(item?.size)) ? Number(item.size) : null;
    map.set(name, { fileId, md5, size });
  }
  return map;
}

/**
 * 群文件根目录下的文件夹列表。设置页拿它当选项，发版时拿它把名字换成 id。
 * 拿不到不报错：调用方只需要知道“一个也没拿到”。
 */
export async function listFolders(sdk, groupId) {
  const listing = await callAction(sdk, ACTIONS.rootFiles, { group_id: Number(groupId) }, 20000);
  if (!listing.ok) return { ok: false, code: listing.code ?? "FOLDER_LIST_FAILED", message: listing.message ?? "拿不到群文件目录", folders: [] };
  const folders = Array.isArray(listing.data?.folders) ? listing.data.folders : [];
  return {
    ok: true,
    folders: folders
      .map((item) => ({ id: String(item?.folderId ?? ""), name: String(item?.name ?? "").trim() }))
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

  const listing = await callAction(sdk, ACTIONS.rootFiles, { group_id: Number(groupId) }, 20000);
  if (!listing.ok) {
    return { ok: false, code: "FOLDER_LIST_FAILED", message: "拿不到群文件目录：" + (listing.message ?? "") };
  }
  const folders = Array.isArray(listing.data?.folders) ? listing.data.folders : [];
  const hit = folders.find((item) => String(item?.name ?? "").trim() === name);
  if (hit && hit.folderId) return { ok: true, folderId: String(hit.folderId), name };

  const created = await callAction(sdk, ACTIONS.createFolder, { group_id: Number(groupId), name }, 25000);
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
  const folderId = created.data?.folderId ?? created.data?.folder_id ?? null;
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
    { detail_type: "group", group_id: Number(groupId), message: [{ type: "text", data: { text: content } }] },
    20000,
  );
  if (!result.ok) return result;
  return { ok: true, messageId: Number(result.data?.message_id) || null };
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
  const messages = list.map((node) => ({
    type: "node",
    data: {
      name: String(node.name ?? "").slice(0, 40) || "HanaAgent",
      uin: Number(node.uin),
      // 节点时间（unix 秒）：给了就按它显示，不给由协议端用当前时间。
      ...(Number.isFinite(node.time) && node.time > 0 ? { time: node.time } : {}),
      content:
        Array.isArray(node.segments) && node.segments.length
          ? node.segments
          : [{ type: "text", data: { text: String(node.text ?? "") } }],
    },
  }));
  const params = { group_id: Number(groupId), messages };
  // 卡片外观：标题行、预览行、底部那句。不给就由协议端从节点自己抽。
  if (preview && typeof preview === "object") {
    const clean = {};
    if (Array.isArray(preview.news) && preview.news.length) clean.news = preview.news.map(String);
    if (typeof preview.source === "string" && preview.source.trim()) clean.source = preview.source.trim();
    if (typeof preview.summary === "string" && preview.summary.trim()) clean.summary = preview.summary.trim();
    if (Object.keys(clean).length) params.preview = clean;
  }
  const result = await callAction(sdk, ACTIONS.sendForward, params, 30000);
  if (!result.ok) return result;
  return {
    ok: true,
    resId: typeof result.data?.res_id === "string" ? result.data.res_id : null,
    messageId: Number(result.data?.message_id) || null,
  };
}
