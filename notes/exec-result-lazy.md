# exec 结果序列化（惰性，对齐 DevTools）

## exec 返回值浅层序列化 + 按需加载 [[exec-result-lazy]]

Console / Agent 执行 `POST /api/devices/:id/exec` 时，返回值不再在目标页一次性深序列化（旧实现对 `window`、大 DOM 对象、巨型 Map 会触发成千上万个 getter 并递归全展开，有几率把被调试页面卡死）。参考 Chrome DevTools Runtime domain 的 RemoteObject + getProperties 模型：

- SDK `toSerializedValue` 只展开 2 层、每个容器最多 200 个子项、总预算 300ms / 5000 节点；未带出的子项所在节点带 `lazy: true` + `objectId`
- 被截断的容器登记到 SDK 侧 objectStore（WeakRef，不阻止 GC，上限 2000 条 FIFO）
- 原型链属性不参与首次序列化，只在按需加载时随自有属性一并返回（`inherited` 标记，前端折叠进 `[[Prototype]]`）
- 前端展开 lazy 节点时经 exec 调用 `__silkpulse_getSerializedChildren(objectId, offset)` 分页拉取（每页 200），对象已被回收时提示可重试
- 兼容 Agent 的 `result` JSON 字符串保持原格式，增加 DOM 节点 / window 替身、节点上限 20000、循环引用退回结构化树，不再因 `JSON.stringify` 抛错丢结果

实现见 [serialize-value.ts](../packages/sdk/src/serialize-value.ts)、[exec-runner.ts](../packages/sdk/src/exec-runner.ts)、[ObjectInspector.vue](../apps/console/src/components/ObjectInspector.vue)、[ConsolePanel.vue](../apps/console/src/components/ConsolePanel.vue)

运行时测试（真实 chromium 页面主线程）：`node scripts/exec-serialize-browser-test.mjs`；新旧对比：`node scripts/exec-serialize-compare.mjs <旧版 serialize-value.ts>`；控制台端到端（真实 server + 控制台 UI + 设备页，验证 window/__store 展开、首页自动拉取、加载更多分页到 1000 项、设备页主线程心跳不卡死、无未捕获异常）：先 `SILKPULSE_ADMIN_KEY=dev-local-key node packages/server/dist/bin/silkpulse.mjs --static=public --port=8081`，再 `node scripts/exec-console-e2e-test.mjs`
