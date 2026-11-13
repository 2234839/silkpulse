/**
 * 内置 Demo 测试页打开工具
 *
 * Demo 页（/demo）的 SDK 接入参数从 URL query 读取（projectId/deviceToken 等），
 * 鉴权开启时缺 deviceToken 会握手失败（设备上不了线），所以打开前先拉设备令牌。
 */
import { apiFetch } from "./api";

/**
 * 打开内置 Demo 页（新标签页）
 *
/** Demo 页可选接入选项（与接入片段的开关一致） */
export interface DemoOpenOptions {
  authEnabled: boolean;
  /** project 角色自己的项目；admin 可指定目标项目 */
  projectId?: string;
  isAdmin: boolean;
  /** 开启 Alt 点选元素 */
  elementPicker?: boolean;
  /** 关闭悬浮球 */
  floatingBallOff?: boolean;
  /** 已拉好的设备令牌（传入则不再重复拉取） */
  deviceToken?: string;
}

/** 拉取设备接入令牌（project 用自己的，admin 需带 ?projectId），失败返回空串 */
async function fetchDeviceToken(projectId: string, isAdmin: boolean): Promise<string> {
  try {
    const q = isAdmin ? `?projectId=${projectId}` : "";
    const res = await apiFetch(`/api/device-token${q}`);
    if (!res.ok) return "";
    const data = (await res.json()) as { token?: string };
    return data.token ?? "";
  } catch {
    return "";
  }
}

/** 新标签页打开内置 Demo 页，透传当前项目接入参数（projectId/deviceToken），打开即上线为在线设备 */
export async function openDemoPage(auth: DemoOpenOptions): Promise<void> {
  const q = new URLSearchParams();
  const projectId = auth.authEnabled ? auth.projectId : undefined;
  if (projectId) {
    q.set("projectId", projectId);
    const token = auth.deviceToken ?? (await fetchDeviceToken(projectId, auth.isAdmin));
    if (token) q.set("deviceToken", token);
  }
  if (auth.elementPicker) q.set("elementPicker", "1");
  if (auth.floatingBallOff) q.set("floatingBall", "0");
  const qs = q.toString();
  window.open(`/demo${qs ? `?${qs}` : ""}`, "_blank", "noopener");
}
