package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"strings"
)

// SignPayload returns `sha256=<hex>` HMAC-SHA256 signature matching the Cloudflare Worker contract.
func SignPayload(secret string, payload []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(payload)
	return "sha256=" + hex.EncodeToString(mac.Sum(nil))
}

// VerifySignature checks the X-EcoTurni-Signature header in constant time.
func VerifySignature(secret string, payload []byte, provided string) bool {
	if secret == "" || strings.TrimSpace(provided) == "" {
		return false
	}
	expected := SignPayload(secret, payload)
	return hmac.Equal([]byte(strings.TrimSpace(provided)), []byte(expected))
}
