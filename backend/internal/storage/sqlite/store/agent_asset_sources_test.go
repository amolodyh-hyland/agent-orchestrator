package store_test

import (
	"context"
	"reflect"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestAgentAssetSourcesPersistAndClear(t *testing.T) {
	store := newTestStore(t)
	ctx := context.Background()
	if err := store.SetSessionRetentionDays(ctx, 123, time.Now().UTC()); err != nil {
		t.Fatal(err)
	}
	for _, sources := range [][]string{{"/live/.claude", ".agents"}, {}} {
		if err := store.SetAgentAssetSources(ctx, sources, time.Now().UTC()); err != nil {
			t.Fatal(err)
		}
		settings, err := store.GetAppSettings(ctx)
		if err != nil || !reflect.DeepEqual(settings.AgentAssetSources, sources) || settings.SessionRetentionDays != 123 {
			t.Fatalf("settings=%+v err=%v", settings, err)
		}
	}
}

func TestProjectAgentAssetSourcesIsolationAndRemoval(t *testing.T) {
	store := newTestStore(t)
	ctx := context.Background()
	defaults := []string{"/synthetic/global/.claude"}
	if err := store.SetAgentAssetSources(ctx, defaults, time.Now().UTC()); err != nil {
		t.Fatal(err)
	}
	betaSources := []string{"/synthetic/beta/.agents"}
	for _, project := range []domain.ProjectRecord{
		{ID: "alpha", Kind: domain.ProjectKindScratch, Config: domain.ProjectConfig{SessionPrefix: "preserved"}, RegisteredAt: time.Now()},
		{ID: "beta", Kind: domain.ProjectKindScratch, Config: domain.ProjectConfig{AgentAssetSources: &betaSources}, RegisteredAt: time.Now()},
	} {
		if err := store.UpsertProject(ctx, project); err != nil {
			t.Fatal(err)
		}
	}
	for _, sources := range []*[]string{new([]string{"/synthetic/alpha/.claude"}), new([]string{"/synthetic/edited/.agents"}), new([]string{}), nil} {
		alpha, found, err := store.GetProject(ctx, "alpha")
		if err != nil || !found {
			t.Fatalf("read alpha: found=%v err=%v", found, err)
		}
		alpha.Config.AgentAssetSources = sources
		if updated, err := store.UpdateProjectConfig(ctx, "alpha", alpha.Config); err != nil || !updated {
			t.Fatalf("save alpha: updated=%v err=%v", updated, err)
		}
		alpha, _, err = store.GetProject(ctx, "alpha")
		if err != nil || !reflect.DeepEqual(alpha.Config.AgentAssetSources, sources) || alpha.Config.SessionPrefix != "preserved" {
			t.Fatalf("project override round trip: config=%+v err=%v", alpha.Config, err)
		}
		beta, _, err := store.GetProject(ctx, "beta")
		if err != nil || !reflect.DeepEqual(beta.Config.AgentAssetSources, &betaSources) {
			t.Fatalf("other project changed: config=%+v err=%v", beta.Config, err)
		}
		settings, err := store.GetAppSettings(ctx)
		if err != nil || !reflect.DeepEqual(settings.AgentAssetSources, defaults) {
			t.Fatalf("global defaults changed: settings=%+v err=%v", settings, err)
		}
	}
}

func TestSessionRetentionPreservesAgentAssetSources(t *testing.T) {
	store := newTestStore(t)
	ctx := context.Background()
	sources := []string{"/live/.claude", "/live/.agents"}
	if err := store.SetAgentAssetSources(ctx, sources, time.Now().UTC()); err != nil {
		t.Fatal(err)
	}
	for _, days := range []int{30, 0} {
		if err := store.SetSessionRetentionDays(ctx, days, time.Now().UTC()); err != nil {
			t.Fatal(err)
		}
		settings, err := store.GetAppSettings(ctx)
		if err != nil || settings.SessionRetentionDays != days || !reflect.DeepEqual(settings.AgentAssetSources, sources) {
			t.Fatalf("settings=%+v err=%v", settings, err)
		}
	}
}
