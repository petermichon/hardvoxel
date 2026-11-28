package state

import (
	"path/filepath"
	"testing"
	"time"

	"github.com/petermichon/hardvoxel/internal/auth"
	"github.com/petermichon/hardvoxel/internal/config"
)

func testSpec() config.Config {
	return config.Config{
		Version: 1,
		Project: "my-app",
		Services: map[string]config.Service{
			"web": {Image: "nginx:1.27-alpine", Restart: "unless-stopped", Strategy: "rolling"},
		},
	}
}

func openTest(t *testing.T) *Store {
	t.Helper()
	store, err := Open(filepath.Join(t.TempDir(), "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { store.Close() })
	return store
}

func TestApplyProjectAndLatestSucceeded(t *testing.T) {
	store := openTest(t)
	deployment, err := store.ApplyProject("my-app", testSpec())
	if err != nil {
		t.Fatal(err)
	}
	project, err := store.GetProject("my-app")
	if err != nil || project == nil {
		t.Fatalf("project = %v, err = %v", project, err)
	}
	if project.Spec.Project != "my-app" {
		t.Fatalf("spec = %#v", project.Spec)
	}

	latest, err := store.LatestSucceededDeployment("my-app")
	if err != nil || latest != nil {
		t.Fatalf("unexpected latest: %v %v", latest, err)
	}
	if err := store.UpdateDeployment(deployment.ID, "succeeded", nil); err != nil {
		t.Fatal(err)
	}
	latest, err = store.LatestSucceededDeployment("my-app")
	if err != nil || latest == nil || latest.ID != deployment.ID {
		t.Fatalf("latest = %v, err = %v", latest, err)
	}
}

func TestDeploymentRetention(t *testing.T) {
	store := openTest(t)
	first, _ := store.ApplyProject("my-app", testSpec())
	_ = store.UpdateDeployment(first.ID, "succeeded", nil)
	second, _ := store.ApplyProject("my-app", testSpec())
	_ = store.UpdateDeployment(second.ID, "succeeded", nil)
	third, _ := store.ApplyProject("my-app", testSpec())

	removed, err := store.PruneDeployments("my-app", 2, 30, time.Now().Add(31*24*time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if removed != 1 {
		t.Fatalf("removed = %d", removed)
	}
	if deployment, _ := store.GetDeployment(first.ID); deployment != nil {
		t.Fatal("first deployment should be pruned")
	}
	if deployment, _ := store.GetDeployment(second.ID); deployment == nil {
		t.Fatal("second deployment should remain")
	}
	if deployment, _ := store.GetDeployment(third.ID); deployment == nil {
		t.Fatal("pending deployment should remain")
	}
}

func TestAuditRetention(t *testing.T) {
	store := openTest(t)
	for _, action := range []string{"first", "second", "third"} {
		if err := store.RecordAudit(nil, action, nil, nil); err != nil {
			t.Fatal(err)
		}
	}
	if err := store.PruneAudit(2, 90, time.Now()); err != nil {
		t.Fatal(err)
	}
	events, err := store.ListAudit(10)
	if err != nil {
		t.Fatal(err)
	}
	if len(events) != 2 || events[0].Action != "third" {
		t.Fatalf("events = %#v", events)
	}
}

func TestTokens(t *testing.T) {
	store := openTest(t)
	token, err := auth.CreateTokenRecord("test", []string{"read"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.CreateToken(token); err != nil {
		t.Fatal(err)
	}
	found, err := store.FindToken(token.ID)
	if err != nil || found == nil || found.Name != "test" {
		t.Fatalf("found = %#v, err = %v", found, err)
	}
	if err := store.RevokeToken(token.ID); err != nil {
		t.Fatal(err)
	}
	found, _ = store.FindToken(token.ID)
	if found.RevokedAt == nil {
		t.Fatal("token should be revoked")
	}
}

func TestNewerSchemaRefused(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.db")
	store, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.db.Exec("UPDATE meta SET value = '99' WHERE key = 'schema_version'"); err != nil {
		t.Fatal(err)
	}
	store.Close()
	if _, err := Open(path); err == nil {
		t.Fatal("expected a newer schema error")
	}
}
