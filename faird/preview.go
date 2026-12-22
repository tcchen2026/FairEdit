package main

import (
	"bytes"
	"compress/zlib"
	"context"
	"encoding/json"
	"errors"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"math"
	"os"
	"os/exec"
	"strconv"
	"time"

	_ "golang.org/x/image/bmp"
	"golang.org/x/image/draw"
	_ "golang.org/x/image/webp"
)

const imageFileLimit = 16 << 20
const previewPixels = 1 << 20
const previewEdge = 2048

var imageSlot = make(chan struct{}, 1)
var errImage = errors.New("Cannot preview this image. Use Hex View instead.")

// Detect raster files by content. Text and SVG are never loaded as web content.
func raster(b []byte) string {
	switch {
	case bytes.HasPrefix(b, []byte("\x89PNG\r\n\x1a\n")):
		return "png"
	case bytes.HasPrefix(b, []byte("\xff\xd8\xff")):
		return "jpeg"
	case bytes.HasPrefix(b, []byte("GIF87a")), bytes.HasPrefix(b, []byte("GIF89a")):
		return "gif"
	case len(b) >= 12 && string(b[:4]) == "RIFF" && string(b[8:12]) == "WEBP":
		return "webp"
	case len(b) >= 18 && string(b[:2]) == "BM" && string(b[6:10]) == "\x00\x00\x00\x00":
		return "bmp"
	}
	return ""
}

// One short-lived worker receives only a previously checked file descriptor.
// Decoding is independent of the Git worker, PTY pump and RPC dispatcher.
func (w *workspace) previewImage(a Args) (json.RawMessage, error) {
	select {
	case imageSlot <- struct{}{}:
		defer func() { <-imageSlot }()
	default:
		return nil, errors.New("A preview is already being prepared. Try again shortly.")
	}
	f, s, err := w.fileInfo(a)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if s.Size() <= 0 || s.Size() > imageFileLimit {
		return nil, errors.New("Preview requires a raster image up to 16 MiB.")
	}
	exe, err := os.Executable()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()
	go func() {
		select {
		case <-w.done:
			cancel()
		case <-ctx.Done():
		}
	}()
	cmd := exec.CommandContext(ctx, exe, "--image-worker")
	cmd.Env = []string{"GOMEMLIMIT=192MiB", "GOMAXPROCS=1"}
	prepareWorker(cmd)
	cmd.Stdin = f
	out, err := cmd.Output()
	if ctx.Err() != nil {
		return nil, errors.New("Image preview stopped or timed out.")
	}
	if err != nil || len(out) > 6<<20 || !json.Valid(out) {
		return nil, errImage
	}
	return json.RawMessage(out), checkVersion(f, s)
}

func previewSize(width, height int) (int, int, error) {
	limit := 16 << 20
	if strconv.IntSize == 32 {
		limit = 4 << 20
	}
	if width <= 0 || height <= 0 || width > 32768 || height > 32768 || width > limit/height {
		return 0, 0, errImage
	}
	ratio := min(1.0, float64(previewEdge)/float64(max(width, height)), math.Sqrt(float64(previewPixels)/float64(width*height)))
	return max(1, int(float64(width)*ratio)), max(1, int(float64(height)*ratio)), nil
}

// Inspect and decode the very same immutable bytes. The only wire format
// exposed to the desktop is a bounded, compressed buffer of straight-alpha RGBA.
func renderImage(r io.Reader, out io.Writer) error {
	data, err := io.ReadAll(io.LimitReader(r, imageFileLimit+1))
	if err != nil || len(data) > imageFileLimit || raster(data) == "" {
		return errImage
	}
	cfg, kind, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || kind != raster(data) {
		return errImage
	}
	w, h, err := previewSize(cfg.Width, cfg.Height)
	if err != nil {
		return err
	}
	src, format, err := image.Decode(bytes.NewReader(data))
	if err != nil || format != kind {
		return errImage
	}
	// A GIF's first frame may occupy only part of its logical screen.
	bounds := image.Rect(0, 0, cfg.Width, cfg.Height)
	if src.Bounds() != bounds {
		if kind != "gif" || !src.Bounds().In(bounds) {
			return errImage
		}
		screen := image.NewNRGBA(bounds)
		draw.Draw(screen, src.Bounds(), src, src.Bounds().Min, draw.Src)
		src = screen
	}
	dst := image.NewNRGBA(image.Rect(0, 0, w, h))
	if dst.Bounds() == bounds {
		draw.Draw(dst, dst.Bounds(), src, bounds.Min, draw.Src)
	} else {
		draw.ApproxBiLinear.Scale(dst, dst.Bounds(), src, bounds, draw.Src, nil)
	}
	var pixels bytes.Buffer
	writer, err := zlib.NewWriterLevel(&pixels, zlib.BestSpeed)
	if err != nil {
		return err
	}
	if _, err := writer.Write(dst.Pix); err != nil {
		return err
	}
	if err := writer.Close(); err != nil {
		return err
	}
	return json.NewEncoder(out).Encode(M{
		"width": w, "height": h, "format": kind, "pixels": pixels.Bytes(),
		"originalWidth": cfg.Width, "originalHeight": cfg.Height,
	})
}
