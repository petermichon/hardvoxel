package runtime

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

var (
	notFoundRE    = regexp.MustCompile(`no such (container|network|image|volume|object)|unable to find (container|network|image|volume)|(container|network|image|volume).*not found`)
	conflictRE    = regexp.MustCompile(`already (exists|in use)|conflict`)
	authRE        = regexp.MustCompile(`unauthorized|denied|authentication required|login required`)
	unavailableRE = regexp.MustCompile(`cannot connect to the docker daemon|is the docker daemon running|connection refused`)
)

// Error is a runtime command failure with a stable code.
type Error struct {
	Code    string
	Message string
	Stderr  string
}

func (e *Error) Error() string { return e.Message }

// NetworkName returns the per-project network name.
func NetworkName(project string) string { return "hv-" + project }

// NetworkAlias returns the stable service alias.
func NetworkAlias(project, service string) string { return "hv-" + project + "-" + service }

// ContainerName returns a deployment-specific container name.
func ContainerName(project, service, deploymentID string) string {
	short := strings.ReplaceAll(deploymentID, "-", "")
	if len(short) > 8 {
		short = short[:8]
	}
	return "hv-" + project + "-" + service + "-" + short
}

// NormalizePublish makes an unspecified host address loopback-only.
func NormalizePublish(publish string) string {
	protocol := ""
	spec := publish
	if index := strings.LastIndex(publish, "/"); index >= 0 {
		spec = publish[:index]
		protocol = publish[index:]
	}
	if strings.HasPrefix(spec, "[") {
		return publish
	}
	switch strings.Count(spec, ":") {
	case 0:
		return "127.0.0.1::" + spec + protocol
	case 1:
		return "127.0.0.1:" + spec + protocol
	default:
		return publish
	}
}

// Mount is a read-only host file mounted into a container.
type Mount struct {
	Source string
	Target string
}

// Container is the input to create.
type Container struct {
	Name    string
	Image   string
	Network string
	Aliases []string
	Labels  map[string]string
	Env     map[string]string
	Volumes []string
	Ports   []string
	Restart string
	CPUs    *float64
	Memory  string
	Mounts  []Mount
}

// BuildCreateArgs builds deterministic runtime CLI arguments.
func BuildCreateArgs(container Container) ([]string, error) {
	if container.Name == "" || container.Image == "" || container.Network == "" {
		return nil, &Error{Code: "failed", Message: "container name, image, and network are required"}
	}
	args := []string{"create", "--name", container.Name}
	labelKeys := make([]string, 0, len(container.Labels))
	for key := range container.Labels {
		labelKeys = append(labelKeys, key)
	}
	sort.Strings(labelKeys)
	for _, key := range labelKeys {
		args = append(args, "--label", key+"="+container.Labels[key])
	}
	args = append(args, "--network", container.Network)
	for _, alias := range container.Aliases {
		args = append(args, "--network-alias", alias)
	}
	restart := container.Restart
	if restart == "" {
		restart = "unless-stopped"
	}
	args = append(args, "--restart", restart)
	envKeys := make([]string, 0, len(container.Env))
	for key := range container.Env {
		envKeys = append(envKeys, key)
	}
	sort.Strings(envKeys)
	for _, key := range envKeys {
		args = append(args, "--env", key+"="+container.Env[key])
	}
	for _, volume := range container.Volumes {
		args = append(args, "--volume", volume)
	}
	for _, port := range container.Ports {
		args = append(args, "--publish", NormalizePublish(port))
	}
	if container.CPUs != nil {
		args = append(args, "--cpus", strconv.FormatFloat(*container.CPUs, 'f', -1, 64))
	}
	if container.Memory != "" {
		args = append(args, "--memory", container.Memory)
	}
	for _, mount := range container.Mounts {
		args = append(args, "--volume", mount.Source+":"+mount.Target+":ro,Z")
	}
	args = append(args, container.Image)
	return args, nil
}

// ContainerState is the inspect state.
type ContainerState struct {
	Running *bool   `json:"Running"`
	Status  string  `json:"Status"`
	Health  *Health `json:"Health"`
}

// Health is the image health status.
type Health struct {
	Status string `json:"Status"`
}

// ContainerConfig is the inspect config.
type ContainerConfig struct {
	Labels map[string]string `json:"Labels"`
	Env    []string          `json:"Env"`
	Image  string            `json:"Image"`
}

// Network is one inspect network entry.
type Network struct {
	IPAddress string `json:"IPAddress"`
}

// PortBinding is one published port.
type PortBinding struct {
	HostIP   string `json:"HostIp"`
	HostPort string `json:"HostPort"`
}

// NetworkSettings is the inspect network state.
type NetworkSettings struct {
	Networks map[string]Network       `json:"Networks"`
	Ports    map[string][]PortBinding `json:"Ports"`
}

// ContainerInfo is a parsed inspect response.
type ContainerInfo struct {
	ID              string           `json:"Id"`
	Name            string           `json:"Name"`
	Created         string           `json:"Created"`
	State           *ContainerState  `json:"State"`
	Config          *ContainerConfig `json:"Config"`
	NetworkSettings *NetworkSettings `json:"NetworkSettings"`
}

// Running treats missing state as running, matching the previous adapter.
func (c *ContainerInfo) Running() bool {
	return c.State == nil || c.State.Running == nil || *c.State.Running
}

// Interface is the container runtime boundary.
type Interface interface {
	Pull(ctx context.Context, image string) error
	EnsureNetwork(ctx context.Context, project string) error
	RemoveNetwork(ctx context.Context, project string) error
	RemoveVolume(ctx context.Context, name string) error
	Create(ctx context.Context, container Container) (string, error)
	Start(ctx context.Context, id string) error
	Stop(ctx context.Context, id string, timeoutSeconds int) error
	Remove(ctx context.Context, id string) error
	Inspect(ctx context.Context, id string) (*ContainerInfo, error)
	ListContainers(ctx context.Context, project string) ([]ContainerInfo, error)
	ImageDigest(ctx context.Context, image string) (string, error)
	Logs(ctx context.Context, id string, follow bool, tail int) (*exec.Cmd, error)
}

// CLI is a Docker or Podman CLI runtime.
type CLI struct {
	Command string
}

// New returns a CLI runtime from HARDVOXEL_DOCKER or docker.
func New(command string) *CLI {
	if command == "" {
		command = "docker"
	}
	return &CLI{Command: command}
}

func (r *CLI) command(ctx context.Context, timeout time.Duration, args ...string) (string, string, error) {
	runCtx := ctx
	cancel := func() {}
	if timeout > 0 {
		runCtx, cancel = context.WithTimeout(ctx, timeout)
	}
	defer cancel()

	cmd := exec.CommandContext(runCtx, r.Command, args...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	if err == nil {
		return stdout.String(), stderr.String(), nil
	}

	message := strings.TrimSpace(stderr.String() + "\n" + err.Error())
	code := "failed"
	switch {
	case errors.Is(err, exec.ErrNotFound):
		code = "unavailable"
	case errors.Is(runCtx.Err(), context.DeadlineExceeded):
		code = "timeout"
	case notFoundRE.MatchString(strings.ToLower(message)):
		code = "not_found"
	case conflictRE.MatchString(strings.ToLower(message)):
		code = "conflict"
	case authRE.MatchString(strings.ToLower(message)):
		code = "auth"
	case unavailableRE.MatchString(strings.ToLower(message)):
		code = "unavailable"
	}
	return stdout.String(), stderr.String(), &Error{
		Code:    code,
		Message: fmt.Sprintf("%s %s failed: %s", r.Command, args[0], message),
		Stderr:  stderr.String(),
	}
}

func (r *CLI) Pull(ctx context.Context, image string) error {
	_, _, err := r.command(ctx, 15*time.Minute, "pull", image)
	return err
}

func (r *CLI) EnsureNetwork(ctx context.Context, project string) error {
	name := NetworkName(project)
	_, _, err := r.command(ctx, time.Minute, "network", "inspect", name)
	if err == nil {
		return nil
	}
	if !IsCode(err, "not_found") {
		return err
	}
	_, _, err = r.command(ctx, time.Minute, "network", "create", "--label", "hardvoxel.project="+project, name)
	return err
}

func (r *CLI) RemoveNetwork(ctx context.Context, project string) error {
	_, _, err := r.command(ctx, time.Minute, "network", "rm", NetworkName(project))
	if IsCode(err, "not_found") {
		return nil
	}
	return err
}

func (r *CLI) RemoveVolume(ctx context.Context, name string) error {
	_, _, err := r.command(ctx, time.Minute, "volume", "rm", name)
	return err
}

func (r *CLI) Create(ctx context.Context, container Container) (string, error) {
	args, err := BuildCreateArgs(container)
	if err != nil {
		return "", err
	}
	stdout, _, err := r.command(ctx, time.Minute, args...)
	if err != nil {
		return "", err
	}
	id := strings.TrimSpace(stdout)
	if id == "" {
		return "", &Error{Code: "failed", Message: r.Command + " create returned no container id"}
	}
	return id, nil
}

func (r *CLI) Start(ctx context.Context, id string) error {
	_, _, err := r.command(ctx, time.Minute, "start", id)
	return err
}

func (r *CLI) Stop(ctx context.Context, id string, timeoutSeconds int) error {
	if timeoutSeconds <= 0 {
		timeoutSeconds = 10
	}
	_, _, err := r.command(ctx, time.Minute, "stop", "--time", strconv.Itoa(timeoutSeconds), id)
	if IsCode(err, "not_found") {
		return nil
	}
	return err
}

func (r *CLI) Remove(ctx context.Context, id string) error {
	_, _, err := r.command(ctx, time.Minute, "rm", "-f", id)
	if IsCode(err, "not_found") {
		return nil
	}
	return err
}

func (r *CLI) Inspect(ctx context.Context, id string) (*ContainerInfo, error) {
	stdout, _, err := r.command(ctx, time.Minute, "inspect", id)
	if err != nil {
		return nil, err
	}
	var parsed []ContainerInfo
	if err := json.Unmarshal([]byte(stdout), &parsed); err != nil {
		return nil, &Error{Code: "failed", Message: r.Command + " inspect returned invalid JSON"}
	}
	if len(parsed) == 0 {
		return nil, &Error{Code: "not_found", Message: "container " + id + " was not found"}
	}
	return &parsed[0], nil
}

func (r *CLI) ListContainers(ctx context.Context, project string) ([]ContainerInfo, error) {
	stdout, _, err := r.command(ctx, time.Minute, "ps", "-aq", "--filter", "label=hardvoxel.project="+project)
	if err != nil {
		return nil, err
	}
	var ids []string
	for _, line := range strings.Split(stdout, "\n") {
		if id := strings.TrimSpace(line); id != "" {
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		return []ContainerInfo{}, nil
	}
	jsonOut, _, err := r.command(ctx, time.Minute, append([]string{"inspect"}, ids...)...)
	if err != nil {
		return nil, err
	}
	var containers []ContainerInfo
	if err := json.Unmarshal([]byte(jsonOut), &containers); err != nil {
		return nil, &Error{Code: "failed", Message: r.Command + " inspect returned invalid JSON"}
	}
	return containers, nil
}

func (r *CLI) ImageDigest(ctx context.Context, image string) (string, error) {
	stdout, _, err := r.command(ctx, time.Minute, "image", "inspect", image)
	if err != nil {
		return "", err
	}
	var parsed []struct {
		RepoDigests []string `json:"RepoDigests"`
		ID          string   `json:"Id"`
	}
	if err := json.Unmarshal([]byte(stdout), &parsed); err != nil || len(parsed) == 0 {
		return "", nil
	}
	if len(parsed[0].RepoDigests) > 0 {
		return parsed[0].RepoDigests[0], nil
	}
	return parsed[0].ID, nil
}

func (r *CLI) Logs(ctx context.Context, id string, follow bool, tail int) (*exec.Cmd, error) {
	if tail <= 0 {
		tail = 200
	}
	args := []string{"logs", "--tail", strconv.Itoa(tail)}
	if follow {
		args = append(args, "--follow")
	}
	args = append(args, id)
	return exec.CommandContext(ctx, r.Command, args...), nil
}

// IsCode reports whether err is a runtime error with a code.
func IsCode(err error, code string) bool {
	var runtimeErr *Error
	return errors.As(err, &runtimeErr) && runtimeErr.Code == code
}
