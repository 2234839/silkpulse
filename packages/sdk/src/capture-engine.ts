/**
 * 截图引擎 —— 基于 @zumer/snapdom 的统一截图入口
 *
 * 设计说明（曾评估 Chrome HTML-in-Canvas API 作为快路径，实测否决）：
 * drawElementImage / captureElementImage 在 Chrome 155 实测均要求
 * 「目标元素必须是 canvas 的最近祖先后代」——该 API 是把 DOM 搬进
 * canvas 内部布局的渲染 API，不是元素截图 API。用它截页面元素
 * 必须 reparent 目标节点，会瞬间破坏页面布局，不适合无感截图场景。
 * 相关探针脚本：scripts/probe-remote-html-in-canvas.mjs。
 *
 * 统一入口的意义：未来若出现真正可用的原生元素捕获 API，
 * 只需在此文件加快路径，调用方（screen-capture/exec-runner）不动。
 */

/** 截图选项 */
export interface CaptureOptions {
  /** 截图宽度（viewport 模式用，不传则取 target 的 bounding rect） */
  width?: number;
  /** 截图高度（viewport 模式用，不传则取 target 的 bounding rect） */
  height?: number;
  /** 背景色，默认 '#ffffff' */
  backgroundColor?: string;
  /** 缩放倍率，默认 1 */
  scale?: number;
  /** 是否截取视口（viewport 模式） */
  viewport?: boolean;
}

/**
 * per-capture plugin：克隆期布局保真
 *
 * 1) truncate 溢出：snapdom 对 flex/grid 子项做 min-width:0，但当子项
 *    white-space:nowrap（如 Tailwind truncate）时被跳过，导致
 *    overflow:hidden + text-overflow:ellipsis 失效、文字溢出容器。
 *    只对「截断型」元素注入 min-width:0；不能全量 `* { min-width:0 }`
 *    （会压窄 flex 子项造成额外失真）。
 *
 * 2) 换行判定漂移：SVG 栅格化会对克隆 DOM 重新排版，字体度量与活 DOM
 *    逐字一致（已实测），但亚像素舍入方向可能不同。大量真实 UI 的文本
 *    裕量恰在 ±0.5px 内（活 DOM 的"放得下"本身就是舍入产物），重排后
 *    差零点几像素就被判换行，按钮/标签文字折行、与浏览器所见不符。
 *    修法是把活 DOM 已测得的换行事实固定进克隆：实测单行放得下
 *    （临时 nowrap 测自然宽度 ≤ clientWidth）的元素设 white-space:nowrap。
 *    真实换行的元素自然宽度 > 可用宽度，不会被 pin，保持原换行。
 */
const layoutFidelityPlugin = {
  name: "fix-min-width",
  afterClone(ctx: {
    clone?: HTMLElement | SVGElement | null;
    element?: Element | null;
  }) {
    if (!ctx.clone) return;
    const walk = (src: Element | null, dst: Element) => {
      const cs = src ? getComputedStyle(src) : null;
      if (cs && cs.overflowX === "hidden" && cs.textOverflow === "ellipsis") {
        (dst as HTMLElement).style.minWidth = "0";
      }
      if (src instanceof HTMLElement && dst instanceof HTMLElement) {
        const prevWs = src.style.whiteSpace;
        src.style.whiteSpace = "nowrap";
        const naturalWidth = src.scrollWidth;
        src.style.whiteSpace = prevWs;
        if (naturalWidth <= src.clientWidth + 1) {
          dst.style.whiteSpace = "nowrap";
        }
      }
      const srcKids = src?.children;
      if (!srcKids) return;
      const n = Math.min(srcKids.length, dst.children.length);
      for (let i = 0; i < n; i++) walk(srcKids[i], dst.children[i]);
    };
    walk(ctx.element ?? null, ctx.clone);
  },
};

/**
 * 计算目标 canvas 尺寸
 */
function computeSize(target: Element, opts: CaptureOptions): { width: number; height: number } {
  const scale = opts.scale ?? 1;

  if (opts.viewport) {
    const vw = document.documentElement.clientWidth;
    const vh = window.innerHeight;
    return {
      width: Math.round((opts.width ?? vw) * scale),
      height: Math.round((opts.height ?? vh) * scale),
    };
  }

  if (opts.width != null && opts.height != null) {
    return {
      width: Math.round(opts.width * scale),
      height: Math.round(opts.height * scale),
    };
  }

  const rect = target.getBoundingClientRect();
  return {
    width: Math.round(rect.width * scale),
    height: Math.round(rect.height * scale),
  };
}

/**
 * 截取指定元素的截图，返回 Canvas（SnapDOM 实现）
 *
 * @param target 目标 DOM 元素
 * @param opts 截图选项
 */
export async function captureElement(
  target: Element,
  opts: CaptureOptions = {},
): Promise<HTMLCanvasElement> {
  const { snapdom } = await import("@zumer/snapdom");

  const backgroundColor = opts.backgroundColor ?? "#ffffff";
  const size = computeSize(target, opts);

  if (opts.viewport) {
    return snapdom.toCanvas(target, {
      width: size.width,
      height: size.height,
      backgroundColor,
      fast: true,
      clip: "viewport",
      plugins: [layoutFidelityPlugin],
    });
  }

  return snapdom.toCanvas(target, {
    backgroundColor,
    fast: true,
    scale: opts.scale ?? 1,
    plugins: [layoutFidelityPlugin],
    /**
     * 整页截图（body/documentElement）钳制到视口宽度：
     * 页面存在横向溢出时 scrollWidth > clientWidth，不钳制会把溢出内容
     * 全部截进画布，画布比用户所见宽，视觉上文字换行/大小全部失真。
     * clip 只裁输出范围，不影响排版，因此换行位置与浏览器所见一致。
     */
    clip:
      target === document.body || target === document.documentElement
        ? {
            x: 0,
            y: 0,
            width: document.documentElement.clientWidth,
            height: Math.max(
              document.documentElement.scrollHeight,
              window.innerHeight,
            ),
          }
        : undefined,
  });
}
