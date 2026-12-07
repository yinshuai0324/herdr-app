import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { appHome, closeOverlay, exec, pickFolder, props, readTextFile, run, theme } from "herdr";

function cancelButton() {
  const t = theme();
  return h_flex().id("cancel").h(32).px(12).rounded(8).items_center().border_1()
    .border_color(t.input).bg(t.raised)
    .text_color(t.foreground).cursor_pointer()
    .hover(s => s.opacity(0.85)).on_click(() => closeOverlay(props().overlay)).child("取消");
}

function workspaceOption(id, icon, title, detail, action) {
  const t = theme();
  return h_flex().id(id).w_full().px(12).py(10).gap(12).items_center()
    .rounded(8).border_1().border_color(t.border).cursor_pointer()
    .hover(s => s.bg(t.hover)).on_click(action)
    .child(h_flex().size(32).flex_none().rounded(7).bg(t.raised).items_center().justify_center()
      .child(svg(`mods/workspace-chrome/${icon}.svg`).size(17)))
    .child(v_flex().flex_1().min_w(0).gap(3)
      .child(div().font_semibold().text_size(14).child(title))
      .child(div().text_color(t.muted).text_size(12).child(detail)))
    .child(svg("mods/workspace-chrome/chevron-right.svg").size(14).flex_none().text_color(t.muted));
}

export default class Ubuntu extends View {
  init(_props, cx) {
    this.busy = false;
    this.message = "";
    this.error = "";
  }

  async call(action, ...args) {
    const profile = appHome();
    const config = JSON.parse(await readTextFile(profile + "/mods/lan-workspace/runtime.json"));
    const res = await exec(config.node, [config.ubuntu, profile, action, ...args], { timeout: 600000 });
    if (res.code !== 0) throw Error(res.stderr.trim() || "Ubuntu 操作失败。");
    return res.stdout.trim();
  }

  work(cx, message, fn) {
    if (this.busy) return;
    this.busy = true;
    this.message = message;
    this.error = "";
    cx.notify();
    cx.spawn(async cx => {
      try { await fn(cx); }
      catch (e) { this.error = e.message || "操作失败，请重试。"; }
      finally { this.busy = false; cx.notify(); }
    });
  }

  shell(folder = "") {
    closeOverlay(props().overlay);
    run("space.new", { machine: "vm:ubuntu", folder, name: folder.split("/").pop() });
  }

  project(cx) {
    this.work(cx, "正在准备项目目录…", async cx => {
      const folder = await pickFolder({ prompt: "选择项目文件夹" });
      if (!folder) return;
      const result = JSON.parse(await this.call("mount", folder));
      if (!result.folder || result.restart) throw Error("请更新多点终端后再挂载项目文件夹。");
      this.shell(result.folder);
    });
  }

  render() {
    const t = theme();
    return v_flex().w_full().p(20).gap(16).text_color(t.foreground).text_size(13)
      .child(div().font_semibold().text_size(17).child("新建工作区"))
      .when(!this.busy, el => el.child(v_flex().gap(8)
        .child(workspaceOption("shell", "terminal", "本地终端", "在本地虚拟环境的主目录中打开", () => this.shell()))
        .child(workspaceOption("project", "folder", "选择项目文件夹", "将 Mac 文件夹挂载到虚拟环境中", (_e, cx) => this.project(cx)))))
      .when(this.busy, el => el.child(div().text_color(t.muted).child(this.message)))
      .when(Boolean(this.error), el => el.child(div().text_color(t.blocked).child(this.error)))
      .when(!this.busy, el => el.child(h_flex().justify_end()
        .child(cancelButton())));
  }
}
