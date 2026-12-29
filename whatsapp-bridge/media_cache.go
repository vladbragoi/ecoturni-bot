package main

import (
	"encoding/base64"
	"strings"
	"sync"
	"time"

	"go.mau.fi/whatsmeow/proto/waE2E"
)

const (
	maxCachedMediaItems = 12
	maxCachedMediaBytes = 12 * 1024 * 1024
	mediaCacheTTL       = 2 * time.Hour
)

type cachedMediaEntry struct {
	key        string
	attachment MediaAttachment
	rawBytes   int
	createdAt  time.Time
}

// mediaCache keeps a tiny bounded in-memory ring of recent incoming media
// so replying to a recent photo or document can forward the original bytes
// even if WhatsApp strips media keys from ContextInfo.QuotedMessage.
type mediaCache struct {
	mu         sync.Mutex
	entries    []cachedMediaEntry
	totalBytes int
	maxItems   int
	maxBytes   int
	ttl        time.Duration
}

func newMediaCache() *mediaCache {
	return &mediaCache{
		maxItems: maxCachedMediaItems,
		maxBytes: maxCachedMediaBytes,
		ttl:      mediaCacheTTL,
	}
}

func mediaCacheKey(chatID, stanzaID string) string {
	return chatID + "|" + stanzaID
}

func (c *mediaCache) evictLocked(now time.Time) {
	if len(c.entries) == 0 {
		return
	}
	writeIdx := 0
	total := 0
	for _, entry := range c.entries {
		if now.Sub(entry.createdAt) >= c.ttl {
			continue
		}
		c.entries[writeIdx] = entry
		writeIdx++
		total += entry.rawBytes
	}
	clear(c.entries[writeIdx:])
	c.entries = c.entries[:writeIdx]
	c.totalBytes = total

	dropCount := 0
	for dropCount < len(c.entries) && (len(c.entries)-dropCount > c.maxItems || c.totalBytes > c.maxBytes) {
		c.totalBytes -= c.entries[dropCount].rawBytes
		dropCount++
	}
	if dropCount > 0 {
		remaining := copy(c.entries, c.entries[dropCount:])
		clear(c.entries[remaining:])
		c.entries = c.entries[:remaining]
	}
}

func (c *mediaCache) put(chatID, stanzaID string, att *MediaAttachment, rawBytes int, now time.Time) {
	if c == nil || att == nil || chatID == "" || stanzaID == "" {
		return
	}
	if rawBytes <= 0 || rawBytes > maxMediaBytes || rawBytes > c.maxBytes {
		return
	}

	c.mu.Lock()
	defer c.mu.Unlock()

	key := mediaCacheKey(chatID, stanzaID)
	// Remove duplicate key if already present without retaining tail reference
	for i, entry := range c.entries {
		if entry.key == key {
			c.totalBytes -= entry.rawBytes
			copy(c.entries[i:], c.entries[i+1:])
			c.entries[len(c.entries)-1] = cachedMediaEntry{}
			c.entries = c.entries[:len(c.entries)-1]
			break
		}
	}

	c.entries = append(c.entries, cachedMediaEntry{
		key:        key,
		attachment: *att,
		rawBytes:   rawBytes,
		createdAt:  now,
	})
	c.totalBytes += rawBytes
	c.evictLocked(now)
}

func (c *mediaCache) get(chatID, stanzaID string, now time.Time) *MediaAttachment {
	if c == nil || chatID == "" || stanzaID == "" {
		return nil
	}

	c.mu.Lock()
	defer c.mu.Unlock()

	c.evictLocked(now)
	key := mediaCacheKey(chatID, stanzaID)
	for i := len(c.entries) - 1; i >= 0; i-- {
		if c.entries[i].key == key {
			copyAtt := c.entries[i].attachment
			return &copyAtt
		}
	}
	return nil
}

func unwrapMessage(msg *waE2E.Message) *waE2E.Message {
	cur := msg
	for i := 0; i < 4 && cur != nil; i++ {
		switch {
		case cur.GetEphemeralMessage().GetMessage() != nil:
			cur = cur.GetEphemeralMessage().GetMessage()
		case cur.GetDocumentWithCaptionMessage().GetMessage() != nil:
			cur = cur.GetDocumentWithCaptionMessage().GetMessage()
		case cur.GetViewOnceMessage().GetMessage() != nil:
			cur = cur.GetViewOnceMessage().GetMessage()
		case cur.GetViewOnceMessageV2().GetMessage() != nil:
			cur = cur.GetViewOnceMessageV2().GetMessage()
		case cur.GetViewOnceMessageV2Extension().GetMessage() != nil:
			cur = cur.GetViewOnceMessageV2Extension().GetMessage()
		default:
			return cur
		}
	}
	return cur
}

func extractQuotedText(msg *waE2E.Message) string {
	unwrapped := unwrapMessage(msg)
	if unwrapped == nil {
		return ""
	}
	switch {
	case unwrapped.Conversation != nil:
		return strings.TrimSpace(unwrapped.GetConversation())
	case unwrapped.ExtendedTextMessage != nil:
		return strings.TrimSpace(unwrapped.ExtendedTextMessage.GetText())
	case unwrapped.ImageMessage != nil:
		return strings.TrimSpace(unwrapped.ImageMessage.GetCaption())
	case unwrapped.DocumentMessage != nil:
		return strings.TrimSpace(unwrapped.DocumentMessage.GetCaption())
	default:
		return ""
	}
}

func documentAttachmentKind(mimeType string) string {
	if strings.HasPrefix(strings.ToLower(strings.TrimSpace(mimeType)), "image/") {
		return "image"
	}
	return "document"
}

func defaultIfEmpty(value, fallback string) string {
	if strings.TrimSpace(value) == "" {
		return fallback
	}
	return value
}

func fallbackQuotedImageThumbnail(quotedImg *waE2E.ImageMessage) *MediaAttachment {
	if quotedImg == nil {
		return nil
	}
	thumb := quotedImg.GetJPEGThumbnail()
	if len(thumb) == 0 || len(thumb) > maxMediaBytes {
		return nil
	}
	return &MediaAttachment{
		Kind:       "image",
		MimeType:   "image/jpeg",
		DataBase64: base64.StdEncoding.EncodeToString(thumb),
	}
}

func canDownloadQuotedImage(img *waE2E.ImageMessage) bool {
	return img != nil && len(img.GetMediaKey()) > 0 && (img.GetDirectPath() != "" || img.GetURL() != "")
}

func canDownloadQuotedDocument(doc *waE2E.DocumentMessage) bool {
	return doc != nil && len(doc.GetMediaKey()) > 0 && (doc.GetDirectPath() != "" || doc.GetURL() != "")
}
