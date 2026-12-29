package main

import (
	"bytes"
	"image"
	"image/color"
	"image/jpeg"
	"testing"
)

func makeSyntheticJPEG(t *testing.T, w, h int, quality int) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := range h {
		for x := range w {
			img.SetRGBA(x, y, color.RGBA{
				R: uint8((x * 13 + y * 7) % 256),
				G: uint8((x * 3 + y * 17) % 256),
				B: uint8((x * 23 + y * 5) % 256),
				A: 255,
			})
		}
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: quality}); err != nil {
		t.Fatalf("encode jpeg: %v", err)
	}
	return buf.Bytes()
}

func TestOptimizeImageForLLM(t *testing.T) {
	// 1. Large 2400x1800 HD JPEG -> downscaled to 1024x768 and smaller bytes
	large := makeSyntheticJPEG(t, 2400, 1800, 92)
	opt, mime := optimizeImageForLLM(large, "image/jpeg")
	if mime != "image/jpeg" {
		t.Fatalf("expected image/jpeg mime, got %q", mime)
	}
	if len(opt) >= len(large) {
		t.Fatalf("expected optimized bytes (%d) < original (%d)", len(opt), len(large))
	}
	cfg, _, err := image.DecodeConfig(bytes.NewReader(opt))
	if err != nil {
		t.Fatalf("decode optimized config: %v", err)
	}
	if cfg.Width != 1024 || cfg.Height != 768 {
		t.Fatalf("expected 1024x768, got %dx%d", cfg.Width, cfg.Height)
	}

	// 2. Small 400x300 JPEG -> returned untouched
	small := makeSyntheticJPEG(t, 400, 300, 85)
	same, sameMime := optimizeImageForLLM(small, "image/jpeg")
	if sameMime != "image/jpeg" || !bytes.Equal(same, small) {
		t.Fatalf("expected small image to remain unchanged")
	}

	// 3. Corrupt bytes -> returned safely unchanged
	corrupt := []byte("not-a-valid-image")
	out, outMime := optimizeImageForLLM(corrupt, "image/jpeg")
	if outMime != "image/jpeg" || !bytes.Equal(out, corrupt) {
		t.Fatalf("expected corrupt bytes to pass through unchanged")
	}

	// 4. Unsupported format (image/webp) -> returned untouched
	outWebp, mimeWebp := optimizeImageForLLM(large, "image/webp")
	if mimeWebp != "image/webp" || !bytes.Equal(outWebp, large) {
		t.Fatalf("expected unsupported image/webp to pass through unchanged")
	}
}
