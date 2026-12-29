package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"strconv"
	"strings"
	"time"
)

const maxSignatureSkewSec = 300

// SignPayload returns `sha256=<hex>` HMAC-SHA256 signature matching the Cloudflare Worker contract (v1).
func SignPayload(secret string, payload []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(payload)
	return "sha256=" + hex.EncodeToString(mac.Sum(nil))
}

// VerifySignature checks the X-EcoTurni-Signature header in constant time (v1).
func VerifySignature(secret string, payload []byte, provided string) bool {
	if secret == "" || strings.TrimSpace(provided) == "" {
		return false
	}
	expected := SignPayload(secret, payload)
	return hmac.Equal([]byte(strings.TrimSpace(provided)), []byte(expected))
}

// SignPayloadV2 computes canonical HMAC-SHA256 over `<ts>.<METHOD>.<path>.<rawBody>`.
func SignPayloadV2(secret string, tsSec int64, method, path string, payload []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(strconv.FormatInt(tsSec, 10)))
	mac.Write([]byte("."))
	mac.Write([]byte(strings.ToUpper(method)))
	mac.Write([]byte("."))
	mac.Write([]byte(path))
	mac.Write([]byte("."))
	mac.Write(payload)
	return "sha256=" + hex.EncodeToString(mac.Sum(nil))
}

// VerifySignatureV2 verifies canonical HMAC v2 headers with bounded clock skew (±300s).
func VerifySignatureV2(secret, tsHeader, method, path string, payload []byte, sigHeader string, now time.Time) bool {
	if secret == "" {
		return false
	}
	tsRaw := strings.TrimSpace(tsHeader)
	sig := strings.TrimSpace(sigHeader)
	if tsRaw == "" || sig == "" {
		return false
	}
	tsSec, err := strconv.ParseInt(tsRaw, 10, 64)
	if err != nil || tsSec <= 0 {
		return false
	}
	diff := now.Unix() - tsSec
	if diff < 0 {
		diff = -diff
	}
	if diff > maxSignatureSkewSec {
		return false
	}
	expected := SignPayloadV2(secret, tsSec, method, path, payload)
	return hmac.Equal([]byte(sig), []byte(expected))
}
