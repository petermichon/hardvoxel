package cli

import (
	"os"
	"path/filepath"
	"testing"
)

func TestParseArgs(t *testing.T) {
	flags, positional, err := ParseArgs([]string{
		"admin", "token", "create", "--name", "ci", "--scopes", "deploy",
		"--no-expiry", "--json",
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(positional) != 3 || positional[0] != "admin" {
		t.Fatalf("positional = %#v", positional)
	}
	if flags.Name != "ci" || flags.Scopes != "deploy" || !flags.JSON {
		t.Fatalf("flags = %#v", flags)
	}
	if flags.ExpiresInDays != nil {
		t.Fatal("--no-expiry should clear the expiry")
	}
}

func TestNormalizeURL(t *testing.T) {
	value, err := NormalizeURL("deploy.example.com")
	if err != nil || value != "https://deploy.example.com" {
		t.Fatalf("value = %q, err = %v", value, err)
	}
	if _, err := NormalizeURL("ftp://example.com"); err == nil {
		t.Fatal("expected an unsupported scheme error")
	}
}

func TestConfigRoundTrip(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.json")
	t.Setenv("HARDVOXEL_CONFIG", path)
	config := ClientConfig{
		Default: "prod",
		Servers: map[string]Server{
			"prod": {URL: "https://deploy.example.com", Token: "hv_test", SSH: "deploy@example.com"},
		},
	}
	if err := WriteClientConfig(config); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("mode = %o", info.Mode().Perm())
	}
	loaded, err := ReadClientConfig()
	if err != nil {
		t.Fatal(err)
	}
	if loaded.Default != "prod" || loaded.Servers["prod"].Token != "hv_test" {
		t.Fatalf("loaded = %#v", loaded)
	}
}
