package httpd

import (
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
)

func TestOuterMutationRouteInventory(t *testing.T) {
	r := NewRouterWithControl(config.Config{}, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, APIDeps{}, ControlDeps{})
	err := chi.Walk(r, func(method, route string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
		if !strings.HasPrefix(route, "/api/v1/") || method == "GET" || method == "HEAD" || method == "OPTIONS" {
			return nil
		}
		if _, ok := outerMutationManifest[method+" "+route]; !ok {
			t.Errorf("MISSING %s %s", method, route)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

// Every catalogued route must still exist in the router under the same
// pattern. A key that no longer matches, or that now resolves to a different
// live route after an upstream rename, would otherwise silently apply its
// mode to whatever later reuses that URL shape.
func TestOuterCatalogKeysResolveToLiveRoutes(t *testing.T) {
	r := NewRouterWithControl(config.Config{}, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, APIDeps{}, ControlDeps{})
	param := regexp.MustCompile(`\{[^}]+\}`)
	check := func(source, key string) {
		method, pattern, _ := strings.Cut(key, " ")
		rctx := chi.NewRouteContext()
		if !r.Match(rctx, method, param.ReplaceAllString(pattern, "x")) {
			t.Errorf("%s: STALE %s has no live route", source, key)
		} else if got := rctx.RoutePattern(); got != pattern {
			t.Errorf("%s: SHADOW %s resolves to live route %s %s", source, key, method, got)
		}
	}
	for key := range outerMutationManifest {
		check("outerMutationManifest", key)
	}
	for key := range outerDesktopRoutes {
		check("outer_desktop_routes.json", key)
	}
	var live []string
	if err := chi.Walk(r, func(_, route string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
		live = append(live, route)
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	for _, owner := range outerResourceRoutes {
		if !slices.ContainsFunc(live, func(route string) bool {
			return route == owner.Prefix || strings.HasPrefix(route, owner.Prefix+"/")
		}) {
			t.Errorf("outerResourceRoutes: STALE %s owns no live route", owner.Prefix)
		}
	}
	for action, control := range outerNativeControls {
		rctx := chi.NewRouteContext()
		if !r.Match(rctx, control.Method, "/api/v1"+strings.ReplaceAll(control.Path, "%s", "x")) {
			t.Errorf("outerNativeControls: STALE %s has no live route %s %s", action, control.Method, control.Path)
		} else if _, ok := outerMutationManifest[control.Method+" "+rctx.RoutePattern()]; !ok {
			t.Errorf("outerNativeControls: %s resolves to unclassified %s %s", action, control.Method, rctx.RoutePattern())
		}
	}
}
