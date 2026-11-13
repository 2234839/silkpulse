/**
 * apiFetch —— 带 Authorization header 的 fetch 封装
 *
 * 控制台所有 HTTP 请求都应通过此函数，自动携带鉴权 header。
 * 密钥失效（401）时自动走一次重登/换钥并重试：页面长期开着、server 重启
 * 轮换 dev playground key 后，旧页面不会自愈，每次点按钮都失败——这是
 * 「AI 验证通过、用户点击失败」的根因，切面在此统一消除。
 */
import { useAuth } from "../composables/useAuth";

/**
 * 发起带鉴权的请求；401 时先 ensureValidKey 自愈再重试一次
 */
export async function apiFetch(url: string, options: RequestInit = {}): Promise<Response> {
  const { apiKey, ensureValidKey } = useAuth();
  const doFetch = () => {
    const headers = new Headers(options.headers);
    if (apiKey.value) headers.set("Authorization", `Bearer ${apiKey.value}`);
    return fetch(url, { ...options, headers });
  };

  let res = await doFetch();
  if (res.status === 401) {
    /** 密钥失效：重登成功则重试一次；仍失败则原样返回（调用方按需展示） */
    const recovered = await ensureValidKey().catch(() => false);
    if (recovered) res = await doFetch();
  }
  return res;
}

/** apiFetch 的 JSON 版本（自动解析响应体） */
export async function apiFetchJson<T = unknown>(
  url: string,
  options: RequestInit = {},
): Promise<T> {
  const res = await apiFetch(url, options);
  if (!res.ok) {
    const text = await res.text().catch(() => res.statusText);
    throw new Error(text || `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}
