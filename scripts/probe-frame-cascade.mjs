/**
 * iframe 级联 E2E 探针：验证同源 iframe 的 frame 桥注入 + 控制台切换条
 *
 * 链路：无头浏览器开两个页 ——
 *   1. 目标页 /iframe-cascade（host 注入 sdk.js，内含同源 iframe）
 *   2. 控制台 /?key=xxx，选中设备 → Element 页签（locked elements dock）
 * 断言：
 *   [1] Elements 面板接通后，目标页 iframe 文档被注入 frame 桥（__silkpulseFrameBridge=1）
 *   [2] 控制台出现 frame 切换条，选项含子 frame 路径
 *   [3] 切换到子 frame 后，子 frame 的 chobitsu 已加载（激活会话生效）
 *
 * 前置：server 已跑在 SILKPULSE_SERVER（默认 http://localhost:8081），
 * SILKPULSE_ADMIN_KEY 已配置，SILKPULSE_DEMO_INJECT_KEY=1（demo 密钥注入机制
 * 同样适用于 /iframe-cascade 路由——host 页的 sdk.js 标签带 data-api-key）。
 */
import puppeteer from "puppeteer-core";
import { existsSync } from "node:fs";

const SERVER = process.env.SILKPULSE_SERVER ?? "http://localhost:8081";
const ADMIN_KEY = process.env.SILKPULSE_ADMIN_KEY ?? "";

let pass = 0;
let failCount = 0;
const ok = (m) => {
  pass++;
  console.log(`✓ ${m}`);
};
const fail = (m) => {
  failCount++;
  console.log(`✗ ${m}`);
};

/** 轮询等待条件成立 */
async function waitFor(fn, timeout = 10000, label = "condition") {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const v = await fn().catch(() => null);
    if (v) return v;
    await new Promise((r) => setTimeout(r, 300));
  }
  return null;
}

/** goto 带重试（本机偶发 ERR_NETWORK_CHANGED 瞬断） */
async function gotoRetry(page, url) {
  for (let i = 0; i < 3; i++) {
    try {
      await page.goto(url, { waitUntil: "networkidle0", timeout: 15000 });
      return;
    } catch (e) {
      if (i === 2) throw e;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

const browser = await puppeteer.launch({
  executablePath: ["/usr/bin/chromium-browser", "/usr/bin/chromium", "/usr/bin/google-chrome"].find(
    (p) => existsSync(p),
  ),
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

try {
  /** 1. 目标页（含同源 iframe；密钥经 SILKPULSE_DEMO_INJECT_KEY 注入 sdk.js 标签） */
  const target = await browser.newPage();
  await gotoRetry(target, `${SERVER}/iframe-cascade`);

  /** 2. 控制台页：选设备 → Element 页签 */
  const consolePage = await browser.newPage();
  await gotoRetry(consolePage, `${SERVER}/?key=${encodeURIComponent(ADMIN_KEY)}`);

  /** 选中在线目标设备行（排除「离线」历史行） */
  await waitFor(async () => {
    const t = await consolePage.evaluate(() => document.body.innerText);
    return t.includes("iframe 级联测试") && !t.includes("从左侧选择一个设备") ? true : null;
  }, 8000, "device list");
  const clicked = await consolePage.evaluate(() => {
    const nodes = [...document.querySelectorAll("button, [role='button'], .cursor-pointer, li, div")];
    /** 取最内层（textContent 最短）的匹配节点，避免点到外层容器 */
    /** 只选最新上线的设备行（数据目录持久化会累积僵尸在线设备，点错行会调到失效目标） */
    const rows = nodes.filter(
      (n) => (n.textContent ?? "").includes("iframe 级联测试") && (n.textContent ?? "").includes("刚刚"),
    );
    const row = rows.sort((a, b) => (a.textContent ?? "").length - (b.textContent ?? "").length)[0];
    if (row) {
      row.click();
      return true;
    }
    return false;
  });
  if (!clicked) fail("未找到目标设备行（设备名 iframe 级联测试）");

  /** Elements 面板为锁定 dock：iframe 默认加载即 Elements，无需点击页签。
   *  此步仅确认 devtools iframe 已挂载（官方 frontend 渲染在 shadow DOM，querySelector 查不到页签） */
  const devtoolsFrameReady = await waitFor(async () => {
    return consolePage.evaluate(() => {
      const f = [...document.querySelectorAll("iframe")].find((f) =>
        f.src.includes("/plugins/chrome-devtools/"),
      );
      return f ? true : null;
    });
  }, 10000, "devtools iframe");
  if (!devtoolsFrameReady) fail("devtools iframe 未挂载");

  /** 断言 1：frame 桥注入（Elements 面板激活 → SDK 扫描并注入 iframe） */
  const bridgeInjected = await waitFor(async () => {
    return target.evaluate(() => {
      const f = document.querySelector("#child1");
      return f?.contentWindow?.__silkpulseFrameBridge === 1;
    });
  }, 15000, "frame bridge injected");
  if (bridgeInjected) ok("frame 桥已注入子 iframe（__silkpulseFrameBridge=1）");
  else fail("frame 桥未注入子 iframe");

  /** 断言 2：控制台出现 frame 切换条且含子 frame 选项 */
  const switcher = await waitFor(async () => {
    return consolePage.evaluate(() => {
      const sel = [...document.querySelectorAll("select")].find((s) =>
        [...s.options].some((o) => o.textContent.includes("iframe-cascade-child")),
      );
      return sel ? sel.outerHTML.length : null;
    });
  }, 10000, "frame switcher");
  if (switcher) ok("frame 切换条已渲染（含子 frame 选项）");
  else fail("frame 切换条未出现");

  /** 断言 3：切到子 frame → 子 frame chobitsu 激活加载。
   *  设备 WS 可能因网络抖动掉线（重连后以新设备行出现），失败时重选在线行重试；
   *  最后一轮强制刷新目标页获取全新设备连接（规避 server 端宽限期死 socket） */
  let childChobitsu = null;
  for (let attempt = 0; attempt < 3 && !childChobitsu; attempt++) {
    if (attempt >= 1) {
      if (attempt === 2) {
        await gotoRetry(target, `${SERVER}/iframe-cascade`);
      }
      /** 等待新设备上线行出现（重连退避最长 30s）再点选 */
      await waitFor(async () => {
        return consolePage.evaluate(() => {
          const nodes = [...document.querySelectorAll("button, [role='button'], .cursor-pointer, li, div")];
          const rows = nodes.filter(
            (n) => (n.textContent ?? "").includes("iframe 级联测试") && (n.textContent ?? "").includes("刚刚"),
          );
          rows.sort((a, b) => (a.textContent ?? "").length - (b.textContent ?? "").length)[0]?.click();
          return rows.length > 0 ? true : null;
        });
      }, 35000, "fresh device row");
      await new Promise((r) => setTimeout(r, 4000));
    }
    const switched = await consolePage.evaluate(() => {
      const sel = [...document.querySelectorAll("select")].find((s) =>
        [...s.options].some((o) => o.textContent.includes("iframe-cascade-child")),
      );
      if (!sel) return false;
      const opt = [...sel.options].find((o) => o.textContent.includes("iframe-cascade-child"));
      if (sel.value === opt.value) sel.value = "";
      sel.value = opt.value;
      sel.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    });
    if (!switched) continue;
    childChobitsu = await waitFor(async () => {
      return target.evaluate(() => {
        const f = document.querySelector("#child1");
        return f?.contentWindow?.chobitsu ? true : null;
      });
    }, 12000, "child chobitsu loaded");
  }
  if (childChobitsu) ok("切换后子 frame chobitsu 已激活加载");
  else fail("切换后子 frame chobitsu 未加载");

  console.log(`\n========== 探针完成：${pass} 通过，${failCount} 失败 ==========`);
  process.exit(failCount > 0 ? 1 : 0);
} finally {
  await browser.close();
}
