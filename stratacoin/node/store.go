package node

import (
	"bufio"
	"encoding/binary"
	"errors"
	"io"
	"os"
	"sync"

	"stratacoin/core"
)

// FileStore appends blocks to a flat file as length-prefixed records.
type FileStore struct {
	mu sync.Mutex
	f  *os.File
}

// OpenFileStore opens (or creates) a block file.
func OpenFileStore(path string) (*FileStore, error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR|os.O_APPEND, 0o644)
	if err != nil {
		return nil, err
	}
	return &FileStore{f: f}, nil
}

// Append implements chain.Store.
func (s *FileStore) Append(b *core.Block) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	data := b.Bytes()
	var hdr [4]byte
	binary.BigEndian.PutUint32(hdr[:], uint32(len(data)))
	if _, err := s.f.Write(append(hdr[:], data...)); err != nil {
		return err
	}
	return s.f.Sync()
}

// ReadAll returns every stored block in insertion order. A truncated final
// record (e.g. after a crash) is ignored.
func (s *FileStore) ReadAll() ([]*core.Block, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, err := s.f.Seek(0, io.SeekStart); err != nil {
		return nil, err
	}
	r := bufio.NewReader(s.f)
	var out []*core.Block
	for {
		var hdr [4]byte
		if _, err := io.ReadFull(r, hdr[:]); err != nil {
			if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
				return out, nil
			}
			return nil, err
		}
		buf := make([]byte, binary.BigEndian.Uint32(hdr[:]))
		if _, err := io.ReadFull(r, buf); err != nil {
			return out, nil
		}
		b, err := core.DecodeBlock(buf)
		if err != nil {
			return nil, err
		}
		out = append(out, b)
	}
}

// Close closes the file.
func (s *FileStore) Close() error { return s.f.Close() }
