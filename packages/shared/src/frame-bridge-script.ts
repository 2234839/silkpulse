/**
 * 同源 iframe frame 桥脚本（在目标页的每个同源 iframe 文档内运行）
 *
 * 职责：接收顶层 SDK 经 postMessage 转发的 CDP 命令，交给本 frame 的 chobitsu
 * 实例应答，事件再 postMessage 回顶层（统一由顶层 SDK 汇聚上报控制台）。
 * 消息直接发 window.top（顶层才有唯一监听器，嵌套 frame 不需要逐级转发）。
 *
 * 约定（与 sdk/frame-bridge.ts 配对）：
 *   顶层 → frame：{ __silkpulseFrameCmd: { frameId, payload } }
 *     payload = CDP JSON 字符串；'__activate__' = 加载 chobitsu 并回报 ready
 *   frame → 顶层：{ __silkpulseFrameEvt: { frameId, payload? | ready? | error? } }
 *
 * frameId 经注入的 script 标签 data-frame-id 传入；server origin 从自身 src 推导。
 * 以 string 导出：server 静态路由 /frame-bridge.js 直接下发（单一事实源）。
 */
export const FRAME_BRIDGE_SCRIPT = `(function () {
  if (window.__silkpulseFrameBridge) return;
  window.__silkpulseFrameBridge = 1;
  var el = document.currentScript;
  var frameId = (el && el.getAttribute('data-frame-id')) || '';
  var origin = '';
  try { origin = new URL(el.src, location.href).origin; } catch (e) { origin = ''; }
  var chobitsu = null;
  var loading = null;
  var wired = false;

  function wire() {
    if (wired || !chobitsu) return;
    wired = true;
    chobitsu.setOnMessage(function (msg) {
      window.top.postMessage({ __silkpulseFrameEvt: { frameId: frameId, payload: msg } }, '*');
    });
  }

  function load(cb) {
    if (chobitsu) return cb();
    if (!loading) {
      loading = fetch(origin + '/plugins/chrome-devtools/chobitsu.js')
        .then(function (r) {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.text();
        })
        .then(function (code) {
          new Function(code).call(window);
          chobitsu = window.chobitsu;
          if (!chobitsu) throw new Error('chobitsu bundle 未挂载');
          wire();
        });
    }
    loading.then(
      function () { cb(); },
      function (e) {
        loading = null;
        window.top.postMessage({ __silkpulseFrameEvt: { frameId: frameId, error: String(e) } }, '*');
      }
    );
  }

  window.addEventListener('message', function (ev) {
    var d = ev.data;
    if (!d || !d.__silkpulseFrameCmd) return;
    var cmd = d.__silkpulseFrameCmd;
    if (cmd.frameId !== frameId) return;
    var p = cmd.payload;
    if (p === '__activate__') {
      load(function () {
        window.top.postMessage({ __silkpulseFrameEvt: { frameId: frameId, ready: true } }, '*');
      });
      return;
    }
    load(function () { chobitsu.sendRawMessage(p); });
  });
})();
`;
