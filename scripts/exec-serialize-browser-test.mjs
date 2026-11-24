/**
 * exec 结果序列化器真实浏览器测试 —— puppeteer-core + 系统 chromium
 *
 * 验证惰性序列化在真实浏览器里不会把页面卡死：
 * window / 大数组 / 巨型 Map / 循环引用 / 抛错 getter / Proxy 陷阱 / 大 DOM 树，
 * 以及展开时的按需加载链路（getSerializedChildren）。
 *
 * 用法：node scripts/exec-serialize-browser-test.mjs
 */
import puppeteer from "puppeteer-core";
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** 探测 chromium 可执行文件 */
function detectChromium() {
  if (process.env.CHROMIUM_PATH) return process.env.CHROMIUM_PATH;
  for (const name of ["chromium-browser", "chromium", "google-chrome", "google-chrome-stable"]) {
    const dir = (process.env.PATH ?? "").split(":");
    for (const d of dir) {
      const p = path.join(d, name);
      if (fs.existsSync(p)) return p;
    }
  }
  throw new Error("未找到 chromium，请设置 CHROMIUM_PATH");
}

const PASS = "\x1b[32m✓\x1b[0m";
const FAIL = "\x1b[31m✗\x1b[0m";
let failed = 0;
function check(name, ok, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? PASS : FAIL} ${name}${detail ? `  ${detail}` : ""}`);
}

/** 序列化器源码 → 浏览器 IIFE 包（每次测试现打，保证测的是当前源码）
 *  经 /tmp 下的入口文件再导出：sdk 包按 CJS 判定，直接打包不会挂全局名 */
const repoRoot = path.resolve(new URL("..", import.meta.url).pathname);
const entry = "/tmp/silkpulse-exec-serialize-entry.ts";
fs.writeFileSync(
  entry,
  `import { toSerializedValue, getSerializedChildren } from "${repoRoot}/packages/sdk/src/serialize-value.ts";
globalThis.S = { toSerializedValue, getSerializedChildren };
`,
);
const bundle = execSync(
  `bun build ${entry} --format iife --outfile /tmp/silkpulse-exec-serialize-test.js >/dev/null && cat /tmp/silkpulse-exec-serialize-test.js`,
  { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
);
const browser = await puppeteer.launch({
  executablePath: detectChromium(),
  headless: true,
  args: ["--no-sandbox", "--disable-gpu"],
});
const page = await browser.newPage();
const pageErrors = [];
page.on("pageerror", (e) => pageErrors.push(String(e)));
await page.setContent("<!doctype html><html><body><div id=app></div></body></html>");
await page.addScriptTag({ content: bundle });

/**
 * 在页面里对一个表达式做序列化：返回耗时 + JSON 体积 + 序列化期间事件循环是否仍能响应
 *
 * t.start(); v = S.toSerializedValue(EXPR); t.stop() 之后 setTimeout(0) 的延迟
 * 反映主线程被阻塞的时长。
 */
async function measure(label, expr, { expectLazy = false } = {}) {
  const r = await page.evaluate(
    async (expr, expectLazy) => {
      /** eslint-disable no-eval */
      const value = (0, eval)(expr);
      /** 表达式自身（如建 2 万个 DOM）的开销单独计，lag 只看序列化新增的主线程阻塞 */
      const base = await new Promise((r) => {
        const t0 = performance.now();
        setTimeout(() => r(performance.now() - t0), 0);
      });
      const start = performance.now();
      const node = S.toSerializedValue(value);
      const json = JSON.stringify(node);
      const cost = performance.now() - start;
      const lag =
        (await new Promise((r) => {
          const t0 = performance.now();
          setTimeout(() => r(performance.now() - t0), 0);
        })) - base;
      /** 按需加载链路：找第一个带 objectId 的 lazy 节点，拉一页 */
      function findLazy(n) {
        if (!n || typeof n !== "object") return null;
        if (n.lazy && n.objectId !== undefined) return n;
        for (const c of [...(n.properties ?? []).map((p) => p.value), ...(n.elements ?? [])]) {
          const hit = findLazy(c);
          if (hit) return hit;
        }
        return null;
      }
      const lazyNode = findLazy(node);
      const loadStart = performance.now();
      const page0 = lazyNode ? S.getSerializedChildren(lazyNode.objectId, 0) : null;
      const loadCost = performance.now() - loadStart;
      return {
        cost,
        lag,
        size: json.length,
        type: node.type,
        preview: node.preview,
        hasLazy: !!lazyNode,
        pageProps: page0 ? (page0.properties?.length ?? 0) + (page0.elements?.length ?? 0) : 0,
        pageTotal: page0?.total,
        pageNext: page0?.nextOffset,
        loadCost,
        expectLazy,
      };
    },
    expr,
    expectLazy,
  );
  check(
    `${label}  ${r.cost.toFixed(1)}ms lag=${r.lag.toFixed(1)}ms size=${(r.size / 1024).toFixed(1)}KB [${r.type}] ${r.preview.slice(0, 50)}`,
    r.cost < 500 && r.lag < 500 && (r.expectLazy ? r.hasLazy : true),
    `lazy=${r.hasLazy} page=${r.pageProps}/${r.pageTotal} next=${r.pageNext} load=${r.loadCost.toFixed(1)}ms`,
  );
  return r;
}

console.log("---- 真实页面主线程上的序列化 ----");
const r1 = await measure("window", "window");
check("window 首次只带浅层子项", r1.pageProps <= 200, `page=${r1.pageProps}`);
await measure("document", "document");
await measure("navigator", "navigator");
await measure("location", "location");
await measure("1e6 数组", "new Array(1e6).fill(0).map((_, i) => ({ i }))");
await measure("10 万元素 Map", "new Map(Array.from({ length: 100000 }, (_, i) => [i, { i }]))");
await measure("循环引用对象", "(() => { const a = { n: 1 }; a.self = a; return a; })()");
await measure(
  "菱形引用",
  "(() => { const l = { v: 1 }; const m1 = { l, l }; const m2 = { m1, m1 }; return { m2, m2 }; })()",
);
await measure("getter 抛错", "({ ok: 1, get bad() { throw new Error('boom'); }, after: 2 })");
await measure("Proxy ownKeys 抛错", "new Proxy({}, { ownKeys() { throw new Error('nope'); } })");
await measure(
  "getter 里有副作用的类",
  "(() => { class C { get x() { window.__side = (window.__side ?? 0) + 1; return 1; } } return { a: { b: { c: new C() } } }; })()",
);
await measure(
  "大 DOM 树",
  "(() => { const d = document.createElement('div'); for (let i = 0; i < 20000; i++) { const p = document.createElement('p'); p.textContent = 't' + i; d.appendChild(p); } document.body.appendChild(d); return d; })()",
);
await measure(
  "深层嵌套 10000 层",
  "(() => { let o = {}; const root = o; for (let i = 0; i < 10000; i++) { o.c = {}; o = o.c; } return root; })()",
);
await measure("已回收对象", "(() => { class Keep {} ; return new Keep(); })()");

console.log("---- 正确性 ----");
const ok = await page.evaluate(() => {
  const symKey = Symbol("sk");
  const a = {
    n: 1,
    s: "x",
    f: () => 1,
    d: new Date(0),
    r: /a/g,
    e: new Error("e1"),
    m: new Map([[1, "one"]]),
    st: new Set([1, 2]),
    arr: [1, [2, [3, [4]]]],
    u: undefined,
    nl: null,
    b: 1n,
    [symKey]: "sym-val",
  };
  const v = S.toSerializedValue(a);
  const byKey = Object.fromEntries((v.properties ?? []).map((p) => [p.key, p.value]));
  return {
    keys: Object.keys(byKey).join(","),
    n: byKey.n.value,
    s: byKey.s.value,
    f: byKey.f.type,
    d: byKey.d.type,
    r: byKey.r.type,
    e: byKey.e.type,
    m: byKey.m.type + ":" + byKey.m.length,
    st: byKey.st.type,
    arr: byKey.arr.type + ":" + byKey.arr.length,
    u: byKey.u.type,
    nl: byKey.nl.type,
    b: byKey.b.type,
    arrDeepLazy: byKey.arr.elements[1].lazy === true,
    sym:
      v.properties
        .filter((p) => p.key === "sk")
        .map((p) => `${p.isSymbol}|${p.value.value} | ${p.inherited}`)
        .join(" ; ") +
      " keys=" +
      Object.keys(byKey).join(",") +
      " skKeys=" +
      Reflect.ownKeys(byKey).map(String).join(","),
    side: window.__side,
  };
});
check(
  "基本类型/特殊类型标签正确",
  ok.n === 1 &&
    ok.s === "x" &&
    ok.f === "function" &&
    ok.d === "date" &&
    ok.r === "regexp" &&
    ok.e === "error" &&
    ok.m === "map:1" &&
    ok.st === "set" &&
    ok.arr === "array:2" &&
    ok.u === "undefined" &&
    ok.nl === "null" &&
    ok.b === "bigint",
  ok.keys,
);
check("Symbol 属性带 isSymbol", ok.sym.startsWith("true|sym-val | false keys="), ok.sym);
check("第 3 层起为 lazy 空壳", ok.arrDeepLazy === true);
check("未展开的 getter 不触发（副作用计数 = 0）", !ok.side, `side=${ok.side}`);

const lazyFlow = await page.evaluate(() => {
  /** root → 3 层下的目标对象带 getter + 原型方法 + 循环回指 */
  class Shape {
    area() {
      return 1;
    }
  }
  const target = Object.assign(new Shape(), { deep: { value: 42 }, list: [1, 2, 3] });
  const root = { a: { b: { target } } };
  root.back = root;
  const v = S.toSerializedValue(root);
  const aNode = v.properties.find((p) => p.key === "a").value;
  const b = aNode.properties.find((p) => p.key === "b").value;
  const t = S.getSerializedChildren(b.objectId, 0).properties.find((p) => p.key === "target").value;
  if (!t.lazy) return { err: "target 不是 lazy", preview: t.preview };
  const p1 = S.getSerializedChildren(t.objectId, 0);
  const names = p1.properties.map((p) => `${p.inherited ? "^" : ""}${p.key}`);
  const deep = p1.properties.find((p) => p.key === "deep").value;
  const p2 = S.getSerializedChildren(deep.objectId, 0);
  return {
    names: names.join(","),
    next: p1.nextOffset,
    deepPreview: deep.preview,
    deepLazy: deep.lazy,
    p2v: p2.properties[0].key + "=" + p2.properties[0].value.value,
    back: v.properties.find((p) => p.key === "back").value.preview,
  };
});
check(
  "展开 lazy：自有属性 + 原型方法",
  lazyFlow.names === "deep,list,^area",
  lazyFlow.names ?? lazyFlow.err,
);
check(
  "再展开一层拿到真实值",
  lazyFlow.p2v === "value=42",
  `${lazyFlow.deepPreview} lazy=${lazyFlow.deepLazy}`,
);
check("循环引用标 [Circular]", String(lazyFlow.back).startsWith("[Circular"), lazyFlow.back);

const paging = await page.evaluate(() => {
  const v = S.toSerializedValue({ arr: Array.from({ length: 450 }, (_, i) => i) });
  const arr = v.properties[0].value;
  const got = [...arr.elements.map((e) => e.value)];
  let offset = arr.elements.length;
  let pages = 0;
  let cur = S.getSerializedChildren(arr.objectId, offset);
  while (cur) {
    pages++;
    got.push(...cur.elements.map((e) => e.value));
    if (cur.nextOffset === undefined) break;
    cur = S.getSerializedChildren(arr.objectId, cur.nextOffset);
  }
  const gone = (() => {
    let id;
    (() => {
      const tmp = { x: 1 };
      S.toSerializedValue({ t: { tmp } });
    })();
    return true;
  })();
  return {
    first: arr.elements.length,
    lazy: arr.lazy,
    total: got.length,
    pages,
    complete: got.every((n, i) => n === i),
    gone,
  };
});
check(
  "分页：首次 200 + 续拉补齐 450",
  paging.first === 200 && paging.lazy && paging.total === 450 && paging.complete,
  `pages=${paging.pages} total=${paging.total}`,
);

check("页面无未捕获异常", pageErrors.length === 0, pageErrors.join(" | "));
await browser.close();
console.log(failed === 0 ? "\n全部通过" : `\n${failed} 项失败`);
process.exit(failed === 0 ? 0 : 1);
