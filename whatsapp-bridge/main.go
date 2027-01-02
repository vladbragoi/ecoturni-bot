package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waCompanionReg"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/store/sqlstore"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	waLog "go.mau.fi/whatsmeow/util/log"
	"google.golang.org/protobuf/proto"
	_ "modernc.org/sqlite"
)

const (
	maxImageBytes          = 5 * 1024 * 1024 // 5 MiB cap for images
	maxDocBytes            = 8 * 1024 * 1024 // 8 MiB cap for PDF/documents
	maxMediaBytes          = maxDocBytes
	maxAPIBodyBytes        = 1 << 20 // 1 MiB cap for inbound API requests
	mediaDownloadTimeout   = 15 * time.Second
	maxConcurrentDownloads = 2
	maxConcurrentWebhooks  = 16
)

var (
	confirmCancelRE    = regexp.MustCompile(`(?i)^(confermo|si confermo|sì confermo|ok confermo|procedi|annulla|no annulla|annullo)$`)
	pdfCaptionRE       = regexp.MustCompile(`(?i)(calendario|raccolta|comune|volantino|bidon|regolamento|dizionario|importa|turnazione)`)
	waInviteCodeRE     = regexp.MustCompile(`^[A-Za-z0-9_-]{16,40}$`)
	waInviteNotFoundRE = regexp.MustCompile(`(?i)(404|410|gone|not-authorized|expired|revoked|item-not-found)`)
)

type Config struct {
	ListenAddr       string
	WorkerWebhookURL string
	SharedSecret     string
	SessionDBPath    string
	LogQRToStdout    bool
}

type MediaAttachment struct {
	Kind       string `json:"kind"`
	MimeType   string `json:"mimeType"`
	DataBase64 string `json:"dataBase64"`
	Filename   string `json:"filename,omitempty"`
}

type GroupParticipant struct {
	ExternalUserID string `json:"externalUserId"`
	DisplayName    string `json:"displayName"`
	PhoneOrHandle  string `json:"phoneOrHandle,omitempty"`
	IsBot          bool   `json:"isBot,omitempty"`
}

type OutboundWebhookMessage struct {
	Type             string           `json:"type"`
	Channel          string           `json:"channel"`
	EventID          string           `json:"eventId"`
	ChatID           string           `json:"chatId"`
	ChatName         string           `json:"chatName,omitempty"`
	BotName          string           `json:"botName,omitempty"`
	IsGroup          bool             `json:"isGroup"`
	SenderID         string           `json:"senderId"`
	SenderName       string           `json:"senderName"`
	SenderHandle     string           `json:"senderHandle,omitempty"`
	Text             string           `json:"text"`
	IsMentioningBot  bool             `json:"isMentioningBot"`
	IsReplyToBot     bool             `json:"isReplyToBot"`
	ReplyToText      string           `json:"replyToText,omitempty"`
	MentionedUserIDs []string         `json:"mentionedUserIds,omitempty"`
	Media            *MediaAttachment `json:"media,omitempty"`
	TimestampIso     string           `json:"timestampIso"`
}

type OutboundGroupJoined struct {
	Type         string             `json:"type"`
	Channel      string             `json:"channel"`
	EventID      string             `json:"eventId"`
	ChatID       string             `json:"chatId"`
	ChatName     string             `json:"chatName"`
	BotName      string             `json:"botName,omitempty"`
	Participants []GroupParticipant `json:"participants"`
	TimestampIso string             `json:"timestampIso"`
}

type OutboundBridgeEvent struct {
	Type         string `json:"type"`
	Channel      string `json:"channel"`
	EventID      string `json:"eventId"`
	Reason       string `json:"reason,omitempty"`
	TimestampIso string `json:"timestampIso"`
}

type Bridge struct {
	cfg        Config
	client     *whatsmeow.Client
	httpClient *http.Client
	mediaCache *mediaCache
	dlSem      chan struct{}
	webhookSem chan struct{}
	wg         sync.WaitGroup
	pairMu     sync.Mutex
	pairOpMu           sync.Mutex
	pairing            pairingState
	silentJoinMu       sync.Mutex
	silentJoinSuppress map[string]time.Time
}

func loadConfig() Config {
	dataDir := os.Getenv("DATA_DIR")
	if dataDir == "" {
		dataDir = "./data"
	}
	listen := os.Getenv("LISTEN_ADDR")
	if listen == "" {
		listen = ":8090"
	}
	logQR := strings.EqualFold(strings.TrimSpace(os.Getenv("LOG_QR_TO_STDOUT")), "true") ||
		strings.TrimSpace(os.Getenv("LOG_QR_TO_STDOUT")) == "1"
	return Config{
		ListenAddr:       listen,
		WorkerWebhookURL: strings.TrimRight(os.Getenv("WORKER_WEBHOOK_URL"), "/"),
		SharedSecret:     os.Getenv("BRIDGE_SHARED_SECRET"),
		SessionDBPath:    filepath.Join(dataDir, "whatsapp_session.db"),
		LogQRToStdout:    logQR,
	}
}

func (b *Bridge) enqueueWorkerPost(payload any) {
	if b.webhookSem != nil {
		select {
		case b.webhookSem <- struct{}{}:
		default:
			log.Println("[bridge] outbound webhook queue full; dropping event")
			return
		}
	}
	b.wg.Add(1)
	go func() {
		defer b.wg.Done()
		if b.webhookSem != nil {
			defer func() { <-b.webhookSem }()
		}
		b.postToWorker(payload)
	}()
}

func (b *Bridge) postToWorker(payload any) {
	if b.cfg.WorkerWebhookURL == "" {
		log.Println("[bridge] WORKER_WEBHOOK_URL is empty; dropping outbound event")
		return
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		log.Printf("[bridge] marshal error: %v", err)
		return
	}
	const webhookPath = "/webhook/bridge/whatsapp"
	endpoint := b.cfg.WorkerWebhookURL + webhookPath

	for attempt := 1; attempt <= 2; attempt++ {
		tsSec := time.Now().Unix()
		req, err := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(raw))
		if err != nil {
			log.Printf("[bridge] request build error: %v", err)
			return
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-EcoTurni-Timestamp", strconv.FormatInt(tsSec, 10))
		req.Header.Set("X-EcoTurni-Signature-V2", SignPayloadV2(b.cfg.SharedSecret, tsSec, http.MethodPost, webhookPath, raw))
		req.Header.Set("X-EcoTurni-Signature", SignPayload(b.cfg.SharedSecret, raw))

		resp, err := b.httpClient.Do(req)
		if err != nil {
			log.Printf("[bridge] webhook delivery error (attempt %d): %v", attempt, err)
			if attempt == 1 {
				time.Sleep(500 * time.Millisecond)
				continue
			}
			return
		}
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		_ = resp.Body.Close()
		if resp.StatusCode >= 500 && attempt == 1 {
			log.Printf("[bridge] worker transient %d, retrying once", resp.StatusCode)
			time.Sleep(500 * time.Millisecond)
			continue
		}
		if resp.StatusCode >= 300 {
			log.Printf("[bridge] worker rejected event (%d): %s", resp.StatusCode, string(body))
		}
		return
	}
}

func (b *Bridge) downloadWithBounds(dl whatsmeow.DownloadableMessage, maxBytes int) ([]byte, bool) {
	if b.client == nil || dl == nil {
		return nil, false
	}
	if b.dlSem != nil {
		select {
		case b.dlSem <- struct{}{}:
			defer func() { <-b.dlSem }()
		default:
			log.Println("[bridge] media download skipped: concurrency limit reached")
			return nil, false
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), mediaDownloadTimeout)
	defer cancel()
	data, err := b.client.Download(ctx, dl)
	if err != nil {
		log.Printf("[bridge] media download failed: %v", err)
		return nil, false
	}
	if len(data) == 0 || len(data) > maxBytes {
		if len(data) > maxBytes {
			log.Printf("[bridge] media exceeded max cap (%d > %d bytes)", len(data), maxBytes)
		}
		return nil, false
	}
	return data, true
}

func stripBotMention(text, botUser string) string {
	if botUser == "" || text == "" {
		return text
	}
	re := regexp.MustCompile(`(?i)(?:^|\s)@` + regexp.QuoteMeta(botUser) + `\b`)
	cleaned := re.ReplaceAllString(text, " ")
	return strings.TrimSpace(strings.Join(strings.Fields(cleaned), " "))
}

func (b *Bridge) resolveBotProfileName() string {
	if b.client == nil || b.client.Store == nil {
		return ""
	}
	raw := strings.TrimSpace(b.client.Store.BusinessName)
	if raw == "" {
		raw = strings.TrimSpace(b.client.Store.PushName)
	}
	if raw == "" {
		return ""
	}
	collapsed := strings.Join(strings.Fields(raw), " ")
	runes := []rune(collapsed)
	if len(runes) > 80 {
		collapsed = strings.TrimSpace(string(runes[:80]))
	}
	return collapsed
}

func (b *Bridge) resolveSenderPhoneUser(ctx context.Context, sender types.JID, senderAlt types.JID) string {
	if sender.Server == types.DefaultUserServer || sender.Server == types.LegacyUserServer {
		return sender.User
	}
	if senderAlt.User != "" && (senderAlt.Server == types.DefaultUserServer || senderAlt.Server == types.LegacyUserServer) {
		return senderAlt.User
	}
	if (sender.Server == types.HiddenUserServer || sender.Server == types.HostedLIDServer) &&
		b.client != nil && b.client.Store != nil && b.client.Store.LIDs != nil {
		if pn, err := b.client.Store.LIDs.GetPNForLID(ctx, sender.ToNonAD()); err == nil && pn.User != "" {
			return pn.User
		}
	}
	return sender.User
}

func isBotParticipant(p types.GroupParticipant, phoneUser, botUser, botLID string) bool {
	if botUser != "" && (p.JID.User == botUser || phoneUser == botUser || p.PhoneNumber.User == botUser) {
		return true
	}
	if botLID != "" && (p.JID.User == botLID || p.LID.User == botLID) {
		return true
	}
	return false
}

func (b *Bridge) extractParticipants(groupInfo *types.GroupInfo) []GroupParticipant {
	if groupInfo == nil {
		return nil
	}
	botUser := ""
	botLID := ""
	if b.client != nil && b.client.Store != nil {
		if b.client.Store.ID != nil {
			botUser = b.client.Store.ID.User
		}
		if !b.client.Store.LID.IsEmpty() {
			botLID = b.client.Store.LID.User
		}
	}
	participants := make([]GroupParticipant, 0, len(groupInfo.Participants))
	for _, p := range groupInfo.Participants {
		userID := p.JID.ToNonAD().String()
		name := p.DisplayName
		if name == "" && b.client != nil && b.client.Store != nil && b.client.Store.Contacts != nil {
			if contact, err := b.client.Store.Contacts.GetContact(context.Background(), p.JID.ToNonAD()); err == nil {
				if contact.FullName != "" {
					name = contact.FullName
				} else if contact.PushName != "" {
					name = contact.PushName
				}
			}
		}
		if name == "" {
			name = p.JID.User
		}
		phoneUser := b.resolveSenderPhoneUser(context.Background(), p.JID, p.PhoneNumber)
		participants = append(participants, GroupParticipant{
			ExternalUserID: userID,
			DisplayName:    name,
			PhoneOrHandle:  phoneUser,
			IsBot:          isBotParticipant(p, phoneUser, botUser, botLID),
		})
	}
	return participants
}

func (b *Bridge) handleWhatsAppEvent(rawEvt any) {
	switch evt := rawEvt.(type) {
	case *events.PairSuccess:
		b.markPaired()
		log.Printf("[bridge] WhatsApp device paired (platform=%s)", evt.Platform)

	case *events.PairError:
		log.Printf("[bridge] WhatsApp pair error: %v", evt.Error)
		b.pairMu.Lock()
		if !b.isPairedClient() {
			b.pairing.status = "error"
			b.pairing.lastError = "pair_error"
		}
		b.pairMu.Unlock()

	case *events.PairPasskeyRequest:
		log.Println("[bridge] WhatsApp requested passkey verification during pairing")

	case *events.PairPasskeyError:
		log.Printf("[bridge] WhatsApp passkey pairing error: %v", evt.Error)

	case *events.PairCodeRefresh:
		log.Printf("[bridge] WhatsApp requested pair code refresh (manual=%v)", evt.ForceManualRefresh)

	case *events.ConnectFailure:
		log.Printf("[bridge] WhatsApp connect failure: reason=%s msg=%s", evt.Reason.String(), evt.Message)

	case *events.Connected:
		if b.isPairedClient() {
			b.markPaired()
		}

	case *events.LoggedOut:
		reason := evt.Reason.String()
		b.markLoggedOut(reason)
		log.Printf("[bridge] WhatsApp session logged out: %s", reason)
		b.enqueueWorkerPost(OutboundBridgeEvent{
			Type:         "bridge_disconnected",
			Channel:      "whatsapp",
			EventID:      fmt.Sprintf("logout-%d", time.Now().UnixNano()),
			Reason:       reason,
			TimestampIso: time.Now().UTC().Format(time.RFC3339),
		})

	case *events.JoinedGroup:
		if b.isSilentJoinSuppressed(evt.JID) {
			log.Printf("[bridge] suppressed group_joined webhook for silent invite join")
			return
		}
		groupInfo, err := b.client.GetGroupInfo(context.Background(), evt.JID)
		if err != nil {
			log.Printf("[bridge] failed reading joined group info: %v", err)
			return
		}
		b.enqueueWorkerPost(OutboundGroupJoined{
			Type:         "group_joined",
			Channel:      "whatsapp",
			EventID:      fmt.Sprintf("join-%d", time.Now().UnixNano()),
			ChatID:       evt.JID.ToNonAD().String(),
			ChatName:     groupInfo.Name,
			BotName:      b.resolveBotProfileName(),
			Participants: b.extractParticipants(groupInfo),
			TimestampIso: time.Now().UTC().Format(time.RFC3339),
		})

	case *events.Message:
		if evt.Info.IsFromMe {
			return
		}
		b.forwardIncomingMessage(evt)
	}
}

func (b *Bridge) forwardIncomingMessage(evt *events.Message) {
	msg := unwrapMessage(evt.Message)
	if msg == nil {
		return
	}

	chatID := evt.Info.Chat.ToNonAD().String()
	now := time.Now()
	var text string
	var ctxInfo *waE2E.ContextInfo
	isDocument := false

	switch {
	case msg.Conversation != nil:
		text = msg.GetConversation()
	case msg.ExtendedTextMessage != nil:
		text = msg.ExtendedTextMessage.GetText()
		ctxInfo = msg.ExtendedTextMessage.GetContextInfo()
	case msg.ImageMessage != nil:
		text = msg.ImageMessage.GetCaption()
		ctxInfo = msg.ImageMessage.GetContextInfo()
	case msg.DocumentMessage != nil:
		text = msg.DocumentMessage.GetCaption()
		ctxInfo = msg.DocumentMessage.GetContextInfo()
		isDocument = true
	default:
		// Audio/stickers/etc. are not processed by EcoTurni — skip download to save RAM & bandwidth
		return
	}

	botUser := ""
	if b.client != nil && b.client.Store != nil && b.client.Store.ID != nil {
		botUser = b.client.Store.ID.User
	}

	isMentioningBot := false
	isReplyToBot := false
	var replyToText string
	var mentionedOthers []string

	if ctxInfo != nil {
		for _, m := range ctxInfo.GetMentionedJID() {
			parsed, err := types.ParseJID(m)
			if err == nil && botUser != "" && parsed.User == botUser {
				isMentioningBot = true
			} else {
				mentionedOthers = append(mentionedOthers, m)
			}
		}
		if qp := ctxInfo.GetParticipant(); qp != "" && botUser != "" {
			if parsed, err := types.ParseJID(qp); err == nil && parsed.User == botUser {
				isReplyToBot = true
			}
		}
	}

	trimmedText := strings.TrimSpace(text)
	// Gate normal group traffic BEFORE downloading any media (saves bandwidth, RAM & Worker calls)
	if evt.Info.IsGroup && !isMentioningBot && !isReplyToBot && !strings.HasPrefix(trimmedText, "/") {
		isConfirmCancel := confirmCancelRE.MatchString(trimmedText)
		isRelevantDoc := isDocument && (trimmedText == "" || pdfCaptionRE.MatchString(trimmedText))
		if !isConfirmCancel && !isRelevantDoc {
			return
		}
	}

	if isMentioningBot && botUser != "" {
		text = stripBotMention(text, botUser)
	}

	var media *MediaAttachment
	var mediaRawBytes int

	switch {
	case msg.ImageMessage != nil:
		if fileLen := msg.ImageMessage.GetFileLength(); fileLen > maxImageBytes {
			log.Printf("[bridge] image pre-download cap exceeded (%d bytes)", fileLen)
		} else if data, ok := b.downloadWithBounds(msg.ImageMessage, maxImageBytes); ok {
			mime := defaultIfEmpty(msg.ImageMessage.GetMimetype(), "image/jpeg")
			data, mime = optimizeImageForLLM(data, mime)
			media = &MediaAttachment{
				Kind:       "image",
				MimeType:   mime,
				DataBase64: base64.StdEncoding.EncodeToString(data),
			}
			mediaRawBytes = len(data)
		}
	case msg.DocumentMessage != nil:
		if fileLen := msg.DocumentMessage.GetFileLength(); fileLen > maxDocBytes {
			log.Printf("[bridge] document pre-download cap exceeded (%d bytes)", fileLen)
		} else if data, ok := b.downloadWithBounds(msg.DocumentMessage, maxDocBytes); ok {
			mime := defaultIfEmpty(msg.DocumentMessage.GetMimetype(), "application/octet-stream")
			media = &MediaAttachment{
				Kind:       documentAttachmentKind(mime),
				MimeType:   mime,
				DataBase64: base64.StdEncoding.EncodeToString(data),
				Filename:   msg.DocumentMessage.GetFileName(),
			}
			mediaRawBytes = len(data)
		}
	}

	if media != nil && mediaRawBytes > 0 {
		b.mediaCache.put(chatID, evt.Info.ID, media, mediaRawBytes, now)
	}

	if ctxInfo != nil && ctxInfo.GetQuotedMessage() != nil {
		quoted := unwrapMessage(ctxInfo.GetQuotedMessage())
		replyToText = extractQuotedText(quoted)

		if media == nil {
			if stanzaID := ctxInfo.GetStanzaID(); stanzaID != "" {
				media = b.mediaCache.get(chatID, stanzaID, now)
			}
			if media == nil && quoted != nil {
				if quotedImg := quoted.GetImageMessage(); quotedImg != nil {
					if canDownloadQuotedImage(quotedImg) && quotedImg.GetFileLength() <= maxImageBytes {
						if data, ok := b.downloadWithBounds(quotedImg, maxImageBytes); ok {
							mime := defaultIfEmpty(quotedImg.GetMimetype(), "image/jpeg")
							data, mime = optimizeImageForLLM(data, mime)
							media = &MediaAttachment{
								Kind:       "image",
								MimeType:   mime,
								DataBase64: base64.StdEncoding.EncodeToString(data),
							}
						}
					}
					if media == nil {
						media = fallbackQuotedImageThumbnail(quotedImg)
					}
				} else if quotedDoc := quoted.GetDocumentMessage(); quotedDoc != nil {
					if canDownloadQuotedDocument(quotedDoc) && quotedDoc.GetFileLength() <= maxDocBytes {
						if data, ok := b.downloadWithBounds(quotedDoc, maxDocBytes); ok {
							mime := defaultIfEmpty(quotedDoc.GetMimetype(), "application/octet-stream")
							media = &MediaAttachment{
								Kind:       documentAttachmentKind(mime),
								MimeType:   mime,
								DataBase64: base64.StdEncoding.EncodeToString(data),
								Filename:   quotedDoc.GetFileName(),
							}
						}
					}
				}
			}
		}
	}

	chatName := ""
	if evt.Info.IsGroup && b.client != nil {
		if info, err := b.client.GetGroupInfo(context.Background(), evt.Info.Chat); err == nil {
			chatName = info.Name
		}
	}

	senderName := evt.Info.PushName
	if senderName == "" {
		senderName = evt.Info.Sender.User
	}

	payload := OutboundWebhookMessage{
		Type:             "message",
		Channel:          "whatsapp",
		EventID:          evt.Info.ID,
		ChatID:           chatID,
		ChatName:         chatName,
		BotName:          b.resolveBotProfileName(),
		IsGroup:          evt.Info.IsGroup,
		SenderID:         evt.Info.Sender.ToNonAD().String(),
		SenderName:       senderName,
		SenderHandle:     b.resolveSenderPhoneUser(context.Background(), evt.Info.Sender, evt.Info.SenderAlt),
		Text:             text,
		IsMentioningBot:  isMentioningBot,
		IsReplyToBot:     isReplyToBot,
		ReplyToText:      replyToText,
		MentionedUserIDs: mentionedOthers,
		Media:            media,
		TimestampIso:     evt.Info.Timestamp.UTC().Format(time.RFC3339),
	}

	b.enqueueWorkerPost(payload)
}

// verifyRequest enforces POST-only, a strict 1 MiB body limit (413), and HMAC v2 (with v1 fallback).
func (b *Bridge) verifyRequest(w http.ResponseWriter, r *http.Request) ([]byte, bool) {
	if r.Method != http.MethodPost {
		http.Error(w, "method_not_allowed", http.StatusMethodNotAllowed)
		return nil, false
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxAPIBodyBytes+1))
	if err != nil {
		http.Error(w, "read_error", http.StatusBadRequest)
		return nil, false
	}
	if len(body) > maxAPIBodyBytes {
		http.Error(w, "payload_too_large", http.StatusRequestEntityTooLarge)
		return nil, false
	}

	tsHeader := r.Header.Get("X-EcoTurni-Timestamp")
	sigV2 := r.Header.Get("X-EcoTurni-Signature-V2")
	var valid bool
	if tsHeader != "" && sigV2 != "" {
		valid = VerifySignatureV2(b.cfg.SharedSecret, tsHeader, r.Method, r.URL.Path, body, sigV2, time.Now())
	} else {
		valid = VerifySignature(b.cfg.SharedSecret, body, r.Header.Get("X-EcoTurni-Signature"))
	}
	if !valid {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return nil, false
	}
	return body, true
}

func (b *Bridge) buildHTTPServer() *http.Server {
	mux := http.NewServeMux()

	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "method_not_allowed", http.StatusMethodNotAllowed)
			return
		}
		connected := b.client != nil && b.client.IsConnected()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"status":    "ok",
			"connected": connected,
		})
	})

	mux.HandleFunc("/api/send", func(w http.ResponseWriter, r *http.Request) {
		body, ok := b.verifyRequest(w, r)
		if !ok {
			return
		}
		var req struct {
			ChatID         string   `json:"chatId"`
			Text           string   `json:"text"`
			ReplyToEventID string   `json:"replyToEventId"`
			MentionUserIDs []string `json:"mentionUserIds"`
		}
		if err := json.Unmarshal(body, &req); err != nil {
			http.Error(w, "bad_request", http.StatusBadRequest)
			return
		}
		jid, err := types.ParseJID(req.ChatID)
		if err != nil {
			http.Error(w, "invalid_chat_id", http.StatusBadRequest)
			return
		}

		msg := &waE2E.Message{}
		if len(req.MentionUserIDs) > 0 || req.ReplyToEventID != "" {
			ctxInfo := &waE2E.ContextInfo{}
			if len(req.MentionUserIDs) > 0 {
				ctxInfo.MentionedJID = req.MentionUserIDs
			}
			if req.ReplyToEventID != "" {
				ctxInfo.StanzaID = proto.String(req.ReplyToEventID)
			}
			msg.ExtendedTextMessage = &waE2E.ExtendedTextMessage{
				Text:        proto.String(req.Text),
				ContextInfo: ctxInfo,
			}
		} else {
			msg.Conversation = proto.String(req.Text)
		}

		if b.client == nil {
			http.Error(w, "bridge_not_ready", http.StatusServiceUnavailable)
			return
		}
		resp, err := b.client.SendMessage(r.Context(), jid, msg)
		if err != nil {
			log.Printf("[bridge] send failed: %v", err)
			http.Error(w, "send_failed", http.StatusBadGateway)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":        true,
			"messageId": string(resp.ID),
		})
	})

	mux.HandleFunc("/api/typing", func(w http.ResponseWriter, r *http.Request) {
		body, ok := b.verifyRequest(w, r)
		if !ok {
			return
		}
		var req struct {
			ChatID string `json:"chatId"`
		}
		if err := json.Unmarshal(body, &req); err != nil || strings.TrimSpace(req.ChatID) == "" {
			http.Error(w, "bad_request", http.StatusBadRequest)
			return
		}
		jid, err := types.ParseJID(req.ChatID)
		if err != nil || jid.User == "" {
			http.Error(w, "invalid_chat_id", http.StatusBadRequest)
			return
		}
		if b.client == nil {
			http.Error(w, "bridge_not_ready", http.StatusServiceUnavailable)
			return
		}
		if err := b.client.SendChatPresence(r.Context(), jid, types.ChatPresenceComposing, types.ChatPresenceMediaText); err != nil {
			log.Printf("[bridge] typing failed: %v", err)
			http.Error(w, "typing_failed", http.StatusBadGateway)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]bool{"ok": true})
	})

	mux.HandleFunc("/api/edit", func(w http.ResponseWriter, r *http.Request) {
		body, ok := b.verifyRequest(w, r)
		if !ok {
			return
		}
		var req struct {
			ChatID    string `json:"chatId"`
			MessageID string `json:"messageId"`
			Text      string `json:"text"`
		}
		if err := json.Unmarshal(body, &req); err != nil ||
			strings.TrimSpace(req.ChatID) == "" ||
			strings.TrimSpace(req.MessageID) == "" ||
			strings.TrimSpace(req.Text) == "" {
			http.Error(w, "bad_request", http.StatusBadRequest)
			return
		}
		jid, err := types.ParseJID(req.ChatID)
		if err != nil || jid.User == "" {
			http.Error(w, "invalid_chat_id", http.StatusBadRequest)
			return
		}
		if b.client == nil {
			http.Error(w, "bridge_not_ready", http.StatusServiceUnavailable)
			return
		}
		editMsg := b.client.BuildEdit(jid, types.MessageID(req.MessageID), &waE2E.Message{
			Conversation: proto.String(req.Text),
		})
		if _, err := b.client.SendMessage(r.Context(), jid, editMsg); err != nil {
			log.Printf("[bridge] edit failed: %v", err)
			http.Error(w, "edit_failed", http.StatusBadGateway)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]bool{"ok": true})
	})

	mux.HandleFunc("/api/dm", func(w http.ResponseWriter, r *http.Request) {
		body, ok := b.verifyRequest(w, r)
		if !ok {
			return
		}
		var req struct {
			UserID string `json:"userId"`
			Text   string `json:"text"`
		}
		if err := json.Unmarshal(body, &req); err != nil {
			http.Error(w, "bad_request", http.StatusBadRequest)
			return
		}
		jid, err := types.ParseJID(req.UserID)
		if err != nil {
			http.Error(w, "invalid_user_id", http.StatusBadRequest)
			return
		}
		if b.client == nil {
			http.Error(w, "bridge_not_ready", http.StatusServiceUnavailable)
			return
		}
		resp, err := b.client.SendMessage(r.Context(), jid.ToNonAD(), &waE2E.Message{
			Conversation: proto.String(req.Text),
		})
		if err != nil {
			log.Printf("[bridge] dm send failed: %v", err)
			http.Error(w, "send_failed", http.StatusBadGateway)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":        true,
			"messageId": string(resp.ID),
		})
	})

	mux.HandleFunc("/api/group-members", func(w http.ResponseWriter, r *http.Request) {
		body, ok := b.verifyRequest(w, r)
		if !ok {
			return
		}
		var req struct {
			ChatID string `json:"chatId"`
		}
		if err := json.Unmarshal(body, &req); err != nil {
			http.Error(w, "bad_request", http.StatusBadRequest)
			return
		}
		jid, err := types.ParseJID(req.ChatID)
		if err != nil {
			http.Error(w, "invalid_chat_id", http.StatusBadRequest)
			return
		}
		if b.client == nil {
			http.Error(w, "bridge_not_ready", http.StatusServiceUnavailable)
			return
		}
		info, err := b.client.GetGroupInfo(r.Context(), jid)
		if err != nil {
			log.Printf("[bridge] group-members fetch failed: %v", err)
			http.Error(w, "group_info_failed", http.StatusBadGateway)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"participants": b.extractParticipants(info),
		})
	})

	mux.HandleFunc("/api/group-join-link", func(w http.ResponseWriter, r *http.Request) {
		body, ok := b.verifyRequest(w, r)
		if !ok {
			return
		}
		var req struct {
			InviteLink string `json:"inviteLink"`
		}
		if err := json.Unmarshal(body, &req); err != nil {
			http.Error(w, "bad_request", http.StatusBadRequest)
			return
		}
		code, err := extractWhatsAppInviteCode(req.InviteLink)
		if err != nil {
			http.Error(w, "invalid_invite_link", http.StatusBadRequest)
			return
		}
		if b.client == nil || !b.client.IsConnected() {
			http.Error(w, "bridge_not_ready", http.StatusServiceUnavailable)
			return
		}

		ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
		defer cancel()

		previewInfo, previewErr := b.client.GetGroupInfoFromLink(ctx, code)
		if previewErr == nil && previewInfo != nil {
			b.markSilentJoin(previewInfo.JID)
		}

		joinedJID, joinErr := b.client.JoinGroupWithLink(ctx, code)
		alreadyJoined := false
		if joinErr != nil {
			if previewErr == nil && previewInfo != nil {
				if info, infoErr := b.client.GetGroupInfo(ctx, previewInfo.JID); infoErr == nil && info != nil {
					joinedJID = previewInfo.JID
					alreadyJoined = true
					joinErr = nil
					previewInfo = info
				}
			}
			if joinErr != nil {
				if waInviteNotFoundRE.MatchString(joinErr.Error()) {
					http.Error(w, "invite_invalid_or_expired", http.StatusNotFound)
					return
				}
				log.Printf("[bridge] group-join-link failed")
				http.Error(w, "group_join_failed", http.StatusBadGateway)
				return
			}
		}

		b.markSilentJoin(joinedJID)
		info, infoErr := b.client.GetGroupInfo(ctx, joinedJID)
		if infoErr != nil || info == nil {
			info = previewInfo
		}

		chatName := ""
		participants := []GroupParticipant{}
		if info != nil {
			chatName = info.Name
			participants = b.extractParticipants(info)
		}

		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":            true,
			"chatId":        joinedJID.ToNonAD().String(),
			"chatName":      chatName,
			"alreadyJoined": alreadyJoined,
			"participants":  participants,
		})
	})

	mux.HandleFunc("/api/pairing/status", func(w http.ResponseWriter, r *http.Request) {
		if _, ok := b.verifyRequest(w, r); !ok {
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(b.getPairingSnapshot())
	})

	mux.HandleFunc("/api/pairing/start", func(w http.ResponseWriter, r *http.Request) {
		if _, ok := b.verifyRequest(w, r); !ok {
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
		defer cancel()
		snap, err := b.startQRSession(ctx)
		if err != nil {
			http.Error(w, "pairing_start_failed", http.StatusBadGateway)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(snap)
	})

	mux.HandleFunc("/api/pairing/code", func(w http.ResponseWriter, r *http.Request) {
		body, ok := b.verifyRequest(w, r)
		if !ok {
			return
		}
		var req struct {
			Phone string `json:"phone"`
		}
		if err := json.Unmarshal(body, &req); err != nil {
			http.Error(w, "bad_request", http.StatusBadRequest)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
		defer cancel()
		snap, err := b.requestPairCode(ctx, req.Phone)
		if err != nil {
			switch {
			case errors.Is(err, errInvalidPhone):
				http.Error(w, "invalid_phone", http.StatusBadRequest)
			case errors.Is(err, errAlreadyPaired):
				http.Error(w, "already_paired", http.StatusConflict)
			default:
				http.Error(w, "pairing_code_failed", http.StatusBadGateway)
			}
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(snap)
	})

	mux.HandleFunc("/api/pairing/logout", func(w http.ResponseWriter, r *http.Request) {
		if _, ok := b.verifyRequest(w, r); !ok {
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
		defer cancel()
		snap, _ := b.logoutSession(ctx)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(snap)
	})

	return &http.Server{
		Addr:              b.cfg.ListenAddr,
		Handler:           mux,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
}

func runHealthcheck(listenAddr string) int {
	addr := listenAddr
	if strings.HasPrefix(addr, ":") {
		addr = "127.0.0.1" + addr
	}
	client := &http.Client{Timeout: 3 * time.Second}
	resp, err := client.Get("http://" + addr + "/health")
	if err != nil {
		return 1
	}
	_ = resp.Body.Close()
	if resp.StatusCode == http.StatusOK {
		return 0
	}
	return 1
}

func main() {
	healthcheckFlag := flag.Bool("healthcheck", false, "probe local /health endpoint and exit")
	flag.Parse()

	cfg := loadConfig()
	if *healthcheckFlag {
		os.Exit(runHealthcheck(cfg.ListenAddr))
	}

	if cfg.SharedSecret == "" {
		log.Fatal("[bridge] BRIDGE_SHARED_SECRET must be set")
	}

	if err := os.MkdirAll(filepath.Dir(cfg.SessionDBPath), 0o700); err != nil {
		log.Fatalf("[bridge] failed creating data dir: %v", err)
	}

	store.DeviceProps.Os = proto.String("Linux")
	store.DeviceProps.PlatformType = waCompanionReg.DeviceProps_CHROME.Enum()

	dbLog := waLog.Stdout("Database", "WARN", true)
	dsn := fmt.Sprintf("file:%s?_pragma=foreign_keys(1)&_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)", cfg.SessionDBPath)
	container, err := sqlstore.New(context.Background(), "sqlite", dsn, dbLog)
	if err != nil {
		log.Fatalf("[bridge] sqlstore init failed: %v", err)
	}
	defer func() {
		if err := container.Close(); err != nil {
			log.Printf("[bridge] sqlstore close error: %v", err)
		}
	}()

	deviceStore, err := container.GetFirstDevice(context.Background())
	if err != nil {
		log.Fatalf("[bridge] device store lookup failed: %v", err)
	}

	clientLog := waLog.Stdout("WhatsApp", "WARN", true)
	client := whatsmeow.NewClient(deviceStore, clientLog)

	bridge := &Bridge{
		cfg:        cfg,
		client:     client,
		httpClient: &http.Client{Timeout: 20 * time.Second},
		mediaCache: newMediaCache(),
		dlSem:      make(chan struct{}, maxConcurrentDownloads),
		webhookSem: make(chan struct{}, maxConcurrentWebhooks),
	}

	client.AddEventHandler(bridge.handleWhatsAppEvent)

	if client.Store.ID == nil {
		if cfg.LogQRToStdout {
			go func() {
				if _, err := bridge.startQRSession(context.Background()); err != nil {
					log.Printf("[bridge] initial QR session failed: %v", err)
				}
			}()
		} else {
			log.Println("[bridge] WhatsApp not paired yet. Open /admin/whatsapp in EcoTurni Admin Dashboard (or /wa_code in Telegram DM) to pair.")
		}
	} else {
		bridge.markPaired()
		if err := client.Connect(); err != nil {
			log.Fatalf("[bridge] reconnect failed: %v", err)
		}
	}

	srv := bridge.buildHTTPServer()
	go func() {
		log.Printf("[bridge] HTTP bridge listening on %s", cfg.ListenAddr)
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("[bridge] HTTP server failed: %v", err)
		}
	}()

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	<-stop

	log.Println("[bridge] Shutting down cleanly...")
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = srv.Shutdown(ctx)
	client.Disconnect()

	done := make(chan struct{})
	go func() {
		bridge.wg.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		log.Println("[bridge] timed out waiting for outbound webhooks")
	}
}

func (b *Bridge) markSilentJoin(jid types.JID) {
	key := jid.ToNonAD().String()
	now := time.Now()
	b.silentJoinMu.Lock()
	defer b.silentJoinMu.Unlock()
	if b.silentJoinSuppress == nil {
		b.silentJoinSuppress = make(map[string]time.Time)
	}
	for k, exp := range b.silentJoinSuppress {
		if !now.Before(exp) {
			delete(b.silentJoinSuppress, k)
		}
	}
	b.silentJoinSuppress[key] = now.Add(2 * time.Minute)
}

func (b *Bridge) isSilentJoinSuppressed(jid types.JID) bool {
	key := jid.ToNonAD().String()
	now := time.Now()
	b.silentJoinMu.Lock()
	defer b.silentJoinMu.Unlock()
	if b.silentJoinSuppress == nil {
		return false
	}
	exp, ok := b.silentJoinSuppress[key]
	if !ok {
		return false
	}
	if !now.Before(exp) {
		delete(b.silentJoinSuppress, key)
		return false
	}
	return true
}

func extractWhatsAppInviteCode(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", errors.New("empty invite link")
	}
	lower := strings.ToLower(s)
	switch {
	case strings.HasPrefix(lower, "https://chat.whatsapp.com/"):
		s = s[len("https://chat.whatsapp.com/"):]
	case strings.HasPrefix(lower, "http://chat.whatsapp.com/"):
		s = s[len("http://chat.whatsapp.com/"):]
	case strings.HasPrefix(lower, "chat.whatsapp.com/"):
		s = s[len("chat.whatsapp.com/"):]
	case strings.Contains(lower, "://"):
		return "", errors.New("unsupported invite host")
	}
	if idx := strings.IndexAny(s, "?#"); idx >= 0 {
		s = s[:idx]
	}
	s = strings.TrimRight(s, "/")
	if !waInviteCodeRE.MatchString(s) {
		return "", errors.New("invalid invite code")
	}
	return s, nil
}
