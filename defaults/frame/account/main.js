import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { closeOverlay, props, run, setShared, theme } from "herdr";

export default class AccountMenu extends View {
  init(_props, cx) {
    this.focus = cx.focus_handle();
    this.focus.focus();
    this.cursor = null;
  }

  choose(p, index) {
    const avatar = p.avatars[index];
    if (avatar) setShared(p.preference, avatar.id);
    closeOverlay(p.overlay);
    if (!avatar) run("app.logout");
  }

  render() {
    const p = props(), t = theme();
    if (!p?.avatars?.length) return div();
    const avatars = p.avatars;
    const logout = avatars.length;
    return v_flex().id("account-menu").w_full().p(6).gap(4).track_focus(this.focus)
      .on_key_down((e, cx) => {
        if (e.key === "escape") closeOverlay(p.overlay);
        else if (e.key === "enter" && this.cursor !== null) this.choose(p, this.cursor);
        else if (["left", "right", "up", "down", "tab"].includes(e.key)) {
          const backward = e.key === "left" || e.key === "up" || (e.key === "tab" && e.shift);
          const count = logout + 1;
          this.cursor = this.cursor === null ? (backward ? logout : 0) : (this.cursor + (backward ? -1 : 1) + count) % count;
          cx.notify();
        } else return;
        cx.stop_propagation();
      })
      .when(Boolean(p.displayName), el => el.child(div().px(6).pt(4).truncate().text_size(13).font_semibold().text_color(t.foreground).child(p.displayName)))
      .child(h_flex().px(4).py(4).gap(6).items_center().children(avatars.map((a, i) =>
        div().id("avatar-" + a.id).size(36).flex_none().flex().items_center().justify_center()
          .rounded(18).border(2).border_color(this.cursor === i || a.id === p.selected ? t.accent : t.surface)
          .bg(a.color).cursor_pointer().tooltip(a.label).hover(s => s.border_color(t.accent))
          .on_click(() => this.choose(p, i)).child(div().text_size(21).child(a.glyph)))))
      .child(div().w_full().h(1).bg(t.border))
      .child(h_flex().id("account-logout").h(30).px(8).rounded(6).items_center().cursor_pointer()
        .when(this.cursor === logout, el => el.bg(t.hover)).hover(s => s.bg(t.hover))
        .on_click(() => this.choose(p, logout)).child(div().text_size(13).text_color(t.foreground).child("退出登录")));
  }
}
