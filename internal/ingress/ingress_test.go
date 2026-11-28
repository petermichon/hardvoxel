package ingress

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestBuildAppRoute(t *testing.T) {
	value := BuildAppRoute([]Route{{Host: "app.example.com", Upstream: "127.0.0.1:18080"}}, "hardvoxel-apps")
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	expected := `{"@id":"hardvoxel-apps","match":[{"host":["app.example.com"]}],"handle":[{"handler":"subroute","routes":[{"match":[{"host":["app.example.com"]}],"handle":[{"handler":"reverse_proxy","upstreams":[{"dial":"127.0.0.1:18080"}]}]},{"handle":[{"handler":"static_response","status_code":404}]}]}]}`
	if string(data) != expected {
		t.Fatalf("route = %s", data)
	}
}

func TestBuildEmptyAppRoute(t *testing.T) {
	value := BuildAppRoute(nil, "hardvoxel-apps")
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	expected := `{"@id":"hardvoxel-apps","handle":[{"handler":"subroute","routes":[{"handle":[{"handler":"static_response","status_code":404}]}]}]}`
	if string(data) != expected {
		t.Fatalf("route = %s", data)
	}
}

func TestSetRoutes(t *testing.T) {
	var method, path string
	var body []byte
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		method = r.Method
		path = r.URL.Path
		body, _ = io.ReadAll(r.Body)
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()

	client := New(server.URL, "", "hardvoxel-apps")
	if err := client.SetRoutes(context.Background(), []Route{{Host: "app.example.com", Upstream: "127.0.0.1:18080"}}); err != nil {
		t.Fatal(err)
	}
	if method != http.MethodPatch || path != "/id/hardvoxel-apps" {
		t.Fatalf("method=%s path=%s", method, path)
	}
	var parsed any
	if err := json.Unmarshal(body, &parsed); err != nil {
		t.Fatalf("invalid body: %v", err)
	}
}

func TestSetRoutesRejectsError(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "boom", http.StatusInternalServerError)
	}))
	defer server.Close()

	client := New(server.URL, "", "hardvoxel-apps")
	if err := client.SetRoutes(context.Background(), nil); err == nil {
		t.Fatal("expected an error")
	}
}
