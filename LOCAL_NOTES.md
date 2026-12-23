# 本地改造说明（github-mcp）

本目录是 [`github/github-mcp-server`](https://github.com/github/github-mcp-server) **v2.4.2**（commit `8cdb812`，MIT 许可，LICENSE 随仓库保留）在本机的改造版，替代原先自建的 `C:\tools\github-mcp`。

## 改造点（相对上游 v2.4.2）

1. **vault 令牌读取**
   - 新增 stdio 参数 `--vault-path <path>`（也可用环境变量 `GITHUB_VAULT_PATH`）。
   - 每次 GitHub API 请求都重新读该 JSON 文件（轮换令牌无需重启）；查找顺序：
     `env.GITHUB_MCP_TOKEN` → `github.token` → `github.GITHUB_MCP_TOKEN`。
   - 文件必须是普通文件（拒绝符号链接/目录）；错误码：`GITHUB_VAULT_NOT_FOUND`、
     `GITHUB_VAULT_UNREADABLE`、`GITHUB_VAULT_UNSAFE`、`GITHUB_VAULT_INVALID_JSON`、
     `GITHUB_TOKEN_MISSING`、`GITHUB_TOKEN_INVALID`。错误不含路径、vault 原文或令牌。
   - 与 `GITHUB_PERSONAL_ACCESS_TOKEN`、GitHub App、OAuth 登录三种认证方式互斥。
     vault 读取失败时直接中止请求（不会变成无认证的 401）。
   - 相关代码：`internal/vault/`、`pkg/http/transport/bearer.go`、`internal/ghmcp/server.go`、
     `pkg/github/server.go`、`cmd/github-mcp-server/main.go`。

2. **补回 3 个旧版兼容工具**（官方 v2.4.2 无对应工具）
   - `get_repo`：仓库元数据（`default_branch`、`visibility`、当前令牌的 `permissions`、合并设置、统计、topics）。
   - `list_repos`：`/user/repos`、`/users/{owner}/repos`、`/orgs/{owner}/repos` 三路路由 +
     `owner_type` 自动识别 + 各接口 `type` 校验；分页返回 `{items, pagination}`。
   - `get_rate_limit`：`GET /rate_limit` → `{resources, rate}`。
   - 均为只读工具；`pkg/github/compat_extras.go`、`pkg/github/compat_extras_test.go`；
     已在 `pkg/github/tools.go` 注册，并在 `pkg/skills/catalog/availability_test.go` 列为不纳入上游 workflow skills 的豁免。

3. 移除上游 `.github/`（避免在本仓库触发上游 workflow）；其余文档/代码为上游原文（README 工具清单已用
   `generate-docs` 重新生成，含 3 个新工具）。

## 构建

本机 Go 1.27.4（与 `go.mod` 一致）。`proxy.golang.org` 直连不通，用 `goproxy.cn`：

```bash
cd C:/tools/github-mcp
GOFLAGS=-mod=mod GOPROXY=https://goproxy.cn,direct CGO_ENABLED=0 go build -trimpath \
  -ldflags "-s -w -X main.version=v2.4.2+vault.1 -X main.commit=$(git rev-parse --short HEAD) -X main.date=$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  -o bin/github-mcp-server.exe ./cmd/github-mcp-server
```

`bin/` 在 `.gitignore` 里（二进制不入库，27 MB 左右）；构建后可执行文件：
`bin/github-mcp-server.exe`。

## 运行（stdio）

```bash
bin/github-mcp-server.exe stdio --vault-path C:/my/key/vault.json --read-only --toolsets default,actions,governance
```

- `--read-only`：只暴露只读工具（官方默认**不是**只读，Host 必须显式加）。
- `--toolsets`：默认只有 `context,repos,issues,pull_requests,users`；本机加 `actions,governance` 以保留 Actions 与 rulesets 查询。
- 令牌只放 vault（`C:/my/key/vault.json` 的 `env.GITHUB_MCP_TOKEN`），不写进参数或环境变量。

## 本机 Host 配置

- **pi**（`~/.pi/agent/mcp.json`）：`stdio --vault-path C:/my/key/vault.json --toolsets default,actions,governance --exclude-tools actions_run_trigger,create_repository,create_repository_ruleset,custom_properties_write,delete_file,delete_repository,fork_repository,merge_pull_request`。
  写工具通过 `toolExposure` 走 `codemode`（读工具 direct）；破坏性工具已从服务器侧排除。
  改完配置后需重启 pi（或重连 MCP）生效。
- **my-agent**（`C:\tools\my-agent\data\mcp.json`，gitignored）：只读版
  `stdio --vault-path C:/my/key/vault.json --read-only --toolsets default,actions,governance`。
  其 `kernel/mcp/policy.mjs` 的只读/规划白名单已改用官方工具短名（`get_me`、`get_repo`、`search_code` 等 14 个）。

## 测试

```bash
GOFLAGS=-mod=mod GOPROXY=https://goproxy.cn,direct go test ./...
```

2026-12-23 实测：全量 Go 测试通过（含 `internal/vault`、`pkg/http/transport`、`pkg/github` 新增测试）。
新增测试：`internal/vault/vault_test.go`（令牌来源/错误码/符号链接/轮换）、
`pkg/http/transport/bearer_vault_test.go`（provider 报错不发请求、每请求取新令牌）、
`pkg/github/compat_extras_test.go`（3 个兼容工具）。

## 更新上游

1. 取上游新 tag（如 `v2.5.0`）的源码。
2. 将本仓库的改造提交（`a48e828` vault 认证、`2243fd4` 三个兼容工具）重放到新上游上：
   `git fetch upstream`（若配置了 upstream remote）或对比新源码后手动 `git cherry-pick`。
3. 重跑 `go test ./...`，用 `go run ./cmd/github-mcp-server generate-docs` 重新生成 README 工具清单。
4. 重新构建 `bin/github-mcp-server.exe` 并更新 Host 配置（如工具名有变化）。

## 回滚

1. 旧自建版完整 git 历史/内容备份：`C:\central\temp\github-mcp-migration-20261223\legacy-github-mcp.bundle`
   （旧 GitHub 仓库的 `main` 旧历史已在新仓库推送前留分支 `legacy-selfbuilt-20261223`）。
2. 旧 Host 配置：pi 的备份在 `~/.pi/agent/mcp.json.bak-20261223-github-official`；my-agent 改动在
   `kernel/mcp/policy.mjs` 与测试（可用 `git diff` 还原），`data/mcp.json` 的旧条目为
   `node .../node.exe C:/tools/github-mcp/src/server.mjs` + `GITHUB_VAULT_PATH`。
3. 回滚 = 恢复上述两个 Host 配置/代码并从备份 bundle 检出旧源码到 `C:\tools\github-mcp`（需重装旧 npm 依赖）。
