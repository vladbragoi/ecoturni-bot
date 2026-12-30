package main

import (
	"encoding/base64"
	"testing"
	"time"

	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"google.golang.org/protobuf/proto"
)

func TestUnwrapMessage(t *testing.T) {
	if unwrapMessage(nil) != nil {
		t.Fatal("expected nil for nil input")
	}

	inner := &waE2E.Message{
		ImageMessage: &waE2E.ImageMessage{
			Caption: proto.String("ciao"),
		},
	}

	wrapped := &waE2E.Message{
		EphemeralMessage: &waE2E.FutureProofMessage{
			Message: &waE2E.Message{
				ViewOnceMessageV2: &waE2E.FutureProofMessage{
					Message: inner,
				},
			},
		},
	}

	got := unwrapMessage(wrapped)
	if got.GetImageMessage() == nil || got.GetImageMessage().GetCaption() != "ciao" {
		t.Fatalf("unexpected unwrapped message: %+v", got)
	}

	docWrapped := &waE2E.Message{
		DocumentWithCaptionMessage: &waE2E.FutureProofMessage{
			Message: &waE2E.Message{
				DocumentMessage: &waE2E.DocumentMessage{
					Caption: proto.String("calendario"),
				},
			},
		},
	}
	if unwrapMessage(docWrapped).GetDocumentMessage().GetCaption() != "calendario" {
		t.Fatal("expected document with caption to be unwrapped")
	}
}

func TestExtractQuotedText(t *testing.T) {
	cases := []struct {
		name string
		msg  *waE2E.Message
		want string
	}{
		{"nil", nil, ""},
		{"conversation", &waE2E.Message{Conversation: proto.String("  ciao  ")}, "ciao"},
		{"extended", &waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{Text: proto.String("  esteso ")}}, "esteso"},
		{"image_caption", &waE2E.Message{ImageMessage: &waE2E.ImageMessage{Caption: proto.String("foto rifiuto")}}, "foto rifiuto"},
		{"doc_caption", &waE2E.Message{DocumentMessage: &waE2E.DocumentMessage{Caption: proto.String("pdf guida")}}, "pdf guida"},
		{"ephemeral_image", &waE2E.Message{
			EphemeralMessage: &waE2E.FutureProofMessage{
				Message: &waE2E.Message{
					ImageMessage: &waE2E.ImageMessage{Caption: proto.String("didascalia")},
				},
			},
		}, "didascalia"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := extractQuotedText(tc.msg); got != tc.want {
				t.Fatalf("extractQuotedText() = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestDocumentAttachmentKindAndDefaultIfEmpty(t *testing.T) {
	if got := documentAttachmentKind("image/jpeg"); got != "image" {
		t.Fatalf("got %q, want image", got)
	}
	if got := documentAttachmentKind(" IMAGE/PNG "); got != "image" {
		t.Fatalf("got %q, want image", got)
	}
	if got := documentAttachmentKind("application/pdf"); got != "document" {
		t.Fatalf("got %q, want document", got)
	}
	if got := defaultIfEmpty("   ", "image/jpeg"); got != "image/jpeg" {
		t.Fatalf("got %q, want image/jpeg", got)
	}
	if got := defaultIfEmpty("image/png", "image/jpeg"); got != "image/png" {
		t.Fatalf("got %q, want image/png", got)
	}
}

func TestFallbackQuotedImageThumbnailAndDownloadChecks(t *testing.T) {
	rawThumb := []byte{0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02}
	img := &waE2E.ImageMessage{
		JPEGThumbnail: rawThumb,
	}
	if canDownloadQuotedImage(img) {
		t.Fatal("expected canDownloadQuotedImage false without media key/path")
	}

	att := fallbackQuotedImageThumbnail(img)
	if att == nil {
		t.Fatal("expected thumbnail fallback attachment")
	}
	if att.Kind != "image" || att.MimeType != "image/jpeg" {
		t.Fatalf("unexpected fallback metadata: %+v", att)
	}
	if att.DataBase64 != base64.StdEncoding.EncodeToString(rawThumb) {
		t.Fatalf("unexpected base64 payload: %s", att.DataBase64)
	}

	imgWithKeys := &waE2E.ImageMessage{
		MediaKey:   []byte{1, 2, 3},
		DirectPath: proto.String("/v/t62.7118-24/sample"),
	}
	if !canDownloadQuotedImage(imgWithKeys) {
		t.Fatal("expected canDownloadQuotedImage true with media key and direct path")
	}

	docWithURL := &waE2E.DocumentMessage{
		MediaKey: []byte{4, 5, 6},
		URL:      proto.String("https://example.invalid/doc"),
	}
	if !canDownloadQuotedDocument(docWithURL) {
		t.Fatal("expected canDownloadQuotedDocument true with media key and URL")
	}
	if canDownloadQuotedDocument(&waE2E.DocumentMessage{MediaKey: []byte{4, 5, 6}}) {
		t.Fatal("expected canDownloadQuotedDocument false without URL or direct path")
	}
}

func TestMediaCache(t *testing.T) {
	now := time.Date(2026, 12, 28, 22, 0, 0, 0, time.UTC)
	cache := &mediaCache{
		maxItems: 2,
		maxBytes: 100,
		ttl:      10 * time.Minute,
	}

	a := &MediaAttachment{Kind: "image", MimeType: "image/jpeg", DataBase64: "QQ=="}
	b := &MediaAttachment{Kind: "image", MimeType: "image/jpeg", DataBase64: "Qg=="}
	c := &MediaAttachment{Kind: "image", MimeType: "image/jpeg", DataBase64: "Qw=="}

	cache.put("chat1", "m1", a, 40, now)
	cache.put("chat1", "m2", b, 40, now.Add(time.Minute))
	if got := cache.get("chat1", "m1", now.Add(2*time.Minute)); got == nil || got.DataBase64 != "QQ==" {
		t.Fatalf("expected cache hit for m1, got %+v", got)
	}

	// Exceeding maxItems evicts oldest (m1)
	cache.put("chat1", "m3", c, 40, now.Add(2*time.Minute))
	if got := cache.get("chat1", "m1", now.Add(3*time.Minute)); got != nil {
		t.Fatalf("expected m1 evicted by maxItems, got %+v", got)
	}
	if got := cache.get("chat1", "m3", now.Add(3*time.Minute)); got == nil || got.DataBase64 != "Qw==" {
		t.Fatalf("expected cache hit for m3, got %+v", got)
	}

	// Exceeding maxBytes evicts oldest (m2)
	d := &MediaAttachment{Kind: "image", MimeType: "image/jpeg", DataBase64: "RA=="}
	cache.put("chat1", "m4", d, 70, now.Add(3*time.Minute))
	if got := cache.get("chat1", "m2", now.Add(3*time.Minute)); got != nil {
		t.Fatalf("expected m2 evicted by maxBytes, got %+v", got)
	}
	if got := cache.get("chat1", "m4", now.Add(3*time.Minute)); got == nil || got.DataBase64 != "RA==" {
		t.Fatalf("expected cache hit for m4, got %+v", got)
	}

	// TTL expiration
	if got := cache.get("chat1", "m4", now.Add(15*time.Minute)); got != nil {
		t.Fatalf("expected m4 expired after TTL, got %+v", got)
	}
}

func TestIsBotParticipant(t *testing.T) {
	botUser := "390001110000"
	botLID := "999000111222"

	tests := []struct {
		name      string
		p         types.GroupParticipant
		phoneUser string
		botUser   string
		botLID    string
		want      bool
	}{
		{
			name:    "direct phone JID match",
			p:       types.GroupParticipant{JID: types.NewJID(botUser, types.DefaultUserServer)},
			botUser: botUser,
			botLID:  botLID,
			want:    true,
		},
		{
			name: "LID JID with matching PhoneNumber",
			p: types.GroupParticipant{
				JID:         types.NewJID("123456789012345", types.HiddenUserServer),
				PhoneNumber: types.NewJID(botUser, types.DefaultUserServer),
			},
			botUser: botUser,
			botLID:  botLID,
			want:    true,
		},
		{
			name: "LID JID with empty PhoneNumber but matching resolved phoneUser",
			p: types.GroupParticipant{
				JID: types.NewJID("123456789012345", types.HiddenUserServer),
			},
			phoneUser: botUser,
			botUser:   botUser,
			botLID:    botLID,
			want:      true,
		},
		{
			name: "LID JID matching botLID",
			p: types.GroupParticipant{
				JID: types.NewJID(botLID, types.HiddenUserServer),
			},
			botUser: botUser,
			botLID:  botLID,
			want:    true,
		},
		{
			name: "participant LID field matching botLID",
			p: types.GroupParticipant{
				JID: types.NewJID("390009998888", types.DefaultUserServer),
				LID: types.NewJID(botLID, types.HiddenUserServer),
			},
			botUser: botUser,
			botLID:  botLID,
			want:    true,
		},
		{
			name: "unrelated participant",
			p: types.GroupParticipant{
				JID:         types.NewJID("555666777888999", types.HiddenUserServer),
				PhoneNumber: types.NewJID("390009998888", types.DefaultUserServer),
			},
			phoneUser: "390009998888",
			botUser:   botUser,
			botLID:    botLID,
			want:      false,
		},
		{
			name: "empty botUser and botLID never match",
			p: types.GroupParticipant{
				JID: types.NewJID("", types.DefaultUserServer),
			},
			want: false,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := isBotParticipant(tc.p, tc.phoneUser, tc.botUser, tc.botLID)
			if got != tc.want {
				t.Fatalf("isBotParticipant() = %v, want %v", got, tc.want)
			}
		})
	}
}
