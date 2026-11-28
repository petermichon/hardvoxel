package runtime

import (
	"reflect"
	"testing"
)

func TestNames(t *testing.T) {
	if NetworkName("my-app") != "hv-my-app" {
		t.Fatal("network name")
	}
	if NetworkAlias("my-app", "web") != "hv-my-app-web" {
		t.Fatal("network alias")
	}
	if ContainerName("my-app", "web", "12345678-aaaa-bbbb-cccc-ddddeeeeffff") != "hv-my-app-web-12345678" {
		t.Fatal("container name")
	}
}

func TestNormalizePublish(t *testing.T) {
	cases := map[string]string{
		"8080:80":           "127.0.0.1:8080:80",
		"8080:80/tcp":       "127.0.0.1:8080:80/tcp",
		"80":                "127.0.0.1::80",
		"127.0.0.1:8080:80": "127.0.0.1:8080:80",
		"0.0.0.0:8080:80":   "0.0.0.0:8080:80",
		"[::1]:8080:80":     "[::1]:8080:80",
	}
	for input, expected := range cases {
		if actual := NormalizePublish(input); actual != expected {
			t.Fatalf("%s => %s, want %s", input, actual, expected)
		}
	}
}

func TestBuildCreateArgs(t *testing.T) {
	cpus := 0.5
	args, err := BuildCreateArgs(Container{
		Name:    "hv-my-app-web-12345678",
		Image:   "nginx:1.27-alpine",
		Network: "hv-my-app",
		Aliases: []string{"hv-my-app-web"},
		Labels: map[string]string{
			"hardvoxel.service": "web",
			"hardvoxel.project": "my-app",
		},
		Env:     map[string]string{"B": "2", "A": "1"},
		Volumes: []string{"data:/data"},
		Ports:   []string{"127.0.0.1:8080:80"},
		CPUs:    &cpus,
		Memory:  "256m",
		Mounts:  []Mount{{Source: "/tmp/secret", Target: "/run/secrets/db"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	expected := []string{
		"create", "--name", "hv-my-app-web-12345678",
		"--label", "hardvoxel.project=my-app",
		"--label", "hardvoxel.service=web",
		"--network", "hv-my-app",
		"--network-alias", "hv-my-app-web",
		"--restart", "unless-stopped",
		"--env", "A=1",
		"--env", "B=2",
		"--volume", "data:/data",
		"--publish", "127.0.0.1:8080:80",
		"--cpus", "0.5",
		"--memory", "256m",
		"--volume", "/tmp/secret:/run/secrets/db:ro,Z",
		"nginx:1.27-alpine",
	}
	if !reflect.DeepEqual(args, expected) {
		t.Fatalf("args = %#v", args)
	}
}
