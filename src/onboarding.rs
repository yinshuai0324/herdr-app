//! Only an authenticated, configured Ubuntu environment opens the workbench.
use crate::company_account::{self, Network, SignedInUser};
use crate::settings::{self, color as c};
use crate::settings::z;
use gpui::prelude::FluentBuilder as _;
use gpui::*;
use gpui_base::input::{Input, InputEvent, InputState};
use std::sync::Arc;

#[derive(Clone, Copy, PartialEq)]
enum Step { Environment, CheckSession, Login, Config, Prepare(Phase), Offline, Forget }

#[derive(Clone, Copy, PartialEq, PartialOrd)]
enum Phase { Select, Boot, Proxy }

impl Phase {
    fn label(self, active: bool) -> &'static str {
        match (self, active) {
            (Self::Select, true) => "正在选择",
            (Self::Select, false) => "选择环境",
            (Self::Boot, true) => "正在启动",
            (Self::Boot, false) => "启动虚拟机",
            (Self::Proxy, true) => "正在配置",
            (Self::Proxy, false) => "配置代理",
        }
    }
}

pub(crate) struct Startup {
    drag_from: Option<Point<Pixels>>,
    bootstrap_failed: bool,
    step: Step,
    busy: bool,
    progress: EnvironmentProgress,
    proxy_started: Option<std::time::Instant>,
    proxy_detail: &'static str,
    error: Option<String>,
    network: Option<Arc<Network>>,
    email: Entity<InputState>,
    password: Entity<InputState>,
}

#[derive(Default, PartialEq, serde::Deserialize)]
struct EnvironmentProgress {
    text: String,
    fraction: Option<f32>,
    #[serde(default)]
    downloading: bool,
}

impl EnvironmentProgress {
    fn bar(&self) -> Div {
        let fill = div().absolute().left_0().top_0().h_full().rounded_full().bg(c("accent"));
        let fill = match self.fraction {
            Some(fraction) => fill.with_spring("image-download",
                SpringAnimation::new(SpringConfig::new(256., 32., 1.)).to(fraction.clamp(0., 1.)).with_epsilon(0.0005),
                |bar, progress| bar.w(relative(progress.clamp(0., 1.))),
            ).into_any_element(),
            None => fill.w(relative(0.3)).with_animation("image-check",
                Animation::new(std::time::Duration::from_millis(1600)).repeat().with_max_fps(30.)
                    .with_easing(bounce(ease_in_out)),
                |bar, progress| bar.left(relative(0.7 * progress)),
            ).into_any_element(),
        };
        div().w_full().h(z(5.)).relative().rounded_full().overflow_hidden().bg(c("border")).child(fill)
    }
}

pub fn open(startup_error: Option<String>, cx: &mut App) {
    crate::show_in_main_window(None, cx, |window, cx| {
        crate::window::prepare_startup_look(window, cx);
        window.on_window_should_close(cx, |window, cx| {
            crate::place::save(window, cx);
            cx.quit();
            true
        });
        let mut startup = Startup::new(window, cx);
        cx.observe_window_appearance(window, |_, window, cx| {
            crate::window::prepare_startup_look(window, cx);
            cx.notify();
        }).detach();
        if let Some(error) = startup_error {
            startup.bootstrap_failed = true;
            startup.error = Some(error);
        } else {
            startup.advance(window, cx);
        }
        startup
    });
}

enum Next { Login, Fetch, Configure(Network), Prepare(Phase), Reopen, Ready, Offline(String) }

// Provisioning errors can include a failed firewall install. Only offer offline
// access once provisioning succeeded and the remaining check is proxy reachability.
fn prepare_proxy(
    assigned: Option<std::net::IpAddr>,
    configure: impl FnOnce() -> Result<(), String>,
    verify: impl FnOnce(std::net::IpAddr) -> Result<(), String>,
) -> Result<Next, String> {
    configure()?;
    let result = assigned.ok_or_else(|| "当前账号未分配代理 IP，请联系管理员。".to_owned()).and_then(verify);
    Ok(match result {
        Ok(()) => Next::Ready,
        Err(reason) => Next::Offline(reason),
    })
}

impl Startup {
    fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let email = cx.new(|cx| InputState::new(window, cx).placeholder("请输入邮箱"));
        let password = cx.new(|cx| InputState::new(window, cx).placeholder("请输入密码").masked(true));
        cx.subscribe_in(&email, window, |this, _, event, window, cx| {
            if matches!(event, InputEvent::PressEnter { .. }) && this.step == Step::Login {
                this.password.update(cx, |s, cx| s.focus(window, cx));
            }
        }).detach();
        cx.subscribe_in(&password, window, |this, _, event, window, cx| {
            if matches!(event, InputEvent::PressEnter { .. }) && this.step == Step::Login {
                this.advance(window, cx);
            }
        }).detach();
        Self { drag_from: None, bootstrap_failed: false, step: Step::Environment, busy: false, progress: EnvironmentProgress::default(),
            proxy_started: None, proxy_detail: crate::lan_workspace::WAIT_FOR_PROXY, error: None, network: None, email, password }
    }

    fn show_login(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.step = Step::Login;
        self.network = None;
        self.password.update(cx, |s, cx| s.set_value("", window, cx));
        self.email.update(cx, |s, cx| s.focus(window, cx));
    }

    fn open_workbench(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(network) = self.network.take() else { return };
        network.watch_claude_token(cx);
        cx.set_global(SignedInUser {
            account_hash: network.account_hash(), delivery_pending: network.delivery_pending.clone(),
            can_provision: network.can_provision(),
            username: network.username.clone(), display_name: network.display_name.clone(), expected_ip: network.expected_ip,
        });
        crate::start_workbench(Some(window), cx);
    }

    fn advance(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.busy { return }
        if self.bootstrap_failed {
            crate::update::relaunch();
            cx.quit();
            return;
        }
        if self.error.is_some() && matches!(self.step, Step::Prepare(_)) {
            // A retry must fetch current authorization and proxy settings.
            self.network = None;
            self.step = Step::Config;
        }
        self.busy = true;
        self.error = None;
        cx.notify();
        let step = self.step;
        let credentials = (step == Step::Login).then(|| (
            self.email.read(cx).value().to_string(), self.password.read(cx).value().to_string()
        ));
        if step == Step::Login {
            for field in [&self.email, &self.password] {
                field.update(cx, |s, cx| s.set_disabled(true, cx));
            }
        }
        let network = self.network.clone();
        let proxy_progress = (step == Step::Prepare(Phase::Proxy)).then(|| {
            let started = std::time::Instant::now();
            self.proxy_started = Some(started);
            self.proxy_detail = crate::lan_workspace::WAIT_FOR_PROXY;
            let (tx, rx) = std::sync::mpsc::channel();
            cx.spawn_in(window, async move |this, cx| {
                loop {
                    cx.background_executor().timer(std::time::Duration::from_secs(1)).await;
                    let current = this.update(cx, |this, cx| {
                        if !this.busy || this.step != Step::Prepare(Phase::Proxy) || this.proxy_started != Some(started) { return false }
                        if let Some(detail) = rx.try_iter().last() { this.proxy_detail = detail }
                        cx.notify();
                        true
                    });
                    if !matches!(current, Ok(true)) { break }
                }
            }).detach();
            tx
        });
        if step == Step::Environment {
            self.progress = EnvironmentProgress::default();
            let file = crate::mods::app_dir().join("ubuntu/progress.json");
            let since = std::time::SystemTime::now();
            cx.spawn_in(window, async move |this, cx| {
                loop {
                    cx.background_executor().timer(std::time::Duration::from_millis(750)).await;
                    let current = this.update(cx, |this, cx| {
                        if !this.busy || this.step != Step::Environment { return false }
                        if std::fs::metadata(&file).and_then(|m| m.modified()).is_ok_and(|mtime| mtime >= since)
                            && let Some(progress) = std::fs::read(&file).ok()
                                .and_then(|raw| serde_json::from_slice::<EnvironmentProgress>(&raw).ok())
                            && this.progress != progress {
                            this.progress = progress;
                            cx.notify();
                        }
                        true
                    });
                    if !matches!(current, Ok(true)) { break }
                }
            }).detach();
        }
        cx.spawn_in(window, async move |this, cx| {
            let result = cx.background_executor().spawn(async move {
                // An authentication error returns to the form. Transport and VM errors retry their own step.
                let account_error = |e: company_account::Error| (
                    matches!(e, company_account::Error::Expired | company_account::Error::Disabled),
                    e.message().to_owned()
                );
                match step {
                    Step::Environment => crate::lan_workspace::ubuntu_setup("download", None)
                        .map(|()| Next::Fetch).map_err(|e| (false, e)),
                    Step::Login => {
                        let (email, password) = credentials.expect("login fields");
                        company_account::login(&email, &password).map(|()| Next::Fetch).map_err(account_error)
                    }
                    Step::CheckSession | Step::Config => company_account::configuration()
                        .map(|config| config.map_or(Next::Login, Next::Configure)).map_err(account_error),
                    Step::Offline => crate::lan_workspace::ubuntu_setup("disconnect-proxy", None)
                        .map(|()| Next::Ready).map_err(|_| (false, "无法确认虚拟机已断网，请重试。".to_owned())),
                    Step::Forget => company_account::logout().map(|()| Next::Login).map_err(account_error),
                    Step::Prepare(phase) => {
                        let network = network.ok_or((true, "请重新登录。".to_owned()))?;
                        match phase {
                            Phase::Select => company_account::select_profile(&network)
                                .map(|selected| if selected { Next::Prepare(Phase::Boot) } else { Next::Reopen })
                                .map_err(|e| (false, e)),
                            Phase::Boot => crate::lan_workspace::boot_for_account(&network.username, &network.guest_username)
                                .map(|()| Next::Prepare(Phase::Proxy)).map_err(|e| (false, e)),
                            Phase::Proxy => {
                                let progress = proxy_progress.expect("proxy phase");
                                prepare_proxy(network.expected_ip,
                                    || company_account::configure_login(&network, progress.clone()),
                                    |ip| {
                                        let _ = progress.send("正在验证代理出口 IP");
                                        crate::lan_workspace::wait_for_proxy(ip)
                                    },
                                ).map_err(|e| (false, e))
                            }
                        }
                    }
                }
            }).await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.busy = false;
                if step == Step::Login {
                    for field in [&this.email, &this.password] {
                        field.update(cx, |s, cx| s.set_disabled(false, cx));
                    }
                }
                match result {
                    Ok(Next::Login) => this.show_login(window, cx),
                    Ok(Next::Fetch) => {
                        if step == Step::Login { this.password.update(cx, |s, cx| s.set_value("", window, cx)); }
                        this.step = if step == Step::Environment { Step::CheckSession } else { Step::Config };
                        this.advance(window, cx);
                    }
                    Ok(Next::Configure(network)) => {
                        this.network = Some(Arc::new(network));
                        this.step = Step::Prepare(Phase::Select);
                        this.advance(window, cx);
                    }
                    Ok(Next::Prepare(phase)) => {
                        this.step = Step::Prepare(phase);
                        this.advance(window, cx);
                    }
                    Ok(Next::Reopen) => {
                        if let Err(message) = crate::account_profile::reopen() {
                            this.step = Step::Config;
                            this.error = Some(message);
                        } else {
                            cx.quit();
                            return;
                        }
                    }
                    Ok(Next::Offline(reason)) => {
                        this.step = Step::Offline;
                        this.error = Some(reason);
                    }
                    Ok(Next::Ready) => {
                        this.open_workbench(window, cx);
                        return;
                    }
                    Err((login, msg)) => {
                        if login {
                            this.show_login(window, cx);
                        }
                        this.error = Some(msg);
                    }
                }
                cx.notify();
            });
        }).detach();
    }
}

impl Startup {
    fn field(&self, label: &'static str, state: &Entity<InputState>, window: &Window, cx: &App) -> Div {
        let focused = state.focus_handle(cx).is_focused(window);
        div().flex().flex_col().gap(z(6.))
            .child(div().text_size(px(settings::ui_font_size())).text_color(c("muted")).child(label))
            .child(div().h(z(38.)).w_full().px(z(10.)).flex().items_center()
                .rounded(z(7.)).border_1().border_color(c(if focused { "ring" } else { "border" }))
                .bg(c("background")).child(div().flex_1().min_w(px(0.)).child(Input::new(state))))
    }

    fn preparation(&self, current: Phase, cx: &mut Context<Self>) -> Div {
        let mut steps = div().w_full().max_w(z(260.)).flex().gap(z(8.));
        for phase in [Phase::Select, Phase::Boot, Phase::Proxy] {
            let active = current == phase;
            let color = if active && self.error.is_some() { "blocked" }
                else if phase <= current { "accent" } else { "border" };
            let bar = div().w_full().h(z(3.)).rounded_full().bg(c(color));
            let bar = if active && self.busy {
                bar.with_animation("prepare-progress", Animation::new(std::time::Duration::from_millis(1500))
                    .repeat().with_max_fps(24.).with_easing(pulsating_between(0.48, 1.)), |bar, opacity| bar.opacity(opacity))
                    .into_any_element()
            } else { bar.into_any_element() };
            steps = steps.child(div().flex_1().min_w(px(0.)).flex().flex_col().items_center().gap(z(8.))
                .child(bar)
                .child(div().text_size(px(settings::ui_font_size()) - z(1.))
                    .text_color(c(if active { "foreground" } else { "muted" }))
                    .when(active, |label| label.font_weight(FontWeight::SEMIBOLD))
                    .child(phase.label(active && self.busy))));
        }

        div().w_full().max_w(z(360.)).flex().flex_col().items_center().text_center()
            .child(img(crate::mods::mods_dir().join("workspace-chrome/duodian-logo-large.png")).size(z(48.)))
            .child(div().mt(z(14.)).text_size(px(settings::ui_font_size()) + z(7.))
                .font_weight(FontWeight::SEMIBOLD).child("准备虚拟环境"))
            .when_some(self.network.as_ref().and_then(|account| account.display_name.as_deref()), |form, name|
                form.child(div().mt(z(5.)).w_full().truncate().text_color(c("muted")).child(format!("{name} 的工作区"))))
            .child(steps.mt(z(24.)))
            .when(current == Phase::Proxy && self.busy, |form| form
                .when_some(self.proxy_started, |form, started| form.child(div().mt(z(12.)).text_color(c("muted"))
                    .child(format!("{} · 已用时 {} 秒", self.proxy_detail, started.elapsed().as_secs())))))
            .when_some(self.error.as_ref(), |form, message| form
                .child(div().mt(z(16.)).text_color(c("blocked")).child(message.clone()))
                .child(self.actions(cx).mt(z(12.))))
    }

    fn actions(&self, cx: &mut Context<Self>) -> Div {
        let action = |id, title: &'static str, primary| div().id(id).h(z(32.)).px(z(12.))
            .flex().items_center().justify_center().rounded(z(7.)).border_1()
            .border_color(c(if primary { "solid" } else { "border" }))
            .bg(c(if primary { "solid" } else { "raised" }))
            .text_color(c(if primary { "solid_foreground" } else { "foreground" }))
            .cursor_pointer().hover(|s| s.opacity(0.85)).child(title);
        div().flex().items_center().gap(z(8.)).justify_end()
            .when(!self.busy && matches!(self.step, Step::CheckSession | Step::Config | Step::Prepare(_) | Step::Offline), |row| row
                .child(action("login-again", "切换账号", false).on_click(cx.listener(|this, _, w, cx| {
                    this.step = Step::Forget;
                    this.advance(w, cx);
                }))))
            .when(self.step == Step::Offline && !self.busy, |row| row
                .child(action("open-offline", "离线进入", false).on_click(cx.listener(|this, _, w, cx| {
                    if this.step == Step::Offline && !this.busy { this.advance(w, cx); }
                }))))
            .when(!self.busy || self.step == Step::Login, |row| {
                let title = match (self.step, self.busy, self.bootstrap_failed) {
                    (_, _, true) => "重新启动",
                    (Step::Login, true, _) => "正在登录…",
                    (Step::Login, false, _) => "登录",
                    _ => "重试",
                };
                row.child(action("continue", title, true)
                    .when(self.step == Step::Login, |b| b.w_full())
                    .when(self.busy, |b| b.opacity(0.55))
                    .when(!self.busy, |b| b.on_click(cx.listener(|this, _, w, cx| {
                        if this.step == Step::Offline {
                            this.network = None;
                            this.step = Step::Config;
                        }
                        this.advance(w, cx);
                    }))))
            })
    }
}

impl Render for Startup {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let header = z(44.).max(px(32.));
        let lights = cfg!(target_os = "macos") && !window.is_fullscreen();
        if lights { window.set_traffic_light_position(point(px(12.), (header - px(12.)) * 0.5)); }
        let brand = |asset: &str, size: f32| div().flex().items_center().gap(z(8.))
            .child(img(crate::mods::mods_dir().join("workspace-chrome").join(asset)).size(z(size)))
            .child(div().font_weight(FontWeight::SEMIBOLD).child(crate::PRODUCT_NAME));
        let loading = self.busy && (matches!(self.step, Step::CheckSession | Step::Config | Step::Offline)
            || self.step == Step::Environment && !self.progress.downloading && self.progress.fraction.is_none());
        let form = if loading {
            let spinner = svg().data(include_bytes!("../defaults/mods/workspace-chrome/spinner.svg"))
                .size(z(32.)).text_color(c("accent"))
                .with_animation("startup-spinner", Animation::new(std::time::Duration::from_millis(900))
                    .repeat().with_max_fps(30.), |icon, turn| {
                        icon.with_transformation(Transformation::rotate(radians(turn * std::f32::consts::TAU)))
                    });
            div().mb(header).child(div().id("startup-loading").role(Role::ProgressIndicator)
                .aria_label("正在加载").child(spinner))
        } else if self.step == Step::Offline {
            self.preparation(Phase::Proxy, cx)
        } else if let Step::Prepare(phase) = self.step {
            self.preparation(phase, cx)
        } else {
            let (title, status) = match self.step {
                Step::Environment if self.busy => (None, self.progress.text.clone()),
                Step::Environment => (Some("无法准备本地环境"), String::new()),
                Step::CheckSession => (Some("无法确认登录状态"), String::new()),
                Step::Login => (None, String::new()),
                Step::Config => (Some("工作区配置"), String::new()),
                Step::Forget => (Some("切换账号"), "正在清除本机登录凭据…".into()),
                Step::Prepare(_) | Step::Offline => (None, String::new()),
            };
            // Balance the extra space below the logo so the login fields stay centered.
            let brand_spacing = z(44.);
            div().w_full().max_w(z(408.)).flex().flex_col().gap(z(14.))
                .when(self.step == Step::Login, |form| form.max_w(z(240.)).mb(brand_spacing).child(
                    brand("duodian-logo-large.png", 48.).mb(brand_spacing)
                        .w_full().justify_center().gap(z(12.))
                        .text_size(px(settings::ui_font_size()) + z(13.))))
                .when_some(title, |form, title| form.child(div().text_size(px(settings::ui_font_size()) + z(7.))
                    .font_weight(FontWeight::SEMIBOLD).child(title)))
                .when(self.step == Step::Login, |form| form.child(self.field("邮箱", &self.email, window, cx))
                    .child(self.field("密码", &self.password, window, cx)))
                .when(self.busy && self.step == Step::Environment, |form| form.child(self.progress.bar()))
                .when(self.busy && !status.is_empty(), |form| form.child(div().text_color(c("muted")).child(status)))
                .when_some(self.error.clone(), |form, msg| form.child(div().text_color(c("blocked")).child(msg)))
                .child(self.actions(cx))
        };
        let content = div().id("startup-content").flex_1().min_h(px(0.)).overflow_y_scroll()
            .child(div().min_h_full().w_full().p(z(24.)).flex().flex_col().items_center().justify_center().child(form));
        div().size_full().flex().flex_col().bg(c("background")).text_color(c("foreground"))
            .text_size(px(settings::ui_font_size())).font_family(settings::get().ui_font_family.clone())
            .capture_key_down(cx.listener(|this, event: &KeyDownEvent, window, cx| {
                if this.step == Step::Login && !this.busy && event.keystroke.key == "tab" {
                    let in_email = this.email.focus_handle(cx).is_focused(window);
                    let target = if in_email { &this.password } else { &this.email };
                    target.update(cx, |s, cx| s.focus(window, cx));
                    cx.stop_propagation();
                    window.prevent_default();
                }
            }))
            .on_mouse_move(cx.listener(|this, ev: &MouseMoveEvent, window, _| {
                let Some(from) = this.drag_from else { return };
                if ev.pressed_button != Some(MouseButton::Left) {
                    this.drag_from = None;
                } else if (ev.position.x - from.x).abs() > px(3.) || (ev.position.y - from.y).abs() > px(3.) {
                    this.drag_from = None;
                    window.start_window_move();
                }
            }))
            .child(div().h(header).w_full().flex_none().flex().items_center()
                .pl(if lights { px(92.) } else { z(14.) })
                .on_mouse_down(MouseButton::Left, cx.listener(|this, ev: &MouseDownEvent, window, _| {
                    this.drag_from = (ev.click_count == 1).then_some(ev.position);
                    if ev.click_count == 2 { window.titlebar_double_click(); }
                }))
                .when(!loading && !matches!(self.step, Step::Login | Step::Prepare(_) | Step::Offline), |bar| bar.child(brand("duodian-logo.png", 26.))))
            .child(content)
    }
}

#[cfg(test)]
mod tests {
    use super::{Next, Startup, Step, prepare_proxy};

    #[test]
    fn auto_restore_requires_provisioning_and_the_assigned_exit_ip() {
        let ip = "203.0.113.8".parse().unwrap();
        let configured = std::cell::Cell::new(false);
        let ready = prepare_proxy(Some(ip), || { configured.set(true); Ok(()) }, |assigned| {
            assert!(configured.get());
            assert_eq!(assigned, ip);
            Ok(())
        });
        assert!(matches!(ready, Ok(Next::Ready)));
        let offline = prepare_proxy(Some(ip), || Ok(()), |_| Err("timeout".into()));
        assert!(matches!(offline, Ok(Next::Offline(reason)) if reason == "timeout"));
        assert!(matches!(prepare_proxy(None, || Ok(()), |_| unreachable!()), Ok(Next::Offline(_))));
        let failed = prepare_proxy(Some(ip), || Err("firewall".into()), |_| unreachable!());
        assert!(matches!(failed, Err(reason) if reason == "firewall"));
    }

    #[gpui::test]
    fn empty_credentials_keep_the_login_form(cx: &mut gpui::TestAppContext) {
        cx.update(gpui_base::init);
        let (view, window) = cx.add_window_view(|window, cx| {
            let mut startup = Startup::new(window, cx);
            startup.show_login(window, cx);
            startup.advance(window, cx);
            startup
        });
        window.run_until_parked();
        window.update(|_, cx| {
            let state = view.read(cx);
            assert!(state.step == Step::Login && !state.busy);
            assert!(state.network.is_none() && state.error.is_some());
        });
    }
    #[gpui::test]
    fn switching_startup_content_preserves_the_native_window(cx: &mut gpui::TestAppContext) {
        cx.update(gpui_base::init);
        let (_startup, screen) = cx.add_window_view(|window, cx| Startup::new(window, cx));
        screen.update(|window, cx| {
            let before = window.window_handle().window_id();
            let bounds = window.bounds();
            let (_, requests) = async_channel::unbounded();
            crate::setup::open(crate::setup::Need::Install, requests, Some(window), cx);
            assert_eq!(cx.windows().len(), 1);
            assert_eq!(window.window_handle().window_id(), before);
            assert_eq!(window.bounds(), bounds);
            assert!(window.root::<crate::setup::Setup>().flatten().is_some());
        });
    }

}
