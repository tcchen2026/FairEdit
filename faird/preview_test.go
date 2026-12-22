package main

import (
	"bytes"
	"compress/zlib"
	"encoding/base64"
	"encoding/json"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"io"
	"path/filepath"
	"testing"

	"golang.org/x/image/bmp"
)

func TestRasterPreviews(t *testing.T) {
	img := image.NewNRGBA(image.Rect(0, 0, 11, 7))
	img.SetNRGBA(0, 0, color.NRGBA{R: 40, G: 62, B: 180, A: 128})
	for _, tc := range []struct {
		format string
		encode func(io.Writer, image.Image) error
	}{
		{"png", png.Encode}, {"bmp", bmp.Encode},
		{"jpeg", func(w io.Writer, i image.Image) error { return jpeg.Encode(w, i, nil) }},
		{"gif", func(w io.Writer, i image.Image) error { return gif.Encode(w, i, nil) }},
	} {
		t.Run(tc.format, func(t *testing.T) {
			var file, response bytes.Buffer
			if err := tc.encode(&file, img); err != nil {
				t.Fatal(err)
			}
			if raster(file.Bytes()) != tc.format {
				t.Fatal("incorrect file signature")
			}
			dir := t.TempDir()
			put(t, filepath.Join(dir, "file.bin"), file.Bytes())
			w := fixture(t, dir)
			for _, remote := range []bool{false, true} {
				w.remote = remote
				doc, err := w.document(Args{Path: "file.bin"})
				if err != nil || doc["image"] != tc.format || doc["mode"] != "hex" || doc["text"] != nil {
					t.Fatal("missing image metadata", err)
				}
			}
			if err := renderImage(&file, &response); err != nil {
				t.Fatal(err)
			}
			var packet struct {
				Width, Height, OriginalWidth, OriginalHeight int
				Format                                       string
				Pixels                                       []byte
			}
			if err := json.Unmarshal(response.Bytes(), &packet); err != nil {
				t.Fatal(err)
			}
			if packet.Width != 11 || packet.Height != 7 || packet.OriginalWidth != 11 ||
				packet.OriginalHeight != 7 || packet.Format != tc.format {
				t.Fatal("wrong preview size or format")
			}
			rd, err := zlib.NewReader(bytes.NewReader(packet.Pixels))
			if err != nil {
				t.Fatal(err)
			}
			defer rd.Close()
			pixels, err := io.ReadAll(rd)
			if err != nil || len(pixels) != 11*7*4 {
				t.Fatal("missing RGBA data", err)
			}
			if tc.format == "png" && !bytes.Equal(pixels[:4], []byte{40, 62, 180, 128}) {
				t.Fatal("alpha was premultiplied")
			}
		})
	}
}

func TestWebPPreview(t *testing.T) {
	// A one-pixel VP8 frame.
	data, err := base64.StdEncoding.DecodeString("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA")
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	if err := renderImage(bytes.NewReader(data), &out); err != nil {
		t.Fatal(err)
	}
	var p struct {
		Width, Height int
		Format        string
	}
	if err = json.Unmarshal(out.Bytes(), &p); err != nil || p.Format != "webp" || p.Width != 1 || p.Height != 1 {
		t.Fatal("WebP preview failed", err)
	}
}

func TestPreviewLimits(t *testing.T) {
	for _, size := range [][2]int{{1, 1}, {2560, 1440}, {2048, 2048}, {32768, 1}, {1, 32768}} {
		w, h, err := previewSize(size[0], size[1])
		if err != nil || w*h > previewPixels || max(w, h) > previewEdge || min(w, h) < 1 || w > size[0] || h > size[1] {
			t.Fatal("unbounded preview dimensions", size, w, h)
		}
	}
	for _, size := range [][2]int{{0, 1}, {-1, 1}, {10000, 10000}, {32769, 1}, {1, 0}} {
		if _, _, err := previewSize(size[0], size[1]); err == nil {
			t.Fatal("oversize image accepted", size)
		}
	}
	for _, sample := range []string{"<svg></svg>", "<p>Plain HTML</p>", "GIF89a", "\x89PNG\r\n\x1a\n", "\xff\xd8\xff", "RIFFxxxxWEBP"} {
		if err := renderImage(bytes.NewBufferString(sample), io.Discard); err == nil {
			t.Fatal("unsupported or incomplete image accepted")
		}
	}
}

func TestPreviewUsesWorkspaceGrant(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "one.txt")
	put(t, path, []byte("sample"))
	put(t, filepath.Join(dir, "other.png"), []byte("other"))
	w := fixture(t, path)
	for _, a := range []Args{{Path: "other.png"}, {Path: "../other.png"}, {Path: "one.txt", Version: "stale"}} {
		if _, err := w.previewImage(a); err == nil {
			t.Fatal("file grant or version check bypassed")
		}
	}
}
