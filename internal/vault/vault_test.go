package vault

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeFile(t *testing.T, dir, name, content string) string {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatalf("write vault: %v", err)
	}
	return path
}

func codeOf(t *testing.T, err error) string {
	t.Helper()
	if err == nil {
		t.Fatal("expected error, got nil")
	}
	var ve *Error
	if !errors.As(err, &ve) {
		t.Fatalf("expected *vault.Error, got %T: %v", err, err)
	}
	return ve.Code
}

func TestTokenSources(t *testing.T) {
	cases := []struct {
		name string
		body string
		want string
	}{
		{"env primary", `{"env":{"GITHUB_MCP_TOKEN":"  ghp_env  "}}`, "ghp_env"},
		{"github token fallback", `{"github":{"token":"ghp_gh_token"}}`, "ghp_gh_token"},
		{"github upper fallback", `{"github":{"GITHUB_MCP_TOKEN":"github_pat_x"}}`, "github_pat_x"},
		{"env null falls back", `{"env":{"GITHUB_MCP_TOKEN":null},"github":{"token":"ghp_fallback"}}`, "ghp_fallback"},
		{"env wins over github", `{"env":{"GITHUB_MCP_TOKEN":"ghp_env"},"github":{"token":"ghp_gh"}}`, "ghp_env"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			p := writeFile(t, t.TempDir(), "vault.json", tc.body)
			got, err := Token(p)
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if got != tc.want {
				t.Fatalf("token = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestTokenErrors(t *testing.T) {
	dir := t.TempDir()
	cases := []struct {
		name string
		body string
		code string
	}{
		{"missing key", `{"env":{}}`, "GITHUB_TOKEN_MISSING"},
		{"empty token", `{"env":{"GITHUB_MCP_TOKEN":"   "}}`, "GITHUB_TOKEN_MISSING"},
		{"non-string token", `{"env":{"GITHUB_MCP_TOKEN":123}}`, "GITHUB_TOKEN_MISSING"},
		{"control char", `{"env":{"GITHUB_MCP_TOKEN":"ghp_bad\nline"}}`, "GITHUB_TOKEN_INVALID"},
		{"invalid json", `{"env":{"GITHUB_MCP_TOKEN":"ghp_secret"`, "GITHUB_VAULT_INVALID_JSON"},
		{"root array", `[]`, "GITHUB_VAULT_INVALID_JSON"},
		{"root null", `null`, "GITHUB_VAULT_INVALID_JSON"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			p := writeFile(t, dir, strings.ReplaceAll(tc.name, " ", "_")+".json", tc.body)
			_, err := Token(p)
			if got := codeOf(t, err); got != tc.code {
				t.Fatalf("code = %q, want %q (err: %v)", got, tc.code, err)
			}
			if strings.Contains(err.Error(), dir) || strings.Contains(err.Error(), "ghp_") {
				t.Fatalf("error leaks path or token: %v", err)
			}
		})
	}
}

func TestTokenNotObjectOrMissingOrUnsafe(t *testing.T) {
	dir := t.TempDir()
	if _, err := Token(filepath.Join(dir, "nope.json")); codeOf(t, err) != "GITHUB_VAULT_NOT_FOUND" {
		t.Fatalf("missing file: %v", err)
	}
	if _, err := Token(""); codeOf(t, err) != "GITHUB_VAULT_NOT_FOUND" {
		t.Fatalf("empty path: %v", err)
	}
	if _, err := Token(dir); codeOf(t, err) != "GITHUB_VAULT_UNSAFE" {
		t.Fatalf("directory: %v", err)
	}
	link := filepath.Join(dir, "link.json")
	target := writeFile(t, dir, "target.json", `{"env":{"GITHUB_MCP_TOKEN":"ghp_x"}}`)
	if err := os.Symlink(target, link); err == nil {
		if _, err := Token(link); codeOf(t, err) != "GITHUB_VAULT_UNSAFE" {
			t.Fatalf("symlink: %v", err)
		}
	} else {
		t.Logf("symlink not available on this system: %v", err)
	}
}

func TestProviderRotation(t *testing.T) {
	dir := t.TempDir()
	p := writeFile(t, dir, "vault.json", mustJSON(t, map[string]any{"env": map[string]string{"GITHUB_MCP_TOKEN": "ghp_first"}}))
	provider := NewTokenProvider(p)
	got, err := provider()
	if err != nil || got != "ghp_first" {
		t.Fatalf("first read = %q, %v", got, err)
	}
	if err := os.WriteFile(p, []byte(mustJSON(t, map[string]any{"env": map[string]string{"GITHUB_MCP_TOKEN": "ghp_second"}})), 0o600); err != nil {
		t.Fatal(err)
	}
	got, err = provider()
	if err != nil || got != "ghp_second" {
		t.Fatalf("second read = %q, %v (provider must re-read the vault each call)", got, err)
	}
}

func mustJSON(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}
