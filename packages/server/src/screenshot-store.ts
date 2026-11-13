/**
 * 截图临时存储 —— 内存级短 TTL 引用存储
 *
 * 背景：截图二进制走 exec JSON 通道会被 50 万字符截断丶 base64 膨胀 33%，
 * 改为 SDK 直传 server，exec/API 只返回短引用 URL；
 * 调用方（控制台/AI）拿 URL 后立即读取，无需长期占用内存。
 *
 * 简单性优先：内存 Map + 定时清扫，重启即丢（截图本来就是一次性产物）。
 */

/** 单张截图存活时长：读取方（控制台 dialog / AI 保存）都在秒级完成 */
const TTL_MS = 5 * 60 * 1000;
/** 全局存量上限：防异常设备疯狂截图撑爆内存，超限拒收 */
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
/** 单张上限（对齐 readBody 的 2MB 级别量级） */
const MAX_ITEM_BYTES = 8 * 1024 * 1024;

interface Entry {
  data: Buffer;
  mimeType: string;
  expiresAt: number;
}

const store = new Map<string, Entry>();
let totalBytes = 0;
let counter = 0;

/** 周期清扫过期项（模块级单例，无活跃截图时零成本） */
setInterval(() => {
  const now = Date.now();
  for (const [id, entry] of store) {
    if (entry.expiresAt <= now) {
      totalBytes -= entry.data.length;
      store.delete(id);
    }
  }
}, 60 * 1000);

/** 存入一张截图，返回引用 id */
export function putScreenshot(data: Buffer, mimeType: string): string {
  if (data.length > MAX_ITEM_BYTES) throw new Error(`截图超过单张上限 ${MAX_ITEM_BYTES / 1048576}MB`);
  if (totalBytes + data.length > MAX_TOTAL_BYTES) {
    /** 先清过期再试一次；仍超限则拒收 */
    const now = Date.now();
    for (const [id, entry] of store) {
      if (entry.expiresAt <= now) {
        totalBytes -= entry.data.length;
        store.delete(id);
      }
    }
    if (totalBytes + data.length > MAX_TOTAL_BYTES) throw new Error("截图临时存储已满");
  }
  const id = `shot-${Date.now().toString(36)}-${(++counter).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  store.set(id, { data, mimeType, expiresAt: Date.now() + TTL_MS });
  totalBytes += data.length;
  return id;
}

/** 取一张截图（命中则刷新不存活期；过期/不存在返回 null） */
export function getScreenshot(id: string): { data: Buffer; mimeType: string } | null {
  const entry = store.get(id);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    totalBytes -= entry.data.length;
    store.delete(id);
    return null;
  }
  return { data: entry.data, mimeType: entry.mimeType };
}
