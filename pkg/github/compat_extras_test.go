package github

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/github/github-mcp-server/v2/pkg/inventory"
	"github.com/github/github-mcp-server/v2/pkg/translations"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func invokeCompatTool(t *testing.T, serverTool inventory.ServerTool, client *http.Client, args map[string]any) *mcp.CallToolResult {
	t.Helper()
	deps := BaseDeps{Client: mustNewGHClient(t, client), Obsv: stubExporters()}
	handler := serverTool.Handler(deps)
	request := createMCPRequest(args)
	result, err := handler(ContextWithDeps(context.Background(), deps), &request)
	require.NoError(t, err)
	require.NotNil(t, result)
	return result
}

func textOf(t *testing.T, result *mcp.CallToolResult) string {
	t.Helper()
	require.Falsef(t, result.IsError, "tool returned error: %v", result.Content)
	return getTextResult(t, result).Text
}

func Test_GetRepoCompat(t *testing.T) {
	serverTool := GetRepo(translations.NullTranslationHelper)
	assert.Equal(t, "get_repo", serverTool.Tool.Name)
	require.NotNil(t, serverTool.Tool.Annotations)
	assert.True(t, serverTool.Tool.Annotations.ReadOnlyHint)

	client := MockHTTPClientWithHandlers(map[string]http.HandlerFunc{
		"GET /repos/{owner}/{repo}": func(w http.ResponseWriter, _ *http.Request) {
			_, _ = w.Write([]byte(`{"id":42,"full_name":"acme/widget","name":"widget","private":true,"visibility":"private","default_branch":"main","description":"demo","html_url":"https://github.com/acme/widget","permissions":{"admin":true,"maintain":false,"push":true,"triage":false,"pull":true},"owner":{"login":"acme","id":7,"type":"Organization"},"topics":["a","b"]}`))
		},
	})
	result := invokeCompatTool(t, serverTool, client, map[string]any{"owner": "acme", "repo": "widget"})
	var got RepoInfo
	require.NoError(t, json.Unmarshal([]byte(textOf(t, result)), &got))
	assert.Equal(t, "acme/widget", got.FullName)
	assert.Equal(t, "main", got.DefaultBranch)
	assert.Equal(t, "private", got.Visibility)
	require.NotNil(t, got.Permissions)
	assert.True(t, got.Permissions.Admin)
	assert.False(t, got.Permissions.Maintain)
	require.NotNil(t, got.Owner)
	assert.Equal(t, "acme", got.Owner.Login)
	assert.Equal(t, []string{"a", "b"}, got.Topics)

	missing := invokeCompatTool(t, serverTool, client, map[string]any{"repo": "widget"})
	assert.True(t, missing.IsError)
	assert.Contains(t, getErrorResult(t, missing).Text, "missing required parameter: owner")
}

func Test_ListReposCompat(t *testing.T) {
	serverTool := ListRepos(translations.NullTranslationHelper)
	assert.Equal(t, "list_repos", serverTool.Tool.Name)

	t.Run("authenticated user with next page", func(t *testing.T) {
		client := MockHTTPClientWithHandlers(map[string]http.HandlerFunc{
			"GET /user/repos": func(w http.ResponseWriter, r *http.Request) {
				assert.Equal(t, "owner,collaborator,organization_member", r.URL.Query().Get("affiliation"))
				w.Header().Set("Link", `<https://api.github.com/user/repos?page=2>; rel="next"`)
				_, _ = w.Write([]byte(`[{"id":1,"full_name":"me/one","name":"one"}]`))
			},
		})
		result := invokeCompatTool(t, serverTool, client, map[string]any{"page": 1})
		var got ListReposOutput
		require.NoError(t, json.Unmarshal([]byte(textOf(t, result)), &got))
		require.Len(t, got.Items, 1)
		assert.Equal(t, "me/one", got.Items[0].FullName)
		assert.True(t, got.Pagination.HasNext)
		require.NotNil(t, got.Pagination.NextPage)
		assert.Equal(t, 2, *got.Pagination.NextPage)
		assert.False(t, got.Pagination.Complete)
	})

	t.Run("owner user", func(t *testing.T) {
		client := MockHTTPClientWithHandlers(map[string]http.HandlerFunc{
			"GET /users/alice/repos": func(w http.ResponseWriter, r *http.Request) {
				_, _ = w.Write([]byte(`[{"id":2,"full_name":"alice/two","name":"two"}]`))
			},
		})
		result := invokeCompatTool(t, serverTool, client, map[string]any{"owner": "alice", "owner_type": "user"})
		var got ListReposOutput
		require.NoError(t, json.Unmarshal([]byte(textOf(t, result)), &got))
		require.Len(t, got.Items, 1)
		assert.Equal(t, "alice/two", got.Items[0].FullName)
		assert.False(t, got.Pagination.HasNext)
	})

	t.Run("owner auto org detection", func(t *testing.T) {
		client := MockHTTPClientWithHandlers(map[string]http.HandlerFunc{
			"GET /users/{username}": func(w http.ResponseWriter, _ *http.Request) {
				_, _ = w.Write([]byte(`{"login":"acme","id":7,"type":"Organization"}`))
			},
			"GET /orgs/{org}/repos": func(w http.ResponseWriter, _ *http.Request) {
				_, _ = w.Write([]byte(`[{"id":3,"full_name":"acme/three","name":"three"}]`))
			},
		})
		result := invokeCompatTool(t, serverTool, client, map[string]any{"owner": "acme"})
		var got ListReposOutput
		require.NoError(t, json.Unmarshal([]byte(textOf(t, result)), &got))
		require.Len(t, got.Items, 1)
		assert.Equal(t, "acme/three", got.Items[0].FullName)
	})

	t.Run("invalid type for org rejected before request", func(t *testing.T) {
		client := MockHTTPClientWithHandlers(map[string]http.HandlerFunc{
			"GET /orgs/{org}/repos": func(w http.ResponseWriter, _ *http.Request) {
				t.Fatal("request must not be sent for an invalid type")
			},
		})
		result := invokeCompatTool(t, serverTool, client, map[string]any{
			"owner": "acme", "owner_type": "organization", "type": "owner",
		})
		assert.True(t, result.IsError)
		assert.Contains(t, getErrorResult(t, result).Text, "invalid type for organization repositories")
	})

	t.Run("owner_type without owner rejected", func(t *testing.T) {
		client := MockHTTPClientWithHandlers(map[string]http.HandlerFunc{
			"": func(http.ResponseWriter, *http.Request) { t.Fatal("must not send requests") },
		})
		result := invokeCompatTool(t, serverTool, client, map[string]any{"owner_type": "user"})
		assert.True(t, result.IsError)
		assert.Contains(t, getErrorResult(t, result).Text, "owner_type can only be used when owner is provided")
	})
}

func Test_GetRateLimitCompat(t *testing.T) {
	serverTool := GetRateLimit(translations.NullTranslationHelper)
	assert.Equal(t, "get_rate_limit", serverTool.Tool.Name)
	client := MockHTTPClientWithHandlers(map[string]http.HandlerFunc{
		"GET /rate_limit": func(w http.ResponseWriter, _ *http.Request) {
			_, _ = w.Write([]byte(`{"resources":{"core":{"limit":5000,"remaining":4999,"used":1,"reset":1700000000,"resource":"core"},"search":{"limit":30,"remaining":30,"used":0,"reset":1700000060,"resource":"search"}}}`))
		},
	})
	result := invokeCompatTool(t, serverTool, client, map[string]any{})
	var got RateLimitOutput
	require.NoError(t, json.Unmarshal([]byte(textOf(t, result)), &got))
	core, ok := got.Resources["core"]
	require.True(t, ok)
	assert.Equal(t, 5000, core.Limit)
	assert.Equal(t, 4999, core.Remaining)
	assert.NotEmpty(t, core.ResetAt)
	require.NotNil(t, got.Rate)
	assert.Equal(t, 5000, got.Rate.Limit)
	search, ok := got.Resources["search"]
	require.True(t, ok)
	assert.Equal(t, 30, search.Limit)
}
