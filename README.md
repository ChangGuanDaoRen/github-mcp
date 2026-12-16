# github-mcp

多 agent 共用的独立 GitHub MCP Server（stdio，Node.js ES Modules，官方 MCP SDK v2）。
它不属于任何特定 Host（不包含 my-agent / pi 等专属业务逻辑），统一负责：

- GitHub REST API 访问（仓库、Git、Issue、PR、Actions、保护规则的只读审计与受控写入）
- 统一从 vault 读取 GitHub 身份令牌（每次请求现读，轮换无需重启）
- 结构化、分页明确、脱敏的结果输出
- 默认只读的多 agent 权限边界；写模式由各 agent 启动配置显式开启

## 服务自述（initialize.instructions）

MCP `initialize` 返回简短的 `instructions`（服务身份、只读审计/写操作分类、默认只读与写开关、`list_repos` 路由、API 版本、写结果 `outcome_unknown` 语义、不支持的能力），不复制本 README，也不承担全局规则下发或授权。Host 应把它当服务说明；只读/审批/暴露仍由 Host 本地策略决定，远程注解只是提示。

## 架构与目录职责

```text
github-mcp/
├── src/
│   ├── server.mjs   # MCP 协议、stdio 生命周期、请求上下文/取消信号、错误输出
│   ├── github.mjs   # REST 客户端、Vault、HTTP/超时/响应体保护、认证、速率限制、并发调度、分页元数据
│   └── tools.mjs    # 工具 Schema、运行期参数校验、路径/ref 安全、业务组合、输出规范化
├── test/
│   ├── github-client.test.mjs   # 客户端/Vault/HTTP/限流/并发/分页单元测试
│   ├── tools.test.mjs           # 工具校验、文件、Git、PR、Actions、保护规则、写操作测试
│   └── mcp-server.test.mjs      # 真实 stdio 跨进程 + 本地模拟 GitHub HTTP 服务测试
├── .github/workflows/test.yml   # CI（npm ci + npm test，Node 22 / 24 / 26）
├── package.json
├── package-lock.json
└── README.md
```

只使用原生 `fetch` / `fs` / `AbortController` / `node:test`，没有 Octokit、Axios、数据库等第二套依赖。

## Node 兼容范围

- `package.json` 声明 `engines.node >= 22`（Node 20 已结束生命周期支持，不再作为正式支持范围）。
- CI 矩阵：`22`（最低支持）、`24`、`26`（用户实际环境 Node 26 线）。
- 本机实测：Node `v26.13.1`。
- 不因 Node 版本调整而更换 MCP SDK 或升级无关依赖（仍为官方 MCP SDK v2 `2.5.0`）。

## Token Vault 配置

默认位置：`C:/my/key/vault.json`（可用 `GITHUB_VAULT_PATH` 覆盖；测试必须用临时 vault，不能读取真实 vault）。

```json
{
  "env": {
    "GITHUB_MCP_TOKEN": "<GitHub token>"
  }
}
```

- 兼容位置：`vault.github.token`、`vault.github.GITHUB_MCP_TOKEN`；优先 `env.GITHUB_MCP_TOKEN`。
- 每次 API 请求都重新读取 vault，因此轮换令牌不需要重启 MCP 进程。
- Vault 错误分类明确、且不泄露本机绝对路径或令牌内容：
  - `GITHUB_VAULT_NOT_FOUND`：文件不存在
  - `GITHUB_VAULT_UNREADABLE`：权限不足/不可读
  - `GITHUB_VAULT_UNSAFE`：不是普通文件，或为符号链接
  - `GITHUB_VAULT_INVALID_JSON`：JSON 无效/根节点不是对象
  - `GITHUB_TOKEN_MISSING`：未配置令牌
  - `GITHUB_TOKEN_INVALID`：令牌含控制字符
- **安全边界**：令牌的实际存储安全依赖 Windows 文件权限与运行账户环境；本程序不是系统级凭据沙箱。服务不把令牌写入配置、stdout、stderr、日志、错误信息或工具结果；错误信息里的 `ghp_/gho_/ghu_/ghs_/ghr_/github_pat_` 令牌形态、`Bearer` 与 `Authorization` 头都会被脱敏。

### Fine-grained PAT 与 Classic PAT

优先推荐 **Fine-grained personal access token**（按仓库授权、按权限集合最小化）；classic PAT 保留为兼容方式。

| 能力 | Fine-grained PAT 权限（按 GitHub REST 端点文档） | 说明 |
|---|---|---|
| 基础/用户信息 | `Metadata: read` | fine-grained PAT 的必选基础权限 |
| 文件/目录/提交/Tree/Blob/比较、列分支/PR/Issue/评论/Review/搜索 | `Contents: read`、`Issues: read`、`Pull requests: read`（`github_get_repo` 还返回 `permissions` 字段） | 搜索结果受 token 可见范围限制 |
| 写文件 `github_put_file`、建分支 `github_create_branch` | `Contents: read & write` | 更新已有文件需要文件当前 blob sha |
| 创建 Issue / 评论 | `Issues: read & write` | |
| 创建 PR | `Pull requests: read & write` | head 分支需已存在 |
| Actions 运行/Job/日志/Artifact | `Actions: read` | 日志过期可能返回 410 |
| 分支保护 / Rulesets 查询 | `Administration: read` | 只读查询保护规则 |
| 仓库信息/权限 | `Metadata: read`（仓库 `permissions` 由 `github_get_repo` 返回） | |

Classic PAT 兼容方式：私有仓库读写用 `repo`，只操作公开仓库可用 `public_repo`；如果通过 `github_put_file` 写 `.github/workflows/` 下的文件还需要 `workflow`。classic PAT 的 `repo` 范围通常比实际所需更宽，因此只在确有需要时使用。

`createGitHubClient` 支持 `tokenProvider` 注入函数/异步函数（为将来切换 GitHub App installation token 等身份方式预留；当前没有实现 GitHub App/OAuth 流程）。

## 启动与多 Agent 接入

```bash
node C:/tools/github-mcp/src/server.mjs
```

stdin/stdout 为 MCP stdio 协议；stdout 只输出协议消息，日志/错误只走 stderr（启动失败时 stderr 输出脱敏后的 `GITHUB_CONFIG_INVALID` 等错误并退出非零）。

任意支持 stdio MCP 的 agent 都可用同一服务（每个 agent 进程独立启动，令牌共用 vault）。示例（按各 agent 的 stdio MCP 配置格式填写）：

```json
{
  "command": "node",
  "args": ["C:/tools/github-mcp/src/server.mjs"],
  "env": {
    "GITHUB_MCP_READONLY": "1"
  }
}
```

- 只读 agent：`GITHUB_MCP_READONLY=1`（或 `true`，或不设置环境变量；**默认即只读**）。
- 写权限 agent：显式设置 `GITHUB_MCP_READONLY=0`（或 `false`）——写工具才会注册；其他值/未知值 fail closed 为只读。
- 双重保护：只读模式不注册写工具；即使直接调用写工具，`tools/call` 也会返回 `GITHUB_READONLY`。
- `tools/list` 中的 `annotations`（`readOnlyHint` / `destructiveHint` / `idempotentHint` / `openWorldHint`）只是给 Agent 的提示，**不是权限系统**；真正的运行期限制是工具注册过滤 + `GITHUB_READONLY` 检查 + token 自身权限范围。
- 普通提示词或工具注解不能替代 token 权限；反之，服务默认只读也不能放大 token 权限。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `GITHUB_VAULT_PATH` | `C:/my/key/vault.json` | vault 文件路径（每次请求现读） |
| `GITHUB_API_BASE` | `https://api.github.com` | GitHub REST API 基址（测试指向本地模拟服务） |
| `GITHUB_MCP_READONLY` | 默认只读 | 未设置/`1`/`true`：只读；`0`/`false`：允许注册写工具；其他值按只读处理 |
| `GITHUB_HTTP_TIMEOUT_MS` | `30000` | 单次 REST 请求 + 响应体读取的总超时（正整数；非法值启动失败 `GITHUB_CONFIG_INVALID`） |
| `GITHUB_MAX_RESPONSE_BYTES` | `16777216`（16 MiB） | 单个响应体内存保护上限（正整数；读取原始大文件可调大，GitHub Contents API 上限 100MB） |
| `GITHUB_MAX_CONCURRENT_REQUESTS` | `4` | 当前进程/客户端内的并发请求上限 |
| `GITHUB_WRITE_MIN_INTERVAL_MS` | `250` | 当前进程/客户端内连续写请求最小间隔（节流；测试可设 0） |
| `GITHUB_RATE_LIMIT_RETRIES` | `2` | 只读 GET/HEAD 遇到速率限制时的最大重试次数 |
| `GITHUB_RATE_LIMIT_MAX_WAIT_MS` | `60000` | 只读 GET/HEAD 自动退避等待上限；超过则直接返回可重试错误 |
| `GITHUB_MCP_MAX_BUFFER_BYTES` | `16777216`（16 MiB） | stdio 单条消息缓冲上限（正整数） |

所有数值配置在 `createGitHubClient` 创建时校验；非法值（非整数、越界等）抛 `GITHUB_CONFIG_INVALID`。

## 工具清单

所有工具统一使用 `github_` 前缀。输入经过运行期 Schema 校验（类型、必填、枚举、`minimum`/`maximum`、数组项、`additionalProperties: false`），非法输入在访问 GitHub 前返回 `INVALID_ARGUMENT`。`per_page` 运行期限制 1–100，`page` ≥ 1。

### 账号 / 限流

| 工具 | 权限 | 用途 |
|---|---|---|
| `github_get_me` | 读 | 当前令牌对应账号 |
| `github_get_rate_limit` | 读 | 各资源配额（API 2026-03-10 已移除旧 `rate` 属性，返回值基于 `resources`，并提供 `rate = resources.core`） |

### 仓库 / Issue / PR / 搜索

| 工具 | 权限 | 用途 |
|---|---|---|
| `github_get_repo` | 读 | 仓库元数据：默认分支、可见性、`permissions`（当前令牌在该仓库的权限）、合并策略等 |
| `github_list_repos` | 读 | 分页仓库列表（当前认证用户、指定用户或组织；路由与 `type` 规则见下） |
| `github_list_issues` | 读 | 分页 issue 列表（含 PR，可用 `is_pull_request` 区分） |
| `github_get_issue` | 读 | issue 详情；`include_comments=true` 时按 `comments_page`/`comments_per_page`（默认每页 100）返回一页评论及分页信息，不声称一次返回全部评论 |
| `github_list_pull_requests` | 读 | 分页 PR 列表（`head` 支持 `user:ref` 或分支名，`base` 为分支名） |
| `github_get_pull_request` | 读 | PR 详情；`include_files=true` 时按 `files_page`/`files_per_page` 返回一页改动文件及 `files_pagination` |
| `github_search_code` | 读 | 代码搜索（结构化结果 + 分页） |
| `github_search_repositories` | 读 | 仓库搜索（结构化结果 + 分页） |
| `github_search_issues` | 读 | issue/PR 搜索（结构化结果 + 分页） |

**`github_list_repos` 路由与参数规则（GitHub API 2026-03-10）**

| 场景 | endpoint | 允许的 `type` | 参数与默认行为 |
|---|---|---|---|
| 未指定 `owner` | `GET /user/repos` | `all` / `owner` / `public` / `private` / `member` | 未传 `type` 时附加 `affiliation=owner,collaborator,organization_member`；传 `type` 时**不再**发送 `affiliation`（也不发送 `visibility`），避免与 GitHub 约束冲突（`type` 与 `visibility`/`affiliation` 同时使用会 422）。`owner_type` 不允许使用 |
| `owner_type=user`（或 `auto` 识别为 User） | `GET /users/{owner}/repos` | `all` / `owner` / `member` | 用户接口的默认 `type` 为 `owner`（未传时省略，由 GitHub 取默认） |
| `owner_type=organization`（或 `auto` 识别为 Organization） | `GET /orgs/{owner}/repos` | `all` / `public` / `private` / `forks` / `sources` / `member` | 支持组织专属 `forks` / `sources`；`owner` 不适用于组织接口 |

- `owner_type` 可选值 `auto`（默认）/ `user` / `organization`，**只能在指定 `owner` 时使用**；未指定 `owner` 却传 `owner_type` 会在本地返回 `INVALID_ARGUMENT`。
- `owner_type=auto` 时先调用 `GET /users/{owner}` 读取公开资料中的 `type` 字段：`User` 走用户接口，`Organization` 走组织接口；显式 `owner_type=user` 或 `organization` 时不发识别请求。
- 自动识别失败不会回退到用户接口：GitHub 用户/组织不存在返回 `GITHUB_OWNER_NOT_FOUND`；`type` 缺失/无法识别返回 `GITHUB_OWNER_TYPE_UNKNOWN`，并提示可显式传 `owner_type` 跳过识别。
- 接口专属 `type` 在对应列表请求发出前按上表校验：例如用户接口传 `public`/`private`/`forks`/`sources`、组织接口传 `owner`、`/user/repos` 传 `forks`/`sources`，均返回 `INVALID_ARGUMENT`，不发送仓库列表请求。`owner_type=auto` 且需要识别时，会先发一次公开资料识别请求，再在本地拒绝不适用的 `type`。
- 本工具不暴露 `visibility` 与 `affiliation` 输入参数；二者的互斥由内部默认逻辑保证。`sort`、`per_page`、`page` 与统一分页 `{items, pagination}` 返回格式保持不变。

### 文件与 Git 数据

| 工具 | 权限 | 用途 |
|---|---|---|
| `github_get_file` | 读 | 读取文件或目录，见下方“文件读取完整性” |
| `github_list_commits` | 读 | 分页提交列表（可按 `sha`/`path` 过滤） |
| `github_list_branches` | 读 | 分页分支列表 |
| `github_get_commit` | 读 | Commit 详情（父提交、统计、文件改动） |
| `github_compare_commits` | 读 | 比较两个 Commit/分支/标签（ahead/behind、提交、文件差异） |
| `github_get_git_tree` | 读 | 读取 Git Tree，支持 `recursive=true`；**保留 GitHub 返回的 `truncated` 原值并提供 `complete` 标记**，不把截断数据宣称为完整仓库结构 |
| `github_get_blob` | 读 | 按 40 位 Blob SHA 读取 Git 对象；文本返回 utf8，二进制返回 base64 |

**文件读取完整性（`github_get_file`）**

- 路径逐段校验：允许正常多级目录、Unicode、空格；拒绝 `.` / `..` 段、绝对路径（`/` 开头、盘符）、控制字符、反斜杠、空段；编码前拒绝，不发送有歧义的请求。
- `ref` 是分支/标签/提交 SHA，按 Git ref 规则单独校验（拒绝 `..`、`@{`、空白、`~^:?*[\]` 等），不当作普通文件路径。
- 文件输出统一包含 `type`、`path`、`name`、`sha`、`size`、`ref`、`source`、`encoding`、`is_binary`，以及：
  - UTF-8 文本：`encoding: "utf8"`, `content: "<text>"`, `is_binary: false`
  - 二进制（非法 UTF-8 或含 NUL）：`encoding: "base64"`, `content_base64: "..."`, `is_binary: true`（不会强制解码 UTF-8 伪装内容）
- ≤1MB 走 Contents API（`source: "contents"`）；>1MB 且 ≤100MB 走 `Accept: application/vnd.github.raw+json`（`source: "raw"`）；>100MB 直接报 `GITHUB_FILE_TOO_LARGE`。
- 目录输出 `{type:"dir", entries, entry_count, complete, truncated_possible, ...}`：Contents API 单目录最多返回 1000 项，`entries.length >= 1000` 时 `complete: false`、`truncated_possible: true` 并提示改用 `github_get_git_tree`（递归）；`complete` 只表示 Contents 响应未触碰 1000 项上限，不代表已递归整棵树。
- 2026-03-10 版本起，目录里的 submodule 条目类型为 `"submodule"`（旧版本可能报 `"file"`），本服务保留该 `type`。
- `download_url` 只作为临时下载链接返回（附带 `download_url_note`）；它不是长期稳定的文件标识，请使用 `path`/`sha`/`ref`。

### PR 审计

| 工具 | 权限 | 用途 |
|---|---|---|
| `github_get_pull_request_diff` | 读 | 完整 unified diff 文本（`Accept: application/vnd.github.v3.diff`） |
| `github_get_pull_request_reviews` | 读 | 分页 Review 列表 |
| `github_list_pull_request_comments` | 读 | `kind=all/issue/review`：普通评论与代码 Review 评论各自分页返回 |
| `github_get_review_comments` | 读 | 分页读取某个 Review 的具体代码审查意见 |
| `github_get_requested_reviewers` | 读 | 待审阅用户与团队 |

### CI / GitHub Actions

| 工具 | 权限 | 用途 |
|---|---|---|
| `github_list_workflow_runs` | 读 | 分页 Workflow 运行列表；支持 `branch`/`event`/`status`/`actor`/`head_sha` 过滤（用 `head_sha` 查看某 Commit 的测试/构建状态） |
| `github_get_workflow_run` | 读 | 单个运行详情：名称、run 编号、分支、Commit SHA、状态、结论、开始/更新时间、URL 及 jobs/logs/artifacts 链接 |
| `github_list_workflow_jobs` | 读 | 分页 Job 列表：状态、结论、`failed`、`failed_steps`、`failed_job_ids`、steps 明细、`logs_available` 提示 |
| `github_get_workflow_job_logs` | 读 | 读取 Job 日志文本（完整读取，受 `GITHUB_MAX_RESPONSE_BYTES` 保护；过期日志 GitHub 可能返回 410） |
| `github_list_workflow_artifacts` | 读 | 分页 Artifact 列表：大小、`expired`、`readable`（`!expired`）、关联 run |

### 仓库保护规则

| 工具 | 权限 | 用途 |
|---|---|---|
| `github_get_branch_protection` | 读 | 分支保护查询；不传 `branch` 时用仓库默认分支；404 表示该分支未受保护（`protected:false`） |
| `github_list_rulesets` | 读 | 分页 Rulesets 摘要（id、名称、target、enforcement） |
| `github_get_ruleset` | 读 | Ruleset 详情（conditions、rules、bypass_actors） |

默认分支、仓库可见性、当前令牌的仓库权限由 `github_get_repo` 直接提供（`default_branch` / `visibility` / `permissions`）。

### 写操作（默认不注册；需显式 `GITHUB_MCP_READONLY=0/false`）

| 工具 | 用途 |
|---|---|
| `github_create_issue` | 新建 issue（title 必填，body 可空，labels/assignees 字符串数组） |
| `github_add_issue_comment` | 评论 issue/PR |
| `github_create_pull_request` | 创建 PR（title/head/base 必填；head/base 按 Git ref 校验） |
| `github_create_branch` | 从默认分支或 `from` 分支创建新分支（branch/from 按 Git ref 校验） |
| `github_put_file` | 创建/更新文件（见下方） |

**`github_put_file` 规则**

- `content=""` 允许用于创建或更新空文件；`encoding` 只能为 `utf8`（默认）或 `base64`。
- UTF-8 内容按 UTF-8 编码后转 Base64 提交；`encoding=base64` 时做严格校验（只接受规范标准 Base64，非法字符/空白/错误填充直接 `INVALID_ARGUMENT`，不发送请求）。
- 更新已有文件：显式传 `sha`（40 位 blob SHA）则直接使用；未传时先读取当前文件 sha（404 视为新建）；目标是目录时报 `GITHUB_PATH_IS_DIRECTORY`。
- 并发更新冲突由 GitHub 返回 409（`GITHUB_HTTP_409`），**不自动覆盖、不自动重试**。所有写请求都不自动重试。

## 写操作结果状态

写工具（`github_create_issue` / `github_add_issue_comment` / `github_create_pull_request` / `github_create_branch` / `github_put_file`）区分三种状态：

- `success`：成功返回的 `structuredContent.outcome === "success"`，并包含规范化后的结果对象。
- `failed`：已确认失败（参数校验失败、已收到 GitHub 非 2xx HTTP 响应等）；错误 JSON 中 `outcome: "failed"`。
- `outcome_unknown`：请求已经尝试发送，但发生超时、断连、取消、响应体读取失败或响应解析失败，无法确认 GitHub 是否已执行；错误 JSON 中 `outcome: "outcome_unknown"`。此时调用方应先查询 GitHub 实际状态（例如列表/搜索该 issue、PR、分支或 commit），**不得自动重复执行**。

本地取消/断连与 GitHub 远端是否回滚无关；服务不会对非幂等写请求做自动重试。网络错误、超时、响应读取错误与 JSON 解析错误使用不同错误码区分。

## 分页规则

- 统一通过 `getPage` 辅助函数附加 `page`/`per_page`，并解析 GitHub `Link` 响应头的 `next`/`prev`/`first`/`last`。
- 所有列表输出统一为 `{ items, pagination }`，其中 `pagination` 为：
  - `page`、`per_page`：本次请求的页码与每页条数（默认 30；评论/PR 文件默认 100）
  - `has_next`：是否存在下一页（由 `Link: rel="next"` 判断）
  - `next_page`：下一页页码（可能存在下一页但无法解析页码时为 `null`）
  - `complete`：`!has_next`，表示当前已到最后一页
  - 部分接口附加 `total_count`
- `per_page` 运行期校验 1–100；`page` ≥ 1。
- 工具不会静默丢弃后续数据：返回第一页时明确给出 `has_next: true` 和 `next_page`；需要下一页时由调用方按页码继续读取（例如 `comments_page`、`files_page` 或列表工具的 `page` 参数）。本服务不会自动无上限翻页，也不会为了“一次取全”无条件制造巨大响应。
- `github_get_issue` 的评论使用 `comments_page`/`comments_per_page`（默认每页 100），`github_get_pull_request` 的文件使用 `files_page`/`files_per_page`（默认每页 100），不会把“第一页 100 条”宣称为全部。

## 输出结构

- 每个工具都在 `tools/list` 中声明 `outputSchema` 和 `annotations`（`readOnlyHint` / `destructiveHint` / `idempotentHint` / `openWorldHint`）。
- 对象结果通过 MCP `structuredContent` 返回（同时附 `content[0].text` JSON），列表结果统一 `{items, pagination}`，不再返回裸数组；文件、Commit、PR 差异、Actions、搜索、保护规则分别使用规范化结构，避免原样返回巨大 REST 对象。
- 写操作结果包含 `outcome`（见上）。
- 错误返回 `isError: true`，内容为 JSON：`{ok:false, error, code, status?, outcome?, retryable?, retry_after_seconds?, reset_at?, rate_limit?, request_id?}`；不包含 Authorization 等请求头，不包含令牌。
- `github_get_file` 字段见文件读取完整性；`github_get_git_tree` 保留 `truncated` 与 `complete`；`github_get_blob` 文本/二进制分别给出 `content`/`content_base64`。

## GitHub API 版本

客户端统一发送 `X-GitHub-Api-Version: 2026-03-10`（集中定义在 `src/github.mjs` 的 `GITHUB_API_VERSION`，不在工具文件中散落）。选择与核对依据：GitHub 官方 API Versions 页面确认 `2026-03-10 (latest)`，并已审查 Breaking Changes 页面对本服务所用端点的影响：

- `GET /rate_limit`：`rate` 属性已移除；本服务从 `resources` 读取并令 `rate` 等于 `resources.core`（不依赖已移除字段）。
- `GET /repos/{owner}/{repo}/contents/{path}`：目录中子模块条目 `type` 改为 `"submodule"`（可能不再报 `"file"`）；本服务保留原 `type`。
- PR 响应移除 `merge_commit_sha`：本服务不再输出该字段。
- 其他相关变更：仓库/Issue/PR 移除 singular `assignee`（本服务只读 `assignees` 数组）；`use_squash_pr_title_as_default`、`has_downloads`、`authorizations_url`、`hub_url` 等已移除字段不在本服务输出中。
- 回归测试覆盖上述端点字段（见 `test/tools.test.mjs` 的 API 版本测试与 PR/目录测试）。GitHub 仍支持 `2022-11-28`，但本服务已迁移到 `2026-03-10`。

## Rate Limit 与并发协调

- 解析 `X-RateLimit-Remaining`、`X-RateLimit-Reset`、`X-RateLimit-Used`、`X-RateLimit-Limit`、`Retry-After`，在响应的 `meta.rate_limit` 与错误 JSON 中向调用方提供。
- 403/429 分类：
  - `GITHUB_RATE_LIMIT`：Primary 限流（常见为 `x-ratelimit-remaining: 0` 或消息 `API rate limit exceeded`），带 `retry_after_seconds` / `reset_at` / `rate_limit`
  - `GITHUB_RATE_LIMIT_SECONDARY`：Secondary/abuse 限流（`retry-after` 或消息 `secondary rate limit`/`abuse detection`），带重试时间
  - 普通 403 仍为 `GITHUB_HTTP_403`（不是限流）
- 只读 GET/HEAD 遇到限流且等待时间 ≤ `GITHUB_RATE_LIMIT_MAX_WAIT_MS` 时安全退避重试（最多 `GITHUB_RATE_LIMIT_RETRIES` 次）；写请求**绝不**因限流/超时/断连自动重试。
- 进程内协调：当前服务进程/客户端内部有并发信号量（`GITHUB_MAX_CONCURRENT_REQUESTS`）与写请求串行化 + 最小间隔节流（`GITHUB_WRITE_MIN_INTERVAL_MS`）。**范围仅限当前服务进程/客户端**；多个 agent 各自启动的 stdio 进程之间没有跨进程全局队列或分布式协调，它们共享同一 token 时仍可能竞争 GitHub 配额（GitHub 的配额限制是最终约束）。没有引入跨进程调度系统。

## 安全边界与约定

- 仓库路径与 Git ref 分开校验；路径参数不服务于 API 端点结构（拒绝绝对路径、`..`、`.` 段、控制字符、反斜杠、空段）；分支/ref 拒绝 `..`、`@{`、空白、非法字符等；非法输入在访问 GitHub 前返回 `INVALID_ARGUMENT`。
- Vault 只读普通文件，拒绝符号链接/目录；错误信息不包含本机绝对路径与令牌。
- 响应体有内存上限（`GITHUB_MAX_RESPONSE_BYTES`）与超时（`GITHUB_HTTP_TIMEOUT_MS`），超时/取消/网络/HTTP/解析/响应过大使用不同错误码。
- 工具注册过滤与 `GITHUB_READONLY` 是运行期控制；MCP 注解只是提示；工具不会提供任意 HTTP 请求、删除仓库/分支/Issue/文件、合并 PR、发布 Release、触发部署等破坏性能力。
- 当前五项写能力之外的写操作未提供；不会为了工具数量增加无意义接口。

## 测试

```bash
cd C:/tools/github-mcp
npm test
```

测试不访问真实 GitHub 账户、不使用真实 PAT、不读取真实 vault：
- 本地模拟 GitHub HTTP Server + 临时 Vault + 真实 stdio MCP 子进程（SDK v2 Client）。
- 覆盖范围：Vault 错误分类/符号链接（Windows 非管理员无权限创建符号链接时用 lstat 模拟覆盖同一检查分支）/脱敏/令牌轮换；HTTP 正常 JSON、非 JSON、204、空响应、4xx/5xx、超时（连接/响应体读取）、取消、网络错误、响应过大、非法配置；限流 primary/secondary/Retry-After/GET 重试/写不重试；进程内并发与写节流；分页 Link 与 next_page；路径穿越/非法路径/非法 ref/空 Token/只读拦截；文件文本/空文件/二进制/大文件 raw/>100MB/目录 1000 项截断/Git Tree truncated；>100 评论与 >100 PR 文件分页；Git/PR/Actions/保护规则新工具；写 Issue/PR/分支/空文件/UTF-8/Base64/自动与显式 sha/冲突 409 不重试/写超时 outcome_unknown/在途写请求取消 outcome_unknown；`github_list_repos` 当前用户/用户/组织路由、owner_type 自动识别与失败报错、接口专属 type 校验；MCP 工具注册、Schema、annotations、outputSchema、structuredContent、请求取消（经 `ctx.mcpReq.signal` 传递并在 mock HTTP 服务端观察到连接关闭）、stdio 生命周期与 stdout/stderr 隔离。
- 当前本机（Node 26.13.1）：`npm test` 47 通过 / 0 失败 / 0 跳过。

CI：`.github/workflows/test.yml` 在 push/pull_request 时用 `npm ci` + `npm test`，矩阵 `22` / `24` / `26`，权限仅 `contents: read`，不访问真实 GitHub/Vault，不执行发布部署。

## 尚未实现 / 明确边界

- 不提供 GitHub App / OAuth 登录流程（仅预留 `tokenProvider` 扩展点）；当前使用 Fine-grained PAT 或 classic PAT。
- 不提供删除、合并 PR、发布 Release、触发部署、任意 HTTP 请求等破坏性/通用接口。
- 不自动合并分页；需要多页时由调用方按 `pagination` 继续读取。
- 并发/写节流是进程内协调，不是跨进程全局队列。
- 大文件读取受 `GITHUB_MAX_RESPONSE_BYTES` 默认 16MiB 保护；读取 16–100MB 文件需显式调大该环境变量。
