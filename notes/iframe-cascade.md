# iframe 级联调试（像 Chrome DevTools 那样）

## 目标 [[iframe-cascade.goal]]

让用户在 SilkPulse 控制台里调试含 iframe 的页面时，获得接近 Chrome DevTools 的
frame 查看体验：能发现所有可触达的 frame，能查看/检查每个 frame 内的 DOM，
在 frame 之间切换顺畅、上下文不丢失。

理想终态（理论最优）：完全复刻 Chrome DevTools 的行为——Elements 面板 toolbar
出现 frame 下拉，选哪个 frame 面板整体切到哪个 frame 视角；Console/Network 带
frame 上下文过滤；selected node 跨 frame 高亮定位。

现实评估（调研结论，2026-11-12）：
- Chrome DevTools 的 frame 下拉由 Blink 内核的 ResourceTreeModel + Target
  auto-attach（每 frame 一个 child session）驱动，devtools-frontend 开源但内核
  侧不开源；chobitsu 是单 session 实现，无法原生承载多 frame session 语义。
- chii（同作者完整实现）也不做面板内级联：每个 frame 是独立 target，切换等于
  重开整个调试会话（target 列表模型）。
- 结论：没有任何现成实现可抄，级联需要自建。但官方 frontend 只消费 CDP 字符串
  通道，**不需要改 frontend**——在通道层做 frameId 路由 + 面板外加切换条即可
  达到「面板整体切 frame 视角」的体验，与 Chrome 的差异只在切换控件的位置。

## 方案 [[iframe-cascade.design]]

三层设计，按 iframe 可触达性分两条路径：

### 路径 A：同源 iframe（面板内级联，主路径）
SDK 侧（packages/sdk）：
1. frame registry：递归扫描同源 iframe（含嵌套），每个 frame 分配稳定 frameId
   （路径化标识如 `f0/f1`），MutationObserver 监听 iframe 增删动态维护
2. 每 frame 一个 chobitsu 实例：往同源 iframe 的 document 注入 bridge 引导脚本
   （postMessage 桥到顶层），frame 内懒加载 chobitsu 并应答 CDP
3. frameId 路由：devtools-relay 的 CDP 消息信封加 frameId；顶层按当前激活
   frame 转发到对应实例，事件回传时带上 frameId
控制台侧（apps/console）：
4. Elements 面板上方加 frame 切换条（复刻 Chrome toolbar 的 frame 下拉）：
   树形下拉展示 `top` 与各 frame（缩进表层级，显示 src 路径），选中后重置
   CDP 会话（DOM.getDocument 重拉）切换面板视角
5. 联动：悬浮球/选元素选中 iframe 内元素时，frame 切换条自动切到对应 frame

### 路径 B：跨域 iframe（设备树级联，油猴天然覆盖）
跨域 frame 无法从顶层注入——但 userscript 在每个 frame 独立运行：
6. SDK 检测 `window.parent !== window` 时上报 frame 归属信息（referrer 尽力
   获取），server 维护 frame → parent 设备关系
7. 控制台设备列表改树形分组：顶层页为父节点，frame 设备缩进挂在父节点下，
   点开即整体切换调试目标（Elements/Console/Network 全套跟着切）

## 验收 [[iframe-cascade.accept]]
- 路径 A：打开含同源 iframe 的测试页，Elements 面板 frame 切换条列出 top +
  所有嵌套 frame；选中某 frame 后 DOM 树显示该 frame 文档，可展开/查看样式/
  盒模型；悬浮球选中 iframe 内元素时自动切 frame 并定位
- 路径 B：油猴注入的页面（含跨域 iframe），设备列表按父子树形展示，点子节点
  直接调试该 frame 的全套面板
- 回归：无 iframe 页面行为完全不变（frame 切换条只在 >1 个 frame 时出现）

实现（路径 A 已完成，2026-11-13）：
- frame 桥脚本 [frame-bridge-script.ts](../packages/shared/src/frame-bridge-script.ts)（/frame-bridge.js 路由下发）
- frame 注册表/路由 [frame-bridge.ts](../packages/sdk/src/frame-bridge.ts)，接入 [chobitsu-bridge.ts](../packages/sdk/src/chobitsu-bridge.ts)
- 控制台切换条 [DevToolsPanel.vue](../apps/console/src/components/DevToolsPanel.vue)
- 测试页 /iframe-cascade（[iframe-cascade-host.html](../examples/iframe-cascade-host.html)），E2E 探针 [probe-frame-cascade.mjs](../scripts/probe-frame-cascade.mjs)（3 断言全过 + 回归 92/0）
- 路径 B 未开工
