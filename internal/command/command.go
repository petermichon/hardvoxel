package command

import (
	"context"
	"io"
	"os/exec"
	"strings"
)

// Runner executes an external command with optional output streams.
type Runner interface {
	Run(ctx context.Context, name string, args []string, stdout, stderr io.Writer) error
}

// OS runs commands on the host.
type OS struct{}

// Run implements Runner.
func (OS) Run(ctx context.Context, name string, args []string, stdout, stderr io.Writer) error {
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	return cmd.Run()
}

// SSHRunner executes a remote command through ssh.
type SSHRunner interface {
	Run(ctx context.Context, target string, args []string, stdin io.Reader, stdout, stderr io.Writer) error
}

// SSH runs remote commands with the system ssh client.
type SSH struct{}

// Run implements SSHRunner. Target may contain ssh flags, such as "-p 2222 user@host".
func (SSH) Run(ctx context.Context, target string, args []string, stdin io.Reader, stdout, stderr io.Writer) error {
	sshArgs := append(strings.Fields(target), args...)
	cmd := exec.CommandContext(ctx, "ssh", sshArgs...)
	cmd.Stdin = stdin
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	return cmd.Run()
}
