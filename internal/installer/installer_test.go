package installer

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func rootDir(t *testing.T) string {
	t.Helper()
	dir, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestInstallerSyntax(t *testing.T) {
	root := rootDir(t)
	for _, script := range []string{"install.sh", "test/e2e.sh"} {
		command := exec.Command("bash", "-n", script)
		command.Dir = root
		if output, err := command.CombinedOutput(); err != nil {
			t.Fatalf("%s: %s", script, output)
		}
	}
}

func TestInstallerUsesGoReleases(t *testing.T) {
	root := rootDir(t)
	data, err := os.ReadFile(filepath.Join(root, "install.sh"))
	if err != nil {
		t.Fatal(err)
	}
	script := string(data)
	for _, expected := range []string{
		"HARDVOXEL_BIN_DIR",
		"HARDVOXEL_SHA256",
		"HARDVOXEL_CADDY_PROFILE",
		"hardvoxel_${RELEASE_VERSION}_linux_${CADDY_ARCH}.tar.gz",
		"${CURRENT_LINK}/bin/hardvoxel",
		"hardvoxel-daemon",
		"hardvoxel\" backup",
	} {
		if !strings.Contains(script, expected) {
			t.Fatalf("install.sh is missing %q", expected)
		}
	}
	if strings.Contains(script, "npm") || strings.Contains(script, "node/bin") {
		t.Fatal("install.sh still references Node")
	}
}

func TestCaddyProfiles(t *testing.T) {
	root := rootDir(t)
	for _, name := range []string{"production", "internal", "pebble"} {
		path := filepath.Join(root, "deploy", "caddy", name+".json")
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		var config struct {
			Admin struct {
				Listen string `json:"listen"`
			} `json:"admin"`
			Apps struct {
				TLS  map[string]any `json:"tls"`
				HTTP struct {
					Servers map[string]struct {
						Routes []struct {
							ID string `json:"@id"`
						} `json:"routes"`
					} `json:"servers"`
				} `json:"http"`
			} `json:"apps"`
		}
		if err := json.Unmarshal(data, &config); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if config.Admin.Listen != "unix//run/hardvoxel-caddy/admin.sock" {
			t.Fatalf("%s: admin listen = %q", name, config.Admin.Listen)
		}
		routes := config.Apps.HTTP.Servers["srv0"].Routes
		if len(routes) != 2 || routes[0].ID != "hardvoxel-control" || routes[1].ID != "hardvoxel-apps" {
			t.Fatalf("%s: routes = %#v", name, routes)
		}
		if name != "production" && len(config.Apps.TLS) == 0 {
			t.Fatalf("%s: missing tls automation", name)
		}
	}
}
