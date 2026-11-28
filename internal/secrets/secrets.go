package secrets

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"time"
)

var (
	projectRE = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)
	secretRE  = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,62}$`)
)

const maxSecretBytes = 64 * 1024

// Error carries an HTTP status for the local admin API.
type Error struct {
	Status  int
	Message string
}

func (e *Error) Error() string { return e.Message }

// Info describes a stored secret without exposing its value.
type Info struct {
	Name      string `json:"name"`
	Size      int64  `json:"size"`
	UpdatedAt string `json:"updated_at"`
}

// Store manages project-scoped secret files.
type Store struct {
	root string
}

func NewStore(root string) *Store {
	return &Store{root: root}
}

func (s *Store) projectDir(project string) (string, error) {
	if !projectRE.MatchString(project) {
		return "", &Error{Status: 400, Message: fmt.Sprintf("invalid project name %q", project)}
	}
	return filepath.Join(s.root, project), nil
}

func (s *Store) secretPath(project, name string) (string, error) {
	if !secretRE.MatchString(name) {
		return "", &Error{
			Status:  400,
			Message: fmt.Sprintf("invalid secret name %q; use lowercase letters, digits, \"_\" or \"-\"", name),
		}
	}
	directory, err := s.projectDir(project)
	if err != nil {
		return "", err
	}
	return filepath.Join(directory, name), nil
}

// List returns secret names and metadata, never values.
func (s *Store) List(project string) ([]Info, error) {
	directory, err := s.projectDir(project)
	if err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(directory)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []Info{}, nil
		}
		return nil, err
	}

	result := make([]Info, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || entry.Name()[0] == '.' {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			return nil, err
		}
		if !info.Mode().IsRegular() {
			continue
		}
		result = append(result, Info{
			Name:      entry.Name(),
			Size:      info.Size(),
			UpdatedAt: info.ModTime().UTC().Format(time.RFC3339Nano),
		})
	}
	sort.Slice(result, func(i, j int) bool { return result[i].Name < result[j].Name })
	return result, nil
}

// Set atomically writes a secret with mode 0600.
func (s *Store) Set(project, name, value string) (Info, error) {
	if value == "" {
		return Info{}, &Error{Status: 400, Message: "secret value is required"}
	}
	if len(value) > maxSecretBytes {
		return Info{}, &Error{Status: 400, Message: "secret value is too large"}
	}

	directory, err := s.projectDir(project)
	if err != nil {
		return Info{}, err
	}
	path, err := s.secretPath(project, name)
	if err != nil {
		return Info{}, err
	}
	if err := os.MkdirAll(directory, 0o700); err != nil {
		return Info{}, err
	}
	_ = os.Chmod(directory, 0o700)

	temporary := fmt.Sprintf("%s.%d.tmp", path, time.Now().UnixNano())
	file, err := os.OpenFile(temporary, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return Info{}, err
	}
	if _, err := file.WriteString(value); err != nil {
		file.Close()
		os.Remove(temporary)
		return Info{}, err
	}
	if err := file.Close(); err != nil {
		os.Remove(temporary)
		return Info{}, err
	}
	if err := os.Rename(temporary, path); err != nil {
		os.Remove(temporary)
		return Info{}, err
	}
	if err := os.Chmod(path, 0o600); err != nil {
		return Info{}, err
	}

	return Info{Name: name, Size: int64(len(value)), UpdatedAt: time.Now().UTC().Format(time.RFC3339Nano)}, nil
}

// Read returns a secret value.
func (s *Store) Read(project, name string) (string, error) {
	path, err := s.secretPath(project, name)
	if err != nil {
		return "", err
	}
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", &Error{Status: 404, Message: "secret not found"}
		}
		return "", err
	}
	return string(data), nil
}

// Remove deletes a secret.
func (s *Store) Remove(project, name string) error {
	path, err := s.secretPath(project, name)
	if err != nil {
		return err
	}
	if err := os.Remove(path); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return &Error{Status: 404, Message: "secret not found"}
		}
		return err
	}
	return nil
}
