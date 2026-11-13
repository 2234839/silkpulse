/**
 * silkpulse server 入口 —— 启动 HTTP + WebSocket 服务（uWebSockets.js 原生实现）
 *
 * 服务职责：
 * 1. WebSocket /ws/device   —— 接收设备端 SDK 连接（采集数据上报 + exec 指令下发）
 * 2. WebSocket /ws/console  —— 控制台连接（订阅设备实时数据）
 * 3. HTTP /api/*            —— AI skill 调用入口（devices/snapshot/exec/logs/network/errors）
 * 4. 静态资源               —— 控制台 UI（/）+ SDK 脚本（/sdk.js）
 * 5. 测试端点               —— 免鉴权（delay-test/sse-test/test-fixtures，见 test-endpoints.ts）
 *
 * uWS 关键约定（与 node:http 的差异）：
 * - 异步 handler 返回前必须 res.onAborted（否则进程 abort）
 * - upgrade 第 5 参数必须是 upgrade 回调的 context（否则 socket hang up）
 * - res 的 status/headers 必须在 end 前一次性写完
 */

import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import uWS from "uWebSockets.js";
import { DeviceRegistry } from "./device-registry.js";
import { trackDeviceOnline, trackDeviceOffline } from "./stats-reporter.js";
import { setupWebSocket, registerSocketUrl } from "./ws-relay.js";
import { setupBridge } from "./bridge.js";
import { handleApiRoute, handleScreenshotGet, INSTANCE_ID } from "./api.js";
import { handleAgentApiRoute } from "./agent-api.js";
import { handleTestEndpointRoute } from "./test-endpoints.js";
import { AuthManager, ProjectStore, handleProjectApiRoute, type AuthContext } from "./auth.js";
import { maybeGzipResponse } from "./gzip.js";
import {
  createCtx,
  onAborted,
  readBody,
  readBodyBuffer,
  writeResponse,
  sendNotModified,
  type Ctx,
} from "./uws/http-helpers.js";
import { SilkWs, type WsUserData } from "./uws/ws-socket.js";
import { FRAME_BRIDGE_SCRIPT } from "@silkpulse/shared";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface SilkPulseServerOptions {
  /** HTTP 端口，默认 8080 */
  port?: number;
  /** 静态资源根目录（控制台 UI + sdk），默认 dist同级的 public */
  staticRoot?: string;
  /** demo 测试页路径（/demo 路由 serve），默认 dist 同级的 ../../../examples/test-page.html */
  demoPagePath?: string;
  /** 项目数据文件路径（默认 ~/.silkpulse/projects.json） */
  projectDataPath?: string;
}

/**
 * 创建并启动 silkpulse server（uWS 版）
 *
 * 返回 uWS TemplatedApp（listen 已调用并就绪）。
 * uWS 不支持 server.close() 式的编程接口 —— 进程退出即服务终止。
 */
export async function createServer(
  options: SilkPulseServerOptions = {},
): Promise<uWS.TemplatedApp> {
  const port = options.port ?? 8080;

  /** 项目数据持久化路径：优先 options，否则用环境变量，最后默认 ~/.silkpulse/projects.json */
  const defaultDataDir =
    process.env.SILKPULSE_DATA_DIR ?? path.join(process.env.HOME ?? "/tmp", ".silkpulse");
  const projectDataPath = options.projectDataPath ?? path.join(defaultDataDir, "projects.json");
  const projectStore = new ProjectStore(projectDataPath);
  const registry = new DeviceRegistry();
  /** 日志缓冲落盘：服务重启（部署/崩溃）后恢复各设备历史日志，诊断记录不丢 */
  registry.enableLogPersistence(path.join(defaultDataDir, "device-logs.json"));

  /** 旁路统计：设备上下线事件转发给 silkpulse-stats（未配置环境变量时为 no-op） */
  registry.onChange((event) => {
    if (event.type === "online") {
      trackDeviceOnline(event.device.id, event.device.projectId);
    } else if (event.type === "offline") {
      trackDeviceOffline(event.deviceId);
    }
  });

  /** 静态资源目录：优先用 options.staticRoot，否则用 ../public（console-ui 构建产物 + sdk） */
  const staticRoot = options.staticRoot ?? path.resolve(__dirname, "../public");

  const app = uWS.App();

  /**
   * 鉴权管理器：游客项目过期销毁时，踢掉对应项目的设备并刷新控制台列表
   * （必须先有 registry / ws 层的 notifyDeviceListChanged，所以在其后构造）
   */
  const auth = new AuthManager(projectStore, (expiredIds) => {
    for (const pid of expiredIds) registry.evictDevicesOfProject(pid);
  });

  /** 游客项目过期销毁后的设备踢除 → 通知控制台刷新列表 */
  const { behavior, notifyDeviceListChanged, broadcast } = setupWebSocket(
    registry,
    auth,
    (pathname) => {
      /** 资产代理：只允许读静态目录内的文件（resolve + 前缀校验防目录穿越） */
      const filePath = path.resolve(staticRoot, pathname.slice(1));
      if (
        !filePath.startsWith(staticRoot) ||
        !fs.existsSync(filePath) ||
        !fs.statSync(filePath).isFile()
      ) {
        throw new Error(`asset not found: ${pathname}`);
      }
      return fs.readFileSync(filePath, "utf8");
    },
  );
  registry.onEvict(() => notifyDeviceListChanged());

  /** HTTP 桥接通道：userscript 用 GM_xmlhttpRequest 承载设备连接（穿透页面 CSP connect-src） */
  const bridge = setupBridge({ registry, broadcast, notifyDeviceListChanged, auth });

  /**
   * WS upgrade 处理器工厂（device/console 各一份）
   *
   * 鉴权失败的连接在 upgrade 前回 401（uWS 语义：非 101 状态直接拒绝握手）。
   * 通过鉴权的连接：UserData 挂 SilkWs 占位 + WeakMap 存 URL，
   * 真正的 SilkWs 实例化延迟到 open 回调（那时才能拿到 WebSocket 对象）。
   */
  /**
   * upgrade→open 的状态传递
   *
   * uWS 的 upgrade 只能带 plain object（UserData），且 open 回调里拿不到
   * 原始 req —— 鉴权上下文和 URL 都在 upgrade 阶段解析后挂进 UserData，
   * open 回调里直接读取（upgrade 传入的对象就是 getUserData() 返回的同一个）。
   * 这是 uWS 官方推荐的 UserData 传递模式，无竞态。
   */
  const wsUpgrade =
    (wsPath: string) =>
    (res: uWS.HttpResponse, req: uWS.HttpRequest, context: uWS.us_socket_context_t) => {
      const url = req.getUrl() + (req.getQuery() ? "?" + req.getQuery() : "");
      const wsAuthCtx = auth.authorizeWsConnection(url, wsPath);
      if (wsAuthCtx.role === "anonymous" && auth.isAuthEnabled()) {
        res.writeStatus("401 Unauthorized").end();
        return;
      }
      res.upgrade(
        { silk: undefined as never, authCtx: wsAuthCtx, url },
        req.getHeader("sec-websocket-key"),
        req.getHeader("sec-websocket-protocol"),
        req.getHeader("sec-websocket-extensions"),
        context,
      );
    };

  /** 包装 behavior：open 时完成 SilkWs 实例化（真正的业务挂载点） */
  const wrappedBehavior: uWS.WebSocketBehavior<WsUserData> = {
    ...behavior,
    open: (ws) => {
      const data = ws.getUserData() as WsUserData & { authCtx?: AuthContext; url?: string };
      const silk = new SilkWs(ws, data.authCtx ?? { role: "device" });
      data.silk = silk;
      registerSocketUrl(silk, data.url ?? "/");
      behavior.open?.(ws);
    },
  };

  app.ws<WsUserData>("/ws/device", { ...wrappedBehavior, upgrade: wsUpgrade("/ws/device") });
  app.ws<WsUserData>("/ws/console", { ...wrappedBehavior, upgrade: wsUpgrade("/ws/console") });

  /** 测试用 echo WS：收到什么回什么，验证 SDK 的 WS 采集（连接/send/recv/close） */
  app.ws("/ws/test-ws", {
    idleTimeout: 32,
    sendPingsAutomatically: true,
    message: (ws, message) => {
      ws.send(message);
    },
  });

  /** 主请求处理（app.any 全方法通配，内部按路径分发） */
  app.any("/*", async (res, req) => {
    const ctx = createCtx(res, req);
    onAborted(ctx);

    /**
     * 截图直传端点：必须在同一同步栈内挂 onData（uWS 的 chunk 回调只能在
     * 收到请求的当轮事件循环里注册，跨 await 再挂会永久丢失已到达的分块，
     * 导致大 body 被静默截断），所以 body 收集先启动、promise 稍后消费
     */
    const bodyBufferPromise =
      ctx.method === "POST" && ctx.url.startsWith("/api/screenshots/upload")
        ? readBodyBuffer(ctx)
        : null;

    /** 截图读取同步快速路径：store 是内存 Map，同步完成可让大 body 的背压流式
     * 发送（onWritable 注册）留在同一同步窗口内，跨 await 会被 uWS 截断 */
    if (handleScreenshotGet(ctx, ctx.url.split("?")[0])) return;

    /** 0. 桥接通道（/ws/device-bridge/*，需在其它路由前消费 body/SSE） */
    if (await bridge.handleBridgeRoute(ctx)) return;

    /** 安全响应头（所有响应统一带上） */
    const securityHeaders = {
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "SAMEORIGIN",
    };

    if (bodyBufferPromise) {
      const { oversize } = await bodyBufferPromise;
      if (ctx.aborted) return;
      if (oversize) {
        writeResponse(ctx, 413, { "Content-Type": "application/json; charset=utf-8" }, '{"error":"截图超过 8MB 上限"}');
        return;
      }
    }

    /** 缓存请求体（项目管理 + 鉴权 + 游客自建项目 + 设备令牌 API 需要） */
    if (
      ctx.url.startsWith("/api/projects") ||
      ctx.url.startsWith("/api/auth") ||
      ctx.url.startsWith("/api/guest") ||
      ctx.url.startsWith("/api/device-token")
    ) {
      await readBody(ctx);
      if (ctx.aborted) return;
      /** 项目管理 API + 鉴权状态 API */
      if (handleProjectApiRoute(ctx, auth)) return;
    }

    /** 1. 鉴权上下文（路由参数直接传，不再挂 req 上） */
    const authCtx = auth.authorizeHttpRequest(ctx);

    /** 1.5 先交给 agent API 路由（/api/agent/*） */
    if (await handleAgentApiRoute(ctx, registry, authCtx)) return;

    /** 1.6 再交给内部 API 路由（/api/devices/* 等） */
    if (await handleApiRoute(ctx, registry, notifyDeviceListChanged, auth, authCtx)) return;

    const url = ctx.parsedUrl;
    const pathname = url.pathname;

    /** 2. 首页 → 控制台 UI */
    if (pathname === "/" || pathname === "/index.html") {
      const indexPath = path.resolve(staticRoot, "index.html");
      if (fs.existsSync(indexPath)) {
        serveFile(ctx, indexPath, "text/html; charset=utf-8", securityHeaders);
      } else {
        writeResponse(
          ctx,
          200,
          { "Content-Type": "text/html; charset=utf-8" },
          controlUnavailableHtml(),
        );
      }
      return;
    }

    /** 3. sdk.js —— SDK 注入脚本（供远程页面 <script src>） */
    if (pathname === "/sdk.js") {
      const sdkPath = path.resolve(staticRoot, "sdk.js");
      if (fs.existsSync(sdkPath)) {
        serveFile(ctx, sdkPath, "application/javascript; charset=utf-8", securityHeaders);
      } else {
        writeResponse(
          ctx,
          404,
          { "Content-Type": "text/plain; charset=utf-8" },
          "// sdk.js 未构建，请在 packages/sdk 执行构建",
        );
      }
      return;
    }

    /** 3.5 /frame-bridge.js —— 同源 iframe 级联桥脚本（SDK 注入每个 frame 文档） */
    if (pathname === "/frame-bridge.js") {
      writeResponse(
        ctx,
        200,
        {
          "Content-Type": "application/javascript; charset=utf-8",
          "Access-Control-Allow-Origin": "*",
          ...cacheHeaders("noCache"),
        },
        FRAME_BRIDGE_SCRIPT,
      );
      return;
    }

    /** 3.5 /favicon.ico —— 控制台自身 favicon（SDK demo 页面也能同源 fetch 到） */
    if (pathname === "/favicon.ico") {
      /** 32×32 蓝底白圆 PNG（有视觉内容，验证 Network 面板图片预览效果） */
      const faviconPng = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAXUlEQVR4nGOwbvpGU8QwasGoBTD0HwNQzQJMo0myBp8F+I0m0hqcFhBvOn47BsgCUk3HY8dAWECe6bjsGLVgZFow9PMBPYoKelhA8+KaSGsIah8EVSaFaNSCEWABAEdJY9GqZCFVAAAAAElFTkSuQmCC",
        "base64",
      );
      writeResponse(
        ctx,
        200,
        { "Content-Type": "image/png", "Cache-Control": "no-cache" },
        faviconPng,
      );
      return;
    }

    /** 4. /demo —— 同源测试页（供无头测试真实验证 network 采集，不跨域） */
    if (pathname === "/demo" || pathname === "/demo.html") {
      /** bundle 后 __dirname 不可靠，从多个候选路径查找 demo 页面 */
      const demoPagePath =
        options.demoPagePath ??
        [
          /** 本地 dev：packages/server/dist/bin/ → ../../../../examples/ */
          path.resolve(__dirname, "../../../../examples/test-page.html"),
          /** 容器部署 dist/bin/ → ../../../examples/ */
          path.resolve(__dirname, "../../../examples/test-page.html"),
          /** 容器部署 dist/bin/ → ../../examples/ */
          path.resolve(__dirname, "../../examples/test-page.html"),
          /** Docker /app/dist/bin/ → ../examples/ */
          path.resolve(__dirname, "../examples/test-page.html"),
          /** 1Panel 容器固定路径 */
          "/app/examples/test-page.html",
        ].find((p) => fs.existsSync(p));
      if (demoPagePath && fs.existsSync(demoPagePath)) {
        /** 根据请求 Host header 推断 origin，本地用 localhost:port，线上用实际域名 */
        const demoHost = ctx.headers["host"] || `localhost:${port}`;
        const demoProto = ctx.headers["x-forwarded-proto"] || "http";
        const demoOrigin = `${demoProto}://${demoHost}`;
        let html = fs
          .readFileSync(demoPagePath, "utf8")
          .replace(/https?:\/\/localhost:8080/g, demoOrigin);
        /**
         * 仅显式开启时才注入密钥（本地/无头测试场景）：
         * /demo 是公开路由，注入超管密钥等于把密钥泄露给任何访问者，
         * 必须由 SILKPULSE_DEMO_INJECT_KEY=1 显式 opt-in，默认绝不注入。
         */
        if (auth.isAuthEnabled() && process.env.SILKPULSE_DEMO_INJECT_KEY === "1") {
          /** 从 URL query 获取可选的 apiKey/projectId（支持测试不同项目） */
          const qApiKey = url.searchParams.get("apiKey");
          const qProjectId = url.searchParams.get("projectId");
          /** 默认用超管密钥（demo 页面是 server 本地测试页，用超管密钥直连） */
          const envAdminKey = process.env.SILKPULSE_ADMIN_KEY;
          const injectAttrs =
            qApiKey && qProjectId
              ? `data-api-key="${qApiKey}" data-project-id="${qProjectId}"`
              : envAdminKey
                ? `data-api-key="${envAdminKey}"`
                : "";
          if (injectAttrs) {
            /** 兼容两种写法：带 data-server 的完整形态 + 相对路径 /sdk.js 简写形态 */
            html = html.replace(
              /(<script\s+src="[^"]*sdk\.js"[^>]*?)(\s*\/?>)/,
              `$1 ${injectAttrs}$2`,
            );
          }
        }
        writeResponse(
          ctx,
          200,
          {
            "Content-Type": "text/html; charset=utf-8",
            "Access-Control-Allow-Origin": "*",
            ...securityHeaders,
          },
          html,
        );
        return;
      }
    }

    /** 4.5 /iframe-cascade(+child) —— 同源 iframe 级联调试测试页（Elements 面板 frame 切换验证） */
    if (pathname === "/iframe-cascade" || pathname === "/iframe-cascade-child.html") {
      const file = pathname === "/iframe-cascade" ? "iframe-cascade-host.html" : "iframe-cascade-child.html";
      const cascadePagePath = [
        path.resolve(__dirname, "../../../../examples/", file),
        path.resolve(__dirname, "../../../examples/", file),
        path.resolve(__dirname, "../../examples/", file),
        path.resolve(__dirname, "../examples/", file),
        `/app/examples/${file}`,
      ].find((p) => fs.existsSync(p));
      if (cascadePagePath) {
        const host = ctx.headers["host"] || `localhost:${port}`;
        const proto = ctx.headers["x-forwarded-proto"] || "http";
        let html = fs
          .readFileSync(cascadePagePath, "utf8")
          .replace(/https?:\/\/localhost:8080/g, `${proto}://${host}`);
        /**
         * 仅显式开启时才注入密钥（本地/无头测试场景），与 /demo 同机制：
         * 公开路由注入密钥等于泄露，必须 SILKPULSE_DEMO_INJECT_KEY=1 显式 opt-in
         */
        if (auth.isAuthEnabled() && process.env.SILKPULSE_DEMO_INJECT_KEY === "1") {
          const qApiKey = url.searchParams.get("apiKey");
          const qProjectId = url.searchParams.get("projectId");
          const envAdminKey = process.env.SILKPULSE_ADMIN_KEY;
          const injectAttrs =
            qApiKey && qProjectId
              ? `data-api-key="${qApiKey}" data-project-id="${qProjectId}"`
              : envAdminKey
                ? `data-api-key="${envAdminKey}"`
                : "";
          if (injectAttrs) {
            html = html.replace(
              /(<script\s+src="[^"]*sdk\.js"[^>]*?)(\s*\/?>)/,
              `$1 ${injectAttrs}$2`,
            );
          }
        }
        writeResponse(
          ctx,
          200,
          {
            "Content-Type": "text/html; charset=utf-8",
            "Access-Control-Allow-Origin": "*",
            ...securityHeaders,
          },
          html,
        );
        return;
      }
    }

    /** 5. /inject/* —— 多形态注入（iife / bookmarklet / userscript），让不方便改源码的线上站也能接入 */
    if (
      pathname === "/inject/iife" ||
      pathname === "/inject/bookmarklet" ||
      pathname === "/inject/userscript"
    ) {
      /** 根据请求 Host header 推断 origin，本地用 localhost:port，线上用实际域名 */
      const injHost = ctx.headers["host"] || `localhost:${port}`;
      const injProto = ctx.headers["x-forwarded-proto"] || "http";
      const origin = `${injProto}://${injHost}`;
      /** 可选：携带 project_id 查询参数，拼入 inject 代码（设备端不需要密钥） */
      const projectId = url.searchParams.get("project_id") ?? undefined;
      if (pathname === "/inject/iife") {
        writeResponse(
          ctx,
          200,
          { "Content-Type": "text/javascript; charset=utf-8" },
          injectScriptCode(origin, projectId),
        );
      } else if (pathname === "/inject/bookmarklet") {
        writeResponse(
          ctx,
          200,
          { "Content-Type": "text/plain; charset=utf-8" },
          buildBookmarklet(origin, projectId),
        );
      } else {
        writeResponse(
          ctx,
          200,
          { "Content-Type": "text/javascript; charset=utf-8" },
          buildUserscript(origin, projectId),
        );
      }
      return;
    }

    /** 6. /inject-test —— 不含 SDK 的干净页面（测试 bookmarklet/userscript 注入效果） */
    if (pathname === "/inject-test") {
      writeResponse(
        ctx,
        200,
        { "Content-Type": "text/html; charset=utf-8" },
        `<!DOCTYPE html><html><head><meta charset="utf-8"><title>inject 测试页</title></head><body><h1>空白测试页</h1><p>用于验证 bookmarklet/userscript 注入</p></body></html>`,
      );
      return;
    }

    /** 7. 测试端点集合（delay-test / sse-test / test-fixtures，实现在 test-endpoints.ts） */
    if (handleTestEndpointRoute(ctx, pathname)) return;

    /** 8. 其他静态资源（控制台 UI 的 JS/CSS/图片） */
    const filePath = path.resolve(staticRoot, pathname.slice(1));
    if (
      filePath.startsWith(staticRoot) &&
      fs.existsSync(filePath) &&
      fs.statSync(filePath).isFile()
    ) {
      /**
       * Vite 构建产物在 /assets/ 下且文件名带 8+ 位 hash，可长缓存；其他保守 no-cache。
       * Vite 的 hash 是 base64url（含 - 和 _），字符集要覆盖，否则含 - 的 hash
       * 会被误判为无 hash → 降级 no-cache，导致长缓存失效。
       */
      const isHashed = pathname.includes("/assets/") && /-[a-zA-Z0-9_-]{8,}\.\w+$/.test(pathname);
      /**
       * iframe back 复现的 demo 页（autotest / executor / host / child）允许被任意源嵌入：
       * 它们是无密钥无敏感数据的纯静态测试页，跨域 iframe 嵌入是这类复现实验的必要条件
       * （验证 OOPIF 场景）；带 SAMEORIGIN 会直接挡掉跨域用例。其余页面维持 SAMEORIGIN 不变。
       */
      const isEmbeddableDemoPage = /\/iframe-repro-(autotest|autotest-executor|host|child)\.html$/.test(
        pathname,
      );
      serveFile(
        ctx,
        filePath,
        guessContentType(filePath),
        isEmbeddableDemoPage ? { "X-Content-Type-Options": "nosniff" } : securityHeaders,
        isHashed ? "longCache" : "noCache",
      );
      return;
    }

    /**
     * 9. SPA 路由回退
     *
     * Vue Router 的 history 模式下，/tools 等前端路由需要返回 index.html，
     * 由前端 JS 解析路径并渲染对应组件。排除 /api/、/ws/ 等已知后端前缀。
     */
    if (
      !pathname.startsWith("/api/") &&
      !pathname.startsWith("/ws/") &&
      !pathname.startsWith("/inject")
    ) {
      const indexPath = path.resolve(staticRoot, "index.html");
      if (fs.existsSync(indexPath)) {
        serveFile(ctx, indexPath, "text/html; charset=utf-8", securityHeaders);
        return;
      }
    }

    writeResponse(ctx, 404, { "Content-Type": "text/plain; charset=utf-8" }, "Not found");
  });

  /** 启动监听（uWS listen 异步，包成 promise 等端口就绪） */
  await new Promise<void>((resolve, reject) => {
    app.listen(port, (listenSocket) => {
      if (listenSocket) {
        console.log(`\n  silkpulse 服务已启动 → http://localhost:${port}`);
        console.log(`  控制台：浏览器打开 http://localhost:${port}`);
        console.log(
          `  接入设备：在目标页面注入 <script src="http://localhost:${port}/sdk.js"></script>`,
        );
        console.log(`  AI 接入：HTTP API → http://localhost:${port}/api/devices`);
        if (auth.isAuthEnabled()) {
          console.log(
            `  🔒 鉴权已启用（${auth.hasAdminKey() ? "超管密钥 + " : ""}${projectStore.list().length} 个项目）`,
          );
        } else {
          console.log(`  ⚠️  鉴权未启用（设置 SILKPULSE_ADMIN_KEY 环境变量来开启）`);
        }
        console.log("");
        resolve();
      } else {
        reject(new Error(`端口 ${port} 监听失败`));
      }
    });
  });

  /** 双进程共听自检：uWS 默认 SO_REUSEPORT，两个进程能同时绑同一端口且不报错，
   * 连接被内核分流到不同进程 → 内存态数据分裂（截图上传/回读跨进程 miss）。
   * 启动后立刻回环请求自己的实例标识，不是本进程 = 有别的进程共听，直接崩溃暴露问题。 */
  try {
    /** 多次探测：N 个进程共听时单次请求只有 1/N 概率打到自己，
     * 连发 20 次把漏检概率压到 (1/N)^20 量级 */
    let foreign = "";
    for (let i = 0; i < 20 && !foreign; i++) {
      const res = await fetch(`http://127.0.0.1:${port}/api/instance`, {
        signal: AbortSignal.timeout(3000),
      });
      const { id } = (await res.json()) as { id: string };
      if (id !== INSTANCE_ID) foreign = id;
    }
    if (foreign) {
      throw new Error(
        `端口 ${port} 已被另一个 silkpulse 进程共听（SO_REUSEPORT 分流）：本进程 ${INSTANCE_ID}，响应来自 ${foreign}。先停掉旧进程再启动。`,
      );
    }
  } catch (err) {
    console.error(`\n  ❌ 双进程共听自检失败：${err instanceof Error ? err.message : err}\n`);
    process.exit(1);
  }

  return app;
}

/**
 * 缓存策略
 *
 * - noCache：诊断工具的入口资源（sdk.js、index.html）必须每次 revalidate，
 *   否则远程设备用旧 SDK、开发者用旧控制台，行为不一致（诊断工具大忌）
 * - longCache：带内容 hash 的构建产物（index-XXXX.js/css），永不变化可强缓存
 */
type CachePolicy = "noCache" | "longCache";

function cacheHeaders(policy: CachePolicy): Record<string, string> {
  if (policy === "longCache") {
    return { "Cache-Control": "public, max-age=31536000, immutable" };
  }
  return { "Cache-Control": "no-cache" };
}

function serveFile(
  ctx: Ctx,
  filePath: string,
  contentType: string,
  extraHeaders: Record<string, string> = {},
  cache: CachePolicy = "noCache",
): void {
  try {
    const stat = fs.statSync(filePath);
    const headers: Record<string, string> = {
      "Content-Type": contentType,
      "Access-Control-Allow-Origin": "*",
      ...extraHeaders,
      ...cacheHeaders(cache),
    };
    /** 带 ETag（文件 mtime+size），支持 304（no-cache 策略下省带宽） */
    const etag = `"${stat.size.toString(16)}-${stat.mtimeMs.toString(16)}"`;
    headers["ETag"] = etag;
    if (ctx.headers["if-none-match"] === etag) {
      sendNotModified(ctx, headers);
      return;
    }
    /**
     * 读取文件到 Buffer，支持 gzip 压缩。
     * Vite 构建产物通常 <1MB，一次性读入无内存压力；
     * 超过 GZIP_THRESHOLD 且客户端支持 gzip 时压缩传输。
     */
    const fileBuf = fs.readFileSync(filePath);
    const { body, headers: gzipHeaders } = maybeGzipResponse(
      { headers: ctx.headers },
      fileBuf,
      headers,
    );
    writeResponse(ctx, 200, gzipHeaders, body);
  } catch {
    writeResponse(ctx, 500, { "Content-Type": "text/plain; charset=utf-8" }, "Internal error");
  }
}

/** 猜测 Content-Type */
function guessContentType(filePath: string): string {
  if (filePath.endsWith(".js")) return "application/javascript; charset=utf-8";
  if (filePath.endsWith(".css")) return "text/css; charset=utf-8";
  if (filePath.endsWith(".html")) return "text/html; charset=utf-8";
  if (filePath.endsWith(".json")) return "application/json; charset=utf-8";
  if (filePath.endsWith(".svg")) return "image/svg+xml";
  if (filePath.endsWith(".png")) return "image/png";
  if (filePath.endsWith(".ico")) return "image/x-icon";
  return "application/octet-stream";
}

/** 控制台未构建时的占位 HTML */
function controlUnavailableHtml(): string {
  return `<!DOCTYPE html><html><body style="font-family:sans-serif;padding:40px">
<h1>silkpulse server 已启动</h1>
<p>控制台 UI 尚未构建。请执行：<code>pnpm --filter @silkpulse/console-ui build</code></p>
<p>SDK 接入：在目标页面注入 <code>&lt;script src="/sdk.js"&gt;&lt;/script&gt;</code></p>
<p>HTTP API：<code>GET /api/devices</code> 查看在线设备</p>
</body></html>`;
}

/**
 * 注入器核心 JS：往当前页面塞一个带 data-server 的 sdk.js script 标签
 * 防重复注入（同页面多次点 bookmarklet 只生效一次）
 * 鉴权模式下携带 projectId 标记设备归属（不需要密钥，密钥不暴露到设备端）
 */
function injectScriptCode(origin: string, projectId?: string): string {
  /** 动态拼 data-* 属性 */
  const dataAttrs = [
    `s.dataset.server='${origin}'`,
    /** 跨域加载 sdk.js 必须带 crossorigin，否则错误被清洗成 Script error.（iOS 上必现） */
    `s.crossOrigin='anonymous'`,
    projectId ? `s.dataset.projectId='${projectId}'` : "",
  ]
    .filter(Boolean)
    .join(";");
  return `(function(){var k='__silkpulse_injected__';if(window[k])return;window[k]=1;var s=document.createElement('script');s.src='${origin}/sdk.js';${dataAttrs};document.head.appendChild(s);})();`;
}

/**
 * 构建 bookmarklet —— 拖到书签栏，在任意页面点击即注入
 */
function buildBookmarklet(origin: string, projectId?: string): string {
  const code = injectScriptCode(origin, projectId);
  /** bookmarklet 需要 URL 编码特殊字符 */
  return `javascript:${encodeURIComponent(code)}`;
}

/**
 * 构建 Tampermonkey userscript —— 自动匹配所有页面注入
 *
 * 强 CSP 站（script-src 未放行外部域）会拦截 document.createElement('script') 这类
 * DOM 注入，油猴脚本自己也逃不掉。GM_addElement 走 Tampermonkey 扩展特权通道，
 * 不受页面 CSP script-src 约束，专为这类场景设计。
 *
 * 完整 CSP 免疫：SDK 在页面上下文里建 WebSocket 仍会被 connect-src 拦 ——
 * userscript 内置桥接宿主，用 GM_xmlhttpRequest（不受页面任何 CSP 约束）
 * 承载与 server 的全部通信（register/uplink POST + stream SSE 下行），
 * SDK 检测到宿主标记后自动切到 bridge 传输，强 CSP 站全功能可用。
 * 宿主标记写在 <html> 的 data 属性上 —— DOM 在油猴沙箱与页面间共享
 * （window 属性在隔离世界不互通，DOM 是唯一可靠的共享通道）。
 *
 * 取舍：@grant GM_addElement / GM_xmlhttpRequest 由 Tampermonkey 与脚本猫（ScriptCat）
 * 支持（Violentmonkey 缺这两个 API），match 规则对所有 http/https 页面生效；
 * document-idle 等价于 DOM 加载完成后注入，时机足够早，SDK 自身等 DOMContentLoaded。
 * SSE 流式下行依赖 GM_xmlhttpRequest 的 onprogress 增量 responseText（TM ≥ 4.10）。
 */
function buildUserscript(origin: string, projectId?: string): string {
  const dataAttrs = [
    `'data-server': '${origin}'`,
    projectId ? `'data-project-id': '${projectId}'` : "",
  ]
    .filter(Boolean)
    .join(",\n    ");
  const projectIdQs = projectId ? `&projectId=${encodeURIComponent(projectId)}` : "";
  /** @connect 指令：GM_xmlhttpRequest 允许的请求域（从 server origin 提取） */
  let connectHost = "*";
  try {
    connectHost = new URL(origin).host;
  } catch {
    /** 非法 origin 时兜底放行所有域 */
  }
  return `// ==UserScript==
// @name         silkpulse 远程调试注入
// @namespace    silkpulse
// @version      0.3.0
// @description  自动注入 silkpulse SDK 并内置 GM 桥接宿主，强 CSP 页面（script-src/connect-src 均限制）也可全功能远程调试
// @match        *://*/*
// @grant        GM_addElement
// @grant        GM_xmlhttpRequest
// @connect      ${connectHost}
// @run-at       document-idle
// ==/UserScript==
(function () {
  var ORIGIN = '${origin}';
  var QS = '?bridge=1${projectIdQs}';

  /** 桥接宿主标记：<html data-silkpulse-bridge="1">（DOM 跨世界共享，SDK 据此切 bridge 传输） */
  document.documentElement.setAttribute('data-silkpulse-bridge', '1');

  /** ---------- 桥接宿主：GM_xmlhttpRequest 承载 server 通信 ---------- */
  var session = null; // { id, token, alive, flushTimer, uplinkBuf: [], streamOffset: '', streamBuf: '' }
  var pageAlive = false; // 页面侧 BridgeSocket 是否在场

  function toPage(msg) {
    try { window.postMessage(msg, window.location.origin); } catch (e) { /* 页面即将卸载等场景忽略 */ }
  }
  function notifyPage(event, data) {
    toPage({ __silkpulseHost: true, event: event, data: data });
  }

  function gm(opts) {
    opts.url = ORIGIN + opts.url;
    opts.headers = opts.headers || {};
    if (opts.data) opts.headers['Content-Type'] = 'application/json';
    opts.timeout = opts.timeout || 15000;
    GM_xmlhttpRequest(opts);
  }

  /** 销毁当前会话；notify=false 时静默销毁（页面重连重建场景，不能向新 BridgeSocket 发 close） */
  function dropSession(notify) {
    if (!session) return;
    var s = session;
    session = null;
    s.alive = false;
    if (s.flushTimer) clearTimeout(s.flushTimer);
    if (notify !== false && pageAlive) notifyPage('close');
  }

  /** 建立桥接会话：先 POST register（空消息），SDK 的 register 随后经 uplink 到达 */
  function createSession() {
    dropSession(false);
    gm({
      method: 'POST',
      url: '/ws/device-bridge/register' + QS,
      data: JSON.stringify({ messages: [] }),
      onload: function (res) {
        if (res.status !== 200) { retryLater(); return; }
        var data;
        try { data = JSON.parse(res.responseText); } catch (e) { retryLater(); return; }
        session = {
          id: data.bridgeId, token: data.token, alive: true,
          flushTimer: null, uplinkBuf: [], streamOffset: 0, streamBuf: ''
        };
        /** SSE 下行流：onprogress 增量解析 data: 帧 */
        gm({
          method: 'GET',
          timeout: 0,
          url: '/ws/device-bridge/stream?bridgeId=' + data.bridgeId + '&token=' + data.token,
          onprogress: function (res) {
            if (!session) return;
            var text = res.responseText.slice(session.streamOffset);
            session.streamOffset = res.responseText.length;
            session.streamBuf += text;
            var frames = session.streamBuf.split('\\n\\n');
            session.streamBuf = frames.pop();
            for (var i = 0; i < frames.length; i++) {
              var line = frames[i];
              if (line.indexOf('data: ') === 0) notifyPage('down', line.slice(6));
            }
          },
          onerror: function () { dropSession(true); },
          onabort: function () { dropSession(true); },
          onload: function () { dropSession(true); }
        });
        /** 建好会话即通知页面：BridgeSocket 转 OPEN，SDK 开始发 register */
        if (pageAlive) notifyPage('open');
      },
      onerror: retryLater,
      ontimeout: retryLater
    });
  }

  /** 会话建立失败退避重试 */
  var retryCount = 0;
  function retryLater() {
    var delay = Math.min(1000 * Math.pow(2, retryCount++), 30000);
    setTimeout(function () {
      if (pageAlive) createSession();
    }, delay);
  }

  /** uplink 批量上行：50ms 聚合窗口，减少请求数 */
  function flushUplink() {
    if (!session || !session.alive) return;
    if (session.uplinkBuf.length === 0) return;
    var msgs = session.uplinkBuf;
    session.uplinkBuf = [];
    gm({
      method: 'POST',
      timeout: 10000,
      url: '/ws/device-bridge/uplink?bridgeId=' + session.id + '&token=' + session.token,
      data: JSON.stringify({ messages: msgs }),
      onload: function (res) {
        if (res.status === 404) dropSession(true); // 会话过期 → 页面重连重建
      },
      onerror: function () { dropSession(true); },
      ontimeout: function () { dropSession(true); }
    });
  }

  window.addEventListener('message', function (ev) {
    if (ev.origin !== window.location.origin) return;
    var d = ev.data;
    if (!d || d.__silkpulsePage !== true) return;
    if (d.cmd === 'init') {
      pageAlive = true;
      if (session && session.alive) { notifyPage('open'); return; }
      createSession();
      return;
    }
    if (d.cmd === 'close') { pageAlive = false; dropSession(true); return; }
    if (d.cmd === 'send' && session && session.alive && d.msgs) {
      for (var i = 0; i < d.msgs.length; i++) session.uplinkBuf.push(d.msgs[i]);
      if (!session.flushTimer) {
        session.flushTimer = setTimeout(function () {
          if (session) session.flushTimer = null;
          flushUplink();
        }, 50);
      }
    }
  });

  /** ---------- 注入 SDK（GM_addElement 特权通道，免疫页面 CSP script-src） ---------- */
  var k = '__silkpulse_injected__';
  if (window[k]) return;
  window[k] = 1;
  GM_addElement('script', {
    src: '${origin}/sdk.js',
    crossorigin: 'anonymous',
    ${dataAttrs}
  });
})();
`;
}
