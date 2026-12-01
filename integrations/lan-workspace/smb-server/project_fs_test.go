package main

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"testing"

	filesystem "github.com/go-filesystems/interface"
)

func openTestProject(t *testing.T) (string, *projectFS) {
	t.Helper()
	dir := t.TempDir()
	root, err := os.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	project := &projectFS{root: root}
	t.Cleanup(func() { project.Close() })
	return dir, project
}

func TestSharedProjectIncludesAllFileNames(t *testing.T) {
	dir, project := openTestProject(t)
	for _, path := range []string{"repo", "repo/.git", "repo/node_modules"} {
		if err := project.MkDir(path, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	for _, path := range []string{"repo/.git/HEAD", "repo/.env", "repo/.env.local", "repo/node_modules/file.js"} {
		if err := project.WriteFile(path, []byte("shared"), 0o600); err != nil {
			t.Fatal(err)
		}
		if local, err := os.ReadFile(filepath.Join(dir, path)); err != nil || string(local) != "shared" {
			t.Fatalf("local %s: %s, %v", path, local, err)
		}
		if remote, err := project.ReadFile(path); err != nil || string(remote) != "shared" {
			t.Fatalf("shared %s: %s, %v", path, remote, err)
		}
	}
	entries, err := project.ListDir("repo")
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	slices.Sort(names)
	if !slices.Equal(names, []string{".env", ".env.local", ".git", "node_modules"}) {
		t.Fatalf("unexpected shared files: %q", names)
	}
	if err := project.WriteFile("repo/.git/index.lock", []byte("index"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := project.Rename("repo/.git/index.lock", "repo/.git/index"); err != nil {
		t.Fatal(err)
	}
}

func TestReadOnlyPackfileSupportsRangeReads(t *testing.T) {
	dir, project := openTestProject(t)
	path := filepath.Join(dir, "sample.pack")
	if err := os.WriteFile(path, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	const offset = 20 << 20
	if err := os.Truncate(path, offset+1); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0o444); err != nil {
		t.Fatal(err)
	}
	file, err := project.OpenFile("sample.pack")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if _, writable := file.(filesystem.WritableFile); writable && os.Geteuid() != 0 {
		t.Fatal("read-only pack advertises writes")
	}
	if n, err := file.ReadAt(make([]byte, 1), offset); n != 1 || err != nil {
		t.Fatalf("read pack at offset %d: %d, %v", offset, n, err)
	}
}

func TestSharedProjectKeepsLinksAndTraversalOutside(t *testing.T) {
	dir, project := openTestProject(t)
	external := filepath.Join(t.TempDir(), "outside")
	if err := os.WriteFile(external, []byte("original"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(external, filepath.Join(dir, "sym")); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(external, filepath.Join(dir, "hard")); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"sym", "hard", "../outside"} {
		if err := project.WriteFile(name, []byte("changed"), 0o600); err == nil {
			t.Fatalf("write should reject %s", name)
		}
		if _, err := project.ReadFile(name); err == nil {
			t.Fatalf("read should reject %s", name)
		}
	}
	if err := project.WriteFile("source", nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := project.Rename("source", "hard"); !errors.Is(err, fs.ErrPermission) {
		t.Fatalf("rename should reject linked destination: %v", err)
	}
	if data, err := os.ReadFile(external); err != nil || string(data) != "original" {
		t.Fatalf("file outside shared project changed: %q, %v", data, err)
	}
}
