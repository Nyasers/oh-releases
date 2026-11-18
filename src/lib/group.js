/**
 * src/lib/group.js — 与 HanaOneBot 的跨 App 服务打交道的那一层。
 *
 * 服务名 `app:hanaonebot/call`，payload 用 `method` 区分：`status` / `call` /
 * `actions` / `events`。发文件走 `call` + 动作名，动作名与语义沿用 OneBot 11：
 * 这里只用 `get_group_list` / `send_group_msg` / `upload_group_file`。
 *
 * 上传为什么不用同步动作：宿主给 App 调本机服务的单次请求上限是 30 秒，而一个
 * 安装包传不完，同步调用必然在对端还没传完时就被切断。协议端因此另有两个任务式
 * 动作 `hana_upload_group_file` / `hana_get_upload_job`：入队拿 job_id，再按
 * 秒轮询。这里的 `startUpload` / `uploadJob` 就是这两个动作的封装。
 *
 * 失败一律翻成 `{ ok:false, code, message }`，不把异常抛给上层：
 * "没装 HanaOneBot"、"没授权"、"QQ 没登录"、"群里没权限" 这几种要分开说，
 * 页面上才好给对应的下一步。
 */

/** 提供方的服务名（宿主会给它铸成 app:<appId>/<name>）。 */
export const SERVICE = "app:hanaonebot/call";

/** 这一层用到的动作名。 */
export const ACTIONS = {
  uploadStart: "hana_upload_group_file",
  uploadJob: "hana_get_upload_job",
  uploadCancel: "hana_cancel_upload",
  groupList: "get_group_list",
  sendMessage: "send_group_msg",
  sendForward: "send_group_forward_msg",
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

/** 调一个协议端动作。 */
async function callAction(sdk, action, params, timeoutMs) {
  const reply = await request(sdk, { method: "call", action, params }, timeoutMs);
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
  const reply = await request(sdk, { method: "status" }, 10000);
  if (reply && reply.__busError) {
    return { reachable: false, online: false, code: reply.code, message: reply.message };
  }
  if (!reply || typeof reply !== "object" || reply.ok === false) {
    return {
      reachable: false,
      online: false,
      code: "PROTOCOL_UNAVAILABLE",
      message: String(reply?.message ?? reply?.error ?? "协议端没有回应"),
    };
  }
  return {
    reachable: true,
    online: reply.online === true,
    loginState: typeof reply.loginState === "string" ? reply.loginState : null,
    loginMessage: typeof reply.loginMessage === "string" ? reply.loginMessage : null,
    uin: reply.uin ?? null,
    nickname: typeof reply.nickname === "string" ? reply.nickname : "",
    platform: typeof reply.platform === "string" ? reply.platform : null,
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
export async function startUpload(sdk, { groupId, file, name }) {
  const params = { group_id: Number(groupId), file };
  if (name) params.name = name;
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
  return { ok: true, messageId: Number(result.data?.message_id) || null };
}

/**
 * 在群里发一条合并转发。
 *
 * `nodes` 是 `{ name, uin, text }`：节点名只能自己给（转发不靠真实用户发言，
 * 每节的作者就是发这条的机器人），所以调用方必须提供一个正的 uin——协议端
 * 会拿它当成节点发送者，也给不出时就只能退成普通文字。
 */
export async function sendGroupForward(sdk, groupId, nodes) {
  const list = Array.isArray(nodes) ? nodes : [];
  if (list.length === 0) return { ok: true, skipped: true };
  const messages = list.map((node) => ({
    type: "node",
    data: {
      name: String(node.name ?? "").slice(0, 40) || "HanaAgent",
      uin: Number(node.uin),
      content: [{ type: "text", data: { text: String(node.text ?? "") } }],
    },
  }));
  const result = await callAction(sdk, ACTIONS.sendForward, { group_id: Number(groupId), messages }, 30000);
  if (!result.ok) return result;
  return {
    ok: true,
    resId: typeof result.data?.res_id === "string" ? result.data.res_id : null,
    messageId: Number(result.data?.message_id) || null,
  };
}

/**
 * 按模板渲染发群那句话。
 *
 * 占位符只有四个，不做表达式、不递归替换：模板来自设置页，是个文本字段，
 * 不该有执行语义。未知占位符原样留着，用户能看出自己写错了。
 */
export function renderMessage(template, { version, tag, files, summary }) {
  const vars = {
    version: version || tag || "",
    tag: tag || "",
    files: Array.isArray(files) ? files.join("\n") : String(files ?? ""),
    summary: summary || "",
  };
  return String(template ?? "").replace(/\{(version|tag|files|summary)\}/g, (whole, key) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? vars[key] : whole,
  );
}
