import test from 'node:test';
import assert from 'node:assert/strict';

import { GitHubError, buildPagination } from '../src/github.mjs';
import {
  callTool,
  isReadOnly,
  listTools,
  validateBase64Strict,
  validateGitRef,
  validateRepoPath,
} from '../src/tools.mjs';

const meta = (hasNext = false, nextPage = null) => ({
  status: 200,
  request_id: 'REQ-TEST',
  rate_limit: null,
  pagination: { links: {}, has_next: hasNext, next_page: nextPage },
});
const page = (data, { hasNext = false, nextPage = null } = {}) => ({ __page: true, data, hasNext, nextPage });

function makeGh(handler) {
  const calls = [];
  const gh = {
    async request(method, endpoint, opts = {}) {
      const call = { method, endpoint, opts, query: opts.query ?? null, headers: opts.headers ?? {} };
      calls.push(call);
      const res = await handler(call, calls.length - 1);
      if (res && res.__page) {
        return opts.returnMeta ? { data: res.data, meta: meta(res.hasNext, res.nextPage) } : res.data;
      }
      if (res && res.__meta) {
        return opts.returnMeta ? { data: res.data, meta: res.meta } : res.data;
      }
      return opts.returnMeta ? { data: res, meta: meta() } : res;
    },
  };
  return { gh, calls };
}

async function run(gh, name, args, opts = {}) {
  return callTool(gh, name, args, { readonly: false, ...opts });
}

async function rejectInvalid(gh, calls, name, args) {
  const count = calls.length;
  await assert.rejects(() => callTool(gh, name, args, { readonly: false }), (e) => {
    assert.equal(e.code, 'INVALID_ARGUMENT', `${name} ${JSON.stringify(args)} -> ${e.message}`);
    return true;
  });
  assert.equal(calls.length, count, `${name} 非法参数不应访问 GitHub`);
}

test('默认只读与工具清单：写工具默认不注册，显式 0/false 才注册', () => {
  assert.equal(isReadOnly({}), true);
  assert.equal(isReadOnly({ GITHUB_MCP_READONLY: '' }), true);
  assert.equal(isReadOnly({ GITHUB_MCP_READONLY: '1' }), true);
  assert.equal(isReadOnly({ GITHUB_MCP_READONLY: 'true' }), true);
  assert.equal(isReadOnly({ GITHUB_MCP_READONLY: 'TRUE' }), true);
  assert.equal(isReadOnly({ GITHUB_MCP_READONLY: '0' }), false);
  assert.equal(isReadOnly({ GITHUB_MCP_READONLY: 'false' }), false);
  assert.equal(isReadOnly({ GITHUB_MCP_READONLY: 'FALSE' }), false);
  assert.equal(isReadOnly({ GITHUB_MCP_READONLY: 'yes' }), true, '未知值 fail closed 为只读');

  const ro = listTools({ readonly: true });
  const all = listTools({ readonly: false });
  assert.equal(all.length, 36);
  assert.equal(ro.length, 31);
  const writes = all.filter((t) => t.annotations?.readOnlyHint === false).map((t) => t.name);
  assert.deepEqual(writes.sort(), [
    'github_add_issue_comment', 'github_create_branch', 'github_create_issue',
    'github_create_pull_request', 'github_put_file',
  ]);
  assert.ok(!ro.some((t) => writes.includes(t.name)));
  for (const t of all) {
    assert.ok(t.inputSchema && t.inputSchema.type === 'object', `${t.name} 缺 inputSchema`);
    assert.ok(t.outputSchema && t.outputSchema.type === 'object', `${t.name} 缺 outputSchema`);
    assert.ok(t.annotations && typeof t.annotations.openWorldHint === 'boolean', `${t.name} 缺 annotations`);
  }
  const put = all.find((t) => t.name === 'github_put_file');
  assert.equal(put.annotations.destructiveHint, true);
  assert.equal(put.annotations.idempotentHint, false);
  const createIssue = all.find((t) => t.name === 'github_create_issue');
  assert.equal(createIssue.annotations.destructiveHint, false);
  const read = all.find((t) => t.name === 'github_get_file');
  assert.equal(read.annotations.readOnlyHint, true);
  assert.equal(read.annotations.idempotentHint, true);
});

test('callTool：未知工具 / 只读拒绝 / arguments 非对象 / Schema 类型、枚举、最大值、额外字段', async () => {
  const { gh, calls } = makeGh(() => { throw new Error('不应访问 GitHub'); });
  await assert.rejects(() => callTool(gh, 'github_nope', {}, { readonly: false }), (e) => e.code === 'UNKNOWN_TOOL');
  await assert.rejects(() => callTool(gh, 'github_create_issue', { owner: 'o', repo: 'r', title: 't' }, { readonly: true }), (e) => e.code === 'GITHUB_READONLY');
  await assert.rejects(() => callTool(gh, 'github_get_me', [], { readonly: true }), (e) => e.code === 'INVALID_ARGUMENT');
  await assert.rejects(() => callTool(gh, 'github_get_me', { extra: 1 }, { readonly: true }), (e) => e.code === 'INVALID_ARGUMENT');

  await rejectInvalid(gh, calls, 'github_get_repo', { owner: 'a/b', repo: 'r' });
  await rejectInvalid(gh, calls, 'github_get_repo', { owner: 'o', repo: '..' });
  await rejectInvalid(gh, calls, 'github_get_repo', { owner: 'o', repo: 'r', x: 1 });
  await rejectInvalid(gh, calls, 'github_list_issues', { owner: 'o', repo: 'r', page: 0 });
  await rejectInvalid(gh, calls, 'github_list_issues', { owner: 'o', repo: 'r', per_page: 101 });
  await rejectInvalid(gh, calls, 'github_list_issues', { owner: 'o', repo: 'r', per_page: '30' });
  await rejectInvalid(gh, calls, 'github_list_issues', { owner: 'o', repo: 'r', state: 'merged' });
  await rejectInvalid(gh, calls, 'github_get_issue', { owner: 'o', repo: 'r', issue_number: 0 });
  await rejectInvalid(gh, calls, 'github_get_issue', { owner: 'o', repo: 'r', include_comments: 'true' });
  await rejectInvalid(gh, calls, 'github_search_code', { q: '' });
  await rejectInvalid(gh, calls, 'github_create_issue', { owner: 'o', repo: 'r', title: 't', labels: 'bug' });
  await rejectInvalid(gh, calls, 'github_put_file', { owner: 'o', repo: 'r', path: 'a', message: 'm', content: 'x', encoding: 'latin1' });
  await rejectInvalid(gh, calls, 'github_put_file', { owner: 'o', repo: 'r', path: 'a', message: 'm', content: 123 });
  assert.equal(calls.length, 0);
});

test('路径校验：拒绝 ..、绝对路径、控制字符、反斜杠；允许 Unicode/空格/多级目录', () => {
  for (const bad of ['..', '../x', 'a/../b', '.', 'a/./b', '/etc/passwd', 'a/', 'C:/Windows/a', 'a\\b', 'a\nb', 'a\u0000b', 'a//b']) {
    assert.throws(() => validateRepoPath(bad), (e) => e.code === 'INVALID_ARGUMENT', `应拒绝 path=${JSON.stringify(bad)}`);
  }
  assert.equal(validateRepoPath('docs/中文 文件.md'), 'docs/中文 文件.md');
  assert.equal(validateRepoPath('src/.github/workflows/test.yml'), 'src/.github/workflows/test.yml');
  assert.equal(validateRepoPath('.gitignore'), '.gitignore');
});

test('Git ref 校验：拒绝空白/非法序列/非法字符；允许 feature/x 与 Unicode', () => {
  for (const bad of ['', 'bad ref', 'a..b', 'a@{1}', '-x', 'x~1', 'x^1', 'x:y', 'x?y', 'x*y', 'x[1]', 'a\\b', '/x', 'x/', 'x//y', '.hidden', 'x.lock', 'a/.hidden', '@', 'x\ny']) {
    assert.throws(() => validateGitRef(bad), (e) => e.code === 'INVALID_ARGUMENT', `应拒绝 ref=${JSON.stringify(bad)}`);
  }
  assert.equal(validateGitRef('main'), 'main');
  assert.equal(validateGitRef('feature/release-1.2'), 'feature/release-1.2');
  assert.equal(validateGitRef('功能/分支'), '功能/分支');
});

test('Base64 严格校验：合法/空串通过，非法拒绝', () => {
  assert.equal(validateBase64Strict(''), '');
  assert.equal(validateBase64Strict('aGk='), 'aGk=');
  assert.equal(validateBase64Strict('AAEC'), 'AAEC');
  for (const bad of ['aGk', 'aGk==', 'not base64!', 'aGk= ', 'a Gk=', '====']) {
    assert.throws(() => validateBase64Strict(bad), (e) => e.code === 'INVALID_ARGUMENT', `应拒绝 base64=${JSON.stringify(bad)}`);
  }
});

test('get_file：文本/空文件/二进制/非普通文件，路径编码与 ref 传递', async () => {
  const { gh, calls } = makeGh(({ endpoint, opts }) => {
    assert.ok(endpoint.includes('/contents/docs/%E4%B8%AD%E6%96%87%20%E6%96%87%E4%BB%B6.md'));
    assert.equal(opts.query.ref, 'main');
    return {
      type: 'file', name: '中文 文件.md', path: 'docs/中文 文件.md', sha: 'abc123', size: 5,
      encoding: 'base64', content: Buffer.from('hello').toString('base64'), download_url: 'https://raw.example/tmp',
    };
  });
  const res = await run(gh, 'github_get_file', { owner: 'o', repo: 'r', path: 'docs/中文 文件.md', ref: 'main' }, { readonly: true });
  assert.equal(res.type, 'file');
  assert.equal(res.encoding, 'utf8');
  assert.equal(res.is_binary, false);
  assert.equal(res.content, 'hello');
  assert.equal(res.sha, 'abc123');
  assert.equal(res.size, 5);
  assert.equal(res.ref, 'main');
  assert.match(res.download_url_note, /临时/);

  const empty = makeGh(() => ({ type: 'file', name: 'e', size: 0, encoding: 'base64', content: '', sha: 'e' }));
  const er = await run(empty.gh, 'github_get_file', { owner: 'o', repo: 'r', path: 'e.txt' }, { readonly: true });
  assert.equal(er.encoding, 'utf8');
  assert.equal(er.content, '');
  assert.equal(er.is_binary, false);
  assert.equal(er.size, 0);

  const binaryBuf = Buffer.from([0x00, 0xff, 0x10, 0x7f]);
  const bin = makeGh(() => ({ type: 'file', name: 'b.bin', size: 4, encoding: 'base64', content: binaryBuf.toString('base64'), sha: 'b' }));
  const br = await run(bin.gh, 'github_get_file', { owner: 'o', repo: 'r', path: 'b.bin' }, { readonly: true });
  assert.equal(br.encoding, 'base64');
  assert.equal(br.is_binary, true);
  assert.equal(br.content_base64, binaryBuf.toString('base64'));
  assert.equal('content' in br, false);

  const sym = makeGh(() => ({ type: 'symlink', name: 'l', path: 'l', sha: 's', size: 4, target: 'a.txt' }));
  const sr = await run(sym.gh, 'github_get_file', { owner: 'o', repo: 'r', path: 'l' }, { readonly: true });
  assert.equal(sr.type, 'symlink');
  assert.equal(sr.target, 'a.txt');

  const submoduleDir = makeGh(() => ([{ name: 'sub', path: 'sub', type: 'submodule', size: 0, sha: 's1' }]));
  const dr = await run(submoduleDir.gh, 'github_get_file', { owner: 'o', repo: 'r', path: 'src' }, { readonly: true });
  assert.equal(dr.entries[0].type, 'submodule', '2026-03-10 子模块目录条目类型应为 submodule');

  assert.equal(calls.length, 1);
  await rejectInvalid(gh, calls, 'github_get_file', { owner: 'o', repo: 'r', path: '../secret' });
  await rejectInvalid(gh, calls, 'github_get_file', { owner: 'o', repo: 'r', path: 'a', ref: 'main..evil' });
});

test('get_file：目录清单与 1000 项截断标记', async () => {
  const dir = makeGh(() => [
    { name: 'a', path: 'src/a', type: 'file', size: 1, sha: 's1', url: 'ignored' },
    { name: 'b', path: 'src/b', type: 'dir', size: 0, sha: 's2', url: 'ignored' },
  ]);
  const res = await run(dir.gh, 'github_get_file', { owner: 'o', repo: 'r', path: 'src' }, { readonly: true });
  assert.equal(res.type, 'dir');
  assert.equal(res.path, 'src');
  assert.equal(res.entry_count, 2);
  assert.equal(res.complete, true);
  assert.deepEqual(res.entries[0], { name: 'a', path: 'src/a', type: 'file', size: 1, sha: 's1' });

  const thousand = Array.from({ length: 1000 }, (_, i) => ({ name: `f${i}`, path: `d/f${i}`, type: 'file', size: i, sha: `s${i}` }));
  const bigDir = makeGh(() => thousand);
  const big = await run(bigDir.gh, 'github_get_file', { owner: 'o', repo: 'r', path: 'd' }, { readonly: true });
  assert.equal(big.entry_count, 1000);
  assert.equal(big.complete, false);
  assert.equal(big.truncated_possible, true);
  assert.match(big.note, /1000/);
});

test('get_file：>1MB 走 raw 媒体类型；>100MB 明确报错；raw 二进制安全', async () => {
  let calls = 0;
  const big = makeGh(({ headers }) => {
    calls += 1;
    if (calls === 1) return { type: 'file', name: 'big.txt', path: 'big.txt', sha: 'big', size: 2 * 1024 * 1024, encoding: 'none', content: '' };
    assert.equal(headers.Accept, 'application/vnd.github.raw+json');
    return Buffer.from('raw-content', 'utf8');
  });
  const res = await run(big.gh, 'github_get_file', { owner: 'o', repo: 'r', path: 'big.txt' }, { readonly: true });
  assert.equal(res.source, 'raw');
  assert.equal(res.encoding, 'utf8');
  assert.equal(res.content, 'raw-content');
  assert.equal(res.size, 11);
  assert.equal(big.calls.length, 2);

  let rawCalls = 0;
  const huge = makeGh(() => { rawCalls += 1; return { type: 'file', name: 'huge', path: 'huge', size: 101 * 1024 * 1024, encoding: 'none', content: '' }; });
  await assert.rejects(() => run(huge.gh, 'github_get_file', { owner: 'o', repo: 'r', path: 'huge' }, { readonly: true }), (e) => e.code === 'GITHUB_FILE_TOO_LARGE');
  assert.equal(rawCalls, 1);

  const rawBin = Buffer.from([0xff, 0xfe, 0x00]);
  const bin = makeGh(({ opts }) => (opts.returnMeta ? { type: 'file', name: 'x', path: 'x', size: 2 * 1024 * 1024, encoding: 'none', content: '' } : rawBin));
  const br = await run(bin.gh, 'github_get_file', { owner: 'o', repo: 'r', path: 'x' }, { readonly: true });
  assert.equal(br.encoding, 'base64');
  assert.equal(br.content_base64, rawBin.toString('base64'));
});

test('Git：get_commit、compare、git_tree（保留 truncated）、blob（文本/二进制）', async () => {
  const commit = { sha: 'c1', html_url: 'h', commit: { message: 'msg', author: { name: 'A', email: 'a@e', date: '2026-01-01T00:00:00Z' }, committer: { name: 'A', email: 'a@e', date: 'd' }, verification: { verified: true, reason: 'valid' } }, author: { login: 'alice' }, parents: [{ sha: 'p1' }], stats: { additions: 1, deletions: 2, total: 3 }, files: [{ filename: 'a.txt', status: 'modified', additions: 1, deletions: 2, changes: 3, patch: '@@' }] };
  const { gh, calls } = makeGh(({ endpoint, query }) => {
    if (endpoint.endsWith('/commits/main')) return commit;
    if (endpoint.includes('/compare/feature%2Fa...main')) return { status: 'ahead', ahead_by: 1, behind_by: 0, total_commits: 1, base_commit: commit, merge_base_commit: commit, commits: [commit], files: commit.files };
    if (endpoint.includes('/git/trees/tree123')) return { sha: 'tree123', truncated: true, tree: [{ path: 'a.txt', mode: '100644', type: 'blob', sha: 's1', size: 5 }] };
    if (endpoint.includes('/git/blobs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')) {
      return { sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', encoding: 'base64', content: Buffer.from('blob text').toString('base64'), size: 9 };
    }
    if (endpoint.includes('/git/blobs/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')) {
      return { sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', encoding: 'base64', content: Buffer.from([0, 255]).toString('base64'), size: 2 };
    }
    throw new Error(`unexpected ${endpoint}`);
  });
  const c = await run(gh, 'github_get_commit', { owner: 'o', repo: 'r', ref: 'main' }, { readonly: true });
  assert.equal(c.sha, 'c1');
  assert.equal(c.author.login, 'alice');
  assert.equal(c.files[0].filename, 'a.txt');
  assert.equal(c.stats.total, 3);

  const cmp = await run(gh, 'github_compare_commits', { owner: 'o', repo: 'r', base: 'feature/a', head: 'main' }, { readonly: true });
  assert.equal(cmp.ahead_by, 1);
  assert.equal(cmp.commits.length, 1);
  const cmpCall = calls.find((x) => x.endpoint.includes('/compare/'));
  assert.ok(cmpCall.endpoint.includes('/compare/feature%2Fa...main'));

  const tree = await run(gh, 'github_get_git_tree', { owner: 'o', repo: 'r', tree_sha: 'tree123', recursive: true }, { readonly: true });
  assert.equal(tree.truncated, true);
  assert.equal(tree.complete, false);
  assert.equal(tree.count, 1);
  assert.equal(tree.tree[0].path, 'a.txt');
  assert.match(tree.note, /truncated/);
  assert.equal(calls.find((x) => x.endpoint.includes('/git/trees/')).query.recursive, '1');

  const blob = await run(gh, 'github_get_blob', { owner: 'o', repo: 'r', file_sha: 'a'.repeat(40) }, { readonly: true });
  assert.equal(blob.encoding, 'utf8');
  assert.equal(blob.content, 'blob text');
  const blobBin = await run(gh, 'github_get_blob', { owner: 'o', repo: 'r', file_sha: 'b'.repeat(40) }, { readonly: true });
  assert.equal(blobBin.encoding, 'base64');
  assert.equal(blobBin.is_binary, true);
  await rejectInvalid(gh, calls, 'github_get_blob', { owner: 'o', repo: 'r', file_sha: 'notasha' });
  await rejectInvalid(gh, calls, 'github_get_commit', { owner: 'o', repo: 'r', ref: 'bad ref' });
});

test('get_issue：评论分页（>100 条不静默丢弃）、comments_page 下一页', async () => {
  const commentsPage1 = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, body: `c${i + 1}`, user: { login: 'u' } }));
  const commentsPage2 = [{ id: 101, body: 'c101', user: { login: 'u' } }];
  const { gh, calls } = makeGh(({ endpoint, query }) => {
    if (endpoint.endsWith('/issues/1')) return { number: 1, title: 'Issue 1', body: '正文', state: 'open', labels: [{ name: 'bug' }], assignees: [{ login: 'a' }] };
    if (endpoint.endsWith('/issues/1/comments')) {
      return query.page === 2 ? page(commentsPage2) : page(commentsPage1, { hasNext: true, nextPage: 2 });
    }
    throw new Error(`unexpected ${endpoint}`);
  });
  const p1 = await run(gh, 'github_get_issue', { owner: 'o', repo: 'r', issue_number: 1, include_comments: true }, { readonly: true });
  assert.equal(p1.issue.body, '正文');
  assert.deepEqual(p1.issue.labels, ['bug']);
  assert.deepEqual(p1.issue.assignees, ['a']);
  assert.equal(p1.comments.items.length, 100);
  assert.equal(p1.comments.pagination.has_next, true);
  assert.equal(p1.comments.pagination.next_page, 2);
  assert.equal(p1.comments.pagination.complete, false);
  const p2 = await run(gh, 'github_get_issue', { owner: 'o', repo: 'r', issue_number: 1, include_comments: true, comments_page: 2 }, { readonly: true });
  assert.equal(p2.comments.items.length, 1);
  assert.equal(p2.comments.pagination.complete, true);
  const commentCalls = calls.filter((c) => c.endpoint.endsWith('/issues/1/comments'));
  assert.equal(commentCalls[0].query.per_page, 100);
  assert.equal(commentCalls[1].query.page, 2);
});

test('PR：详情无 merge_commit_sha（2026-03-10），文件分页 >100 页；diff/reviews/comments/reviewers', async () => {
  const { gh, calls } = makeGh(({ endpoint, query, headers }) => {
    if (endpoint.endsWith('/pulls/7') && headers.Accept?.includes('diff')) return 'diff --git a/a b/a\n+hi';
    if (endpoint.endsWith('/pulls/7')) return { number: 7, title: 'PR', body: 'body', state: 'open', head: { ref: 'f', sha: 'a' }, base: { ref: 'main', sha: 'b' }, merge_commit_sha: 'should-be-ignored' };
    if (endpoint.endsWith('/pulls/7/files')) {
      const files = query.page === 2 ? [{ filename: 'z.txt', status: 'added', patch: '+' }] : Array.from({ length: 100 }, (_, i) => ({ filename: `f${i}.txt`, status: 'modified', patch: '@@' }));
      return query.page === 2 ? page(files) : page(files, { hasNext: true, nextPage: 2 });
    }
    if (endpoint.endsWith('/pulls/7/reviews')) return page([{ id: 9, state: 'APPROVED', user: { login: 'rev' }, body: 'lgtm' }]);
    if (endpoint.endsWith('/pulls/7/comments')) return page([{ id: 5, path: 'a.js', line: 3, body: 'fix', user: { login: 'rev' } }]);
    if (endpoint.endsWith('/issues/7/comments')) return page([{ id: 6, body: 'normal', user: { login: 'u' } }]);
    if (endpoint.endsWith('/pulls/7/reviews/9/comments')) return page([{ id: 7, path: 'b.js', line: 8, body: 'nit' }]);
    if (endpoint.endsWith('/pulls/7/requested_reviewers')) return { users: [{ login: 'alice' }], teams: [{ id: 1, name: 'team', slug: 'team' }] };
    throw new Error(`unexpected ${endpoint}`);
  });
  const pr = await run(gh, 'github_get_pull_request', { owner: 'o', repo: 'r', pull_number: 7, include_files: true }, { readonly: true });
  assert.equal(pr.pull.title, 'PR');
  assert.equal('merge_commit_sha' in pr.pull, false, '2026-03-10 已移除 merge_commit_sha');
  assert.equal(pr.files.length, 100);
  assert.equal(pr.files_pagination.has_next, true);
  assert.equal(pr.files_pagination.next_page, 2);
  assert.equal(pr.files_pagination.complete, false);
  const pr2 = await run(gh, 'github_get_pull_request', { owner: 'o', repo: 'r', pull_number: 7, include_files: true, files_page: 2 }, { readonly: true });
  assert.equal(pr2.files.length, 1);
  assert.equal(pr2.files_pagination.complete, true);
  assert.equal(calls.filter((c) => c.endpoint.endsWith('/pulls/7/files')).at(-1).query.page, 2);

  const diff = await run(gh, 'github_get_pull_request_diff', { owner: 'o', repo: 'r', pull_number: 7 }, { readonly: true });
  assert.match(diff.diff, /^diff --git/);
  assert.equal(diff.empty, false);
  assert.equal(diff.pull_number, 7);
  assert.equal(calls.find((c) => c.headers.Accept?.includes('diff')).headers.Accept, 'application/vnd.github.v3.diff');

  const reviews = await run(gh, 'github_get_pull_request_reviews', { owner: 'o', repo: 'r', pull_number: 7 }, { readonly: true });
  assert.equal(reviews.items[0].state, 'APPROVED');
  assert.equal(reviews.items[0].user.login, 'rev');

  const all = await run(gh, 'github_list_pull_request_comments', { owner: 'o', repo: 'r', pull_number: 7, kind: 'all' }, { readonly: true });
  assert.equal(all.kind, 'all');
  assert.equal(all.issue_comments.items[0].body, 'normal');
  assert.equal(all.review_comments.items[0].path, 'a.js');
  const onlyReview = await run(gh, 'github_list_pull_request_comments', { owner: 'o', repo: 'r', pull_number: 7, kind: 'review' }, { readonly: true });
  assert.equal(onlyReview.items[0].line, 3);

  const rc = await run(gh, 'github_get_review_comments', { owner: 'o', repo: 'r', pull_number: 7, review_id: 9 }, { readonly: true });
  assert.equal(rc.items[0].path, 'b.js');
  const req = await run(gh, 'github_get_requested_reviewers', { owner: 'o', repo: 'r', pull_number: 7 }, { readonly: true });
  assert.equal(req.users[0].login, 'alice');
  assert.equal(req.teams[0].slug, 'team');
});

test('搜索与列表：结构化输出、分页字段与参数', async () => {
  const { gh, calls } = makeGh(({ endpoint, query }) => {
    if (endpoint === '/search/code') return { total_count: 2, incomplete_results: false, items: [{ name: 'a.js', path: 'src/a.js', sha: 's', html_url: 'h', repository: { full_name: 'o/r', html_url: 'hr' } }] };
    if (endpoint === '/search/issues') return { total_count: 1, incomplete_results: true, items: [{ number: 3, title: 'bug', state: 'open', repository_url: 'https://api.github.com/repos/o/r' }] };
    if (endpoint === '/search/repositories') return { __meta: true, data: { total_count: 1, incomplete_results: false, items: [{ full_name: 'o/r', default_branch: 'main', private: false }] }, meta: meta(true, 2) };
    if (endpoint.endsWith('/issues')) return page([{ number: 1, title: 'i' }]);
    if (endpoint.endsWith('/pulls')) return page([{ number: 2, title: 'p', head: { ref: 'f' } }]);
    if (endpoint.endsWith('/commits')) return page([{ sha: 'c1', commit: { message: 'm' } }]);
    if (endpoint.endsWith('/branches')) return page([{ name: 'main', protected: true, commit: { sha: 'c1' } }]);
    throw new Error(`unexpected ${endpoint}`);
  });
  const code = await run(gh, 'github_search_code', { owner: undefined, q: 'x', per_page: 10 }, { readonly: true }).catch(() => null);
  // 注意 owner 是额外字段，应被 schema 拒绝，不能进入请求
  assert.equal(code, null);
  const codeOk = await run(gh, 'github_search_code', { q: 'repo:o/r x', per_page: 10, page: 1 }, { readonly: true });
  assert.equal(codeOk.items[0].path, 'src/a.js');
  assert.equal(codeOk.items[0].repository.full_name, 'o/r');
  assert.equal(codeOk.total_count, 2);

  const issuesSearch = await run(gh, 'github_search_issues', { q: 'bug' }, { readonly: true });
  assert.equal(issuesSearch.items[0].repository_full_name, 'o/r');
  assert.equal(issuesSearch.incomplete_results, true);

  const repos = await run(gh, 'github_search_repositories', { q: 'r' }, { readonly: true });
  assert.equal(repos.pagination.next_page, 2);
  assert.equal(repos.items[0].full_name, 'o/r');

  const issues = await run(gh, 'github_list_issues', { owner: 'o', repo: 'r', state: 'closed', labels: 'bug', per_page: 2 }, { readonly: true });
  assert.equal(issues.items[0].title, 'i');
  assert.equal(calls.find((c) => c.endpoint.endsWith('/repos/o/r/issues')).query.state, 'closed');

  const prs = await run(gh, 'github_list_pull_requests', { owner: 'o', repo: 'r', head: 'org:feature/x', base: 'main' }, { readonly: true });
  assert.equal(prs.items[0].head.ref, 'f');
  const prCall = calls.find((c) => c.endpoint.endsWith('/repos/o/r/pulls'));
  assert.equal(prCall.query.head, 'org:feature/x');
  assert.equal(prCall.query.base, 'main');
  await rejectInvalid(gh, calls, 'github_list_pull_requests', { owner: 'o', repo: 'r', head: 'bad ref' });
  await rejectInvalid(gh, calls, 'github_list_commits', { owner: 'o', repo: 'r', path: '../x' });
  await rejectInvalid(gh, calls, 'github_list_commits', { owner: 'o', repo: 'r', sha: 'a..b' });

  const commits = await run(gh, 'github_list_commits', { owner: 'o', repo: 'r', sha: 'main', path: 'src/a.js' }, { readonly: true });
  assert.equal(commits.items[0].message, 'm');
  const branches = await run(gh, 'github_list_branches', { owner: 'o', repo: 'r' }, { readonly: true });
  assert.equal(branches.items[0].protected, true);
});

test('github_list_repos：当前用户/用户/组织路由、owner_type 与参数约束', async () => {
  const { gh, calls } = makeGh(({ endpoint }) => {
    if (endpoint === '/user/repos') {
      return { __meta: true, data: [{ full_name: 'me/r', permissions: { push: true, pull: true }, visibility: 'private' }], meta: meta(true, 3) };
    }
    if (endpoint === '/users/alice') return { login: 'alice', type: 'User' };
    if (endpoint === '/users/acme') return { login: 'acme', type: 'Organization' };
    if (endpoint === '/users/bot') return { login: 'bot', type: 'Bot' };
    if (endpoint === '/users/missing') throw new GitHubError('GITHUB_HTTP_404: Not Found', { code: 'GITHUB_HTTP_404', status: 404 });
    if (endpoint === '/users/alice/repos') {
      return { __meta: true, data: [{ full_name: 'alice/r', default_branch: 'main' }], meta: meta(true, 2) };
    }
    if (endpoint === '/orgs/acme/repos') {
      return { __meta: true, data: [{ full_name: 'acme/r', default_branch: 'main', visibility: 'private' }], meta: meta(false, null) };
    }
    throw new Error(`unexpected ${endpoint}`);
  });

  // 1) 不传 owner、不传 type：/user/repos + 默认 affiliation，保留结构化分页
  const mine = await run(gh, 'github_list_repos', {}, { readonly: true });
  let c = calls.at(-1);
  assert.equal(c.endpoint, '/user/repos');
  assert.equal(c.query.affiliation, 'owner,collaborator,organization_member');
  assert.equal(c.query.type, undefined);
  assert.equal(c.query.visibility, undefined);
  assert.equal(c.query.sort, undefined);
  assert.equal(c.query.per_page, 30);
  assert.equal(c.query.page, 1);
  assert.equal(mine.items[0].visibility, 'private');
  assert.equal(mine.items[0].permissions.push, true);
  assert.deepEqual(mine.pagination, { page: 1, per_page: 30, has_next: true, next_page: 3, complete: false });

  // 2) 不传 owner、传 type：/user/repos，不再发送互斥的 affiliation/visibility
  const pub = await run(gh, 'github_list_repos', { type: 'public', sort: 'updated', per_page: 5, page: 2 }, { readonly: true });
  c = calls.at(-1);
  assert.equal(c.endpoint, '/user/repos');
  assert.equal(c.query.type, 'public');
  assert.equal(c.query.affiliation, undefined);
  assert.equal(c.query.visibility, undefined);
  assert.equal(c.query.sort, 'updated');
  assert.equal(c.query.per_page, 5);
  assert.equal(c.query.page, 2);
  assert.equal(pub.pagination.page, 2);
  assert.equal(pub.pagination.per_page, 5);
  assert.equal(pub.pagination.next_page, 3);

  // 3) 不传 owner 的非法组合：owner_type 不允许；接口不支持的 type 在请求前拒绝
  await rejectInvalid(gh, calls, 'github_list_repos', { owner_type: 'auto' });
  await rejectInvalid(gh, calls, 'github_list_repos', { owner_type: 'user' });
  await rejectInvalid(gh, calls, 'github_list_repos', { type: 'forks' });
  await rejectInvalid(gh, calls, 'github_list_repos', { type: 'sources' });
  await rejectInvalid(gh, calls, 'github_list_repos', { type: 'bogus' });

  // 4) 显式 user owner：不发身份识别请求，走 /users/{owner}/repos，类型只允许 all/owner/member
  let before = calls.length;
  const userRepos = await run(gh, 'github_list_repos', { owner: 'alice', owner_type: 'user' }, { readonly: true });
  assert.equal(calls.length, before + 1);
  c = calls.at(-1);
  assert.equal(c.endpoint, '/users/alice/repos');
  assert.equal(c.query.type, undefined);
  assert.equal(c.query.affiliation, undefined);
  assert.equal(c.query.visibility, undefined);
  assert.equal(c.query.per_page, 30);
  assert.equal(c.query.page, 1);
  assert.equal(userRepos.items[0].full_name, 'alice/r');
  assert.equal(userRepos.pagination.next_page, 2);

  before = calls.length;
  await rejectInvalid(gh, calls, 'github_list_repos', { owner: 'alice', owner_type: 'user', type: 'public' });
  await rejectInvalid(gh, calls, 'github_list_repos', { owner: 'alice', owner_type: 'user', type: 'private' });
  await rejectInvalid(gh, calls, 'github_list_repos', { owner: 'alice', owner_type: 'user', type: 'forks' });
  await rejectInvalid(gh, calls, 'github_list_repos', { owner: 'alice', owner_type: 'user', type: 'sources' });
  assert.equal(calls.length, before);

  before = calls.length;
  await run(gh, 'github_list_repos', { owner: 'alice', owner_type: 'user', type: 'member', sort: 'pushed', per_page: 10, page: 2 }, { readonly: true });
  assert.equal(calls.length, before + 1);
  c = calls.at(-1);
  assert.equal(c.endpoint, '/users/alice/repos');
  assert.equal(c.query.type, 'member');
  assert.equal(c.query.sort, 'pushed');
  assert.equal(c.query.per_page, 10);
  assert.equal(c.query.page, 2);

  // 5) 显式 organization owner：走 /orgs/{owner}/repos，允许组织专属 type
  before = calls.length;
  const orgRepos = await run(gh, 'github_list_repos', { owner: 'acme', owner_type: 'organization', type: 'forks', sort: 'updated', per_page: 10, page: 2 }, { readonly: true });
  assert.equal(calls.length, before + 1);
  c = calls.at(-1);
  assert.equal(c.endpoint, '/orgs/acme/repos');
  assert.equal(c.query.type, 'forks');
  assert.equal(c.query.sort, 'updated');
  assert.equal(c.query.per_page, 10);
  assert.equal(c.query.page, 2);
  assert.equal(c.query.affiliation, undefined);
  assert.equal(orgRepos.items[0].full_name, 'acme/r');
  assert.equal(orgRepos.pagination.complete, true);

  before = calls.length;
  for (const t of ['all', 'public', 'private', 'sources', 'member']) {
    await run(gh, 'github_list_repos', { owner: 'acme', owner_type: 'organization', type: t }, { readonly: true });
    assert.equal(calls.at(-1).endpoint, '/orgs/acme/repos');
    assert.equal(calls.at(-1).query.type, t);
  }
  assert.equal(calls.length, before + 5);
  before = calls.length;
  await rejectInvalid(gh, calls, 'github_list_repos', { owner: 'acme', owner_type: 'organization', type: 'owner' });
  assert.equal(calls.length, before);

  // 6) auto：先查 /users/{owner} 公开资料，再按 type 选择 endpoint
  before = calls.length;
  const autoUser = await run(gh, 'github_list_repos', { owner: 'alice' }, { readonly: true });
  let seq = calls.slice(before);
  assert.deepEqual(seq.map((x) => x.endpoint), ['/users/alice', '/users/alice/repos']);
  assert.equal(autoUser.items[0].full_name, 'alice/r');

  before = calls.length;
  const autoOrg = await run(gh, 'github_list_repos', { owner: 'acme' }, { readonly: true });
  seq = calls.slice(before);
  assert.deepEqual(seq.map((x) => x.endpoint), ['/users/acme', '/orgs/acme/repos']);
  assert.equal(autoOrg.items[0].full_name, 'acme/r');

  before = calls.length;
  await run(gh, 'github_list_repos', { owner: 'acme', type: 'sources' }, { readonly: true });
  seq = calls.slice(before);
  assert.deepEqual(seq.map((x) => x.endpoint), ['/users/acme', '/orgs/acme/repos']);
  assert.equal(seq[1].query.type, 'sources');

  // auto 识别为用户后，组织专属 type 在列表请求前被拒绝（只发了身份识别请求）
  before = calls.length;
  await assert.rejects(
    () => run(gh, 'github_list_repos', { owner: 'alice', type: 'public' }, { readonly: true }),
    (e) => e.code === 'INVALID_ARGUMENT',
  );
  seq = calls.slice(before);
  assert.deepEqual(seq.map((x) => x.endpoint), ['/users/alice']);

  // 自动识别失败：不回退到用户接口，给出清晰错误
  before = calls.length;
  await assert.rejects(
    () => run(gh, 'github_list_repos', { owner: 'bot' }, { readonly: true }),
    (e) => e.code === 'GITHUB_OWNER_TYPE_UNKNOWN' && /owner_type/.test(e.message),
  );
  assert.deepEqual(calls.slice(before).map((x) => x.endpoint), ['/users/bot']);

  before = calls.length;
  await assert.rejects(
    () => run(gh, 'github_list_repos', { owner: 'missing' }, { readonly: true }),
    (e) => e.code === 'GITHUB_OWNER_NOT_FOUND' && e.status === 404,
  );
  assert.deepEqual(calls.slice(before).map((x) => x.endpoint), ['/users/missing']);

  // owner_type 非法枚举在 Schema 层拒绝
  await rejectInvalid(gh, calls, 'github_list_repos', { owner: 'alice', owner_type: 'team' });
});

test('CI/Actions：workflow runs、run 详情、jobs（失败 job）、logs、artifacts（readable）', async () => {
  let logCalls = 0;
  const { gh, calls } = makeGh(({ endpoint, query, opts }) => {
    if (endpoint.endsWith('/actions/runs')) {
      return { __meta: true, data: { total_count: 2, workflow_runs: [{ id: 10, name: 'CI', run_number: 3, status: 'completed', conclusion: 'failure', head_branch: 'main', head_sha: 'a'.repeat(40), run_started_at: 's', updated_at: 'e', html_url: 'h', jobs_url: 'j', logs_url: 'l', artifacts_url: 'ar' }] }, meta: meta(true, 2) };
    }
    if (endpoint.endsWith('/actions/runs/10')) return { id: 10, name: 'CI', run_number: 3, status: 'completed', conclusion: 'failure', head_branch: 'main', head_sha: 'a'.repeat(40), run_started_at: 's', updated_at: 'e', html_url: 'h' };
    if (endpoint.endsWith('/actions/runs/10/jobs')) {
      return { __meta: true, data: { total_count: 2, jobs: [
        { id: 100, run_id: 10, name: 'test', status: 'completed', conclusion: 'failure', html_url: 'h', steps: [{ number: 1, name: 'run tests', status: 'completed', conclusion: 'failure' }, { number: 2, name: 'ok', status: 'completed', conclusion: 'success' }] },
        { id: 101, run_id: 10, name: 'lint', status: 'completed', conclusion: 'success', steps: [] },
      ] }, meta: meta() };
    }
    if (endpoint.endsWith('/actions/jobs/100/logs')) {
      logCalls += 1;
      assert.equal(opts.responseType, 'text');
      return 'line1\nline2\n';
    }
    if (endpoint.endsWith('/actions/artifacts')) {
      return { __meta: true, data: { total_count: 2, artifacts: [
        { id: 1, name: 'build', size_in_bytes: 10, expired: false, workflow_run: { id: 10, head_branch: 'main', head_sha: 'a' } },
        { id: 2, name: 'old', size_in_bytes: 5, expired: true },
      ] }, meta: meta() };
    }
    throw new Error(`unexpected ${endpoint}`);
  });

  const runs = await run(gh, 'github_list_workflow_runs', { owner: 'o', repo: 'r', branch: 'main', event: 'push', status: 'completed', actor: 'alice', head_sha: 'abcdef1' }, { readonly: true });
  assert.equal(runs.total_count, 2);
  assert.equal(runs.items[0].name, 'CI');
  assert.equal(runs.items[0].head_sha, 'a'.repeat(40));
  assert.equal(runs.items[0].conclusion, 'failure');
  assert.equal(runs.pagination.next_page, 2);
  const rq = calls.find((c) => c.endpoint.endsWith('/repos/o/r/actions/runs')).query;
  assert.equal(rq.branch, 'main');
  assert.equal(rq.event, 'push');
  assert.equal(rq.status, 'completed');
  assert.equal(rq.actor, 'alice');
  assert.equal(rq.head_sha, 'abcdef1');
  assert.equal(rq.page, 1);
  assert.equal(rq.per_page, 30);
  await rejectInvalid(gh, calls, 'github_list_workflow_runs', { owner: 'o', repo: 'r', head_sha: 'not-a-sha' });

  const runDetail = await run(gh, 'github_get_workflow_run', { owner: 'o', repo: 'r', run_id: 10 }, { readonly: true });
  assert.equal(runDetail.id, 10);
  assert.equal(runDetail.status, 'completed');
  assert.equal(runDetail.conclusion, 'failure');

  const jobs = await run(gh, 'github_list_workflow_jobs', { owner: 'o', repo: 'r', run_id: 10 }, { readonly: true });
  assert.equal(jobs.items.length, 2);
  assert.deepEqual(jobs.failed_job_ids, [100]);
  assert.equal(jobs.items[0].failed, true);
  assert.equal(jobs.items[0].failed_steps[0].name, 'run tests');
  assert.equal(jobs.items[0].logs_available, true);
  assert.equal(jobs.items[1].logs_available, true);

  const logs = await run(gh, 'github_get_workflow_job_logs', { owner: 'o', repo: 'r', job_id: 100 }, { readonly: true });
  assert.equal(logs.readable, true);
  assert.equal(logs.logs, 'line1\nline2\n');
  assert.equal(logs.bytes, 12);
  assert.equal(logCalls, 1);

  const arts = await run(gh, 'github_list_workflow_artifacts', { owner: 'o', repo: 'r', name: 'build' }, { readonly: true });
  assert.equal(arts.items[0].readable, true);
  assert.equal(arts.items[1].readable, false);
  assert.equal(arts.items[1].expired, true);
  assert.equal(calls.find((c) => c.endpoint.endsWith('/actions/artifacts')).query.name, 'build');
});

test('仓库保护：默认分支保护（404 视为未保护）、显式分支、rulesets 列表与详情', async () => {
  let protectedMode = true;
  const { gh, calls } = makeGh(({ endpoint }) => {
    if (endpoint === '/repos/o/r') return { full_name: 'o/r', default_branch: 'main', visibility: 'private', permissions: { admin: true, maintain: true, push: true, triage: true, pull: true } };
    if (endpoint.endsWith('/branches/main/protection')) {
      if (!protectedMode) throw new GitHubError('GITHUB_HTTP_404: Branch not protected', { code: 'GITHUB_HTTP_404', status: 404 });
      return { required_status_checks: { strict: true, contexts: ['ci'], checks: [{ context: 'ci', app_id: 1 }] }, enforce_admins: { enabled: true }, required_pull_request_reviews: { dismiss_stale_reviews: false, require_code_owner_reviews: true, required_approving_review_count: 1 }, allow_force_pushes: { enabled: false }, required_linear_history: { enabled: true } };
    }
    if (endpoint.endsWith('/branches/feature%2Fx/protection')) return { enforce_admins: { enabled: false } };
    if (endpoint.endsWith('/rulesets')) return page([{ id: 5, name: 'main-protection', target: 'branch', source_type: 'Repository', source: 'o/r', enforcement: 'active' }]);
    if (endpoint.endsWith('/rulesets/5')) return { id: 5, name: 'main-protection', target: 'branch', source_type: 'Repository', source: 'o/r', enforcement: 'active', conditions: { ref_name: { include: ['refs/heads/main'], exclude: [] } }, rules: [{ type: 'pull_request', parameters: { required_approving_review_count: 1 } }], bypass_actors: [{ actor_id: 1, actor_type: 'Team', bypass_mode: 'always' }] };
    throw new Error(`unexpected ${endpoint}`);
  });
  const repo = await run(gh, 'github_get_repo', { owner: 'o', repo: 'r' }, { readonly: true });
  assert.equal(repo.default_branch, 'main');
  assert.equal(repo.visibility, 'private');
  assert.equal(repo.permissions.push, true);

  const prot = await run(gh, 'github_get_branch_protection', { owner: 'o', repo: 'r' }, { readonly: true });
  assert.equal(prot.branch, 'main');
  assert.equal(prot.protected, true);
  assert.equal(prot.required_status_checks.strict, true);
  assert.equal(prot.required_pull_request_reviews.required_approving_review_count, 1);
  assert.equal(prot.allow_force_pushes.enabled, false);

  const slashBranch = await run(gh, 'github_get_branch_protection', { owner: 'o', repo: 'r', branch: 'feature/x' }, { readonly: true });
  assert.equal(slashBranch.branch, 'feature/x');
  assert.equal(slashBranch.protected, true);
});

test('仓库保护：404 返回 protected=false，rulesets 与默认分支', async () => {
  const { gh } = makeGh(({ endpoint }) => {
    if (endpoint === '/repos/o/r') return { default_branch: 'main' };
    if (endpoint.endsWith('/branches/main/protection')) throw new GitHubError('GITHUB_HTTP_404: Branch not protected', { code: 'GITHUB_HTTP_404', status: 404 });
    if (endpoint.endsWith('/rulesets')) return page([{ id: 5, name: 'main-protection', target: 'branch', source_type: 'Repository', source: 'o/r', enforcement: 'active' }]);
    if (endpoint.endsWith('/rulesets/5')) return { id: 5, name: 'main-protection', target: 'branch', source_type: 'Repository', source: 'o/r', enforcement: 'active', conditions: { ref_name: { include: ['refs/heads/main'], exclude: [] } }, rules: [{ type: 'pull_request', parameters: { required_approving_review_count: 1 } }], bypass_actors: [{ actor_id: 1, actor_type: 'Team', bypass_mode: 'always' }] };
    throw new Error(`unexpected ${endpoint}`);
  });
  const unprotected = await run(gh, 'github_get_branch_protection', { owner: 'o', repo: 'r' }, { readonly: true });
  assert.deepEqual(unprotected, { branch: 'main', protected: false });
  const list = await run(gh, 'github_list_rulesets', { owner: 'o', repo: 'r' }, { readonly: true });
  assert.equal(list.items[0].name, 'main-protection');
  const detail = await run(gh, 'github_get_ruleset', { owner: 'o', repo: 'r', ruleset_id: 5 }, { readonly: true });
  assert.equal(detail.rules[0].type, 'pull_request');
  assert.equal(detail.rules[0].parameters.required_approving_review_count, 1);
  assert.equal(detail.bypass_actors[0].bypass_mode, 'always');
});

test('写操作：create_issue / comment / PR / branch 结果含 outcome=success 与参数校验', async () => {
  const { gh, calls } = makeGh(({ method, endpoint, opts }) => {
    if (method === 'GET' && endpoint === '/repos/o/r') return { default_branch: 'main' };
    if (method === 'GET' && endpoint.endsWith('/git/ref/heads/main')) return { object: { sha: 'deadbeef' } };
    if (method === 'GET' && endpoint.endsWith('/git/ref/heads/feature/src')) return { object: { sha: 'feed' } };
    if (method === 'POST' && endpoint.endsWith('/issues')) return { number: 12, title: opts.body.title, body: opts.body.body ?? null, state: 'open', html_url: 'h' };
    if (method === 'POST' && endpoint.endsWith('/issues/12/comments')) return { id: 22, body: opts.body.body, user: { login: 'me' } };
    if (method === 'POST' && endpoint.endsWith('/pulls')) return { number: 3, title: opts.body.title, body: opts.body.body ?? null, head: { ref: opts.body.head }, base: { ref: opts.body.base }, draft: !!opts.body.draft };
    if (method === 'POST' && endpoint.endsWith('/git/refs')) return { ref: opts.body.ref, object: { sha: opts.body.sha } };
    throw new Error(`unexpected ${method} ${endpoint}`);
  });
  const issue = await run(gh, 'github_create_issue', { owner: 'o', repo: 'r', title: 'Bug', body: '', labels: ['bug'], assignees: ['alice'] });
  assert.equal(issue.outcome, 'success');
  assert.equal(issue.issue.number, 12);
  assert.equal(issue.issue.body, '');
  assert.deepEqual(calls.find((c) => c.method === 'POST' && c.endpoint.endsWith('/issues')).opts.body, { title: 'Bug', body: '', labels: ['bug'], assignees: ['alice'] });

  const comment = await run(gh, 'github_add_issue_comment', { owner: 'o', repo: 'r', issue_number: 12, body: 'hello' });
  assert.equal(comment.outcome, 'success');
  assert.equal(comment.comment.body, 'hello');

  const pr = await run(gh, 'github_create_pull_request', { owner: 'o', repo: 'r', title: 'PR', head: 'feature/x', base: 'main', body: '', draft: true });
  assert.equal(pr.outcome, 'success');
  assert.equal(pr.pull.draft, true);
  assert.equal(calls.find((c) => c.method === 'POST' && c.endpoint.endsWith('/pulls')).opts.body.head, 'feature/x');

  const branch = await run(gh, 'github_create_branch', { owner: 'o', repo: 'r', branch: 'feature/new', from: 'feature/src' });
  assert.equal(branch.outcome, 'success');
  assert.equal(branch.ref, 'refs/heads/feature/new');
  assert.equal(branch.sha, 'feed');
  const defaultBranch = await run(gh, 'github_create_branch', { owner: 'o', repo: 'r', branch: 'new-branch' });
  assert.equal(defaultBranch.outcome, 'success');

  await rejectInvalid(gh, calls, 'github_create_issue', { owner: 'o', repo: 'r', title: 't', labels: [''] });
  await rejectInvalid(gh, calls, 'github_create_branch', { owner: 'o', repo: 'r', branch: 'bad branch' });
  await rejectInvalid(gh, calls, 'github_create_branch', { owner: 'o', repo: 'r', branch: 'ok', from: 'a..b' });
  await rejectInvalid(gh, calls, 'github_create_pull_request', { owner: 'o', repo: 'r', title: 't', head: 'bad head', base: 'main' });
});

test('put_file：空文件允许、UTF-8、Base64 严格校验、显式/自动 sha、冲突 409 不重试', async () => {
  const { gh, calls } = makeGh(({ method, endpoint, opts }) => {
    if (method === 'GET' && endpoint.includes('/contents/new-empty.txt')) throw new GitHubError('GITHUB_HTTP_404: Not Found', { code: 'GITHUB_HTTP_404', status: 404 });
    if (method === 'GET' && endpoint.includes('/contents/existing.txt')) return { sha: 'oldsha' };
    if (method === 'GET' && endpoint.includes('/contents/dir')) return [{ name: 'dir', type: 'dir' }];
    if (method === 'PUT') return { content: { path: opts.body.path ?? 'x', sha: 'newsha' }, commit: { sha: 'c1', message: opts.body.message, html_url: 'h' } };
    throw new Error(`unexpected ${method} ${endpoint}`);
  });
  const empty = await run(gh, 'github_put_file', { owner: 'o', repo: 'r', path: 'new-empty.txt', message: 'empty', content: '' });
  assert.equal(empty.outcome, 'success');
  assert.equal(empty.sha, 'newsha');
  const put1 = calls.find((c) => c.method === 'PUT');
  assert.equal(put1.opts.body.content, '');
  assert.equal('sha' in put1.opts.body, false);

  const updated = await run(gh, 'github_put_file', { owner: 'o', repo: 'r', path: 'existing.txt', message: 'upd', content: '你好' });
  assert.equal(updated.outcome, 'success');
  const put2 = calls.filter((c) => c.method === 'PUT').at(-1);
  assert.equal(put2.opts.body.sha, 'oldsha');
  assert.equal(put2.opts.body.content, Buffer.from('你好', 'utf8').toString('base64'));

  const explicit = await run(gh, 'github_put_file', { owner: 'o', repo: 'r', path: 'explicit.txt', message: 'm', content: 'AAEC', encoding: 'base64', sha: 'a'.repeat(40), branch: 'dev' });
  assert.equal(explicit.outcome, 'success');
  const put3 = calls.filter((c) => c.method === 'PUT').at(-1);
  assert.equal(put3.opts.body.content, 'AAEC');
  assert.equal(put3.opts.body.sha, 'a'.repeat(40));
  assert.equal(put3.opts.body.branch, 'dev');
  assert.equal(calls.filter((c) => c.method === 'GET' && c.endpoint.includes('explicit.txt')).length, 0, '显式 sha 时不应先读旧文件');

  const beforeInvalid = calls.length;
  await assert.rejects(() => run(gh, 'github_put_file', { owner: 'o', repo: 'r', path: 'x.txt', message: 'm', content: 'not base64!', encoding: 'base64' }), (e) => e.code === 'INVALID_ARGUMENT');
  await assert.rejects(() => run(gh, 'github_put_file', { owner: 'o', repo: 'r', path: 'x.txt', message: 'm', content: 'x', encoding: 'base64'.toUpperCase() }), (e) => e.code === 'INVALID_ARGUMENT');
  await rejectInvalid(gh, calls, 'github_put_file', { owner: 'o', repo: 'r', path: 'x.txt', message: 'm', content: 'x', sha: 'abc' });
  assert.equal(calls.length, beforeInvalid);
  await assert.rejects(() => run(gh, 'github_put_file', { owner: 'o', repo: 'r', path: 'dir', message: 'm', content: 'x' }), (e) => e.code === 'GITHUB_PATH_IS_DIRECTORY');
  assert.equal(calls.length, beforeInvalid + 1);

  let putAttempts = 0;
  const conflict = makeGh(({ method }) => {
    if (method === 'GET') return { sha: 'oldsha' };
    putAttempts += 1;
    throw new GitHubError('GITHUB_HTTP_409: sha does not match', { code: 'GITHUB_HTTP_409', status: 409, outcome: 'failed' });
  });
  await assert.rejects(() => callTool(conflict.gh, 'github_put_file', { owner: 'o', repo: 'r', path: 'a.txt', message: 'm', content: 'x' }, { readonly: false }), (e) => {
    assert.equal(e.code, 'GITHUB_HTTP_409');
    assert.equal(e.status, 409);
    assert.equal(e.outcome, 'failed');
    return true;
  });
  assert.equal(putAttempts, 1, '并发冲突不得自动重试');
});

test('写操作结果状态：失败/outcome_unknown 原样透传；写工具参数错误为 failed', async () => {
  const timeoutGh = {
    async request() {
      throw new GitHubError('GITHUB_TIMEOUT: 请求超时', { code: 'GITHUB_TIMEOUT', outcome: 'outcome_unknown', retryable: false });
    },
  };
  await assert.rejects(() => callTool(timeoutGh, 'github_create_issue', { owner: 'o', repo: 'r', title: 't' }, { readonly: false }), (e) => {
    assert.equal(e.code, 'GITHUB_TIMEOUT');
    assert.equal(e.outcome, 'outcome_unknown');
    return true;
  });
  await assert.rejects(() => callTool({ request: async () => { throw new Error('boom'); } }, 'github_create_issue', { owner: 'o', repo: 'r', title: 't' }, { readonly: false }), (e) => e.outcome === 'failed');
  await assert.rejects(() => callTool({ request: async () => { throw new Error('boom'); } }, 'github_create_issue', { owner: '/', repo: 'r', title: 't' }, { readonly: false }), (e) => e.code === 'INVALID_ARGUMENT' && e.outcome === 'failed');
});

test('API 版本 2026-03-10：rate_limit 无旧 rate 属性、仓库字段、PR 无 merge_commit_sha', async () => {
  const { gh } = makeGh(({ endpoint }) => {
    if (endpoint === '/rate_limit') return { resources: { core: { limit: 5000, remaining: 4999, reset: 1900000000, used: 1 }, search: { limit: 30, remaining: 30, reset: 1900000000, used: 0 } } };
    if (endpoint === '/repos/o/r') return { full_name: 'o/r', default_branch: 'main', visibility: 'internal', permissions: { pull: true, push: false, admin: false } };
    if (endpoint.endsWith('/pulls/1')) return { number: 1, title: 'p', merge_commit_sha: 'gone' };
    if (endpoint.endsWith('/pulls/1/files')) return page([]);
    throw new Error(`unexpected ${endpoint}`);
  });
  const rl = await run(gh, 'github_get_rate_limit', {}, { readonly: true });
  assert.equal(rl.resources.core.remaining, 4999);
  assert.ok(!('rate' in rl.resources));
  assert.equal(rl.rate.remaining, 4999);
  const repo = await run(gh, 'github_get_repo', { owner: 'o', repo: 'r' }, { readonly: true });
  assert.equal(repo.visibility, 'internal');
  assert.equal(repo.permissions.push, false);
  const pr = await run(gh, 'github_get_pull_request', { owner: 'o', repo: 'r', pull_number: 1, include_files: true }, { readonly: true });
  assert.equal('merge_commit_sha' in pr.pull, false);
});

test('结构化输出：列表结果统一 {items, pagination}，写结果含 outcome', async () => {
  const { gh } = makeGh(({ method }) => (method === 'GET' ? page([]) : { number: 1, title: 't' }));
  const result = await run(gh, 'github_list_branches', { owner: 'o', repo: 'r' }, { readonly: true });
  assert.deepEqual(result, { items: [], pagination: { page: 1, per_page: 30, has_next: false, next_page: null, complete: true } });
  assert.deepEqual(buildPagination({ pagination: { has_next: false, next_page: null } }, { page: 1, perPage: 30, totalCount: 0 }), {
    page: 1, per_page: 30, has_next: false, next_page: null, complete: true, total_count: 0,
  });
});
