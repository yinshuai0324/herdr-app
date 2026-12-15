//! Only explicit viewer copy/paste actions may move data across the VM boundary.
//! Keep an X selection owner alive on a separate SSH pipe, never on the RFB
//! stream. All file IO, image conversion and SSH work runs off the UI thread.
use super::{Desktop, Phase, rfb};
use gpui::{ClipboardEntry, ClipboardItem, Context, Image, ImageFormat, Task, Window};
use std::{
    fs::{self, OpenOptions},
    io::{Cursor, Read, Write},
    path::PathBuf,
    process::Child,
    time::Duration,
};

const LIMIT: usize = 32 * 1024 * 1024;
const MAX_FILES: usize = 32;
const FAILED: &str = "无法访问虚拟机剪贴板，请重试";
const LARGE: &str = "内容过大，单次传输上限为 32 MiB";
const FILES: &str = "仅支持一次复制最多 32 个普通文件";
const EMPTY: &str = "没有可复制的内容";
const UNSUPPORTED: &str = "剪贴板内容不支持粘贴";
type Result<T> = std::result::Result<T, &'static str>;

#[derive(Default)]
pub(super) struct State {
    bridge: Option<Bridge>,
    job: Option<Task<()>>,
    timer: Option<Task<()>>,
    pub(super) notice: &'static str,
}

impl Desktop {
    fn clipboard_notice(&mut self, message: &'static str, cx: &mut Context<Self>) {
        self.clipboard.notice = message;
        cx.notify();
        if message.is_empty() {
            return;
        }
        self.clipboard.timer = Some(cx.spawn(async |this, cx| {
            cx.background_executor().timer(Duration::from_secs(3)).await;
            let _ = this.update(cx, |view, cx| {
                view.clipboard.notice = "";
                cx.notify();
            });
        }));
    }

    pub(super) fn transfer(
        &mut self,
        copy: bool,
        shift: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(session) = &self.connection else {
            return;
        };
        if !matches!(self.phase, Phase::Live)
            || self.confirm
            || !self.marked.is_empty()
            || self.clipboard.job.is_some()
            || !window.is_window_active()
        {
            return;
        }
        let config = session.config.clone();
        let revision = platform::revision();
        let paste = if copy {
            None
        } else if let Some(item) = cx.read_from_clipboard() {
            Some(item)
        } else {
            self.clipboard_notice(UNSUPPORTED, cx);
            return;
        };

        self.clipboard.timer = None;
        self.clipboard.notice = if copy {
            "正在复制…"
        } else {
            "正在粘贴…"
        };
        cx.notify();
        let mut bridge = self.clipboard.bridge.take();
        self.clipboard.job = Some(cx.spawn_in(window, async move |this, cx| {
            let (mut bridge, ready) = cx
                .background_executor()
                .spawn(async move {
                    let result = prepare(&mut bridge, &config, paste);
                    (bridge, result)
                })
                .await;
            // Only send the shortcut once GTK owns the selection or has armed
            // the copy notification. Never type the clipboard as keystrokes.
            let sent = this.update_in(cx, |view, window, _| {
                let terminal = ready?;
                if !window.is_window_active()
                    || !view.focus.is_focused(window)
                    || view.confirm
                    || !view.marked.is_empty()
                {
                    return Err("剪贴板操作已取消");
                }
                let mut data = Vec::new();
                let mods: &[u32] = if terminal || shift {
                    &[0xffe3, 0xffe1]
                } else {
                    &[0xffe3]
                };
                rfb::stroke(&mut data, if copy { b'c' } else { b'v' } as u32, mods);
                if !view.connection.as_ref().is_some_and(|s| s.send(data)) {
                    return Err(FAILED);
                }
                Ok(())
            });
            let Ok(sent) = sent else { return };
            let result = match sent {
                Ok(()) if copy => {
                    let Some(mut channel) = bridge.take() else {
                        return;
                    };
                    let (reusable, result) = cx
                        .background_executor()
                        .spawn(async move {
                            match channel.read() {
                                Ok(packet) => (Some(channel), decode(packet)),
                                Err(e) => (None, Err(e)),
                            }
                        })
                        .await;
                    bridge = reusable;
                    result.map(Some)
                }
                Ok(()) => Ok(None),
                Err(e) => {
                    // An armed but cancelled copy has a pending second reply.
                    if ready.is_ok() && copy {
                        bridge = None;
                    }
                    Err(e)
                }
            };
            let _ = this.update_in(cx, |view, _, cx| {
                view.clipboard.job = None;
                view.clipboard.bridge = bridge;
                let notice = match result {
                    Ok(None) => "",
                    Ok(Some(_)) if revision != platform::revision() => "剪贴板已更改，已取消复制",
                    Ok(Some(Contents::Item(item))) => {
                        cx.write_to_clipboard(item);
                        "已复制到 Mac"
                    }
                    Ok(Some(Contents::Files(dir, paths))) => {
                        if platform::write_files(&paths) {
                            // Finder reads URLs lazily, even after the viewer closes.
                            let delay = cx.background_executor().timer(Duration::from_secs(3600));
                            cx.background_executor()
                                .spawn(async move {
                                    delay.await;
                                    drop(dir);
                                })
                                .detach();
                            "已复制到 Mac"
                        } else {
                            FAILED
                        }
                    }
                    Err(message) => message,
                };
                view.clipboard_notice(notice, cx);
            });
        }));
    }
}

struct Bridge(Child);

impl Drop for Bridge {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

impl Bridge {
    fn start(config: &str) -> Result<Self> {
        let script = include_str!("clipboard.py").replace('\'', "'\\''");
        let cmd = format!("exec /usr/bin/python3 -I -c '{script}'");
        rfb::ssh(config, &cmd).map(Self).map_err(|_| FAILED)
    }

    // Both directions use a big-endian u32 length including the one-byte tag.
    fn read(&mut self) -> Result<Vec<u8>> {
        let input = self.0.stdout.as_mut().ok_or(FAILED)?;
        let mut header = [0; 4];
        input.read_exact(&mut header).map_err(|_| FAILED)?;
        let size = u32::from_be_bytes(header) as usize;
        if !(1..=LIMIT).contains(&size) {
            return Err(FAILED);
        }
        let mut data = vec![0; size];
        input.read_exact(&mut data).map_err(|_| FAILED)?;
        Ok(data)
    }

    fn send(&mut self, data: &[u8]) -> Result<bool> {
        if data.len() > LIMIT {
            return Err(LARGE);
        }
        let out = self.0.stdin.as_mut().ok_or(FAILED)?;
        out.write_all(&(data.len() as u32).to_be_bytes())
            .and_then(|_| out.write_all(data))
            .map_err(|_| FAILED)?;
        match self.read()?.as_slice() {
            b"K" => Ok(false),
            b"S" => Ok(true),
            _ => Err(FAILED),
        }
    }
}

fn prepare(
    bridge: &mut Option<Bridge>,
    config: &str,
    paste: Option<ClipboardItem>,
) -> Result<bool> {
    let packet = match paste {
        Some(item) => encode(item)?,
        None => vec![b'C'],
    };
    if !bridge
        .as_mut()
        .is_some_and(|b| matches!(b.0.try_wait(), Ok(None)))
    {
        *bridge = Some(Bridge::start(config)?);
    }
    let mut channel = bridge.take().ok_or(FAILED)?;
    let terminal = channel.send(&packet)?;
    *bridge = Some(channel);
    Ok(terminal)
}

enum Contents {
    Item(ClipboardItem),
    Files(tempfile::TempDir, Vec<PathBuf>),
}

fn encode(item: ClipboardItem) -> Result<Vec<u8>> {
    for entry in item.entries() {
        if let ClipboardEntry::ExternalPaths(paths) = entry {
            return pack_files(paths.paths());
        }
    }
    let packet = if let Some(text) = item.text() {
        if text.is_empty() || text.contains('\0') {
            return Err(UNSUPPORTED);
        }
        let mut packet = vec![b'T'];
        packet.extend_from_slice(text.as_bytes());
        packet
    } else if let Some(ClipboardEntry::Image(image)) = item.entries.into_iter().next() {
        let mut packet = vec![b'I'];
        packet.extend(png(image.bytes)?);
        packet
    } else {
        return Err(UNSUPPORTED);
    };
    if packet.len() > LIMIT {
        return Err(LARGE);
    }
    Ok(packet)
}

fn png(bytes: Vec<u8>) -> Result<Vec<u8>> {
    let mut reader = image::ImageReader::new(Cursor::new(&bytes))
        .with_guessed_format()
        .map_err(|_| UNSUPPORTED)?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(16384);
    limits.max_image_height = Some(16384);
    limits.max_alloc = Some(128 * 1024 * 1024);
    reader.limits(limits);
    let is_png = reader.format() == Some(image::ImageFormat::Png);
    let image = reader.decode().map_err(|_| UNSUPPORTED)?;
    if is_png {
        return Ok(bytes);
    }
    let mut output = Cursor::new(Vec::new());
    image
        .write_to(&mut output, image::ImageFormat::Png)
        .map_err(|_| UNSUPPORTED)?;
    Ok(output.into_inner())
}

fn pack_files(paths: &[PathBuf]) -> Result<Vec<u8>> {
    if !(1..=MAX_FILES).contains(&paths.len()) {
        return Err(FILES);
    }
    let mut packet = vec![b'F'];
    for path in paths {
        let name = path
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or(FILES)?
            .as_bytes();
        if name.len() > 255 || !path.symlink_metadata().is_ok_and(|m| m.is_file()) {
            return Err(FILES);
        }
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        }
        let file = options.open(path).map_err(|_| FILES)?;
        let metadata = file.metadata().map_err(|_| FILES)?;
        if !metadata.is_file() {
            return Err(FILES);
        }
        let room = LIMIT
            .checked_sub(packet.len() + 6 + name.len())
            .ok_or(LARGE)?;
        if metadata.len() > room as u64 {
            return Err(LARGE);
        }
        let header = packet.len();
        packet.extend((name.len() as u16).to_be_bytes());
        packet.extend([0; 4]);
        packet.extend(name);
        file.take((room + 1) as u64)
            .read_to_end(&mut packet)
            .map_err(|_| FILES)?;
        if packet.len() > LIMIT {
            return Err(LARGE);
        }
        let size = packet.len() - header - 6 - name.len();
        packet[header + 2..header + 6].copy_from_slice(&(size as u32).to_be_bytes());
    }
    Ok(packet)
}

fn unpack_files(mut bytes: &[u8]) -> Result<Contents> {
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(0o700));
    }
    let dir = builder
        .prefix("duodian-paste-")
        .tempdir()
        .map_err(|_| FAILED)?;
    let mut paths = Vec::new();
    while !bytes.is_empty() {
        let (header, rest) = bytes.split_at_checked(6).ok_or(FILES)?;
        let n = u16::from_be_bytes(header[..2].try_into().unwrap()) as usize;
        let len = u32::from_be_bytes(header[2..].try_into().unwrap()) as usize;
        let (name, rest) = rest.split_at_checked(n).ok_or(FILES)?;
        let (data, rest) = rest.split_at_checked(len).ok_or(FILES)?;
        let name = std::str::from_utf8(name).map_err(|_| FILES)?;
        if paths.len() >= MAX_FILES
            || n > 255
            || matches!(name, "" | "." | "..")
            || name.contains(['/', '\\', '\0', ':'])
        {
            return Err(FILES);
        }
        let path = dir.path().join(name);
        fs::File::create_new(&path)
            .and_then(|mut file| file.write_all(data))
            .map_err(|_| FILES)?;
        paths.push(path);
        bytes = rest;
    }
    if paths.is_empty() {
        return Err(FILES);
    }
    Ok(Contents::Files(dir, paths))
}

fn decode(mut packet: Vec<u8>) -> Result<Contents> {
    match packet.as_slice() {
        b"empty" => Err(EMPTY),
        b"large" => Err(LARGE),
        b"files" => Err(FILES),
        [b'T', text @ ..] if !text.is_empty() && !text.contains(&0) => {
            let text = std::str::from_utf8(text).map_err(|_| UNSUPPORTED)?;
            Ok(Contents::Item(ClipboardItem::new_string(text.to_owned())))
        }
        [b'I', data @ ..] if data.starts_with(b"\x89PNG\r\n\x1a\n") => {
            packet.remove(0);
            let bytes = png(packet)?;
            Ok(Contents::Item(ClipboardItem {
                entries: vec![ClipboardEntry::Image(Image::from_bytes(
                    ImageFormat::Png,
                    bytes,
                ))],
            }))
        }
        [b'F', files @ ..] => unpack_files(files),
        _ => Err(FAILED),
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::PathBuf;
    use objc2::runtime::ProtocolObject;
    use objc2_app_kit::{NSPasteboard, NSPasteboardWriting};
    use objc2_foundation::{NSArray, NSURL};

    pub(super) fn revision() -> isize {
        NSPasteboard::generalPasteboard().changeCount()
    }

    // GPUI only reads external file URLs. Finder needs one URL per item.
    pub(super) fn write_files(paths: &[PathBuf]) -> bool {
        write_to(&NSPasteboard::generalPasteboard(), paths)
    }

    fn write_to(board: &NSPasteboard, paths: &[PathBuf]) -> bool {
        let Some(urls) = paths
            .iter()
            .map(NSURL::from_file_path)
            .collect::<Option<Vec<_>>>()
        else {
            return false;
        };
        let urls: Vec<_> = urls
            .iter()
            .map(|u| ProtocolObject::<dyn NSPasteboardWriting>::from_ref(&**u))
            .collect();
        let objects = NSArray::from_slice(&urls);
        board.clearContents();
        board.writeObjects(&objects)
    }

    #[test]
    fn finder_accepts_file_urls_on_private_board() {
        let board = NSPasteboard::pasteboardWithUniqueName();
        let dir = tempfile::tempdir().unwrap();
        let paths = [dir.path().join("中文.txt"), dir.path().join("another.txt")];
        for path in &paths {
            std::fs::write(path, "test").unwrap();
        }
        assert!(write_to(&board, &paths));
        assert_eq!(board.pasteboardItems().unwrap().len(), 2);
    }
}

#[cfg(not(target_os = "macos"))]
mod platform {
    pub(super) fn revision() -> isize {
        0
    }
    pub(super) fn write_files(_: &[std::path::PathBuf]) -> bool {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unicode_and_newlines_preserved() {
        let s = "你好 🙂\n  echo '$HOME'\r\n";
        let packet = encode(ClipboardItem::new_string(s.into())).unwrap();
        let Contents::Item(item) = decode(packet).unwrap() else {
            panic!()
        };
        assert_eq!(item.text().as_deref(), Some(s));
        assert!(matches!(decode(b"empty".to_vec()), Err(EMPTY)));
        assert!(decode(b"T\xff".to_vec()).is_err());
        assert!(decode(b"I\x89PNG\r\n\x1a\nfoo".to_vec()).is_err());
    }

    #[test]
    fn converts_clipboard_screenshot_to_png() {
        let image = image::RgbaImage::from_pixel(3, 2, image::Rgba([10, 20, 30, 255]));
        let mut tiff = Cursor::new(Vec::new());
        image.write_to(&mut tiff, image::ImageFormat::Tiff).unwrap();
        let packet = encode(ClipboardItem::new_image(&Image::from_bytes(
            ImageFormat::Tiff,
            tiff.into_inner(),
        )))
        .unwrap();
        assert!(packet.starts_with(b"I\x89PNG"));
        let Contents::Item(item) = decode(packet).unwrap() else {
            panic!()
        };
        let ClipboardEntry::Image(result) = &item.entries[0] else {
            panic!()
        };
        assert_eq!(
            image::load_from_memory(&result.bytes).unwrap().to_rgba8(),
            image
        );
    }

    #[test]
    fn finder_files_take_priority_over_path_text() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("示例 1.txt");
        fs::write(&path, [0xff, 0, 1]).unwrap();
        let mut item = ClipboardItem::new_string(path.display().to_string());
        item.entries
            .push(ClipboardEntry::ExternalPaths(gpui::ExternalPaths(
                smallvec::smallvec![path.clone()],
            )));
        let packet = encode(item).unwrap();
        let Contents::Files(_tmp, paths) = decode(packet).unwrap() else {
            panic!()
        };
        assert_ne!(paths[0], path);
        assert_eq!(paths[0].file_name(), path.file_name());
        assert_eq!(fs::read(&paths[0]).unwrap(), [0xff, 0, 1]);
        assert!(pack_files(&[dir.path().to_owned()]).is_err());
        #[cfg(unix)]
        {
            let link = dir.path().join("link");
            std::os::unix::fs::symlink(&path, &link).unwrap();
            assert!(pack_files(&[link]).is_err());
        }
        fs::File::create(&path)
            .unwrap()
            .set_len(LIMIT as u64)
            .unwrap();
        assert_eq!(pack_files(&[path]), Err(LARGE));
    }

    #[test]
    fn rejects_unsafe_file_names_and_truncated_files() {
        for name in [".", "..", "/tmp/example", "../file", "a/b", "a\\b", "x\0"] {
            let mut data = vec![0, name.len() as u8, 0, 0, 0, 0];
            data.extend(name.as_bytes());
            assert!(unpack_files(&data).is_err());
        }
        assert!(unpack_files(b"\0\x01\0\0\xff\xffa").is_err());
        assert!(unpack_files(b"\0\x01\0\0\0\0a\0\x01\0\0\0\0a").is_err());
    }
}
