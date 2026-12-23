package transport

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

type providerRoundTripFunc func(*http.Request) (*http.Response, error)

func (f providerRoundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestBearerAuthTransportProviderWithErrorAbortsRequest(t *testing.T) {
	sent := 0
	rt := &BearerAuthTransport{
		Transport: providerRoundTripFunc(func(req *http.Request) (*http.Response, error) {
			sent++
			return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader("{}")), Request: req}, nil
		}),
		TokenProviderWithError: func() (string, error) {
			return "", errors.New("GITHUB_VAULT_NOT_FOUND: vault 文件不存在")
		},
	}
	req := httptest.NewRequest(http.MethodGet, "https://api.github.com/user", nil)
	_, err := rt.RoundTrip(req)
	if err == nil || !strings.Contains(err.Error(), "GITHUB_VAULT_NOT_FOUND") {
		t.Fatalf("expected vault error, got %v", err)
	}
	if sent != 0 {
		t.Fatalf("request must not be sent when the token provider fails; sent=%d", sent)
	}
}

func TestBearerAuthTransportProviderWithErrorPerRequest(t *testing.T) {
	calls := 0
	var authHeaders []string
	rt := &BearerAuthTransport{
		Transport: providerRoundTripFunc(func(req *http.Request) (*http.Response, error) {
			authHeaders = append(authHeaders, req.Header.Get("Authorization"))
			return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader("{}")), Request: req}, nil
		}),
		// Static fields must lose to the error-returning provider.
		Token: "static-token",
		TokenProvider: func() string {
			return "ignored-provider"
		},
		TokenProviderWithError: func() (string, error) {
			calls++
			if calls == 1 {
				return "first-token", nil
			}
			return "second-token", nil
		},
	}
	for i := 0; i < 2; i++ {
		req := httptest.NewRequest(http.MethodGet, "https://api.github.com/user", nil)
		if _, err := rt.RoundTrip(req); err != nil {
			t.Fatalf("round trip %d: %v", i, err)
		}
	}
	if len(authHeaders) != 2 {
		t.Fatalf("expected 2 requests, got %d", len(authHeaders))
	}
	if authHeaders[0] != "Bearer first-token" || authHeaders[1] != "Bearer second-token" {
		t.Fatalf("provider must be read per request; got %v", authHeaders)
	}
}

func TestBearerAuthTransportProviderWithErrorEmptyToken(t *testing.T) {
	sent := 0
	rt := &BearerAuthTransport{
		Transport: providerRoundTripFunc(func(req *http.Request) (*http.Response, error) {
			sent++
			return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader("{}")), Request: req}, nil
		}),
		TokenProviderWithError: func() (string, error) { return "", nil },
	}
	req := httptest.NewRequest(http.MethodGet, "https://api.github.com/user", nil)
	if _, err := rt.RoundTrip(req); err == nil {
		t.Fatal("expected an error for an empty token")
	}
	if sent != 0 {
		t.Fatalf("request must not be sent for an empty token; sent=%d", sent)
	}
}
