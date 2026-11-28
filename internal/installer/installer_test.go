package installer

import (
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
