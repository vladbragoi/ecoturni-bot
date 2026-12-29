package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"go.mau.fi/whatsmeow/types"
)

func TestHMACV1AndV2Verification(t *testing.T) {
	secret := "test-bridge-secret"
	body := []byte(`{"chatId":"123@s.whatsapp.net","text":"ciao"}`)
	now := time.Unix(1767000000, 0)

	sigV1 := SignPayload(secret, body)
	if !VerifySignature(secret, body, sigV1) {
		t.Fatal("expected valid v1 signature")
	}
	if VerifySignature(secret, body, "sha256=deadbeef") {
		t.Fatal("expected invalid v1 signature to fail")
	}

	ts := strconv.FormatInt(now.Unix()-60, 10)
	sigV2 := SignPayloadV2(secret, now.Unix()-60, http.MethodPost, "/api/send", body)
	if !VerifySignatureV2(secret, ts, http.MethodPost, "/api/send", body, sigV2, now) {
		t.Fatal("expected valid v2 signature within skew window")
	}
	if VerifySignatureV2(secret, ts, http.MethodPost, "/api/dm", body, sigV2, now) {
		t.Fatal("expected v2 signature to reject mismatched path")
	}
	if VerifySignatureV2(secret, ts, http.MethodGet, "/api/send", body, sigV2, now) {
		t.Fatal("expected v2 signature to reject mismatched method")
	}
	staleTs := strconv.FormatInt(now.Unix()-301, 10)
	staleSig := SignPayloadV2(secret, now.Unix()-301, http.MethodPost, "/api/send", body)
	if VerifySignatureV2(secret, staleTs, http.MethodPost, "/api/send", body, staleSig, now) {
		t.Fatal("expected expired v2 signature (>300s skew) to fail")
	}
}

func TestHTTPHealthStripsJIDAndEnforcesMethod(t *testing.T) {
	b := &Bridge{
		cfg:        Config{SharedSecret: "test-secret"},
		mediaCache: newMediaCache(),
	}
	srv := b.buildHTTPServer()

	req := httptest.NewRequest(http.MethodGet, "/health", nil)
	rec := httptest.NewRecorder()
	srv.Handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 on /health, got %d", rec.Code)
	}
	var payload map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("invalid health json: %v", err)
	}
	if _, exists := payload["jid"]; exists {
		t.Fatal("/health must not expose jid")
	}
	if payload["status"] != "ok" {
		t.Fatalf("expected ok status, got %v", payload["status"])
	}

	postHealth := httptest.NewRequest(http.MethodPost, "/health", nil)
	postRec := httptest.NewRecorder()
	srv.Handler.ServeHTTP(postRec, postHealth)
	if postRec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("expected 405 for POST /health, got %d", postRec.Code)
	}
}

func TestHTTPAPIMethodBodyLimitAndHMAC(t *testing.T) {
	secret := "test-secret"
	b := &Bridge{
		cfg:        Config{SharedSecret: secret},
		mediaCache: newMediaCache(),
	}
	srv := b.buildHTTPServer()

	// GET on POST-only endpoint -> 405
	getReq := httptest.NewRequest(http.MethodGet, "/api/pairing/status", nil)
	getRec := httptest.NewRecorder()
	srv.Handler.ServeHTTP(getRec, getReq)
	if getRec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("expected 405 for GET /api/pairing/status, got %d", getRec.Code)
	}

	// Body > 1 MiB -> 413
	oversized := bytes.Repeat([]byte("a"), maxAPIBodyBytes+10)
	bigReq := httptest.NewRequest(http.MethodPost, "/api/send", bytes.NewReader(oversized))
	bigRec := httptest.NewRecorder()
	srv.Handler.ServeHTTP(bigRec, bigReq)
	if bigRec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 for oversized body, got %d", bigRec.Code)
	}

	// Valid HMAC v2 on /api/pairing/status -> 200
	body := []byte(`{}`)
	ts := time.Now().Unix()
	okReq := httptest.NewRequest(http.MethodPost, "/api/pairing/status", bytes.NewReader(body))
	okReq.Header.Set("X-EcoTurni-Timestamp", strconv.FormatInt(ts, 10))
	okReq.Header.Set("X-EcoTurni-Signature-V2", SignPayloadV2(secret, ts, http.MethodPost, "/api/pairing/status", body))
	okRec := httptest.NewRecorder()
	srv.Handler.ServeHTTP(okRec, okReq)
	if okRec.Code != http.StatusOK {
		t.Fatalf("expected 200 with valid HMAC v2, got %d", okRec.Code)
	}

	// Valid HMAC v1 fallback -> 200
	v1Req := httptest.NewRequest(http.MethodPost, "/api/pairing/status", bytes.NewReader(body))
	v1Req.Header.Set("X-EcoTurni-Signature", SignPayload(secret, body))
	v1Rec := httptest.NewRecorder()
	srv.Handler.ServeHTTP(v1Rec, v1Req)
	if v1Rec.Code != http.StatusOK {
		t.Fatalf("expected 200 with valid HMAC v1 fallback, got %d", v1Rec.Code)
	}

	// Nil client on /api/send returns 503 static error
	sendBody := []byte(`{"chatId":"12345@s.whatsapp.net","text":"ciao"}`)
	sendReq := httptest.NewRequest(http.MethodPost, "/api/send", bytes.NewReader(sendBody))
	sendReq.Header.Set("X-EcoTurni-Timestamp", strconv.FormatInt(ts, 10))
	sendReq.Header.Set("X-EcoTurni-Signature-V2", SignPayloadV2(secret, ts, http.MethodPost, "/api/send", sendBody))
	sendRec := httptest.NewRecorder()
	srv.Handler.ServeHTTP(sendRec, sendReq)
	if sendRec.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 when client is nil, got %d", sendRec.Code)
	}
}

func TestMediaCacheEvictionAndStripMention(t *testing.T) {
	c := newMediaCache()
	c.maxItems = 2
	now := time.Now()
	for i := 0; i < 4; i++ {
		c.put("chat", strconv.Itoa(i), &MediaAttachment{Kind: "image", DataBase64: "abc"}, 100, now.Add(time.Duration(i)*time.Second))
	}
	if len(c.entries) != 2 {
		t.Fatalf("expected 2 cached entries after eviction, got %d", len(c.entries))
	}
	if got := c.get("chat", "0", now); got != nil {
		t.Fatal("expected oldest entry to be evicted")
	}
	if got := c.get("chat", "3", now); got == nil {
		t.Fatal("expected newest entry to remain cached")
	}
	if got := c.get("chat", "3", now.Add(mediaCacheTTL+5*time.Second)); got != nil {
		t.Fatal("expected expired entry to be evicted")
	}

	cleaned := stripBotMention("@39000123456 dove butto la carta?", "39000123456")
	if !strings.EqualFold(cleaned, "dove butto la carta?") {
		t.Fatalf("unexpected stripped text: %q", cleaned)
	}
}

func TestPairingNilClientGuards(t *testing.T) {
	b := &Bridge{cfg: Config{SharedSecret: "s"}, mediaCache: newMediaCache()}
	if b.isPairedClient() {
		t.Fatal("expected nil client not to report paired")
	}
	snap := b.getPairingSnapshot()
	if snap.Paired || snap.Status != "idle" {
		t.Fatalf("unexpected idle snapshot: %+v", snap)
	}
}

func TestResolveSenderPhoneUser(t *testing.T) {
	b := &Bridge{cfg: Config{SharedSecret: "s"}, mediaCache: newMediaCache()}
	ctx := context.Background()

	pn := types.NewJID("393001112233", types.DefaultUserServer)
	lid := types.NewJID("123456789012345", types.HiddenUserServer)
	otherLid := types.NewJID("987654321098765", types.HiddenUserServer)

	if got := b.resolveSenderPhoneUser(ctx, pn, types.EmptyJID); got != "393001112233" {
		t.Fatalf("expected standard PN user, got %q", got)
	}
	if got := b.resolveSenderPhoneUser(ctx, lid, pn); got != "393001112233" {
		t.Fatalf("expected LID resolved from SenderAlt PN, got %q", got)
	}
	if got := b.resolveSenderPhoneUser(ctx, lid, types.EmptyJID); got != "123456789012345" {
		t.Fatalf("expected fallback to LID user when client is nil and SenderAlt empty, got %q", got)
	}
	if got := b.resolveSenderPhoneUser(ctx, lid, otherLid); got != "123456789012345" {
		t.Fatalf("expected fallback to LID user when SenderAlt is not PN, got %q", got)
	}
}

func TestHTTPTypingAndEditEndpoints(t *testing.T) {
	secret := "test-secret"
	b := &Bridge{
		cfg:        Config{SharedSecret: secret},
		mediaCache: newMediaCache(),
	}
	srv := b.buildHTTPServer()
	ts := time.Now().Unix()

	signPost := func(path string, body []byte) *http.Request {
		req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(body))
		req.Header.Set("X-EcoTurni-Timestamp", strconv.FormatInt(ts, 10))
		req.Header.Set("X-EcoTurni-Signature-V2", SignPayloadV2(secret, ts, http.MethodPost, path, body))
		return req
	}

	// GET on /api/typing -> 405
	getTyping := httptest.NewRequest(http.MethodGet, "/api/typing", nil)
	rec := httptest.NewRecorder()
	srv.Handler.ServeHTTP(rec, getTyping)
	if rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("expected 405 for GET /api/typing, got %d", rec.Code)
	}

	// Invalid HMAC on /api/edit -> 401
	badEdit := httptest.NewRequest(http.MethodPost, "/api/edit", bytes.NewReader([]byte(`{"chatId":"123@s.whatsapp.net","messageId":"m1","text":"hi"}`)))
	badEdit.Header.Set("X-EcoTurni-Signature", "sha256=deadbeef")
	rec = httptest.NewRecorder()
	srv.Handler.ServeHTTP(rec, badEdit)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for bad HMAC /api/edit, got %d", rec.Code)
	}

	// Missing chatId on /api/typing -> 400
	rec = httptest.NewRecorder()
	srv.Handler.ServeHTTP(rec, signPost("/api/typing", []byte(`{}`)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for missing chatId on /api/typing, got %d", rec.Code)
	}

	// Invalid JID on /api/typing -> 400
	rec = httptest.NewRecorder()
	srv.Handler.ServeHTTP(rec, signPost("/api/typing", []byte(`{"chatId":"not a jid"}`)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid chatId on /api/typing, got %d", rec.Code)
	}

	// Nil client on valid /api/typing -> 503
	rec = httptest.NewRecorder()
	srv.Handler.ServeHTTP(rec, signPost("/api/typing", []byte(`{"chatId":"12345@s.whatsapp.net"}`)))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 when client nil on /api/typing, got %d", rec.Code)
	}

	// Missing messageId/text on /api/edit -> 400
	rec = httptest.NewRecorder()
	srv.Handler.ServeHTTP(rec, signPost("/api/edit", []byte(`{"chatId":"12345@s.whatsapp.net","messageId":"","text":"ciao"}`)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for missing messageId on /api/edit, got %d", rec.Code)
	}

	// Nil client on valid /api/edit -> 503
	rec = httptest.NewRecorder()
	srv.Handler.ServeHTTP(rec, signPost("/api/edit", []byte(`{"chatId":"12345@s.whatsapp.net","messageId":"MSG123","text":"aggiornato"}`)))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 when client nil on /api/edit, got %d", rec.Code)
	}
}
