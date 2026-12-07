use super::*;
use crate::company_account::SignedInUser;
use serde::Serialize;

#[derive(Serialize)]
struct Avatar {
    id: &'static str,
    glyph: &'static str,
    label: &'static str,
    color: &'static str,
}

const AVATARS: [Avatar; 4] = [
    Avatar { id: "panda", glyph: "🐼", label: "熊猫", color: "#e2e9ec" },
    Avatar { id: "fox", glyph: "🦊", label: "狐狸", color: "#ffe2ce" },
    Avatar { id: "cat", glyph: "🐱", label: "小猫", color: "#ffedbd" },
    Avatar { id: "penguin", glyph: "🐧", label: "企鹅", color: "#d7e9fa" },
];

pub(super) fn is_tab_bar(n: &Node) -> bool {
    n.window_drag && matches!(n.content(), Some(Content::Mod { name, .. }) if matches!(name.as_str(), "tabs" | "sheet-tabs" | "terminals-bar"))
}

impl AppWindow {
    pub(super) fn account_button(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let user = cx.try_global::<SignedInUser>()?;
        let key = format!("duodian.avatar.{}", user.username);
        let name = user.display_name.clone();
        let stored = mods::shared(&key);
        let avatar = AVATARS.iter().find(|a| stored.as_ref().and_then(Value::as_str) == Some(a.id)).unwrap_or(&AVATARS[0]);
        let z = settings::z;
        let icon = div().size(z(24.)).flex_none().rounded_full().bg(c(avatar.color))
            .flex().items_center().justify_center().text_size(z(16.)).child(avatar.glyph);
        let button = div().id("account-menu-button").flex().items_center().h(z(30.)).gap(z(6.)).px(z(5.))
            .rounded(z(6.)).cursor_pointer().hover(|s| s.bg(c("hover")))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .child(icon)
            .when_some(name.clone(), |button, name| button.child(
                div().max_w(z(112.)).truncate().text_size(z(13.)).text_color(c("foreground")).child(name)))
            .on_click(cx.listener(move |this, event: &ClickEvent, window, cx| {
                let right = window.viewport_size().width - z(8.);
                let button_bar = this.chrome.visible_blocks().into_iter().find(|n| is_tab_bar(n))
                    .and_then(|n| this.bounds.borrow().get(&n.id).copied());
                let x = button_bar.map_or(right, |b| b.right() - z(8.)) - z(200.);
                let y = button_bar.map_or(event.position().y.max(z(34.)), |b| b.bottom());
                this.open_overlay(mods::new_overlay_id(), json!({
                    "mod":"frame-account", "kind":"popup", "width":200,
                    "at":{"x":f32::from(x),"y":f32::from(y)},
                    "props":{"displayName":name,"preference":key,"avatars":AVATARS,"selected":avatar.id}
                }), window, cx);
                cx.stop_propagation();
            }));
        Some(button.into_any_element())
    }
}
