// GitHub 工具定义与处理：读工具默认全开；写工具在 GITHUB_MCP_READONLY=1 时不注册也不可调用。
import { GitHubError, redactSecrets } from './github.mjs';

const int = (description, minimum = 1) => ({ type: 'integer', minimum, description });
const str = (description) => ({ type: 'string', description });

function encPath(p) {
  return String(p).split('/').map(encodeURIComponent).join('/');
}

function requireString(args, name) {
  const v = args?.[name];
  if (typeof v !== 'string' || v.trim() === '') throw new GitHubError(`INVALID_ARGUMENT: 缺少字符串参数 ${name}`, { code: 'INVALID_ARGUMENT' });
  return v;
}

function requirePositiveInt(args, name) {
  const v = args?.[name];
  if (!Number.isInteger(v) || v < 1) throw new GitHubError(`INVALID_ARGUMENT: 缺少正整数参数 ${name}`, { code: 'INVALID_ARGUMENT' });
  return v;
}

const ownerRepo = {
  owner: str('仓库所有者（用户或组织名）'),
  repo: str('仓库名（不含 owner）'),
};

export const TOOL_DEFS = [
  // ---------- 读 ----------
  {
    name: 'github_get_me',
    kind: 'read',
    title: '当前 GitHub 账号',
    description: '返回当前 vault 令牌对应的 GitHub 用户信息（用于确认身份与令牌有效性）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: (gh) => gh.request('GET', '/user'),
  },
  {
    name: 'github_get_rate_limit',
    kind: 'read',
    title: 'GitHub API 配额',
    description: '返回当前令牌的 GitHub API 速率限制状态。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: (gh) => gh.request('GET', '/rate_limit'),
  },
  {
    name: 'github_get_repo',
    kind: 'read',
    title: '仓库详情',
    description: '获取单个仓库的元数据（默认分支、描述、可见性、权限等）。',
    inputSchema: { type: 'object', properties: { ...ownerRepo }, required: ['owner', 'repo'], additionalProperties: false },
    run: (gh, a) => gh.request('GET', `/repos/${encodeURIComponent(a.owner)}/${encodeURIComponent(a.repo)}`),
  },
  {
    name: 'github_list_repos',
    kind: 'read',
    title: '仓库列表',
    description: '列出仓库：不传 owner 时返回当前令牌可访问的仓库（/user/repos）；传 owner 时返回该用户/组织的公开仓库。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: str('可选：用户或组织名；省略表示当前用户的仓库'),
        type: { type: 'string', enum: ['all', 'owner', 'public', 'private', 'member'], description: '仓库类型（仅不传 owner 时有效）' },
        sort: { type: 'string', enum: ['created', 'updated', 'pushed', 'full_name'], description: '排序字段' },
        per_page: int('每页条数，1-100', 1),
        page: int('页码，从 1 开始', 1),
      },
      additionalProperties: false,
    },
    run: (gh, a) => {
      const query = { type: a.type, sort: a.sort, per_page: a.per_page, page: a.page };
      if (a.owner) return gh.request('GET', `/users/${encodeURIComponent(a.owner)}/repos`, { query });
      return gh.request('GET', '/user/repos', { query: { ...query, affiliation: 'owner,collaborator,organization_member' } });
    },
  },
  {
    name: 'github_list_issues',
    kind: 'read',
    title: 'Issue 列表',
    description: '列出仓库的 issue（GitHub 的 issues 接口也会返回 PR，可用 github_list_pull_requests 区分）。',
    inputSchema: {
      type: 'object',
      properties: {
        ...ownerRepo,
        state: { type: 'string', enum: ['open', 'closed', 'all'], description: '状态，默认 open' },
        labels: str('逗号分隔的标签过滤'),
        per_page: int('每页条数，1-100', 1),
        page: int('页码，从 1 开始', 1),
      },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
    run: (gh, a) => gh.request('GET', `/repos/${encodeURIComponent(a.owner)}/${encodeURIComponent(a.repo)}/issues`, {
      query: { state: a.state, labels: a.labels, per_page: a.per_page, page: a.page },
    }),
  },
  {
    name: 'github_get_issue',
    kind: 'read',
    title: 'Issue 详情',
    description: '获取单个 issue（可选附带全部评论）。',
    inputSchema: {
      type: 'object',
      properties: {
        ...ownerRepo,
        issue_number: int('issue 编号', 1),
        include_comments: { type: 'boolean', description: '是否附带评论列表' },
      },
      required: ['owner', 'repo', 'issue_number'],
      additionalProperties: false,
    },
    run: async (gh, a) => {
      const base = `/repos/${encodeURIComponent(a.owner)}/${encodeURIComponent(a.repo)}/issues/${a.issue_number}`;
      const issue = await gh.request('GET', base);
      if (!a.include_comments) return issue;
      const comments = await gh.request('GET', `${base}/comments`, { query: { per_page: 100 } });
      return { issue, comments };
    },
  },
  {
    name: 'github_list_pull_requests',
    kind: 'read',
    title: 'PR 列表',
    description: '列出仓库的 Pull Request。',
    inputSchema: {
      type: 'object',
      properties: {
        ...ownerRepo,
        state: { type: 'string', enum: ['open', 'closed', 'all'], description: '状态，默认 open' },
        head: str('按 head 分支过滤，格式 user:ref-name'),
        base: str('按 base 分支过滤'),
        per_page: int('每页条数，1-100', 1),
        page: int('页码，从 1 开始', 1),
      },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
    run: (gh, a) => gh.request('GET', `/repos/${encodeURIComponent(a.owner)}/${encodeURIComponent(a.repo)}/pulls`, {
      query: { state: a.state, head: a.head, base: a.base, per_page: a.per_page, page: a.page },
    }),
  },
  {
    name: 'github_get_pull_request',
    kind: 'read',
    title: 'PR 详情',
    description: '获取单个 Pull Request（可选附带改动文件列表）。',
    inputSchema: {
      type: 'object',
      properties: {
        ...ownerRepo,
        pull_number: int('PR 编号', 1),
        include_files: { type: 'boolean', description: '是否附带文件列表' },
      },
      required: ['owner', 'repo', 'pull_number'],
      additionalProperties: false,
    },
    run: async (gh, a) => {
      const base = `/repos/${encodeURIComponent(a.owner)}/${encodeURIComponent(a.repo)}/pulls/${a.pull_number}`;
      const pr = await gh.request('GET', base);
      if (!a.include_files) return pr;
      const files = await gh.request('GET', `${base}/files`, { query: { per_page: 100 } });
      return { pull: pr, files };
    },
  },
  {
    name: 'github_search_code',
    kind: 'read',
    title: '搜索代码',
    description: 'GitHub 代码搜索（q 支持 GitHub 搜索语法，如 "repo:owner/name keyword"）。',
    inputSchema: {
      type: 'object',
      properties: { q: str('GitHub 搜索查询'), per_page: int('每页条数，1-100', 1), page: int('页码', 1) },
      required: ['q'],
      additionalProperties: false,
    },
    run: (gh, a) => gh.request('GET', '/search/code', { query: { q: requireString(a, 'q'), per_page: a.per_page, page: a.page } }),
  },
  {
    name: 'github_search_repositories',
    kind: 'read',
    title: '搜索仓库',
    description: 'GitHub 仓库搜索（q 支持 GitHub 搜索语法）。',
    inputSchema: {
      type: 'object',
      properties: { q: str('GitHub 搜索查询'), per_page: int('每页条数，1-100', 1), page: int('页码', 1) },
      required: ['q'],
      additionalProperties: false,
    },
    run: (gh, a) => gh.request('GET', '/search/repositories', { query: { q: requireString(a, 'q'), per_page: a.per_page, page: a.page } }),
  },
  {
    name: 'github_search_issues',
    kind: 'read',
    title: '搜索 issue/PR',
    description: 'GitHub issue/PR 搜索（q 支持 GitHub 搜索语法）。',
    inputSchema: {
      type: 'object',
      properties: { q: str('GitHub 搜索查询'), per_page: int('每页条数，1-100', 1), page: int('页码', 1) },
      required: ['q'],
      additionalProperties: false,
    },
    run: (gh, a) => gh.request('GET', '/search/issues', { query: { q: requireString(a, 'q'), per_page: a.per_page, page: a.page } }),
  },
  {
    name: 'github_get_file',
    kind: 'read',
    title: '读取文件',
    description: '读取仓库文件内容（自动 base64 解码为 UTF-8 文本）；目录路径返回条目清单。',
    inputSchema: {
      type: 'object',
      properties: {
        ...ownerRepo,
        path: str('仓库内路径，如 src/index.mjs'),
        ref: str('可选：分支名、标签或提交 SHA'),
      },
      required: ['owner', 'repo', 'path'],
      additionalProperties: false,
    },
    run: async (gh, a) => {
      const endpoint = `/repos/${encodeURIComponent(a.owner)}/${encodeURIComponent(a.repo)}/contents/${encPath(a.path)}`;
      const data = await gh.request('GET', endpoint, { query: { ref: a.ref } });
      if (Array.isArray(data)) {
        return data.map((item) => ({ name: item.name, path: item.path, type: item.type, size: item.size, sha: item.sha }));
      }
      if (data && typeof data === 'object') {
        const out = { name: data.name, path: data.path, sha: data.sha, size: data.size, download_url: data.download_url };
        if (typeof data.content === 'string') {
          out.encoding = data.encoding === 'base64' ? 'utf8' : (data.encoding ?? 'utf8');
          out.content = data.encoding === 'base64' ? Buffer.from(data.content, 'base64').toString('utf8') : data.content;
        }
        return out;
      }
      return data;
    },
  },
  {
    name: 'github_list_commits',
    kind: 'read',
    title: '提交列表',
    description: '列出仓库提交记录。',
    inputSchema: {
      type: 'object',
      properties: {
        ...ownerRepo,
        sha: str('分支名、标签或提交 SHA'),
        path: str('只列改动了该路径的提交'),
        per_page: int('每页条数，1-100', 1),
        page: int('页码', 1),
      },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
    run: (gh, a) => gh.request('GET', `/repos/${encodeURIComponent(a.owner)}/${encodeURIComponent(a.repo)}/commits`, {
      query: { sha: a.sha, path: a.path, per_page: a.per_page, page: a.page },
    }),
  },
  {
    name: 'github_list_branches',
    kind: 'read',
    title: '分支列表',
    description: '列出仓库分支。',
    inputSchema: {
      type: 'object',
      properties: { ...ownerRepo, per_page: int('每页条数，1-100', 1), page: int('页码', 1) },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
    run: (gh, a) => gh.request('GET', `/repos/${encodeURIComponent(a.owner)}/${encodeURIComponent(a.repo)}/branches`, {
      query: { per_page: a.per_page, page: a.page },
    }),
  },

  // ---------- 写 ----------
  {
    name: 'github_create_issue',
    kind: 'write',
    title: '创建 Issue',
    description: '在仓库里新建 issue。',
    inputSchema: {
      type: 'object',
      properties: {
        ...ownerRepo,
        title: str('issue 标题'),
        body: str('issue 正文（可选）'),
        labels: { type: 'array', items: { type: 'string' }, description: '标签名数组' },
        assignees: { type: 'array', items: { type: 'string' }, description: '负责人登录名数组' },
      },
      required: ['owner', 'repo', 'title'],
      additionalProperties: false,
    },
    run: (gh, a) => gh.request('POST', `/repos/${encodeURIComponent(a.owner)}/${encodeURIComponent(a.repo)}/issues`, {
      body: { title: requireString(a, 'title'), ...(a.body !== undefined ? { body: a.body } : {}), ...(a.labels ? { labels: a.labels } : {}), ...(a.assignees ? { assignees: a.assignees } : {}) },
    }),
  },
  {
    name: 'github_add_issue_comment',
    kind: 'write',
    title: '评论 Issue/PR',
    description: '给 issue 或 PR 添加评论。',
    inputSchema: {
      type: 'object',
      properties: { ...ownerRepo, issue_number: int('issue 或 PR 编号', 1), body: str('评论正文') },
      required: ['owner', 'repo', 'issue_number', 'body'],
      additionalProperties: false,
    },
    run: (gh, a) => gh.request('POST', `/repos/${encodeURIComponent(a.owner)}/${encodeURIComponent(a.repo)}/issues/${requirePositiveInt(a, 'issue_number')}/comments`, {
      body: { body: requireString(a, 'body') },
    }),
  },
  {
    name: 'github_create_pull_request',
    kind: 'write',
    title: '创建 PR',
    description: '创建 Pull Request（head 分支需已存在于仓库或同所有者 fork）。',
    inputSchema: {
      type: 'object',
      properties: {
        ...ownerRepo,
        title: str('PR 标题'),
        head: str('源分支名'),
        base: str('目标分支名'),
        body: str('PR 正文（可选）'),
        draft: { type: 'boolean', description: '是否草稿 PR' },
      },
      required: ['owner', 'repo', 'title', 'head', 'base'],
      additionalProperties: false,
    },
    run: (gh, a) => gh.request('POST', `/repos/${encodeURIComponent(a.owner)}/${encodeURIComponent(a.repo)}/pulls`, {
      body: {
        title: requireString(a, 'title'),
        head: requireString(a, 'head'),
        base: requireString(a, 'base'),
        ...(a.body !== undefined ? { body: a.body } : {}),
        ...(a.draft !== undefined ? { draft: a.draft } : {}),
      },
    }),
  },
  {
    name: 'github_create_branch',
    kind: 'write',
    title: '创建分支',
    description: '从已有分支（默认仓库默认分支）创建新分支。',
    inputSchema: {
      type: 'object',
      properties: {
        ...ownerRepo,
        branch: str('新分支名'),
        from: str('可选：来源分支名；省略则用默认分支'),
      },
      required: ['owner', 'repo', 'branch'],
      additionalProperties: false,
    },
    run: async (gh, a) => {
      const owner = encodeURIComponent(a.owner);
      const repo = encodeURIComponent(a.repo);
      const branch = requireString(a, 'branch');
      let from = a.from;
      if (!from) {
        const info = await gh.request('GET', `/repos/${owner}/${repo}`);
        from = info.default_branch;
      }
      const ref = await gh.request('GET', `/repos/${owner}/${repo}/git/ref/heads/${encPath(from)}`);
      const sha = ref?.object?.sha;
      if (!sha) throw new GitHubError(`未找到来源分支 ${from} 的提交 SHA`, { code: 'GITHUB_REF_NOT_FOUND' });
      return gh.request('POST', `/repos/${owner}/${repo}/git/refs`, { body: { ref: `refs/heads/${branch}`, sha } });
    },
  },
  {
    name: 'github_put_file',
    kind: 'write',
    title: '写入/更新文件',
    description: '创建或更新仓库文件（提交到指定分支）。content 默认按 UTF-8 文本处理；encoding=base64 时原样提交 base64。更新已有文件时会自动读取当前 sha（也可显式传 sha）。',
    inputSchema: {
      type: 'object',
      properties: {
        ...ownerRepo,
        path: str('仓库内路径'),
        message: str('提交信息'),
        content: str('文件内容（encoding=base64 时为 base64 字符串）'),
        encoding: { type: 'string', enum: ['utf8', 'base64'], description: '内容编码，默认 utf8' },
        sha: str('可选：更新已有文件时对应 blob 的 sha'),
        branch: str('可选：目标分支名'),
      },
      required: ['owner', 'repo', 'path', 'message', 'content'],
      additionalProperties: false,
    },
    run: async (gh, a) => {
      const owner = encodeURIComponent(a.owner);
      const repo = encodeURIComponent(a.repo);
      const pathSeg = encPath(requireString(a, 'path'));
      const message = requireString(a, 'message');
      const content = requireString(a, 'content');
      const encoding = a.encoding === 'base64' ? 'base64' : 'utf8';
      const encoded = encoding === 'base64' ? content : Buffer.from(content, 'utf8').toString('base64');
      let sha = a.sha;
      if (!sha) {
        try {
          const existing = await gh.request('GET', `/repos/${owner}/${repo}/contents/${pathSeg}`, { query: a.branch ? { ref: a.branch } : null });
          if (existing && !Array.isArray(existing) && existing.sha) sha = existing.sha;
        } catch (cause) {
          if (cause?.status !== 404) throw cause;
        }
      }
      const result = await gh.request('PUT', `/repos/${owner}/${repo}/contents/${pathSeg}`, {
        body: { message, content: encoded, ...(sha ? { sha } : {}), ...(a.branch ? { branch: a.branch } : {}) },
      });
      return {
        path: result?.content?.path ?? a.path,
        sha: result?.content?.sha ?? null,
        commit: result?.commit ? { sha: result.commit.sha, message: result.commit.message, html_url: result.commit.html_url } : null,
      };
    },
  },
].map((def) => ({
  name: def.name,
  title: def.title,
  description: `${def.description}${def.kind === 'write' ? '（写操作）' : ''}`,
  inputSchema: def.inputSchema,
  kind: def.kind,
  run: def.run,
}));

export function isReadOnly(env = process.env) {
  return env.GITHUB_MCP_READONLY === '1' || String(env.GITHUB_MCP_READONLY).toLowerCase() === 'true';
}

/** 给 MCP tools/list 用的工具清单（不含 run 与 kind）。 */
export function listTools({ readonly = isReadOnly() } = {}) {
  return TOOL_DEFS
    .filter((def) => !readonly || def.kind === 'read')
    .map((def) => ({ name: def.name, title: def.title, description: def.description, inputSchema: def.inputSchema }));
}

/** 调用一个工具；错误统一转成可读文本（脱敏）。 */
export async function callTool(gh, name, args = {}, { readonly = isReadOnly() } = {}) {
  const def = TOOL_DEFS.find((item) => item.name === name);
  if (!def) throw new GitHubError(`UNKNOWN_TOOL: ${name}`, { code: 'UNKNOWN_TOOL' });
  if (readonly && def.kind === 'write') {
    throw new GitHubError(`GITHUB_READONLY: ${name} 是写操作，当前 GITHUB_MCP_READONLY 已开启`, { code: 'GITHUB_READONLY' });
  }
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new GitHubError('INVALID_ARGUMENT: arguments 必须是对象', { code: 'INVALID_ARGUMENT' });
  }
  const required = def.inputSchema.required ?? [];
  for (const key of required) {
    if (args[key] === undefined || args[key] === null) throw new GitHubError(`INVALID_ARGUMENT: 缺少必填参数 ${key}`, { code: 'INVALID_ARGUMENT' });
  }
  try {
    return await def.run(gh, args);
  } catch (cause) {
    if (cause instanceof GitHubError) throw cause;
    throw new GitHubError(redactSecrets(cause?.message ?? String(cause)), { code: cause?.code ?? 'GITHUB_ERROR' });
  }
}
