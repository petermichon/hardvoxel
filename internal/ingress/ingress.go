package ingress

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"time"
)

// Error is an ingress failure.
type Error struct{ Message string }

func (e *Error) Error() string { return e.Message }

// Route maps a public host to a loopback upstream.
type Route struct {
	Host     string `json:"host"`
	Upstream string `json:"upstream"`
}

type match struct {
	Host []string `json:"host"`
}

type upstream struct {
	Dial string `json:"dial"`
}

type handler struct {
	Handler    string     `json:"handler"`
	Upstreams  []upstream `json:"upstreams,omitempty"`
	StatusCode int        `json:"status_code,omitempty"`
	Routes     []route    `json:"routes,omitempty"`
}

type appRoute struct {
	ID     string    `json:"@id"`
	Match  []match   `json:"match,omitempty"`
	Handle []handler `json:"handle"`
}

type route struct {
	Match  []match   `json:"match,omitempty"`
	Handle []handler `json:"handle"`
}

// BuildAppRoute builds the Caddy route object. The top-level host matcher is
// required so Caddy's automatic HTTPS can discover and manage app certificates.
func BuildAppRoute(routes []Route, routeID string) any {
	children := make([]route, 0, len(routes)+1)
	hosts := make([]string, 0, len(routes))
	for _, item := range routes {
		hosts = append(hosts, item.Host)
		children = append(children, route{
			Match: []match{{Host: []string{item.Host}}},
			Handle: []handler{{
				Handler:   "reverse_proxy",
				Upstreams: []upstream{{Dial: item.Upstream}},
			}},
		})
	}
	children = append(children, route{
		Handle: []handler{{Handler: "static_response", StatusCode: 404}},
	})

	result := appRoute{
		ID: routeID,
		Handle: []handler{{
			Handler: "subroute",
			Routes:  children,
		}},
	}
	if len(hosts) > 0 {
		result.Match = []match{{Host: hosts}}
	}
	return result
}

// Client patches the Caddy app route set.
type Client struct {
	adminURL string
	socket   string
	routeID  string
	http     *http.Client
}

// New creates a Caddy admin client. Use either adminURL or socket.
func New(adminURL, socket, routeID string) *Client {
	if routeID == "" {
		routeID = "hardvoxel-apps"
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	baseURL := strings.TrimRight(adminURL, "/")
	if socket != "" {
		transport.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
			dialer := net.Dialer{Timeout: 10 * time.Second}
			return dialer.DialContext(ctx, "unix", socket)
		}
		baseURL = "http://unix"
	}
	if baseURL == "" {
		baseURL = "http://127.0.0.1:2019"
	}
	return &Client{
		adminURL: baseURL,
		socket:   socket,
		routeID:  routeID,
		http:     &http.Client{Transport: transport, Timeout: 10 * time.Second},
	}
}

// SetRoutes atomically replaces the app route set.
func (c *Client) SetRoutes(ctx context.Context, routes []Route) error {
	body, err := json.Marshal(BuildAppRoute(routes, c.routeID))
	if err != nil {
		return err
	}
	url := c.adminURL + "/id/" + c.routeID
	request, err := http.NewRequestWithContext(ctx, http.MethodPatch, url, bytes.NewReader(body))
	if err != nil {
		return err
	}
	request.Header.Set("content-type", "application/json")

	response, err := c.http.Do(request)
	if err != nil {
		return &Error{Message: "could not reach Caddy: " + err.Error()}
	}
	defer response.Body.Close()
	if response.StatusCode >= 200 && response.StatusCode < 300 {
		return nil
	}
	text, _ := io.ReadAll(io.LimitReader(response.Body, 4096))
	message := strings.TrimSpace(string(text))
	if message == "" {
		message = "no response body"
	}
	return &Error{Message: fmt.Sprintf("Caddy rejected the route update (%d): %s", response.StatusCode, message)}
}
