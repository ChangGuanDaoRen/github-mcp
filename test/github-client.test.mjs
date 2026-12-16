import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { GitHubError, createGitHubClient, readVaultToken, redactSecrets } from '../src/github.mjs';
import { callTool, isReadOnly, listTools } from '../src/tools.mjs';

const FAKE_TOKEN = 'ghp_FAKEtoken0123456789abcdefghijklmnopqr';
const NEW_TOKEN = 'ghp_NEWtoken0123456789abcdefghijklmnopqrs';

function tempVault(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghmcp-vault-'));
  const file = path.join(dir, 'vault.json');
  fs.writeFileSync(file, JSON.stringify(content), 'utf8');
  return { dir, file };
}

function fakeFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const call = { url: String(url), method: init?.method ?? 'GET', headers: init?.headers ?? {}, body: init?.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const result = await handler(call);
    const status = result?.status ?? 200;
    const payload = result?.body ?? result;
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
    return {
      ok: status >= 200 && status < 300,
      status,
      async text() { return text; },
      headers: new Headers(),
    };
  };
  return { fetchImpl, calls };
}

test('readVaultToken 从 vault.env.GITHUB_MCP_TOKEN 读取并兼容 github.token', () => {
  const a = tempVault({ env: { GITHUB_MCP_TOKEN: ` ${FAKE_TOKEN} ` } });
  assert.equal(readVaultToken({ vaultPath: a.file }), FAKE_TOKEN);
  const b = tempVault({ github: { token: NEW_TOKEN } });
  assert.equal(readVaultToken({ vaultPath: b.file }), NEW_TOKEN);
  const empty = tempVault({ env: {} });
  assert.throws(() => readVaultToken({ vaultPath: empty.file }), (e) => e instanceof GitHubError && e.code === 'GITHUB_TOKEN_MISSING');
  const missing = path.join(os.tmpdir(), `ghmcp-missing-${Date.now()}.json`);
  assert.throws(() => readVaultToken({ vaultPath: missing }), (e) => e instanceof GitHubError && e.code === 'GITHUB_TOKEN_UNAVAILABLE');
  const bad = tempVault({});
  fs.writeFileSync(bad.file, '{ not json', 'utf8');
  assert.throws(() => readVaultToken({ vaultPath: bad.file }), (e) => e instanceof GitHubError && e.code === 'GITHUB_TOKEN_UNAVAILABLE');
});

test('redactSecrets 抹掉令牌（含传入 token 与常见前缀）', () => {
  const text = `token=${FAKE_TOKEN} other=github_pat_abcdefghijklmnopqrstuvwxyz0123456789`;
  const out = redactSecrets(text, FAKE_TOKEN);
  assert.ok(!out.includes(FAKE_TOKEN));
  assert.ok(!out.includes('github_pat_'));
  assert.ok(out.includes('<redacted-token>'));
});

test('REST 客户端：带 Bearer、API 版本头、拼接 query、解析 JSON、不泄漏令牌', async () => {
  const vault = tempVault({ env: { GITHUB_MCP_TOKEN: FAKE_TOKEN } });
  const { fetchImpl, calls } = fakeFetch(() => ({ body: { ok: true } }));
  const gh = createGitHubClient({ vaultPath: vault.file, apiBase: 'https://api.example.test', fetchImpl });
  const data = await gh.request('GET', '/repos/a/b', { query: { state: 'open', per_page: 5, skip: '' } });
  assert.deepEqual(data, { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].url, 'https://api.example.test/repos/a/b?state=open&per_page=5');
  assert.equal(calls[0].headers.Authorization, `Bearer ${FAKE_TOKEN}`);
  assert.equal(calls[0].headers['X-GitHub-Api-Version'], '2022-11-28');
  assert.ok(calls[0].headers.Accept.includes('application/vnd.github+json'));

  // 写请求带 JSON body 与 Content-Type
  const writer = createGitHubClient({ vaultPath: vault.file, apiBase: 'https://api.example.test', fetchImpl });
  await writer.request('POST', '/x', { body: { a: 1 } });
  assert.equal(calls[1].headers['Content-Type'], 'application/json');
  assert.deepEqual(calls[1].body, { a: 1 });
});

test('REST 客户端：错误信息脱敏且保留状态码', async () => {
  const vault = tempVault({ env: { GITHUB_MCP_TOKEN: FAKE_TOKEN } });
  const { fetchImpl } = fakeFetch(() => ({ status: 401, body: { message: `Bad credentials for ${FAKE_TOKEN}` } }));
  const gh = createGitHubClient({ vaultPath: vault.file, apiBase: 'https://api.example.test', fetchImpl });
  await assert.rejects(
    () => gh.request('GET', '/user'),
    (e) => {
      assert.ok(e instanceof GitHubError);
      assert.equal(e.code, 'GITHUB_HTTP_401');
      assert.equal(e.status, 401);
      assert.ok(!e.message.includes(FAKE_TOKEN));
      assert.ok(e.message.includes('GITHUB_HTTP_401'));
      return true;
    },
  );

  const net = createGitHubClient({ vaultPath: vault.file, apiBase: 'https://api.example.test', fetchImpl: async () => { throw new Error(`socket closed ${FAKE_TOKEN}`); } });
  await assert.rejects(() => net.request('GET', '/user'), (e) => e.code === 'GITHUB_NETWORK_ERROR' && !e.message.includes(FAKE_TOKEN));
});

test('每次请求现读 vault：轮换令牌无需重建客户端', async () => {
  const vault = tempVault({ env: { GITHUB_MCP_TOKEN: FAKE_TOKEN } });
  const { fetchImpl, calls } = fakeFetch(() => ({ body: { ok: true } }));
  const gh = createGitHubClient({ vaultPath: vault.file, apiBase: 'https://api.example.test', fetchImpl });
  await gh.request('GET', '/user');
  fs.writeFileSync(vault.file, JSON.stringify({ env: { GITHUB_MCP_TOKEN: NEW_TOKEN } }), 'utf8');
  await gh.request('GET', '/user');
  assert.equal(calls[0].headers.Authorization, `Bearer ${FAKE_TOKEN}`);
  assert.equal(calls[1].headers.Authorization, `Bearer ${NEW_TOKEN}`);
});

test('工具列表：readonly 只保留读工具；写工具默认注册', () => {
  const all = listTools({ readonly: false }).map((t) => t.name);
  assert.ok(all.includes('github_get_me'));
  assert.ok(all.includes('github_create_issue'));
  assert.ok(all.includes('github_put_file'));
  const ro = listTools({ readonly: true }).map((t) => t.name);
  assert.ok(ro.includes('github_get_me'));
  assert.ok(ro.includes('github_get_file'));
  assert.ok(!ro.includes('github_create_issue'));
  assert.ok(!ro.includes('github_put_file'));
  assert.equal(isReadOnly({ GITHUB_MCP_READONLY: '1' }), true);
  assert.equal(isReadOnly({ GITHUB_MCP_READONLY: 'true' }), true);
  assert.equal(isReadOnly({ GITHUB_MCP_READONLY: '0' }), false);
  assert.equal(isReadOnly({}), false);
});

test('callTool：未知工具 / 缺参 / readonly 拒绝写操作', async () => {
  const gh = { request: async () => ({}) };
  await assert.rejects(() => callTool(gh, 'github_nope', {}, { readonly: false }), /UNKNOWN_TOOL/);
  await assert.rejects(() => callTool(gh, 'github_get_repo', { owner: 'a' }, { readonly: false }), /INVALID_ARGUMENT/);
  await assert.rejects(() => callTool(gh, 'github_create_issue', { owner: 'a', repo: 'b', title: 't' }, { readonly: true }), /GITHUB_READONLY/);
});

test('get_file 解码 base64 内容；目录返回条目清单', async () => {
  let mode = 'file';
  const gh = {
    request: async () => {
      if (mode === 'file') {
        return { name: 'a.txt', path: 'src/a.txt', sha: 'abc', size: 5, encoding: 'base64', content: Buffer.from('hello').toString('base64'), download_url: 'u' };
      }
      return [{ name: 'x', path: 'src/x', type: 'file', size: 1, sha: 's', url: 'ignored' }];
    },
  };
  const file = await callTool(gh, 'github_get_file', { owner: 'o', repo: 'r', path: 'src/a.txt' }, { readonly: true });
  assert.equal(file.content, 'hello');
  assert.equal(file.encoding, 'utf8');
  assert.equal(file.name, 'a.txt');
  mode = 'dir';
  const dir = await callTool(gh, 'github_get_file', { owner: 'o', repo: 'r', path: 'src' }, { readonly: true });
  assert.deepEqual(dir, [{ name: 'x', path: 'src/x', type: 'file', size: 1, sha: 's' }]);
});

test('create_branch：默认分支 → 取 sha → 建 ref', async () => {
  const vault = tempVault({ env: { GITHUB_MCP_TOKEN: FAKE_TOKEN } });
  const { fetchImpl, calls } = fakeFetch(({ method, url }) => {
    if (method === 'GET' && url.endsWith('/repos/o/r')) return { body: { default_branch: 'main' } };
    if (method === 'GET' && url.endsWith('/repos/o/r/git/ref/heads/main')) return { body: { object: { sha: 'deadbeef' } } };
    if (method === 'POST' && url.endsWith('/repos/o/r/git/refs')) return { body: { ref: 'refs/heads/feature', object: { sha: 'deadbeef' } } };
    return { status: 404, body: { message: 'not found' } };
  });
  const gh = createGitHubClient({ vaultPath: vault.file, apiBase: 'https://api.example.test', fetchImpl });
  const res = await callTool(gh, 'github_create_branch', { owner: 'o', repo: 'r', branch: 'feature' }, { readonly: false });
  assert.equal(res.ref, 'refs/heads/feature');
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2].body, { ref: 'refs/heads/feature', sha: 'deadbeef' });
});

test('put_file：自动取已有 sha 或按新建提交', async () => {
  const vault = tempVault({ env: { GITHUB_MCP_TOKEN: FAKE_TOKEN } });
  let existing = true;
  const { fetchImpl, calls } = fakeFetch(({ method, url }) => {
    if (method === 'GET' && url.includes('/contents/')) {
      return existing ? { body: { sha: 'oldsha' } } : { status: 404, body: { message: 'Not Found' } };
    }
    if (method === 'PUT') return { body: { content: { path: 'a.txt', sha: 'newsha' }, commit: { sha: 'c1', message: 'm', html_url: 'h' } } };
    return { status: 404, body: { message: 'no' } };
  });
  const gh = createGitHubClient({ vaultPath: vault.file, apiBase: 'https://api.example.test', fetchImpl });
  const updated = await callTool(gh, 'github_put_file', { owner: 'o', repo: 'r', path: 'a.txt', message: 'm', content: 'hi' }, { readonly: false });
  assert.equal(updated.sha, 'newsha');
  assert.equal(calls[1].body.sha, 'oldsha');
  assert.equal(calls[1].body.content, Buffer.from('hi').toString('base64'));
  existing = false;
  const created = await callTool(gh, 'github_put_file', { owner: 'o', repo: 'r', path: 'b.txt', message: 'm2', content: 'aGk=', encoding: 'base64' }, { readonly: false });
  assert.equal(created.path, 'a.txt');
  assert.ok(!('sha' in calls[3].body));
  assert.equal(calls[3].body.content, 'aGk=');
});
