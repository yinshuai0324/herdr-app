//! A separate login window and RFB viewer. The helper owns one disposable
//! VM for exactly as long as this window keeps its input pipe open.
use super::{Desktop, button, c};
use crate::company_account::{
    SignedInUser, browser_grant, may_provision, received_state, transfer_request,
};
use crate::settings::z;
use gpui::prelude::FluentBuilder as _;
use gpui::*;
use gpui_base::input::{Input, InputEvent, InputState};
use std::io::{BufRead, BufReader, Write};
use std::process::{ChildStdin, Stdio};
use std::time::Duration;

pub(in crate::window) fn show(
    receiving: bool,
    parent: &Window,
    cx: &mut App,
) -> anyhow::Result<()> {
    let allowed = if receiving {
        received_state(cx).is_some()
    } else {
        may_provision(cx)
    };
    if !allowed {
        return Ok(());
    }
    if let Some(existing) = cx
        .windows()
        .into_iter()
        .filter_map(|w| w.downcast::<Form>())
        .find(|w| w.read(cx).is_ok_and(|view| view.receiving == receiving))
    {
        existing.update(cx, |_, window, _| window.activate_window())?;
        return Ok(());
    }
    let display_id = parent.display(cx).map(|d| d.id());
    let bounds = Bounds::centered(display_id, size(px(1080.), px(730.)), cx);
    cx.open_window(
        WindowOptions {
            display_id,
            window_bounds: Some(WindowBounds::Windowed(bounds)),
            window_min_size: Some(size(px(520.), px(420.))),
            titlebar: Some(TitlebarOptions {
                title: Some(
                    if receiving {
                        "接收虚拟机 · 多点终端"
                    } else {
                        "开户虚拟机 · 多点终端"
                    }
                    .into(),
                ),
                ..Default::default()
            }),
            ..Default::default()
        },
        |window, cx| cx.new(|cx| Form::new(receiving, window, cx)),
    )?;
    cx.activate(true);
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Operation {
    Open,
    Delete,
    Send,
    Status,
    Receive,
}

enum Event {
    Lease(ChildStdin),
    Progress(&'static str),
    Ready(String, String, bool),
    Delivery(String),
    Deleted,
    Failed(&'static str),
}

fn progress(stage: &str, receiving: bool) -> &'static str {
    match stage {
        "image" => "正在校验镜像并创建独立虚拟机…",
        "disk" => "正在准备虚拟磁盘…",
        "boot" => "正在启动独立虚拟机…",
        "status" => "正在查询交付状态…",
        "stopping" => "正在确认虚拟机已关机…",
        "capture" => "正在保存桌面安装包…",
        "packing" => "正在校验并加密环境包…",
        "upload" => "正在上传加密虚拟机…",
        "complete" => "正在确认上传结果…",
        "verifying" => "上传已完成，正在等待服务器校验…",
        "claim" => "正在领取分配给你的虚拟机…",
        "download" => "正在下载加密虚拟机…",
        "verify" => "正在验证文件完整性并解密…",
        "protect" => "正在配置网络保护…",
        "proxy" => "正在连接账号分配的网络代理…",
        "ip" => "正在核对虚拟机出口 IP…",
        "install" => "正在安装桌面和浏览器，首次安装需要几分钟…",
        "browser" => "正在打开浏览器…",
        "desktop" => "正在打开已接收的桌面…",
        "delete" if receiving => "正在删除已接收的虚拟机…",
        "delete" => "正在删除开户虚拟机…",
        _ => "正在准备开户环境…",
    }
}

fn failure(stage: &str, receiving: bool) -> &'static str {
    match stage {
        "other" if receiving => "本机副本与交付记录不匹配，已停止操作。",
        "other" => "这台开户机属于其他账号。请先删除，再为新账号创建。",
        "local" => "本机副本已变更，请关闭窗口后重新进入管理页。",
        "unsupported" => "服务端不支持此交付格式，未替换本机副本。",
        "noLayer" => "此开户机没有首次启动前的桌面安装包，无法交付基础环境。原虚拟机已保留。",
        "verifying" => "服务器尚未确认校验结果，请稍后刷新状态。无需重新上传。",
        "image" => "基础镜像校验或创建失败，请检查可用空间与镜像缓存。",
        "boot" => "虚拟机启动失败，请重试。",
        "incomplete" => "请先完成开户机首次启动，再交付。",
        "recipient" => "邮箱与创建这台虚拟机时的账号不一致。",
        "unavailable" => "后台暂未开放虚拟机交付服务。",
        "denied" => "登录已失效或没有交付权限，请重新登录。",
        "conflict" => "交付已过期、撤销或已由其他设备接收。",
        "status" => "暂时无法查询交付状态，请稍后重试。",
        "disk" => "虚拟磁盘写入失败，未启动虚拟机。请检查可用空间后重试。",
        "packing" => "虚拟磁盘无法打包，可能已超过交付体积上限或环境不匹配。",
        "upload" | "complete" => "上传未确认，请先刷新状态。开户机已保留。",
        "empty" => "当前账号没有待接收的虚拟机。",
        "claim" => "无法领取环境，请检查账号和客户端版本。",
        "download" | "verify" => "下载或校验失败，未启动虚拟机。请重试。",
        "protect" => "无法启用网络保护，启动已停止。",
        "ip" | "proxy" => "代理未连接或出口 IP 不符，未开放浏览器。请检查后台配置后重试。",
        "install" => "桌面安装失败，请检查代理连接后重试。",
        "browser" => "浏览器启动失败，请重试。",
        "desktop" => "桌面启动失败，请重试。",
        "stopping" => "虚拟机关机失败，请稍后重试。",
        "delete" if receiving => "删除失败，请等待虚拟机关机后重试。",
        "delete" => "删除失败，请等待开户机关机后重试。",
        _ => "无法确认虚拟机归属，操作已停止。",
    }
}

const UNAVAILABLE: &str = "开户组件不可用，请检查多点终端安装。";
const BUSY: &str = "虚拟机正在使用或关机，请稍后重试。";

// Runs off the UI thread. Never pass peer credentials to a mod or a command
// line. The child gets only the validated grant, through its private pipe.
fn worker(
    op: Operation,
    receiving: bool,
    local: bool,
    actor: String,
    email: String,
    password: String,
    events: &async_channel::Sender<Event>,
) -> Result<(), &'static str> {
    let dir = crate::update::bundled_ubuntu().ok_or(UNAVAILABLE)?;
    let base = crate::account_profile::base()
        .canonicalize()
        .map_err(|_| UNAVAILABLE)?;
    let (action, payload) = match op {
        Operation::Open => (
            "open",
            Some(serde_json::to_value(browser_grant(&email, &password)?).map_err(|_| UNAVAILABLE)?),
        ),
        Operation::Delete if receiving => ("delete-received", None),
        Operation::Delete => ("delete", None),
        Operation::Receive => {
            let mut request = transfer_request(&actor, true)?;
            request["localOnly"] = local.into();
            ("receive", Some(request))
        }
        Operation::Status => ("status", Some(transfer_request(&actor, false)?)),
        Operation::Send => {
            use sha2::{Digest, Sha256};
            let mut request = transfer_request(&actor, false)?;
            request["recipient"] = format!(
                "{:x}",
                Sha256::digest(email.trim().to_lowercase().as_bytes())
            )
            .into();
            ("send", Some(request))
        }
    };
    drop(password);
    // The receiving window always works inside its own inbox: that directory holds
    // both the markers and the delivered guest disk its environment was built from.
    let base = if receiving {
        let path = base.join(format!("received-{actor}"));
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt as _;
            builder.mode(0o700);
        }
        builder
            .recursive(true)
            .create(&path)
            .map_err(|_| UNAVAILABLE)?;
        if path.canonicalize().map_err(|_| UNAVAILABLE)? != path {
            return Err(UNAVAILABLE);
        }
        path
    } else {
        base
    };
    if events.is_closed() {
        return Ok(());
    }
    let mut child = crate::spawn::detached_command("/usr/bin/lockf")
        .args(["-k", "-t", "0"])
        .arg(base.join("account-browser.lock"))
        .arg(dir.join("node-runtime/bin/node"))
        .arg(dir.join("vm.mjs"))
        .arg(base)
        .arg("account-browser")
        .arg(action)
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| UNAVAILABLE)?;
    let mut pipe = child.stdin.take().expect("piped");
    let ip = payload
        .as_ref()
        .and_then(|g| g["expectedIp"].as_str())
        .and_then(|ip| ip.parse::<std::net::IpAddr>().ok());
    if let Some(grant) = payload {
        if serde_json::to_writer(&mut pipe, &grant).is_err() || pipe.write_all(b"\n").is_err() {
            drop(pipe);
            let _ = child.wait();
            return Err(BUSY);
        }
        if events.send_blocking(Event::Lease(pipe)).is_err() {
            let _ = child.wait();
            return Err(BUSY);
        }
    } else {
        drop(pipe)
    }
    let mut result = Err(BUSY);
    let mut done = Event::Deleted;
    for line in BufReader::new(child.stdout.take().expect("piped"))
        .lines()
        .map_while(Result::ok)
    {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        if let Some(stage) = value["stage"].as_str() {
            let _ = events.send_blocking(Event::Progress(progress(stage, receiving)));
        } else if let Some(stage) = value["error"].as_str() {
            result = Err(failure(stage, receiving));
        } else if let Some(state) = value["delivery"].as_str() {
            if op == Operation::Receive {
                let _ = events.send_blocking(Event::Delivery(state.into()));
            } else if matches!(op, Operation::Send | Operation::Status) {
                done = Event::Delivery(state.into());
                result = Ok(());
            }
        } else if value["deleted"] == true && op == Operation::Delete {
            result = Ok(());
        } else if let (Some(config), Some(ip)) = (value["ready"].as_str(), ip) {
            let _ = events.send_blocking(Event::Ready(
                config.into(),
                format!(
                    "{} · 出口 IP {ip}",
                    if op == Operation::Receive {
                        "已接收的虚拟机"
                    } else {
                        "开户虚拟机"
                    }
                ),
                value["confirm"] == true,
            ));
            result = Err("桌面连接已结束。");
        }
    }
    let success = child.wait().is_ok_and(|s| s.success());
    result?;
    if !success {
        return Err(BUSY);
    }
    let _ = events.send_blocking(done);
    Ok(())
}

struct Form {
    actor: String,
    receiving: bool,
    delivery: Option<String>,
    sending: bool,
    email: Entity<InputState>,
    password: Entity<InputState>,
    busy: Option<&'static str>,
    error: Option<&'static str>,
    confirm: bool,
    exists: bool,
    lease: Option<ChildStdin>,
    desktop: Option<Entity<Desktop>>,
    task: Option<Task<()>>,
}

// Whether this window's own environment exists: the 开户机 at the account base, or
// the received copy inside its inbox.
fn exists(receiving: bool, actor: &str) -> bool {
    let base = crate::account_profile::base();
    let base = if receiving {
        base.join(format!("received-{actor}"))
    } else {
        base
    };
    base.join("account-browser.json").is_file()
        || (receiving && base.join("imported/receipt.json").is_file())
}

impl Form {
    fn new(receiving: bool, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let email = cx.new(|cx| InputState::new(window, cx).placeholder("请输入邮箱"));
        let password = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("请输入密码")
                .masked(true)
        });
        if !receiving {
            email.update(cx, |s, cx| s.focus(window, cx));
        }
        cx.subscribe_in(&email, window, |this, _, event, window, cx| {
            if matches!(event, InputEvent::PressEnter { .. }) {
                this.password.update(cx, |s, cx| s.focus(window, cx));
            }
        })
        .detach();
        cx.subscribe_in(&password, window, |this, _, event, window, cx| {
            if matches!(event, InputEvent::PressEnter { .. }) && !this.confirm {
                this.go(Operation::Open, window, cx);
            }
        })
        .detach();
        let actor = cx
            .try_global::<SignedInUser>()
            .map(|user| user.account_hash.clone())
            .unwrap_or_default();
        let mut form = Self {
            receiving,
            delivery: None,
            sending: false,
            email,
            password,
            busy: None,
            error: None,
            confirm: false,
            exists: exists(receiving, &actor),
            actor,
            lease: None,
            desktop: None,
            task: None,
        };
        if receiving && !form.exists {
            form.go(Operation::Receive, window, cx);
        } else if !receiving && form.exists {
            form.go(Operation::Status, window, cx);
        }
        form
    }

    fn go(&mut self, op: Operation, window: &mut Window, cx: &mut Context<Self>) {
        let allowed = if self.receiving {
            received_state(cx).is_some()
        } else {
            may_provision(cx)
        };
        // Each window only manages its own environment. Deleting works in both,
        // against the base that window was opened with.
        let scoped = match op {
            Operation::Receive => self.receiving,
            Operation::Delete => true,
            _ => !self.receiving,
        };
        if !allowed
            || !scoped
            || self.busy.is_some()
            || self.desktop.is_some()
            || (op == Operation::Delete) != self.confirm
            || (op == Operation::Send) != self.sending
        {
            return;
        }
        let actor = cx.global::<SignedInUser>().account_hash.clone();
        if actor != self.actor {
            self.error = Some("账号已切换，请关闭窗口后重试。");
            self.confirm = false;
            cx.notify();
            return;
        }
        let receiving = self.receiving;
        let local = self.exists;
        let email = self.email.read(cx).value().to_string();
        let password = if op == Operation::Open {
            self.password.read(cx).value().to_string()
        } else {
            String::new()
        };
        self.sending = false;
        self.password
            .update(cx, |s, cx| s.set_value("", window, cx));
        self.confirm = false;
        self.error = None;
        self.busy = Some(if op == Operation::Delete {
            progress("delete", receiving)
        } else {
            "正在验证账号并获取代理配置…"
        });
        let (tx, rx) = async_channel::unbounded();
        // This pipe can remain open for hours. Never occupy a GUI pool worker.
        if std::thread::Builder::new()
            .name("account-browser".into())
            .spawn(move || {
                if let Err(error) = worker(op, receiving, local, actor, email, password, &tx) {
                    let _ = tx.send_blocking(Event::Failed(error));
                }
            })
            .is_err()
        {
            self.busy = None;
            self.error = Some(UNAVAILABLE);
            cx.notify();
            return;
        }
        self.task = Some(cx.spawn_in(window, async move |this, cx| {
            while let Ok(event) = rx.recv().await {
                if this
                    .update_in(cx, |this, window, cx| {
                        match event {
                            Event::Lease(pipe) => this.lease = Some(pipe),
                            Event::Progress(message) => this.busy = Some(message),
                            Event::Delivery(state) => {
                                this.busy = None;
                                if this.receiving
                                    && state == "imported"
                                    && let Some(user) = cx.try_global::<SignedInUser>()
                                    && user.account_hash == this.actor
                                {
                                    user.delivery_pending
                                        .store(false, std::sync::atomic::Ordering::Relaxed);
                                }
                                if let Some(desktop) = &this.desktop {
                                    if state == "retryAck" {
                                        desktop.update(cx, |view, cx| {
                                            if let Some((_, title)) = &mut view.browser {
                                                title.push_str(" · 回执未送达，重新打开时重试");
                                            }
                                            cx.notify();
                                        });
                                    }
                                } else {
                                    this.lease = None;
                                    this.delivery = Some(state);
                                }
                            }
                            Event::Ready(config, title, confirm) => {
                                let desktop = cx.new(|cx| {
                                    let mut view = Desktop::new(cx);
                                    view.browser = Some((config, title));
                                    view.open(cx);
                                    view
                                });
                                desktop.read(cx).focus.clone().focus(window, cx);
                                if confirm && this.receiving {
                                    let mut notified = false;
                                    cx.observe(&desktop, move |this, view, cx| {
                                        if !notified
                                            && matches!(view.read(cx).phase, super::Phase::Live)
                                        {
                                            notified = true;
                                            if let Some(pipe) = this.lease.as_mut() {
                                                let _ = pipe.write_all(b"displayed\n");
                                            }
                                        }
                                    })
                                    .detach();
                                }
                                this.desktop = Some(desktop);
                                this.busy = None;
                            }
                            Event::Deleted | Event::Failed(_) => {
                                this.lease = None;
                                this.desktop = None;
                                this.busy = None;
                                this.exists = exists(this.receiving, &this.actor);
                                if let Event::Failed(reason) = event {
                                    this.error = Some(reason);
                                } else if this.receiving {
                                    window.remove_window();
                                    return;
                                } else {
                                    this.delivery = None;
                                    this.email.update(cx, |s, cx| s.set_value("", window, cx));
                                }
                                if !this.receiving {
                                    this.email.update(cx, |s, cx| s.focus(window, cx));
                                }
                            }
                        }
                        cx.notify();
                    })
                    .is_err()
                {
                    break;
                }
            }
        }));
        cx.notify();
    }
}

impl Render for Form {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let root = div()
            .size_full()
            .flex()
            .flex_col()
            .items_center()
            .justify_center()
            .text_size(z(13.))
            .font_family(crate::settings::get().ui_font_family.clone())
            .bg(c("background"))
            .text_color(c("foreground"));
        if let Some(desktop) = &self.desktop {
            return root.child(desktop.clone());
        }
        let field = |state: &Entity<InputState>, cx: &App| {
            let focused = state.focus_handle(cx).is_focused(window);
            div()
                .h(z(38.))
                .px(z(10.))
                .flex()
                .items_center()
                .rounded(z(7.))
                .border_1()
                .border_color(c(if focused { "ring" } else { "border" }))
                .child(div().flex_1().min_w_0().child(Input::new(state)))
        };
        let form = div().w(z(356.)).flex().flex_col().gap(z(14.));
        let title = |text| {
            div()
                .text_size(z(19.))
                .font_weight(FontWeight::SEMIBOLD)
                .child(text)
        };
        if let Some(stage) = self.busy {
            return root.child(
                form.child(title(if self.receiving {
                    "接收虚拟机"
                } else {
                    "开户虚拟机"
                }))
                .child(stage)
                .child(
                    div()
                        .h(z(4.))
                        .rounded_full()
                        .overflow_hidden()
                        .relative()
                        .bg(c("border"))
                        .child(
                            div()
                                .absolute()
                                .h_full()
                                .w(relative(0.3))
                                .rounded_full()
                                .bg(c("accent"))
                                .with_animation(
                                    "activity",
                                    Animation::new(Duration::from_millis(1500))
                                        .repeat()
                                        .with_max_fps(30.)
                                        .with_easing(bounce(ease_in_out)),
                                    |bar, t| bar.left(relative(0.7 * t)),
                                ),
                        ),
                ),
            );
        }
        let actions = div().flex().items_center().gap(z(8.)).justify_end();
        if self.receiving && !self.confirm {
            let pending = received_state(cx) == Some("local-pending");
            let action = if self.exists {
                "打开本机副本"
            } else {
                "重试"
            };
            return root.child(
                form.child(title("接收虚拟机"))
                    .child(
                        div()
                            .text_color(c(if self.error.is_some() { "blocked" } else { "muted" }))
                            .child(self.error.unwrap_or(if pending {
                                "有待处理的交付。打开本机副本会重试未完成的回执。如需接收新环境，请先备份文件并删除旧副本。"
                            } else if self.exists {
                                "已保存到本机。打开时使用当前账号的网络代理。"
                            } else {
                                "环境暂不可用。"
                            })),
                    )
                    .child(
                        actions
                            .when(self.exists, |a| {
                                a.child(button("删除本机副本", false).on_click(cx.listener(
                                    |this, _, _, cx| {
                                        this.confirm = true;
                                        cx.notify();
                                    },
                                )))
                            })
                            .child(button(action, true).on_click(
                                cx.listener(|this, _, w, cx| this.go(Operation::Receive, w, cx)),
                            )),
                    ),
            );
        }
        if self.sending {
            return root.child(form.child(title("交付基础环境"))
                .child("请确认接收邮箱。当前交付仅包含基础镜像和桌面安装包。浏览器登录状态、终端数据和个人文件不会上传，接收人需要自行登录。")
                .child(field(&self.email,cx))
                .child(actions.child(button("取消",false).on_click(cx.listener(|this,_,_,cx|{this.sending=false;cx.notify();})))
                  .child(button("加密并上传",true).on_click(cx.listener(|this,_,w,cx|this.go(Operation::Send,w,cx))))));
        }
        if self.confirm {
            let (heading, body) = if self.receiving {
                (
                    "删除已接收的虚拟机？",
                    "这会永久删除本机副本及其文件。已确认的交付无法再次下载，请先备份。开发虚拟机和工作区会保留。",
                )
            } else {
                (
                    "删除开户虚拟机？",
                    "这会永久删除开户机内的浏览记录、下载文件和虚拟磁盘。开发虚拟机与工作区会保留。",
                )
            };
            return root.child(
                form.child(title(heading)).child(body).child(
                    actions
                        .child(
                            button("取消", false).on_click(cx.listener(|this, _, _, cx| {
                                this.confirm = false;
                                cx.notify();
                            })),
                        )
                        .child(button("确认删除", true).on_click(
                            cx.listener(|this, _, w, cx| this.go(Operation::Delete, w, cx)),
                        )),
                ),
            );
        }
        root.child(
            form.child(title("开户虚拟机"))
                .child(
                    div().text_color(c("muted")).child(
                        "请登录获授权的多点账号。关闭窗口后自动关机，保留磁盘直到手动删除。",
                    ),
                )
                .child(field(&self.email, cx))
                .child(field(&self.password, cx))
                .when_some(self.error, |form, error| {
                    form.child(div().text_color(c("blocked")).child(error))
                })
                .when(self.exists, |form| {
                    let (message, send) = match self.delivery.as_deref() {
                        Some("imported") => ("对方已打开桌面，可以手动删除本机副本。", false),
                        Some("ready") => ("已上传，等待对方接收。", false),
                        Some("claimed") => ("对方正在导入，请保留本机副本。", false),
                        Some("verifying") => ("服务器正在校验上传结果，请稍后刷新状态。", false),
                        Some("revoked") => ("交付已撤销。", false),
                        Some("noLayer") => (failure("noLayer", false), false),
                        Some("expired") => ("交付已过期，可重新上传。", true),
                        Some("uploading") => ("上次上传未完成，可重试。", true),
                        _ => ("可向原账号交付基础镜像和桌面安装包。", true),
                    };
                    form.child(
                        div()
                            .border_t_1()
                            .border_color(c("border"))
                            .pt(z(12.))
                            .text_color(c("muted"))
                            .child(message),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(z(8.))
                            .child(button("刷新状态", false).on_click(
                                cx.listener(|this, _, w, cx| this.go(Operation::Status, w, cx)),
                            ))
                            .when(send, |a| {
                                a.child(button("交付基础环境", false).on_click(cx.listener(
                                    |this, _, w, cx| {
                                        this.password.update(cx, |s, cx| s.set_value("", w, cx));
                                        this.email.update(cx, |s, cx| s.focus(w, cx));
                                        this.sending = true;
                                        cx.notify();
                                    },
                                )))
                            }),
                    )
                })
                .child(
                    actions
                        .when(self.exists, |a| {
                            a.child(button("删除开户虚拟机", false).on_click(cx.listener(
                                |this, _, w, cx| {
                                    this.password.update(cx, |s, cx| s.set_value("", w, cx));
                                    this.confirm = true;
                                    cx.notify();
                                },
                            )))
                        })
                        .child(div().flex_1())
                        .child(button("登录并打开浏览器", true).on_click(
                            cx.listener(|this, _, w, cx| this.go(Operation::Open, w, cx)),
                        )),
                ),
        )
        .capture_key_down(cx.listener(|this, event: &KeyDownEvent, window, cx| {
            if event.keystroke.key == "tab" {
                let field = if this.email.focus_handle(cx).is_focused(window) {
                    &this.password
                } else {
                    &this.email
                };
                field.update(cx, |s, cx| s.focus(window, cx));
                cx.stop_propagation();
                window.prevent_default();
            }
        }))
    }
}
