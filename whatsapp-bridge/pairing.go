package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"strings"
	"time"
	"unicode"

	"github.com/mdp/qrterminal/v3"
	"go.mau.fi/whatsmeow"
	"rsc.io/qr"
)

var (
	errAlreadyPaired = errors.New("already_paired")
	errInvalidPhone  = errors.New("invalid_phone")
)

type PairingSnapshot struct {
	Status            string `json:"status"`
	Paired            bool   `json:"paired"`
	Connected         bool   `json:"connected"`
	JID               string `json:"jid,omitempty"`
	BotName           string `json:"botName,omitempty"`
	QRSVG             string `json:"qrSvg,omitempty"`
	QRExpiresAt       string `json:"qrExpiresAt,omitempty"`
	PairCode          string `json:"pairCode,omitempty"`
	PairCodeExpiresAt string `json:"pairCodeExpiresAt,omitempty"`
	LastError         string `json:"lastError,omitempty"`
}

type pairingState struct {
	sessionID         uint64
	status            string
	qrSVG             string
	qrExpiresAt       time.Time
	pairCode          string
	pairCodeExpiresAt time.Time
	lastError         string
	cancel            context.CancelFunc
}

func (b *Bridge) isPairedClient() bool {
	return b.client != nil && b.client.Store != nil && b.client.Store.ID != nil
}

func renderQRSVG(code string) (string, error) {
	if strings.TrimSpace(code) == "" {
		return "", errors.New("empty_qr_code")
	}
	q, err := qr.Encode(code, qr.L)
	if err != nil {
		return "", err
	}
	const quiet = 4
	total := q.Size + quiet*2

	var sb strings.Builder
	sb.Grow(q.Size * q.Size * 2)
	fmt.Fprintf(
		&sb,
		`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 %d %d" shape-rendering="crispEdges" role="img" aria-label="WhatsApp QR Code">`,
		total,
		total,
	)
	sb.WriteString(`<rect width="100%" height="100%" fill="#ffffff"/>`)
	sb.WriteString(`<path fill="#111827" d="`)
	for y := 0; y < q.Size; y++ {
		x := 0
		for x < q.Size {
			if !q.Black(x, y) {
				x++
				continue
			}
			runStart := x
			for x < q.Size && q.Black(x, y) {
				x++
			}
			runLen := x - runStart
			fmt.Fprintf(&sb, "M%d %dh%dv1h-%dz", runStart+quiet, y+quiet, runLen, runLen)
		}
	}
	sb.WriteString(`"/></svg>`)
	return sb.String(), nil
}

func sanitizePhoneDigits(raw string) (string, error) {
	var sb strings.Builder
	for _, r := range raw {
		if unicode.IsDigit(r) {
			sb.WriteRune(r)
		}
	}
	digits := sb.String()
	if len(digits) < 8 || len(digits) > 15 {
		return "", errInvalidPhone
	}
	return digits, nil
}

func formatPairCode(raw string) string {
	var sb strings.Builder
	for _, r := range raw {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			sb.WriteRune(unicode.ToUpper(r))
		}
	}
	clean := sb.String()
	if len(clean) == 8 {
		return clean[:4] + "-" + clean[4:]
	}
	return clean
}

func (b *Bridge) markPaired() {
	b.pairMu.Lock()
	defer b.pairMu.Unlock()
	if b.pairing.cancel != nil {
		b.pairing.cancel()
		b.pairing.cancel = nil
	}
	b.pairing.status = "paired"
	b.pairing.qrSVG = ""
	b.pairing.qrExpiresAt = time.Time{}
	b.pairing.pairCode = ""
	b.pairing.pairCodeExpiresAt = time.Time{}
	b.pairing.lastError = ""
}

func (b *Bridge) markLoggedOut(lastErr string) {
	b.pairMu.Lock()
	defer b.pairMu.Unlock()
	if b.pairing.cancel != nil {
		b.pairing.cancel()
		b.pairing.cancel = nil
	}
	b.pairing.status = "idle"
	b.pairing.qrSVG = ""
	b.pairing.qrExpiresAt = time.Time{}
	b.pairing.pairCode = ""
	b.pairing.pairCodeExpiresAt = time.Time{}
	b.pairing.lastError = lastErr
}

func (b *Bridge) getPairingSnapshot() PairingSnapshot {
	now := time.Now().UTC()
	var jid string
	if b.client != nil && b.client.Store != nil && b.client.Store.ID != nil {
		jid = b.client.Store.ID.User
	}
	connected := b.client != nil && b.client.IsConnected()

	b.pairMu.Lock()
	defer b.pairMu.Unlock()

	if jid != "" {
		b.pairing.status = "paired"
		b.pairing.qrSVG = ""
		b.pairing.qrExpiresAt = time.Time{}
		b.pairing.pairCode = ""
		b.pairing.pairCodeExpiresAt = time.Time{}
		b.pairing.lastError = ""
		return PairingSnapshot{
			Status:    "paired",
			Paired:    true,
			Connected: connected,
			JID:       jid,
			BotName:   b.resolveBotProfileName(),
		}
	}

	if b.pairing.qrSVG != "" && !b.pairing.qrExpiresAt.IsZero() && now.After(b.pairing.qrExpiresAt) {
		b.pairing.qrSVG = ""
		b.pairing.qrExpiresAt = time.Time{}
		if b.pairing.status == "awaiting_qr" {
			b.pairing.status = "timeout"
		}
	}
	if b.pairing.pairCode != "" && !b.pairing.pairCodeExpiresAt.IsZero() && now.After(b.pairing.pairCodeExpiresAt) {
		b.pairing.pairCode = ""
		b.pairing.pairCodeExpiresAt = time.Time{}
		if b.pairing.status == "awaiting_code" {
			b.pairing.status = "timeout"
		}
	}

	status := b.pairing.status
	if status == "" {
		status = "idle"
	}

	snap := PairingSnapshot{
		Status:    status,
		Paired:    false,
		Connected: connected,
		LastError: b.pairing.lastError,
	}
	if b.pairing.qrSVG != "" {
		snap.QRSVG = b.pairing.qrSVG
		if !b.pairing.qrExpiresAt.IsZero() {
			snap.QRExpiresAt = b.pairing.qrExpiresAt.UTC().Format(time.RFC3339)
		}
	}
	if b.pairing.pairCode != "" {
		snap.PairCode = b.pairing.pairCode
		if !b.pairing.pairCodeExpiresAt.IsZero() {
			snap.PairCodeExpiresAt = b.pairing.pairCodeExpiresAt.UTC().Format(time.RFC3339)
		}
	}
	return snap
}

func (b *Bridge) startQRSessionLocked(ctx context.Context, clearPairCode bool) (<-chan struct{}, error) {
	if b.isPairedClient() {
		b.markPaired()
		return nil, errAlreadyPaired
	}
	if b.client == nil || b.client.Store == nil {
		return nil, errors.New("bridge_not_ready")
	}

	b.pairMu.Lock()
	if b.pairing.cancel != nil {
		b.pairing.cancel()
		b.pairing.cancel = nil
	}
	b.pairing.sessionID++
	mySessionID := b.pairing.sessionID
	b.pairMu.Unlock()

	if b.client.IsConnected() {
		b.client.Disconnect()
		time.Sleep(150 * time.Millisecond)
	}

	sessionCtx, cancel := context.WithCancel(context.Background())
	qrChan, err := b.client.GetQRChannel(sessionCtx)
	if err != nil {
		cancel()
		b.pairMu.Lock()
		if b.pairing.sessionID == mySessionID {
			b.pairing.status = "error"
			b.pairing.lastError = "qr_channel_failed"
		}
		b.pairMu.Unlock()
		return nil, err
	}

	if err := b.client.Connect(); err != nil {
		cancel()
		b.pairMu.Lock()
		if b.pairing.sessionID == mySessionID {
			b.pairing.status = "error"
			b.pairing.lastError = "connect_failed"
		}
		b.pairMu.Unlock()
		return nil, err
	}

	b.pairMu.Lock()
	b.pairing.cancel = cancel
	b.pairing.status = "idle"
	b.pairing.qrSVG = ""
	b.pairing.qrExpiresAt = time.Time{}
	if clearPairCode {
		b.pairing.pairCode = ""
		b.pairing.pairCodeExpiresAt = time.Time{}
	}
	b.pairing.lastError = ""
	b.pairMu.Unlock()

	firstCodeCh := make(chan struct{})
	go func(sessionID uint64) {
		signaled := false
		signal := func() {
			if !signaled {
				signaled = true
				close(firstCodeCh)
			}
		}
		defer signal()

		for evt := range qrChan {
			switch evt.Event {
			case "code":
				svg, err := renderQRSVG(evt.Code)
				if err != nil {
					log.Printf("[bridge] QR SVG encoding failed: %v", err)
					b.pairMu.Lock()
					if b.pairing.sessionID == sessionID {
						b.pairing.status = "error"
						b.pairing.lastError = "qr_encode_failed"
					}
					b.pairMu.Unlock()
					signal()
					continue
				}
				ttl := evt.Timeout
				if ttl <= 0 {
					ttl = 45 * time.Second
				}
				b.pairMu.Lock()
				// Ignore stale session events and keep active 8-digit code intact
				if b.pairing.sessionID == sessionID && b.pairing.pairCode == "" {
					b.pairing.status = "awaiting_qr"
					b.pairing.qrSVG = svg
					b.pairing.qrExpiresAt = time.Now().UTC().Add(ttl)
					b.pairing.lastError = ""
				}
				b.pairMu.Unlock()
				if b.cfg.LogQRToStdout {
					log.Println("[bridge] LOG_QR_TO_STDOUT enabled; scan this WhatsApp QR code:")
					qrterminal.GenerateHalfBlock(evt.Code, qrterminal.L, os.Stdout)
				}
				signal()
			case "success":
				log.Println("[bridge] WhatsApp pairing succeeded")
				b.markPaired()
				signal()
			case "timeout":
				b.pairMu.Lock()
				if b.pairing.sessionID == sessionID {
					b.pairing.qrSVG = ""
					b.pairing.qrExpiresAt = time.Time{}
					b.pairing.pairCode = ""
					b.pairing.pairCodeExpiresAt = time.Time{}
					if !b.isPairedClient() {
						b.pairing.status = "timeout"
					}
				}
				b.pairMu.Unlock()
				log.Println("[bridge] WhatsApp pairing window timed out")
				signal()
			case "error":
				errCode := "pair_error"
				if evt.Error != nil {
					log.Printf("[bridge] WhatsApp pairing error: %v", evt.Error)
					errCode = "pair_error"
				} else {
					log.Println("[bridge] WhatsApp pairing error (no detail)")
				}
				b.pairMu.Lock()
				if b.pairing.sessionID == sessionID && !b.isPairedClient() {
					b.pairing.status = "error"
					b.pairing.lastError = errCode
					b.pairing.qrSVG = ""
					b.pairing.qrExpiresAt = time.Time{}
				}
				b.pairMu.Unlock()
				signal()
			default:
				b.pairMu.Lock()
				if b.pairing.sessionID == sessionID && !b.isPairedClient() {
					b.pairing.status = "error"
					b.pairing.lastError = evt.Event
					b.pairing.qrSVG = ""
					b.pairing.qrExpiresAt = time.Time{}
				}
				b.pairMu.Unlock()
				log.Printf("[bridge] WhatsApp pairing event: %s", evt.Event)
				signal()
			}
		}
	}(mySessionID)

	_ = ctx
	return firstCodeCh, nil
}

func (b *Bridge) startQRSession(ctx context.Context) (PairingSnapshot, error) {
	if b.isPairedClient() {
		return b.getPairingSnapshot(), nil
	}
	b.pairOpMu.Lock()
	defer b.pairOpMu.Unlock()

	if b.isPairedClient() {
		return b.getPairingSnapshot(), nil
	}
	firstCodeCh, err := b.startQRSessionLocked(ctx, true)
	if err != nil {
		if errors.Is(err, errAlreadyPaired) {
			return b.getPairingSnapshot(), nil
		}
		return b.getPairingSnapshot(), err
	}

	waitTimer := time.NewTimer(15 * time.Second)
	defer waitTimer.Stop()
	select {
	case <-firstCodeCh:
	case <-waitTimer.C:
	case <-ctx.Done():
	}

	return b.getPairingSnapshot(), nil
}

func (b *Bridge) requestPairCode(ctx context.Context, rawPhone string) (PairingSnapshot, error) {
	digits, err := sanitizePhoneDigits(rawPhone)
	if err != nil {
		return b.getPairingSnapshot(), err
	}

	b.pairOpMu.Lock()
	defer b.pairOpMu.Unlock()

	if b.isPairedClient() {
		return b.getPairingSnapshot(), errAlreadyPaired
	}

	firstCodeCh, err := b.startQRSessionLocked(ctx, true)
	if err != nil {
		return b.getPairingSnapshot(), err
	}

	waitTimer := time.NewTimer(12 * time.Second)
	select {
	case <-firstCodeCh:
	case <-waitTimer.C:
	case <-ctx.Done():
		waitTimer.Stop()
		return b.getPairingSnapshot(), ctx.Err()
	}
	waitTimer.Stop()

	code, err := b.client.PairPhone(ctx, digits, true, whatsmeow.PairClientChrome, "Chrome (Linux)")
	if err != nil {
		b.pairMu.Lock()
		b.pairing.status = "error"
		b.pairing.lastError = "pair_code_failed"
		b.pairMu.Unlock()
		log.Printf("[bridge] PairPhone request failed: %v", err)
		return b.getPairingSnapshot(), err
	}

	formatted := formatPairCode(code)
	b.pairMu.Lock()
	b.pairing.status = "awaiting_code"
	b.pairing.pairCode = formatted
	b.pairing.pairCodeExpiresAt = time.Now().UTC().Add(150 * time.Second)
	b.pairing.qrSVG = ""
	b.pairing.qrExpiresAt = time.Time{}
	b.pairing.lastError = ""
	b.pairMu.Unlock()
	log.Println("[bridge] WhatsApp 8-digit pairing code generated in memory")

	return b.getPairingSnapshot(), nil
}

func (b *Bridge) logoutSession(ctx context.Context) (PairingSnapshot, error) {
	b.pairOpMu.Lock()
	defer b.pairOpMu.Unlock()

	b.pairMu.Lock()
	b.pairing.sessionID++
	if b.pairing.cancel != nil {
		b.pairing.cancel()
		b.pairing.cancel = nil
	}
	b.pairMu.Unlock()

	if b.client != nil {
		if b.isPairedClient() {
			if err := b.client.Logout(ctx); err != nil {
				log.Printf("[bridge] Logout RPC failed, forcing local disconnect/delete: %v", err)
				b.client.Disconnect()
				_ = b.client.Store.Delete(ctx)
			}
		} else {
			b.client.Disconnect()
		}
	}

	b.markLoggedOut("")
	log.Println("[bridge] WhatsApp session unlinked cleanly")
	return b.getPairingSnapshot(), nil
}
