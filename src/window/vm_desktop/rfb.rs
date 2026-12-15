//! A deliberately small RFB 3.8 client. We only request true-colour raw
//! rectangles from the private Unix socket, through the VM's own SSH config.
//! Clipboard requests use a separate on-demand channel, never RFB CutText.
use anyhow::{Context, Result, bail, ensure};
use std::io::{BufReader, Read, Write};
use std::process::{Child, Stdio};
use std::sync::mpsc::{SyncSender, sync_channel};

pub struct Session {
    ssh: Child,
    input: SyncSender<Vec<u8>>,
    pub(super) config: String,
}

impl Drop for Session {
    fn drop(&mut self) {
        // Only the transport is ours. The guest user service owns the app.
        let _ = self.ssh.kill();
        let _ = self.ssh.wait();
    }
}

pub struct Frame {
    pub width: u16,
    pub height: u16,
    pub bgra: Vec<u8>,
}

pub(super) fn ssh(config: &str, command: &str) -> std::io::Result<Child> {
    crate::spawn::detached_command("/usr/bin/ssh")
        .args([
            "-T",
            "-F",
            config,
            "-o",
            "ControlPath=none",
            "-o",
            "BatchMode=yes",
            "-o",
            "ForwardAgent=no",
            "-o",
            "ClearAllForwardings=yes",
            "-o",
            "ConnectTimeout=6",
            "-o",
            "ServerAliveInterval=4",
            "-o",
            "ServerAliveCountMax=2",
            "lima-ubuntu",
            command,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
}

impl Session {
    pub fn connect(config: &str) -> Result<(Self, async_channel::Receiver<Frame>)> {
        let mut ssh = ssh(
            config,
            "exec socat STDIO UNIX-CONNECT:/run/user/$(id -u)/duodian-desktop/rfb.sock",
        )?;
        let mut output = ssh.stdin.take().unwrap();
        let mut input = BufReader::new(ssh.stdout.take().unwrap());
        let (tx, rx) = sync_channel::<Vec<u8>>(256);
        let (frames, view) = async_channel::bounded(1);
        let session = Self {
            ssh,
            config: config.to_owned(),
            input: tx.clone(),
        };
        std::thread::Builder::new()
            .name("vm-desktop-input".into())
            .spawn(move || {
                while let Ok(bytes) = rx.recv() {
                    if output.write_all(&bytes).is_err() {
                        break;
                    }
                }
            })?;
        std::thread::Builder::new()
            .name("vm-desktop-display".into())
            .spawn(move || {
                let _ = stream(
                    &mut input,
                    |msg| tx.send(msg).context("input closed"),
                    |frame| {
                        frames
                            .send_blocking(frame)
                            .map_err(|_| anyhow::anyhow!("viewer closed"))
                    },
                );
            })?;
        Ok((session, view))
    }

    pub fn send(&self, packet: Vec<u8>) -> bool {
        self.input.try_send(packet).is_ok()
    }
}

fn read<const N: usize>(input: &mut impl Read) -> Result<[u8; N]> {
    let mut data = [0; N];
    input.read_exact(&mut data)?;
    Ok(data)
}

fn word(input: &mut impl Read) -> Result<u16> {
    Ok(u16::from_be_bytes(read(input)?))
}

fn skip_string(input: &mut impl Read) -> Result<()> {
    let len = u32::from_be_bytes(read(input)?) as u64;
    ensure!(len <= 1024 * 1024);
    ensure!(std::io::copy(&mut input.take(len), &mut std::io::sink())? == len);
    Ok(())
}

fn stream(
    input: &mut impl Read,
    send: impl Fn(Vec<u8>) -> Result<()>,
    publish: impl Fn(Frame) -> Result<()>,
) -> Result<()> {
    let version = read::<12>(input)?;
    ensure!(&version == b"RFB 003.008\n");
    send(version.to_vec())?;
    let count = read::<1>(input)?[0];
    let mut types = vec![0; count as usize];
    input.read_exact(&mut types)?;
    ensure!(types.contains(&1));
    send(vec![1])?;
    ensure!(read::<4>(input)? == [0; 4]);
    send(vec![1])?; // shared: never evict another viewer
    let (width, height) = (word(input)?, word(input)?);
    ensure!((1..=4096).contains(&width) && (1..=2160).contains(&height));
    read::<16>(input)?;
    skip_string(input)?;
    send(vec![
        0, 0, 0, 0, 32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0, 0, 0, 0,
    ])?;
    send(vec![2, 0, 0, 1, 0, 0, 0, 0])?;
    let mut request = vec![3, 0, 0, 0, 0, 0];
    request.extend(width.to_be_bytes());
    request.extend(height.to_be_bytes());
    let mut pixels = vec![0; width as usize * height as usize * 4];
    loop {
        send(request.clone())?;
        request[1] = 1;
        loop {
            match read::<1>(input)?[0] {
                0 => break,
                2 => continue, // bell
                3 => {
                    read::<3>(input)?;
                    skip_string(input)?;
                } // ignore unsolicited guest clipboard updates
                _ => bail!("unexpected RFB message"),
            }
        }
        read::<1>(input)?;
        let count = word(input)?;
        ensure!(count <= 8192);
        for _ in 0..count {
            let (x, y, w, h) = (word(input)?, word(input)?, word(input)?, word(input)?);
            ensure!(read::<4>(input)? == [0; 4]);
            ensure!(x <= width && w <= width - x && y <= height && h <= height - y);
            for row in y..y + h {
                let offset = (row as usize * width as usize + x as usize) * 4;
                let line = &mut pixels[offset..offset + w as usize * 4];
                input.read_exact(line)?;
                for alpha in line.iter_mut().skip(3).step_by(4) {
                    *alpha = 255;
                }
            }
        }
        if count > 0 {
            publish(Frame {
                width,
                height,
                bgra: pixels.clone(),
            })?;
        }
        std::thread::sleep(std::time::Duration::from_millis(30));
    }
}

pub fn pointer(buttons: u8, x: u16, y: u16) -> Vec<u8> {
    let mut bytes = vec![5, buttons];
    bytes.extend(x.to_be_bytes());
    bytes.extend(y.to_be_bytes());
    bytes
}

pub fn stroke(data: &mut Vec<u8>, key: u32, modifiers: &[u32]) {
    let mut event = |key: u32, down: bool| {
        data.extend([4, down as u8, 0, 0]);
        data.extend(key.to_be_bytes());
    };
    for &m in modifiers {
        event(m, true);
    }
    event(key, true);
    event(key, false);
    for &m in modifiers.iter().rev() {
        event(m, false);
    }
}

pub fn text(s: &str) -> Vec<u8> {
    let mut result = Vec::new();
    for ch in s.chars() {
        let sym = match ch {
            '\n' | '\r' => 0xff0d,
            '\t' => 0xff09,
            ch if ch.is_control() => continue,
            ch if ch as u32 <= 255 => ch as u32,
            ch => 0x0100_0000 | ch as u32,
        };
        stroke(&mut result, sym, &[]);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    fn greeting() -> Vec<u8> {
        let mut data = b"RFB 003.008\n".to_vec();
        data.extend([1, 1, 0, 0, 0, 0, 0, 2, 0, 1]);
        data.extend([0; 20]);
        data
    }

    #[test]
    fn alpha_and_incremental_rectangles() {
        let mut data = greeting();
        data.extend([
            0, 0, 0, 1, 0, 0, 0, 0, 0, 2, 0, 1, 0, 0, 0, 0, 1, 2, 3, 0, 4, 5, 6, 0,
        ]);
        data.extend([0, 0, 0, 1, 0, 1, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 7, 8, 9, 0]);
        let frames = RefCell::new(Vec::new());
        let _ = stream(
            &mut &data[..],
            |_| Ok(()),
            |frame| {
                frames.borrow_mut().push(frame.bgra);
                Ok(())
            },
        );
        assert_eq!(
            frames.into_inner(),
            [
                vec![1, 2, 3, 255, 4, 5, 6, 255],
                vec![1, 2, 3, 255, 7, 8, 9, 255]
            ]
        );
    }

    #[test]
    fn rejects_out_of_frame_rectangles_and_large_desktops() {
        let mut data = greeting();
        data.extend([0, 0, 0, 1, 0, 2, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 1, 2, 3, 0]);
        for w in [2, 65535u16] {
            data[18..20].copy_from_slice(&w.to_be_bytes());
            assert!(stream(&mut &data[..], |_| Ok(()), |_| panic!("invalid frame")).is_err());
        }
    }

    #[test]
    fn unicode_keysyms_are_balanced() {
        assert_eq!(
            text("中"),
            [4, 1, 0, 0, 1, 0, 0x4e, 0x2d, 4, 0, 0, 0, 1, 0, 0x4e, 0x2d]
        );
        assert_eq!(pointer(1, 257, 512), [5, 1, 1, 1, 2, 0]);
    }

    /// Run only on an isolated guest, never on the user's running VM.
    #[test]
    #[ignore]
    fn isolated_display() {
        let config = std::env::var("VM_DESKTOP_TEST_CONFIG").unwrap();
        assert!(config.starts_with("/private/tmp/") && config.ends_with("/ubuntu/ssh.config"));
        for _ in 0..2 {
            let (session, rx) = Session::connect(&config).unwrap();
            let frame = rx.recv_blocking().expect("no frame");
            assert_eq!((frame.width, frame.height), (1360, 850));
            assert!(frame.bgra.chunks_exact(4).all(|v| v[3] == 255));
            assert!(frame.bgra.windows(4).any(|v| v[0] != v[1] && v[3] == 255));
            if let Ok(path) = std::env::var("VM_DESKTOP_TEST_SCREEN") {
                let mut pixels = frame.bgra;
                for px in pixels.chunks_exact_mut(4) {
                    px.swap(0, 2);
                }
                image::save_buffer(path, &pixels, 1360, 850, image::ColorType::Rgba8).unwrap();
            }
            assert!(session.send(pointer(0, 246, 357)));
            std::thread::sleep(std::time::Duration::from_millis(150));
        }
    }
}
