package github

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	ghErrors "github.com/github/github-mcp-server/v2/pkg/errors"
	"github.com/github/github-mcp-server/v2/pkg/inventory"
	"github.com/github/github-mcp-server/v2/pkg/scopes"
	"github.com/github/github-mcp-server/v2/pkg/translations"
	"github.com/github/github-mcp-server/v2/pkg/utils"
	"github.com/google/go-github/v92/github"
	"github.com/google/jsonschema-go/jsonschema"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// ToolsetMetadata*ForLocal/These three tools are local compatibility additions for the
// previous self-built github-mcp: get_repo, list_repos, get_rate_limit.

type RepoOwner struct {
	Login     string `json:"login"`
	ID        int64  `json:"id,omitempty"`
	Type      string `json:"type,omitempty"`
	HTMLURL   string `json:"html_url,omitempty"`
	AvatarURL string `json:"avatar_url,omitempty"`
}

type RepoPermissions struct {
	Admin    bool `json:"admin"`
	Maintain bool `json:"maintain"`
	Push     bool `json:"push"`
	Triage   bool `json:"triage"`
	Pull     bool `json:"pull"`
}

// RepoInfo mirrors the normalized repository object of the previous github-mcp.
type RepoInfo struct {
	ID               int64            `json:"id"`
	FullName         string           `json:"full_name"`
	Name             string           `json:"name"`
	Owner            *RepoOwner       `json:"owner"`
	Private          bool             `json:"private"`
	Visibility       string           `json:"visibility"`
	Fork             bool             `json:"fork"`
	Archived         bool             `json:"archived"`
	DefaultBranch    string           `json:"default_branch"`
	Description      string           `json:"description"`
	HTMLURL          string           `json:"html_url"`
	Permissions      *RepoPermissions `json:"permissions"`
	HasIssues        *bool            `json:"has_issues,omitempty"`
	HasWiki          *bool            `json:"has_wiki,omitempty"`
	AllowSquashMerge *bool            `json:"allow_squash_merge,omitempty"`
	AllowMergeCommit *bool            `json:"allow_merge_commit,omitempty"`
	AllowRebaseMerge *bool            `json:"allow_rebase_merge,omitempty"`
	CreatedAt        string           `json:"created_at,omitempty"`
	UpdatedAt        string           `json:"updated_at,omitempty"`
	PushedAt         string           `json:"pushed_at,omitempty"`
	Size             int              `json:"size"`
	StargazersCount  int              `json:"stargazers_count"`
	ForksCount       int              `json:"forks_count"`
	OpenIssuesCount  int              `json:"open_issues_count"`
	Topics           []string         `json:"topics"`
}

func toRepoInfo(r *github.Repository) RepoInfo {
	if r == nil {
		return RepoInfo{Topics: []string{}}
	}
	out := RepoInfo{
		ID:               r.GetID(),
		FullName:         r.GetFullName(),
		Name:             r.GetName(),
		Private:          r.GetPrivate(),
		Visibility:       r.GetVisibility(),
		Fork:             r.GetFork(),
		Archived:         r.GetArchived(),
		DefaultBranch:    r.GetDefaultBranch(),
		Description:      r.GetDescription(),
		HTMLURL:          r.GetHTMLURL(),
		HasIssues:        r.HasIssues,
		HasWiki:          r.HasWiki,
		AllowSquashMerge: r.AllowSquashMerge,
		AllowMergeCommit: r.AllowMergeCommit,
		AllowRebaseMerge: r.AllowRebaseMerge,
		Size:             r.GetSize(),
		StargazersCount:  r.GetStargazersCount(),
		ForksCount:       r.GetForksCount(),
		OpenIssuesCount:  r.GetOpenIssuesCount(),
		Topics:           append([]string{}, r.Topics...),
	}
	if out.Visibility == "" {
		if out.Private {
			out.Visibility = "private"
		} else {
			out.Visibility = "public"
		}
	}
	if owner := r.Owner; owner != nil {
		out.Owner = &RepoOwner{
			Login:     owner.GetLogin(),
			ID:        owner.GetID(),
			Type:      owner.GetType(),
			HTMLURL:   owner.GetHTMLURL(),
			AvatarURL: owner.GetAvatarURL(),
		}
	}
	if p := r.Permissions; p != nil {
		out.Permissions = &RepoPermissions{
			Admin:    p.GetAdmin(),
			Maintain: p.GetMaintain(),
			Push:     p.GetPush(),
			Triage:   p.GetTriage(),
			Pull:     p.GetPull(),
		}
	}
	if r.CreatedAt != nil {
		out.CreatedAt = r.CreatedAt.Format(time.RFC3339)
	}
	if r.UpdatedAt != nil {
		out.UpdatedAt = r.UpdatedAt.Format(time.RFC3339)
	}
	if r.PushedAt != nil {
		out.PushedAt = r.PushedAt.Format(time.RFC3339)
	}
	return out
}

// LocalPagination is the pagination block returned by list_repos.
type LocalPagination struct {
	Page     int  `json:"page"`
	PerPage  int  `json:"per_page"`
	HasNext  bool `json:"has_next"`
	NextPage *int `json:"next_page"`
	Complete bool `json:"complete"`
}

type ListReposOutput struct {
	Items      []RepoInfo      `json:"items"`
	Pagination LocalPagination `json:"pagination"`
}

// RateInfo is one resource entry returned by get_rate_limit.
type RateInfo struct {
	Limit     int    `json:"limit"`
	Remaining int    `json:"remaining"`
	Used      int    `json:"used"`
	Reset     int64  `json:"reset"`
	ResetAt   string `json:"reset_at,omitempty"`
	Resource  string `json:"resource,omitempty"`
}

type RateLimitOutput struct {
	Resources map[string]RateInfo `json:"resources"`
	Rate      *RateInfo           `json:"rate"`
}

type GetRepoInput struct {
	Owner string `json:"owner"`
	Repo  string `json:"repo"`
}

type ListReposInput struct {
	Owner     string `json:"owner,omitempty"`
	OwnerType string `json:"owner_type,omitempty"`
	Type      string `json:"type,omitempty"`
	Sort      string `json:"sort,omitempty"`
	Page      *int   `json:"page,omitempty"`
	PerPage   *int   `json:"perPage,omitempty"`
}

type GetRateLimitInput struct{}

func ownerRepoProperties() map[string]*jsonschema.Schema {
	return map[string]*jsonschema.Schema{
		"owner": {Type: "string", Description: "Repository owner"},
		"repo":  {Type: "string", Description: "Repository name"},
	}
}

// GetRepo creates a tool that returns repository metadata including permissions.
func GetRepo(t translations.TranslationHelperFunc) inventory.ServerTool {
	return NewTool[GetRepoInput, RepoInfo](
		ToolsetMetadataRepos,
		mcp.Tool{
			Name:        "get_repo",
			Description: t("TOOL_GET_REPO_DESCRIPTION", "Get repository metadata: default branch, visibility, permissions for the current token, merge settings, stats and topics."),
			Annotations: &mcp.ToolAnnotations{
				Title:        t("TOOL_GET_REPO_USER_TITLE", "Get repository details"),
				ReadOnlyHint: true,
			},
			InputSchema: &jsonschema.Schema{
				Type:       "object",
				Properties: ownerRepoProperties(),
				Required:   []string{"owner", "repo"},
			},
		},
		scopes.PublicRead(scopes.Repo),
		func(ctx context.Context, deps ToolDependencies, _ *mcp.CallToolRequest, input GetRepoInput) (*mcp.CallToolResult, RepoInfo, error) {
			if input.Owner == "" {
				return utils.NewToolResultError("missing required parameter: owner"), RepoInfo{}, nil
			}
			if input.Repo == "" {
				return utils.NewToolResultError("missing required parameter: repo"), RepoInfo{}, nil
			}
			client, err := deps.GetClient(ctx)
			if err != nil {
				return utils.NewToolResultErrorFromErr("failed to get GitHub client", err), RepoInfo{}, nil
			}
			repo, resp, err := client.Repositories.Get(ctx, input.Owner, input.Repo)
			if err != nil {
				return ghErrors.NewGitHubAPIErrorResponse(ctx, "failed to get repository", resp, err), RepoInfo{}, nil
			}
			if resp != nil && resp.Body != nil {
				defer func() { _ = resp.Body.Close() }()
			}
			info := toRepoInfo(repo)
			r, err := json.Marshal(info)
			if err != nil {
				return nil, RepoInfo{}, fmt.Errorf("failed to marshal response: %w", err)
			}
			return utils.NewToolResultText(string(r)), info, nil
		},
	)
}

var (
	listReposAuthTypes = []string{"all", "owner", "public", "private", "member"}
	listReposUserTypes = []string{"all", "owner", "member"}
	listReposOrgTypes  = []string{"all", "public", "private", "forks", "sources", "member"}
)

func containsString(values []string, value string) bool {
	for _, v := range values {
		if v == value {
			return true
		}
	}
	return false
}

// ListRepos creates a tool that lists repositories for the authenticated user,
// a user, or an organization (same routing rules as the previous github-mcp).
func ListRepos(t translations.TranslationHelperFunc) inventory.ServerTool {
	return NewTool[ListReposInput, ListReposOutput](
		ToolsetMetadataRepos,
		mcp.Tool{
			Name:        "list_repos",
			Description: t("TOOL_LIST_REPOS_DESCRIPTION", "List repositories (paged). Without owner: repositories visible to the authenticated user. With owner: user or organization repositories; owner_type auto detects via GET /users/{owner}. type allowed depends on endpoint."),
			Annotations: &mcp.ToolAnnotations{
				Title:        t("TOOL_LIST_REPOS_USER_TITLE", "List repositories"),
				ReadOnlyHint: true,
			},
			InputSchema: &jsonschema.Schema{
				Type: "object",
				Properties: map[string]*jsonschema.Schema{
					"owner":      {Type: "string", Description: "Optional user or organization login; omit for the authenticated user's repositories"},
					"owner_type": {Type: "string", Description: "Only with owner: auto (default), user, or organization", Enum: []any{"auto", "user", "organization"}},
					"type":       {Type: "string", Description: "Repository type filter; allowed values depend on endpoint (authenticated: all/owner/public/private/member; user: all/owner/member; org: all/public/private/forks/sources/member)", Enum: []any{"all", "owner", "public", "private", "member", "forks", "sources"}},
					"sort":       {Type: "string", Description: "Sort field for endpoints that support it", Enum: []any{"created", "updated", "pushed", "full_name"}},
					"page":       {Type: "number", Description: "Page number for pagination (min 1)", Minimum: new(1.0)},
					"perPage":    {Type: "number", Description: "Results per page for pagination (min 1, max 100)", Minimum: new(1.0), Maximum: new(100.0)},
				},
			},
		},
		scopes.PublicRead(scopes.Repo),
		func(ctx context.Context, deps ToolDependencies, _ *mcp.CallToolRequest, input ListReposInput) (*mcp.CallToolResult, ListReposOutput, error) {
			var empty ListReposOutput
			page, perPage := 1, 30
			if input.Page != nil {
				page = *input.Page
			}
			if input.PerPage != nil {
				perPage = *input.PerPage
			}
			if page < 1 {
				return utils.NewToolResultError("invalid page: must be >= 1"), empty, nil
			}
			if perPage < 1 || perPage > 100 {
				return utils.NewToolResultError("invalid perPage: must be between 1 and 100"), empty, nil
			}
			listOpts := github.ListOptions{Page: page, PerPage: perPage}
			owner := strings.TrimSpace(input.Owner)
			ownerType := input.OwnerType
			if ownerType == "" {
				ownerType = "auto"
			}
			if owner == "" && ownerType != "auto" {
				return utils.NewToolResultError("owner_type can only be used when owner is provided"), empty, nil
			}
			sortField := input.Sort
			if sortField != "" && !containsString([]string{"created", "updated", "pushed", "full_name"}, sortField) {
				return utils.NewToolResultError("invalid sort: must be one of created, updated, pushed, full_name"), empty, nil
			}

			client, err := deps.GetClient(ctx)
			if err != nil {
				return utils.NewToolResultErrorFromErr("failed to get GitHub client", err), empty, nil
			}

			var (
				repos []*github.Repository
				resp  *github.Response
			)
			if owner == "" {
				if input.Type != "" && !containsString(listReposAuthTypes, input.Type) {
					return utils.NewToolResultError("invalid type for authenticated user repositories: allowed all, owner, public, private, member"), empty, nil
				}
				opts := &github.RepositoryListByAuthenticatedUserOptions{
					Type:        input.Type,
					Sort:        sortField,
					ListOptions: listOpts,
				}
				if input.Type == "" {
					opts.Affiliation = "owner,collaborator,organization_member"
				}
				repos, resp, err = client.Repositories.ListByAuthenticatedUser(ctx, opts)
			} else {
				resolved := ownerType
				if resolved == "auto" {
					profile, userResp, userErr := client.Users.Get(ctx, owner)
					if userErr != nil {
						return ghErrors.NewGitHubAPIErrorResponse(ctx, "failed to resolve owner type", userResp, userErr), empty, nil
					}
					if userResp != nil && userResp.Body != nil {
						defer func() { _ = userResp.Body.Close() }()
					}
					switch profile.GetType() {
					case "User":
						resolved = "user"
					case "Organization":
						resolved = "organization"
					default:
						return utils.NewToolResultError(fmt.Sprintf("GITHUB_OWNER_TYPE_UNKNOWN: cannot determine whether %q is a user or organization; pass owner_type explicitly", owner)), empty, nil
					}
				}
				switch resolved {
				case "user":
					if input.Type != "" && !containsString(listReposUserTypes, input.Type) {
						return utils.NewToolResultError("invalid type for user repositories: allowed all, owner, member"), empty, nil
					}
					opts := &github.RepositoryListByUserOptions{
						Type:        input.Type,
						Sort:        sortField,
						ListOptions: listOpts,
					}
					repos, resp, err = client.Repositories.ListByUser(ctx, owner, opts)
				case "organization":
					if input.Type != "" && !containsString(listReposOrgTypes, input.Type) {
						return utils.NewToolResultError("invalid type for organization repositories: allowed all, public, private, forks, sources, member"), empty, nil
					}
					opts := &github.RepositoryListByOrgOptions{
						Type:        input.Type,
						Sort:        sortField,
						ListOptions: listOpts,
					}
					repos, resp, err = client.Repositories.ListByOrg(ctx, owner, opts)
				default:
					return utils.NewToolResultError("invalid owner_type: must be auto, user, or organization"), empty, nil
				}
			}
			if err != nil {
				return ghErrors.NewGitHubAPIErrorResponse(ctx, "failed to list repositories", resp, err), empty, nil
			}
			items := make([]RepoInfo, 0, len(repos))
			for _, r := range repos {
				items = append(items, toRepoInfo(r))
			}
			hasNext := resp != nil && resp.NextPage > 0
			pg := LocalPagination{Page: page, PerPage: perPage, HasNext: hasNext, Complete: !hasNext}
			if hasNext {
				next := resp.NextPage
				pg.NextPage = &next
			}
			out := ListReposOutput{Items: items, Pagination: pg}
			r, err := json.Marshal(out)
			if err != nil {
				return nil, empty, fmt.Errorf("failed to marshal response: %w", err)
			}
			return utils.NewToolResultText(string(r)), out, nil
		},
	)
}

func rateInfoFrom(r *github.Rate) RateInfo {
	info := RateInfo{Limit: r.Limit, Remaining: r.Remaining, Used: r.Used, Reset: r.Reset.Unix(), Resource: r.Resource}
	if info.Reset > 0 {
		info.ResetAt = time.Unix(info.Reset, 0).UTC().Format(time.RFC3339)
	}
	return info
}

// GetRateLimit creates a tool that returns the current token's rate limits.
func GetRateLimit(t translations.TranslationHelperFunc) inventory.ServerTool {
	return NewTool[GetRateLimitInput, RateLimitOutput](
		ToolsetMetadataContext,
		mcp.Tool{
			Name:        "get_rate_limit",
			Description: t("TOOL_GET_RATE_LIMIT_DESCRIPTION", "Get the GitHub API rate limit status for the current token: remaining quota and reset time per resource, plus rate = resources.core."),
			Annotations: &mcp.ToolAnnotations{
				Title:        t("TOOL_GET_RATE_LIMIT_USER_TITLE", "Get GitHub API rate limits"),
				ReadOnlyHint: true,
			},
			InputSchema: &jsonschema.Schema{Type: "object", Properties: map[string]*jsonschema.Schema{}},
		},
		scopes.NoScopes(),
		func(ctx context.Context, deps ToolDependencies, _ *mcp.CallToolRequest, _ GetRateLimitInput) (*mcp.CallToolResult, RateLimitOutput, error) {
			var empty RateLimitOutput
			client, err := deps.GetClient(ctx)
			if err != nil {
				return utils.NewToolResultErrorFromErr("failed to get GitHub client", err), empty, nil
			}
			limits, resp, err := client.RateLimit.Get(ctx)
			if err != nil {
				return ghErrors.NewGitHubAPIErrorResponse(ctx, "failed to get rate limits", resp, err), empty, nil
			}
			if resp != nil && resp.Body != nil {
				defer func() { _ = resp.Body.Close() }()
			}
			out := RateLimitOutput{Resources: map[string]RateInfo{}}
			add := func(name string, rate *github.Rate) {
				if rate == nil {
					return
				}
				out.Resources[name] = rateInfoFrom(rate)
			}
			add("core", limits.Core)
			add("search", limits.Search)
			add("graphql", limits.GraphQL)
			add("integration_manifest", limits.IntegrationManifest)
			add("source_import", limits.SourceImport)
			add("code_scanning_upload", limits.CodeScanningUpload)
			add("actions_runner_registration", limits.ActionsRunnerRegistration)
			add("scim", limits.SCIM)
			add("dependency_snapshots", limits.DependencySnapshots)
			add("code_search", limits.CodeSearch)
			add("audit_log", limits.AuditLog)
			add("dependency_sbom", limits.DependencySBOM)
			if core, ok := out.Resources["core"]; ok {
				c := core
				out.Rate = &c
			}
			r, err := json.Marshal(out)
			if err != nil {
				return nil, empty, fmt.Errorf("failed to marshal response: %w", err)
			}
			return utils.NewToolResultText(string(r)), out, nil
		},
	)
}
