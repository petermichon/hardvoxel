package cli

import "github.com/petermichon/hardvoxel/internal/command"

// Dependencies are the process boundaries used by the CLI.
type Dependencies struct {
	Exec command.Runner
	SSH  command.SSHRunner
}

// DefaultDependencies uses the host's docker/podman and ssh clients.
func DefaultDependencies() Dependencies {
	return Dependencies{Exec: command.OS{}, SSH: command.SSH{}}
}
