package main

import "testing"

func TestSignAndVerifySignature(t *testing.T) {
	secret := "test-shared-secret"
	body := []byte(`{"type":"message","channel":"whatsapp"}`)

	sig := SignPayload(secret, body)
	if !VerifySignature(secret, body, sig) {
		t.Fatalf("expected signature %s to verify", sig)
	}
	if VerifySignature(secret, body, "sha256=deadbeef") {
		t.Fatalf("expected invalid signature to fail")
	}
	if VerifySignature("", body, sig) {
		t.Fatalf("expected empty secret to fail")
	}
}
