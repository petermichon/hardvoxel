package auth

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"regexp"
	"strings"
	"time"
)

var tokenRE = regexp.MustCompile(`^hv_([a-f0-9]{16})_([A-Za-z0-9_-]+)$`)

// Token is the stored part of a bearer credential. Plaintext is never persisted.
type Token struct {
	ID         string   `json:"id"`
	Name       string   `json:"name"`
	Hash       string   `json:"hash,omitempty"`
	Scopes     []string `json:"scopes"`
	CreatedAt  string   `json:"created_at"`
	LastUsedAt *string  `json:"last_used_at"`
	ExpiresAt  *string  `json:"expires_at"`
	RevokedAt  *string  `json:"revoked_at"`
	Plaintext  string   `json:"-"`
}

// HashSecret returns the SHA-256 hex digest of a token secret.
func HashSecret(secret string) string {
	sum := sha256.Sum256([]byte(secret))
	return hex.EncodeToString(sum[:])
}

// NewID returns 8 random bytes as hex.
func NewID() string {
	value := make([]byte, 8)
	if _, err := rand.Read(value); err != nil {
		panic(err)
	}
	return hex.EncodeToString(value)
}

// NewUUID returns a random version 4 UUID.
func NewUUID() string {
	value := make([]byte, 16)
	if _, err := rand.Read(value); err != nil {
		panic(err)
	}
	value[6] = (value[6] & 0x0f) | 0x40
	value[8] = (value[8] & 0x3f) | 0x80
	return fmt.Sprintf(
		"%x-%x-%x-%x-%x",
		value[0:4], value[4:6], value[6:8], value[8:10], value[10:16],
	)
}

// CreateTokenRecord builds a new token. A nil expiry means the token never expires.
func CreateTokenRecord(name string, scopes []string, expiresInDays *int) (*Token, error) {
	id := NewID()
	secretBytes := make([]byte, 32)
	if _, err := rand.Read(secretBytes); err != nil {
		return nil, err
	}
	secret := base64.RawURLEncoding.EncodeToString(secretBytes)
	created := time.Now().UTC()

	token := &Token{
		ID:        id,
		Name:      name,
		Hash:      HashSecret(secret),
		Scopes:    scopes,
		CreatedAt: created.Format(time.RFC3339Nano),
		Plaintext: "hv_" + id + "_" + secret,
	}
	if expiresInDays != nil {
		expiry := created.Add(time.Duration(*expiresInDays) * 24 * time.Hour).Format(time.RFC3339Nano)
		token.ExpiresAt = &expiry
	}
	return token, nil
}

// ParseBearer extracts the token id and secret from an Authorization header.
func ParseBearer(header string) (id, secret string, ok bool) {
	const prefix = "bearer "
	if len(header) < len(prefix) || !strings.EqualFold(header[:len(prefix)], prefix) {
		return "", "", false
	}
	match := tokenRE.FindStringSubmatch(strings.TrimSpace(header[len(prefix):]))
	if match == nil {
		return "", "", false
	}
	return match[1], match[2], true
}

// VerifyToken checks expiry, revocation, and the secret hash.
func VerifyToken(token *Token, secret string) bool {
	return VerifyTokenAt(token, secret, time.Now())
}

// VerifyTokenAt is the pure token check with an explicit current time.
func VerifyTokenAt(token *Token, secret string, at time.Time) bool {
	if token == nil || token.RevokedAt != nil {
		return false
	}
	if token.ExpiresAt != nil {
		expiry, err := time.Parse(time.RFC3339Nano, *token.ExpiresAt)
		if err != nil || !expiry.After(at) {
			return false
		}
	}
	expected := []byte(token.Hash)
	actual := []byte(HashSecret(secret))
	return len(expected) == len(actual) && subtle.ConstantTimeCompare(expected, actual) == 1
}

// HasScope reports whether a token carries a scope.
func HasScope(token *Token, scope string) bool {
	for _, candidate := range token.Scopes {
		if candidate == scope {
			return true
		}
	}
	return false
}
