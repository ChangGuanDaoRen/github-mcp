# github-mcp

多 agent 共用的 GitHub MCP Server（stdio，官方 MCP SDK v2）。令牌只从
`C:/my/key/vault.json` 读取，不写进任何 agent 配置、日志或错误信息。

## 令牌配置（唯一需要改的地方）

编辑 `C:/my/key/vault.json`，在 `env` 下放 classic PAT：

```json
{
  "env": {
    "GITHUB_MCP_TOKEN": "<classic PAT>"
  }
}
```

- 适用令牌：classic PAT（个人访问令牌），按需勾 `repo`；要推 `.github/workflows/` 时还需 `workflow`。
- 每次调用现读 vault，改完令牌不用重启 MCP 进程。
- 也兼容 `vault.github.token`。

## 启动

```bash
node C:/tools/github-mcp/src/server.mjs
```

stdin/stdout 走 MCP 协议（stdio transport），日志不要写 stdout。

## 接入多个 agent

任何支持 stdio MCP 的 agent 都可用同一份配置启动（每个 agent 起自己的进程，令牌共用 vault）：

```json
{
  "command": "node",
  "args": ["C:/tools/github-mcp/src/server.mjs"]
}
```

- **pi**：写进 `~/.pi/agent/mcp.json` 的 `mcpServers.github`。
- **my-agent**：写进 `C:/tools/my-agent/data/mcp.json` 中对应成员可见的 server 条目（`transport: "stdio"`、`command: "node"`、`args: ["C:/tools/github-mcp/src/server.mjs"]`）。
- 其它 agent：按各自的 stdio MCP 配置格式填 `command` / `args` 即可。

需要只读模式时在对应 agent 的环境变量里加 `GITHUB_MCP_READONLY=1`（写工具不注册、也调不动）。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `GITHUB_VAULT_PATH` | `C:/my/key/vault.json` | vault 文件路径 |
| `GITHUB_API_BASE` | `https://api.github.com` | GitHub REST API 基址（测试用可覆盖） |
| `GITHUB_MCP_READONLY` | 关闭 | `1` / `true`：只注册只读工具 |
| `GITHUB_HTTP_TIMEOUT_MS` | `30000` | 单次 REST 请求超时 |
| `GITHUB_MCP_MAX_BUFFER_BYTES` | 16 MB | stdio 单条消息上限 |

## 工具清单

读（默认开启）：

| 工具 | 说明 |
|---|---|
| `github_get_me` | 当前令牌对应的账号 |
| `github_get_rate_limit` | API 配额 |
| `github_get_repo` | 仓库详情 |
| `github_list_repos` | 仓库列表（当前用户或指定 owner） |
| `github_list_issues` | issue 列表 |
| `github_get_issue` | issue 详情（可选评论） |
| `github_list_pull_requests` | PR 列表 |
| `github_get_pull_request` | PR 详情（可选文件） |
| `github_search_code` | 代码搜索 |
| `github_search_repositories` | 仓库搜索 |
| `github_search_issues` | issue/PR 搜索 |
| `github_get_file` | 读取文件（自动解码）或目录清单 |
| `github_list_commits` | 提交列表 |
| `github_list_branches` | 分支列表 |

写（`GITHUB_MCP_READONLY=1` 时不注册）：

| 工具 | 说明 |
|---|---|
| `github_create_issue` | 新建 issue |
| `github_add_issue_comment` | 评论 issue/PR |
| `github_create_pull_request` | 创建 PR |
| `github_create_branch` | 从默认/指定分支建分支 |
| `github_put_file` | 创建/更新文件（自动取现有 sha） |

## 安全约定

- 令牌只在发请求时从 vault 读出，不进配置文件、不进 stdout/stderr、不进错误信息（错误里的 token 形态串会替换成 `<redacted-token>`）。
- 工具调用失败返回 MCP `isError: true` + `{ ok: false, error, code }`，不泄露请求头。
- 不提供删除仓库/删分支/合并 PR 等破坏性工具；需要时再加。

## 测试

```bash
cd C:/tools/github-mcp && npm test
```

测试不访问真实 GitHub：用本地模拟 GitHub HTTP Server + 临时 vault + 真实 stdio MCP 子进程（SDK v2 Client）验证工具发现、调用、只读模式、令牌轮换与脱敏。
