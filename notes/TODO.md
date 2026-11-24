# TODO

> 由 `pact todo` 生成，勿手改。按 diff 组织：每块只列差异行（+ 新 / - 旧），实现后 `pact todo --done <块ID>` 标记完成。已删除的块用 `pact todo --clean <块ID>` 清理记录。共 1 项待办。

## 新增：[exec 返回值浅层序列化 + 按需加载](exec-result-lazy.md)

- 块 ID: `exec-result-lazy.md#exec-result-lazy`

```diff
+ Console / Agent 执行 `POST /api/devices/:id/exec` 时，返回值不再在目标页一次性深序列化（旧实现对 `window`、大 DOM 对象、巨型 Map 会触发成千上万个 getter 并递归全展开，有几率把被调试页面卡死）。参考 Chrome DevTools Runtime domain 的 RemoteObject + getProperties 模型：
+ 
+ - SDK `toSerializedValue` 只展开 2 层、每个容器最多 200 个子项、总预算 300ms / 5000 节点；未带出的子项所在节点带 `lazy: true` + `objectId`
+ - 被截断的容器登记到 SDK 侧 objectStore（WeakRef，不阻止 GC，上限 2000 条 FIFO）
+ - 原型链属性不参与首次序列化，只在按需加载时随自有属性一并返回（`inherited` 标记，前端折叠进 `[[Prototype]]`）
+ - 前端展开 lazy 节点时经 exec 调用 `__silkpulse_getSerializedChildren(objectId, offset)` 分页拉取（每页 200），对象已被回收时提示可重试
+ - 兼容 Agent 的 `result` JSON 字符串保持原格式，增加 DOM 节点 / window 替身、节点上限 20000、循环引用退回结构化树，不再因 `JSON.stringify` 抛错丢结果
+ 
+ 实现见 [serialize-value.ts](../packages/sdk/src/serialize-value.ts)、[exec-runner.ts](../packages/sdk/src/exec-runner.ts)、[ObjectInspector.vue](../apps/console/src/components/ObjectInspector.vue)、[ConsolePanel.vue](../apps/console/src/components/ConsolePanel.vue)
```
