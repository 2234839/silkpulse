/**
 * exec 结果序列化新旧对比 —— 旧版（HEAD~ 全量深序列化）vs 新版（惰性）
 *
 * 用法：node scripts/exec-serialize-compare.mjs <旧版源码文件路径>
 * 旧版源码：git show <commit>:packages/sdk/src/serialize-value.ts > /tmp/old-serialize-value.ts
 */
import puppeteer from "puppeteer-core";
import { execSync } from "node:child_process";
import fs from "node:fs";

const oldSrc = process.argv[2];
if (!oldSrc || !fs.existsSync(oldSrc)) {
  console.error("用法: node scripts/exec-serialize-compare.mjs <旧版 serialize-value.ts>");
  process.exit(1);
}
const repoRoot = path.resolve(new URL("..", import.meta.url).pathname);
import path from "node:path";

/** 打包一个 IIFE，挂全局 S */
function bundle(entryBody) {
  const entry = `/tmp/silkpulse-exec-cmp-${Math.random().toString(36).slice(2)}.ts`;
  fs.writeFileSync(entry, entryBody);
  return execSync(`bun build ${entry} --format iife 2>/dev/null && rm -f ${entry}`, {
    encoding: "utf8",
  });
}

const cases = [
  "window",
  "document",
  "new Array(1e6).fill(0).map((_, i) => ({ i }))",
  "new Map(Array.from({ length: 100000 }, (_, i) => [i, { i }]))",
];

const browser = await puppeteer.launch({
  executablePath: process.env.CHROMIUM_PATH ?? "/home/gs/bin/google-chrome",
  headless: true,
  args: ["--no-sandbox", "--disable-gpu"],
});

async function run(label, code) {
  const page = await browser.newPage();
  await page.setContent("<!doctype html><html><body></body></html>");
  await page.addScriptTag({ content: code });
  for (const expr of cases) {
    const start = Date.now();
    const res = await Promise.race([
      page.evaluate((expr) => {
        const t0 = performance.now();
        const node = S.toSerializedValue((0, eval)(expr));
        return `${(performance.now() - t0).toFixed(0)}ms / ${(JSON.stringify(node).length / 1024 / 1024).toFixed(1)}MB`;
      }, expr),
      new Promise((r) => setTimeout(() => r("卡死超过 15s（主线程被阻塞）"), 15000)),
    ]);
    console.log(
      `${label.padEnd(4)} ${expr.slice(0, 44).padEnd(46)} → ${res}  (wall ${Date.now() - start}ms)`,
    );
  }
  await page.close();
}

await run(
  "旧版",
  bundle(`import { toSerializedValue } from "${oldSrc}";\nglobalThis.S = { toSerializedValue };`),
);
await run(
  "新版",
  bundle(
    `import { toSerializedValue } from "${repoRoot}/packages/sdk/src/serialize-value.ts";\nglobalThis.S = { toSerializedValue };`,
  ),
);
await browser.close();
process.exit(0);
