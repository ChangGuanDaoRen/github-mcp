// GitHub REST 客户端：令牌只从 vault.json 读取（默认 C:/my/key/vault.json，
// 可用 GITHUB_VAULT_PATH 覆盖）。令牌不写进日志、错误信息或返回值。
import fs from 'node:fs';

export const VERSION = '0.2.0';
export const USER_AGENT = `github-mcp/${VERSION}`;
export const GITHUB_API_VERSION = '2026-03-10';
export const DEFAULT_VAULT_PATH = 'C:/my/key/vault.json';
export const DEFAULT_API_BASE = 'https://api.github.com';
export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_CONCURRENT_REQUESTS = 4;
export const DEFAULT_WRITE_MIN_INTERVAL_MS = 250;
export const DEFAULT_RATE_LIMIT_RETRIES = 2;
export const DEFAULT_RATE_LIMIT_MAX_WAIT_MS = 60_000;

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export class GitHubError extends Error {
  constructor(message, {
    code = 'GITHUB_ERROR',
    status = null,
    outcome = null,
    retryable = false,
    retryAfterSeconds = null,
    resetAt = null,
    rateLimit = null,
    requestId = null,
    details = null,
    reason = null,
  } = {}) {
    super(message);
    this.name = 'GitHubError';
    this.code = code;
    this.status = status;
    this.outcome = outcome;
    this.retryable = retryable;
    this.retryAfterSeconds = retryAfterSeconds;
    this.resetAt = resetAt;
    this.rateLimit = rateLimit;
    this.requestId = requestId;
    this.details = details;
    this.reason = reason;
  }
}

function configError(message) {
  return new GitHubError(`GITHUB_CONFIG_INVALID: ${message}`, { code: 'GITHUB_CONFIG_INVALID' });
}

function invalidArgument(message) {
  return new GitHubError(`INVALID_ARGUMENT: ${message}`, { code: 'INVALID_ARGUMENT', outcome: 'failed' });
}

/** 把字符串里可能的 GitHub 令牌形态抹掉（错误信息 / 日志用）。 */
export function redactSecrets(text, token = '') {
  let out = String(text ?? '');
  out = out.replace(/Authorization\s*:\s*[^\r\n]+/gi, 'Authorization: <redacted>');
  out = out.replace(/\bBearer\s+(?:<redacted-token>|[A-Za-z0-9._~+/=-]+)/gi, '<redacted-token>');
  if (token && token.length >= 8) out = out.split(token).join('<redacted-token>');
  out = out.replace(/\b(?:gh[pousr]_[A-Za-z0-9]{8,})\b/g, '<redacted-token>');
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, '<redacted-token>');
  return out;
}

function extractToken(data) {
  const raw = data?.env?.GITHUB_MCP_TOKEN ?? data?.github?.token ?? data?.github?.GITHUB_MCP_TOKEN ?? '';
  const token = typeof raw === 'string' ? raw.trim() : '';
  if (!token) {
    throw new GitHubError(
      'GITHUB_TOKEN_MISSING: 请在 vault.json 的 env.GITHUB_MCP_TOKEN 配置 GitHub token',
      { code: 'GITHUB_TOKEN_MISSING' },
    );
  }
  if (/[\u0000-\u001F\u007F]/.test(token)) {
    throw new GitHubError('GITHUB_TOKEN_INVALID: vault 中的 GitHub token 含非法控制字符', { code: 'GITHUB_TOKEN_INVALID' });
  }
  return token;
}

/**
 * 从 vault 读取 GitHub 令牌。
 * 默认位置 vault.env.GITHUB_MCP_TOKEN，兼容 vault.github.token / vault.github.GITHUB_MCP_TOKEN。
 * 错误信息不包含本机绝对路径、不包含令牌。
 */
export function readVaultToken({ vaultPath = process.env.GITHUB_VAULT_PATH || DEFAULT_VAULT_PATH, vault = null } = {}) {
  if (vault !== null) {
    if (typeof vault !== 'object' || vault === null || Array.isArray(vault)) {
      throw new GitHubError('GITHUB_VAULT_INVALID_JSON: vault 根节点必须是对象', { code: 'GITHUB_VAULT_INVALID_JSON' });
    }
    return extractToken(vault);
  }
  let stat;
  try {
    stat = fs.lstatSync(vaultPath);
  } catch (cause) {
    if (cause?.code === 'ENOENT') {
      throw new GitHubError('GITHUB_VAULT_NOT_FOUND: vault 文件不存在', { code: 'GITHUB_VAULT_NOT_FOUND' });
    }
    if (cause?.code === 'EACCES' || cause?.code === 'EPERM') {
      throw new GitHubError('GITHUB_VAULT_UNREADABLE: 无法读取 vault 文件（权限不足）', { code: 'GITHUB_VAULT_UNREADABLE' });
    }
    throw new GitHubError('GITHUB_VAULT_UNREADABLE: 无法读取 vault 文件', { code: 'GITHUB_VAULT_UNREADABLE' });
  }
  if (stat.isSymbolicLink()) {
    throw new GitHubError('GITHUB_VAULT_UNSAFE: vault 不能是符号链接，必须是普通文件', { code: 'GITHUB_VAULT_UNSAFE' });
  }
  if (!stat.isFile()) {
    throw new GitHubError('GITHUB_VAULT_UNSAFE: vault 必须是普通文件', { code: 'GITHUB_VAULT_UNSAFE' });
  }
  let text;
  try {
    text = fs.readFileSync(vaultPath, 'utf8');
  } catch (cause) {
    if (cause?.code === 'EACCES' || cause?.code === 'EPERM') {
      throw new GitHubError('GITHUB_VAULT_UNREADABLE: 无法读取 vault 文件（权限不足）', { code: 'GITHUB_VAULT_UNREADABLE' });
    }
    throw new GitHubError('GITHUB_VAULT_UNREADABLE: 无法读取 vault 文件', { code: 'GITHUB_VAULT_UNREADABLE' });
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    // 不回显 JSON.parse 的原始片段，避免把 vault 内容带进错误信息
    throw new GitHubError('GITHUB_VAULT_INVALID_JSON: vault 文件不是合法 JSON', { code: 'GITHUB_VAULT_INVALID_JSON' });
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw new GitHubError('GITHUB_VAULT_INVALID_JSON: vault 根节点必须是对象', { code: 'GITHUB_VAULT_INVALID_JSON' });
  }
  return extractToken(data);
}

function normalizePositiveInt(value, name, { min = 1 } = {}) {
  const num = Number(value);
  if (!Number.isSafeInteger(num) || num < min) {
    throw configError(`${name} 必须是大于等于 ${min} 的整数，当前值非法`);
  }
  return num;
}

function envInt(env, name, fallback, opts = {}) {
  const raw = env?.[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) throw configError(`${name} 必须是整数`);
  return normalizePositiveInt(text, name, opts);
}

function normalizeTimeout(value, env) {
  if (value !== undefined && value !== null) return normalizePositiveInt(value, 'GITHUB_HTTP_TIMEOUT_MS', { min: 1 });
  return envInt(env, 'GITHUB_HTTP_TIMEOUT_MS', DEFAULT_TIMEOUT_MS, { min: 1 });
}

function normalizeMaxResponseBytes(value, env) {
  if (value !== undefined && value !== null) return normalizePositiveInt(value, 'GITHUB_MAX_RESPONSE_BYTES', { min: 1 });
  return envInt(env, 'GITHUB_MAX_RESPONSE_BYTES', DEFAULT_MAX_RESPONSE_BYTES, { min: 1 });
}

function headerMap(headers) {
  const out = {};
  if (!headers) return out;
  if (typeof headers.forEach === 'function') {
    headers.forEach((value, key) => { out[String(key).toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value); });
    return out;
  }
  if (typeof headers === 'object') {
    for (const [key, value] of Object.entries(headers)) {
      if (value === undefined || value === null) continue;
      out[String(key).toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
    }
  }
  return out;
}

export function parseLinkHeader(linkHeader, baseUrl = DEFAULT_API_BASE) {
  const links = {};
  if (!linkHeader) return { links, has_next: false, next_page: null };
  const re = /<([^>]+)>;\s*rel="([^"]+)"/g;
  let match;
  while ((match = re.exec(String(linkHeader))) !== null) {
    const rel = match[2];
    try {
      links[rel] = new URL(match[1], baseUrl).toString();
    } catch {
      links[rel] = match[1];
    }
  }
  let nextPage = null;
  if (links.next) {
    try {
      const nextUrl = new URL(links.next);
      const p = nextUrl.searchParams.get('page');
      if (p !== null && /^\d+$/.test(p)) nextPage = Number(p);
    } catch {
      nextPage = null;
    }
  }
  return { links, has_next: Boolean(links.next), next_page: nextPage };
}

function parseRetryAfter(value) {
  if (value === undefined || value === null || value === '') return null;
  const text = String(value).trim();
  if (/^\d+(?:\.\d+)?$/.test(text)) return Math.max(0, Math.ceil(Number(text)));
  const ts = Date.parse(text);
  if (Number.isFinite(ts)) return Math.max(0, Math.ceil((ts - Date.now()) / 1000));
  return null;
}

function parseRateLimit(headers) {
  const get = (name) => headers[name.toLowerCase()];
  const toNum = (v) => {
    if (v === undefined || v === null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const resetSeconds = toNum(get('x-ratelimit-reset'));
  const limit = toNum(get('x-ratelimit-limit'));
  const remaining = toNum(get('x-ratelimit-remaining'));
  const used = toNum(get('x-ratelimit-used'));
  const retryAfterSeconds = parseRetryAfter(get('retry-after'));
  const hasAny = limit !== null || remaining !== null || resetSeconds !== null || used !== null || retryAfterSeconds !== null || get('x-ratelimit-resource');
  if (!hasAny) return null;
  return {
    limit,
    remaining,
    used,
    reset: resetSeconds,
    reset_at: resetSeconds !== null ? new Date(resetSeconds * 1000).toISOString() : null,
    resource: get('x-ratelimit-resource') ?? null,
    retry_after_seconds: retryAfterSeconds,
  };
}

function buildMeta(status, resHeaders, currentUrl, base) {
  const headers = headerMap(resHeaders);
  const rateLimit = parseRateLimit(headers);
  const pagination = parseLinkHeader(headers.link, base || currentUrl);
  return {
    status,
    request_id: headers['x-github-request-id'] ?? null,
    rate_limit: rateLimit,
    pagination,
  };
}

async function readBodyLimited(res, maxBytes) {
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        total += chunk.length;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch { /* ignore */ }
          throw new GitHubError('GITHUB_RESPONSE_TOO_LARGE: 响应体超过内存保护上限', {
            code: 'GITHUB_RESPONSE_TOO_LARGE',
            details: { limit_bytes: maxBytes },
          });
        }
        chunks.push(chunk);
      }
    } finally {
      try { reader.releaseLock?.(); } catch { /* ignore */ }
    }
    return Buffer.concat(chunks, total);
  }
  if (typeof res.arrayBuffer === 'function') {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) {
      throw new GitHubError('GITHUB_RESPONSE_TOO_LARGE: 响应体超过内存保护上限', {
        code: 'GITHUB_RESPONSE_TOO_LARGE',
        details: { limit_bytes: maxBytes },
      });
    }
    return buf;
  }
  if (typeof res.text === 'function') {
    const text = await res.text();
    const buf = Buffer.from(String(text ?? ''), 'utf8');
    if (buf.length > maxBytes) {
      throw new GitHubError('GITHUB_RESPONSE_TOO_LARGE: 响应体超过内存保护上限', {
        code: 'GITHUB_RESPONSE_TOO_LARGE',
        details: { limit_bytes: maxBytes },
      });
    }
    return buf;
  }
  return Buffer.alloc(0);
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new GitHubError('GITHUB_REQUEST_ABORTED: 请求已取消', { code: 'GITHUB_REQUEST_ABORTED', reason: 'aborted' }));
      return;
    }
    let timer;
    const onAbort = () => {
      clearTimeout(timer);
      reject(new GitHubError('GITHUB_REQUEST_ABORTED: 等待重试期间请求已取消', { code: 'GITHUB_REQUEST_ABORTED', reason: 'aborted' }));
    };
    timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

function parseSuccessBody(buf, resHeaders, responseType) {
  const headers = headerMap(resHeaders);
  const contentType = (headers['content-type'] || '').toLowerCase();
  const text = buf.toString('utf8');
  if (responseType === 'bytes') return buf;
  if (responseType === 'text') return text;
  if (responseType === 'json') {
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch (cause) {
      throw new GitHubError(`GITHUB_INVALID_JSON: 无法解析 GitHub JSON 响应：${cause.message}`, {
        code: 'GITHUB_INVALID_JSON',
        reason: 'parse',
      });
    }
  }
  // auto：声明是 JSON 的必须严格解析；非 JSON（如 text/plain）原样返回文本。
  const isJsonType = contentType.includes('json') && !contentType.includes('vnd.github.raw');
  if (isJsonType) {
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch (cause) {
      throw new GitHubError(`GITHUB_INVALID_JSON: 无法解析 GitHub JSON 响应：${cause.message}`, {
        code: 'GITHUB_INVALID_JSON',
        reason: 'parse',
      });
    }
  }
  if (!text) return null;
  const trimmed = text.trim();
  if (contentType === '' && (trimmed.startsWith('{') || trimmed.startsWith('['))) {
    try { return JSON.parse(text); } catch { /* 当普通文本处理 */ }
  }
  return text;
}

function classifyHttpError(status, buf, meta, token, method) {
  const write = !SAFE_METHODS.has(method);
  const text = buf.toString('utf8');
  let parsed = null;
  if (text) {
    try { parsed = JSON.parse(text); } catch { /* 非 JSON 错误体 */ }
  }
  const rawMessage = parsed && typeof parsed === 'object' && parsed.message
    ? String(parsed.message)
    : (text.slice(0, 500) || `HTTP ${status}`);
  const message = redactSecrets(rawMessage, token);
  const rate = meta.rate_limit;
  const lower = message.toLowerCase();
  if (status === 403 || status === 429) {
    const hasRetryAfter = rate?.retry_after_seconds !== null && rate?.retry_after_seconds !== undefined;
    const remainingZero = rate?.remaining === 0;
    const mentionsRate = lower.includes('rate limit') || lower.includes('abuse detection') || lower.includes('secondary rate');
    const secondary = lower.includes('secondary rate limit') || lower.includes('abuse detection')
      || (status === 429 && !remainingZero) || (hasRetryAfter && !remainingZero);
    const primary = remainingZero || lower.includes('rate limit exceeded') || lower.includes('api rate limit exceeded');
    if (secondary || primary || mentionsRate || hasRetryAfter) {
      const code = secondary ? 'GITHUB_RATE_LIMIT_SECONDARY' : 'GITHUB_RATE_LIMIT';
      const resetSeconds = rate?.reset ?? null;
      let retryAfterSeconds = rate?.retry_after_seconds ?? null;
      if (retryAfterSeconds === null && resetSeconds !== null) {
        retryAfterSeconds = Math.max(0, Math.ceil(resetSeconds - Date.now() / 1000));
      }
      const resetAt = resetSeconds !== null ? new Date(resetSeconds * 1000).toISOString() : null;
      const suffix = [];
      if (retryAfterSeconds !== null) suffix.push(`retry_after=${retryAfterSeconds}s`);
      if (resetAt) suffix.push(`reset_at=${resetAt}`);
      return new GitHubError(
        `${code}: ${message}${suffix.length ? `（${suffix.join('，')}）` : ''}`,
        {
          code,
          status,
          outcome: write ? 'failed' : null,
          retryable: true,
          retryAfterSeconds,
          resetAt,
          rateLimit: rate,
          requestId: meta.request_id,
        },
      );
    }
  }
  return new GitHubError(`GITHUB_HTTP_${status}: ${message}`, {
    code: `GITHUB_HTTP_${status}`,
    status,
    outcome: write ? 'failed' : null,
    rateLimit: rate,
    requestId: meta.request_id,
  });
}

function makeSemaphore(limit) {
  let active = 0;
  const waiters = [];
  const release = () => {
    active -= 1;
    const next = waiters.shift();
    if (next) next();
  };
  return async function run(task) {
    if (active >= limit) {
      await new Promise((resolve) => waiters.push(resolve));
    }
    active += 1;
    try {
      return await task();
    } finally {
      release();
    }
  };
}

/**
 * 创建 GitHub REST 客户端。
 * 令牌在每次请求时从 vault 读取（现读现用，轮换生效）；返回值不暴露令牌。
 * tokenProvider 可注入函数/异步函数（为将来 GitHub App Token 等扩展预留）。
 */
export function createGitHubClient({
  vaultPath = process.env.GITHUB_VAULT_PATH || DEFAULT_VAULT_PATH,
  apiBase = process.env.GITHUB_API_BASE || DEFAULT_API_BASE,
  fetchImpl = globalThis.fetch,
  timeoutMs,
  maxResponseBytes,
  maxConcurrentRequests,
  writeMinIntervalMs,
  rateLimitRetries,
  rateLimitMaxWaitMs,
  token = null,
  tokenProvider = null,
  env = process.env,
  now = () => Date.now(),
} = {}) {
  if (typeof fetchImpl !== 'function') throw new GitHubError('fetchImpl 不可用', { code: 'GITHUB_FETCH_UNAVAILABLE' });
  if (typeof tokenProvider === 'function' && token) throw configError('token 与 tokenProvider 不能同时提供');
  const base = String(apiBase).replace(/\/+$/, '');
  const resolvedTimeoutMs = normalizeTimeout(timeoutMs, env);
  const resolvedMaxResponseBytes = normalizeMaxResponseBytes(maxResponseBytes, env);
  const resolvedMaxConcurrent = maxConcurrentRequests !== undefined && maxConcurrentRequests !== null
    ? normalizePositiveInt(maxConcurrentRequests, 'GITHUB_MAX_CONCURRENT_REQUESTS', { min: 1 })
    : envInt(env, 'GITHUB_MAX_CONCURRENT_REQUESTS', DEFAULT_MAX_CONCURRENT_REQUESTS, { min: 1 });
  const resolvedWriteMinIntervalMs = writeMinIntervalMs !== undefined && writeMinIntervalMs !== null
    ? normalizePositiveInt(writeMinIntervalMs, 'GITHUB_WRITE_MIN_INTERVAL_MS', { min: 0 })
    : envInt(env, 'GITHUB_WRITE_MIN_INTERVAL_MS', DEFAULT_WRITE_MIN_INTERVAL_MS, { min: 0 });
  const resolvedRateLimitRetries = rateLimitRetries !== undefined && rateLimitRetries !== null
    ? normalizePositiveInt(rateLimitRetries, 'GITHUB_RATE_LIMIT_RETRIES', { min: 0 })
    : envInt(env, 'GITHUB_RATE_LIMIT_RETRIES', DEFAULT_RATE_LIMIT_RETRIES, { min: 0 });
  const resolvedRateLimitMaxWaitMs = rateLimitMaxWaitMs !== undefined && rateLimitMaxWaitMs !== null
    ? normalizePositiveInt(rateLimitMaxWaitMs, 'GITHUB_RATE_LIMIT_MAX_WAIT_MS', { min: 0 })
    : envInt(env, 'GITHUB_RATE_LIMIT_MAX_WAIT_MS', DEFAULT_RATE_LIMIT_MAX_WAIT_MS, { min: 0 });
  const withSlot = makeSemaphore(resolvedMaxConcurrent);

  let writeChain = Promise.resolve();
  let lastWriteStartedAt = -Infinity;

  const resolveToken = async () => {
    let raw;
    if (tokenProvider) raw = await tokenProvider();
    else if (token !== null && token !== undefined) raw = token;
    else raw = readVaultToken({ vaultPath });
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (!value) {
      throw new GitHubError('GITHUB_TOKEN_MISSING: GitHub token 为空', { code: 'GITHUB_TOKEN_MISSING' });
    }
    if (/[\u0000-\u001F\u007F]/.test(value)) {
      throw new GitHubError('GITHUB_TOKEN_INVALID: GitHub token 含非法控制字符', { code: 'GITHUB_TOKEN_INVALID' });
    }
    return value;
  };

  async function executeAttempt(method, url, { body, headers, responseType, signal, tok }) {
    const write = !SAFE_METHODS.has(method);
    if (signal?.aborted) {
      throw new GitHubError('GITHUB_REQUEST_ABORTED: 请求已取消（未发送）', {
        code: 'GITHUB_REQUEST_ABORTED',
        // 写请求即使本地判定未发送也按保守语义返回 outcome_unknown，避免调用方误判远端状态
        outcome: write ? 'outcome_unknown' : null,
        reason: 'aborted',
      });
    }
    const controller = new AbortController();
    let timedOut = false;
    let userAborted = Boolean(signal?.aborted);
    let stage = 'connect';
    let status = null;
    const onAbort = () => {
      userAborted = true;
      controller.abort();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, resolvedTimeoutMs);
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      const finalHeaders = {
        Accept: 'application/vnd.github+json',
        ...(headers || {}),
        'X-GitHub-Api-Version': GITHUB_API_VERSION,
        Authorization: `Bearer ${tok}`,
        'User-Agent': USER_AGENT,
      };
      if (body !== undefined && !Object.keys(finalHeaders).some((k) => k.toLowerCase() === 'content-type')) {
        finalHeaders['Content-Type'] = 'application/json';
      }
      let res;
      try {
        res = await fetchImpl(url, {
          method,
          headers: finalHeaders,
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: controller.signal,
        });
      } catch (cause) {
        if (timedOut) {
          throw new GitHubError(`GITHUB_TIMEOUT: 请求超时（${resolvedTimeoutMs}ms）`, {
            code: 'GITHUB_TIMEOUT',
            outcome: write ? 'outcome_unknown' : null,
            reason: 'timeout',
          });
        }
        if (userAborted || signal?.aborted) {
          throw new GitHubError('GITHUB_REQUEST_ABORTED: 请求已取消', {
            code: 'GITHUB_REQUEST_ABORTED',
            outcome: write ? 'outcome_unknown' : null,
            reason: 'aborted',
          });
        }
        if (cause instanceof GitHubError) throw cause;
        throw new GitHubError(`GITHUB_NETWORK_ERROR: ${redactSecrets(cause?.message ?? String(cause), tok)}`, {
          code: 'GITHUB_NETWORK_ERROR',
          outcome: write ? 'outcome_unknown' : null,
          reason: 'network',
        });
      }
      status = res.status;
      const meta = buildMeta(status, res.headers, url, base);
      stage = 'body';
      let buf;
      if (status === 204 || status === 304) {
        buf = Buffer.alloc(0);
      } else {
        try {
          buf = await readBodyLimited(res, resolvedMaxResponseBytes);
        } catch (cause) {
          if (timedOut) {
            throw new GitHubError(`GITHUB_TIMEOUT: 读取响应超时（${resolvedTimeoutMs}ms）`, {
              code: 'GITHUB_TIMEOUT',
              outcome: write ? 'outcome_unknown' : null,
              reason: 'timeout',
            });
          }
          if (userAborted || signal?.aborted) {
            throw new GitHubError('GITHUB_REQUEST_ABORTED: 读取响应时请求已取消', {
              code: 'GITHUB_REQUEST_ABORTED',
              outcome: write ? 'outcome_unknown' : null,
              reason: 'aborted',
            });
          }
          if (cause instanceof GitHubError) {
            if (write && !cause.outcome) {
              cause.outcome = status >= 200 && status < 300 ? 'outcome_unknown' : 'failed';
            }
            cause.status = status;
            cause.requestId = meta.request_id;
            cause.rateLimit = meta.rate_limit;
            throw cause;
          }
          throw new GitHubError(`GITHUB_RESPONSE_READ_ERROR: ${redactSecrets(cause?.message ?? String(cause), tok)}`, {
            code: 'GITHUB_RESPONSE_READ_ERROR',
            status,
            outcome: write ? 'outcome_unknown' : null,
            requestId: meta.request_id,
            rateLimit: meta.rate_limit,
            reason: 'body',
          });
        }
      }
      if (status < 200 || status >= 300) {
        throw classifyHttpError(status, buf, meta, tok, method);
      }
      stage = 'parse';
      let data;
      try {
        data = parseSuccessBody(buf, res.headers, responseType);
      } catch (cause) {
        if (cause instanceof GitHubError) {
          if (write && !cause.outcome) cause.outcome = 'outcome_unknown';
          cause.status = status;
          cause.requestId = meta.request_id;
          cause.rateLimit = meta.rate_limit;
          throw cause;
        }
        throw new GitHubError(`GITHUB_RESPONSE_PARSE_ERROR: ${redactSecrets(cause?.message ?? String(cause), tok)}`, {
          code: 'GITHUB_RESPONSE_PARSE_ERROR',
          status,
          outcome: write ? 'outcome_unknown' : null,
          requestId: meta.request_id,
          rateLimit: meta.rate_limit,
          reason: 'parse',
        });
      }
      return { data, meta };
    } catch (cause) {
      if (cause instanceof GitHubError) throw cause;
      if (timedOut) {
        throw new GitHubError(`GITHUB_TIMEOUT: 请求超时（${resolvedTimeoutMs}ms）`, {
          code: 'GITHUB_TIMEOUT',
          outcome: write ? 'outcome_unknown' : null,
          reason: 'timeout',
        });
      }
      if (userAborted || signal?.aborted) {
        throw new GitHubError('GITHUB_REQUEST_ABORTED: 请求已取消', {
          code: 'GITHUB_REQUEST_ABORTED',
          outcome: write ? 'outcome_unknown' : null,
          reason: 'aborted',
        });
      }
      throw new GitHubError(`GITHUB_RESPONSE_READ_ERROR: ${redactSecrets(cause?.message ?? String(cause), tok)}`, {
        code: 'GITHUB_RESPONSE_READ_ERROR',
        status,
        outcome: write ? 'outcome_unknown' : null,
        reason: stage,
      });
    } finally {
      clearTimeout(timer);
      try { signal?.removeEventListener?.('abort', onAbort); } catch { /* ignore */ }
    }
  }

  function scheduleWrite(task) {
    const run = writeChain.then(async () => {
      const elapsed = now() - lastWriteStartedAt;
      if (resolvedWriteMinIntervalMs > 0 && elapsed < resolvedWriteMinIntervalMs) {
        await sleep(resolvedWriteMinIntervalMs - elapsed);
      }
      return withSlot(async () => {
        lastWriteStartedAt = now();
        return task();
      });
    });
    writeChain = run.catch(() => {});
    return run;
  }

  async function request(method, endpoint, {
    query = null,
    body = undefined,
    headers = {},
    signal = null,
    responseType = 'auto',
    returnMeta = false,
  } = {}) {
    const upperMethod = String(method || 'GET').toUpperCase();
    if (!endpoint || typeof endpoint !== 'string' || !endpoint.startsWith('/') || /[\r\n]/.test(endpoint) || endpoint.includes('?') || endpoint.includes('#')) {
      throw invalidArgument('endpoint 必须是不含 query/fragment 的 / 开头路径');
    }
    const safe = SAFE_METHODS.has(upperMethod);
    const maxAttempts = safe ? 1 + resolvedRateLimitRetries : 1;
    let lastError;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        const tok = await resolveToken();
        const url = new URL(base + endpoint);
        if (query) {
          for (const [key, value] of Object.entries(query)) {
            if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
          }
        }
        const task = () => executeAttempt(upperMethod, url, { body, headers, responseType, signal, tok });
        const result = await (safe ? withSlot(task) : scheduleWrite(task));
        return returnMeta ? result : result.data;
      } catch (cause) {
        lastError = cause;
        const rateLimited = cause instanceof GitHubError
          && (cause.code === 'GITHUB_RATE_LIMIT' || cause.code === 'GITHUB_RATE_LIMIT_SECONDARY');
        if (safe && rateLimited && cause.retryable && attempt + 1 < maxAttempts) {
          let waitMs = null;
          if (cause.retryAfterSeconds !== null && cause.retryAfterSeconds !== undefined) {
            waitMs = Math.max(0, cause.retryAfterSeconds * 1000);
          } else if (cause.resetAt) {
            const resetMs = Date.parse(cause.resetAt);
            if (Number.isFinite(resetMs)) waitMs = Math.max(0, resetMs - now());
          }
          if (waitMs !== null && waitMs <= resolvedRateLimitMaxWaitMs) {
            await sleep(waitMs > 0 ? waitMs : 10, signal);
            continue;
          }
        }
        throw cause;
      }
    }
    throw lastError;
  }

  return {
    request,
    apiBase: base,
    timeoutMs: resolvedTimeoutMs,
    maxResponseBytes: resolvedMaxResponseBytes,
    getToken: resolveToken,
    /** 仅用于测试/诊断：当前生效配置（不含令牌）。 */
    config: {
      apiBase: base,
      apiVersion: GITHUB_API_VERSION,
      timeoutMs: resolvedTimeoutMs,
      maxResponseBytes: resolvedMaxResponseBytes,
      maxConcurrentRequests: resolvedMaxConcurrent,
      writeMinIntervalMs: resolvedWriteMinIntervalMs,
      rateLimitRetries: resolvedRateLimitRetries,
      rateLimitMaxWaitMs: resolvedRateLimitMaxWaitMs,
    },
  };
}

/**
 * 统一分页取一页：附加 page/per_page，返回 data + meta + 明确的 pagination 信息。
 * 不自动翻页；需要下一页时由调用方按 pagination.next_page 再次读取。
 */
export async function getPage(gh, endpoint, {
  query = {},
  page = 1,
  per_page = 30,
  signal = null,
  headers = {},
  responseType = 'json',
} = {}) {
  const { data, meta } = await gh.request('GET', endpoint, {
    query: { ...query, page, per_page },
    headers,
    responseType,
    signal,
    returnMeta: true,
  });
  return {
    data,
    meta,
    page,
    per_page,
    pagination: buildPagination(meta, { page, perPage: per_page }),
  };
}

export function buildPagination(meta, { page = 1, perPage = null, totalCount = undefined } = {}) {
  const info = meta?.pagination ?? { has_next: false, next_page: null };
  const out = {
    page,
    per_page: perPage,
    has_next: Boolean(info.has_next),
    next_page: info.has_next ? (info.next_page ?? null) : null,
    complete: !info.has_next,
  };
  if (totalCount !== undefined && totalCount !== null) out.total_count = totalCount;
  return out;
}
