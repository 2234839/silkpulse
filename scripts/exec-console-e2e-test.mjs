/**
 * 控制台 exec 结果端到端测试 —— 真实 server + 真实控制台 UI + 真实设备页
 *
 * 验证：Console 面板执行 `window` → 结果对象树渲染 → 点开 lazy 节点自动拉第一页 →
 * 「加载更多」续拉；期间设备页主线程不卡死、页面不崩。
 *
 * 前置：server 已在 SILKPULSE_SERVER（默认 8081） 启动，密钥 dev-local-key，sdk.js 为当前构建。
 * 用法：node scripts/exec-console-e2e-test.mjs
 */
import puppeteer from "puppeteer-core";
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const SERVER = process.env.SILKPULSE_SERVER ?? "http://localhost:8081";
const KEY = process.env.SILKPULSE_ADMIN_KEY ?? "dev-local-key";
const PASS = "\x1b[32m✓\x1b[0m";
const FAIL = "\x1b[31m✗\x1b[0m";
let failed = 0;
function check(name, ok, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? PASS : FAIL} ${name}${detail ? `  ${detail}` : ""}`);
}

/** chromium 路径：环境变量 > PATH 常见名 */
function detectChromium() {
  if (process.env.CHROMIUM_PATH) return process.env.CHROMIUM_PATH;
  for (const name of ["chromium-browser", "chromium", "google-chrome"]) {
    try {
      const p = execSync(`which ${name} 2>/dev/null`, { encoding: "utf8" }).trim();
      if (p && fs.existsSync(p)) return p;
    } catch {}
  }
  throw new Error("未找到 chromium");
}

/** 设备页：带框架味儿的重对象（大数组、循环、原型方法、getter） */
const DEVICE_HTML = `<!doctype html><html><head><title>e2e-device</title></head><body>
<div id="app">device page</div>
<script>
  class Store {
    constructor() { this.items = Array.from({ length: 5000 }, (_, i) => ({ id: i, name: 'item-' + i })); }
    total() { return this.items.length; }
  }
  window.__store = new Store();
  window.__cyclic = { name: 'cyc' };
  window.__cyclic.self = window.__cyclic;
  /** 主线程心跳：MessageChannel 消息不受后台页定时器节流/冻结影响，两次 tick 间隔即主线程卡顿 */
  window.__maxGap = 0;
  {
    const ch = new MessageChannel();
    let last = performance.now();
    ch.port1.onmessage = () => {
      const now = performance.now();
      window.__maxGap = Math.max(window.__maxGap, now - last);
      last = now;
      ch.port2.postMessage(0);
    };
    ch.port2.postMessage(0);
  }
</script>
<script src="${SERVER}/sdk.js" data-server="${SERVER}"></script>
</body></html>`;

const browser = await puppeteer.launch({
  executablePath: detectChromium(),
  headless: true,
  args: [
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--lang=zh-CN",
    "--disable-features=LocalNetworkAccessChecks",
    "--proxy-server=direct://",
    "--proxy-bypass-list=*",
  ],
});

/** 带鉴权的 API fetch */
function api(path, init = {}) {
  return fetch(`${SERVER}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${KEY}`,
      "Content-Type": "application/json",
      ...init.headers,
    },
  });
}

/** ---------- 设备页 ---------- */
const devicePage = await browser.newPage();
const deviceErrors = [];
devicePage.on("pageerror", (e) => deviceErrors.push(String(e)));
devicePage.on("error", (e) => deviceErrors.push(String(e)));
/** 设备页自己的 html 从本地文件加载（file:），sdk.js 跨域连 server */
const htmlPath = path.resolve(new URL("exec-e2e-device.tmp.html", import.meta.url).pathname);
fs.writeFileSync(htmlPath, DEVICE_HTML);
await devicePage.goto(`file://${htmlPath}`, { waitUntil: "load", timeout: 15000 });

/** 等 SDK 挂载 */
for (let i = 0; i < 30; i++) {
  if (
    await devicePage.evaluate(() => typeof window.__silkpulse_getSerializedChildren === "function")
  )
    break;
  await new Promise((r) => setTimeout(r, 300));
}
/** 等设备上线：从 server 设备列表按页面标题找这台设备 */
let deviceId = null;
for (let i = 0; i < 30 && !deviceId; i++) {
  const devices = (await (await api("/api/devices")).json()).devices ?? [];
  deviceId = devices.find((d) => JSON.stringify(d).includes("e2e-device"))?.id ?? null;
  if (!deviceId) await new Promise((r) => setTimeout(r, 300));
}
const online = deviceId !== null;
check("设备页接入 server", online, `deviceId=${deviceId}`);
check(
  "设备页已挂载 __silkpulse_getSerializedChildren",
  await devicePage.evaluate(() => typeof window.__silkpulse_getSerializedChildren === "function"),
);

/** ---------- 控制台页 ---------- */
const consolePage = await browser.newPage();
const consoleErrors = [];
consolePage.on("pageerror", (e) => consoleErrors.push(String(e)));
await consolePage.goto(`${SERVER}/?key=${encodeURIComponent(KEY)}`, {
  waitUntil: "networkidle0",
  timeout: 15000,
});
check("控制台加载", (await consolePage.title()).length > 0);

/** 选设备：按设备标题文本点击（等列表渲染出这台设备） */
let selected = false;
for (let i = 0; i < 30 && !selected; i++) {
  selected = await consolePage.evaluate(() => {
    const el = [...document.querySelectorAll("li button, li a, li [role='button'], li")].find((e) =>
      e.textContent?.includes("e2e-device"),
    );
    if (!el) return false;
    el.click();
    return true;
  });
  if (!selected) await new Promise((r) => setTimeout(r, 300));
}
check("选中设备", selected);

/** 切到 Console 页签 */
await new Promise((r) => setTimeout(r, 800));
const tabClicked = await consolePage.evaluate(() => {
  const btn = [...document.querySelectorAll("nav button")].find((b) =>
    b.textContent?.trim().toLowerCase().startsWith("console"),
  );
  if (btn) {
    btn.click();
    return true;
  }
  return false;
});
check("切到 Console 页签", tabClicked);

/** 执行代码并等待结果行出现（结果行数量递增） */
async function runCode(code) {
  const before = await consolePage.evaluate(() => document.querySelectorAll(".oi-node").length);
  await consolePage.evaluate((code) => {
    const ta = document.querySelector("textarea");
    ta.focus();
    ta.value = code;
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  }, code);
  const start = Date.now();
  while (Date.now() - start < 12000) {
    const n = await consolePage.evaluate(() => document.querySelectorAll(".oi-node").length);
    if (n > before) return Date.now() - start;
    await new Promise((r) => setTimeout(r, 150));
  }
  return -1;
}

/** 自检：人为阻塞 300ms，确认长任务观察器真的在记数（否则卡顿断言是空转的） */
await devicePage.evaluate(() => {
  const end = performance.now() + 300;
  while (performance.now() < end) {}
});
await new Promise((r) => setTimeout(r, 500));
const gapSelf = await maxGap();
check("心跳探针有效（人为阻塞 300ms 被记录）", gapSelf >= 250, `recorded=${gapSelf.toFixed(0)}ms`);

/** 设备页主线程最大卡顿（从 now 起重置） */
async function resetGap() {
  await devicePage.evaluate(() => {
    window.__maxGap = 0;
  });
}
async function maxGap() {
  return devicePage.evaluate(() => {
    return window.__maxGap;
  });
}

await resetGap();
const tWindow = await runCode("window");
check("执行 window 出结果", tWindow > 0, `${tWindow}ms`);
await new Promise((r) => setTimeout(r, 300));
const gapWindow = await maxGap();
check(
  "设备页执行 window 期间主线程未卡死（最大心跳间隔 < 1500ms）",
  gapWindow < 1500,
  `maxGap=${gapWindow.toFixed(0)}ms`,
);
check("设备页仍存活", !(await devicePage.evaluate(() => window.__crashed ?? false)));

const rootInfo = await consolePage.evaluate(() => {
  const root = document.querySelector(".oi-node");
  return {
    text: root?.textContent?.replace(/\s+/g, " ").trim() ?? "",
    rows: document.querySelectorAll(".oi-row").length,
  };
});
check(
  "window 结果对象树已渲染（含 document / location）",
  /document:|location:/.test(rootInfo.text),
  `${rootInfo.rows} 行`,
);

/** 找 key 为 label 的属性行（限定在某个节点内） */
async function findRow(label) {
  return consolePage.evaluate((label) => {
    const re = new RegExp(`^\\s*▶?\\s*${label}\\s*[:：]`);
    const row = [...document.querySelectorAll(".oi-row")].find((r) => re.test(r.textContent ?? ""));
    if (!row) return null;
    return row.textContent.replace(/\s+/g, " ").trim().slice(0, 80);
  }, label);
}
async function clickRow(label) {
  return consolePage.evaluate((label) => {
    const re = new RegExp(`^\\s*▶?\\s*${label}\\s*[:：]`);
    const row = [...document.querySelectorAll(".oi-row")].find((r) => re.test(r.textContent ?? ""));
    if (!row) return false;
    row.click();
    return true;
  }, label);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 执行 `window.__store`，展开 items（5000 项大数组，lazy 空壳）→ 自动拉首页 200 项 */
await resetGap();
const tStore = await runCode("window.__store");
check("执行 window.__store 出结果", tStore > 0, `${tStore}ms`);
const itemsBefore = await findRow("items");
check(
  "items 为 lazy 空壳（5000 项只带预览，未展开子项）",
  /items:arrArray\(5000\)/.test(itemsBefore ?? "") && !/\(\d+ items\)/.test(itemsBefore ?? ""),
  itemsBefore ?? "",
);
check("点开 items", await clickRow("items"));
await sleep(2500);
const itemsAfter = await findRow("items");
check("展开后自动拉首页（200 items）", /\(200 items\)/.test(itemsAfter ?? ""), itemsAfter ?? "");
check(
  "自动拉取未出现加载失败",
  (await consolePage.evaluate(() => document.querySelectorAll(".oi-lazy-failed").length)) === 0,
);

/** 点 items 节点内的「加载更多」→ 400 items */
const moreClicked = await consolePage.evaluate(() => {
  const re = /^\s*▶?\s*items\s*[:：]/;
  const row = [...document.querySelectorAll(".oi-row")].find((r) => re.test(r.textContent ?? ""));
  const node = row?.closest(".oi-node");
  const btn =
    node &&
    [...node.querySelectorAll(".oi-lazy button")].find((b) => b.textContent?.includes("加载更多"));
  if (!btn) return false;
  btn.click();
  return true;
});
await sleep(2500);
const itemsMore = await findRow("items");
check(
  "点「加载更多」续拉（400 items）",
  moreClicked && /\(400 items\)/.test(itemsMore ?? ""),
  itemsMore ?? "",
);

/** 连点多次加载更多，确认分页稳定、设备页不崩 */
for (let i = 0; i < 3; i++) {
  await consolePage.evaluate(() => {
    const re = /^\s*▶?\s*items\s*[:：]/;
    const row = [...document.querySelectorAll(".oi-row")].find((r) => re.test(r.textContent ?? ""));
    const btn = row?.closest(".oi-node")?.querySelector(".oi-lazy button");
    btn?.click();
  });
  await sleep(2000);
}
const itemsFinal = await findRow("items");
check("连续续拉（1000 items）", /\(1000 items\)/.test(itemsFinal ?? ""), itemsFinal ?? "");
check(
  "续拉未出现加载失败",
  (await consolePage.evaluate(() => document.querySelectorAll(".oi-lazy-failed").length)) === 0,
);

/** 设备页主线程：整轮下来的最大卡顿 */
const gapAll = await maxGap();
check("整轮设备页最大心跳间隔 < 1500ms", gapAll < 1500, `maxGap=${gapAll.toFixed(0)}ms`);
check("设备页无未捕获异常", deviceErrors.length === 0, deviceErrors.join(" | "));
check("控制台页无未捕获异常", consoleErrors.length === 0, consoleErrors.join(" | "));

fs.rmSync(htmlPath, { force: true });
await browser.close();
console.log(failed === 0 ? "\n全部通过" : `\n${failed} 项失败`);
process.exit(failed === 0 ? 0 : 1);
