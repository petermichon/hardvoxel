package cli

import (
	"context"
	"fmt"
	"io"
	"os"

	"github.com/petermichon/hardvoxel/internal/state"
)

func backupCommand(ctx context.Context, flags Flags, out io.Writer) error {
	if flags.StatePath == "" || flags.To == "" {
		return fmt.Errorf("usage: hardvoxel backup --state <path> --to <path>")
	}
	store, err := state.Open(flags.StatePath)
	if err != nil {
		return err
	}
	defer store.Close()

	if err := store.Backup(ctx, flags.To); err != nil {
		return err
	}
	if err := os.Chmod(flags.To, 0o600); err != nil {
		return err
	}
	fmt.Fprintf(out, "Backed up state to %s\n", flags.To)
	return nil
}
