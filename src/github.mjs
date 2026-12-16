// GitHub REST 客户端：令牌只从 vault.json 读取（默认 C:/my/key/vault.json，
// 可用 GITHUB_VAULT_PATH 覆盖）。不把令牌写进配置、日志或错误信息。
import fs from 'node:fs';

export const DEFAULT_VAULT_PATH = 'C:/my/key/vault.json';
export const DEFAULT_API_BASE = 'https://api.github.com';

export class GitHubError extends Error {
  constructor(message, { code = 'GITHUB_ERROR', status = null } = {}) {
    super(message);
    this.name = 'GitHubError';
    this.code = code;
    this.status = status;
  }
}

/** 把字符串里可能的 GitHub 令牌形态抹掉（错误信息 / 日志用）。 */
export function redactSecrets(text, token = '') {
  let out = String(text ?? '');
  if (token && token.length >= 8) out = out.split(token).join('<redacted-token>');
  out = out.replace(/gh[pousr]_[A-Za-z0-9]{16,}/g, '<redacted-token>');
  out = out.replace(/github_pat_[A-Za-z0-9_]{20,}/g, '<redacted-token>');
  return out;
}

/**
 * 从 vault 结构里取 GitHub 令牌。
 * 约定位置：vault.env.GITHUB_MCP_TOKEN（也兼容 vault.github.token）。
 * 每次都现读文件，改 vault 后无需重启 MCP 进程。
 */
export function readVaultToken({ vaultPath = process.env.GITHUB_VAULT_PATH || DEFAULT_VAULT_PATH, vault = null } = {}) {
  let data = vault;
  if (!data) {
    if (!fs.existsSync(vaultPath)) {
      throw new GitHubError(`GITHUB_TOKEN_UNAVAILABLE: vault 文件不存在：${vaultPath}`, { code: 'GITHUB_TOKEN_UNAVAILABLE' });
    }
    try {
      data = JSON.parse(fs.readFileSync(vaultPath, 'utf8'));
    } catch (cause) {
      throw new GitHubError(`GITHUB_TOKEN_UNAVAILABLE: vault 不是合法 JSON（${vaultPath}）：${cause.message}`, { code: 'GITHUB_TOKEN_UNAVAILABLE' });
    }
  }
  const raw = data?.env?.GITHUB_MCP_TOKEN ?? data?.github?.token ?? data?.github?.GITHUB_MCP_TOKEN ?? '';
  const token = typeof raw === 'string' ? raw.trim() : '';
  if (!token) {
    throw new GitHubError('GITHUB_TOKEN_MISSING: 请在 vault.json 的 env.GITHUB_MCP_TOKEN 配置 GitHub token', { code: 'GITHUB_TOKEN_MISSING' });
  }
  return token;
}

/**
 * 创建 GitHub REST 客户端。
 * 令牌在每次请求时从 vault 读取（现读现用，轮换生效）；返回值不暴露令牌。
 */
export function createGitHubClient({
  vaultPath = process.env.GITHUB_VAULT_PATH || DEFAULT_VAULT_PATH,
  apiBase = process.env.GITHUB_API_BASE || DEFAULT_API_BASE,
  fetchImpl = globalThis.fetch,
  timeoutMs = Number(process.env.GITHUB_HTTP_TIMEOUT_MS) > 0 ? Number(process.env.GITHUB_HTTP_TIMEOUT_MS) : 30_000,
  token = null,
} = {}) {
  if (typeof fetchImpl !== 'function') throw new GitHubError('fetchImpl 不可用', { code: 'GITHUB_FETCH_UNAVAILABLE' });
  const base = String(apiBase).replace(/\/+$/, '');
  const getToken = () => (token ? String(token).trim() : readVaultToken({ vaultPath }));

  async function request(method, endpoint, { query = null, body = undefined, headers = {} } = {}) {
    const tok = getToken();
    const url = new URL(base + endpoint);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
      }
    }
    const finalHeaders = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      Authorization: `Bearer ${tok}`,
      'User-Agent': 'github-mcp/0.1.0',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    };
    let res;
    try {
      res = await fetchImpl(url, {
        method,
        headers: finalHeaders,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (cause) {
      const reason = cause?.name === 'TimeoutError' ? `请求超时（${timeoutMs}ms）` : (cause?.message ?? String(cause));
      throw new GitHubError(`GITHUB_NETWORK_ERROR: ${redactSecrets(reason, tok)}`, { code: 'GITHUB_NETWORK_ERROR' });
    }
    const text = await res.text();
    let data = null;
    if (text) {
      try { data = JSON.parse(text); } catch { data = text; }
    }
    if (!res.ok) {
      const message = data && typeof data === 'object' && data.message ? String(data.message) : String(text).slice(0, 500);
      throw new GitHubError(`GITHUB_HTTP_${res.status}: ${redactSecrets(message, tok)}`, { code: `GITHUB_HTTP_${res.status}`, status: res.status });
    }
    return data;
  }

  return {
    request,
    apiBase: base,
  };
}
