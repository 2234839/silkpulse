/**
 * 同源 iframe 级联桥 —— frame 注册表 + postMessage 路由（Elements 面板 frame 级联）
 *
 * 架构：
 *   顶层页（本文件，唯一消息监听器）
 *   ├─ 同源 iframe A：frame-bridge.js（chobitsu 实例 A）
 *   │   └─ 同源嵌套 iframe B：frame-bridge.js（chobitsu 实例 B，直接 postMessage 到 top）
 *   └─ 控制台（经 ws devtools-relay）
 *
 * 职责：
 * 1. 递归扫描同源 iframe（含嵌套），分配路径化 frameId（f0 / f0/f1），维护注册表
 * 2. 往每个 frame 文档注入 frame-bridge.js（每 frame 一个 chobitsu，懒加载）
 * 3. 命令路由：控制台激活某 frame 后，CDP 命令 postMessage 到对应 frame；
 *    frame 事件回传经 eventSink 交 chobitsu-bridge 透传控制台
 * 4. frame 列表变化时广播控制台（Elements 面板 frame 切换条数据源）
 *
 * 跨域 iframe 不可达（contentDocument 抛异常），由设备树级联（路径 B）覆盖。
 */

/** frame 列表项（广播给控制台切换条） */
export interface FrameInfo {
  /** 路径化 frameId（"" = top，注册表内不含 top） */
  id: string;
  /** 展示标签（src 路径或文档 URL） */
  label: string;
  /** 嵌套深度（top 直接子 frame = 1） */
  depth: number;
}

interface FrameEntry {
  id: string;
  label: string;
  depth: number;
  el: HTMLIFrameElement;
  win: Window;
}

/** postMessage 信封键（与 shared/frame-bridge-script.ts 配对） */
const FRAME_CMD = "__silkpulseFrameCmd";

/** 是否已启动（扫描循环 + 顶层监听器只装一次） */
let started = false;
/** frame 注册表（frameId → entry） */
const frames = new Map<string, FrameEntry>();
/** 当前激活的 frame（"" = top） */
let activeFrameId = "";

/** frame CDP 事件回调（chobitsu-bridge 注册，透传控制台） */
let eventSink: ((frameId: string, message: string) => void) | null = null;
/** frame 就绪回调（激活流程：chobitsu 加载完成，可发 enable 序列） */
let readySink: ((frameId: string) => void) | null = null;
/** frame 列表变化回调（chobitsu-bridge 注册，广播控制台） */
let listSink: ((list: FrameInfo[]) => void) | null = null;

/** server origin（注入 frame-bridge.js script src 用，首次启动时传入） */
let serverOrigin = "";

/** 注册 frame CDP 事件回调（initElementsBridge 时调用） */
export function setFrameEventSink(fn: (frameId: string, message: string) => void): void {
  eventSink = fn;
}

/** 注册 frame 就绪回调 */
export function setFrameReadySink(fn: (frameId: string) => void): void {
  readySink = fn;
}

/** 注册 frame 列表变化回调 */
export function setFrameListSink(fn: (list: FrameInfo[]) => void): void {
  listSink = fn;
}

/** 当前是否有激活的 frame（top 之外）——上层据此抑制 top chobitsu 的事件供给 */
export function isFrameActive(): boolean {
  return activeFrameId !== "";
}

/** 当前激活 frameId（"" = top） */
export function getActiveFrameId(): string {
  return activeFrameId;
}

/** frame 当前文档 URL（同源可读；用于合成 Page.frameNavigated） */
export function getFrameUrl(frameId: string): string {
  try {
    return frames.get(frameId)?.win.location.href ?? "";
  } catch {
    return "";
  }
}

/**
 * 启动 frame 桥（幂等）：装顶层监听器 + 开始扫描
 * 在 Elements 桥首次激活时调用（面板没开时不做任何扫描，零开销）
 */
export function startFrameBridge(origin: string): void {
  serverOrigin = origin || location.origin;
  if (started) return;
  started = true;
  window.addEventListener("message", onTopMessage);

  /** DOM 变化 → 防抖重扫（iframe 增删/嵌套结构变化） */
  let scanTimer: ReturnType<typeof setTimeout> | undefined;
  const observer = new MutationObserver(() => {
    if (scanTimer) clearTimeout(scanTimer);
    scanTimer = setTimeout(rescan, 200);
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
  rescan();
}

/** 递归扫描同源 iframe，注入 frame-bridge.js，更新注册表并广播 */
function rescan(): void {
  const next = new Map<string, FrameEntry>();
  walk(window, "", 0, next);

  /** 列表未变则不广播（label/depth/id 全等才算没变） */
  const prevList = [...frames.values()].map((f) => `${f.id}|${f.label}|${f.depth}`);
  const nextList = [...next.values()].map((f) => `${f.id}|${f.label}|${f.depth}`);
  frames.clear();
  for (const [id, entry] of next) frames.set(id, entry);

  /** 清理失效 frame 的激活态（iframe 被移除/导航后注册表已换新） */
  if (activeFrameId && !frames.has(activeFrameId)) activeFrameId = "";

  if (prevList.join("\n") !== nextList.join("\n")) broadcastFrameList();
}

/** 深度优先遍历同源 frame（含嵌套），收集 + 注入 */
function walk(parentWin: Window, prefix: string, depth: number, out: Map<string, FrameEntry>): void {
  let doc: Document;
  try {
    doc = parentWin.document;
  } catch {
    return;
  }
  const iframes = doc.querySelectorAll("iframe");
  let index = 0;
  for (const el of iframes) {
    const id = prefix ? `${prefix}/f${index}` : `f${index}`;
    index++;
    let win: Window;
    let frameDoc: Document;
    try {
      win = el.contentWindow as Window;
      frameDoc = el.contentDocument as Document;
      /** contentDocument 为 null（尚未加载完成）→ 等 load 后重扫 */
      if (!frameDoc) {
        el.addEventListener("load", () => setTimeout(rescan, 100), { once: true });
        continue;
      }
      if (!win) continue;
    } catch {
      /** 跨域 iframe：contentDocument 访问抛异常，跳过（路径 B 覆盖） */
      continue;
    }

    const entry: FrameEntry = {
      id,
      label: frameLabel(win, el),
      depth: depth + 1,
      el,
      win,
    };
    out.set(id, entry);

    /** 注入 frame-bridge.js（contentWindow 换新即重注入；已注入则跳过） */
    injectFrameBridge(frameDoc, id);

    /** frame 导航后文档重置 → 重扫 + 重注入 */
    el.addEventListener("load", () => setTimeout(rescan, 100), { once: true });

    /** 嵌套 iframe 递归（同一文档内的兄弟 frame 按序编号） */
    walk(win, id, depth + 1, out);
  }
}

/** frame 展示标签：优先自身文档 URL 路径，退化为 iframe src */
function frameLabel(win: Window, el: HTMLIFrameElement): string {
  try {
    const href = win.location.href;
    if (href && !href.startsWith("about:")) return shortPath(href);
  } catch {
    /** 同源校验失败不可能发生在 walk（已通过 contentDocument），防御 */
  }
  const src = el.getAttribute("src") ?? "(inline)";
  return shortPath(src);
}

/** URL 缩短为 path（去 query/fragment，保留目录层级） */
function shortPath(url: string): string {
  try {
    const u = new URL(url, location.href);
    return u.pathname || "/";
  } catch {
    return url;
  }
}

/** 往 frame 文档注入 frame-bridge.js（幂等：contentWindow 标记防重复） */
function injectFrameBridge(doc: Document, id: string): void {
  const win = doc.defaultView;
  if (!win) return;
  try {
    if ((win as unknown as Record<string, unknown>).__silkpulseFrameBridge) return;
  } catch {
    return;
  }
  const script = doc.createElement("script");
  script.src = `${serverOrigin}/frame-bridge.js`;
  /** 异步脚本执行时 document.currentScript 为 null，frame 桥读不到 data-frame-id；
   *  async=false 让脚本同步执行，currentScript 可用且注入顺序确定 */
  script.async = false;
  /** 跨域加载 frame-bridge.js 必须带 crossorigin，否则错误被清洗且部分浏览器拒载 */
  script.crossOrigin = "anonymous";
  script.setAttribute("data-frame-id", id);
  (doc.head ?? doc.body ?? doc.documentElement).appendChild(script);
}

/** 顶层消息监听：只接受注册表内 frame 的回传（event.source 校验防伪造） */
function onTopMessage(event: MessageEvent): void {
  const data = event.data as { __silkpulseFrameEvt?: { frameId?: string; payload?: string; ready?: boolean; error?: string } } | null;
  if (!data || typeof data !== "object" || !data.__silkpulseFrameEvt) return;
  const frameId = data.__silkpulseFrameEvt.frameId ?? "";
  const entry = frames.get(frameId);
  /** source 不在注册表 = 非本页 frame（或已失效）→ 丢弃 */
  if (!entry || event.source !== entry.win) return;

  const evt = data.__silkpulseFrameEvt;
  if (evt.error) {
    console.warn(`[silkpulse] frame ${frameId} 桥加载失败:`, evt.error);
    return;
  }
  if (evt.ready) {
    readySink?.(frameId);
    return;
  }
  if (typeof evt.payload === "string") eventSink?.(frameId, evt.payload);
}

/** 激活指定 frame（"" = top）：
 * 设 activeFrameId 后向 frame 发激活信号，frame 加载 chobitsu 后回报 ready，
 * chobitsu-bridge 的 readySink 接手 enable 序列 + 文档就绪合成 */
export function activateFrame(frameId: string): boolean {
  if (frameId === "") {
    activeFrameId = "";
    return true;
  }
  const entry = frames.get(frameId);
  if (!entry) return false;
  activeFrameId = frameId;
  entry.win.postMessage({ [FRAME_CMD]: { frameId, payload: "__activate__" } }, "*");
  return true;
}

/**
 * 把 CDP 命令路由到激活的 frame
 *
 * 返回 true = 已交给 frame（调用方不要再走顶层 chobitsu）；
 * false = 无激活 frame（顶层 chobitsu 处理）
 */
export function routeCommandToFrame(payload: string): boolean {
  if (!activeFrameId) return false;
  const entry = frames.get(activeFrameId);
  if (!entry) {
    /** frame 已失效：回落 top（激活态清零，chobitsu-bridge 需重新合成 top 文档就绪） */
    activeFrameId = "";
    return false;
  }
  entry.win.postMessage({ [FRAME_CMD]: { frameId: activeFrameId, payload } }, "*");
  return true;
}

/** 广播 frame 列表给控制台（Elements 面板切换条数据源） */
function broadcastFrameList(): void {
  const list: FrameInfo[] = [...frames.values()].map(({ id, label, depth }) => ({
    id,
    label,
    depth,
  }));
  listSink?.(list);
}
