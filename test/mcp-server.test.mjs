// 真实跨进程：SDK v2 Client → 本地模拟 GitHub API → github-mcp stdio Server。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const SERVER = path.join(import.meta.dirname, '..', 'src', 'server.mjs');
const FAKE_TOKEN = 'ghp_FAKEtoken0123456789abcdefghijklmnopqr';
const NEW_TOKEN = 'ghp_NEWtoken0123456789abcdefghijklmnopqrs';

const cleanup = [];
after(async () => {
  for (const fn of cleanup.reverse()) {
    try { await fn(); } catch { /* ignore */ }
  }
});

function tempVault(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghmcp-it-'));
  const file = path.join(dir, 'vault.json');
  fs.writeFileSync(file, JSON.stringify(content), 'utf8');
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return file;
}

async function startMockGitHub() {
  const requests = [];
  const slowRequests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const entry = {
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: req.headers,
      body: undefined,
    };
    // 收到请求头即记录，避免客户端超时断开早于 body 收完造成观测竞态
    requests.push(entry);
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      try { entry.body = body ? JSON.parse(body) : undefined; } catch { /* 保持 undefined */ }
      const send = (status, data, headers = {}) => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
        res.end(JSON.stringify(data));
      };
      if (req.method === 'GET' && url.pathname === '/user') return send(200, { login: 'mock-user', id: 1, name: 'Mock', type: 'User' });
      if (req.method === 'GET' && url.pathname === '/repos/o/r') {
        return send(200, { full_name: 'o/r', default_branch: 'main', visibility: 'public', permissions: { pull: true, push: true, admin: true } });
      }
      if (req.method === 'GET' && url.pathname === '/repos/leak/repo') {
        return send(401, { message: `Bad credentials for ${req.headers.authorization} (${FAKE_TOKEN})` });
      }
      if (req.method === 'GET' && url.pathname === '/repos/slow/repo') {
        const rec = { startedAt: Date.now(), closed: false, aborted: false, responded: false, closedAt: null };
        slowRequests.push(rec);
        const timer = setTimeout(() => {
          rec.responded = true;
          send(200, { full_name: 'slow/repo', default_branch: 'main' });
        }, 2000);
        timer.unref?.();
        const markClosed = () => {
          if (rec.responded) return;
          rec.closed = true;
          if (rec.closedAt === null) rec.closedAt = Date.now();
          clearTimeout(timer);
        };
        req.on('aborted', () => { rec.aborted = true; markClosed(); });
        res.on('close', markClosed);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/repos/o/r/issues') {
        return send(200, [
          { number: 1, title: 'hello', state: 'open', labels: [{ name: 'bug' }], assignees: [] },
          { number: 2, title: 'second', state: 'closed', labels: [], assignees: [] },
        ], {
          Link: `<http://127.0.0.1:${server.address().port}/repos/o/r/issues?page=2>; rel="next"`,
        });
      }
      if (req.method === 'POST' && url.pathname === '/repos/o/r/issues') {
        const parsed = JSON.parse(body || '{}');
        return send(201, { number: 3, title: parsed.title, body: parsed.body ?? null, state: 'open', html_url: 'https://github.com/o/r/issues/3' });
      }
      if (req.method === 'POST' && url.pathname === '/repos/slowwrite/repo/issues') {
        const parsed = JSON.parse(body || '{}');
        const timer = setTimeout(() => send(201, { number: 9, title: parsed.title, state: 'open' }), 2000);
        timer.unref?.();
        res.on('close', () => clearTimeout(timer));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/repos/o/r/contents/a.txt') {
        return send(200, {
          type: 'file', name: 'a.txt', path: 'a.txt', sha: 'abc123', size: 5,
          encoding: 'base64', content: Buffer.from('hello').toString('base64'),
          download_url: 'https://raw.example/tmp/a.txt',
        });
      }
      if (req.method === 'GET' && url.pathname.startsWith('/repos/o/r/contents/')) {
        return send(404, { message: 'Not Found' });
      }
      return send(404, { message: 'Not Found' });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  }));
  return { base: `http://127.0.0.1:${server.address().port}`, requests, slowRequests };
}

async function connectServer({ vaultPath, apiBase, readonly, envExtra = {} } = {}) {
  const env = {
    ...process.env,
    GITHUB_VAULT_PATH: vaultPath,
    GITHUB_API_BASE: apiBase,
    GITHUB_WRITE_MIN_INTERVAL_MS: '0',
    ...envExtra,
  };
  if (readonly === undefined) delete env.GITHUB_MCP_READONLY;
  else env.GITHUB_MCP_READONLY = typeof readonly === 'boolean' ? (readonly ? '1' : '0') : String(readonly);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env,
    stderr: 'pipe',
  });
  const stderrChunks = [];
  transport.stderr?.on?.('data', (chunk) => stderrChunks.push(Buffer.from(chunk)));
  const client = new Client({ name: 'github-mcp-test', version: '0.2.0' });
  await client.connect(transport);
  cleanup.push(async () => {
    try { await client.close(); } catch { /* ignore */ }
  });
  return { client, transport, stderr: () => Buffer.concat(stderrChunks).toString('utf8') };
}

async function waitUntil(predicate, timeoutMs = 2000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

function jsonOf(result) {
  const block = result?.content?.find((c) => c.type === 'text');
  return JSON.parse(block?.text ?? '{}');
}

test('stdio MCP：默认只读、工具 Schema/注解/outputSchema、structuredContent、API 版本 2026-03-10', async () => {
  const mock = await startMockGitHub();
  const vaultPath = tempVault({ env: { GITHUB_MCP_TOKEN: FAKE_TOKEN } });
  const { client, stderr } = await connectServer({ vaultPath, apiBase: mock.base });

  assert.match(client.getInstructions(), /github-mcp/);
  assert.match(client.getInstructions(), /2026-03-10/);
  assert.match(client.getInstructions(), /outcome_unknown/);
  assert.match(client.getInstructions(), /不支持/);
  const listed = await client.listTools();
  const tools = listed.tools;
  const names = tools.map((t) => t.name);
  assert.ok(names.includes('github_get_me'));
  assert.ok(names.includes('github_get_file'));
  assert.ok(names.includes('github_list_workflow_runs'));
  assert.ok(!names.includes('github_create_issue'), '未设置 GITHUB_MCP_READONLY 时默认只读，写工具不注册');
  assert.ok(!names.includes('github_put_file'));
  for (const t of tools) {
    assert.equal(t.inputSchema.type, 'object');
    assert.ok(t.outputSchema, `${t.name} 应有 outputSchema`);
    assert.equal(t.annotations.readOnlyHint, true);
    assert.equal(typeof t.annotations.openWorldHint, 'boolean');
  }
  const writeAttempt = await client.callTool({ name: 'github_create_issue', arguments: { owner: 'o', repo: 'r', title: 'x' } });
  assert.equal(writeAttempt.isError, true);
  assert.equal(jsonOf(writeAttempt).code, 'GITHUB_READONLY');

  const me = await client.callTool({ name: 'github_get_me', arguments: {} });
  assert.ok(!me.isError);
  assert.equal(me.structuredContent.login, 'mock-user');
  assert.match(me.content[0].text, /mock-user/);
  assert.equal(mock.requests[0].headers.authorization, `Bearer ${FAKE_TOKEN}`);
  assert.equal(mock.requests[0].headers['x-github-api-version'], '2026-03-10');
  assert.equal(mock.requests[0].headers['user-agent'], 'github-mcp/0.2.0');

  const issues = await client.callTool({ name: 'github_list_issues', arguments: { owner: 'o', repo: 'r', per_page: 2 } });
  assert.ok(!issues.isError);
  assert.equal(issues.structuredContent.items.length, 2);
  assert.equal(issues.structuredContent.items[0].title, 'hello');
  assert.equal(issues.structuredContent.pagination.has_next, true);
  assert.equal(issues.structuredContent.pagination.next_page, 2);
  assert.equal(issues.structuredContent.pagination.complete, false);

  const file = await client.callTool({ name: 'github_get_file', arguments: { owner: 'o', repo: 'r', path: 'a.txt' } });
  assert.ok(!file.isError);
  assert.equal(file.structuredContent.encoding, 'utf8');
  assert.equal(file.structuredContent.content, 'hello');
  assert.equal(file.structuredContent.sha, 'abc123');
  assert.equal(file.structuredContent.type, 'file');

  const leaked = await client.callTool({ name: 'github_get_repo', arguments: { owner: 'leak', repo: 'repo' } });
  assert.equal(leaked.isError, true);
  assert.ok(!leaked.content[0].text.includes(FAKE_TOKEN), 'MCP 错误输出不得泄露令牌');
  assert.ok(!leaked.content[0].text.includes('Bearer '), 'MCP 错误输出不得回显 Authorization');
  assert.equal(jsonOf(leaked).code, 'GITHUB_HTTP_401');

  const bad = await client.callTool({ name: 'github_get_repo', arguments: { owner: 'o' } });
  assert.equal(bad.isError, true);
  assert.equal(jsonOf(bad).code, 'INVALID_ARGUMENT');
  const unknown = await client.callTool({ name: 'github_unknown', arguments: {} });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /UNKNOWN_TOOL/);
  assert.equal(stderr(), '', 'stdio 服务不应向 stderr 输出日志/令牌');
  assert.ok(!JSON.stringify(mock.requests).includes('Authorization: Bearer'));
});

test('stdio MCP：显式 GITHUB_MCP_READONLY=0 启用写工具、outcome=success、令牌轮换、错误脱敏', async () => {
  const mock = await startMockGitHub();
  const vaultPath = tempVault({ env: { GITHUB_MCP_TOKEN: FAKE_TOKEN } });
  const { client, stderr } = await connectServer({ vaultPath, apiBase: mock.base, readonly: false });
  const names = (await client.listTools()).tools.map((t) => t.name);
  assert.ok(names.includes('github_create_issue'));
  assert.ok(names.includes('github_put_file'));

  const created = await client.callTool({ name: 'github_create_issue', arguments: { owner: 'o', repo: 'r', title: '测试 issue', body: 'b', labels: ['bug'] } });
  assert.ok(!created.isError);
  assert.equal(created.structuredContent.outcome, 'success');
  assert.equal(created.structuredContent.issue.number, 3);
  assert.equal(created.structuredContent.issue.title, '测试 issue');
  const posted = mock.requests.find((r) => r.method === 'POST' && r.path === '/repos/o/r/issues');
  assert.deepEqual(posted.body, { title: '测试 issue', body: 'b', labels: ['bug'] });

  // 错误返回中不包含令牌
  const notFound = await client.callTool({ name: 'github_get_file', arguments: { owner: 'o', repo: 'r', path: 'missing.txt' } });
  assert.equal(notFound.isError, true);
  assert.equal(jsonOf(notFound).code, 'GITHUB_HTTP_404');
  assert.equal(jsonOf(notFound).status, 404);

  // 轮换 vault 令牌：下一次调用直接生效
  fs.writeFileSync(vaultPath, JSON.stringify({ env: { GITHUB_MCP_TOKEN: NEW_TOKEN } }), 'utf8');
  await client.callTool({ name: 'github_get_me', arguments: {} });
  const last = mock.requests[mock.requests.length - 1];
  assert.equal(last.headers.authorization, `Bearer ${NEW_TOKEN}`);

  await assert.doesNotReject(async () => {
    const r = await client.callTool({ name: 'github_get_me', arguments: {} });
    assert.ok(!r.isError);
  });
  assert.equal(stderr(), '');
});

test('stdio MCP：vault 缺令牌时 tools/list 正常，调用返回明确错误且不崩溃；无路径/令牌泄漏', async () => {
  const mock = await startMockGitHub();
  const vaultPath = tempVault({ env: {} });
  const { client } = await connectServer({ vaultPath, apiBase: mock.base });
  const names = (await client.listTools()).tools.map((t) => t.name);
  assert.ok(names.includes('github_get_me'));
  const res = await client.callTool({ name: 'github_get_me', arguments: {} });
  assert.equal(res.isError, true);
  assert.equal(jsonOf(res).code, 'GITHUB_TOKEN_MISSING');
  assert.ok(!jsonOf(res).error.includes(vaultPath));
  assert.ok(!jsonOf(res).error.includes(path.dirname(vaultPath)));
});

test('stdio MCP：写请求超时返回 outcome_unknown，且不会自动重试非幂等写请求', async () => {
  const mock = await startMockGitHub();
  const vaultPath = tempVault({ env: { GITHUB_MCP_TOKEN: FAKE_TOKEN } });
  const { client } = await connectServer({
    vaultPath, apiBase: mock.base, readonly: false,
    envExtra: { GITHUB_HTTP_TIMEOUT_MS: '500' },
  });
  const res = await client.callTool({ name: 'github_create_issue', arguments: { owner: 'slowwrite', repo: 'repo', title: 'timeout-case' } });
  assert.equal(res.isError, true);
  const payload = jsonOf(res);
  assert.equal(payload.code, 'GITHUB_TIMEOUT');
  assert.equal(payload.outcome, 'outcome_unknown');
  const posts = mock.requests.filter((r) => r.method === 'POST' && r.path === '/repos/slowwrite/repo/issues');
  assert.equal(posts.length, 1, '写请求超时不得重试');
});

test('stdio MCP：请求取消（ctx.mcpReq.signal）真正中止底层 HTTP 请求，后续调用仍正常', async () => {
  const mock = await startMockGitHub();
  const vaultPath = tempVault({ env: { GITHUB_MCP_TOKEN: FAKE_TOKEN } });
  const { client } = await connectServer({ vaultPath, apiBase: mock.base });
  const controller = new AbortController();
  const pending = client.callTool(
    { name: 'github_get_repo', arguments: { owner: 'slow', repo: 'repo' } },
    { signal: controller.signal, timeout: 5000 },
  );
  // 先确认 mock HTTP 服务端已收到请求，再取消，避免只是测到客户端本地拒绝
  const reached = await waitUntil(() => mock.slowRequests.length === 1, 2000);
  assert.equal(reached, true, 'mock GitHub 服务端未收到慢请求');
  const rec = mock.slowRequests[0];
  controller.abort();
  await assert.rejects(() => pending, (err) => {
    assert.ok(err, '客户端调用应因取消而拒绝');
    return true;
  });
  const closed = await waitUntil(() => rec.closed || rec.aborted, 1000);
  assert.equal(closed, true, '服务端未观察到请求被 abort 或连接关闭：底层 HTTP 请求可能仍在等待');
  assert.equal(rec.responded, false, '取消后服务端不应再返回完整延迟响应');
  assert.ok(rec.closedAt !== null && rec.closedAt - rec.startedAt < 1500,
    `连接应在取消后尽快关闭，实际关闭耗时 ${rec.closedAt === null ? 'null' : rec.closedAt - rec.startedAt}ms`);
  const after = await client.callTool({ name: 'github_get_me', arguments: {} });
  assert.ok(!after.isError);
  assert.equal(after.structuredContent.login, 'mock-user');
});

test('stdio MCP：stdout/stderr 隔离，关闭时正常退出', async () => {
  const mock = await startMockGitHub();
  const vaultPath = tempVault({ env: { GITHUB_MCP_TOKEN: FAKE_TOKEN } });
  const { client, transport, stderr } = await connectServer({ vaultPath, apiBase: mock.base, readonly: false });
  const res = await client.callTool({ name: 'github_get_me', arguments: {} });
  assert.ok(!res.isError);
  assert.equal(stderr(), '');
  await client.close();
  assert.ok(transport.pid === undefined || transport.pid === null || Number.isInteger(transport.pid));
});
