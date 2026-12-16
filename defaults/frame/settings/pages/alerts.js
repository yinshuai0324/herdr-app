import { div } from "gpui-kit";
import { v_flex } from "gpui-base";
import { MONO } from "../ui.js";
import { playSound, run, window } from "herdr";

export const alertsPage = {
  alerts(t) {
    const sounds = this.person.sounds ?? {};
    const on = sounds.enabled !== false;
    const file = (f) => (f ? div().font_family(MONO).child(f.split(/[\\/]/).pop()) : "默认提示音");
    return v_flex().w_full().gap(26)
      .child(this.group(t, "声音", [
        this.row(
          t,
          "播放提示音",
          "代理需要你处理，或在后台完成任务时播放提示音。",
          this.toggle(t, "st-sounds", on, (_e, cx) => this.change((p) => (p.sounds = { ...(p.sounds ?? {}), enabled: !on }), cx, "sounds")),
          "sounds",
        ),
        this.row(t, "代理需要处理", file(sounds.blocked), this.button(t, "st-play-blocked", "播放", () => playSound("blocked"))),
        this.row(t, "代理完成任务", file(sounds.done), this.button(t, "st-play-done", "播放", () => playSound("done"))),
      ], "可在 settings.json 中将 sounds.done 和 sounds.blocked 设为自定义 MP3 文件路径。"))
      .child(this.group(t, "通知", [
        this.row(
          t,
          "通知方式",
          "选择多点终端和代理提醒的显示位置。",
          this.segmented(t, "st-notifications", [
            ["in_app", "应用内"], ["system", "系统"],
          ], this.person.notifications ?? "in_app", (value, cx) => this.change((p) => {
            if (value === "in_app") delete p.notifications;
            else p.notifications = value;
          }, cx, "notifications")),
          "notifications",
        ),
        this.row(
          t,
          "发送测试通知",
          window()?.platform === "macos"
            ? "首次使用时，macOS 可能会请求通知权限。"
            : "查看应用外的通知效果。",
          this.button(t, "st-test-notification", "发送", () => run("app.test_notification")),
        ),
      ]));
  },
};
