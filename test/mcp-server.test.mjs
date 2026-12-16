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
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, body: body ? JSON.parse(body) : undefined });
      const send = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
      if (req.method === 'GET' && url.pathname === '/user') return send(200, { login: 'mock-user', id: 1 });
      if (req.method === 'GET' && url.pathname === '/repos/o/r') return send(200, { full_name: 'o/r', default_branch: 'main' });
      if (req.method === 'GET' && url.pathname === '/repos/o/r/issues') return send(200, [{ number: 1, title: 'hello' }]);
      if (req.method === 'POST' && url.pathname === '/repos/o/r/issues') return send(201, { number: 2, title: JSON.parse(body).title });
      return send(404, { message: 'Not Found' });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => new Promise((resolve) => server.close(resolve)));
  return { base: `http://127.0.0.1:${server.address().port}`, requests };
}

async function connectServer({ vaultPath, apiBase, readonly = false }) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: {
      ...process.env,
      GITHUB_VAULT_PATH: vaultPath,
      GITHUB_API_BASE: apiBase,
      ...(readonly ? { GITHUB_MCP_READONLY: '1' } : { GITHUB_MCP_READONLY: '0' }),
    },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'github-mcp-test', version: '0.1.0' });
  await client.connect(transport);
  cleanup.push(async () => { try { await client.close(); } catch { /* ignore */ } });
  return client;
}

function textOf(result) {
  const block = result?.content?.find((c) => c.type === 'text');
  return block?.text ?? '';
}

test('stdio MCP Server：tools/list、调用读/写工具、令牌只从 vault 读取并透传到 API', async () => {
  const mock = await startMockGitHub();
  const vaultPath = tempVault({ env: { GITHUB_MCP_TOKEN: FAKE_TOKEN } });
  const client = await connectServer({ vaultPath, apiBase: mock.base });

  const listed = await client.listTools();
  const names = listed.tools.map((t) => t.name);
  assert.ok(names.includes('github_get_me'));
  assert.ok(names.includes('github_list_issues'));
  assert.ok(names.includes('github_create_issue'));
  assert.ok(names.includes('github_put_file'));

  const me = await client.callTool({ name: 'github_get_me', arguments: {} });
  assert.ok(!me.isError);
  assert.match(textOf(me), /mock-user/);
  assert.equal(mock.requests[0].headers.authorization, `Bearer ${FAKE_TOKEN}`);
  assert.equal(mock.requests[0].headers['x-github-api-version'], '2022-11-28');

  const repo = await client.callTool({ name: 'github_get_repo', arguments: { owner: 'o', repo: 'r' } });
  assert.ok(!repo.isError);
  assert.match(textOf(repo), /"default_branch": "main"/);

  const issues = await client.callTool({ name: 'github_list_issues', arguments: { owner: 'o', repo: 'r', state: 'closed', per_page: 2 } });
  assert.ok(!issues.isError);
  const issueReq = mock.requests.find((r) => r.path === '/repos/o/r/issues');
  assert.equal(issueReq.query.state, 'closed');
  assert.equal(issueReq.query.per_page, '2');

  const created = await client.callTool({ name: 'github_create_issue', arguments: { owner: 'o', repo: 'r', title: '测试 issue', body: 'b' } });
  assert.ok(!created.isError);
  assert.match(textOf(created), /测试 issue/);

  const bad = await client.callTool({ name: 'github_get_repo', arguments: { owner: 'o' } });
  assert.equal(bad.isError, true);
  assert.match(textOf(bad), /INVALID_ARGUMENT/);

  const unknown = await client.callTool({ name: 'github_unknown', arguments: {} });
  assert.equal(unknown.isError, true);
  assert.match(textOf(unknown), /UNKNOWN_TOOL/);

  // 轮换 vault 里的令牌：下一次调用应直接用新值，不需要重启 MCP 进程
  fs.writeFileSync(vaultPath, JSON.stringify({ env: { GITHUB_MCP_TOKEN: NEW_TOKEN } }), 'utf8');
  await client.callTool({ name: 'github_get_me', arguments: {} });
  const last = mock.requests[mock.requests.length - 1];
  assert.equal(last.headers.authorization, `Bearer ${NEW_TOKEN}`);
});

test('GITHUB_MCP_READONLY=1：写工具不注册且不可调用', async () => {
  const mock = await startMockGitHub();
  const vaultPath = tempVault({ env: { GITHUB_MCP_TOKEN: FAKE_TOKEN } });
  const client = await connectServer({ vaultPath, apiBase: mock.base, readonly: true });
  const names = (await client.listTools()).tools.map((t) => t.name);
  assert.ok(names.includes('github_get_me'));
  assert.ok(!names.includes('github_create_issue'));
  assert.ok(!names.includes('github_put_file'));
  const res = await client.callTool({ name: 'github_create_issue', arguments: { owner: 'o', repo: 'r', title: 'x' } });
  assert.equal(res.isError, true);
  assert.match(textOf(res), /GITHUB_READONLY/);
});

test('vault 缺令牌：tools/list 正常，调用工具返回明确错误且不崩溃', async () => {
  const mock = await startMockGitHub();
  const vaultPath = tempVault({ env: {} });
  const client = await connectServer({ vaultPath, apiBase: mock.base });
  const names = (await client.listTools()).tools.map((t) => t.name);
  assert.ok(names.includes('github_get_me'));
  const res = await client.callTool({ name: 'github_get_me', arguments: {} });
  assert.equal(res.isError, true);
  assert.match(textOf(res), /GITHUB_TOKEN_MISSING/);
});
