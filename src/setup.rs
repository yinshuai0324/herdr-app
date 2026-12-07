//! The frame's core screens, shown instead of the main window until a core
//! that can serve this app runs:
//! - none found (core_bin.rs): install it for me (the core's own installer),
//!   or point at one;
//! - too old (or missing a method the app calls): update it (`hc update`,
//!   terminals kept);
//! - a newer generation than this app speaks: update the app.
//! Then the main window opens.

use crate::hc::{Core, Mismatch};
use crate::mods::Request;
use crate::settings::{self, color as c};
use gpui::prelude::FluentBuilder as _;
use gpui::*;
use std::path::PathBuf;
use std::sync::Arc;

const ICON: &[u8] = include_bytes!("../defaults/mods/workspace-chrome/duodian-logo-large.png");
const APP_RELEASES: &str = "https://github.com/yinshuai0324/herdr-app/releases/latest";
const CORE_PLACE: &str = if cfg!(windows) { r"%LOCALAPPDATA%\Programs\herdr-core" } else { "~/.local/bin" };

/// What's missing before the main window can open.
pub enum Need {
    Install,
    Connect(String),
    Fix(Mismatch),
}

impl Need {
    pub fn connection(error: anyhow::Error) -> Self {
        match error.downcast_ref::<crate::hc::ConnectError>() {
            Some(error) => Self::Connect(error.to_string()),
            None => Self::Install,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::Need;

    #[test]
    fn unreadable_core_connections_offer_installation_instead_of_retry() {
        let error = anyhow::anyhow!("bad hello reply from core: EOF");
        assert!(matches!(Need::connection(error), Need::Install));
    }

    #[test]
    fn structured_core_errors_keep_the_recovery_hint_and_retry() {
        let message = "the core pipe cannot be accessed\n\ntry again without elevation";
        let error = anyhow::Error::new(crate::hc::ConnectError(message.into())).context("connecting");
        assert!(matches!(Need::connection(error), Need::Connect(text) if text == message));
    }
}

enum State {
    Ready,
    Busy(&'static str),
    Failed { message: &'static str, detail: String },
}

pub struct Setup {
    need: Need,
    state: State,
    requests: Option<async_channel::Receiver<Request>>,
    icon: Arc<Image>,
    show_details: bool,
}

pub fn open(need: Need, requests: async_channel::Receiver<Request>, window: Option<&mut Window>, cx: &mut App) {
    let icon = Arc::new(Image::from_bytes(ImageFormat::Png, ICON.to_vec()));
    crate::show_in_main_window(window, cx, |_, _| Setup { need, state: State::Ready, requests: Some(requests), icon, show_details: false });
}

impl Setup {
    /// All discovery, version probes and connection handshakes run off the UI thread.
    fn start(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.run("正在连接终端服务…", "无法连接到终端服务，请重试。", || Ok((None, None)), window, cx);
    }

    /// Runs `work` and reconnects off the UI thread, then applies the result once.
    fn run(&mut self, label: &'static str, failure: &'static str, work: impl FnOnce() -> Result<(Option<PathBuf>, Option<String>), String> + Send + 'static, window: &mut Window, cx: &mut Context<Self>) {
        if matches!(self.state, State::Busy(_)) { return; }
        self.show_details = false;
        self.state = State::Busy(label);
        cx.notify();
        cx.spawn_in(window, async move |this, cx| {
            let result = cx.background_executor().spawn(async move {
                work().map(|(bin, warning)| (connect(bin), warning))
            }).await;
            let _ = this.update_in(cx, |this, window, cx| {
                match result {
                    Ok((Ok(core), warning)) => {
                        let Some(requests) = this.requests.take() else { return; };
                        crate::show_main(core, requests, Some(window), cx);
                        if let Some(error) = warning {
                            crate::mods::request(Request::OpenOverlay {
                                id: crate::mods::new_overlay_id(),
                                spec: serde_json::json!({
                                    "kind": "toast",
                                    "notification": {
                                        "title": "无法保存所选终端服务",
                                        "body": format!("本次启动使用所选服务。 {error}"),
                                        "level": "warning",
                                    }
                                }),
                            });
                        }
                        return;
                    }
                    Ok((Err(need), warning)) => {
                        this.need = need;
                        this.state = warning.map_or(State::Ready, |detail| State::Failed { message: "无法保存所选服务。", detail });
                    }
                    Err(error) => this.state = State::Failed { message: failure, detail: error },
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn install(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.run("正在安装终端服务…", "安装失败，请检查网络连接后重试。", || crate::core_bin::install().map(|bin| (Some(bin), None)), window, cx);
    }

    fn update(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.run("正在更新终端服务…", "更新终端服务失败，请查看详情后重试。", || crate::core_bin::update().map(|_| (None, None)), window, cx);
    }

    fn choose(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if matches!(self.state, State::Busy(_)) { return; }
        self.state = State::Busy("正在选择终端服务…");
        cx.notify();
        let paths = cx.prompt_for_paths(PathPromptOptions { files: true, directories: false, multiple: false, prompt: Some("选择终端服务程序（hc）".into()) });
        cx.spawn_in(window, async move |this, cx| {
            let paths = paths.await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.state = State::Ready;
                cx.notify();
                let Ok(Ok(Some(paths))) = paths else { return; };
                let Some(bin) = paths.into_iter().next() else { return; };
                this.run("正在检查终端服务…", "无法使用所选服务程序。", move || choose_core(bin).map(|(bin, warning)| (Some(bin), warning)), window, cx);
            });
        })
        .detach();
    }

    fn use_windows(&mut self, cx: &mut Context<Self>) {
        if let Err(e) = settings::clear_wsl() {
            self.state = State::Failed { message: "无法保存设置。", detail: e.to_string() };
            cx.notify();
            return;
        }
        if !crate::update::relaunch() {
            self.state = State::Failed { message: "请重新打开多点终端以切换到 Windows。", detail: String::new() };
            cx.notify();
            return;
        }
        cx.quit();
    }

    /// Heading and description for the current setup step.
    fn words(&self) -> (&'static str, String) {
        match &self.need {
            Need::Install => (
                "安装终端服务",
                "终端服务负责运行终端和代理，关闭窗口后也能保留会话。".into(),
            ),
            Need::Connect(_) => (
                "无法连接到终端服务",
                "请检查本机的终端服务，然后重试。".into(),
            ),
            Need::Fix(Mismatch::TooOld { have, need }) => (
                "更新终端服务",
                format!("当前版本为 {have}，需要 {need} 或更高版本。更新期间，已有会话会继续运行。"),
            ),
            Need::Fix(Mismatch::Missing(_)) => (
                "更新终端服务",
                "当前版本缺少运行工作区所需的功能。更新期间，已有会话会继续运行。".into(),
            ),
            Need::Fix(Mismatch::Newer { .. }) => (
                "更新多点终端",
                "本机的终端服务版本较新。请下载新版多点终端，再接回已有会话。".into(),
            ),
        }
    }
}

/// Blocking setup work, shared by retry, install, update and file selection.
fn connect(bin: Option<PathBuf>) -> Result<Arc<Core>, Need> {
    if let Some(bin) = bin {
        crate::core_bin::use_core(bin);
    } else if crate::wsl::active().is_some() {
        let configured = settings::load_connection_choices().ok().and_then(|p| p.core);
        let bin = crate::core_bin::find(configured.as_deref())
            .map_err(Need::Connect)?.ok_or(Need::Install)?;
        crate::core_bin::use_core(bin);
    }
    let core = Core::connect().map_err(Need::connection)?;
    crate::hc::check(&core.hello).map_err(Need::Fix)?;
    Ok(core)
}

fn choose_core(bin: PathBuf) -> Result<(PathBuf, Option<String>), String> {
    let bin = PathBuf::from(crate::wsl::linux_path_if_active(&bin)?);
    let version = if crate::wsl::active().is_some() {
        crate::wsl::version(&bin)?
    } else {
        crate::core_bin::version(&bin)
    };
    if version.is_none() {
        return Err(format!("{} 无法用作终端服务，请选择有效的 hc 可执行文件", bin.display()));
    }
    let warning = settings::remember_core(&bin.to_string_lossy()).err().map(|e| format!("保存设置失败：{e}"));
    Ok((bin, warning))
}

fn button(id: &'static str, label: &'static str, primary: bool) -> Stateful<Div> {
    div()
        .id(id)
        .h(px(38.0))
        .px(px(18.0))
        .flex()
        .items_center()
        .rounded(px(9.0))
        .cursor_pointer()
        .text_size(px(14.0))
        .font_weight(FontWeight::SEMIBOLD)
        .when(primary, |d| d.bg(c("accent")).text_color(c("accent_foreground")).hover(|s| s.opacity(0.9)))
        .when(!primary, |d| d.border_1().border_color(c("border")).text_color(c("foreground")).hover(|s| s.bg(c("raised"))))
        .child(label)
}

impl Render for Setup {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let busy = matches!(self.state, State::Busy(_));
        let (title, body) = self.words();
        let actions = match &self.need {
            Need::Install => div()
                .flex().flex_wrap()
                .gap(px(10.0))
                .child(button("install", "立即安装", true).when(!busy, |d| d.on_click(cx.listener(|this, _, w, cx| this.install(w, cx)))))
                .child(button("choose", "选择已安装的服务…", false).when(!busy, |d| d.on_click(cx.listener(|this, _, w, cx| this.choose(w, cx))))),
            Need::Connect(_) => div().child(button("retry", "重试", true).on_click(cx.listener(|this, _, w, cx| this.start(w, cx)))),
            Need::Fix(Mismatch::Newer { .. }) => div()
                .flex().flex_wrap()
                .gap(px(10.0))
                .child(button("releases", "下载新版", true).on_click(|_, _, cx| cx.open_url(APP_RELEASES)))
                .child(button("quit", "退出", false).on_click(cx.listener(|_, _, _, cx| cx.quit()))),
            Need::Fix(_) => div()
                .flex().flex_wrap()
                .gap(px(10.0))
                .child(button("update", "更新终端服务", true).when(!busy, |d| d.on_click(cx.listener(|this, _, w, cx| this.update(w, cx))))),
        };
        let actions = actions.when(crate::wsl::active().is_some(), |d| d.child(
            button("use-windows", "切换到 Windows", false).when(!busy, |d| d.on_click(cx.listener(|this, _, _, cx| this.use_windows(cx))))));
        let detail = match (&self.state, &self.need) {
            (State::Failed { detail, .. }, _) => Some(detail.clone()),
            (State::Ready, Need::Connect(error)) => Some(error.clone()),
            (State::Ready, Need::Fix(Mismatch::Missing(methods))) => Some(format!("缺少的接口：{}", methods.join("、"))),
            (State::Ready, Need::Fix(Mismatch::Newer { generation })) => Some(format!("终端服务协议版本：{generation}")),
            _ => None,
        };
        div()
            .size_full()
            .flex()
            .items_center()
            .justify_center()
            .bg(c("background"))
            .text_color(c("foreground"))
            .font_family(settings::get().ui_font_family.clone())
            .child(
                div()
                    .w_full().max_w(px(568.0)).px(px(24.0))
                    .flex()
                    .flex_col()
                    .gap(px(18.0))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(14.0))
                            .child(img(self.icon.clone()).w(px(48.0)).h(px(48.0)))
                            .child(div().text_size(px(22.0)).font_weight(FontWeight::SEMIBOLD).child(crate::PRODUCT_NAME)),
                    )
                    .child(div().flex().flex_col().gap(px(6.0))
                        .child(div().text_size(px(17.0)).font_weight(FontWeight::SEMIBOLD).child(title))
                        .child(div().text_size(px(14.0)).line_height(px(21.0)).text_color(c("muted")).child(body)))
                    .child(actions)
                    .when(matches!(self.need, Need::Install), |view| view.child(
                        div().text_size(px(12.5)).text_color(c("dim")).child(format!("默认安装位置为 {}", if crate::wsl::active().is_some() { "~/.local/bin" } else { CORE_PLACE }))))
                    .child(match &self.state {
                        State::Ready => div(),
                        State::Busy(what) => div().text_size(px(13.0)).text_color(c("accent")).child(*what),
                        State::Failed { message, .. } => div().text_size(px(13.0)).text_color(c("blocked")).child(*message),
                    })
                    .when_some(detail.filter(|s| !s.is_empty()), |view, detail| {
                        view.child(div().flex().flex_col().items_start().gap(px(6.0))
                            .child(div().id("setup-details").cursor_pointer().text_size(px(13.0)).text_color(c("muted"))
                                .child(if self.show_details { "收起详情" } else { "查看详情" })
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.show_details = !this.show_details;
                                    cx.notify();
                                })))
                            .when(self.show_details, |details| details.child(
                                div().id("setup-detail-text").w_full().max_h(px(100.0)).overflow_y_scroll()
                                    .text_size(px(12.5)).line_height(px(19.0)).text_color(c("muted")).child(detail))))
                    }),
            )
    }
}
