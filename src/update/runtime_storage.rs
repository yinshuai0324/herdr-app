//! Saved terminals can refer to absolute paths in any previous runtime. Share
//! identical bytes on APFS without retiring those paths or linking future writes.
use std::collections::HashMap;
use std::fs::{self, File, Metadata};
use std::io::{self, Read};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

const DONE: &str = ".shared-blocks-v1";
const COMPONENTS: &[&str] = &[
    "ubuntu/node-runtime/bin/node",
    "ubuntu/lima/bin/limactl",
    "ubuntu/mihomo-linux.gz",
    "ubuntu/lima/share/lima/lima-guestagent.Linux-aarch64.gz",
    "ubuntu/lima/share/lima/lima-guestagent.Linux-x86_64.gz",
    "herdr-lan-smb",
];

type Version = [u32; 3];

fn version(s: &str) -> Option<Version> {
    let mut parts = s.split('.');
    let mut result = [0; 3];
    for n in &mut result {
        let part = parts.next()?;
        if !part.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        *n = part.parse().ok()?;
    }
    parts.next().is_none().then_some(result)
}

pub(super) fn schedule(root: PathBuf, current: &str) {
    let Some(current) = version(current) else { return };
    let _ = std::thread::Builder::new().name("runtime-storage".into()).spawn(move || {
        // Do not compete with startup, login or session restore.
        std::thread::sleep(std::time::Duration::from_secs(30));
        if let Err(error) = compact(&root, current) {
            tracing::debug!("runtime storage unchanged or deferred: {error}");
        }
    });
}

fn compact(root: &Path, current: Version) -> io::Result<u64> {
    if root.canonicalize()? != root {
        return Ok(0);
    }
    let guard = File::open(root)?;
    if guard.try_lock().is_err() {
        return Ok(0);
    }
    let owner = guard.metadata()?.uid();
    let mut releases = Vec::new();
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        if !entry.file_type()?.is_dir() {
            continue;
        }
        let name = entry.file_name();
        let Some(v) = name.to_str().and_then(|name| name.strip_prefix("release-")).and_then(version) else { continue };
        if v < current {
            releases.push((v, entry.path()));
        }
    }
    releases.sort_unstable();
    releases.pop(); // Leave the most recent rollback release untouched too.
    if releases.iter().all(|(_, dir)| dir.join(DONE).is_file()) {
        return Ok(0);
    }

    // Older Lima host agents and shells may outlive multiple app upgrades.
    // Read only executable names, never process arguments or environments.
    let ps = std::process::Command::new("/bin/ps").args(["-axww", "-o", "comm="]).output()?;
    if !ps.status.success() {
        return Ok(0);
    }
    let programs = String::from_utf8_lossy(&ps.stdout);
    let mut sources = HashMap::new();
    let mut shared = 0;
    for (_, dir) in releases {
        if programs.lines().any(|exe| Path::new(exe).starts_with(&dir)) {
            continue;
        }
        let done = dir.join(DONE);
        let processed = done.is_file();
        for &name in COMPONENTS {
            let path = dir.join(name);
            // Only bundled, private, single-link files. Reject symlinked parents as well.
            let Ok(meta) = path.symlink_metadata() else { continue };
            if !meta.is_file()
                || meta.nlink() != 1
                || meta.mode() & 0o6022 != 0
                || meta.uid() != owner
                || path.canonicalize()? != path
            {
                continue;
            }
            let key = (name, meta.len(), meta.mode(), meta.gid());
            let source = sources.entry(key).or_insert_with(|| path.clone());
            if !processed && *source != path && share_if_identical(source, &path, &meta)? {
                shared += meta.len();
            }
        }
        if !processed {
            File::create_new(done)?;
        }
    }
    Ok(shared)
}

fn share_if_identical(source: &Path, target: &Path, original: &Metadata) -> io::Result<bool> {
    let src = File::options().read(true).custom_flags(libc::O_NOFOLLOW).open(source)?;
    let tmp = tempfile::tempdir_in(target.parent().unwrap())?;
    let folder = File::open(tmp.path())?;
    // SAFETY: both descriptors remain open and the destination is a fixed,
    // NUL-terminated basename in a new private directory. No copying fallback.
    if unsafe { libc::fclonefileat(src.as_raw_fd(), folder.as_raw_fd(), c"clone".as_ptr(), 0) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let clone = tmp.path().join("clone");
    let mut a = File::open(&clone)?;
    let mut b = File::options().read(true).custom_flags(libc::O_NOFOLLOW).open(target)?;
    let attrs = a.metadata()?;
    if attrs.len() != original.len()
        || attrs.mode() != original.mode()
        || attrs.uid() != original.uid()
        || attrs.gid() != original.gid()
    {
        return Ok(false);
    }
    let mut left = vec![0; 256 * 1024];
    let mut right = vec![0; left.len()];
    loop {
        let n = a.read(&mut left)?;
        if n == 0 {
            break;
        }
        b.read_exact(&mut right[..n])?;
        if left[..n] != right[..n] {
            return Ok(false);
        }
    }
    a.set_modified(original.modified()?)?;
    let now = target.symlink_metadata()?;
    if now.ino() != original.ino()
        || now.dev() != original.dev()
        || now.ctime() != original.ctime()
        || now.ctime_nsec() != original.ctime_nsec()
    {
        return Ok(false);
    }
    fs::rename(clone, target)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn shares_only_identical_historical_components_and_keeps_paths_independent() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let binary = |v: &str| root.join(format!("release-0.1.{v}")).join(COMPONENTS[0]);
        let bytes = vec![3; 320 * 1024];
        for v in ["2", "3", "4", "5", "9", "10", "11", "12", "11-backup"] {
            let file = binary(v);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, &bytes).unwrap();
        }
        fs::write(binary("4"), vec![9; bytes.len()]).unwrap();
        fs::hard_link(binary("5"), root.join("held")).unwrap();
        let external = root.join("outside");
        fs::rename(binary("9").parent().unwrap(), &external).unwrap();
        symlink(&external, binary("9").parent().unwrap()).unwrap();
        let inode = |v| fs::metadata(binary(v)).unwrap().ino();
        let untouched = || ["2", "4", "5", "9", "10", "11", "12", "11-backup"].map(inode);
        let stable = untouched();
        let before = inode("3");
        let lock = File::open(&root).unwrap();
        lock.try_lock().unwrap();
        assert_eq!(compact(&root, [0, 1, 11]).unwrap(), 0);
        drop(lock);
        assert_eq!(compact(&root, [0, 1, 11]).unwrap(), bytes.len() as u64);
        assert_ne!(inode("3"), before);
        assert_ne!(inode("2"), inode("3"));
        assert_eq!(untouched(), stable);
        assert_eq!(compact(&root, [0, 1, 11]).unwrap(), 0);
        assert_eq!(compact(&root, [0, 1, 12]).unwrap(), bytes.len() as u64);
        fs::write(binary("2"), "modified source").unwrap();
        assert_eq!(fs::read(binary("3")).unwrap(), bytes);
        assert_eq!(fs::read(binary("10")).unwrap(), bytes);
    }

    #[test]
    fn rejects_changed_targets_and_symlinked_runtime_roots() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let old = root.join("old");
        let new = root.join("new");
        fs::write(&old, b"same").unwrap();
        fs::write(&new, b"same").unwrap();
        let original = fs::metadata(&old).unwrap();
        let held = File::open(&old).unwrap();
        fs::remove_file(&old).unwrap();
        fs::write(&old, b"same").unwrap();
        assert!(!share_if_identical(&new, &old, &original).unwrap());
        drop(held);
        let alias = root.join("alias");
        symlink(&root, &alias).unwrap();
        assert_eq!(compact(&alias, [0, 1, 50]).unwrap(), 0);
    }
}
