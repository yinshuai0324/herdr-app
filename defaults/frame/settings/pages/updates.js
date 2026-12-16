import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { run, updates, props, closeOverlay } from "herdr";

export const updatesPage = {
  stopUpdateCheck() {
    this.updateCheck?.cancel();
    this.updateCheck = null;
    this.asked = null;
  },

  followUpdateCheck(cx) {
    this.updateCheck = cx.timer.after(300, (cx) => {
      if (updates().checking) this.asked = Date.now();
      if (Date.now() - this.asked < 3000) this.followUpdateCheck(cx);
      else this.stopUpdateCheck();
      cx.notify();
    });
  },

  updates(t) {
    const u = updates();
    const coreChecks = u.core_checks ?? u.checks;
    const at = (secs) => {
      const d = new Date(secs * 1000);
      return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    };
    const a = u.app, c = u.core, mode = u.mode ?? "auto";
    const progress = a.progress;
    const transferring = a.downloading || Boolean(progress);
    const checks = u.checks && !u.off_because;
    const checking = u.checking || (this.asked && Date.now() - this.asked < 3000);
    const result = transferring ? null : checking ? "正在查询最新版本…"
      : u.check_failed || u.error ? "检查更新失败，请重试。"
      : u.checked ? ((a.available || a.ready || c.ready ? "" : "已是最新版本。") + `上次检查：${at(u.checked)}`)
      : mode === "off" ? "已关闭自动检查。" : "尚未检查更新。";
    const primary = (id, label, action) => this.primaryButton(t, id, label, action);
    const ready = !u.off_because && a.updates && a.ready;
    const staged = ready && (mode === "auto" ? `${ready} 已就绪。退出或重启时将安装更新。` : `${ready} 已就绪，重启后安装。`);
    let detail, download;
    if (u.off_because) {
      detail = "环境变量 HERDR_APP_NO_UPDATE 已禁用应用更新。";
    } else if (!a.updates) {
      detail = "这是源码构建版。可通过 Git 同步源码后重新构建。";
    } else if (progress?.phase === "verifying") {
      detail = `正在校验并准备 ${progress.version}…`;
    } else if (transferring) {
      detail = `正在下载 ${progress?.version ?? a.available ?? "更新包"}${progress?.downloadedMiB ? ` · 已下载 ${progress.downloadedMiB} MiB` : "…"}`;
    } else if (a.error || a.available) {
      detail = a.error ? `更新失败：${a.error}` : `发现新版本 ${a.available}。`;
      if (a.available) download = primary("st-app-download", a.error ? "重试" : "下载", () => run("app.download_update"));
    }
    const core = !coreChecks || u.off_because
      ? [a.channel === "duodian" ? "终端运行时可独立更新。" : "此版本未启用运行时更新检查。", null]
      : c.managed ? [`由 ${c.managed} 管理。${c.ready ? `有新版本 ${c.ready}。` : ""}`, null]
      : c.updating ? ["正在更新，终端保持运行。", null]
      : c.error ? [`更新失败：${c.error}`, primary("st-core-retry", "重试", () => run("app.update_core"))]
      : c.ready ? [`${c.ready} 可更新，更新期间终端保持运行。`, primary("st-core-update", "更新 herdr-core", () => run("app.update_core"))]
      : [null, null];
    const descriptions = {
      auto: "每小时检查更新，下载完成后在退出或重启时安装。",
      notify: "每小时检查更新，由你决定何时下载和重启。",
      off: "仅在点击「立即检查」时查询新版本。",
    };
    return v_flex().w_full().gap(26)
      .when(checks, el => el.child(this.group(t, "更新方式", [
        this.row(t, "应用更新", descriptions[mode], this.segmented(t, "st-updates",
          [["auto", "自动更新"], ["notify", "仅通知"], ["off", "关闭"]], mode, (value, cx) => this.change(p => {
            if (value === "auto") delete p.updates;
            else p.updates = value;
          }, cx, "updates")), "updates"),
        this.row(t, "检查更新", result, !checking && !transferring
          ? this.button(t, "st-check-updates", u.check_failed || u.error ? "重试" : "立即检查", (_e, cx) => {
            this.asked = Date.now();
            this.followUpdateCheck(cx);
            run("app.check_updates");
            cx.notify();
          })
          : div()),
      ])))
      .child(this.group(t, "多点终端", [
        this.row(t, `多点终端 ${a.version}`, [detail, staged].filter(Boolean).join(" "), h_flex().max_w_full().flex_wrap().gap(8)
          .child(this.button(t, "st-whats-new", "查看更新日志", () => { closeOverlay(props()?.overlay); run("app.whats_new"); }))
          .when(Boolean(download), el => el.child(download))
          .when(Boolean(ready), el => el.child(primary("st-app-update", "重启并更新", () => run("app.update"))))),
      ]))
      .child(this.group(t, "herdr-core", [
        this.row(t, `herdr-core ${c.version ?? ""}`, core[0], core[1] ?? div()),
      ]));
  },
};
