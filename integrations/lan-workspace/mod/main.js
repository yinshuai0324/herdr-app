import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { closeOverlay, machines, openOverlay, props, run, shared, theme } from "herdr";

export default class WorkspaceHostPicker extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.handle.focus();
    this.at = 0;
  }

  close() { closeOverlay(props().overlay); }

  targets() {
    return [
      ...(shared("duodian.ubuntu") ? [{ machine: "vm:ubuntu", title: "本地虚拟环境" }] : []),
      { machine: "", title: "本机" },
      ...machines().filter(machine => machine.name && machine.layout === "ready")
        .map(machine => ({ machine: machine.name, title: machine.name })),
    ];
  }

  select(target) {
    this.close();
    if (target.machine === "vm:ubuntu") openOverlay({ mod: "ubuntu", kind: "dialog", width: 460 });
    else run("space.new", { machine: target.machine });
  }

  key(event, cx) {
    if (event.key === "escape") this.close();
    else {
      const targets = this.targets();
      this.at = Math.min(this.at, targets.length - 1);
      if (event.key === "enter") this.select(targets[this.at]);
      else if (event.key === "up") this.at = (this.at + targets.length - 1) % targets.length;
      else if (event.key === "down") this.at = (this.at + 1) % targets.length;
      else return;
      cx.notify();
    }
    cx.stop_propagation();
  }

  picker(t) {
    return v_flex().min_h(0).gap(8)
      .child(div().text_size(16).font_semibold().child("新建工作区"))
      .child(div().text_size(12).text_color(t.muted).child("选择终端运行的主机"))
      .child(v_flex().id("lan-targets").max_h(350).min_h(0).gap(2).overflow_y_scroll()
        .children(this.targets().map((target, index) => h_flex().id("lan-target-" + (target.machine ?? "add"))
          .px(10).py(7).gap(8).items_center().rounded(7)
          .when(index === this.at, el => el.bg(t.hover))
          .cursor_pointer().hover(s => s.bg(t.hover)).on_click(() => this.select(target))
          .child(div().flex_1().truncate().text_size(13).child(target.title)))));
  }

  render() {
    const t = theme();
    return v_flex().w_full().min_h(0).p(18).gap(12).text_color(t.foreground)
      .track_focus(this.handle).on_key_down((event, cx) => this.key(event, cx))
      .child(this.picker(t));
  }
}
