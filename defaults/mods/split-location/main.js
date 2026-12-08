import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { closeOverlay, props, run, theme } from "herdr";

export default class SplitLocation extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.handle.focus();
    this.selected = props()?.sourceLocal ? "local" : "remote";
  }

  choose(location) {
    const p = props();
    closeOverlay(p.overlay);
    run("pane.split", { ...p.args, location });
  }

  row(location, label, icon, detail) {
    const t = theme();
    return h_flex().id(`split-location-${location}`).h(38).px(10).gap(8).rounded(7).items_center()
      .cursor_pointer().text_color(t.foreground)
      .when(this.selected === location, el => el.bg(t.hover))
      .hover(style => style.bg(t.hover))
      .on_click(() => this.choose(location))
      .child(svg(`mods/workspace-chrome/${icon}.svg`).size(15).flex_none().text_color(t.muted))
      .child(div().flex_none().child(label))
      .when(Boolean(detail), el => el.child(div().flex_1().truncate().text_size(12).text_color(t.muted).child(detail)));
  }

  render() {
    const p = props() ?? {};
    const t = theme();
    return v_flex().id("split-location").w_full().p(16).gap(4).text_size(13)
      .track_focus(this.handle)
      .on_key_down((event, cx) => {
        if (event.key === "escape") closeOverlay(p.overlay);
        else if (event.key === "enter") this.choose(this.selected);
        else if (event.key === "up" || event.key === "down") {
          this.selected = this.selected === "local" ? "remote" : "local";
          cx.notify();
        } else return;
        cx.stop_propagation();
      })
      .child(div().pb(5).text_size(15).font_semibold().text_color(t.foreground).child("分屏终端运行位置"))
      .when(p.ubuntu, el => el
        .child(this.row("remote", "虚拟机", "server", "在虚拟机的当前目录打开"))
        .child(this.row("local", "宿主机（Mac）", "monitor", "在 Mac 的当前目录打开")))
      .when(!p.ubuntu, el => el
        .child(this.row("local", "本机", "monitor"))
        .child(this.row("remote", "远程", "server", p.host)));
  }
}
