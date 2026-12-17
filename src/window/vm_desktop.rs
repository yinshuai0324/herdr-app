//! A separate Mac window holds only the viewer. Closing it disconnects
//! the SSH display without logging out of the guest desktop.
mod clipboard;
pub(super) mod provisioning;
mod rfb;
use super::c;
use gpui::prelude::FluentBuilder as _;
use gpui::*;
use std::{
    cell::Cell,
    ops::Range,
    rc::Rc,
    sync::Arc,
    time::{Duration, Instant},
};

pub(super) fn show(parent: &Window, cx: &mut App) -> anyhow::Result<()> {
    if let Some(viewer) = cx
        .windows()
        .into_iter()
        .find_map(|w| w.downcast::<Desktop>())
    {
        viewer.update(cx, |view, window, cx| {
            if matches!(view.phase, Phase::Failed(_)) {
                view.open(cx);
            }
            window.activate_window();
            view.focus.focus(window, cx);
        })?;
        return Ok(());
    }
    let display_id = parent.display(cx).map(|display| display.id());
    let bounds = Bounds::centered(display_id, size(px(1120.), px(740.)), cx);
    cx.open_window(
        WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(bounds)),
            display_id,
            window_min_size: Some(size(px(520.), px(360.))),
            titlebar: Some(TitlebarOptions {
                title: Some("虚拟机桌面 · 多点终端".into()),
                ..Default::default()
            }),
            ..Default::default()
        },
        |window, cx| {
            let view = cx.new(|cx| {
                let mut desktop = Desktop::new(cx);
                desktop.open(cx);
                desktop
            });
            view.read(cx).focus.clone().focus(window, cx);
            view
        },
    )?;
    cx.activate(true);
    Ok(())
}

enum Phase {
    Connecting(Instant),
    Live,
    Failed(String),
}

pub(super) struct Desktop {
    browser: Option<(String, String)>,
    focus: FocusHandle,
    phase: Phase,
    connection: Option<rfb::Session>,
    clipboard: clipboard::State,
    job: Option<Task<()>>,
    ticker: Option<Task<()>>,
    image: Option<Arc<RenderImage>>,
    bounds: Rc<Cell<Bounds<Pixels>>>,
    dimensions: (u16, u16),
    buttons: u8,
    scroll: f32,
    marked: String,
    cursor: Point<Pixels>,
}

impl Focusable for Desktop {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

impl Desktop {
    fn new(cx: &mut Context<Self>) -> Self {
        let view = Self {
            browser: None,
            focus: cx.focus_handle(),
            phase: Phase::Connecting(Instant::now()),
            connection: None,
            clipboard: clipboard::State::default(),
            job: None,
            ticker: None,
            image: None,
            bounds: Rc::default(),
            dimensions: (0, 0),
            buttons: 0,
            scroll: 0.,
            marked: String::new(),
            cursor: Point::default(),
        };
        cx.on_release(|this, cx| {
            if let Some(image) = this.image.take() {
                cx.drop_image(image, None);
            }
        })
        .detach();
        view
    }

    fn open(&mut self, cx: &mut Context<Self>) {
        self.connection = None;
        self.clipboard = clipboard::State::default();
        self.buttons = 0;
        self.marked.clear();
        self.phase = Phase::Connecting(Instant::now());
        if let Some(old) = self.image.take() {
            cx.drop_image(old, None);
        }
        cx.notify();
        // One timer per operation, regardless of how often GPUI redraws.
        self.ticker = Some(cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(Duration::from_secs(1)).await;
                if this
                    .update(cx, |view, cx| {
                        let Phase::Connecting(since) = view.phase else {
                            return false;
                        };
                        if since.elapsed().as_secs() > 45 && view.connection.is_some() {
                            view.job = None;
                            view.failed("连接显示器超时。".into(), cx);
                            return false;
                        }
                        cx.notify();
                        true
                    })
                    .ok()
                    != Some(true)
                {
                    break;
                }
            }
        }));
        let browser_config = self.browser.as_ref().map(|(config, _)| config.clone());
        self.job = Some(cx.spawn(async move |this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move {
                    match browser_config {
                        Some(path) => Ok(serde_json::json!({"sshConfig": path})),
                        None => crate::lan_workspace::vm_desktop("open"),
                    }
                })
                .await;
            let reply = match result {
                Ok(reply) => reply,
                Err(error) => {
                    let _ = this.update(cx, |view, cx| view.failed(error, cx));
                    return;
                }
            };
            let config = reply["sshConfig"].as_str().unwrap_or_default().to_owned();
            let transport = cx
                .background_executor()
                .spawn(async move { rfb::Session::connect(&config) })
                .await;
            let Ok((session, rx)) = transport else {
                let _ = this.update(cx, |view, cx| {
                    view.failed("无法连接虚拟机显示器。".into(), cx)
                });
                return;
            };
            if this
                .update(cx, |view, _| view.connection = Some(session))
                .is_err()
            {
                return;
            }
            while let Ok(frame) = rx.recv().await {
                if this
                    .update(cx, |view, cx| {
                        view.dimensions = (frame.width, frame.height);
                        let pixels = image::RgbaImage::from_raw(
                            frame.width.into(),
                            frame.height.into(),
                            frame.bgra,
                        )
                        .unwrap();
                        let image =
                            Arc::new(RenderImage::new(smallvec::smallvec![image::Frame::new(
                                pixels
                            )]));
                        if let Some(old) = view.image.replace(image) {
                            cx.drop_image(old, None);
                        }
                        view.phase = Phase::Live;
                        cx.notify();
                    })
                    .is_err()
                {
                    return;
                }
            }
            let _ = this.update(cx, |view, cx| {
                view.failed("桌面会话已结束或连接已断开。".into(), cx)
            });
        }));
    }

    fn failed(&mut self, message: String, cx: &mut Context<Self>) {
        self.connection = None;
        self.clipboard = clipboard::State::default();
        if let Some(image) = self.image.take() {
            cx.drop_image(image, None);
        }
        self.phase = Phase::Failed(message);
        cx.notify();
    }

    fn send(&self, bytes: Vec<u8>) {
        if let Some(stream) = &self.connection {
            stream.send(bytes);
        }
    }

    fn pointer(&mut self, pos: Point<Pixels>, buttons: u8) {
        self.cursor = pos;
        if let Some((x, y)) = coordinates(self.bounds.get(), self.dimensions, pos) {
            self.send(rfb::pointer(buttons, x, y));
        }
    }

    fn key(&mut self, ev: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        if self.connection.is_none() || !self.marked.is_empty() {
            return;
        }
        let k = &ev.keystroke;
        let m = k.modifiers;
        if m.platform && !m.alt && !m.control && matches!(k.key.as_str(), "c" | "v") {
            if !ev.is_held {
                self.transfer(k.key == "c", m.shift, window, cx);
            }
            cx.stop_propagation();
            return;
        }
        if m.platform && !matches!(k.key.as_str(), "a" | "c" | "v" | "x" | "z" | "f") {
            return;
        }
        let sym = match k.key.as_str() {
            "enter" => 0xff0d,
            "escape" => 0xff1b,
            "tab" => 0xff09,
            "backspace" => 0xff08,
            "delete" => 0xffff,
            "left" => 0xff51,
            "right" => 0xff53,
            "up" => 0xff52,
            "down" => 0xff54,
            "home" => 0xff50,
            "end" => 0xff57,
            "pageup" => 0xff55,
            "pagedown" => 0xff56,
            s if (m.control || m.platform) && s.len() == 1 => s.as_bytes()[0] as u32,
            _ => return, // ordinary text and composed characters use EntityInputHandler
        };
        let mut mods = vec![];
        if m.control || m.platform {
            mods.push(0xffe3);
        }
        if m.alt {
            mods.push(0xffe9);
        }
        if m.shift {
            mods.push(0xffe1);
        }
        let mut data = Vec::new();
        rfb::stroke(&mut data, sym, &mods);
        self.send(data);
        cx.stop_propagation();
    }

    fn screen(&self, window: &Window, cx: &mut Context<Self>) -> impl IntoElement {
        let focus = self.focus.clone();
        let keys = focus.is_focused(window);
        let view = cx.entity();
        let bounds = self.bounds.clone();
        let mut surface =
            div()
                .relative()
                .flex_1()
                .min_h_0()
                .w_full()
                .overflow_hidden()
                .id("vm-desktop-screen")
                .when_some(self.image.clone(), |d, img_data| {
                    d.child(
                        img(img_data)
                            .absolute()
                            .top_0()
                            .left_0()
                            .size_full()
                            .object_fit(ObjectFit::Contain),
                    )
                })
                .child(
                    canvas(
                        move |b, _, _| bounds.set(b),
                        move |b, _, w, cx| {
                            if keys {
                                w.handle_input(&focus, ElementInputHandler::new(b, view), cx);
                            }
                        },
                    )
                    .absolute()
                    .top_0()
                    .left_0()
                    .size_full(),
                )
                .on_mouse_move(cx.listener(|this, e: &MouseMoveEvent, _, _| {
                    this.pointer(e.position, this.buttons)
                }))
                .on_scroll(cx.listener(|this, e: &ScrollEvent, _, cx| {
                    this.scroll += f32::from(e.delta.pixel_delta(px(24.)).y) / 24.;
                    let steps = this.scroll.trunc().clamp(-8., 8.) as i32;
                    this.scroll = this.scroll.fract();
                    for _ in 0..steps.unsigned_abs() {
                        this.pointer(e.position, if steps > 0 { 8 } else { 16 });
                        this.pointer(e.position, this.buttons);
                    }
                    cx.stop_propagation();
                }));
        for (button, mask) in [
            (MouseButton::Left, 1),
            (MouseButton::Middle, 2),
            (MouseButton::Right, 4),
        ] {
            surface = surface
                .on_mouse_down(
                    button,
                    cx.listener(move |this, e: &MouseDownEvent, w, cx| {
                        this.focus.focus(w, cx);
                        this.buttons |= mask;
                        this.pointer(e.position, this.buttons);
                    }),
                )
                .on_mouse_up(
                    button,
                    cx.listener(move |this, e: &MouseUpEvent, _, _| {
                        this.buttons &= !mask;
                        this.pointer(e.position, this.buttons);
                    }),
                )
                .on_mouse_up_out(
                    button,
                    cx.listener(move |this, e: &MouseUpEvent, _, _| {
                        if this.buttons & mask != 0 {
                            this.buttons &= !mask;
                            this.pointer(e.position, this.buttons);
                        }
                    }),
                );
        }
        surface
    }
}

fn coordinates(b: Bounds<Pixels>, (w, h): (u16, u16), pos: Point<Pixels>) -> Option<(u16, u16)> {
    if w == 0 || h == 0 {
        return None;
    }
    let scale =
        (f32::from(b.size.width) / f32::from(w)).min(f32::from(b.size.height) / f32::from(h));
    if scale <= 0. {
        return None;
    }
    let axis = |delta: Pixels, len: Pixels, count: u16| {
        let pad = (f32::from(len) - f32::from(count) * scale) / 2.;
        ((f32::from(delta) - pad) / scale).clamp(0., f32::from(count - 1)) as u16
    };
    Some((
        axis(pos.x - b.origin.x, b.size.width, w),
        axis(pos.y - b.origin.y, b.size.height, h),
    ))
}

fn button(text: &'static str, primary: bool) -> Stateful<Div> {
    div()
        .id(text)
        .h(px(29.))
        .px(px(11.))
        .flex()
        .items_center()
        .rounded(px(7.))
        .text_size(px(13.))
        .cursor_pointer()
        .border_1()
        .border_color(c("border"))
        .bg(c(if primary { "foreground" } else { "raised" }))
        .text_color(c(if primary { "background" } else { "foreground" }))
        .hover(|s| s.opacity(0.8))
        .child(text)
}

impl Render for Desktop {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let root = div()
            .size_full()
            .flex()
            .flex_col()
            .items_center()
            .justify_center()
            .bg(c("background"))
            .text_color(c("foreground"))
            .gap(px(12.))
            .text_size(px(13.))
            .track_focus(&self.focus)
            .on_action(cx.listener(
                |this, action: &herdr_shell::action::ShellAction, window, cx| match action.id() {
                    "terminal.copy" => this.transfer(true, false, window, cx),
                    "terminal.paste" => this.transfer(false, false, window, cx),
                    _ => cx.propagate(),
                },
            ))
            .on_key_down(cx.listener(Self::key));
        match &self.phase {
            Phase::Live => root
                .gap_0()
                .child(
                    div()
                        .flex_none()
                        .h(px(36.))
                        .w_full()
                        .px(px(10.))
                        .flex()
                        .items_center()
                        .gap(px(8.))
                        .border_b_1()
                        .border_color(c("border"))
                        .text_color(c("muted"))
                        .child(self.browser.as_ref().map(|(_, title)| title.clone()).unwrap_or_else(|| "Ubuntu · Xfce".into()))
                        .child(div().flex_1().min_w_0().truncate().child(
                            if !self.marked.is_empty() {
                                self.marked.clone()
                            } else {
                                self.clipboard.notice.to_owned()
                            },
                        ))
                        // Match the Mac close button. Dropping this viewer closes
                        // its SSH channels without stopping the guest user service.
                        .child(
                            button(if self.browser.is_some() { "关闭虚拟机" } else { "断开连接" }, false)
                                .debug_selector(|| "desktop-disconnect".into())
                                .on_click(|_, window, _| window.remove_window()),
                        ),
                )
                .child(self.screen(window, cx)),
            Phase::Connecting(since) => root.child(format!(
                "正在连接虚拟机桌面 · {} 秒",
                since.elapsed().as_secs()
            )),
            Phase::Failed(error) => root
                .child(div().text_color(c("blocked")).child(error.clone()))
                .child(
                    button(if self.browser.is_some() { "关闭虚拟机" } else { "重新连接" }, true)
                        .on_click(cx.listener(|this, _, window, cx| {
                            if this.browser.is_some() { window.remove_window(); } else { this.open(cx); }
                        })),
                ),
        }
    }
}

impl EntityInputHandler for Desktop {
    fn text_for_range(
        &mut self,
        range: Range<usize>,
        actual: &mut Option<Range<usize>>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<String> {
        let data: Vec<_> = self.marked.encode_utf16().collect();
        let r = range.start.min(data.len())..range.end.min(data.len());
        *actual = Some(r.clone());
        Some(String::from_utf16_lossy(&data[r]))
    }
    fn selected_text_range(
        &mut self,
        _: bool,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<UTF16Selection> {
        let n = self.marked.encode_utf16().count();
        Some(UTF16Selection {
            range: n..n,
            reversed: false,
        })
    }
    fn marked_text_range(&self, _: &mut Window, _: &mut Context<Self>) -> Option<Range<usize>> {
        (!self.marked.is_empty()).then(|| 0..self.marked.encode_utf16().count())
    }
    fn unmark_text(&mut self, _: &mut Window, cx: &mut Context<Self>) {
        self.marked.clear();
        cx.notify();
    }
    fn replace_text_in_range(
        &mut self,
        _: Option<Range<usize>>,
        text: &str,
        _: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.marked.clear();
        self.send(rfb::text(text));
        cx.notify();
    }
    fn replace_and_mark_text_in_range(
        &mut self,
        _: Option<Range<usize>>,
        text: &str,
        _: Option<Range<usize>>,
        _: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.marked = text.to_owned();
        cx.notify();
    }
    fn bounds_for_range(
        &mut self,
        _: Range<usize>,
        _: Bounds<Pixels>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<Bounds<Pixels>> {
        Some(Bounds::new(self.cursor, size(px(1.), px(18.))))
    }
    fn character_index_for_point(
        &mut self,
        _: Point<Pixels>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<usize> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::coordinates;
    use gpui::{Bounds, point, px, size};

    #[gpui::test]
    fn disconnect_only_closes_the_viewer(cx: &mut gpui::TestAppContext) {
        let parent = cx.add_empty_window();
        let (viewer, context) = parent.cx.add_window_view(|_, cx| {
            let mut view = super::Desktop::new(cx);
            view.phase = super::Phase::Live;
            view
        });
        assert_eq!(context.windows().len(), 2);
        context.update(|w, cx| w.draw(cx).clear(cx));
        let button = context.debug_bounds("desktop-disconnect").unwrap();
        context.simulate_click(button.center(), gpui::Modifiers::default());
        parent.run_until_parked();
        assert_eq!(parent.windows().len(), 1);
        assert!(viewer.read_with(parent, |v, _| v.job.is_none()));
    }

    #[gpui::test]
    #[ignore]
    fn isolated_gpui_view(cx: &mut gpui::TestAppContext) {
        cx.executor().allow_parking();
        let config = std::env::var("VM_DESKTOP_TEST_CONFIG").unwrap();
        assert!(config.starts_with("/private/tmp/") && config.ends_with("/ubuntu/ssh.config"));
        assert!(crate::mods::app_dir().starts_with("/private/tmp"));
        let parent = cx.add_empty_window();
        for _ in 0..2 {
            parent.update(|window, app| super::show(window, app).unwrap());
            parent.run_until_parked();
            assert_eq!(parent.windows().len(), 2, "reuse one separate window");
        }
        let handle = parent
            .windows()
            .into_iter()
            .find_map(|h| h.downcast::<super::Desktop>())
            .unwrap();
        let view = handle.root(&mut parent.cx).unwrap();
        let context = &mut gpui::VisualTestContext::from_window(*handle, &parent.cx);
        for _ in 0..80 {
            context.run_until_parked();
            if view.read_with(context, |v, _| matches!(v.phase, super::Phase::Live)) {
                break;
            }
            if let Some(err) = view.read_with(context, |v, _| match &v.phase {
                super::Phase::Failed(err) => Some(err.clone()),
                _ => None,
            }) {
                panic!("{err}");
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        context.update(|w, cx| {
            w.draw(cx).clear(cx);
        });
        assert_eq!(view.read_with(context, |v, _| v.dimensions), (1360, 850));
        assert!(context.update(|w, _| !w.displayed_images().is_empty()));
        let center = view.read_with(context, |v, _| v.bounds.get().center());
        assert!(context.update(|w, _| w.viewport_size().height > center.y));
        // Only when a dedicated xev window is waiting on the scratch display.
        if std::env::var_os("VM_DESKTOP_QA_INPUT").is_some() {
            assert!(
                center.x > px(10.) && center.y > px(10.),
                "bad frame: {center:?}"
            );
            context.simulate_mouse_move(center, None, gpui::Modifiers::default());
            context.simulate_click(center, gpui::Modifiers::default());
            assert_eq!(view.read_with(context, |v, _| v.cursor), center);
            context.update(|w, cx| {
                w.draw(cx).clear(cx);
            });
            context.run_until_parked();
            context.simulate_input("abc中文");
            context.simulate_keystrokes("backspace");
            std::thread::sleep(std::time::Duration::from_millis(300));
        }
        context.update(|w, _| w.remove_window());
        parent.run_until_parked();
        assert_eq!(parent.windows().len(), 1);
    }

    #[test]
    fn pointer_matches_centered_image() {
        let b = Bounds::new(point(px(10.), px(20.)), size(px(800.), px(600.)));
        assert_eq!(
            coordinates(b, (1360, 850), point(px(410.), px(320.))),
            Some((680, 425))
        );
        assert_eq!(
            coordinates(b, (1360, 850), point(px(10.), px(60.))),
            Some((0, 0))
        );
        assert_eq!(
            coordinates(b, (1360, 850), point(px(810.), px(610.))),
            Some((1359, 849))
        );
        assert_eq!(coordinates(b, (0, 0), point(px(0.), px(0.))), None);
    }
}
