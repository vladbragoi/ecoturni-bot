package main

import (
	"bytes"
	"image"
	"image/color"
	"image/jpeg"
	_ "image/png"
	"strings"
)

const (
	maxLLMImageDimension   = 1024
	maxDirectLLMImageBytes = 300 * 1024
	maxImageDecodePixels   = 25_000_000
	llmImageJPEGQuality    = 80
)

func isSupportedResizeMime(mimeType string) bool {
	m := strings.ToLower(strings.TrimSpace(strings.Split(mimeType, ";")[0]))
	return m == "" || m == "application/octet-stream" || m == "image/jpeg" || m == "image/jpg" || m == "image/png"
}

func fitWithin(w, h, maxDim int) (int, int) {
	if w <= maxDim && h <= maxDim {
		return w, h
	}
	if w >= h {
		dstW := maxDim
		dstH := max(1, int(float64(h)*float64(maxDim)/float64(w)+0.5))
		return dstW, dstH
	}
	dstH := maxDim
	dstW := max(1, int(float64(w)*float64(maxDim)/float64(h)+0.5))
	return dstW, dstH
}

func downscaleBilinear(src image.Image, dstW, dstH int) *image.RGBA {
	sb := src.Bounds()
	srcW := sb.Dx()
	srcH := sb.Dy()
	dst := image.NewRGBA(image.Rect(0, 0, dstW, dstH))
	if srcW <= 0 || srcH <= 0 || dstW <= 0 || dstH <= 0 {
		return dst
	}

	xScale := float64(srcW) / float64(dstW)
	yScale := float64(srcH) / float64(dstH)

	for dy := range dstH {
		sy := (float64(dy)+0.5)*yScale - 0.5
		if sy < 0 {
			sy = 0
		}
		y0 := int(sy)
		y1 := y0 + 1
		if y0 >= srcH {
			y0 = srcH - 1
		}
		if y1 >= srcH {
			y1 = srcH - 1
		}
		wy := sy - float64(y0)
		if wy < 0 {
			wy = 0
		}

		for dx := range dstW {
			sx := (float64(dx)+0.5)*xScale - 0.5
			if sx < 0 {
				sx = 0
			}
			x0 := int(sx)
			x1 := x0 + 1
			if x0 >= srcW {
				x0 = srcW - 1
			}
			if x1 >= srcW {
				x1 = srcW - 1
			}
			wx := sx - float64(x0)
			if wx < 0 {
				wx = 0
			}

			r00, g00, b00, _ := src.At(sb.Min.X+x0, sb.Min.Y+y0).RGBA()
			r10, g10, b10, _ := src.At(sb.Min.X+x1, sb.Min.Y+y0).RGBA()
			r01, g01, b01, _ := src.At(sb.Min.X+x0, sb.Min.Y+y1).RGBA()
			r11, g11, b11, _ := src.At(sb.Min.X+x1, sb.Min.Y+y1).RGBA()

			invWx := 1.0 - wx
			invWy := 1.0 - wy

			w00 := invWx * invWy
			w10 := wx * invWy
			w01 := invWx * wy
			w11 := wx * wy

			// RGBA() returns 16-bit premultiplied channels in [0, 65535].
			r := uint8((float64(r00)*w00 + float64(r10)*w10 + float64(r01)*w01 + float64(r11)*w11) / 257.0)
			g := uint8((float64(g00)*w00 + float64(g10)*w10 + float64(g01)*w01 + float64(g11)*w11) / 257.0)
			b := uint8((float64(b00)*w00 + float64(b10)*w10 + float64(b01)*w01 + float64(b11)*w11) / 257.0)
			dst.SetRGBA(dx, dy, color.RGBA{R: r, G: g, B: b, A: 255})
		}
	}
	return dst
}

// optimizeImageForLLM downscales oversized HD photos (JPEG/PNG) and re-encodes them as compact
// JPEGs (max 1024px edge, quality 80) so vision models respond quickly without timeouts.
// Falls back cleanly to the original bytes on unsupported formats, decompression-bomb guards, or errors.
func optimizeImageForLLM(data []byte, mimeType string) ([]byte, string) {
	if len(data) == 0 || !isSupportedResizeMime(mimeType) {
		return data, mimeType
	}

	cfg, _, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || cfg.Width <= 0 || cfg.Height <= 0 {
		return data, mimeType
	}
	if int64(cfg.Width)*int64(cfg.Height) > maxImageDecodePixels {
		return data, mimeType
	}

	// Fast path: already small in both dimensions and bytes.
	if cfg.Width <= maxLLMImageDimension && cfg.Height <= maxLLMImageDimension && len(data) <= maxDirectLLMImageBytes {
		return data, mimeType
	}

	src, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return data, mimeType
	}

	bounds := src.Bounds()
	srcW, srcH := bounds.Dx(), bounds.Dy()
	dstW, dstH := fitWithin(srcW, srcH, maxLLMImageDimension)

	var target image.Image = src
	resized := dstW < srcW || dstH < srcH
	if resized {
		target = downscaleBilinear(src, dstW, dstH)
	}

	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, target, &jpeg.Options{Quality: llmImageJPEGQuality}); err != nil {
		return data, mimeType
	}

	if resized || buf.Len() < len(data) {
		return buf.Bytes(), "image/jpeg"
	}
	return data, mimeType
}
