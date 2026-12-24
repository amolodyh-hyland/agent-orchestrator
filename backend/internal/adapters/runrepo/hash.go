package runrepo

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"os"
	"path/filepath"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// maxBuildFile bounds a build artifact; installer images are far larger than source files.
const maxBuildFile = 16 << 30

// HashArtifact streams one regular file under root and returns its SHA-256 and size.
func (Reader) HashArtifact(ctx context.Context, root, path string) (string, int64, error) {
	if err := ctx.Err(); err != nil {
		return "", 0, err
	}
	if !filepath.IsLocal(path) {
		return "", 0, errors.New("invalid artifact path")
	}
	base, _, err := openOwned(root)
	if err != nil {
		return "", 0, err
	}
	defer func() { _ = base.Close() }()
	entry, err := base.Lstat(path)
	if err != nil || !entry.Mode().IsRegular() || entry.Size() > maxBuildFile {
		return "", 0, errors.New("artifact must be a bounded regular file")
	}
	file, err := base.Open(path)
	if err != nil {
		return "", 0, err
	}
	defer func() { _ = file.Close() }()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || !os.SameFile(entry, info) {
		return "", 0, errors.New("artifact identity changed")
	}
	digest := sha256.New()
	size, err := io.Copy(digest, io.LimitReader(contextReader{ctx, file}, maxBuildFile+1))
	if err != nil {
		return "", 0, err
	}
	if size > maxBuildFile {
		return "", 0, errors.New("artifact exceeds the build size limit")
	}
	return hex.EncodeToString(digest.Sum(nil)), size, ctx.Err()
}

type contextReader struct {
	ctx context.Context
	r   io.Reader
}

func (c contextReader) Read(p []byte) (int, error) {
	if err := c.ctx.Err(); err != nil {
		return 0, err
	}
	return c.r.Read(p)
}
