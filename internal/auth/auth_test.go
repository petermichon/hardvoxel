package auth

import (
	"testing"
	"time"
)

func TestValidToken(t *testing.T) {
	days := 90
	token, err := CreateTokenRecord("test", []string{"deploy", "read"}, &days)
	if err != nil {
		t.Fatal(err)
	}
	id, secret, ok := ParseBearer("Bearer " + token.Plaintext)
	if !ok || id != token.ID {
		t.Fatalf("parsed = %q %q %v", id, secret, ok)
	}
	if !VerifyToken(token, secret) {
		t.Fatal("token should verify")
	}
	if !HasScope(token, "deploy") || HasScope(token, "admin") {
		t.Fatal("scope check failed")
	}
}

func TestExpiredToken(t *testing.T) {
	days := 1
	token, _ := CreateTokenRecord("test", []string{"read"}, &days)
	expired := time.Now().Add(-time.Hour).UTC().Format(time.RFC3339Nano)
	token.ExpiresAt = &expired
	_, secret, _ := ParseBearer("Bearer " + token.Plaintext)
	if VerifyToken(token, secret) {
		t.Fatal("expired token should fail")
	}
}

func TestVerifyTokenAt(t *testing.T) {
	days := 1
	token, _ := CreateTokenRecord("test", []string{"read"}, &days)
	_, secret, _ := ParseBearer("Bearer " + token.Plaintext)
	expiry, _ := time.Parse(time.RFC3339Nano, *token.ExpiresAt)
	if !VerifyTokenAt(token, secret, expiry.Add(-time.Minute)) {
		t.Fatal("token should be valid before expiry")
	}
	if VerifyTokenAt(token, secret, expiry.Add(time.Minute)) {
		t.Fatal("token should be expired after expiry")
	}
}

func TestRevokedToken(t *testing.T) {
	token, _ := CreateTokenRecord("test", []string{"read"}, nil)
	revoked := time.Now().UTC().Format(time.RFC3339Nano)
	token.RevokedAt = &revoked
	_, secret, _ := ParseBearer("Bearer " + token.Plaintext)
	if VerifyToken(token, secret) {
		t.Fatal("revoked token should fail")
	}
}

func TestWrongSecret(t *testing.T) {
	token, _ := CreateTokenRecord("test", []string{"read"}, nil)
	if VerifyToken(token, "wrong") {
		t.Fatal("wrong secret should fail")
	}
}

func TestMalformedHeaders(t *testing.T) {
	for _, header := range []string{"", "Basic abc", "Bearer hv_bad"} {
		if _, _, ok := ParseBearer(header); ok {
			t.Fatalf("%q should not parse", header)
		}
	}
}
