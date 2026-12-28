package main

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestRenderQRSVG(t *testing.T) {
	svg, err := renderQRSVG("2@test-qr-payload-not-real")
	if err != nil {
		t.Fatalf("expected valid SVG, got error: %v", err)
	}
	if !strings.HasPrefix(svg, "<svg ") || !strings.HasSuffix(svg, "</svg>") {
		t.Fatalf("expected SVG wrapper, got: %.40s", svg)
	}
	if strings.Contains(strings.ToLower(svg), "<script") {
		t.Fatalf("SVG must never contain script tags")
	}
	if !strings.Contains(svg, `<path fill="#111827" d="M`) {
		t.Fatalf("expected compact path data in QR SVG")
	}
}

func TestSanitizePhoneDigits(t *testing.T) {
	digits, err := sanitizePhoneDigits("+39 000 123-4567")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if digits != "390001234567" {
		t.Fatalf("got %q, want %q", digits, "390001234567")
	}
	if _, err := sanitizePhoneDigits("1234"); err == nil {
		t.Fatalf("expected error for too-short phone number")
	}
}

func TestFormatPairCode(t *testing.T) {
	if got := formatPairCode("ab12cd34"); got != "AB12-CD34" {
		t.Fatalf("got %q, want %q", got, "AB12-CD34")
	}
	if got := formatPairCode("WXYZ-1234"); got != "WXYZ-1234" {
		t.Fatalf("got %q, want %q", got, "WXYZ-1234")
	}
}

func TestLoadConfigLogQRDefaultsFalse(t *testing.T) {
	t.Setenv("LOG_QR_TO_STDOUT", "")
	if cfg := loadConfig(); cfg.LogQRToStdout {
		t.Fatalf("expected LogQRToStdout to default to false")
	}
	t.Setenv("LOG_QR_TO_STDOUT", "true")
	if cfg := loadConfig(); !cfg.LogQRToStdout {
		t.Fatalf("expected LogQRToStdout to be true when explicitly enabled")
	}
}

func TestPairingStatusEndpointRequiresHMAC(t *testing.T) {
	b := &Bridge{
		cfg: Config{
			ListenAddr:   ":0",
			SharedSecret: "test-secret",
		},
	}
	srv := b.buildHTTPServer()

	// Unsigned request must be rejected with 401
	reqUnsigned := httptest.NewRequest(http.MethodPost, "/api/pairing/status", bytes.NewReader([]byte(`{}`)))
	recUnsigned := httptest.NewRecorder()
	srv.Handler.ServeHTTP(recUnsigned, reqUnsigned)
	if recUnsigned.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for unsigned request, got %d", recUnsigned.Code)
	}

	// Properly signed request must return 200 JSON snapshot
	body := []byte(`{}`)
	reqSigned := httptest.NewRequest(http.MethodPost, "/api/pairing/status", bytes.NewReader(body))
	reqSigned.Header.Set("Content-Type", "application/json")
	reqSigned.Header.Set("X-EcoTurni-Signature", SignPayload(b.cfg.SharedSecret, body))
	recSigned := httptest.NewRecorder()
	srv.Handler.ServeHTTP(recSigned, reqSigned)
	if recSigned.Code != http.StatusOK {
		t.Fatalf("expected 200 for signed request, got %d: %s", recSigned.Code, recSigned.Body.String())
	}
	if !strings.Contains(recSigned.Body.String(), `"status":"idle"`) {
		t.Fatalf("unexpected response body: %s", recSigned.Body.String())
	}
}
