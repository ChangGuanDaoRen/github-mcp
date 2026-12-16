import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  GITHUB_API_VERSION,
  GitHubError,
  VERSION,
  buildPagination,
  createGitHubClient,
  getPage,
  parseLinkHeader,
  readVaultToken,
  redactSecrets,
} from '../src/github.mjs';

const FAKE_TOKEN = 'ghp_FAKEtoken0123456789abcdefghijklmnopqr';
const NEW_TOKEN = 'ghp_NEWtoken0123456789abcdefghijklmnopqrs';
const PAT_TOKEN = 'github_pat_FAKE_0123456789abcdefghijklmnopqrstuvwxyz';

const cleanup = [];
after(() => {
  for (const fn of cleanup.reverse()) {
    try { fn(); } catch { /* ignore */ }
  }
});

function tempVault(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghmcp-vault-'));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'vault.json');
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content), 'utf8');
  return { dir, file };
}

function makeResponse({ status = 200, body, headers = {} } = {}) {
  const h = new Headers(headers);
  let payload = body;
  if (payload !== undefined && payload !== null && typeof payload !== 'string' && !(payload instanceof Uint8Array) && !Buffer.isBuffer(payload) && !(payload instanceof ArrayBuffer)) {
    payload = JSON.stringify(payload);
    if (!h.has('content-type')) h.set('content-type', 'application/json');
  }
  if (payload === undefined) payload = status === 204 || status === 304 ? null : '';
  if (payload === '' && status !== 204 && status !== 304 && !h.has('content-type')) {
    h.set('content-type', 'application/json');
  }
  return new Response(payload, { status, headers: h });
}

function fakeFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const call = {
      url: String(url),
      method: init.method ?? 'GET',
      headers: init.headers ?? {},
      body: init.body ? JSON.parse(init.body) : undefined,
      signal: init.signal,
    };
    calls.push(call);
    const result = await handler(call);
    if (result instanceof Response) return result;
    return makeResponse(result || {});
  };
  return { fetchImpl, calls };
}

function client(vaultPath, fetchImpl, extra = {}) {
  return createGitHubClient({
    vaultPath,
    apiBase: 'https://api.example.test',
    fetchImpl,
    env: {},
    writeMinIntervalMs: 0,
    ...extra,
  });
}

test('vault：读取 env 与兼容位置、错误分类且不泄漏路径/令牌', () => {
  const a = tempVault({ env: { GITHUB_MCP_TOKEN: ` ${FAKE_TOKEN} ` } });
  assert.equal(readVaultToken({ vaultPath: a.file }), FAKE_TOKEN);
  const b = tempVault({ github: { token: NEW_TOKEN } });
  assert.equal(readVaultToken({ vaultPath: b.file }), NEW_TOKEN);
  const c = tempVault({ github: { GITHUB_MCP_TOKEN: PAT_TOKEN } });
  assert.equal(readVaultToken({ vaultPath: c.file }), PAT_TOKEN);

  const empty = tempVault({ env: {} });
  assert.throws(() => readVaultToken({ vaultPath: empty.file }), (e) => e.code === 'GITHUB_TOKEN_MISSING');

  const missing = path.join(os.tmpdir(), `ghmcp-missing-${Date.now()}.json`);
  assert.throws(() => readVaultToken({ vaultPath: missing }), (e) => {
    assert.equal(e.code, 'GITHUB_VAULT_NOT_FOUND');
    assert.ok(!e.message.includes(os.tmpdir()));
    return true;
  });

  const bad = tempVault(`{"env":{"GITHUB_MCP_TOKEN":"${FAKE_TOKEN}"}, broken`);
  assert.throws(() => readVaultToken({ vaultPath: bad.file }), (e) => {
    assert.equal(e.code, 'GITHUB_VAULT_INVALID_JSON');
    assert.ok(!e.message.includes(FAKE_TOKEN));
    assert.ok(!e.message.includes(bad.dir));
    return true;
  });

  const dirAsVault = tempVault({});
  assert.throws(() => readVaultToken({ vaultPath: dirAsVault.dir }), (e) => e.code === 'GITHUB_VAULT_UNSAFE');

  const badToken = tempVault({ env: { GITHUB_MCP_TOKEN: 'ghp_FAKE\nInjected: 1' } });
  assert.throws(() => readVaultToken({ vaultPath: badToken.file }), (e) => e.code === 'GITHUB_TOKEN_INVALID');

  // 权限不足错误路径（模拟 fs.readFileSync/lstatSync 抛 EACCES），信息不含路径
  const permFile = tempVault({ env: { GITHUB_MCP_TOKEN: FAKE_TOKEN } });
  const origRead = fs.readFileSync;
  fs.readFileSync = () => { const err = new Error('denied'); err.code = 'EACCES'; throw err; };
  try {
    assert.throws(() => readVaultToken({ vaultPath: permFile.file }), (e) => {
      assert.equal(e.code, 'GITHUB_VAULT_UNREADABLE');
      assert.ok(!e.message.includes(permFile.dir));
      return true;
    });
  } finally {
    fs.readFileSync = origRead;
  }
  const origLstat = fs.lstatSync;
  fs.lstatSync = () => { const err = new Error('denied'); err.code = 'EPERM'; throw err; };
  try {
    assert.throws(() => readVaultToken({ vaultPath: permFile.file }), (e) => e.code === 'GITHUB_VAULT_UNREADABLE');
  } finally {
    fs.lstatSync = origLstat;
  }
});

test('vault：符号链接被拒绝', () => {
  const vault = tempVault({ env: { GITHUB_MCP_TOKEN: FAKE_TOKEN } });
  const link = path.join(vault.dir, 'vault-link.json');
  try {
    fs.symlinkSync(vault.file, link, 'file');
    assert.throws(() => readVaultToken({ vaultPath: link }), (e) => e.code === 'GITHUB_VAULT_UNSAFE');
  } catch (err) {
    if (!['EPERM', 'EACCES', 'UNKNOWN', 'ENOTSUP'].includes(err.code)) throw err;
    // Windows 非管理员不能创建文件符号链接：模拟 lstat 返回符号链接，覆盖同一检查分支
    const origLstat = fs.lstatSync;
    fs.lstatSync = () => ({ isSymbolicLink: () => true, isFile: () => false });
    try {
      assert.throws(() => readVaultToken({ vaultPath: link }), (e) => e.code === 'GITHUB_VAULT_UNSAFE');
    } finally {
      fs.lstatSync = origLstat;
    }
  }
});

test('redactSecrets：classic / fine-grained / Bearer / Authorization 全覆盖', () => {
  const text = `Authorization: Bearer abc.def token=${FAKE_TOKEN} pat=${PAT_TOKEN} o=${'gho_FAKEtoken0123456789abcdef'} s=${'ghs_FAKEtoken0123456789abcdef'}`;
  const out = redactSecrets(text, FAKE_TOKEN);
  assert.ok(!out.includes(FAKE_TOKEN));
  assert.ok(!out.includes(PAT_TOKEN));
  assert.ok(!out.includes('gho_FAKE'));
  assert.ok(!out.includes('ghs_FAKE'));
  assert.ok(!out.includes('abc.def'));
  assert.ok(out.includes('<redacted'));
});

test('请求头：API 版本 2026-03-10、User-Agent、Bearer、写请求 Content-Type、query 编码', async () => {
  const vault = tempVault({ env: { GITHUB_MCP_TOKEN: FAKE_TOKEN } });
  const { fetchImpl, calls } = fakeFetch(() => ({ body: { ok: true } }));
  const gh = client(vault.file, fetchImpl);
  const data = await gh.request('GET', '/repos/a/b', { query: { state: 'open', per_page: 5, skip: '' } });
  assert.deepEqual(data, { ok: true });
  assert.equal(GITHUB_API_VERSION, '2026-03-10');
  assert.equal(VERSION, '0.2.0');
  assert.equal(calls[0].url, 'https://api.example.test/repos/a/b?state=open&per_page=5');
  assert.equal(calls[0].headers.Authorization, `Bearer ${FAKE_TOKEN}`);
  assert.equal(calls[0].headers['X-GitHub-Api-Version'], '2026-03-10');
  assert.equal(calls[0].headers['User-Agent'], `github-mcp/${VERSION}`);
  assert.ok(calls[0].headers.Accept.includes('application/vnd.github+json'));
  await gh.request('POST', '/x', { body: { a: 1 } });
  assert.equal(calls[1].headers['Content-Type'], 'application/json');
  assert.deepEqual(calls[1].body, { a: 1 });
});

test('请求头不可被调用方覆盖 Authorization / API 版本', async () => {
  const vault = tempVault({ env: { GITHUB_MCP_TOKEN: FAKE_TOKEN } });
  const { fetchImpl, calls } = fakeFetch(() => ({ body: {} }));
  const gh = client(vault.file, fetchImpl);
  await gh.request('GET', '/x', { headers: { Authorization: 'Bearer evil', 'X-GitHub-Api-Version': '1999-01-01' } });
  assert.equal(calls[0].headers.Authorization, `Bearer ${FAKE_TOKEN}`);
  assert.equal(calls[0].headers['X-GitHub-Api-Version'], '2026-03-10');
});

test('令牌每次请求现读 vault，轮换无需重建客户端；支持异步 tokenProvider', async () => {
  const vault = tempVault({ env: { GITHUB_MCP_TOKEN: FAKE_TOKEN } });
  const { fetchImpl, calls } = fakeFetch(() => ({ body: { ok: true } }));
  const gh = client(vault.file, fetchImpl);
  await gh.request('GET', '/user');
  fs.writeFileSync(vault.file, JSON.stringify({ env: { GITHUB_MCP_TOKEN: NEW_TOKEN } }), 'utf8');
  await gh.request('GET', '/user');
  assert.equal(calls[0].headers.Authorization, `Bearer ${FAKE_TOKEN}`);
  assert.equal(calls[1].headers.Authorization, `Bearer ${NEW_TOKEN}`);

  let n = 0;
  const providerClient = createGitHubClient({
    apiBase: 'https://api.example.test',
    fetchImpl,
    env: {},
    tokenProvider: async () => { n += 1; return n === 1 ? FAKE_TOKEN : NEW_TOKEN; },
  });
  await providerClient.request('GET', '/user');
  await providerClient.request('GET', '/user');
  assert.equal(calls[2].headers.Authorization, `Bearer ${FAKE_TOKEN}`);
  assert.equal(calls[3].headers.Authorization, `Bearer ${NEW_TOKEN}`);
});

test('HTTP：正常 JSON、非 JSON 文本、204、空 200、错误状态码保留状态', async () => {
  const vault = tempVault({ env: { GITHUB_MCP_TOKEN: FAKE_TOKEN } });
  let mode = 'json';
  const { fetchImpl } = fakeFetch(() => {
    if (mode === 'json') return { body: { a: 1 } };
    if (mode === 'text') return { status: 200, body: 'plain text', headers: { 'content-type': 'text/plain' } };
    if (mode === '204') return { status: 204, body: null };
    if (mode === 'empty') return { status: 200, body: '', headers: { 'content-type': 'application/json' } };
    if (mode === 'invalid-json') return { status: 200, body: '{broken', headers: { 'content-type': 'application/json' } };
    if (mode === '404') return { status: 404, body: { message: `Not Found ${FAKE_TOKEN}` } };
    if (mode === '500') return { status: 500, body: 'oops', headers: { 'content-type': 'text/plain' } };
    return { body: {} };
  });
  const gh = client(vault.file, fetchImpl);
  assert.deepEqual(await gh.request('GET', '/json'), { a: 1 });
  mode = 'text';
  assert.equal(await gh.request('GET', '/text'), 'plain text');
  assert.equal(await gh.request('GET', '/text', { responseType: 'bytes' }).then((b) => b.toString('utf8')), 'plain text');
  mode = '204';
  assert.equal(await gh.request('DELETE', '/none'), null);
  mode = 'empty';
  assert.equal(await gh.request('GET', '/empty'), null);
  mode = 'invalid-json';
  await assert.rejects(() => gh.request('GET', '/bad'), (e) => {
    assert.equal(e.code, 'GITHUB_INVALID_JSON');
    return true;
  });
  mode = '404';
  await assert.rejects(() => gh.request('GET', '/missing'), (e) => {
    assert.equal(e.code, 'GITHUB_HTTP_404');
    assert.equal(e.status, 404);
    assert.ok(!e.message.includes(FAKE_TOKEN));
    return true;
  });
  mode = '500';
  await assert.rejects(() => gh.request('GET', '/err'), (e) => {
    assert.equal(e.code, 'GITHUB_HTTP_500');
    assert.equal(e.status, 500);
    assert.match(e.message, /oops/);
    return true;
  });
});

test('HTTP：超时（连接阶段与响应体读取阶段）区分，且写请求为 outcome_unknown', async () => {
  const vault = tempVault({ env: { GITHUB_MCP_TOKEN: FAKE_TOKEN } });
  const hangFetch = async (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  });
  const gh = client(vault.file, hangFetch, { timeoutMs: 30 });
  await assert.rejects(() => gh.request('GET', '/slow'), (e) => {
    assert.equal(e.code, 'GITHUB_TIMEOUT');
    assert.equal(e.outcome, null);
    return true;
  });
  await assert.rejects(() => gh.request('POST', '/slow', { body: { a: 1 } }), (e) => {
    assert.equal(e.code, 'GITHUB_TIMEOUT');
    assert.equal(e.outcome, 'outcome_unknown');
    return true;
  });

  const bodyHangFetch = async (_url, init) => {
    let ctrl;
    const stream = new ReadableStream({
      start(controller) {
        ctrl = controller;
        controller.enqueue(new TextEncoder().encode('{"partial":'));
        init.signal.addEventListener('abort', () => {
          try { ctrl.error(new DOMException('aborted', 'AbortError')); } catch { /* ignore */ }
        });
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const gh2 = client(vault.file, bodyHangFetch, { timeoutMs: 30 });
  await assert.rejects(() => gh2.request('GET', '/slow-body'), (e) => e.code === 'GITHUB_TIMEOUT');
  await assert.rejects(() => gh2.request('PUT', '/slow-body', { body: { a: 1 } }), (e) => {
    assert.equal(e.code, 'GITHUB_TIMEOUT');
    assert.equal(e.outcome, 'outcome_unknown');
    return true;
  });
});

test('HTTP：请求取消、响应体读取失败、网络错误区分且脱敏', async () => {
  const vault = tempVault({ env: { GITHUB_MCP_TOKEN: FAKE_TOKEN } });
  const { fetchImpl } = fakeFetch(async (_call) => {
    throw new DOMException('aborted', 'AbortError');
  });
  const gh = client(vault.file, fetchImpl, { timeoutMs: 5000 });
  const ctrl = new AbortController();
  ctrl.abort();
  await assert.rejects(() => gh.request('GET', '/x', { signal: ctrl.signal }), (e) => {
    assert.equal(e.code, 'GITHUB_REQUEST_ABORTED');
    return true;
  });

  const { fetchImpl: netFetch } = fakeFetch(() => { throw new Error(`socket closed ${FAKE_TOKEN}`); });
  const netGh = client(vault.file, netFetch);
  await assert.rejects(() => netGh.request('GET', '/user'), (e) => {
    assert.equal(e.code, 'GITHUB_NETWORK_ERROR');
    assert.ok(!e.message.includes(FAKE_TOKEN));
    return true;
  });
  await assert.rejects(() => netGh.request('POST', '/issues', { body: { title: 'x' } }), (e) => {
    assert.equal(e.code, 'GITHUB_NETWORK_ERROR');
    assert.equal(e.outcome, 'outcome_unknown');
    assert.ok(!e.message.includes(FAKE_TOKEN));
    return true;
  });

  const brokenBodyFetch = async () => {
    const stream = new ReadableStream({
      pull(controller) {
        controller.error(new Error('connection reset while reading'));
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const broken = client(vault.file, brokenBodyFetch);
  await assert.rejects(() => broken.request('GET', '/x'), (e) => e.code === 'GITHUB_RESPONSE_READ_ERROR');
  await assert.rejects(() => broken.request('POST', '/x', { body: {} }), (e) => {
    assert.equal(e.code, 'GITHUB_RESPONSE_READ_ERROR');
    assert.equal(e.outcome, 'outcome_unknown');
    return true;
  });
});

test('在途写请求取消：GITHUB_REQUEST_ABORTED 且 outcome_unknown（本地取消不代表远端回滚）', async () => {
  const vault = tempVault({ env: { GITHUB_MCP_TOKEN: FAKE_TOKEN } });
  const { fetchImpl, calls } = fakeFetch(({ signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  }));
  const gh = client(vault.file, fetchImpl, { timeoutMs: 5000 });
  const controller = new AbortController();
  const pending = gh.request('POST', '/repos/o/r/issues', { body: { title: 'x' }, signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 20));
  controller.abort();
  await assert.rejects(() => pending, (e) => {
    assert.equal(e.code, 'GITHUB_REQUEST_ABORTED');
    assert.equal(e.outcome, 'outcome_unknown');
    return true;
  });
  assert.equal(calls.length, 1);

  // 已取消的信号在发请求前传入：同样按写请求保守返回 outcome_unknown，不发送 HTTP 请求
  const pre = new AbortController();
  pre.abort();
  const before = calls.length;
  await assert.rejects(() => gh.request('PUT', '/repos/o/r/contents/a.txt', { body: { message: 'm', content: '' }, signal: pre.signal }), (e) => {
    assert.equal(e.code, 'GITHUB_REQUEST_ABORTED');
    assert.equal(e.outcome, 'outcome_unknown');
    return true;
  });
  assert.equal(calls.length, before);
});

test('HTTP：超大响应触发 GITHUB_RESPONSE_TOO_LARGE 内存保护', async () => {
  const vault = tempVault({ env: { GITHUB_MCP_TOKEN: FAKE_TOKEN } });
  const { fetchImpl } = fakeFetch(() => ({ body: '0123456789abcdef' }));
  const gh = client(vault.file, fetchImpl, { maxResponseBytes: 10 });
  await assert.rejects(() => gh.request('GET', '/large'), (e) => e.code === 'GITHUB_RESPONSE_TOO_LARGE');
  const { fetchImpl: writeFetch } = fakeFetch(() => ({ status: 201, body: '0123456789abcdef' }));
  const writeGh = client(vault.file, writeFetch, { maxResponseBytes: 10 });
  await assert.rejects(() => writeGh.request('POST', '/x', { body: {} }), (e) => {
    assert.equal(e.code, 'GITHUB_RESPONSE_TOO_LARGE');
    assert.equal(e.outcome, 'outcome_unknown');
    return true;
  });
});

test('配置校验：非法超时/响应上限等抛 GITHUB_CONFIG_INVALID', () => {
  assert.throws(() => createGitHubClient({ apiBase: 'https://api.example.test', env: { GITHUB_HTTP_TIMEOUT_MS: 'abc' } }), (e) => e.code === 'GITHUB_CONFIG_INVALID');
  assert.throws(() => createGitHubClient({ apiBase: 'https://api.example.test', env: { GITHUB_HTTP_TIMEOUT_MS: '0' } }), (e) => e.code === 'GITHUB_CONFIG_INVALID');
  assert.throws(() => createGitHubClient({ apiBase: 'https://api.example.test', env: { GITHUB_MAX_RESPONSE_BYTES: '-1' } }), (e) => e.code === 'GITHUB_CONFIG_INVALID');
  assert.throws(() => createGitHubClient({ apiBase: 'https://api.example.test', env: { GITHUB_MAX_CONCURRENT_REQUESTS: 'x' } }), (e) => e.code === 'GITHUB_CONFIG_INVALID');
  const gh = createGitHubClient({ apiBase: 'https://api.example.test', env: {}, fetchImpl: async () => new Response('{}') });
  assert.equal(gh.config.apiVersion, '2026-03-10');
  assert.equal(gh.config.timeoutMs, 30000);
});

test('写入非幂等请求：HTTP 冲突/错误为 failed 且不自动重试', async () => {
  const vault = tempVault({ env: { GITHUB_MCP_TOKEN: FAKE_TOKEN } });
  const { fetchImpl, calls } = fakeFetch(() => ({
    status: 409,
    body: { message: 'a.txt does not match abcdef' },
  }));
  const gh = client(vault.file, fetchImpl, { rateLimitRetries: 2 });
  await assert.rejects(() => gh.request('PUT', '/repos/o/r/contents/a.txt', { body: { message: 'm', content: '' } }), (e) => {
    assert.equal(e.code, 'GITHUB_HTTP_409');
    assert.equal(e.status, 409);
    assert.equal(e.outcome, 'failed');
    return true;
  });
  assert.equal(calls.length, 1);
});

test('速率限制：GET 遇到 429/Retry-After 安全退避重试；写请求不重试', async () => {
  const vault = tempVault({ env: { GITHUB_MCP_TOKEN: FAKE_TOKEN } });
  let n = 0;
  const { fetchImpl, calls } = fakeFetch(() => {
    n += 1;
    if (n === 1) {
      return {
        status: 429,
        headers: { 'retry-after': '0', 'x-ratelimit-limit': '60', 'x-ratelimit-remaining': '1', 'x-ratelimit-used': '59' },
        body: { message: 'You have exceeded a secondary rate limit' },
      };
    }
    return { body: { ok: true } };
  });
  const gh = client(vault.file, fetchImpl, { rateLimitRetries: 1, rateLimitMaxWaitMs: 1000 });
  assert.deepEqual(await gh.request('GET', '/user'), { ok: true });
  assert.equal(calls.length, 2);

  let writes = 0;
  const writeFetch = fakeFetch(() => {
    writes += 1;
    return { status: 429, headers: { 'retry-after': '0' }, body: { message: 'You have exceeded a secondary rate limit' } };
  });
  const writeGh = client(vault.file, writeFetch.fetchImpl, { rateLimitRetries: 2, rateLimitMaxWaitMs: 1000 });
  await assert.rejects(() => writeGh.request('POST', '/repos/o/r/issues', { body: { title: 'x' } }), (e) => {
    assert.equal(e.code, 'GITHUB_RATE_LIMIT_SECONDARY');
    assert.equal(e.outcome, 'failed');
    assert.equal(e.retryAfterSeconds, 0);
    assert.equal(e.status, 429);
    return true;
  });
  assert.equal(writes, 1);
});

test('速率限制：403 primary / secondary / 非限流权限错误分类，提供重试时间', async () => {
  const vault = tempVault({ env: { GITHUB_MCP_TOKEN: FAKE_TOKEN } });
  const reset = Math.floor(Date.now() / 1000) + 120;
  const primaryFetch = fakeFetch(() => ({
    status: 403,
    headers: { 'x-ratelimit-limit': '60', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset), 'x-github-request-id': 'REQ-P' },
    body: { message: 'API rate limit exceeded for user' },
  }));
  const primaryGh = client(vault.file, primaryFetch.fetchImpl, { rateLimitRetries: 2, rateLimitMaxWaitMs: 100 });
  await assert.rejects(() => primaryGh.request('GET', '/user'), (e) => {
    assert.equal(e.code, 'GITHUB_RATE_LIMIT');
    assert.equal(e.status, 403);
    assert.equal(e.retryable, true);
    assert.ok(e.retryAfterSeconds > 0);
    assert.ok(e.resetAt);
    assert.equal(e.requestId, 'REQ-P');
    assert.equal(e.rateLimit.remaining, 0);
    return true;
  });
  assert.equal(primaryFetch.calls.length, 1);

  const secondaryFetch = fakeFetch(() => ({
    status: 403,
    headers: { 'retry-after': '3', 'x-ratelimit-remaining': '20' },
    body: { message: 'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.' },
  }));
  const secondaryGh = client(vault.file, secondaryFetch.fetchImpl, { rateLimitRetries: 0, rateLimitMaxWaitMs: 0 });
  await assert.rejects(() => secondaryGh.request('GET', '/user'), (e) => {
    assert.equal(e.code, 'GITHUB_RATE_LIMIT_SECONDARY');
    assert.equal(e.retryAfterSeconds, 3);
    assert.equal(e.retryable, true);
    return true;
  });

  const plainFetch = fakeFetch(() => ({ status: 403, body: { message: 'Resource not accessible by personal access token' } }));
  const plainGh = client(vault.file, plainFetch.fetchImpl);
  await assert.rejects(() => plainGh.request('GET', '/user'), (e) => {
    assert.equal(e.code, 'GITHUB_HTTP_403');
    assert.equal(e.outcome, null);
    return true;
  });
});

test('返回 meta：分页 Link、rate limit、request id；不携带 Authorization 等敏感头', async () => {
  const vault = tempVault({ env: { GITHUB_MCP_TOKEN: FAKE_TOKEN } });
  const headers = {
    'content-type': 'application/json',
    link: '<https://api.example.test/items?page=2&per_page=2>; rel="next", <https://api.example.test/items?page=5&per_page=2>; rel="last"',
    'x-github-request-id': 'REQ-1',
    'x-ratelimit-limit': '5000',
    'x-ratelimit-remaining': '4999',
    'x-ratelimit-used': '1',
    'x-ratelimit-reset': '1900000000',
    'x-ratelimit-resource': 'core',
  };
  const { fetchImpl } = fakeFetch(() => ({ headers, body: [{ id: 1 }, { id: 2 }] }));
  const gh = client(vault.file, fetchImpl);
  const { data, meta } = await gh.request('GET', '/items', { returnMeta: true });
  assert.equal(data.length, 2);
  assert.equal(meta.status, 200);
  assert.equal(meta.request_id, 'REQ-1');
  assert.equal(meta.rate_limit.remaining, 4999);
  assert.equal(meta.pagination.has_next, true);
  assert.equal(meta.pagination.next_page, 2);
  assert.ok(meta.pagination.links.last);
  assert.ok(!JSON.stringify(meta).includes(FAKE_TOKEN));
  assert.ok(!JSON.stringify(meta).includes(FAKE_TOKEN));
});

test('分页：parseLinkHeader / getPage / buildPagination 判断下一页与最后一页', async () => {
  const parsed = parseLinkHeader('<https://api.example.test/x?page=2>; rel="next", <https://api.example.test/x?page=4>; rel="last"', 'https://api.example.test');
  assert.equal(parsed.has_next, true);
  assert.equal(parsed.next_page, 2);
  assert.equal(parsed.links.last, 'https://api.example.test/x?page=4');
  const last = parseLinkHeader('<https://api.example.test/x?page=1>; rel="prev"', 'https://api.example.test');
  assert.equal(last.has_next, false);
  assert.equal(last.next_page, null);
  assert.equal(buildPagination({ pagination: { has_next: false, next_page: null } }, { page: 3, perPage: 30 }).complete, true);
  assert.equal(buildPagination({ pagination: { has_next: true, next_page: 4 } }, { page: 3, perPage: 30 }).complete, false);

  const vault = tempVault({ env: { GITHUB_MCP_TOKEN: FAKE_TOKEN } });
  const { fetchImpl, calls } = fakeFetch(({ url }) => {
    if (new URL(url).searchParams.get('page') === '2') return { headers: { 'content-type': 'application/json' }, body: { items: [3] } };
    return {
      headers: {
        'content-type': 'application/json',
        link: '<https://api.example.test/list?page=2&per_page=2>; rel="next"',
      },
      body: { items: [1, 2] },
    };
  });
  const gh = client(vault.file, fetchImpl);
  const page1 = await getPage(gh, '/list', { query: { q: 'x' }, page: 1, per_page: 2 });
  assert.deepEqual(page1.data.items, [1, 2]);
  assert.equal(page1.pagination.has_next, true);
  assert.equal(page1.pagination.next_page, 2);
  assert.equal(page1.pagination.complete, false);
  assert.equal(calls[0].url, 'https://api.example.test/list?q=x&page=1&per_page=2');
  const page2 = await getPage(gh, '/list', { query: { q: 'x' }, page: 2, per_page: 2 });
  assert.equal(page2.pagination.has_next, false);
  assert.equal(page2.pagination.complete, true);
  assert.equal(page2.pagination.next_page, null);
});

test('进程内并发控制：并发不超过配置上限', async () => {
  const vault = tempVault({ env: { GITHUB_MCP_TOKEN: FAKE_TOKEN } });
  let active = 0;
  let maxActive = 0;
  const fetchImpl = async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 25));
    active -= 1;
    return makeResponse({ body: { ok: true } });
  };
  const gh = client(vault.file, fetchImpl, { maxConcurrentRequests: 2 });
  await Promise.all(Array.from({ length: 6 }, (_, i) => gh.request('GET', `/x/${i}`)));
  assert.ok(maxActive <= 2, `maxActive=${maxActive}`);
  assert.ok(maxActive >= 2, '应至少并发 2 个请求');
});

test('进程内写请求：串行化 + 最小间隔节流（仅当前进程/客户端）', async () => {
  const vault = tempVault({ env: { GITHUB_MCP_TOKEN: FAKE_TOKEN } });
  const starts = [];
  let activeWrites = 0;
  let maxActiveWrites = 0;
  const fetchImpl = async (_url, init) => {
    starts.push(Date.now());
    activeWrites += 1;
    maxActiveWrites = Math.max(maxActiveWrites, activeWrites);
    await new Promise((r) => setTimeout(r, 15));
    activeWrites -= 1;
    return makeResponse({ status: 201, body: { ok: true } });
  };
  const gh = client(vault.file, fetchImpl, { writeMinIntervalMs: 40, maxConcurrentRequests: 4 });
  await Promise.all([gh.request('POST', '/a', { body: {} }), gh.request('POST', '/b', { body: {} })]);
  assert.equal(starts.length, 2);
  assert.equal(maxActiveWrites, 1);
  assert.ok(starts[1] - starts[0] >= 35, `write interval=${starts[1] - starts[0]}ms`);
});

test('非法 endpoint 在发请求前拒绝', async () => {
  const vault = tempVault({ env: { GITHUB_MCP_TOKEN: FAKE_TOKEN } });
  const { fetchImpl, calls } = fakeFetch(() => ({ body: {} }));
  const gh = client(vault.file, fetchImpl);
  await assert.rejects(() => gh.request('GET', 'repos/a/b'), (e) => e.code === 'INVALID_ARGUMENT');
  await assert.rejects(() => gh.request('GET', '/repos/a/b?x=1'), (e) => e.code === 'INVALID_ARGUMENT');
  assert.equal(calls.length, 0);
});
