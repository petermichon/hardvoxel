package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
)

type caddyConfig struct {
	Apps struct {
		HTTP struct {
			Servers map[string]struct {
				Routes []struct {
					ID    string `json:"@id"`
					Match []struct {
						Host []string `json:"host"`
					} `json:"match"`
				} `json:"routes"`
			} `json:"servers"`
		} `json:"http"`
	} `json:"apps"`
}

func controlHostCommand(ctx context.Context, flags Flags, out io.Writer) error {
	data, err := os.ReadFile(flags.Config)
	if err != nil {
		return err
	}
	var config caddyConfig
	if err := json.Unmarshal(data, &config); err != nil {
		return err
	}
	for _, server := range config.Apps.HTTP.Servers {
		for _, route := range server.Routes {
			if route.ID == "hardvoxel-control" && len(route.Match) > 0 && len(route.Match[0].Host) > 0 {
				fmt.Fprintln(out, route.Match[0].Host[0])
				return nil
			}
		}
	}
	return fmt.Errorf("no hardvoxel-control route found in %s", flags.Config)
}
