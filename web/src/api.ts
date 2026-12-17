import type { Settings } from './types';
export class APIError extends Error {
  constructor(
    message: string,
    public status: number,
    public retryAfter = 0,
    public blockedUntil = '',
    public settings?: Settings,
  ) {
    super(message);
  }
}

let csrfToken = '';
const listCache = new Map<string, { etag: string; data: unknown }>();
export function setCSRF(token: string) {
  if (token !== csrfToken) listCache.clear();
  csrfToken = token;
}
export function getCSRF() {
  return csrfToken;
}

export async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body && typeof options.body === 'string')
    headers.set('Content-Type', 'application/json');
  if (options.method && !['GET', 'HEAD'].includes(options.method))
    headers.set('X-CSRF-Token', csrfToken);
  const cacheable = (!options.method || options.method === 'GET') && path.startsWith('/items?');
  const cached = cacheable ? listCache.get(path) : undefined;
  if (cached) headers.set('If-None-Match', cached.etag);
  let response: Response;
  try {
    response = await fetch(`/api${path}`, {
      ...options,
      headers,
      credentials: 'same-origin',
      cache: 'no-store',
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new APIError('无法连接服务器，请检查网络后重试。', 0);
  }
  if (response.status === 304 && cached) return cached.data as T;
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    const defaults: Record<number, string> = {
      401: '登录已过期，请重新输入共享密码。',
      403: '请求未通过验证，请刷新页面后重试。',
      404: '内容已被删除或清理，请刷新列表。',
      413: '文件或文本超过大小限制。',
      429: '操作过于频繁，请稍后重试。',
      507: '服务器空间不足，请清理内容后重试。',
    };
    const retryAfter = Number(body?.retry_after ?? response.headers.get('Retry-After') ?? 0);
    throw new APIError(
      body?.error || defaults[response.status] || '操作失败，请稍后重试。',
      response.status,
      Number.isSafeInteger(retryAfter) && retryAfter > 0 ? retryAfter : 0,
      typeof body?.blocked_until === 'string' ? body.blocked_until : '',
      body?.settings,
    );
  }
  if (response.status === 204) return undefined as T;
  const data = await response.json();
  if (cacheable) {
    const etag = response.headers.get('ETag');
    if (etag) {
      // Retain only two queries in memory. Signing out discards all private data.
      listCache.delete(path);
      listCache.set(path, { etag, data });
      while (listCache.size > 2) listCache.delete(listCache.keys().next().value!);
    }
  }
  return data;
}
