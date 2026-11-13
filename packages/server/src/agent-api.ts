/**
 * Agent 专用 API 路由 —— /api/agent/*
 *
 * 与内部 API (/api/devices/*) 的区别：
 * 1. 返回精简数据：去掉 icon/userAgent/viewport 等元数据，只留 agent 需要的
 * 2. 真正实现 inspect 一键聚合诊断
 * 3. logs/errors/network 支持 ?limit=N 参数
 * 4. exec 支持 ?snapshot=0 禁用快照返回（简单查询不浪费 token）
 * 5. 统一 text/plain 返回（agent 直接读，不解析 JSON）
 *
 * 所有路由复用 handleApiRoute 的鉴权上下文（Authorization 或 ?key=）。
 */

import type { DeviceRegistry } from "./device-registry.js";
import type { AuthContext } from "./auth.js";
import type { Ctx } from "./uws/http-helpers.js";
import { writeResponse } from "./uws/http-helpers.js";
import {
  execOnDevice,
  sendJson,
  sendText,
  readBody,
  buildElementTreeCode,
  buildElementFilterCode,
} from "./api.js";
import { sendSnapshot } from "./snapshot-text.js";
import { maybeGzipResponse } from "./gzip.js";

/**
 * 解析 /api/agent/devices/:id 中的设备 id
 *
 * 支持前缀模糊匹配：完整 id 精确命中优先；否则在当前鉴权可见的设备范围内
 * 取唯一前缀匹配（多个匹配时报错并列出候选，避免 agent 误操作到别的设备）。
 * 返回 null 表示已写回错误响应，调用方直接 return true。
 */
/**
 * 安全区解析 exec 结果 JSON
 *
 * SDK 侧序列化结果有长度截断（超长截图 dataURL 会被截成非法 JSON），
 * 裸 JSON.parse 抛异常会把整个 HTTP 服务进程打崩，这里转成 null 由调用方报 500。
 */
function safeParseExecResult(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function resolveAgentDevice(
  ctx: Ctx,
  registry: DeviceRegistry,
  authCtx: AuthContext,
  idOrPrefix: string,
) {
  /** 完整 id 直接返回 */
  const exact = registry.get(idOrPrefix);
  if (exact) return exact;
  /** 前缀匹配（限定在鉴权可见范围内，防止项目密钥跨项目命中） */
  const projectId = authCtx.role === "project" ? authCtx.projectId : undefined;
  const matched = registry
    .listByProject(projectId)
    .filter((d) => d.id.startsWith(idOrPrefix));
  if (matched.length === 1) return registry.get(matched[0].id)!;
  if (matched.length > 1) {
    sendText(
      ctx,
      `[错误] 设备 id 前缀 "${idOrPrefix}" 匹配到多个: ${matched
        .map((d) => d.id)
        .join(", ")}。请使用完整 id。`,
      400,
    );
    return null;
  }
  sendText(
    ctx,
    `[错误] 设备 ${idOrPrefix} 不在线。先 GET /api/agent/devices 查看在线设备列表。`,
    404,
  );
  return null;
}

/**
 * 处理 /api/agent/* 路由
 * 返回 true 表示已处理，false 表示非 agent 路径
 */
export async function handleAgentApiRoute(
  ctx: Ctx,
  registry: DeviceRegistry,
  authCtx: AuthContext,
): Promise<boolean> {
  const url = ctx.parsedUrl;
  const pathname = url.pathname;
  if (!pathname.startsWith("/api/agent")) return false;

  /** 鉴权：匿名拒绝 */
  if (authCtx.role === "anonymous") {
    sendJson(ctx, { error: "未授权" }, 401);
    return true;
  }

  /** GET /api/agent/devices —— 精简设备列表（只返回 id/url/title/errorCount） */
  if (pathname === "/api/agent/devices" && ctx.method === "GET") {
    const projectId = authCtx.role === "project" ? authCtx.projectId : undefined;
    const devices = registry.listByProject(projectId).map((d) => ({
      id: d.id,
      url: d.url,
      title: d.title,
      errors: d.errorCount,
    }));
    sendJson(ctx, { devices });
    return true;
  }

  /** 解析 /api/agent/devices/:id/xxx */
  const match = pathname.match(/^\/api\/agent\/devices\/([^/]+)(?:\/(.+))?$/);
  if (!match) {
    sendJson(ctx, { error: "Not found" }, 404);
    return true;
  }
  const [, deviceId, action] = match;
  const device = resolveAgentDevice(ctx, registry, authCtx, deviceId);
  if (!device) return true;

  /** limit 参数解析（默认按各类型给合理值） */
  const limitParam = (fallback: number) => {
    const n = Number(url.searchParams.get("limit"));
    return n > 0 ? n : fallback;
  };

  switch (action) {
    /**
     * GET /api/agent/devices/:id/inspect —— 一键诊断聚合
     *
     * 合并 errors + 失败 network + 页面快照为一个 text/plain 文本，
     * agent 一个请求拿到全貌，最高效的诊断入口。
     */
    case "inspect": {
      const errors = device.errors.all().slice(-limitParam(10));
      const failedNetwork = device.network
        .all()
        .filter((n) => n.status === 0 || n.status >= 400)
        .slice(-limitParam(10));
      const snapshotResult = await execOnDevice(
        registry,
        deviceId,
        "return __silkpulse_snapshot()",
      );
      const parts: string[] = [];
      parts.push(`# 诊断报告 — ${device.info.title}\n# ${device.info.url}\n`);
      /** 错误 */
      if (errors.length > 0) {
        parts.push(`## 错误 (${errors.length})\n`);
        for (const e of errors) {
          const source = e.mapped
            ? ` → ${e.mapped.source}:${e.mapped.line}`
            : e.source
              ? ` (${e.source}:${e.line})`
              : "";
          parts.push(`- ${e.message}${source}`);
        }
        parts.push("");
      } else {
        parts.push("## 错误: 无\n");
      }
      /** 失败网络 */
      if (failedNetwork.length > 0) {
        parts.push(`## 失败请求 (${failedNetwork.length})\n`);
        for (const n of failedNetwork) {
          parts.push(`- [${n.method}] ${n.url} → ${n.status}`);
        }
        parts.push("");
      } else {
        parts.push("## 失败请求: 无\n");
      }
      /** 快照 */
      if (snapshotResult.success && snapshotResult.result) {
        parts.push("## 页面快照\n");
        parts.push(sendSnapshot(snapshotResult.result));
      } else {
        parts.push(`## 页面快照: 获取失败 — ${snapshotResult.error}`);
      }
      sendText(ctx, parts.join("\n"));
      return true;
    }

    /**
     * GET /api/agent/devices/:id/snapshot —— 页面快照（text/plain）
     */
    case "snapshot": {
      const result = await execOnDevice(registry, deviceId, "return __silkpulse_snapshot()");
      if (!result.success) {
        sendText(ctx, `[快照失败] ${result.error}`, 500);
        return true;
      }
      sendText(ctx, sendSnapshot(result.result));
      return true;
    }

    /**
     * GET /api/agent/devices/:id/screenshot —— 截图（返回二进制图片）
     *
     * 参数：
     * - idx:    元素 idx（不传则截整个 viewport）
     * - format: jpg（默认）| png | webp
     * - quality: JPEG/WebP 质量 0-1（默认 0.8）
     * - scale:  放大倍数（默认 1）
     *
     * 返回 Content-Type: image/* 的二进制图片，Agent 可直接保存/查看。
     */
    case "screenshot": {
      const idx = url.searchParams.get("idx");
      const format = url.searchParams.get("format") ?? "jpg";
      const quality = url.searchParams.get("quality") ?? "0.8";
      const scale = url.searchParams.get("scale") ?? "1";
      const idxArg = idx ? Number(idx) : "undefined";
      const code = `return await __silkpulse_screenshot(${idxArg}, { format: '${format}', quality: ${quality}, scale: ${scale} })`;
      const result = await execOnDevice(registry, deviceId, code);
      if (!result.success) {
        sendText(ctx, `[截图失败] ${result.error}`, 500);
        return true;
      }
      /** result.result 是 JSON.stringify 后的 dataURL（如 "data:image/jpeg;base64,..."） */
      const dataUrl = result.result ? String(safeParseExecResult(result.result) ?? "") : "";
      if (!dataUrl || !dataUrl.startsWith("data:image/")) {
        /** 带上实际返回预览：空结果常见于设备 WS 重连窗口，真异常则能看到原始值 */
        const preview = dataUrl ? dataUrl.slice(0, 80) : "（空）—— 设备可能正在重连，请重试";
        sendText(ctx, `[截图失败] 返回数据格式异常: ${preview}`, 500);
        return true;
      }
      const meta = dataUrl.match(/^data:image\/(\w+);base64,(.+)$/);
      if (!meta) {
        sendText(ctx, `[截图失败] dataURL 解析失败`, 500);
        return true;
      }
      const mimeType = meta[1] === "jpg" ? "jpeg" : meta[1];
      const binary = Buffer.from(meta[2], "base64");
      writeResponse(
        ctx,
        200,
        {
          "Content-Type": `image/${mimeType}`,
          "Cache-Control": "no-cache",
        },
        binary,
      );
      return true;
    }

    /**
     * GET /api/agent/devices/:id/logs?limit=20 —— console 日志（text/plain）
     *
     * 返回精简文本格式，agent 不需要解析 JSON。
     */
    case "logs": {
      const logs = device.logs.all().slice(-limitParam(20));
      if (logs.length === 0) {
        sendText(ctx, "[无日志]");
        return true;
      }
      const text = logs.map((l) => `[${l.type}] ${l.message}`).join("\n");
      sendText(ctx, text);
      return true;
    }

    /**
     * GET /api/agent/devices/:id/errors?limit=10 —— 错误（text/plain）
     */
    case "errors": {
      const errors = device.errors.all().slice(-limitParam(10));
      if (errors.length === 0) {
        sendText(ctx, "[无错误]");
        return true;
      }
      const text = errors
        .map((e) => {
          const source = e.mapped
            ? ` → ${e.mapped.source}:${e.mapped.line}`
            : e.source
              ? ` (${e.source}:${e.line})`
              : "";
          return `${e.message}${source}`;
        })
        .join("\n");
      sendText(ctx, text);
      return true;
    }

    /**
     * GET /api/agent/devices/:id/network?limit=10 —— 网络请求（text/plain）
     */
    case "network": {
      const entries = device.network.all().slice(-limitParam(10));
      if (entries.length === 0) {
        sendText(ctx, "[无网络请求]");
        return true;
      }
      const text = entries
        .map((n) => {
          const status = n.status === 0 ? "FAIL" : String(n.status);
          return `[${n.method}] ${n.url} → ${status} ${n.duration}ms`;
        })
        .join("\n");
      sendText(ctx, text);
      return true;
    }

    /**
     * POST /api/agent/devices/:id/exec —— 执行 JS
     *
     * 支持 ?snapshot=0 禁用快照返回（默认开启），减少不必要输出。
     * 返回 JSON：{ success, result, error, logs, snapshot? }
     */
    case "exec": {
      if (ctx.method !== "POST") {
        sendJson(ctx, { error: "需要 POST" }, 405);
        return true;
      }
      const wantSnapshot = url.searchParams.get("snapshot") !== "0";
      const { body, oversize } = await readBody(ctx);
      if (oversize) {
        sendJson(ctx, { error: "body 超过 2MB 上限" }, 413);
        return true;
      }
      let parsed: { code?: string };
      try {
        parsed = JSON.parse(body);
      } catch {
        sendJson(ctx, { error: "body 必须是 JSON" }, 400);
        return true;
      }
      if (!parsed.code) {
        sendJson(ctx, { error: "缺少 code 字段" }, 400);
        return true;
      }
      const result = await execOnDevice(registry, deviceId, parsed.code);
      /** 精简返回：去掉 resultValue（agent 只需 result 字符串），可选去掉 snapshot */
      const agentResult: {
        success: boolean;
        result?: string;
        error?: string;
        logs?: string[];
        snapshot?: string;
      } = {
        success: result.success,
        result: result.result,
        error: result.error,
        logs: result.logs,
      };
      if (wantSnapshot && result.success && result.snapshotText) {
        agentResult.snapshot = sendSnapshot(result.snapshotText);
      }
      sendJson(ctx, agentResult);
      return true;
    }

    /**
     * GET /api/agent/devices/:id/element/tree?idx=N —— DOM 树（JSON）
     *
     * 透传 exec 结果（与内部 API 一致，因为 agent 需要结构化数据操作元素）。
     */
    case "element/tree": {
      const parentIdx = url.searchParams.get("idx");
      const shadow = url.searchParams.get("shadow") === "1";
      const filter = url.searchParams.get("filter")?.trim();
      const code = filter
        ? buildElementFilterCode(filter)
        : buildElementTreeCode(parentIdx ? Number(parentIdx) : null, shadow);
      const result = await execOnDevice(registry, deviceId, code);
      if (!result.success) {
        sendJson(ctx, { error: result.error }, 500);
        return true;
      }
      const { body: respBody, headers } = maybeGzipResponse(
        { headers: ctx.headers },
        result.result ?? "[]",
        {
          "Content-Type": "application/json; charset=utf-8",
          "Access-Control-Allow-Origin": "*",
        },
      );
      writeResponse(ctx, 200, headers, respBody);
      return true;
    }

    /**
     * GET /api/agent/devices/:id/component/tree —— 组件树（JSON）
     *
     * 内部调 __silkpulse_devtools_tree()，返回 { framework, tree } 或 { error }。
     * agent 按组件名（React displayName / Vue name）在树中定位，拿 idx 后调
     * component/inspect 读全量数据，不需要自己拼 exec JS。
     */
    case "component/tree": {
      const result = await execOnDevice(
        registry,
        deviceId,
        "return await __silkpulse_devtools_tree()",
      );
      if (!result.success) {
        sendJson(ctx, { error: result.error }, 500);
        return true;
      }
      sendJson(ctx, JSON.parse(result.result ?? "{}"));
      return true;
    }

    /**
     * GET /api/agent/devices/:id/component/inspect?idx=N —— 单组件全量数据（JSON）
     *
     * 内部调 __silkpulse_devtools_inspect(idx)，返回 { framework, name, id,
     * props, state, hooks? } 或 { error }。idx 为 snapshot 元素 idx（组件本身
     * 或其内部任何 DOM 均可，SDK 侧自动取最近组件）。
     */
    case "component/inspect": {
      const idx = Number(url.searchParams.get("idx"));
      if (!Number.isInteger(idx) || idx < 0) {
        sendJson(ctx, { error: "缺少或非法 idx 参数（snapshot 元素 idx）" }, 400);
        return true;
      }
      const result = await execOnDevice(
        registry,
        deviceId,
        `return await __silkpulse_devtools_inspect(${idx})`,
      );
      if (!result.success) {
        sendJson(ctx, { error: result.error }, 500);
        return true;
      }
      sendJson(ctx, JSON.parse(result.result ?? "{}"));
      return true;
    }

    default:
      sendText(ctx, `[错误] 未知的 agent 操作: ${action}`, 404);
      return true;
  }
}
