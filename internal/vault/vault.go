// Package vault reads the GitHub token from the local secrets vault file.
//
// The vault is a JSON object (e.g. C:/my/key/vault.json). The token is looked up
// in this order: env.GITHUB_MCP_TOKEN, github.token, github.GITHUB_MCP_TOKEN.
// Errors never include the vault path, vault contents or the token itself.
package vault

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"strings"
)

// Error is a vault error with a stable, machine-readable code.
type Error struct {
	Code    string
	Message string
}

func (e *Error) Error() string { return e.Code + ": " + e.Message }

func errf(code, message string) error { return &Error{Code: code, Message: message} }

// Token reads the vault file and returns the GitHub token. It opens the file
// fresh on every call, so token rotation takes effect without restarting.
func Token(path string) (string, error) {
	if strings.TrimSpace(path) == "" {
		return "", errf("GITHUB_VAULT_NOT_FOUND", "vault 文件不存在")
	}
	info, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return "", errf("GITHUB_VAULT_NOT_FOUND", "vault 文件不存在")
		}
		if errors.Is(err, fs.ErrPermission) {
			return "", errf("GITHUB_VAULT_UNREADABLE", "无法读取 vault 文件（权限不足）")
		}
		return "", errf("GITHUB_VAULT_UNREADABLE", "无法读取 vault 文件")
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return "", errf("GITHUB_VAULT_UNSAFE", "vault 不能是符号链接，必须是普通文件")
	}
	if !info.Mode().IsRegular() {
		return "", errf("GITHUB_VAULT_UNSAFE", "vault 必须是普通文件")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, fs.ErrPermission) {
			return "", errf("GITHUB_VAULT_UNREADABLE", "无法读取 vault 文件（权限不足）")
		}
		return "", errf("GITHUB_VAULT_UNREADABLE", "无法读取 vault 文件")
	}
	var root map[string]json.RawMessage
	if err := json.Unmarshal(data, &root); err != nil {
		// Never echo the JSON parser message: it can quote vault contents.
		return "", errf("GITHUB_VAULT_INVALID_JSON", "vault 文件不是合法 JSON")
	}
	if root == nil {
		return "", errf("GITHUB_VAULT_INVALID_JSON", "vault 根节点必须是对象")
	}
	return extractToken(root)
}

func extractToken(root map[string]json.RawMessage) (string, error) {
	raw, present := lookup(root, "env", "GITHUB_MCP_TOKEN")
	if !present {
		raw, present = lookup(root, "github", "token")
	}
	if !present {
		raw, present = lookup(root, "github", "GITHUB_MCP_TOKEN")
	}
	if !present {
		return "", errf("GITHUB_TOKEN_MISSING", "请在 vault.json 的 env.GITHUB_MCP_TOKEN 配置 GitHub token")
	}
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		return "", errf("GITHUB_TOKEN_MISSING", "请在 vault.json 的 env.GITHUB_MCP_TOKEN 配置 GitHub token")
	}
	token := strings.TrimSpace(s)
	if token == "" {
		return "", errf("GITHUB_TOKEN_MISSING", "请在 vault.json 的 env.GITHUB_MCP_TOKEN 配置 GitHub token")
	}
	for i := 0; i < len(token); i++ {
		if token[i] < 0x20 || token[i] == 0x7f {
			return "", errf("GITHUB_TOKEN_INVALID", "vault 中的 GitHub token 含非法控制字符")
		}
	}
	return token, nil
}

func lookup(root map[string]json.RawMessage, object, key string) (json.RawMessage, bool) {
	raw, ok := root[object]
	if !ok {
		return nil, false
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil || m == nil {
		return nil, false
	}
	val, ok := m[key]
	if !ok || string(val) == "null" {
		return nil, false
	}
	return val, true
}

// NewTokenProvider returns a per-request token provider backed by the vault at
// path. Each call re-reads the file; failures are returned as *Error.
func NewTokenProvider(path string) func() (string, error) {
	return func() (string, error) { return Token(path) }
}
