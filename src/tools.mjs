// GitHub 工具定义与处理：读工具默认全开；写工具默认不注册（默认只读）。
// 参数校验（Schema + 语义/路径/ref 校验）、输出规范化、分页与写入结果状态都在本层完成。
import {
  GitHubError,
  buildPagination,
  getPage,
  redactSecrets,
} from './github.mjs';

// --------------------------------------------------------------------------- schema helpers

const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const nonEmptyStr = (description, extra = {}) => str(description, { minLength: 1, ...extra });
const int = (description, { minimum = 1, maximum, default: defaultValue } = {}) => {
  const s = { type: 'integer', minimum, description };
  if (maximum !== undefined) s.maximum = maximum;
  if (defaultValue !== undefined) s.default = defaultValue;
  return s;
};
const bool = (description) => ({ type: 'boolean', description });
const strArray = (description) => ({ type: 'array', description, items: { type: 'string', minLength: 1 } });
const obj = (properties, required = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}) });
const listOutputSchema = obj({
  items: { type: 'array' },
  pagination: {
    type: 'object',
    properties: {
      page: { type: 'integer' },
      per_page: { type: 'integer' },
      has_next: { type: 'boolean' },
      next_page: { type: ['integer', 'null'] },
      complete: { type: 'boolean' },
      total_count: { type: 'integer' },
    },
    required: ['page', 'per_page', 'has_next', 'next_page', 'complete'],
  },
}, ['items', 'pagination']);
const pageSchema = int('页码，从 1 开始', { minimum: 1, default: 1 });
const perPageSchema = (desc = '每页条数，1-100', defaultValue = 30) => int(desc, { minimum: 1, maximum: 100, default: defaultValue });
const ownerRepo = {
  owner: nonEmptyStr('仓库所有者（用户或组织名）'),
  repo: nonEmptyStr('仓库名（不含 owner）'),
};
const branchProtectionSchema = obj({
  branch: str('分支名'),
  protected: bool('是否受保护'),
  required_status_checks: { type: ['object', 'null'] },
  enforce_admins: { type: ['object', 'null'] },
  required_pull_request_reviews: { type: ['object', 'null'] },
  restrictions: { type: ['object', 'null'] },
  required_linear_history: { type: ['object', 'null'] },
  allow_force_pushes: { type: ['object', 'null'] },
  allow_deletions: { type: ['object', 'null'] },
  required_conversation_resolution: { type: ['object', 'null'] },
  lock_branch: { type: ['object', 'null'] },
  block_creations: { type: ['object', 'null'] },
  required_signatures: { type: ['object', 'null'] },
  required_deployments: { type: ['object', 'null'] },
}, ['branch', 'protected']);
const blobOutputSchema = obj({
  type: str('对象类型（blob）'),
  sha: str('Blob SHA'),
  size: int('字节数', { minimum: 0 }),
  encoding: { type: 'string', enum: ['utf8', 'base64'] },
  content: str('UTF-8 文本内容（encoding=utf8）'),
  content_base64: str('二进制安全的 Base64 内容（encoding=base64）'),
  is_binary: bool('是否按二进制处理'),
  source: str('数据来源：git_blob'),
}, ['type', 'sha', 'size', 'encoding']);
const fileOutputSchema = obj({
  type: str('file / dir / symlink / submodule'),
  path: str('仓库内路径'),
  name: { type: ['string', 'null'] },
  sha: { type: ['string', 'null'] },
  size: { type: ['integer', 'null'] },
  ref: { type: ['string', 'null'] },
  encoding: { type: 'string', enum: ['utf8', 'base64'] },
  content: str('UTF-8 文本内容（encoding=utf8）'),
  content_base64: str('二进制安全的 Base64 内容（encoding=base64）'),
  is_binary: bool('是否按二进制处理'),
  entries: { type: 'array' },
  complete: bool('目录清单是否完整'),
  source: str('数据来源：contents / raw'),
}, ['type', 'path']);

// GitHub REST API 2026-03-10 三种仓库列表接口的 type 允许值（互不相同）
const AUTH_USER_REPO_TYPES = Object.freeze(['all', 'owner', 'public', 'private', 'member']);
const USER_REPO_TYPES = Object.freeze(['all', 'owner', 'member']);
const ORG_REPO_TYPES = Object.freeze(['all', 'public', 'private', 'forks', 'sources', 'member']);
const OWNER_TYPE_VALUES = Object.freeze(['auto', 'user', 'organization']);
const ALL_REPO_TYPE_VALUES = Object.freeze([...new Set([...AUTH_USER_REPO_TYPES, ...ORG_REPO_TYPES])]);

const readAnnotations = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
});
const writeAnnotations = (destructive = false) => Object.freeze({
  readOnlyHint: false,
  destructiveHint: destructive,
  idempotentHint: false,
  openWorldHint: true,
});

// --------------------------------------------------------------------------- runtime validation

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function invalidArg(message) {
  return new GitHubError(`INVALID_ARGUMENT: ${message}`, { code: 'INVALID_ARGUMENT' });
}

function validateSchemaValue(value, schema, at, errors) {
  if (!schema) return;
  if (schema.type === 'object') {
    if (!isPlainObject(value)) { errors.push(`${at} 必须是对象`); return; }
    const props = schema.properties || {};
    for (const key of schema.required || []) {
      if (value[key] === undefined) errors.push(`缺少必填参数 ${at === 'arguments' ? key : `${at}.${key}`}`);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!(key in props)) errors.push(`不支持的参数 ${at === 'arguments' ? key : `${at}.${key}`}`);
      }
    }
    for (const [key, val] of Object.entries(value)) {
      if (!(key in props) || val === undefined) continue;
      validateSchemaValue(val, props[key], at === 'arguments' ? key : `${at}.${key}`, errors);
    }
    return;
  }
  if (schema.type === 'array') {
    if (!Array.isArray(value)) { errors.push(`${at} 必须是数组`); return; }
    if (schema.items) value.forEach((item, i) => validateSchemaValue(item, schema.items, `${at}[${i}]`, errors));
    return;
  }
  if (schema.type === 'string') {
    if (typeof value !== 'string') { errors.push(`${at} 必须是字符串`); return; }
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${at} 长度不能小于 ${schema.minLength}`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`${at} 长度不能大于 ${schema.maxLength}`);
    if (schema.pattern && !(new RegExp(schema.pattern).test(value))) errors.push(`${at} 格式不合法`);
    if (schema.enum && !schema.enum.includes(value)) errors.push(`${at} 必须是 ${schema.enum.join(' / ')} 之一`);
    return;
  }
  if (schema.type === 'integer') {
    if (typeof value !== 'number' || !Number.isInteger(value)) { errors.push(`${at} 必须是整数`); return; }
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${at} 不能小于 ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${at} 不能大于 ${schema.maximum}`);
    if (schema.enum && !schema.enum.includes(value)) errors.push(`${at} 必须是 ${schema.enum.join(' / ')} 之一`);
    return;
  }
  if (schema.type === 'boolean') {
    if (typeof value !== 'boolean') errors.push(`${at} 必须是布尔值`);
    return;
  }
  if (schema.type === 'null') {
    if (value !== null) errors.push(`${at} 必须是 null`);
    return;
  }
  if (Array.isArray(schema.type)) {
    const matches = schema.type.some((type) => {
      const temp = [];
      validateSchemaValue(value, { ...schema, type }, at, temp);
      return temp.length === 0;
    });
    if (!matches) errors.push(`${at} 类型不合法（允许：${schema.type.join(' / ')}）`);
    return;
  }
}

export function validateArguments(def, args) {
  if (!isPlainObject(args)) throw invalidArg('arguments 必须是对象');
  const errors = [];
  validateSchemaValue(args, def.inputSchema, 'arguments', errors);
  if (errors.length) throw invalidArg(errors[0]);
}

// --------------------------------------------------------------------------- semantic validators

const CONTROL_RE = /[\u0000-\u001F\u007F]/;

export function validateOwner(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 100 || !/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(value)) {
    throw invalidArg('owner 必须是 GitHub 用户或组织名');
  }
  return value;
}

export function validateRepo(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 100 || !/^[A-Za-z0-9._-]+$/.test(value) || value === '.' || value === '..') {
    throw invalidArg('repo 名称非法');
  }
  return value;
}

/** 仓库内文件路径：允许多级目录、Unicode、空格；拒绝绝对路径、空段、.、..、控制字符、反斜杠。 */
export function validateRepoPath(value, name = 'path') {
  if (typeof value !== 'string' || value.length === 0) throw invalidArg(`${name} 不能为空`);
  if (CONTROL_RE.test(value)) throw invalidArg(`${name} 不能含控制字符`);
  if (value.includes('\\')) throw invalidArg(`${name} 不能含反斜杠`);
  if (value.startsWith('/') || value.endsWith('/')) throw invalidArg(`${name} 不能是绝对路径或以 / 结尾`);
  if (/^[A-Za-z]:/.test(value)) throw invalidArg(`${name} 不能是盘符绝对路径`);
  for (const part of value.split('/')) {
    if (part === '' || part === '.' || part === '..') throw invalidArg(`${name} 含非法路径段`);
  }
  return value;
}

/** Git 分支/标签/ref 名称校验；不当作普通文件路径处理。 */
export function validateGitRef(value, name = 'ref') {
  if (typeof value !== 'string' || value.length === 0) throw invalidArg(`${name} 不能为空`);
  if (CONTROL_RE.test(value) || /\s/.test(value)) throw invalidArg(`${name} 不能含空白或控制字符`);
  if (value === '@' || value.startsWith('-')) throw invalidArg(`${name} 非法`);
  if (value.includes('..') || value.includes('@{') || value.includes('//') || value.includes('\\')) throw invalidArg(`${name} 含非法 Git ref 序列`);
  if (/[~^:?*[\]]/.test(value)) throw invalidArg(`${name} 含非法 Git ref 字符`);
  if (value.startsWith('/') || value.endsWith('/') || value.endsWith('.') || value.endsWith('.lock')) throw invalidArg(`${name} 首尾非法`);
  for (const segment of value.split('/')) {
    if (!segment || segment === '.' || segment === '..' || segment.startsWith('.') || segment.endsWith('.lock')) {
      throw invalidArg(`${name} 含非法 ref 段`);
    }
  }
  return value;
}

export function encodeRepoPath(value, name = 'path') {
  return validateRepoPath(value, name).split('/').map(encodeURIComponent).join('/');
}

export function encodeGitRefPath(value, name = 'ref') {
  return validateGitRef(value, name).split('/').map(encodeURIComponent).join('/');
}

export function validateBlobSha(value, name = 'sha') {
  if (typeof value !== 'string' || !/^[0-9a-fA-F]{40}$/.test(value)) throw invalidArg(`${name} 必须是 40 位十六进制 SHA`);
  return value;
}

export function validateCommitShaFilter(value, name = 'head_sha') {
  if (typeof value !== 'string' || !/^[0-9a-fA-F]{7,40}$/.test(value)) throw invalidArg(`${name} 必须是 7-40 位十六进制提交 SHA`);
  return value;
}

export function validateBase64Strict(value) {
  if (typeof value !== 'string') throw invalidArg('content 必须是字符串');
  if (value === '') return '';
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw invalidArg('content 不是严格的 Base64 字符串');
  }
  const buf = Buffer.from(value, 'base64');
  if (buf.toString('base64') !== value) throw invalidArg('content 不是规范的 Base64 字符串');
  return value;
}

function validateHeadFilter(value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0) throw invalidArg('head 不能为空');
  const colon = value.indexOf(':');
  if (colon >= 0) {
    const owner = value.slice(0, colon);
    const branch = value.slice(colon + 1);
    validateOwner(owner);
    validateGitRef(branch, 'head 分支');
    return value;
  }
  return validateGitRef(value, 'head');
}

function requireText(value, name) {
  if (typeof value !== 'string' || value.trim() === '') throw invalidArg(`${name} 不能为空`);
  return value;
}

function validateStringArray(value, name) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw invalidArg(`${name} 必须是字符串数组`);
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') throw invalidArg(`${name} 每项必须是非空字符串`);
  }
  return value;
}

function repoContext(a) {
  const owner = validateOwner(a.owner);
  const repo = validateRepo(a.repo);
  return { owner, repo, base: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}` };
}

// --------------------------------------------------------------------------- normalizers

function normalizeUser(u, { detail = false } = {}) {
  if (!u) return null;
  const out = {
    login: u.login ?? null,
    id: u.id ?? null,
    type: u.type ?? null,
    html_url: u.html_url ?? null,
  };
  if (detail) {
    out.name = u.name ?? null;
    out.avatar_url = u.avatar_url ?? null;
    out.email = u.email ?? null;
    out.public_repos = u.public_repos ?? null;
    out.followers = u.followers ?? null;
    out.following = u.following ?? null;
    out.created_at = u.created_at ?? null;
  }
  return out;
}

function normalizeRepo(r) {
  if (!r) return null;
  return {
    id: r.id ?? null,
    full_name: r.full_name ?? null,
    name: r.name ?? null,
    owner: normalizeUser(r.owner),
    private: Boolean(r.private),
    visibility: r.visibility ?? (r.private ? 'private' : 'public'),
    fork: Boolean(r.fork),
    archived: Boolean(r.archived),
    default_branch: r.default_branch ?? null,
    description: r.description ?? null,
    html_url: r.html_url ?? null,
    permissions: r.permissions ? {
      admin: Boolean(r.permissions.admin),
      maintain: Boolean(r.permissions.maintain),
      push: Boolean(r.permissions.push),
      triage: Boolean(r.permissions.triage),
      pull: Boolean(r.permissions.pull),
    } : null,
    has_issues: r.has_issues ?? null,
    has_wiki: r.has_wiki ?? null,
    allow_squash_merge: r.allow_squash_merge ?? null,
    allow_merge_commit: r.allow_merge_commit ?? null,
    allow_rebase_merge: r.allow_rebase_merge ?? null,
    created_at: r.created_at ?? null,
    updated_at: r.updated_at ?? null,
    pushed_at: r.pushed_at ?? null,
    size: r.size ?? null,
    stargazers_count: r.stargazers_count ?? null,
    forks_count: r.forks_count ?? null,
    open_issues_count: r.open_issues_count ?? null,
    topics: Array.isArray(r.topics) ? r.topics : [],
  };
}

function normalizeIssue(i, { includeBody = false } = {}) {
  if (!i) return null;
  const out = {
    number: i.number ?? null,
    title: i.title ?? null,
    state: i.state ?? null,
    state_reason: i.state_reason ?? null,
    user: normalizeUser(i.user),
    labels: (i.labels || []).map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean),
    assignees: (i.assignees || []).map((u) => u?.login).filter(Boolean),
    comments: i.comments ?? null,
    created_at: i.created_at ?? null,
    updated_at: i.updated_at ?? null,
    closed_at: i.closed_at ?? null,
    html_url: i.html_url ?? null,
    is_pull_request: Boolean(i.pull_request),
  };
  if (includeBody) out.body = i.body ?? null;
  return out;
}

function normalizeComment(c) {
  if (!c) return null;
  return {
    id: c.id ?? null,
    user: normalizeUser(c.user),
    body: c.body ?? null,
    author_association: c.author_association ?? null,
    created_at: c.created_at ?? null,
    updated_at: c.updated_at ?? null,
    html_url: c.html_url ?? null,
  };
}

function normalizePullRequest(p, { includeBody = false } = {}) {
  if (!p) return null;
  const out = {
    number: p.number ?? null,
    title: p.title ?? null,
    state: p.state ?? null,
    draft: Boolean(p.draft),
    merged: Boolean(p.merged),
    merged_at: p.merged_at ?? null,
    user: normalizeUser(p.user),
    head: { ref: p.head?.ref ?? null, sha: p.head?.sha ?? null, label: p.head?.label ?? null },
    base: { ref: p.base?.ref ?? null, sha: p.base?.sha ?? null, label: p.base?.label ?? null },
    html_url: p.html_url ?? null,
    created_at: p.created_at ?? null,
    updated_at: p.updated_at ?? null,
    closed_at: p.closed_at ?? null,
    // 2026-03-10 API 版本已移除 merge_commit_sha 字段
    commits: p.commits ?? null,
    additions: p.additions ?? null,
    deletions: p.deletions ?? null,
    changed_files: p.changed_files ?? null,
    comments: p.comments ?? null,
    review_comments: p.review_comments ?? null,
    mergeable: p.mergeable ?? null,
    mergeable_state: p.mergeable_state ?? null,
  };
  if (includeBody) out.body = p.body ?? null;
  return out;
}

function normalizeCommitFile(f) {
  if (!f) return null;
  return {
    filename: f.filename ?? null,
    previous_filename: f.previous_filename ?? null,
    status: f.status ?? null,
    additions: f.additions ?? null,
    deletions: f.deletions ?? null,
    changes: f.changes ?? null,
    sha: f.sha ?? null,
    patch: f.patch ?? null,
  };
}

function normalizeCommit(c, { includeFiles = false } = {}) {
  if (!c) return null;
  const commit = c.commit || {};
  const out = {
    sha: c.sha ?? null,
    html_url: c.html_url ?? null,
    message: commit.message ?? null,
    author: {
      name: commit.author?.name ?? null,
      email: commit.author?.email ?? null,
      date: commit.author?.date ?? null,
      login: c.author?.login ?? null,
      html_url: c.author?.html_url ?? null,
    },
    committer: {
      name: commit.committer?.name ?? null,
      email: commit.committer?.email ?? null,
      date: commit.committer?.date ?? null,
      login: c.committer?.login ?? null,
    },
    parents: (c.parents || []).map((p) => (typeof p === 'string' ? p : p?.sha)).filter(Boolean),
    verification: commit.verification ? {
      verified: Boolean(commit.verification.verified),
      reason: commit.verification.reason ?? null,
    } : null,
  };
  if (includeFiles) {
    if (Array.isArray(c.files)) out.files = c.files.map(normalizeCommitFile);
    if (c.stats) {
      out.stats = {
        additions: c.stats.additions ?? null,
        deletions: c.stats.deletions ?? null,
        total: c.stats.total ?? null,
      };
    }
  }
  return out;
}

function normalizeBranch(b) {
  if (!b) return null;
  return {
    name: b.name ?? null,
    protected: Boolean(b.protected),
    commit: { sha: b.commit?.sha ?? null },
  };
}

function normalizeReview(r) {
  if (!r) return null;
  return {
    id: r.id ?? null,
    user: normalizeUser(r.user),
    state: r.state ?? null,
    body: r.body ?? null,
    submitted_at: r.submitted_at ?? null,
    commit_id: r.commit_id ?? null,
    html_url: r.html_url ?? null,
  };
}

function normalizeReviewComment(c) {
  if (!c) return null;
  return {
    id: c.id ?? null,
    pull_request_review_id: c.pull_request_review_id ?? null,
    user: normalizeUser(c.user),
    body: c.body ?? null,
    path: c.path ?? null,
    line: c.line ?? null,
    original_line: c.original_line ?? null,
    side: c.side ?? null,
    start_line: c.start_line ?? null,
    start_side: c.start_side ?? null,
    commit_id: c.commit_id ?? null,
    created_at: c.created_at ?? null,
    updated_at: c.updated_at ?? null,
    html_url: c.html_url ?? null,
    in_reply_to_id: c.in_reply_to_id ?? null,
  };
}

function normalizePullFile(f) {
  if (!f) return null;
  return {
    filename: f.filename ?? null,
    previous_filename: f.previous_filename ?? null,
    status: f.status ?? null,
    additions: f.additions ?? null,
    deletions: f.deletions ?? null,
    changes: f.changes ?? null,
    sha: f.sha ?? null,
    patch: f.patch ?? null,
  };
}

function normalizeTreeEntry(e) {
  if (!e) return null;
  return {
    path: e.path ?? null,
    mode: e.mode ?? null,
    type: e.type ?? null,
    sha: e.sha ?? null,
    size: e.size ?? null,
  };
}

function normalizeTeam(t) {
  if (!t) return null;
  return { id: t.id ?? null, name: t.name ?? null, slug: t.slug ?? null, html_url: t.html_url ?? null };
}

function normalizeWorkflowRun(r) {
  if (!r) return null;
  return {
    id: r.id ?? null,
    name: r.name ?? null,
    workflow_id: r.workflow_id ?? null,
    run_number: r.run_number ?? null,
    run_attempt: r.run_attempt ?? null,
    display_title: r.display_title ?? null,
    event: r.event ?? null,
    status: r.status ?? null,
    conclusion: r.conclusion ?? null,
    head_branch: r.head_branch ?? null,
    head_sha: r.head_sha ?? null,
    actor: normalizeUser(r.actor),
    created_at: r.created_at ?? null,
    run_started_at: r.run_started_at ?? null,
    updated_at: r.updated_at ?? null,
    html_url: r.html_url ?? null,
    jobs_url: r.jobs_url ?? null,
    logs_url: r.logs_url ?? null,
    artifacts_url: r.artifacts_url ?? null,
  };
}

function normalizeWorkflowJob(j) {
  if (!j) return null;
  const steps = (j.steps || []).map((s) => ({
    number: s.number ?? null,
    name: s.name ?? null,
    status: s.status ?? null,
    conclusion: s.conclusion ?? null,
  }));
  const failedSteps = steps.filter((s) => s.conclusion === 'failure' || s.conclusion === 'timed_out');
  const failed = ['failure', 'timed_out', 'startup_failure', 'action_required'].includes(j.conclusion);
  return {
    id: j.id ?? null,
    run_id: j.run_id ?? null,
    run_attempt: j.run_attempt ?? null,
    name: j.name ?? null,
    status: j.status ?? null,
    conclusion: j.conclusion ?? null,
    started_at: j.started_at ?? null,
    completed_at: j.completed_at ?? null,
    html_url: j.html_url ?? null,
    runner_name: j.runner_name ?? null,
    runner_group_name: j.runner_group_name ?? null,
    failed,
    failed_steps: failedSteps,
    steps,
    logs_available: j.status === 'completed',
    logs_note: j.status === 'completed' ? '可调用 github_get_workflow_job_logs（日志可能已过期返回 410）' : 'Job 未完成',
  };
}

function normalizeArtifact(a) {
  if (!a) return null;
  return {
    id: a.id ?? null,
    name: a.name ?? null,
    size_in_bytes: a.size_in_bytes ?? null,
    expired: Boolean(a.expired),
    readable: !a.expired,
    created_at: a.created_at ?? null,
    expires_at: a.expires_at ?? null,
    updated_at: a.updated_at ?? null,
    workflow_run: a.workflow_run ? {
      id: a.workflow_run.id ?? null,
      head_branch: a.workflow_run.head_branch ?? null,
      head_sha: a.workflow_run.head_sha ?? null,
      html_url: a.workflow_run.html_url ?? null,
    } : null,
  };
}

function normalizeRulesetSummary(r) {
  if (!r) return null;
  return {
    id: r.id ?? null,
    name: r.name ?? null,
    target: r.target ?? null,
    source_type: r.source_type ?? null,
    source: r.source ?? null,
    enforcement: r.enforcement ?? null,
  };
}

function normalizeRulesetDetail(r) {
  if (!r) return null;
  return {
    ...normalizeRulesetSummary(r),
    conditions: r.conditions ?? null,
    rules: (r.rules || []).map((rule) => ({ type: rule?.type ?? null, parameters: rule?.parameters ?? null })),
    bypass_actors: (r.bypass_actors || []).map((b) => ({
      actor_id: b?.actor_id ?? null,
      actor_type: b?.actor_type ?? null,
      bypass_mode: b?.bypass_mode ?? null,
    })),
    current_user_can_bypass: r.current_user_can_bypass ?? null,
  };
}

function normalizeProtection(p) {
  const protection = p || {};
  const wrap = (name) => protection[name] ? { enabled: Boolean(protection[name].enabled) } : null;
  const st = protection.required_status_checks;
  return {
    required_status_checks: st ? {
      strict: Boolean(st.strict),
      contexts: Array.isArray(st.contexts) ? st.contexts : [],
      checks: Array.isArray(st.checks) ? st.checks.map((c) => ({ context: c.context ?? null, app_id: c.app_id ?? null })) : [],
    } : null,
    enforce_admins: wrap('enforce_admins'),
    required_pull_request_reviews: protection.required_pull_request_reviews ? {
      dismiss_stale_reviews: Boolean(protection.required_pull_request_reviews.dismiss_stale_reviews),
      require_code_owner_reviews: Boolean(protection.required_pull_request_reviews.require_code_owner_reviews),
      required_approving_review_count: protection.required_pull_request_reviews.required_approving_review_count ?? null,
      require_last_push_approval: protection.required_pull_request_reviews.require_last_push_approval ?? null,
    } : null,
    restrictions: protection.restrictions ? {
      users: (protection.restrictions.users || []).map((u) => normalizeUser(u)),
      teams: (protection.restrictions.teams || []).map((t) => normalizeTeam(t)),
      apps: (protection.restrictions.apps || []).map((app) => ({ id: app.id ?? null, slug: app.slug ?? null })),
    } : null,
    required_linear_history: wrap('required_linear_history'),
    allow_force_pushes: wrap('allow_force_pushes'),
    allow_deletions: wrap('allow_deletions'),
    required_conversation_resolution: wrap('required_conversation_resolution'),
    lock_branch: wrap('lock_branch'),
    block_creations: wrap('block_creations'),
    required_signatures: wrap('required_signatures'),
    required_deployments: protection.required_deployments ? {
      required_deployment_environments: protection.required_deployments.required_deployment_environments || [],
    } : null,
  };
}

function renderFileContent(buf) {
  let text = null;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    text = null;
  }
  const isBinary = text === null || buf.includes(0);
  if (isBinary) {
    return {
      encoding: 'base64',
      is_binary: true,
      content_base64: buf.toString('base64'),
    };
  }
  return {
    encoding: 'utf8',
    is_binary: false,
    content: text,
  };
}

function normalizeRateLimit(data) {
  const source = data?.resources || {};
  const resources = {};
  for (const [key, value] of Object.entries(source)) {
    if (!value || typeof value !== 'object') continue;
    resources[key] = {
      limit: value.limit ?? null,
      remaining: value.remaining ?? null,
      used: value.used ?? null,
      reset: value.reset ?? null,
      reset_at: typeof value.reset === 'number' ? new Date(value.reset * 1000).toISOString() : null,
    };
  }
  return { resources, rate: resources.core ?? null };
}

// --------------------------------------------------------------------------- tool definitions

const TOOL_DEFS = [
  // ---------- 账号 / 限流 ----------
  {
    name: 'github_get_me',
    kind: 'read',
    title: '当前 GitHub 账号',
    description: '返回当前 vault 令牌对应的 GitHub 用户信息（用于确认身份与令牌有效性）。',
    inputSchema: obj({}),
    outputSchema: obj({
      login: str('登录名'),
      id: int('用户 id', { minimum: 0 }),
      name: { type: ['string', 'null'] },
      avatar_url: { type: ['string', 'null'] },
      email: { type: ['string', 'null'] },
      html_url: { type: ['string', 'null'] },
      type: { type: ['string', 'null'] },
    }, ['login']),
    annotations: readAnnotations,
    run: async (gh, _a, { signal }) => normalizeUser(await gh.request('GET', '/user', { signal }), { detail: true }),
  },
  {
    name: 'github_get_rate_limit',
    kind: 'read',
    title: 'GitHub API 配额',
    description: '返回当前令牌的 GitHub API 速率限制状态（各资源剩余额度与重置时间）。',
    inputSchema: obj({}),
    outputSchema: obj({ resources: { type: 'object' } }, ['resources']),
    annotations: readAnnotations,
    run: async (gh, _a, { signal }) => normalizeRateLimit(await gh.request('GET', '/rate_limit', { signal })),
  },

  // ---------- 仓库 / Issue / PR 列表 ----------
  {
    name: 'github_get_repo',
    kind: 'read',
    title: '仓库详情',
    description: '获取仓库元数据：默认分支、可见性、当前令牌的仓库权限（permissions）、合并策略等。',
    inputSchema: obj({ ...ownerRepo }, ['owner', 'repo']),
    outputSchema: obj({ full_name: { type: ['string', 'null'] }, default_branch: { type: ['string', 'null'] }, visibility: { type: ['string', 'null'] }, permissions: { type: ['object', 'null'] } }),
    annotations: readAnnotations,
    run: async (gh, a, { signal }) => normalizeRepo(await gh.request('GET', repoContext(a).base, { signal })),
  },
  {
    name: 'github_list_repos',
    kind: 'read',
    title: '仓库列表',
    description: '列出仓库（分页）。不传 owner：GET /user/repos，列出当前令牌可访问仓库；未传 type 时默认 affiliation=owner,collaborator,organization_member，传 type 时不再同时发送 affiliation/visibility。传 owner：按 owner_type（默认 auto 通过 GET /users/{owner} 的 type 字段识别）选择接口——用户走 GET /users/{owner}/repos（type 只允许 all/owner/member），组织走 GET /orgs/{owner}/repos（type 允许 all/public/private/forks/sources/member）；owner_type 仅在指定 owner 时可用，自动识别失败时报错，不回退用户接口。',
    inputSchema: obj({
      owner: nonEmptyStr('可选：用户或组织名；省略表示当前认证用户的仓库'),
      owner_type: {
        type: 'string',
        enum: [...OWNER_TYPE_VALUES],
        default: 'auto',
        description: '仅指定 owner 时可用：auto（默认，通过 /users/{owner} 的 type 识别）、user、organization；显式指定时不发识别请求',
      },
      type: {
        type: 'string',
        enum: [...ALL_REPO_TYPE_VALUES],
        description: '仓库类型；可用值取决于接口：当前用户接口 all/owner/public/private/member；用户接口 all/owner/member；组织接口 all/public/private/forks/sources/member',
      },
      sort: { type: 'string', enum: ['created', 'updated', 'pushed', 'full_name'], description: '排序字段（不传则使用对应 GitHub 接口的默认排序）' },
      per_page: perPageSchema(),
      page: pageSchema,
    }),
    outputSchema: listOutputSchema,
    annotations: readAnnotations,
    run: async (gh, a, { signal }) => {
      const page = a.page ?? 1;
      const perPage = a.per_page ?? 30;
      const validateEndpointType = (allowed, endpointLabel) => {
        if (a.type === undefined) return undefined;
        if (!allowed.includes(a.type)) {
          throw invalidArg(`type=${a.type} 不适用于 ${endpointLabel}（允许：${allowed.join(', ')}）`);
        }
        return a.type;
      };
      const fetchRepos = async (endpoint, query) => {
        const { data, pagination } = await getPage(gh, endpoint, {
          query, page, per_page: perPage, signal, responseType: 'json',
        });
        return { items: (Array.isArray(data) ? data : []).map(normalizeRepo), pagination };
      };

      if (a.owner === undefined) {
        if (a.owner_type !== undefined) throw invalidArg('owner_type 只能在指定 owner 时使用');
        const type = validateEndpointType(AUTH_USER_REPO_TYPES, '/user/repos');
        const query = { sort: a.sort, per_page: perPage, page };
        if (type === undefined) query.affiliation = 'owner,collaborator,organization_member';
        else query.type = type; // type 与 affiliation/visibility 互斥，指定 type 时不得再发送 affiliation
        return fetchRepos('/user/repos', query);
      }

      const owner = validateOwner(a.owner);
      const ownerType = a.owner_type ?? 'auto';
      if (!OWNER_TYPE_VALUES.includes(ownerType)) throw invalidArg('owner_type 必须是 auto / user / organization 之一');
      let resolvedType = ownerType;
      if (resolvedType === 'auto') {
        let profile;
        try {
          profile = await gh.request('GET', `/users/${encodeURIComponent(owner)}`, { signal });
        } catch (cause) {
          if (cause instanceof GitHubError && cause.status === 404) {
            throw new GitHubError(`GITHUB_OWNER_NOT_FOUND: 无法识别 owner ${owner} 的类型：GitHub 用户/组织不存在（可显式传 owner_type 跳过自动识别）`, {
              code: 'GITHUB_OWNER_NOT_FOUND', status: 404, requestId: cause.requestId,
            });
          }
          throw cause;
        }
        const githubType = typeof profile?.type === 'string' ? profile.type.toLowerCase() : '';
        if (githubType === 'user') resolvedType = 'user';
        else if (githubType === 'organization') resolvedType = 'organization';
        else {
          throw new GitHubError(
            `GITHUB_OWNER_TYPE_UNKNOWN: 无法识别 owner ${owner} 的类型（GitHub 返回 type=${profile?.type ?? '缺失'}）；请显式传 owner_type=user 或 organization`,
            { code: 'GITHUB_OWNER_TYPE_UNKNOWN', details: { owner, github_type: profile?.type ?? null } },
          );
        }
      }

      if (resolvedType === 'user') {
        const type = validateEndpointType(USER_REPO_TYPES, '/users/{username}/repos');
        return fetchRepos(`/users/${encodeURIComponent(owner)}/repos`, {
          type, sort: a.sort, per_page: perPage, page,
        });
      }
      const type = validateEndpointType(ORG_REPO_TYPES, '/orgs/{org}/repos');
      return fetchRepos(`/orgs/${encodeURIComponent(owner)}/repos`, {
        type, sort: a.sort, per_page: perPage, page,
      });
    },
  },
  {
    name: 'github_list_issues',
    kind: 'read',
    title: 'Issue 列表',
    description: '列出仓库的 issue（分页；GitHub issues 接口也会返回 PR，可用 is_pull_request 区分）。',
    inputSchema: obj({
      ...ownerRepo,
      state: { type: 'string', enum: ['open', 'closed', 'all'], description: '状态，默认 open' },
      labels: str('逗号分隔的标签过滤'),
      per_page: perPageSchema(),
      page: pageSchema,
    }, ['owner', 'repo']),
    outputSchema: listOutputSchema,
    annotations: readAnnotations,
    run: async (gh, a, { signal }) => {
      const { base } = repoContext(a);
      const page = a.page ?? 1;
      const perPage = a.per_page ?? 30;
      const { data, pagination } = await getPage(gh, `${base}/issues`, {
        query: { state: a.state ?? 'open', labels: a.labels, page, per_page: perPage },
        page, per_page: perPage, signal, responseType: 'json',
      });
      return { items: (Array.isArray(data) ? data : []).map((i) => normalizeIssue(i)), pagination };
    },
  },
  {
    name: 'github_get_issue',
    kind: 'read',
    title: 'Issue 详情',
    description: '获取单个 issue；include_comments=true 时附带一页评论（默认每页 100 条，返回分页信息；超过一页需按 comments_page 继续读取，不声称一次返回全部评论）。',
    inputSchema: obj({
      ...ownerRepo,
      issue_number: int('issue 编号', { minimum: 1 }),
      include_comments: bool('是否附带评论列表'),
      comments_page: int('评论页码，从 1 开始', { minimum: 1, default: 1 }),
      comments_per_page: perPageSchema('评论每页条数，1-100', 100),
    }, ['owner', 'repo', 'issue_number']),
    outputSchema: obj({
      issue: { type: 'object' },
      comments: obj({ items: { type: 'array' }, pagination: obj({}, []) }),
    }, ['issue']),
    annotations: readAnnotations,
    run: async (gh, a, { signal }) => {
      const { base } = repoContext(a);
      const issueBase = `${base}/issues/${a.issue_number}`;
      const issue = await gh.request('GET', issueBase, { signal });
      const result = { issue: normalizeIssue(issue, { includeBody: true }) };
      if (a.include_comments) {
        const page = a.comments_page ?? 1;
        const perPage = a.comments_per_page ?? 100;
        const { data, pagination } = await getPage(gh, `${issueBase}/comments`, {
          page, per_page: perPage, signal, responseType: 'json',
        });
        result.comments = { items: (Array.isArray(data) ? data : []).map(normalizeComment), pagination };
      }
      return result;
    },
  },
  {
    name: 'github_list_pull_requests',
    kind: 'read',
    title: 'PR 列表',
    description: '列出仓库的 Pull Request（分页）。',
    inputSchema: obj({
      ...ownerRepo,
      state: { type: 'string', enum: ['open', 'closed', 'all'], description: '状态，默认 open' },
      head: str('按 head 过滤，格式 user:ref-name 或分支名'),
      base: str('按 base 分支过滤'),
      per_page: perPageSchema(),
      page: pageSchema,
    }, ['owner', 'repo']),
    outputSchema: listOutputSchema,
    annotations: readAnnotations,
    run: async (gh, a, { signal }) => {
      const { base: repoBase } = repoContext(a);
      const page = a.page ?? 1;
      const perPage = a.per_page ?? 30;
      const { data, pagination } = await getPage(gh, `${repoBase}/pulls`, {
        query: { state: a.state ?? 'open', head: validateHeadFilter(a.head), base: a.base !== undefined ? validateGitRef(a.base, 'base') : undefined, page, per_page: perPage },
        page, per_page: perPage, signal, responseType: 'json',
      });
      return { items: (Array.isArray(data) ? data : []).map((p) => normalizePullRequest(p)), pagination };
    },
  },
  {
    name: 'github_get_pull_request',
    kind: 'read',
    title: 'PR 详情',
    description: '获取单个 Pull Request；include_files=true 时附带一页改动文件（默认每页 100 条，返回 files_pagination；超过一页需按 files_page 继续读取）。',
    inputSchema: obj({
      ...ownerRepo,
      pull_number: int('PR 编号', { minimum: 1 }),
      include_files: bool('是否附带改动文件列表'),
      files_page: int('改动文件页码，从 1 开始', { minimum: 1, default: 1 }),
      files_per_page: perPageSchema('改动文件每页条数，1-100', 100),
    }, ['owner', 'repo', 'pull_number']),
    outputSchema: obj({
      pull: { type: 'object' },
      files: { type: 'array' },
      files_pagination: obj({}, []),
    }, ['pull']),
    annotations: readAnnotations,
    run: async (gh, a, { signal }) => {
      const { base } = repoContext(a);
      const prBase = `${base}/pulls/${a.pull_number}`;
      const pr = await gh.request('GET', prBase, { signal });
      const result = { pull: normalizePullRequest(pr, { includeBody: true }) };
      if (a.include_files) {
        const page = a.files_page ?? 1;
        const perPage = a.files_per_page ?? 100;
        const { data, pagination } = await getPage(gh, `${prBase}/files`, {
          page, per_page: perPage, signal, responseType: 'json',
        });
        result.files = (Array.isArray(data) ? data : []).map(normalizePullFile);
        result.files_pagination = pagination;
      }
      return result;
    },
  },

  // ---------- 搜索 ----------
  {
    name: 'github_search_code',
    kind: 'read',
    title: '搜索代码',
    description: 'GitHub 代码搜索（q 支持 GitHub 搜索语法，如 "repo:owner/name keyword"），分页返回结构化结果。',
    inputSchema: obj({
      q: nonEmptyStr('GitHub 搜索查询'),
      per_page: perPageSchema(),
      page: pageSchema,
    }, ['q']),
    outputSchema: obj({ total_count: int('总数', { minimum: 0 }), incomplete_results: bool('结果是否不完整'), items: { type: 'array' }, pagination: obj({}, []) }, ['items', 'pagination']),
    annotations: readAnnotations,
    run: async (gh, a, { signal }) => {
      const page = a.page ?? 1;
      const perPage = a.per_page ?? 30;
      const { data, meta } = await gh.request('GET', '/search/code', {
        query: { q: requireText(a.q, 'q'), per_page: perPage, page },
        signal, returnMeta: true, responseType: 'json',
      });
      const items = (data?.items || []).map((item) => ({
        name: item.name ?? null,
        path: item.path ?? null,
        sha: item.sha ?? null,
        html_url: item.html_url ?? null,
        repository: item.repository ? { full_name: item.repository.full_name ?? null, html_url: item.repository.html_url ?? null } : null,
      }));
      return {
        total_count: data?.total_count ?? null,
        incomplete_results: Boolean(data?.incomplete_results),
        items,
        pagination: buildPagination(meta, { page, perPage }),
      };
    },
  },
  {
    name: 'github_search_repositories',
    kind: 'read',
    title: '搜索仓库',
    description: 'GitHub 仓库搜索（q 支持 GitHub 搜索语法），分页返回结构化仓库摘要。',
    inputSchema: obj({
      q: nonEmptyStr('GitHub 搜索查询'),
      per_page: perPageSchema(),
      page: pageSchema,
    }, ['q']),
    outputSchema: obj({ total_count: int('总数', { minimum: 0 }), incomplete_results: bool('结果是否不完整'), items: { type: 'array' }, pagination: obj({}, []) }, ['items', 'pagination']),
    annotations: readAnnotations,
    run: async (gh, a, { signal }) => {
      const page = a.page ?? 1;
      const perPage = a.per_page ?? 30;
      const { data, meta } = await gh.request('GET', '/search/repositories', {
        query: { q: requireText(a.q, 'q'), per_page: perPage, page },
        signal, returnMeta: true, responseType: 'json',
      });
      return {
        total_count: data?.total_count ?? null,
        incomplete_results: Boolean(data?.incomplete_results),
        items: (data?.items || []).map(normalizeRepo),
        pagination: buildPagination(meta, { page, perPage }),
      };
    },
  },
  {
    name: 'github_search_issues',
    kind: 'read',
    title: '搜索 issue/PR',
    description: 'GitHub issue/PR 搜索（q 支持 GitHub 搜索语法），分页返回结构化结果。',
    inputSchema: obj({
      q: nonEmptyStr('GitHub 搜索查询'),
      per_page: perPageSchema(),
      page: pageSchema,
    }, ['q']),
    outputSchema: obj({ total_count: int('总数', { minimum: 0 }), incomplete_results: bool('结果是否不完整'), items: { type: 'array' }, pagination: obj({}, []) }, ['items', 'pagination']),
    annotations: readAnnotations,
    run: async (gh, a, { signal }) => {
      const page = a.page ?? 1;
      const perPage = a.per_page ?? 30;
      const { data, meta } = await gh.request('GET', '/search/issues', {
        query: { q: requireText(a.q, 'q'), per_page: perPage, page },
        signal, returnMeta: true, responseType: 'json',
      });
      const items = (data?.items || []).map((item) => {
        let repositoryFullName = null;
        if (item.repository_url) {
          const m = /\/repos\/([^/]+)\/([^/]+)$/.exec(item.repository_url);
          if (m) repositoryFullName = `${m[1]}/${m[2]}`;
        }
        return { ...normalizeIssue(item), repository_full_name: repositoryFullName };
      });
      return {
        total_count: data?.total_count ?? null,
        incomplete_results: Boolean(data?.incomplete_results),
        items,
        pagination: buildPagination(meta, { page, perPage }),
      };
    },
  },

  // ---------- 文件 / Git ----------
  {
    name: 'github_get_file',
    kind: 'read',
    title: '读取文件/目录',
    description: '读取仓库文件或目录。路径逐段校验（拒绝 .、..、绝对路径、控制字符）；文件返回 sha/size/ref 与 utf8 文本或二进制 base64；≤1MB 走 Contents，>1MB≤100MB 走 raw 媒体类型（>100MB 报错）；目录返回 entries + complete 标记（Contents API 单目录最多 1000 项，完整仓库树请用 github_get_git_tree）。download_url 是临时链接，文件标识请用 path/sha/ref。',
    inputSchema: obj({
      ...ownerRepo,
      path: nonEmptyStr('仓库内路径，如 src/index.mjs'),
      ref: str('可选：分支名、标签或提交 SHA'),
    }, ['owner', 'repo', 'path']),
    outputSchema: fileOutputSchema,
    annotations: readAnnotations,
    run: async (gh, a, { signal }) => {
      const { base } = repoContext(a);
      const relPath = validateRepoPath(a.path, 'path');
      const ref = a.ref !== undefined ? validateGitRef(a.ref, 'ref') : undefined;
      const endpoint = `${base}/contents/${encodeRepoPath(relPath, 'path')}`;
      const query = ref ? { ref } : null;
      const { data } = await gh.request('GET', endpoint, { query, signal, returnMeta: true });
      if (Array.isArray(data)) {
        const entries = data.map((item) => ({
          name: item.name ?? null,
          path: item.path ?? null,
          type: item.type ?? null,
          size: item.size ?? null,
          sha: item.sha ?? null,
        }));
        const maybeTruncated = entries.length >= 1000;
        return {
          type: 'dir',
          path: relPath,
          ref: ref ?? null,
          entries,
          entry_count: entries.length,
          complete: !maybeTruncated,
          truncated_possible: maybeTruncated,
          source: 'contents',
          ...(maybeTruncated ? { note: 'Contents API 单目录最多返回 1000 项，目录清单可能不完整；完整目录树请用 github_get_git_tree（递归）。' } : {}),
        };
      }
      if (!data || typeof data !== 'object') {
        throw new GitHubError('GITHUB_UNEXPECTED_RESPONSE: Contents API 返回了非预期结构', { code: 'GITHUB_UNEXPECTED_RESPONSE' });
      }
      const baseOut = {
        type: data.type ?? 'file',
        name: data.name ?? null,
        path: data.path ?? relPath,
        sha: data.sha ?? null,
        size: data.size ?? null,
        ref: ref ?? null,
        source: 'contents',
        download_url: data.download_url ?? null,
        ...(data.download_url ? { download_url_note: 'download_url 是临时签名链接，不应作为长期稳定的文件标识；请以 path/sha/ref 为准。' } : {}),
      };
      if (baseOut.type !== 'file') {
        return { ...baseOut, ...(baseOut.type === 'symlink' ? { target: data.target ?? null } : {}) };
      }
      const size = typeof data.size === 'number' ? data.size : null;
      if (size !== null && size > 100 * 1024 * 1024) {
        throw new GitHubError('GITHUB_FILE_TOO_LARGE: 文件超过 100MB，GitHub Contents API 不支持', {
          code: 'GITHUB_FILE_TOO_LARGE',
          details: { size },
        });
      }
      let buf;
      let usedRaw = false;
      if (size === 0 && data.encoding !== 'base64') {
        return { ...baseOut, size: 0, source: 'contents', ...renderFileContent(Buffer.alloc(0)) };
      }
      const shouldUseRaw = (size !== null && size > 1024 * 1024)
        || data.encoding === 'none'
        || (data.encoding === 'base64' && typeof data.content !== 'string');
      if (shouldUseRaw) {
        const raw = await gh.request('GET', endpoint, {
          query,
          headers: { Accept: 'application/vnd.github.raw+json' },
          responseType: 'bytes',
          signal,
        });
        buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw ?? '');
        usedRaw = true;
      } else if (data.encoding === 'base64' && typeof data.content === 'string') {
        buf = Buffer.from(data.content, 'base64');
      } else if (typeof data.content === 'string') {
        buf = Buffer.from(data.content, 'utf8');
      } else {
        const raw = await gh.request('GET', endpoint, {
          query,
          headers: { Accept: 'application/vnd.github.raw+json' },
          responseType: 'bytes',
          signal,
        });
        buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw ?? '');
        usedRaw = true;
      }
      return {
        ...baseOut,
        size: buf.length,
        source: usedRaw ? 'raw' : 'contents',
        ...renderFileContent(buf),
      };
    },
  },
  {
    name: 'github_list_commits',
    kind: 'read',
    title: '提交列表',
    description: '列出仓库提交记录（分页；可按 sha/分支/标签与 path 过滤）。',
    inputSchema: obj({
      ...ownerRepo,
      sha: str('分支名、标签或提交 SHA'),
      path: str('只列改动了该路径的提交'),
      per_page: perPageSchema(),
      page: pageSchema,
    }, ['owner', 'repo']),
    outputSchema: listOutputSchema,
    annotations: readAnnotations,
    run: async (gh, a, { signal }) => {
      const { base } = repoContext(a);
      const page = a.page ?? 1;
      const perPage = a.per_page ?? 30;
      const { data, pagination } = await getPage(gh, `${base}/commits`, {
        query: {
          sha: a.sha !== undefined ? validateGitRef(a.sha, 'sha') : undefined,
          path: a.path !== undefined ? validateRepoPath(a.path, 'path') : undefined,
        },
        page, per_page: perPage, signal, responseType: 'json',
      });
      return { items: (Array.isArray(data) ? data : []).map((c) => normalizeCommit(c)), pagination };
    },
  },
  {
    name: 'github_list_branches',
    kind: 'read',
    title: '分支列表',
    description: '列出仓库分支（分页）。',
    inputSchema: obj({
      ...ownerRepo,
      per_page: perPageSchema(),
      page: pageSchema,
    }, ['owner', 'repo']),
    outputSchema: listOutputSchema,
    annotations: readAnnotations,
    run: async (gh, a, { signal }) => {
      const { base } = repoContext(a);
      const page = a.page ?? 1;
      const perPage = a.per_page ?? 30;
      const { data, pagination } = await getPage(gh, `${base}/branches`, { page, per_page: perPage, signal, responseType: 'json' });
      return { items: (Array.isArray(data) ? data : []).map(normalizeBranch), pagination };
    },
  },
  {
    name: 'github_get_commit',
    kind: 'read',
    title: 'Commit 详情',
    description: '获取单个 Commit 详情（含父提交、统计和文件改动；ref 可为 SHA、分支或标签）。',
    inputSchema: obj({
      ...ownerRepo,
      ref: nonEmptyStr('提交 SHA、分支名或标签名'),
    }, ['owner', 'repo', 'ref']),
    outputSchema: obj({ sha: str('提交 SHA'), message: { type: ['string', 'null'] }, author: { type: 'object' }, files: { type: 'array' }, stats: { type: ['object', 'null'] } }, ['sha']),
    annotations: readAnnotations,
    run: async (gh, a, { signal }) => {
      const { base } = repoContext(a);
      const ref = validateGitRef(a.ref, 'ref');
      const data = await gh.request('GET', `${base}/commits/${encodeURIComponent(ref)}`, { signal });
      return normalizeCommit(data, { includeFiles: true });
    },
  },
  {
    name: 'github_compare_commits',
    kind: 'read',
    title: '比较两个 Commit/分支',
    description: '比较 base 与 head（提交 SHA、分支或标签），返回 ahead/behind、提交列表、文件差异。',
    inputSchema: obj({
      ...ownerRepo,
      base: nonEmptyStr('基准 ref（分支、标签或 SHA）'),
      head: nonEmptyStr('目标 ref（分支、标签或 SHA）'),
    }, ['owner', 'repo', 'base', 'head']),
    outputSchema: obj({
      status: { type: ['string', 'null'] },
      ahead_by: { type: ['integer', 'null'] },
      behind_by: { type: ['integer', 'null'] },
      total_commits: { type: ['integer', 'null'] },
      commits: { type: 'array' },
      files: { type: 'array' },
    }),
    annotations: readAnnotations,
    run: async (gh, a, { signal }) => {
      const { base: repoBase } = repoContext(a);
      const baseRef = validateGitRef(a.base, 'base');
      const headRef = validateGitRef(a.head, 'head');
      const data = await gh.request('GET', `${repoBase}/compare/${encodeURIComponent(baseRef)}...${encodeURIComponent(headRef)}`, { signal });
      return {
        status: data?.status ?? null,
        ahead_by: data?.ahead_by ?? null,
        behind_by: data?.behind_by ?? null,
        total_commits: data?.total_commits ?? null,
        base_commit: normalizeCommit(data?.base_commit),
        merge_base_commit: normalizeCommit(data?.merge_base_commit),
        commits: (data?.commits || []).map((c) => normalizeCommit(c)),
        files: (data?.files || []).map(normalizeCommitFile),
      };
    },
  },
  {
    name: 'github_get_git_tree',
    kind: 'read',
    title: 'Git Tree',
    description: '读取 Git Tree（tree_sha 可为 SHA 或 ref）。recursive=true 时递归列出全部路径；保留 GitHub 的 truncated 状态并给出 complete 标记，不把截断数据宣称为完整仓库结构。',
    inputSchema: obj({
      ...ownerRepo,
      tree_sha: nonEmptyStr('Tree SHA 或分支/标签/提交 ref'),
      recursive: bool('是否递归列出子目录（GitHub recursive=1）'),
    }, ['owner', 'repo', 'tree_sha']),
    outputSchema: obj({
      sha: { type: ['string', 'null'] },
      truncated: bool('GitHub 返回的 truncated 原始状态'),
      complete: bool('是否完整'),
      count: int('条目数', { minimum: 0 }),
      tree: { type: 'array' },
    }, ['sha', 'truncated', 'complete', 'tree']),
    annotations: readAnnotations,
    run: async (gh, a, { signal }) => {
      const { base } = repoContext(a);
      const treeSha = validateGitRef(a.tree_sha, 'tree_sha');
      const data = await gh.request('GET', `${base}/git/trees/${encodeURIComponent(treeSha)}`, {
        query: a.recursive ? { recursive: '1' } : null,
        signal,
      });
      const truncated = Boolean(data?.truncated);
      const tree = (data?.tree || []).map(normalizeTreeEntry);
      return {
        sha: data?.sha ?? null,
        truncated,
        complete: !truncated,
        count: tree.length,
        tree,
        ...(truncated ? { note: 'GitHub 返回 truncated=true：该 Tree 响应被截断，未包含全部条目。' } : {}),
      };
    },
  },
  {
    name: 'github_get_blob',
    kind: 'read',
    title: 'Git Blob',
    description: '按 Blob SHA 读取 Git 对象内容：文本返回 utf8，二进制返回 base64（不强制按 UTF-8 伪装内容）。',
    inputSchema: obj({
      ...ownerRepo,
      file_sha: nonEmptyStr('Blob SHA（40 位十六进制）'),
    }, ['owner', 'repo', 'file_sha']),
    outputSchema: blobOutputSchema,
    annotations: readAnnotations,
    run: async (gh, a, { signal }) => {
      const { base } = repoContext(a);
      const sha = validateBlobSha(a.file_sha, 'file_sha');
      const data = await gh.request('GET', `${base}/git/blobs/${sha}`, { signal });
      const rawBuf = data?.encoding === 'base64'
        ? Buffer.from(data?.content ?? '', 'base64')
        : Buffer.from(data?.content ?? '', 'utf8');
      return {
        type: 'blob',
        sha: data?.sha ?? sha,
        size: rawBuf.length,
        source: 'git_blob',
        ...renderFileContent(rawBuf),
      };
    },
  },

  // ---------- PR 审计 ----------
  {
    name: 'github_get_pull_request_diff',
    kind: 'read',
    title: 'PR 差异',
    description: '获取 PR 的完整 unified diff 文本（媒体类型 application/vnd.github.v3.diff）。',
    inputSchema: obj({
      ...ownerRepo,
      pull_number: int('PR 编号', { minimum: 1 }),
    }, ['owner', 'repo', 'pull_number']),
    outputSchema: obj({ pull_number: int('PR 编号', { minimum: 1 }), diff: str('unified diff'), bytes: int('字节数', { minimum: 0 }), line_count: int('行数', { minimum: 0 }), empty: bool('是否无差异') }, ['pull_number', 'diff', 'bytes', 'empty']),
    annotations: readAnnotations,
    run: async (gh, a, { signal }) => {
      const { base } = repoContext(a);
      const { data } = await gh.request('GET', `${base}/pulls/${a.pull_number}`, {
        headers: { Accept: 'application/vnd.github.v3.diff' },
        responseType: 'text',
        signal,
        returnMeta: true,
      });
      const diff = typeof data === 'string' ? data : '';
      return {
        pull_number: a.pull_number,
        diff,
        bytes: Buffer.byteLength(diff, 'utf8'),
        line_count: diff === '' ? 0 : diff.split(/\r?\n/).length,
        empty: diff === '',
      };
    },
  },
  {
    name: 'github_get_pull_request_reviews',
    kind: 'read',
    title: 'PR Reviews',
    description: '列出 PR 的 Review（分页）。',
    inputSchema: obj({
      ...ownerRepo,
      pull_number: int('PR 编号', { minimum: 1 }),
      per_page: perPageSchema(),
      page: pageSchema,
    }, ['owner', 'repo', 'pull_number']),
    outputSchema: listOutputSchema,
    annotations: readAnnotations,
    run: async (gh, a, { signal }) => {
      const { base } = repoContext(a);
      const page = a.page ?? 1;
      const perPage = a.per_page ?? 30;
      const { data, pagination } = await getPage(gh, `${base}/pulls/${a.pull_number}/reviews`, {
        page, per_page: perPage, signal, responseType: 'json',
      });
      return { items: (Array.isArray(data) ? data : []).map(normalizeReview), pagination };
    },
  },
  {
    name: 'github_list_pull_request_comments',
    kind: 'read',
    title: 'PR 评论',
    description: '列出 PR 评论（分页）：kind=all 同时返回普通评论（issues comments）与代码 Review 评论（pulls comments），各自带分页信息；kind=issue/review 只取一类。',
    inputSchema: obj({
      ...ownerRepo,
      pull_number: int('PR 编号', { minimum: 1 }),
      kind: { type: 'string', enum: ['all', 'issue', 'review'], description: '评论类型，默认 all' },
      per_page: perPageSchema(),
      page: pageSchema,
    }, ['owner', 'repo', 'pull_number']),
    outputSchema: obj({
      kind: { type: 'string', enum: ['all', 'issue', 'review'] },
      items: { type: 'array' },
      pagination: { type: 'object' },
      issue_comments: { type: 'object' },
      review_comments: { type: 'object' },
    }, ['kind']),
    annotations: readAnnotations,
    run: async (gh, a, { signal }) => {
      const { base } = repoContext(a);
      const kind = a.kind ?? 'all';
      const page = a.page ?? 1;
      const perPage = a.per_page ?? 30;
      if (kind === 'issue') {
        const { data, pagination } = await getPage(gh, `${base}/issues/${a.pull_number}/comments`, {
          page, per_page: perPage, signal, responseType: 'json',
        });
        return { kind, items: (Array.isArray(data) ? data : []).map(normalizeComment), pagination };
      }
      if (kind === 'review') {
        const { data, pagination } = await getPage(gh, `${base}/pulls/${a.pull_number}/comments`, {
          page, per_page: perPage, signal, responseType: 'json',
        });
        return { kind, items: (Array.isArray(data) ? data : []).map(normalizeReviewComment), pagination };
      }
      const [issuePage, reviewPage] = await Promise.all([
        getPage(gh, `${base}/issues/${a.pull_number}/comments`, { page, per_page: perPage, signal, responseType: 'json' }),
        getPage(gh, `${base}/pulls/${a.pull_number}/comments`, { page, per_page: perPage, signal, responseType: 'json' }),
      ]);
      return {
        kind: 'all',
        issue_comments: { items: (Array.isArray(issuePage.data) ? issuePage.data : []).map(normalizeComment), pagination: issuePage.pagination },
        review_comments: { items: (Array.isArray(reviewPage.data) ? reviewPage.data : []).map(normalizeReviewComment), pagination: reviewPage.pagination },
      };
    },
  },
  {
    name: 'github_get_review_comments',
    kind: 'read',
    title: 'Review 代码意见',
    description: '读取某个 PR Review 的具体代码审查意见（分页）。',
    inputSchema: obj({
      ...ownerRepo,
      pull_number: int('PR 编号', { minimum: 1 }),
      review_id: int('Review id', { minimum: 1 }),
      per_page: perPageSchema(),
      page: pageSchema,
    }, ['owner', 'repo', 'pull_number', 'review_id']),
    outputSchema: listOutputSchema,
    annotations: readAnnotations,
    run: async (gh, a, { signal }) => {
      const { base } = repoContext(a);
      const page = a.page ?? 1;
      const perPage = a.per_page ?? 30;
      const { data, pagination } = await getPage(gh, `${base}/pulls/${a.pull_number}/reviews/${a.review_id}/comments`, {
        page, per_page: perPage, signal, responseType: 'json',
      });
      return { items: (Array.isArray(data) ? data : []).map(normalizeReviewComment), pagination };
    },
  },
  {
    name: 'github_get_requested_reviewers',
    kind: 'read',
    title: '待审阅人',
    description: '获取 PR 上尚未完成审阅的 requested reviewers（用户与团队）。',
    inputSchema: obj({
      ...ownerRepo,
      pull_number: int('PR 编号', { minimum: 1 }),
    }, ['owner', 'repo', 'pull_number']),
    outputSchema: obj({ users: { type: 'array' }, teams: { type: 'array' } }, ['users', 'teams']),
    annotations: readAnnotations,
    run: async (gh, a, { signal }) => {
      const { base } = repoContext(a);
      const data = await gh.request('GET', `${base}/pulls/${a.pull_number}/requested_reviewers`, { signal });
      return {
        users: (data?.users || []).map((u) => normalizeUser(u)),
        teams: (data?.teams || []).map(normalizeTeam),
      };
    },
  },

  // ---------- CI / Actions ----------
  {
    name: 'github_list_workflow_runs',
    kind: 'read',
    title: 'Workflow 运行列表',
    description: '列出仓库 Actions Workflow 运行记录（分页）；可按 branch/event/status/actor/head_sha 过滤，用 head_sha 查看某个 Commit 的测试与构建状态。',
    inputSchema: obj({
      ...ownerRepo,
      branch: str('按分支过滤'),
      event: str('按事件过滤，如 push / pull_request'),
      status: str('按状态/结论过滤，如 completed / success / failure / in_progress'),
      actor: str('按触发者登录名过滤'),
      head_sha: str('按 Commit SHA 过滤（7-40 位十六进制）'),
      per_page: perPageSchema(),
      page: pageSchema,
    }, ['owner', 'repo']),
    outputSchema: obj({ total_count: { type: 'integer' }, items: { type: 'array' }, pagination: { type: 'object' } }, ['items', 'pagination']),
    annotations: readAnnotations,
    run: async (gh, a, { signal }) => {
      const { base } = repoContext(a);
      const page = a.page ?? 1;
      const perPage = a.per_page ?? 30;
      const query = {
        branch: a.branch !== undefined ? validateGitRef(a.branch, 'branch') : undefined,
        event: a.event !== undefined ? requireText(a.event, 'event') : undefined,
        status: a.status !== undefined ? requireText(a.status, 'status') : undefined,
        actor: a.actor !== undefined ? validateOwner(a.actor) : undefined,
        head_sha: a.head_sha !== undefined ? validateCommitShaFilter(a.head_sha, 'head_sha') : undefined,
        page,
        per_page: perPage,
      };
      const { data, meta } = await gh.request('GET', `${base}/actions/runs`, {
        query, signal, returnMeta: true, responseType: 'json',
      });
      const runs = Array.isArray(data?.workflow_runs) ? data.workflow_runs : [];
      return {
        total_count: data?.total_count ?? null,
        items: runs.map(normalizeWorkflowRun),
        pagination: buildPagination(meta, { page, perPage, totalCount: data?.total_count }),
      };
    },
  },
  {
    name: 'github_get_workflow_run',
    kind: 'read',
    title: 'Workflow 运行详情',
    description: '获取单个 Workflow Run 的详情：名称、编号、分支、Commit SHA、状态、结论、开始/结束时间、URL（含 jobs/logs/artifacts 链接）。',
    inputSchema: obj({
      ...ownerRepo,
      run_id: int('Workflow run id', { minimum: 1 }),
    }, ['owner', 'repo', 'run_id']),
    outputSchema: obj({ id: int('run id', { minimum: 1 }), name: { type: ['string', 'null'] }, status: { type: ['string', 'null'] }, conclusion: { type: ['string', 'null'] }, head_branch: { type: ['string', 'null'] }, head_sha: { type: ['string', 'null'] } }, ['id']),
    annotations: readAnnotations,
    run: async (gh, a, { signal }) => {
      const { base } = repoContext(a);
      const data = await gh.request('GET', `${base}/actions/runs/${a.run_id}`, { signal });
      return normalizeWorkflowRun(data);
    },
  },
  {
    name: 'github_list_workflow_jobs',
    kind: 'read',
    title: 'Workflow Job 列表',
    description: '列出某个 Workflow Run 的 Jobs（分页）：状态、结论、失败标记、失败步骤、日志可用性及 steps 明细。',
    inputSchema: obj({
      ...ownerRepo,
      run_id: int('Workflow run id', { minimum: 1 }),
      filter: { type: 'string', enum: ['latest', 'all'], description: '默认 latest：只返回最近一次尝试的 jobs' },
      per_page: perPageSchema(),
      page: pageSchema,
    }, ['owner', 'repo', 'run_id']),
    outputSchema: obj({
      total_count: { type: 'integer' },
      items: { type: 'array' },
      failed_job_ids: { type: 'array' },
      pagination: { type: 'object' },
    }, ['items', 'pagination']),
    annotations: readAnnotations,
    run: async (gh, a, { signal }) => {
      const { base } = repoContext(a);
      const page = a.page ?? 1;
      const perPage = a.per_page ?? 30;
      const { data, meta } = await gh.request('GET', `${base}/actions/runs/${a.run_id}/jobs`, {
        query: { filter: a.filter ?? 'latest', page, per_page: perPage },
        signal, returnMeta: true, responseType: 'json',
      });
      const items = (Array.isArray(data?.jobs) ? data.jobs : []).map(normalizeWorkflowJob);
      return {
        total_count: data?.total_count ?? null,
        items,
        failed_job_ids: items.filter((j) => j.failed).map((j) => j.id),
        pagination: buildPagination(meta, { page, perPage, totalCount: data?.total_count }),
      };
    },
  },
  {
    name: 'github_get_workflow_job_logs',
    kind: 'read',
    title: 'Workflow Job 日志',
    description: '下载某个 Workflow Job 的日志文本（GitHub 重定向到临时下载链接；返回完整文本，受 GITHUB_MAX_RESPONSE_BYTES 内存保护上限约束）。',
    inputSchema: obj({
      ...ownerRepo,
      job_id: int('Job id', { minimum: 1 }),
    }, ['owner', 'repo', 'job_id']),
    outputSchema: obj({ job_id: int('Job id', { minimum: 1 }), logs: str('日志文本'), bytes: int('字节数', { minimum: 0 }), line_count: int('行数', { minimum: 0 }), readable: bool('可读取') }, ['job_id', 'logs', 'bytes', 'readable']),
    annotations: readAnnotations,
    run: async (gh, a, { signal }) => {
      const { base } = repoContext(a);
      const { data } = await gh.request('GET', `${base}/actions/jobs/${a.job_id}/logs`, {
        responseType: 'text', signal, returnMeta: true,
      });
      const logs = typeof data === 'string' ? data : '';
      return {
        job_id: a.job_id,
        logs,
        bytes: Buffer.byteLength(logs, 'utf8'),
        line_count: logs === '' ? 0 : logs.split(/\r?\n/).length,
        readable: true,
      };
    },
  },
  {
    name: 'github_list_workflow_artifacts',
    kind: 'read',
    title: 'Workflow Artifacts',
    description: '列出仓库 Actions Artifacts（分页）；返回过期状态与 readable 标记，便于判断 Artifact 是否可读取。',
    inputSchema: obj({
      ...ownerRepo,
      name: str('可选：按 artifact 名称过滤'),
      per_page: perPageSchema(),
      page: pageSchema,
    }, ['owner', 'repo']),
    outputSchema: obj({ total_count: { type: 'integer' }, items: { type: 'array' }, pagination: { type: 'object' } }, ['items', 'pagination']),
    annotations: readAnnotations,
    run: async (gh, a, { signal }) => {
      const { base } = repoContext(a);
      const page = a.page ?? 1;
      const perPage = a.per_page ?? 30;
      const { data, meta } = await gh.request('GET', `${base}/actions/artifacts`, {
        query: { name: a.name !== undefined ? requireText(a.name, 'name') : undefined, page, per_page: perPage },
        signal, returnMeta: true, responseType: 'json',
      });
      return {
        total_count: data?.total_count ?? null,
        items: (Array.isArray(data?.artifacts) ? data.artifacts : []).map(normalizeArtifact),
        pagination: buildPagination(meta, { page, perPage, totalCount: data?.total_count }),
      };
    },
  },

  // ---------- 仓库保护规则 ----------
  {
    name: 'github_get_branch_protection',
    kind: 'read',
    title: '分支保护规则',
    description: '查询分支保护配置；不传 branch 时使用仓库默认分支。返回 protected=false 表示该分支未配置保护。',
    inputSchema: obj({
      ...ownerRepo,
      branch: str('可选：分支名；省略则取仓库默认分支'),
    }, ['owner', 'repo']),
    outputSchema: branchProtectionSchema,
    annotations: readAnnotations,
    run: async (gh, a, { signal }) => {
      const { base } = repoContext(a);
      let branch;
      if (a.branch !== undefined) {
        branch = validateGitRef(a.branch, 'branch');
      } else {
        const repo = await gh.request('GET', base, { signal });
        if (!repo?.default_branch) {
          throw new GitHubError('GITHUB_UNEXPECTED_RESPONSE: 仓库信息缺少 default_branch', { code: 'GITHUB_UNEXPECTED_RESPONSE' });
        }
        branch = validateGitRef(repo.default_branch, '默认分支');
      }
      try {
        const protection = await gh.request('GET', `${base}/branches/${encodeURIComponent(branch)}/protection`, { signal });
        return { branch, protected: true, ...normalizeProtection(protection) };
      } catch (cause) {
        if (cause instanceof GitHubError && cause.status === 404 && /not protected/i.test(cause.message)) {
          return { branch, protected: false };
        }
        throw cause;
      }
    },
  },
  {
    name: 'github_list_rulesets',
    kind: 'read',
    title: 'Rulesets 列表',
    description: '列出仓库 Rulesets（分页摘要：id、名称、target、enforcement）。',
    inputSchema: obj({
      ...ownerRepo,
      per_page: perPageSchema(),
      page: pageSchema,
    }, ['owner', 'repo']),
    outputSchema: listOutputSchema,
    annotations: readAnnotations,
    run: async (gh, a, { signal }) => {
      const { base } = repoContext(a);
      const page = a.page ?? 1;
      const perPage = a.per_page ?? 30;
      const { data, pagination } = await getPage(gh, `${base}/rulesets`, { page, per_page: perPage, signal, responseType: 'json' });
      return { items: (Array.isArray(data) ? data : []).map(normalizeRulesetSummary), pagination };
    },
  },
  {
    name: 'github_get_ruleset',
    kind: 'read',
    title: 'Ruleset 详情',
    description: '获取单个仓库 Ruleset 详情（conditions、rules、bypass_actors）。',
    inputSchema: obj({
      ...ownerRepo,
      ruleset_id: int('Ruleset id', { minimum: 1 }),
    }, ['owner', 'repo', 'ruleset_id']),
    outputSchema: obj({ id: int('Ruleset id', { minimum: 1 }), name: { type: ['string', 'null'] }, enforcement: { type: ['string', 'null'] }, rules: { type: 'array' } }, ['id']),
    annotations: readAnnotations,
    run: async (gh, a, { signal }) => {
      const { base } = repoContext(a);
      const data = await gh.request('GET', `${base}/rulesets/${a.ruleset_id}`, { signal });
      return normalizeRulesetDetail(data);
    },
  },

  // ---------- 写（默认不注册；需显式 GITHUB_MCP_READONLY=0/false） ----------
  {
    name: 'github_create_issue',
    kind: 'write',
    title: '创建 Issue',
    description: '在仓库里新建 issue（写操作，非幂等；超时/断连时 outcome_unknown，需先查询再决定）。',
    inputSchema: obj({
      ...ownerRepo,
      title: nonEmptyStr('issue 标题'),
      body: str('issue 正文（可选，允许空字符串）'),
      labels: strArray('标签名数组'),
      assignees: strArray('负责人登录名数组'),
    }, ['owner', 'repo', 'title']),
    outputSchema: obj({ outcome: str('写入结果状态'), issue: { type: 'object' } }, ['outcome', 'issue']),
    annotations: writeAnnotations(false),
    run: async (gh, a, { signal }) => {
      const { base } = repoContext(a);
      const data = await gh.request('POST', `${base}/issues`, {
        body: {
          title: requireText(a.title, 'title'),
          ...(a.body !== undefined ? { body: a.body } : {}),
          ...(a.labels !== undefined ? { labels: validateStringArray(a.labels, 'labels') } : {}),
          ...(a.assignees !== undefined ? { assignees: validateStringArray(a.assignees, 'assignees') } : {}),
        },
        signal,
      });
      return { issue: normalizeIssue(data, { includeBody: true }) };
    },
  },
  {
    name: 'github_add_issue_comment',
    kind: 'write',
    title: '评论 Issue/PR',
    description: '给 issue 或 PR 添加评论（写操作，非幂等）。',
    inputSchema: obj({
      ...ownerRepo,
      issue_number: int('issue 或 PR 编号', { minimum: 1 }),
      body: nonEmptyStr('评论正文'),
    }, ['owner', 'repo', 'issue_number', 'body']),
    outputSchema: obj({ outcome: str('写入结果状态'), comment: { type: 'object' } }, ['outcome', 'comment']),
    annotations: writeAnnotations(false),
    run: async (gh, a, { signal }) => {
      const { base } = repoContext(a);
      const data = await gh.request('POST', `${base}/issues/${a.issue_number}/comments`, {
        body: { body: requireText(a.body, 'body') },
        signal,
      });
      return { comment: normalizeComment(data) };
    },
  },
  {
    name: 'github_create_pull_request',
    kind: 'write',
    title: '创建 PR',
    description: '创建 Pull Request（写操作，非幂等；head 分支需已存在）。',
    inputSchema: obj({
      ...ownerRepo,
      title: nonEmptyStr('PR 标题'),
      head: nonEmptyStr('源分支名'),
      base: nonEmptyStr('目标分支名'),
      body: str('PR 正文（可选，允许空字符串）'),
      draft: bool('是否草稿 PR'),
    }, ['owner', 'repo', 'title', 'head', 'base']),
    outputSchema: obj({ outcome: str('写入结果状态'), pull: { type: 'object' } }, ['outcome', 'pull']),
    annotations: writeAnnotations(false),
    run: async (gh, a, { signal }) => {
      const { base } = repoContext(a);
      const data = await gh.request('POST', `${base}/pulls`, {
        body: {
          title: requireText(a.title, 'title'),
          head: validateGitRef(a.head, 'head'),
          base: validateGitRef(a.base, 'base'),
          ...(a.body !== undefined ? { body: a.body } : {}),
          ...(a.draft !== undefined ? { draft: a.draft } : {}),
        },
        signal,
      });
      return { pull: normalizePullRequest(data, { includeBody: true }) };
    },
  },
  {
    name: 'github_create_branch',
    kind: 'write',
    title: '创建分支',
    description: '从已有分支（默认仓库默认分支）创建新分支（写操作，非幂等）。branch/from 按 Git ref 规则校验。',
    inputSchema: obj({
      ...ownerRepo,
      branch: nonEmptyStr('新分支名'),
      from: str('可选：来源分支名；省略则用默认分支'),
    }, ['owner', 'repo', 'branch']),
    outputSchema: obj({ outcome: str('写入结果状态'), branch: str('新分支名'), ref: { type: ['string', 'null'] }, sha: { type: ['string', 'null'] } }, ['outcome', 'branch']),
    annotations: writeAnnotations(false),
    run: async (gh, a, { signal }) => {
      const { base } = repoContext(a);
      const branch = validateGitRef(a.branch, 'branch');
      let from = a.from !== undefined ? validateGitRef(a.from, 'from') : null;
      if (!from) {
        const info = await gh.request('GET', base, { signal });
        if (!info?.default_branch) throw new GitHubError('GITHUB_UNEXPECTED_RESPONSE: 仓库信息缺少 default_branch', { code: 'GITHUB_UNEXPECTED_RESPONSE' });
        from = validateGitRef(info.default_branch, '默认分支');
      }
      const ref = await gh.request('GET', `${base}/git/ref/heads/${encodeGitRefPath(from, 'from')}`, { signal });
      const targetRef = Array.isArray(ref) ? ref[0] : ref;
      const sha = targetRef?.object?.sha;
      if (!sha) throw new GitHubError(`GITHUB_REF_NOT_FOUND: 未找到来源分支 ${from} 的提交 SHA`, { code: 'GITHUB_REF_NOT_FOUND' });
      const data = await gh.request('POST', `${base}/git/refs`, {
        body: { ref: `refs/heads/${branch}`, sha },
        signal,
      });
      return { branch, ref: data?.ref ?? `refs/heads/${branch}`, sha: data?.object?.sha ?? sha };
    },
  },
  {
    name: 'github_put_file',
    kind: 'write',
    title: '写入/更新文件',
    description: '创建或更新仓库文件（写操作，非幂等；更新冲突返回 409，不自动覆盖也不自动重试）。content 允许空字符串；encoding 默认 utf8，base64 必须严格合法。未显式传 sha 时会先读取当前文件 sha；可显式传 sha。',
    inputSchema: obj({
      ...ownerRepo,
      path: nonEmptyStr('仓库内路径'),
      message: nonEmptyStr('提交信息'),
      content: str('文件内容（encoding=base64 时为严格 Base64 字符串；允许空字符串创建空文件）'),
      encoding: { type: 'string', enum: ['utf8', 'base64'], description: '内容编码，默认 utf8' },
      sha: str('可选：更新已有文件时对应 blob 的 40 位十六进制 sha'),
      branch: str('可选：目标分支名'),
    }, ['owner', 'repo', 'path', 'message', 'content']),
    outputSchema: obj({
      outcome: str('写入结果状态'),
      path: str('文件路径'),
      sha: { type: ['string', 'null'] },
      commit: { type: ['object', 'null'] },
    }, ['outcome', 'path']),
    annotations: writeAnnotations(true),
    run: async (gh, a, { signal }) => {
      const { base } = repoContext(a);
      const relPath = validateRepoPath(a.path, 'path');
      const pathSeg = encodeRepoPath(relPath, 'path');
      const message = requireText(a.message, 'message');
      if (typeof a.content !== 'string') throw invalidArg('content 必须是字符串');
      const encoding = a.encoding ?? 'utf8';
      let encoded;
      if (encoding === 'base64') encoded = validateBase64Strict(a.content);
      else encoded = Buffer.from(a.content, 'utf8').toString('base64');
      const branch = a.branch !== undefined ? validateGitRef(a.branch, 'branch') : undefined;
      let sha = a.sha !== undefined ? validateBlobSha(a.sha, 'sha') : undefined;
      if (!sha) {
        try {
          const existing = await gh.request('GET', `${base}/contents/${pathSeg}`, {
            query: branch ? { ref: branch } : null,
            signal,
          });
          if (Array.isArray(existing)) {
            throw new GitHubError('GITHUB_PATH_IS_DIRECTORY: 目标是目录，不能按文件写入', { code: 'GITHUB_PATH_IS_DIRECTORY' });
          }
          if (existing && typeof existing === 'object' && existing.sha) sha = existing.sha;
        } catch (cause) {
          if (cause instanceof GitHubError && cause.status === 404) {
            // 新建文件
          } else {
            throw cause;
          }
        }
      }
      const result = await gh.request('PUT', `${base}/contents/${pathSeg}`, {
        body: {
          message,
          content: encoded,
          ...(sha ? { sha } : {}),
          ...(branch ? { branch } : {}),
        },
        signal,
      });
      return {
        path: result?.content?.path ?? relPath,
        sha: result?.content?.sha ?? null,
        commit: result?.commit ? {
          sha: result.commit.sha ?? null,
          message: result.commit.message ?? null,
          html_url: result.commit.html_url ?? null,
        } : null,
      };
    },
  },
].map((def) => ({
  ...def,
  inputSchema: { ...def.inputSchema, additionalProperties: false },
  description: `${def.description}${def.kind === 'write' ? '（写操作）' : ''}`,
}));

export const TOOL_NAMES = Object.freeze(TOOL_DEFS.map((def) => def.name));

/** 默认只读；只有显式 GITHUB_MCP_READONLY=0/false 才允许注册写工具。 */
export function isReadOnly(env = process.env) {
  const raw = env?.GITHUB_MCP_READONLY;
  if (raw === undefined || raw === null || String(raw).trim() === '') return true;
  const value = String(raw).trim().toLowerCase();
  if (value === '0' || value === 'false') return false;
  return true;
}

/** 给 MCP tools/list 用的工具清单（不含 run 与 kind）。 */
export function listTools({ readonly = isReadOnly() } = {}) {
  return TOOL_DEFS
    .filter((def) => !readonly || def.kind === 'read')
    .map((def) => ({
      name: def.name,
      title: def.title,
      description: def.description,
      inputSchema: def.inputSchema,
      ...(def.outputSchema ? { outputSchema: def.outputSchema } : {}),
      ...(def.annotations ? { annotations: def.annotations } : {}),
    }));
}

/** 调用一个工具；参数先运行期校验，错误统一转成 GitHubError（脱敏）。 */
export async function callTool(gh, name, args = {}, { readonly = isReadOnly(), signal = null } = {}) {
  const def = TOOL_DEFS.find((item) => item.name === name);
  if (!def) throw new GitHubError(`UNKNOWN_TOOL: ${name}`, { code: 'UNKNOWN_TOOL' });
  if (readonly && def.kind === 'write') {
    throw new GitHubError(`GITHUB_READONLY: ${name} 是写操作，当前为只读模式（默认只读；需显式 GITHUB_MCP_READONLY=0 才允许写）`, { code: 'GITHUB_READONLY' });
  }
  try {
    const checkArgs = args === undefined ? {} : args;
    validateArguments(def, checkArgs);
    const result = await def.run(gh, checkArgs, { signal });
    if (def.kind === 'write' && isPlainObject(result) && !('outcome' in result)) {
      return { outcome: 'success', ...result };
    }
    return result;
  } catch (cause) {
    let err = cause;
    if (!(err instanceof GitHubError)) {
      err = new GitHubError(redactSecrets(cause?.message ?? String(cause)), {
        code: cause?.code ?? 'GITHUB_ERROR',
        status: cause?.status ?? null,
        outcome: cause?.outcome ?? null,
      });
    } else {
      err.message = redactSecrets(err.message);
    }
    if (def.kind === 'write' && !err.outcome) err.outcome = 'failed';
    throw err;
  }
}
