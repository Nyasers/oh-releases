/**
 * src/lib/body-client.js — 壳到「身体」的那条通道（跑在 App 主进程）。
 *
 * 宿主只给一条授权的双向通道：sdk.runtime.fetch(runtimeId, path, init)，它把请求
 * 打到本 App 自己声明的 loopback 服务上。所以这个文件做的就是选端口、起服务、
 * 记下 runtimeId，之后所有调用都是对它的一次 HTTP 请求。
 *
 * ## 端口
 *
 * 端口必须由壳指定并同时写进 service 声明，宿主据此才认这个服务。这里用固定端口
 * + 递增试探：固定端口可能被别的程序占了，起不来就换下一个。
 *
 * ## 幸存
 *
 * 身体进程可能因为宿主重启、崩溃、App 重载而消失。每次调用前先确认它在
 * （runtime.get），不在就重新拉起；服务端不落盘任务列表，所以重启后能恢复的是
 * 「文件层面的续传」，不是任务列表。页面看到的列表会清空——这是有意的取舍。
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";

/** 身体入口，相对 App 安装目录。 */
export const SERVICE_ENTRY = "runtime/service.mjs";

/** 就绪标记：宿主看到 stdout 上出现它才认为服务可用。 */
const READY_MARKER = "OH_RELEASES_READY";

/** 候选端口。第一个被占就顺延，最多试这么多。 */
const PORT_CANDIDATES = [46311, 46312, 46313, 46314, 46315];

/**
 * 端口上是否已经有人在听。
 *
 * 上一个壳遗留下来的身体可能还占着候选端口（宿主不认它，壳也不知道它的
 * runtimeId）。这种端口起不了新进程，先探一下再决定，省得白等一轮就绪超时。
 */
function portBusy(port, timeoutMs = 500) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: "127.0.0.1" });
    const settle = (busy) => {
      socket.destroy();
      resolve(busy);
    };
    socket.setTimeout(timeoutMs, () => settle(false));
    socket.once("connect", () => settle(true));
    socket.once("error", () => settle(false));
  });
}

/** 存运行时状态的文件，放在 dataDir 下。重启后先看看旧的那个还活着没有。 */
const STATE_FILE = path.join(".runtime-tmp", "service.json");

/** 多久重新确认一次「那个身体还是本 App 的」。 */
const VERIFY_TTL_MS = 10_000;

/**
 * 服务句柄。一个壳进程只该有一个身体，所以放在模块作用域。
 *
 * @type {{ runtimeId: string, port: number } | null}
 */
let current = null;
/** 上一回确认「这个身体真的是本 App 的」的时刻。 */
let verifiedAt = 0;
/** 正在拉起中的 Promise：并发调用共用同一次启动，不重复起进程。 */
let startingPromise = null;

const readState = (dataDir) => {
  try {
    return JSON.parse(readFileSync(path.join(dataDir, STATE_FILE), "utf8"));
  } catch {
    return null;
  }
};

const writeState = (dataDir, value) => {
  try {
    const file = path.join(dataDir, STATE_FILE);
    if (!value) {
      rmSync(file, { force: true });
      return;
    }
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(value));
  } catch {
    // 记不住就记不住：下次重新起一个。
  }
};

/** 让身体进程退出。App 卸载、或端口冲突要清理时用。 */
export async function stopBody(sdk) {
  if (!current) return;
  const { runtimeId } = current;
  current = null;
  verifiedAt = 0;
  startingPromise = null;
  try {
    await sdk.runtime.stop(runtimeId);
  } catch {
    // 已经退了。
  }
}

/**
 * 等服务的声明状态变成 ready。
 *
 * start() 返回时服务是 pending：宿主还在等子进程打出 readyMarker。此时 fetch 会
 * 直接报「没有就绪的服务」，所以必须先等。
 */
async function waitForReady(sdk, runtimeId, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const info = await sdk.runtime.get(runtimeId);
      if (info?.service?.state === "ready") return true;
      if (info?.state === "exited" || info?.state === "failed" || info?.state === "stopped") {
        return false;
      }
    } catch {
      // 查不到就再等一拍；真的死了下一轮会进终态。
    }
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

/**
 * 确认某个 runtimeId 背后真的是本 App 的身体，而且对着同一个数据目录。
 *
 * 只查 state === ready 不够：换过版本、或者上一次 App 进程没被收干净时，旧进程
 * 可能还活着并占着那个 runtimeId，它认得的路由集可能已经不是现在这一套。信任
 * 之前先问一句 /health。
 */
async function verifyBody(sdk, runtimeId, dataDir) {
  try {
    const response = await sdk.runtime.fetch(runtimeId, "/health", { method: "GET", timeoutMs: 5000 });
    const payload = await response.json();
    return payload?.ok === true && payload?.dataDir === dataDir;
  } catch {
    return false;
  }
}

/** 确保身体在跑，返回它的 runtimeId 与端口。 */
async function ensureBody(sdk, dataDir) {
  if (!sdk?.runtime?.start) throw new Error("身体需要 sdk.runtime");

  // 已经在跑且还是 ready：直接用（先问一句 /health，别信一个陌生的旧进程）。
  if (current?.runtimeId) {
    if (Date.now() - verifiedAt < VERIFY_TTL_MS) {
      return { runtimeId: current.runtimeId, port: current.port };
    }
    let alive = false;
    try {
      const info = await sdk.runtime.get(current.runtimeId);
      alive = Boolean(info && (info.state === "ready" || info.state === "starting"));
    } catch {
      alive = false;
    }
    if (alive && (await verifyBody(sdk, current.runtimeId, dataDir))) {
      verifiedAt = Date.now();
      return { runtimeId: current.runtimeId, port: current.port };
    }
    if (current.runtimeId) {
      try {
        await sdk.runtime.stop(current.runtimeId);
      } catch {
        // 已经退了。
      }
    }
    current = null;
  }

  // 并发调用共用一次启动。
  if (startingPromise) return startingPromise;

  startingPromise = (async () => {
    // 先看上次记下的那个还活着没有：App 重载而宿主没重启时旧 runtimeId 可能还有效。
    const saved = readState(dataDir);
    if (saved?.runtimeId) {
      let alive = false;
      try {
        const info = await sdk.runtime.get(saved.runtimeId);
        alive = Boolean(info && info.state === "ready" && info.service?.state === "ready");
      } catch {
        alive = false;
      }
      if (alive && (await verifyBody(sdk, saved.runtimeId, dataDir))) {
        current = { runtimeId: saved.runtimeId, port: Number(saved.port) || PORT_CANDIDATES[0] };
        verifiedAt = Date.now();
        return { runtimeId: current.runtimeId, port: current.port };
      }
      if (alive) {
        // 旧进程还在、但它不是现在这一套（或是别的数据目录）：收掉再起新的。
        try {
          await sdk.runtime.stop(saved.runtimeId);
        } catch {
          // 收不掉就算了：端口冲突会自然落到下一个候选。
        }
      }
      // 旧记录已经没用了，清掉：否则每次启动都先白查一遍。
      writeState(dataDir, null);
    }

    let lastError = null;
    for (const port of PORT_CANDIDATES) {
      if (await portBusy(port)) {
        lastError = new Error("端口 " + port + " 已被占用");
        continue;
      }
      try {
        const info = await sdk.runtime.start({
          runtime: "node",
          entry: SERVICE_ENTRY,
          profile: "local-machine",
          // local-machine 强制要求 external：它没有网络隔离，声明必须如实。
          network: "external",
          // scope 写死 app：宿主的 App 侧 proxy 会给「非 app 作用域」的 start 自动
          // 塞一个 callToken（用来解析会话作用域），而 local-machine 明确拒收
          // callToken。不写这一行，从工具调用里发起的请求会直接失败。
          scope: "app",
          cwd: path.join(dataDir, ".runtime-tmp"),
          args: [String(port), READY_MARKER, dataDir],
          service: { port, readyMarker: READY_MARKER },
        });
        const runtimeId = info?.runtimeId;
        if (!runtimeId) throw new Error("宿主没有返回 runtimeId");

        const ready = await waitForReady(sdk, runtimeId);
        if (!ready) {
          try {
            await sdk.runtime.stop(runtimeId);
          } catch {
            // 已经退了。
          }
          throw new Error("身体启动后没就绪（端口 " + port + "）");
        }

        current = { runtimeId, port };
        verifiedAt = Date.now();
        writeState(dataDir, { runtimeId, port });
        return { runtimeId, port };
      } catch (error) {
        lastError = error;
        // 端口被占就试下一个；其他错误（授权缺失、入口不存在）换端口也没用。
        const message = String(error?.message ?? error);
        if (/EADDRINUSE|address already in use/i.test(message)) continue;
        // 起进程失败但端口已经有人在听：说明是别的进程占着，不是这次的入口有问题。
        if (await portBusy(port)) continue;
        throw error;
      }
    }
    throw lastError ?? new Error("身体起不来");
  })();

  try {
    return await startingPromise;
  } finally {
    startingPromise = null;
  }
}

/**
 * 调身体的一个接口。
 *
 * @param {object} sdk
 * @param {string} dataDir
 * @param {string} route 形如 "/state" 或 "/releases/v1.2.3?refresh=1"
 * @param {object} [init] { method, body, timeoutMs }
 * @returns {Promise<{status:number, payload:any}>}
 */
export async function bodyCall(sdk, dataDir, route, init = {}) {
  const { runtimeId } = await ensureBody(sdk, dataDir);
  const method = init.method ?? (init.body === undefined ? "GET" : "POST");
  const requestInit = {
    method,
    ...(init.body === undefined
      ? {}
      : { headers: { "content-type": "application/json" }, body: JSON.stringify(init.body) }),
    timeoutMs: init.timeoutMs ?? 30000,
  };

  let response;
  try {
    response = await sdk.runtime.fetch(runtimeId, route, requestInit);
  } catch (error) {
    // 身体没了：丢掉句柄，让下一次调用重起。这次如实报错，不静默重试——
    // 用户点的动作有没有生效必须说清楚。
    current = null;
    verifiedAt = 0;
    throw new Error("身体不可用：" + String(error?.message ?? error));
  }

  const text = await response.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    throw new Error("身体返回了非 JSON（状态 " + response.status + "）：" + text.slice(0, 200));
  }
  return { status: response.status, payload };
}

/** 身体在不在（不发请求，只看句柄）。 */
export function bodyKnown() {
  return Boolean(current);
}

/** 当前身体的身份：页面直连 `_runtime` 挂载要用它的 runtimeId。 */
export async function bodyIdentity(sdk, dataDir) {
  const { runtimeId, port } = await ensureBody(sdk, dataDir);
  return { runtimeId, port };
}

export { existsSync as stateFileExists };
