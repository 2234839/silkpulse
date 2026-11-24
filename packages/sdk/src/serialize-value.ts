/**
 * 结构化序列化器 —— 把任意 JS 值转为 SerializedValue 节点树
 *
 * 用于 exec 返回值的可交互对象树展示（类似 DevTools console）。
 *
 * 核心设计（对齐 Chrome DevTools Runtime domain 的 RemoteObject + getProperties 模型）：
 * - 一次性序列化只展开浅层（MAX_DEPTH）且每个容器最多带 MAX_CHILDREN 个子项，
 *   未带出的部分标记 lazy，前端展开时再经 exec 调用 getSerializedChildren 分页拉取
 * - 被截断的容器登记到 objectStore（WeakRef），靠 objectId 在后续 exec 中重新取到原对象
 * - 首次序列化有时间预算，window / 大 DOM 对象 / 巨型 Map 这类值不会拖死目标页面主线程
 * - 循环引用用 refId 标记，不再递归
 *
 * eager 全量深序列化会在目标页主线程触发成千上万个 getter、物化巨型容器，
 * 是把被调试页面卡死的直接来源，所以这里一律惰性。
 */

import type { SerializedValue, SerializedProperty, SerializedChildrenPage } from "@silkpulse/shared";

/** 首次序列化的展开深度（根为 0）：到达此深度的容器只给预览，等前端展开再拉 */
const MAX_DEPTH = 2;

/** 单个容器一次最多返回的子项数（数组元素 / 对象属性 / Map 条目） */
const MAX_CHILDREN = 200;

/** 单次序列化节点总数安全阀 */
const MAX_NODES = 5000;

/** 首次序列化的时间预算（ms），超时后剩余子项留给按需加载 */
const TIME_BUDGET_MS = 300;

/** objectStore 最多登记的对象数，超出后淘汰最早登记的（FIFO） */
const OBJECT_STORE_MAX = 2000;

/** 序列化上下文（在一次序列化调用中共享） */
interface SerializeContext {
  /** 祖先链：当前递归路径上的对象 → refId（用于检测循环引用） */
  seen: WeakMap<object, number>;
  /** 已创建的节点数（安全阀） */
  nodeCount: number;
  /** 截止时间（performance.now 口径），超过后不再继续取子项 */
  deadline: number;
}

/** 带子项总数的序列化结果 */
interface Sized {
  node: SerializedValue;
  /** 容器的子项总数（数组长度 / 属性总数），非容器为 0 */
  total: number;
}

/** 容器种类 */
type ContainerKind = "array" | "set" | "map" | "object";

/* ==================== 对象登记表（按需加载的锚点） ==================== */

/** objectId → 原对象的引用；支持 WeakRef 的环境不阻止 GC，对象被回收后按需加载返回 null */
const objectStore = new Map<number, { deref: () => object | undefined }>();

/** 原对象 → objectId，保证同一对象拿到稳定 id */
const idByObject = new WeakMap<object, number>();

/** 下一个 objectId */
let nextObjectId = 1;

/** 老环境没有 WeakRef 时退回强引用，靠 OBJECT_STORE_MAX 的 FIFO 上限兜底内存 */
const weakRefSupported = typeof WeakRef === "function";

/**
 * 登记对象并返回其 objectId（同一对象重复调用返回同一 id）
 */
function registerObject(obj: object): number {
  const existing = idByObject.get(obj);
  if (existing !== undefined) return existing;
  const id = nextObjectId++;
  idByObject.set(obj, id);
  objectStore.set(id, weakRefSupported ? new WeakRef(obj) : { deref: () => obj });
  if (objectStore.size > OBJECT_STORE_MAX) {
    const oldest = objectStore.keys().next();
    if (!oldest.done) objectStore.delete(oldest.value);
  }
  return id;
}

/* ==================== 主入口 ==================== */

/**
 * 浅层序列化入口：只展开 MAX_DEPTH 层，其余标记 lazy 等前端按需拉取
 */
export function toSerializedValue(val: unknown): SerializedValue {
  return serialize(val, newContext(performance.now() + TIME_BUDGET_MS), 0).node;
}

/**
 * 按需加载某个容器的下一页子项
 *
 * 前端展开 lazy 节点时经 exec 调用；对象已被 GC 或超出登记上限时返回 null。
 * 子项值一律为浅层预览（再往下仍按需），所以单次开销恒定。
 */
export function getSerializedChildren(objectId: number, offset: number): SerializedChildrenPage | null {
  const obj = objectStore.get(objectId)?.deref();
  if (!obj) return null;
  const ctx = newContext(Number.POSITIVE_INFINITY);
  const id = registerObject(obj);
  ctx.seen.set(obj, id);
  try {
    const page = serializeContainer(obj, ctx, id, MAX_DEPTH - 1, offset, MAX_CHILDREN);
    const brought = childCount(page.node);
    return {
      properties: page.node.properties,
      elements: page.node.elements,
      total: page.total,
      nextOffset: offset + brought < page.total ? offset + brought : undefined,
    };
  } finally {
    ctx.seen.delete(obj);
  }
}

/** 新建序列化上下文 */
function newContext(deadline: number): SerializeContext {
  return { seen: new WeakMap(), nodeCount: 0, deadline };
}

/** 节点已带出的子项数 */
function childCount(node: SerializedValue): number {
  return (node.properties?.length ?? 0) + (node.elements?.length ?? 0);
}

/**
 * 内部递归实现
 */
function serialize(val: unknown, ctx: SerializeContext, depth: number): Sized {
  /** 安全阀：节点数超限停止递归 */
  if (ctx.nodeCount++ > MAX_NODES) {
    return { node: { type: "unknown", preview: "…(节点数超限 " + MAX_NODES + ")" }, total: 0 };
  }

  /** 基本类型直接返回 */
  if (val === null) return { node: { type: "null", preview: "null", value: "null" }, total: 0 };
  if (val === undefined)
    return { node: { type: "undefined", preview: "undefined", value: "undefined" }, total: 0 };
  if (typeof val === "string")
    return { node: { type: "string", preview: `"${truncate(val, 100)}"`, value: val }, total: 0 };
  if (typeof val === "number")
    return { node: { type: "number", preview: String(val), value: val }, total: 0 };
  if (typeof val === "boolean")
    return { node: { type: "boolean", preview: String(val), value: val }, total: 0 };
  if (typeof val === "bigint")
    return { node: { type: "bigint", preview: `${val}n`, value: String(val) }, total: 0 };
  if (typeof val === "symbol") return { node: { type: "symbol", preview: val.toString() }, total: 0 };

  /** function */
  if (typeof val === "function") {
    const name = (val as { name?: string }).name || "anonymous";
    const isAsync = val.constructor?.name === "AsyncFunction";
    const isGen = val.constructor?.name === "GeneratorFunction";
    const prefix = isAsync ? "async " : isGen ? "function* " : "ƒ ";
    return {
      node: { type: "function", preview: `${prefix}${name}()`, constructorName: "Function" },
      total: 0,
    };
  }

  /** 到此一定是 object，做循环引用检测 */
  const obj = val as object;

  /** 循环引用检测：如果这个对象在当前祖先链上 → 标记 [Circular] */
  const ancestorRefId = ctx.seen.get(obj);
  if (ancestorRefId !== undefined) {
    return {
      node: { type: "object", preview: `[Circular refId:${ancestorRefId}]`, refId: ancestorRefId },
      total: 0,
    };
  }

  const id = registerObject(obj);
  ctx.seen.set(obj, id);
  try {
    return serializeObject(val, ctx, id, depth);
  } finally {
    /** 退出祖先链 */
    ctx.seen.delete(obj);
  }
}

/**
 * 序列化对象/数组/特殊类型
 */
function serializeObject(val: unknown, ctx: SerializeContext, id: number, depth: number): Sized {
  /** Date */
  if (val instanceof Date) {
    return {
      node: { type: "date", preview: val.toISOString(), constructorName: "Date", refId: id },
      total: 0,
    };
  }

  /** RegExp */
  if (val instanceof RegExp) {
    return {
      node: { type: "regexp", preview: val.toString(), constructorName: "RegExp", refId: id },
      total: 0,
    };
  }

  /** Error：只带 message / stack 两个固定字段（读取廉价，其余自有属性暂不展开） */
  if (val instanceof Error) {
    const props: SerializedProperty[] = [
      { key: "message", value: serialize(val.message, ctx, depth + 1).node },
      { key: "stack", value: serialize(val.stack, ctx, depth + 1).node },
    ];
    return {
      node: {
        type: "error",
        preview: `${val.name}: ${val.message}`,
        properties: props,
        constructorName: val.name,
        refId: id,
      },
      total: 0,
    };
  }

  /** WeakMap / WeakSet（不可遍历） */
  if (val instanceof WeakMap) {
    return {
      node: {
        type: "weakmap",
        preview: "WeakMap { … }",
        constructorName: "WeakMap",
        refId: id,
      },
      total: 0,
    };
  }
  if (val instanceof WeakSet) {
    return {
      node: {
        type: "weakset",
        preview: "WeakSet { … }",
        constructorName: "WeakSet",
        refId: id,
      },
      total: 0,
    };
  }

  /** Promise */
  if (val instanceof Promise) {
    return {
      node: {
        type: "promise",
        preview: "Promise { <pending> }",
        constructorName: "Promise",
        refId: id,
      },
      total: 0,
    };
  }

  /** DOM Element：只读 4 个固定字段，不枚举属性（DOM 对象属性上千个） */
  if (val instanceof Element) {
    const el = val;
    const tag = el.tagName.toLowerCase();
    const idAttr = el.id ? `#${el.id}` : "";
    const cls =
      typeof el.className === "string" && el.className
        ? "." + el.className.trim().split(/\s+/).slice(0, 3).join(".")
        : "";
    const text = el.textContent?.trim().slice(0, 30);
    const props: SerializedProperty[] = [
      { key: "tagName", value: serialize(tag.toUpperCase(), ctx, depth + 1).node },
      { key: "id", value: serialize(el.id, ctx, depth + 1).node },
      { key: "className", value: serialize(el.className, ctx, depth + 1).node },
      { key: "innerHTML", value: serialize(el.innerHTML?.slice(0, 200), ctx, depth + 1).node },
    ];
    return {
      node: {
        type: "element",
        preview: `<${tag}${idAttr}${cls}>${text ? " " + truncate(text, 30) : ""}</${tag}>`,
        properties: props,
        constructorName: el.constructor?.name || tag.toUpperCase(),
        refId: id,
      },
      total: 0,
    };
  }

  /** Text Node */
  if (val instanceof Text) {
    const text = val.textContent || "";
    return {
      node: {
        type: "textnode",
        preview: `#text "${truncate(text, 50)}"`,
        constructorName: "Text",
        refId: id,
      },
      total: 0,
    };
  }

  /** Event */
  if (typeof Event !== "undefined" && val instanceof Event) {
    return {
      node: {
        type: "event",
        preview: `[${val.constructor?.name || "Event"} type=${val.type}]`,
        constructorName: val.constructor?.name || "Event",
        refId: id,
      },
      total: 0,
    };
  }

  /** 数组 / TypedArray / Map / Set / 普通对象：容器统一走分页序列化 */
  return serializeContainer(val, ctx, id, depth, 0, MAX_CHILDREN);
}

/**
 * 容器分页序列化（Map / Set / Array / TypedArray / 普通对象共用）
 *
 * 从 start 起最多取 limit 个子项；未带出的部分用 lazy 标记，交给 getSerializedChildren 续拉。
 * 深度到达 MAX_DEPTH 时直接返回空壳（只带预览），不触碰任何子项的值。
 */
function serializeContainer(
  val: unknown,
  ctx: SerializeContext,
  id: number,
  depth: number,
  start: number,
  limit: number,
): Sized {
  const kind = containerKind(val);
  const total =
    kind === "array"
      ? (val as { length: number }).length
      : kind === "object"
        ? -1
        : (val as Set<unknown>).size;

  const node = baseNode(val, kind, id);

  /** 空壳：超过展开深度，只给预览（不收集属性名，更不读值） */
  if (depth >= MAX_DEPTH) {
    return {
      node: { ...node, preview: containerPreview(val, kind), objectId: id, lazy: true },
      total: 0,
    };
  }

  /** 对象的属性名列表（只记 key，不读值；Proxy 的 ownKeys 抛错时降级为空） */
  const entries = kind === "object" ? safeCollectEntries(val) : [];
  const realTotal = total < 0 ? entries.length : total;

  const end = Math.min(realTotal, start + limit);
  const properties: SerializedProperty[] = [];
  const elements: SerializedValue[] = [];
  for (let i = start; i < end; i++) {
    /** 预算用尽：剩余子项留给按需加载 */
    if (ctx.nodeCount > MAX_NODES || performance.now() > ctx.deadline) break;
    const item = readChild(val, kind, entries, i);
    let value: SerializedValue;
    try {
      /** 对象属性在此才真正读值（触发 getter） */
      value = serialize(item.read ? item.read() : item.value, ctx, depth + 1).node;
    } catch {
      value = { type: "unknown", preview: "[getter throws]" };
    }
    if (kind === "array" || kind === "set") {
      elements.push(value);
    } else {
      properties.push({
        key: item.key,
        value,
        isGetter: item.isGetter,
        isSymbol: item.isSymbol,
        inherited: item.inherited,
      });
    }
  }

  const brought = properties.length + elements.length;
  return {
    node: {
      ...node,
      preview: containerPreview(val, kind),
      ...(kind === "array" || kind === "set" ? { elements } : { properties }),
      /** 仍有未带出的子项 → lazy，前端展开时续拉 */
      ...(start + brought < realTotal ? { objectId: id, lazy: true } : {}),
    },
    total: realTotal,
  };
}

/** 收集属性名，Proxy 等异常对象抛错时降级为空列表 */
function safeCollectEntries(val: unknown): Entry[] {
  try {
    return collectEntries(val);
  } catch {
    return [];
  }
}

/** 判断容器种类（调用方已排除 Date/RegExp/Error/Element 等特殊类型） */
function containerKind(val: unknown): ContainerKind {
  if (val instanceof Map) return "map";
  if (val instanceof Set) return "set";
  if (Array.isArray(val) || ArrayBuffer.isView(val)) return "array";
  return "object";
}

/** 读取容器第 i 个子项 */
function readChild(val: unknown, kind: ContainerKind, entries: Entry[], i: number): Entry {
  switch (kind) {
    case "array":
      return { key: "", value: (val as { [i: number]: unknown })[i] };
    case "set":
      return { key: "", value: nthOfIterable(val as Set<unknown>, i) };
    case "map": {
      const [k, v] = nthOfIterable((val as Map<unknown, unknown>).entries(), i);
      return { key: formatKey(k), value: v };
    }
    default:
      return entries[i];
  }
}

/** 可迭代对象的第 n 项（线性跳过，不物化整个集合） */
function nthOfIterable<T>(iterable: Iterable<T>, n: number): T {
  let idx = 0;
  for (const item of iterable) {
    if (idx++ === n) return item;
  }
  throw new RangeError("index out of range");
}

/** 对象的一个属性描述（只记 key，读值推迟到真正要序列化时） */
interface Entry {
  /** 属性名 */
  key: string;
  /** 直接可读的值（数组元素 / Set 元素 / Map 值） */
  value?: unknown;
  /** 延迟读取（对象属性：读取即触发 getter） */
  read?: () => unknown;
  /** 是否是 accessor（getter） */
  isGetter?: boolean;
  /** 是否是 Symbol key */
  isSymbol?: boolean;
  /** 是否来自原型链 */
  inherited?: boolean;
}

/**
 * 收集普通对象的全部属性描述（不读取任何属性值）
 *
 * 顺序：自身可枚举 → 自身不可枚举 → Symbol → 原型链（最多 3 层，跳过 Object.prototype）。
 * 只拿 key 列表很廉价；真正读值发生在 serializeContainer 的分页循环里。
 */
function collectEntries(val: unknown): Entry[] {
  const obj = val as object;
  const entries: Entry[] = [];
  const seenKeys = new Set<string>();
  const push = (key: string, owner: object, inherited: boolean) => {
    seenKeys.add(key);
    entries.push({
      key,
      read: () => Reflect.get(obj, key),
      isGetter: !!Object.getOwnPropertyDescriptor(owner, key)?.get,
      inherited,
    });
  };

  /** 自身可枚举属性 */
  for (const k of Object.keys(obj)) {
    if (!seenKeys.has(k)) push(k, obj, false);
  }
  /** 自身不可枚举属性（Web API 对象如 Navigator/Location 的属性大多在此） */
  for (const k of Object.getOwnPropertyNames(obj)) {
    if (!seenKeys.has(k)) push(k, obj, false);
  }
  /** Symbol 属性 */
  for (const s of Object.getOwnPropertySymbols(obj)) {
    const key = s.toString();
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      entries.push({
        key: s.description || key,
        read: () => Reflect.get(obj, s),
        isGetter: !!Object.getOwnPropertyDescriptor(obj, s)?.get,
        isSymbol: true,
        inherited: false,
      });
    }
  }
  /**
   * 原型链属性（最多遍历 3 层）
   *
   * 很多 Web API 对象（navigator, location, history 等）的属性定义在原型链上，
   * 需要遍历原型链才能采集到。Object.prototype 的方法对所有对象都一样，不采集。
   */
  let proto = Object.getPrototypeOf(obj);
  let protoDepth = 0;
  while (proto && protoDepth < 3 && proto !== Object.prototype) {
    try {
      for (const k of Object.getOwnPropertyNames(proto)) {
        if (k === "constructor") continue;
        if (!seenKeys.has(k)) push(k, proto, true);
      }
    } catch {
      /** 安全降级 */
    }
    proto = Object.getPrototypeOf(proto);
    protoDepth++;
  }
  return entries;
}

/** 容器节点的基础字段（不含子项与 lazy 标记） */
function baseNode(val: unknown, kind: ContainerKind, id: number): SerializedValue {
  const ctorName = ctorNameOf(val);
  switch (kind) {
    case "array":
      return {
        type: "array",
        preview: "",
        length: (val as { length: number }).length,
        constructorName: Array.isArray(val) ? "Array" : ctorName,
        refId: id,
      };
    case "set":
      return {
        type: "set",
        preview: "",
        length: (val as Set<unknown>).size,
        constructorName: "Set",
        refId: id,
      };
    case "map":
      return {
        type: "map",
        preview: "",
        length: (val as Map<unknown, unknown>).size,
        constructorName: "Map",
        refId: id,
      };
    default:
      return {
        type: "object",
        preview: "",
        constructorName: !ctorName || ctorName === "Object" ? undefined : ctorName,
        refId: id,
      };
  }
}

/** 构造函数名（Proxy 等异常对象读取失败时返回 undefined） */
function ctorNameOf(val: unknown): string | undefined {
  try {
    return (val as { constructor?: { name?: string } }).constructor?.name;
  } catch {
    return undefined;
  }
}

/**
 * 容器预览（一行摘要，只读前 3 个自有属性，不递归）
 */
function containerPreview(val: unknown, kind: ContainerKind): string {
  switch (kind) {
    case "array": {
      const arr = val as { length: number; [i: number]: unknown };
      const len = arr.length;
      const name = Array.isArray(val) ? "Array" : ctorNameOf(val) || "Array";
      if (ArrayBuffer.isView(val)) return `${name}(${len})`;
      const head = previewIndices(arr, Math.min(len, 3));
      return `${name}(${len}) [${head}${len > 3 ? ", …" : ""}]`;
    }
    case "set":
      return `Set(${(val as Set<unknown>).size})`;
    case "map":
      return `Map(${(val as Map<unknown, unknown>).size})`;
    default: {
      const ctorName = ctorNameOf(val);
      const prefix = !ctorName || ctorName === "Object" ? "{" : `${ctorName} {`;
      const keys = safeKeys(val);
      const body = keys
        .slice(0, 3)
        .map((k) => {
          try {
            return `${k}: ${previewOne((val as Record<string, unknown>)[k])}`;
          } catch {
            return `${k}: …`;
          }
        })
        .join(", ");
      return `${prefix} ${body}${keys.length > 3 ? ", …" : ""} }`;
    }
  }
}

/** 安全取自身可枚举 key 列表 */
function safeKeys(val: unknown): string[] {
  try {
    return Object.keys(val as object);
  } catch {
    return [];
  }
}

/** 数组前 n 个元素的预览片段 */
function previewIndices(arr: { [i: number]: unknown }, n: number): string {
  const parts: string[] = [];
  for (let i = 0; i < n; i++) {
    try {
      parts.push(previewOne(arr[i]));
    } catch {
      parts.push("…");
    }
  }
  return parts.join(", ");
}

/** 单个值的预览（一行摘要） */
function previewOne(val: unknown): string {
  if (val === null) return "null";
  if (val === undefined) return "undefined";
  const t = typeof val;
  if (typeof val === "string") return `"${truncate(val, 30)}"`;
  if (t === "number" || t === "boolean" || t === "bigint") return String(val);
  if (t === "function") return `ƒ ${(val as { name?: string }).name || ""}()`;
  if (Array.isArray(val)) return `Array(${val.length})`;
  if (t === "object") {
    const ctorName = ctorNameOf(val);
    if (ctorName && ctorName !== "Object") return ctorName;
    return "{…}";
  }
  return String(val);
}

/** 格式化 Map key */
function formatKey(k: unknown): string {
  if (typeof k === "string") return k;
  if (typeof k === "number") return String(k);
  if (typeof k === "symbol") return k.toString();
  return String(k);
}

/** 截断字符串 */
function truncate(s: string | null | undefined, max: number): string {
  if (!s) return "";
  return s.length > max ? s.slice(0, max) + "…" : s;
}
