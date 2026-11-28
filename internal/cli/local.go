package cli

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"sort"
	"strings"

	"github.com/petermichon/hardvoxel/internal/config"
)

func runLocal(ctx context.Context, command string, args []string, flags Flags, out, errOut io.Writer) error {
	cwd, _ := os.Getwd()
	spec, err := config.Load(cwd, flags.Config, config.Options{})
	if err != nil {
		return err
	}
	switch command {
	case "up":
		return localUp(ctx, spec, out, errOut)
	case "down":
		return localDown(ctx, spec, out)
	case "status":
		return localStatus(ctx, spec, out, errOut)
	case "logs":
		return localLogs(ctx, spec, first(args), out, errOut)
	default:
		return fmt.Errorf("--local supports up, down, status, and logs")
	}
}

func runtimeCommand() string {
	if value := os.Getenv("HARDVOXEL_DOCKER"); value != "" {
		return value
	}
	return "docker"
}

func localUp(ctx context.Context, spec config.Config, out, errOut io.Writer) error {
	names := make([]string, 0, len(spec.Services))
	for name := range spec.Services {
		names = append(names, name)
	}
	sort.Strings(names)

	command := runtimeCommand()
	for _, name := range names {
		service := spec.Services[name]
		fmt.Fprintf(out, "→ pulling %s\n", service.Image)
		if err := runExternal(ctx, out, errOut, command, "pull", service.Image); err != nil {
			return err
		}

		container := spec.Project + "-" + name
		fmt.Fprintf(out, "→ starting %s\n", container)
		_ = runExternal(ctx, io.Discard, io.Discard, command, "rm", "-f", container)

		args := []string{
			"run", "-d", "--name", container,
			"--label", "hardvoxel.project=" + spec.Project,
			"--label", "hardvoxel.service=" + name,
			"--restart", service.Restart,
		}
		for _, port := range service.Ports {
			args = append(args, "-p", port)
		}
		envKeys := make([]string, 0, len(service.Env))
		for key := range service.Env {
			envKeys = append(envKeys, key)
		}
		sort.Strings(envKeys)
		for _, key := range envKeys {
			args = append(args, "-e", key+"="+service.Env[key])
		}
		for _, volume := range service.Volumes {
			args = append(args, "-v", volume)
		}
		args = append(args, service.Image)
		if err := runExternal(ctx, out, errOut, command, args...); err != nil {
			return err
		}
	}
	fmt.Fprintln(out, "done")
	return nil
}

func localDown(ctx context.Context, spec config.Config, out io.Writer) error {
	command := runtimeCommand()
	data, err := commandOutput(ctx, command, "ps", "-aq", "--filter", "label=hardvoxel.project="+spec.Project)
	if err != nil {
		return err
	}
	ids := strings.Fields(strings.TrimSpace(data))
	if len(ids) == 0 {
		fmt.Fprintf(out, "no containers for %s\n", spec.Project)
		return nil
	}
	args := append([]string{"rm", "-f"}, ids...)
	if err := runExternal(ctx, out, io.Discard, command, args...); err != nil {
		return err
	}
	fmt.Fprintf(out, "removed %d container(s)\n", len(ids))
	return nil
}

func localStatus(ctx context.Context, spec config.Config, out, errOut io.Writer) error {
	return runExternal(ctx, out, errOut, runtimeCommand(),
		"ps", "-a",
		"--filter", "label=hardvoxel.project="+spec.Project,
		"--format", "table {{.Names}}\t{{.Status}}\t{{.Image}}",
	)
}

func localLogs(ctx context.Context, spec config.Config, service string, out, errOut io.Writer) error {
	if service == "" {
		names := make([]string, 0, len(spec.Services))
		for name := range spec.Services {
			names = append(names, name)
		}
		sort.Strings(names)
		return fmt.Errorf("choose a service: %s", strings.Join(names, ", "))
	}
	if _, ok := spec.Services[service]; !ok {
		names := make([]string, 0, len(spec.Services))
		for name := range spec.Services {
			names = append(names, name)
		}
		sort.Strings(names)
		return fmt.Errorf("unknown service %q; available: %s", service, strings.Join(names, ", "))
	}
	return runExternal(ctx, out, errOut, runtimeCommand(), "logs", "-f", spec.Project+"-"+service)
}

func runExternal(ctx context.Context, out, errOut io.Writer, name string, args ...string) error {
	command := exec.CommandContext(ctx, name, args...)
	command.Stdout = out
	command.Stderr = errOut
	return command.Run()
}

func commandOutput(ctx context.Context, name string, args ...string) (string, error) {
	command := exec.CommandContext(ctx, name, args...)
	var stdout, stderr bytes.Buffer
	command.Stdout = &stdout
	command.Stderr = &stderr
	if err := command.Run(); err != nil {
		message := strings.TrimSpace(stderr.String())
		if message == "" {
			message = err.Error()
		}
		return "", fmt.Errorf("%s %s failed: %s", name, args[0], message)
	}
	return stdout.String(), nil
}
