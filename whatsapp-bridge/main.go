package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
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

const maxMediaBytes = 6 * 1024 * 1024 // 6 MB cap to respect Worker memory limits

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
	pairMu     sync.Mutex
	pairOpMu   sync.Mutex
	pairing    pairingState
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
	endpoint := b.cfg.WorkerWebhookURL + "/webhook/bridge/whatsapp"
	req, err := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(raw))
	if err != nil {
		log.Printf("[bridge] request build error: %v", err)
		return
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-EcoTurni-Signature", SignPayload(b.cfg.SharedSecret, raw))

	resp, err := b.httpClient.Do(req)
	if err != nil {
		log.Printf("[bridge] webhook delivery error: %v", err)
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		log.Printf("[bridge] worker rejected event (%d): %s", resp.StatusCode, string(body))
	}
}

func (b *Bridge) extractParticipants(groupInfo *types.GroupInfo) []GroupParticipant {
	botUser := ""
	if b.client.Store.ID != nil {
		botUser = b.client.Store.ID.User
	}
	participants := make([]GroupParticipant, 0, len(groupInfo.Participants))
	for _, p := range groupInfo.Participants {
		userID := p.JID.ToNonAD().String()
		name := p.DisplayName
		if name == "" {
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
		participants = append(participants, GroupParticipant{
			ExternalUserID: userID,
			DisplayName:    name,
			PhoneOrHandle:  p.JID.User,
			IsBot:          p.JID.User == botUser,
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
		if b.client.Store.ID == nil {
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
		if b.client.Store.ID != nil {
			b.markPaired()
		}

	case *events.LoggedOut:
		reason := evt.Reason.String()
		b.markLoggedOut(reason)
		log.Printf("[bridge] WhatsApp session logged out: %s", reason)
		go b.postToWorker(OutboundBridgeEvent{
			Type:         "bridge_disconnected",
			Channel:      "whatsapp",
			EventID:      fmt.Sprintf("logout-%d", time.Now().UnixNano()),
			Reason:       reason,
			TimestampIso: time.Now().UTC().Format(time.RFC3339),
		})

	case *events.JoinedGroup:
		groupInfo, err := b.client.GetGroupInfo(context.Background(), evt.JID)
		if err != nil {
			log.Printf("[bridge] failed reading joined group info: %v", err)
			return
		}
		go b.postToWorker(OutboundGroupJoined{
			Type:         "group_joined",
			Channel:      "whatsapp",
			EventID:      fmt.Sprintf("join-%d", time.Now().UnixNano()),
			ChatID:       evt.JID.ToNonAD().String(),
			ChatName:     groupInfo.Name,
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
	var media *MediaAttachment
	var mediaRawBytes int

	switch {
	case msg.Conversation != nil:
		text = msg.GetConversation()
	case msg.ExtendedTextMessage != nil:
		text = msg.ExtendedTextMessage.GetText()
		ctxInfo = msg.ExtendedTextMessage.GetContextInfo()
	case msg.ImageMessage != nil:
		text = msg.ImageMessage.GetCaption()
		ctxInfo = msg.ImageMessage.GetContextInfo()
		data, err := b.client.Download(context.Background(), msg.ImageMessage)
		if err != nil {
			log.Printf("[bridge] image download failed: %v", err)
		} else if len(data) > 0 && len(data) <= maxMediaBytes {
			media = &MediaAttachment{
				Kind:       "image",
				MimeType:   defaultIfEmpty(msg.ImageMessage.GetMimetype(), "image/jpeg"),
				DataBase64: base64.StdEncoding.EncodeToString(data),
			}
			mediaRawBytes = len(data)
		} else if len(data) > maxMediaBytes {
			log.Printf("[bridge] image exceeded max media cap (%d bytes)", len(data))
		}
	case msg.DocumentMessage != nil:
		text = msg.DocumentMessage.GetCaption()
		ctxInfo = msg.DocumentMessage.GetContextInfo()
		data, err := b.client.Download(context.Background(), msg.DocumentMessage)
		if err != nil {
			log.Printf("[bridge] document download failed: %v", err)
		} else if len(data) > 0 && len(data) <= maxMediaBytes {
			mime := defaultIfEmpty(msg.DocumentMessage.GetMimetype(), "application/octet-stream")
			media = &MediaAttachment{
				Kind:       documentAttachmentKind(mime),
				MimeType:   mime,
				DataBase64: base64.StdEncoding.EncodeToString(data),
				Filename:   msg.DocumentMessage.GetFileName(),
			}
			mediaRawBytes = len(data)
		} else if len(data) > maxMediaBytes {
			log.Printf("[bridge] document exceeded max media cap (%d bytes)", len(data))
		}
	case msg.AudioMessage != nil:
		ctxInfo = msg.AudioMessage.GetContextInfo()
		if data, err := b.client.Download(context.Background(), msg.AudioMessage); err == nil && len(data) > 0 && len(data) <= maxMediaBytes {
			media = &MediaAttachment{
				Kind:       "audio",
				MimeType:   msg.AudioMessage.GetMimetype(),
				DataBase64: base64.StdEncoding.EncodeToString(data),
			}
			mediaRawBytes = len(data)
		}
	default:
		return
	}

	if media != nil && mediaRawBytes > 0 && media.Kind != "audio" {
		b.mediaCache.put(chatID, evt.Info.ID, media, mediaRawBytes, now)
	}

	botUser := ""
	if b.client.Store.ID != nil {
		botUser = b.client.Store.ID.User
	}

	isMentioningBot := false
	isReplyToBot := false
	var replyToText string
	var mentionedOthers []string

	if ctxInfo != nil {
		for _, m := range ctxInfo.GetMentionedJID() {
			parsed, err := types.ParseJID(m)
			if err == nil && parsed.User == botUser {
				isMentioningBot = true
			} else {
				mentionedOthers = append(mentionedOthers, m)
			}
		}
		if qp := ctxInfo.GetParticipant(); qp != "" {
			if parsed, err := types.ParseJID(qp); err == nil && parsed.User == botUser {
				isReplyToBot = true
			}
		}
	}

	// Gate normal group traffic right at the bridge too (saves bandwidth & Worker requests!)
	if evt.Info.IsGroup && !isMentioningBot && !isReplyToBot && !strings.HasPrefix(strings.TrimSpace(text), "/") {
		return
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
					if canDownloadQuotedImage(quotedImg) {
						data, err := b.client.Download(context.Background(), quotedImg)
						if err != nil {
							log.Printf("[bridge] quoted image download failed: %v", err)
						} else if len(data) > 0 && len(data) <= maxMediaBytes {
							media = &MediaAttachment{
								Kind:       "image",
								MimeType:   defaultIfEmpty(quotedImg.GetMimetype(), "image/jpeg"),
								DataBase64: base64.StdEncoding.EncodeToString(data),
							}
						}
					}
					if media == nil {
						media = fallbackQuotedImageThumbnail(quotedImg)
					}
				} else if quotedDoc := quoted.GetDocumentMessage(); quotedDoc != nil {
					if canDownloadQuotedDocument(quotedDoc) {
						data, err := b.client.Download(context.Background(), quotedDoc)
						if err != nil {
							log.Printf("[bridge] quoted document download failed: %v", err)
						} else if len(data) > 0 && len(data) <= maxMediaBytes {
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
	if evt.Info.IsGroup {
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
		IsGroup:          evt.Info.IsGroup,
		SenderID:         evt.Info.Sender.ToNonAD().String(),
		SenderName:       senderName,
		SenderHandle:     evt.Info.Sender.User,
		Text:             text,
		IsMentioningBot:  isMentioningBot,
		IsReplyToBot:     isReplyToBot,
		ReplyToText:      replyToText,
		MentionedUserIDs: mentionedOthers,
		Media:            media,
		TimestampIso:     evt.Info.Timestamp.UTC().Format(time.RFC3339),
	}

	go b.postToWorker(payload)
}

func (b *Bridge) verifyRequest(r *http.Request) ([]byte, bool) {
	body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		return nil, false
	}
	if !VerifySignature(b.cfg.SharedSecret, body, r.Header.Get("X-EcoTurni-Signature")) {
		return nil, false
	}
	return body, true
}

func (b *Bridge) buildHTTPServer() *http.Server {
	mux := http.NewServeMux()

	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		jid := ""
		if b.client.Store.ID != nil {
			jid = b.client.Store.ID.User
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"status":    "ok",
			"connected": b.client.IsConnected(),
			"jid":       jid,
		})
	})

	mux.HandleFunc("/api/send", func(w http.ResponseWriter, r *http.Request) {
		body, ok := b.verifyRequest(r)
		if !ok {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		var req struct {
			ChatID         string   `json:"chatId"`
			Text           string   `json:"text"`
			MentionUserIDs []string `json:"mentionUserIds"`
		}
		if err := json.Unmarshal(body, &req); err != nil {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		jid, err := types.ParseJID(req.ChatID)
		if err != nil {
			http.Error(w, "invalid chatId", http.StatusBadRequest)
			return
		}

		msg := &waE2E.Message{}
		if len(req.MentionUserIDs) > 0 {
			msg.ExtendedTextMessage = &waE2E.ExtendedTextMessage{
				Text: proto.String(req.Text),
				ContextInfo: &waE2E.ContextInfo{
					MentionedJID: req.MentionUserIDs,
				},
			}
		} else {
			msg.Conversation = proto.String(req.Text)
		}

		if _, err := b.client.SendMessage(r.Context(), jid, msg); err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]bool{"ok": true})
	})

	mux.HandleFunc("/api/dm", func(w http.ResponseWriter, r *http.Request) {
		body, ok := b.verifyRequest(r)
		if !ok {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		var req struct {
			UserID string `json:"userId"`
			Text   string `json:"text"`
		}
		if err := json.Unmarshal(body, &req); err != nil {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		jid, err := types.ParseJID(req.UserID)
		if err != nil {
			http.Error(w, "invalid userId", http.StatusBadRequest)
			return
		}
		if _, err := b.client.SendMessage(r.Context(), jid.ToNonAD(), &waE2E.Message{
			Conversation: proto.String(req.Text),
		}); err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]bool{"ok": true})
	})

	mux.HandleFunc("/api/group-members", func(w http.ResponseWriter, r *http.Request) {
		body, ok := b.verifyRequest(r)
		if !ok {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		var req struct {
			ChatID string `json:"chatId"`
		}
		if err := json.Unmarshal(body, &req); err != nil {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		jid, err := types.ParseJID(req.ChatID)
		if err != nil {
			http.Error(w, "invalid chatId", http.StatusBadRequest)
			return
		}
		info, err := b.client.GetGroupInfo(r.Context(), jid)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"participants": b.extractParticipants(info),
		})
	})

	mux.HandleFunc("/api/pairing/status", func(w http.ResponseWriter, r *http.Request) {
		if _, ok := b.verifyRequest(r); !ok {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(b.getPairingSnapshot())
	})

	mux.HandleFunc("/api/pairing/start", func(w http.ResponseWriter, r *http.Request) {
		if _, ok := b.verifyRequest(r); !ok {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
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
		body, ok := b.verifyRequest(r)
		if !ok {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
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
		if _, ok := b.verifyRequest(r); !ok {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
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
	}
}

func main() {
	cfg := loadConfig()
	if cfg.SharedSecret == "" {
		log.Fatal("[bridge] BRIDGE_SHARED_SECRET must be set")
	}

	if err := os.MkdirAll(filepath.Dir(cfg.SessionDBPath), 0o700); err != nil {
		log.Fatalf("[bridge] failed creating data dir: %v", err)
	}

	store.DeviceProps.Os = proto.String("Linux")
	store.DeviceProps.PlatformType = waCompanionReg.DeviceProps_CHROME.Enum()

	dbLog := waLog.Stdout("Database", "WARN", true)
	dsn := fmt.Sprintf("file:%s?_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)", cfg.SessionDBPath)
	container, err := sqlstore.New(context.Background(), "sqlite", dsn, dbLog)
	if err != nil {
		log.Fatalf("[bridge] sqlstore init failed: %v", err)
	}

	deviceStore, err := container.GetFirstDevice(context.Background())
	if err != nil {
		log.Fatalf("[bridge] device store lookup failed: %v", err)
	}

	clientLog := waLog.Stdout("WhatsApp", "INFO", true)
	client := whatsmeow.NewClient(deviceStore, clientLog)

	bridge := &Bridge{
		cfg:        cfg,
		client:     client,
		httpClient: &http.Client{Timeout: 20 * time.Second},
		mediaCache: newMediaCache(),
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
}
