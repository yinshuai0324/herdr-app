// App-owned settings mod. Writes changes immediately; no Save step.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, InputState, Input, Popup } from "gpui-base";
import { hc, run, exec, theme, themes, fonts, updates, settings, layouts, shared, setShared, appHome, readTextFile, writeTextFile, playSound, props, closeOverlay, openOverlay, notify, window, machineSshPasswordsAvailable, setMachineSshPassword } from "herdr";

const I = (name) => `frame/settings/${name}.svg`;
const SSH_PASSWORDS = "ssh-machine.passwords";

const SECTIONS = [
  { id: "look", title: "外观", icon: "palette" },
  ...(window()?.platform === "macos" ? [{ id: "keyboard", title: "键盘", icon: "keyboard" }] : []),
  ...(shared("duodian.ubuntu") ? [{ id: "vm", title: "虚拟机", icon: "server" }] : []),
  { id: "machines", title: "主机", icon: "server" },
  { id: "alerts", title: "提醒", icon: "bell" },
  { id: "updates", title: "更新", icon: "refresh" },
  { id: "about", title: "关于", icon: "about" },
];

const LOOKS = { main: "亮色", terminals: "深色", win98: "Windows98" };
const APPEARANCES = [
  [null, "跟随系统"],
  ["light", "浅色"],
  ["dark", "深色"],
];

// What the app uses when settings.json names no font (settings.rs).
const DEFAULT_FONT = "JetBrains Mono";
const DEFAULT_UI_FONT = "Geist";

export default class Settings extends View {
  init(_props, cx) {
    const asked = props()?.section;
    this.section = SECTIONS.some((s) => s.id === asked) ? asked : "look";
    this.picking = null; // "font" | "ui_font" while its list is open
    this.filter = "";
    this.fontInput = InputState.new({ placeholder: "搜索字体" });
    this.fontInput.on("change", (_e, cx) => { this.filter = this.fontInput.value(); cx.notify(); });
    this.renameInput = InputState.new();
    this.renameInput.on("focus", (_e, cx) => { this.renameFocused = true; cx.notify(); });
    this.renameInput.on("blur", (_e, cx) => { this.renameFocused = false; cx.notify(); });
    this.renameInput.on("change", (_e, cx) => { if (this.machineEdit?.action === "rename") this.machineEdit.name = this.renameInput.value(); cx.notify(); });
    this.renameInput.on("submit", (_e, cx) => {
      const edit = this.machineEdit;
      if (edit?.action === "rename") this.machineAction(edit.machine, "rename", cx, edit.name);
    });
    this.sshPasswordAvailable = machineSshPasswordsAvailable();
    if (this.sshPasswordAvailable) {
      this.sshPasswordInput = InputState.new({ placeholder: "SSH 密码" });
      this.sshPasswordInput.set_masked(true);
      this.sshPasswordInput.on("submit", (_e, cx) => {
        const edit = this.machineEdit;
        if (edit?.action === "password") this.saveMachinePassword(edit.entry, this.sshPasswordInput.value(), cx);
      });
    }
    this.diskInput = InputState.new({ placeholder: "输入目标容量" });
    this.diskInput.on("change", (_e, cx) => { this.diskError = ""; cx.notify(); });
    this.person = {};
    this.raw = null;
    this.previews = {}; // layout name -> its "preview" picture
    this.previewsOf = "";
    this.machineList = null;
    this.machineLoading = false;
    this.machineError = null;
    this.machineBusy = {};
    this.machineResults = {};
    this.machineEdit = null;
    this.machineNotice = null;
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.spawn(async (cx) => {
      await this.load();
      if (this.section === "machines") await this.loadMachines();
      cx.notify();
    });
    if (this.section === "vm") this.readDisk(cx);
    // After "Check now": follow the look (the answer comes from the app), then
    // "Up to date" for a moment.
    cx.timer.every(300, (cx) => {
      if (!this.asked) return;
      if (updates().checking) this.asked = Date.now();
      else if (Date.now() - this.asked >= 3000) this.asked = null;
      cx.notify();
    });
    cx.timer.every(3000, (cx) => {
      if (this.section !== "machines") return;
      cx.spawn(async (cx) => {
        await this.loadMachines();
        cx.notify();
      });
    });
  }

  file() {
    return `${appHome()}/settings.json`;
  }

  // Each layout file may name a picture of itself (`"preview"` on its root).
  loadPreviews(names, cx) {
    this.previewsOf = names.join("\n");
    cx.spawn(async (cx) => {
      const found = {};
      for (const name of names) {
        try {
          const preview = JSON.parse((await readTextFile(`${appHome()}/layouts/${name}.json`)) ?? "{}").preview;
          if (typeof preview === "string" && preview) found[name] = preview;
        } catch {}
      }
      this.previews = found;
      cx.notify();
    });
  }

  // `broken`: settings.json doesn't parse (mid-edit), or isn't an object, so
  // nothing may be written over it.
  async load() {
    this.raw = await readTextFile(this.file());
    try {
      const person = this.raw ? JSON.parse(this.raw) : {};
      this.broken = !person || typeof person !== "object" || Array.isArray(person);
      this.person = this.broken ? {} : person;
    } catch {
      this.person = {};
      this.broken = true;
    }
  }

  // Changes settings.json the way an agent would: read, change, write back
  // only if nobody changed it meanwhile (else read again and redo). Says so
  // when it couldn't.
  change(edit, cx) {
    cx.spawn(async (cx) => {
      const failed = await this.save(edit);
      if (failed) notify({ ...failed, level: "error" });
      cx.notify();
    });
  }

  // The toast saying why `edit` wasn't written, or null once it is.
  async save(edit) {
    let error;
    for (let attempt = 0; attempt < 3; attempt++) {
      let next;
      try {
        await this.load();
        if (this.broken) return { title: "settings.json 有错误，请先修正。" };
        next = JSON.parse(JSON.stringify(this.person));
        edit(next);
      } catch (e) {
        return { title: "无法读取 settings.json。", body: String(e?.message ?? e) };
      }
      try {
        await writeTextFile(this.file(), JSON.stringify(next, null, 2) + "\n", this.raw);
        this.person = next;
        return null;
      } catch (e) {
        error = e;
      }
    }
    return { title: "未能写入 settings.json。", body: String(error?.message ?? error) };
  }

  close() {
    closeOverlay(props().overlay);
  }

  // Pieces ---------------------------------------------------------------

  heading(t, text) {
    return div().pt(6).pb(8).text_size(12).font_semibold().text_color(t.dim).child(text.toUpperCase());
  }

  // One setting: what it is on the left, the control on the right.
  row(t, title, about, control) {
    return h_flex()
      .w_full()
      .gap(16)
      .py(12)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .gap(3)
          .child(div().text_size(14).text_color(t.foreground).child(title))
          .when(Boolean(about), (el) => el.child(div().text_size(12.5).line_height("18px").text_color(t.dim).child(about))),
      )
      .child(div().flex_none().child(control));
  }

  button(t, id, label, onClick) {
    return div()
      .id(id)
      .px(12)
      .py(5)
      .rounded(7)
      .border_1()
      .border_color(t.border)
      .bg(t.raised)
      .cursor_pointer()
      .text_size(13)
      .text_color(t.foreground)
      .hover((s) => s.bg(t.hover))
      .on_click(onClick)
      .child(label);
  }

  // − value +
  stepper(t, id, value, onMinus, onPlus) {
    const b = (k, label, f) =>
      div()
        .id(`${id}-${k}`)
        .w(28)
        .h(28)
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .text_size(15)
        .text_color(t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click(f)
        .child(label);
    return h_flex()
      .items_center()
      .rounded(7)
      .border_1()
      .border_color(t.border)
      .bg(t.raised)
      .overflow_hidden()
      .child(b("minus", "\u2212", onMinus))
      .child(div().w(54).text_size(13).text_color(t.foreground).flex().justify_center().child(value))
      .child(b("plus", "+", onPlus));
  }

  toggle(t, id, on, onClick) {
    return div()
      .id(id)
      .w(36)
      .h(20)
      .rounded(10)
      .p(2)
      .cursor_pointer()
      .bg(on ? t.accent : t.hover)
      .flex()
      .when(on, (el) => el.justify_end())
      .on_click(onClick)
      .child(div().w(16).h(16).rounded(8).bg(on ? t.accent_foreground : t.muted));
  }

  // Look -----------------------------------------------------------------

  // A small drawing of each layout, in the theme's colors (as the welcome draws them).
  preview(t, name) {
    const row = () => div().flex().flex_row();
    const col = () => div().flex().flex_col();
    const term = (bg = t.background, edge = t.border) => div().flex_1().rounded(2).bg(bg).border_1().border_color(edge);
    const line = (w, c = t.dim) => div().h(3).w(w).flex_none().rounded(2).bg(c);
    const lines = (n, c) => col().gap(4).p(5).children([...Array(n)].map((_, i) => line(i % 2 ? 22 : 32, c)));
    const frame = (el) => el.size_full().rounded(6).overflow_hidden().border_1().border_color(t.border).bg(t.surface);
    if (name === "main")
      return frame(row())
        .child(col().w(42).border_r(1).border_color(t.border).child(lines(4)))
        .child(
          col()
            .flex_1()
            .child(row().h(11).gap(2).p(2).border_b(1).border_color(t.border).child(div().w(20).rounded(2).bg(t.accent)).child(div().w(16).rounded(2).bg(t.raised)).child(div().w(16).rounded(2).bg(t.raised)))
            .child(row().flex_1().p(4).gap(3).child(term()).child(term())),
        );
    if (name === "terminals") {
      const card = () => col().flex_1().rounded(4).border_1().border_color("#2c2f34").bg("#17191c").child(row().h(7).px(3).items_center().border_b(1).border_color("#25282c").child(line(14, "#5d6168")));
      return frame(col())
        .bg("#131619")
        .p(4)
        .gap(4)
        .child(row().h(10).gap(3).p(1).rounded(4).bg("#1d1f22").child(div().w(30).rounded(3).bg("#34373c").border_1().border_color("#4a4d53")).child(div().w(30)))
        .child(row().flex_1().gap(4).child(card()).child(card()));
    }
    // A layout of the person's own: a plain frame.
    return frame(col()).child(row().h(11).border_b(1).border_color(t.border)).child(row().flex_1().p(4).child(term()));
  }

  layoutPicker(t, cx) {
    const current = shared("layout") ?? "main";
    // Shipped looks in the welcome's order, then the person's own; new files show up by themselves.
    const shipped = Object.keys(LOOKS);
    const rank = (n) => (shipped.includes(n) ? shipped.indexOf(n) : shipped.length);
    const names = [...layouts()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    if (names.join("\n") !== this.previewsOf) this.loadPreviews(names, cx);
    return h_flex()
      .w_full()
      .flex_wrap()
      .gap(8)
      .children(
        names.map((name) => {
          const on = name === current;
          return v_flex()
            .id(`st-l-${name}`)
            .w(124)
            .gap(6)
            .p(6)
            .rounded(10)
            .border_2()
            .border_color(on ? t.accent : "#00000000")
            .bg(on ? t.raised : "#00000000")
            .cursor_pointer()
            .hover((s) => s.bg(t.raised))
            .on_click((_e, cx) => {
              run("layout.switch", { name });
              cx.notify();
            })
            .child(
              div()
                .h(62)
                .w_full()
                .overflow_hidden()
                .child(
                  this.previews[name]
                    ? image(this.previews[name]).w_full().h(62).rounded(6).border_1().border_color(t.border)
                    : this.preview(t, name),
                ),
            )
            .child(
              h_flex()
                .gap(5)
                .items_center()
                .child(div().text_size(12.5).text_color(on ? t.foreground : t.muted).child(LOOKS[name] ?? name))
                .when(on, (el) => el.child(svg(I("check")).size(12).text_color(t.accent))),
            );
        }),
      );
  }

  appearancePicker(t, cx) {
    const now = this.person.appearance ?? null;
    return h_flex()
      .p(2)
      .gap(2)
      .rounded(8)
      .border_1()
      .border_color(t.border)
      .bg(t.background)
      .children(
        APPEARANCES.map(([value, label]) =>
          div()
            .id(`st-ap-${label}`)
            .px(12)
            .py(4)
            .rounded(6)
            .text_size(13)
            .cursor_pointer()
            .when(now === value, (el) => el.bg(t.raised).text_color(t.foreground).border_1().border_color(t.border))
            .when(now !== value, (el) => el.text_color(t.muted).hover((s) => s.text_color(t.foreground)))
            .on_click((_e, cx) =>
              this.change((p) => {
                if (value === null) delete p.appearance;
                else p.appearance = value;
              }, cx),
            )
            .child(label),
        ),
      );
  }

  themePicker(t, light) {
    const s = settings();
    const current = light ? s.theme_light : s.theme_dark;
    return h_flex()
      .w_full()
      .flex_wrap()
      .gap(8)
      .children(
        // A theme named like a layout (themes/win98.json) is that layout's own.
        themes()
          .filter((x) => Boolean(x.light) === light && (x.name === shared("layout") || !layouts().includes(x.name)))
          .map(({ name, colors: c }) => {
          const on = name === current;
          const label = ({ graphite: "石墨灰", ink: "墨色", moss: "苔绿", paper: "纸白", "atom-one-dark": "Atom One Dark", win98: "Windows98" })[name] ?? name.replace(/-/g, " ");
          const dot = (color) => div().w(8).h(8).rounded(4).bg(color);
          return v_flex()
            .id(`st-t-${name}`)
            .w(124)
            .gap(6)
            .p(6)
            .rounded(10)
            .border_2()
            .border_color(on ? t.accent : "#00000000")
            .cursor_pointer()
            .hover((s) => s.bg(t.raised))
            .on_click((_e, cx) => {
              run("app.theme", { name });
              cx.notify();
            })
            .child(
              v_flex()
                .h(46)
                .w_full()
                .p(7)
                .gap(6)
                .rounded(6)
                .border_1()
                .border_color(t.border)
                .bg(c.background)
                .child(div().h(4).w(44).rounded(2).bg(c.terminal_foreground))
                .child(h_flex().gap(4).child(dot(c.accent)).child(dot(c.ansi1)).child(dot(c.ansi2)).child(dot(c.ansi3)).child(dot(c.ansi5))),
            )
            .child(
              h_flex()
                .w_full()
                .min_w(0)
                .gap(5)
                .items_center()
                .child(div().min_w(0).truncate().tooltip(label).text_size(12.5).text_color(on ? t.foreground : t.muted).child(label))
                .when(on, (el) => el.child(svg(I("check")).size(12).flex_none().text_color(t.accent))),
            );
        }),
      );
  }

  // The font in use, written in itself; a click opens the list.
  fontButton(t, which, family, def) {
    const open = this.picking === which;
    const trigger = div()
      .id(`st-f-${which}`)
      .w(220)
      .px(12)
      .py(6)
      .rounded(7)
      .border_1()
      .border_color(open ? t.accent : t.border)
      .bg(t.raised)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => {
        this.picking = open ? null : which;
        this.filter = "";
        this.fontInput.set_value("");
        if (this.picking) this.fontInput.focus();
        else this.handle.focus();
        cx.notify();
      })
      .child(div().font_family(family).text_size(13.5).text_color(t.foreground).child(family));
    return Popup.new(`st-fp-${which}`, trigger)
      .when(open, (el) => el.content(this.fontList(t, which, def)));
  }

  fontList(t, which, def) {
    const q = this.filter.toLowerCase();
    const matches = fonts().filter((f) => f.toLowerCase().includes(q)).slice(0, 200);
    const choose = (name, cx) => {
      this.change((p) => {
        if (name === null) delete p[which];
        else p[which] = name;
      }, cx);
      this.picking = null;
      this.handle.focus();
      cx.notify();
    };
    const item = (id, label, family, onClick) =>
      div()
        .id(id)
        .px(10)
        .py(5)
        .rounded(6)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click(onClick)
        .child(div().font_family(family).text_size(13.5).text_color(t.foreground).child(label));
    return v_flex()
      .id(`st-font-list-${which}`)
      .w(360)
      .on_mouse_down_out((_e, cx) => {
        this.picking = null;
        this.handle.focus();
        cx.notify();
      })
      .rounded(8)
      .border_1()
      .border_color(t.border)
      .bg(t.background)
      // Let the child's native scroll run before stopping the page's wheel event.
      .on_scroll_wheel((_e, cx) => cx.stop_propagation())
      .child(
        div()
          .px(12)
          .py(8)
          .border_b(1)
          .border_color(t.border)
          .text_size(13)
          .child(Input.new(this.fontInput).h(28).text_color(t.foreground)),
      )
      .child(
        div()
          .id(`st-fl-${which}`)
          .h(200)
          .p(4)
          .overflow_y_scrollbar()
          .when(!q, (el) => el.child(item(`st-fd-${which}`, `默认（${def}）`, def, (_e, cx) => choose(null, cx))))
          .children(matches.map((f, i) => item(`st-fi-${which}-${i}`, f, f, (_e, cx) => choose(f, cx)))),
      );
  }

  look(t, cx) {
    const s = settings();
    const p = this.person;
    // Numbers come back from the host as 32-bit floats: 1.1 reads as 1.100000023841858.
    const same = (a, b) => (typeof a === "number" && typeof b === "number" ? Math.abs(a - b) < 1e-4 : a === b);
    const own = (key, composed, def) => !same(p[key] ?? def, composed);
    const step = (key, value, d, lo, hi, cx) => this.change((q) => (q[key] = Math.round(Math.max(lo, Math.min(hi, (q[key] ?? value) + d)) * 100) / 100), cx);
    const fontRow = (which, sizeKey, title, family, def, sizeNow, min, max) =>
      v_flex()
        .w_full()
        .child(
          this.row(
            t,
            title,
            own(which, family, def) ? "此布局使用自己的样式，你的选择将在其他布局中生效。" : null,
            h_flex()
              .gap(8)
              .items_center()
              .child(this.fontButton(t, which, family, def))
              .child(this.stepper(t, `st-${sizeKey}`, `${Math.round(sizeNow)}`,
                (_e, cx) => step(sizeKey, sizeNow, -1, min, max, cx),
                (_e, cx) => step(sizeKey, sizeNow, 1, min, max, cx))),
          ),
        );
    return v_flex()
      .w_full()
      .child(this.heading(t, "布局"))
      .child(this.layoutPicker(t, cx))
      .child(div().h(18))
      .child(this.heading(t, "主题"))
      .child(this.row(t, "外观", "选择浅色、深色或跟随系统。", this.appearancePicker(t, cx)))
      .child(div().pt(12).pb(8).text_size(12.5).text_color(t.dim).child("每种布局可分别设置浅色和深色主题。"))
      .child(div().pb(6).text_size(12.5).font_medium().text_color(t.muted).child("深色"))
      .child(this.themePicker(t, false))
      .child(div().pt(10).pb(6).text_size(12.5).font_medium().text_color(t.muted).child("浅色"))
      .child(this.themePicker(t, true))
      .child(div().h(18))
      .child(this.heading(t, "大小与字体"))
      .child(
        this.row(
          t,
          "界面缩放",
          "同时调整终端、面板和文字大小。",
          h_flex()
            .gap(8)
            .items_center()
            .child(this.stepper(t, "st-zoom", `${Math.round(s.zoom * 100)}%`, () => run("app.zoom_out"), () => run("app.zoom_in")))
            .child(this.button(t, "st-zoom-reset", "重置", () => run("app.zoom_reset"))),
        ),
      )
      .child(fontRow("font", "font_size", "终端字体", s.font_family, DEFAULT_FONT, s.font_size, 8, 32))
      .child(fontRow("ui_font", "ui_font_size", "界面字体", s.ui_font_family, DEFAULT_UI_FONT, s.ui_font_size, 10, 20))
      .child(
        this.row(
          t,
          "终端字体粗细",
          own("font_weight", s.font_weight, 500) ? "此布局使用自己的样式，你的选择将在其他布局中生效。" : `粗体字重为 ${s.font_weight_bold ?? 700}（settings.json 中的 font_weight_bold）。`,
          this.stepper(t, "st-font_weight", `${s.font_weight}`, (_e, cx) => step("font_weight", s.font_weight, -100, 100, 900, cx), (_e, cx) => step("font_weight", s.font_weight, 100, 100, 900, cx)),
        ),
      )
      .children([
        ["terminal_line_height", "终端行高", 0.8, 2, 0.1],
        ["terminal_cell_width", "终端字符宽度", 0.8, 2, 0.05],
        ["terminal_scroll_speed", "终端滚动速度", 0.1, 5, 0.1],
      ].map(([key, title, min, max, step]) => {
        const by = (d) => (_e, cx) => this.change((q) => (q[key] = Math.max(min, Math.min(max, Math.round(Math.round(((q[key] ?? s[key]) + d) / step) * step * 100) / 100))), cx);
        return this.row(
          t, title,
          own(key, s[key], 1) ? "此布局使用自己的样式，你的选择将在其他布局中生效。" : null,
          this.stepper(t, `st-${key}`, `${Math.round(s[key] * 100)}%`, by(-step), by(step)),
        );
      }));
  }

  keyboard(t) {
    const choices = [
      ["auto", "自动（美式键盘使用 Alt）"],
      ["on", "Alt"],
      ["off", "输入字符"],
      ["left", "左 Option 键作为 Alt"],
      ["right", "右 Option 键作为 Alt"],
    ];
    return v_flex()
      .w_full()
      .child(this.heading(t, "Option 键"))
      .child(div().pb(12).text_size(13).text_color(t.dim).child("选择 Option 键是用于终端快捷键，还是用于输入重音和特殊字符。"))
      .children(choices.map(([value, label]) => {
        const on = (this.person.option_as_alt ?? "auto") === value;
        return h_flex()
          .id(`st-option-${value}`)
          .gap(10)
          .px(12)
          .py(10)
          .rounded(7)
          .items_center()
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.change((p) => { p.option_as_alt = value; }, cx))
          .child(div().text_color(on ? t.accent : t.muted).child(on ? "◉" : "○"))
          .child(div().text_size(14).text_color(t.foreground).child(label));
      }));
  }

  // Machines -------------------------------------------------------------

  async loadMachines() {
    if (this.machineLoading) return;
    this.machineLoading = true;
    try {
      const r = await hc(["machine", "ls", "--json"]);
      if (r.code !== 0) throw new Error(r.stderr || r.stdout || "无法读取主机列表。");
      const list = JSON.parse(r.stdout).machines;
      if (!Array.isArray(list)) throw new Error("无法读取主机列表。");
      this.machineList = list.filter((m) => !m.temporary);
      this.machineError = null;
    } catch (e) {
      this.machineError = String(e);
    } finally {
      this.machineLoading = false;
    }
  }

  machineAction(machine, action, cx, name) {
    if (this.machineBusy[machine]) return;
    if (action === "rename" && (!name?.trim() || name.trim() === machine)) return;
    this.machineBusy[machine] = action;
    const entry = this.machineList?.find(m => m.name === machine);
    delete this.machineResults[machine];
    this.machineEdit = null;
    this.handle.focus();
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const args = ["machine", action, machine];
        if (action === "rename") args.push(name.trim());
        const r = await hc(args);
        let payload = null;
        try { payload = JSON.parse(r.stdout || r.stderr); } catch {}
        if (r.code !== 0) throw new Error(payload?.error?.message || (r.stderr || r.stdout || "操作失败。").trim());
        if (action === "rm" && this.sshPasswordAvailable && entry && this.hasMachinePassword(entry)) {
          await this.writeMachinePassword(entry, null);
        }
        const message = action === "update"
          ? `已更新 ${machine}${payload?.version ? ` 至 hc ${payload.version}` : ""}，终端保持运行。`
          : action === "rename" ? `已重命名 ${machine} to ${name.trim()}.` : `已移除 ${machine}，终端仍在原主机运行。`;
        if (action === "update") this.machineResults[machine] = { message, ok: true };
        else this.machineNotice = message;
      } catch (e) {
        this.machineResults[machine] = { message: String(e), ok: false };
      } finally {
        delete this.machineBusy[machine];
      }
      await this.loadMachines();
      cx.notify();
    });
  }

  hasMachinePassword(machine) {
    return shared(SSH_PASSWORDS)?.[machine.id]?.target === machine.target;
  }

  async writeMachinePassword(machine, password) {
    await setMachineSshPassword(machine, password);
    const saved = { ...shared(SSH_PASSWORDS) };
    if (password === null) delete saved[machine.id];
    else saved[machine.id] = { target: machine.target, revision: Date.now().toString(36) + Math.random().toString(36) };
    setShared(SSH_PASSWORDS, saved);
  }

  saveMachinePassword(machine, password, cx) {
    if (this.machineBusy[machine.name] || password === "") return;
    this.machineBusy[machine.name] = "password";
    delete this.machineResults[machine.name];
    this.sshPasswordInput.set_value("");
    cx.notify();
    cx.spawn(async cx => {
      try {
        await this.writeMachinePassword(machine, password);
        this.machineEdit = null;
        this.handle.focus();
        this.machineResults[machine.name] = { ok: true, message: password === null ? "已清除 SSH 密码。" : "已保存 SSH 密码，重连时会自动使用。" };
      } catch (e) {
        this.machineResults[machine.name] = { ok: false, message: e.message || String(e) };
      } finally {
        delete this.machineBusy[machine.name];
        cx.notify();
      }
    });
  }

  olderCore(remote, local) {
    const parse = (v) => /^(\d+)\.(\d+)\.(\d+)(?:-([^+]+))?(?:\+.*)?$/.exec(v ?? "");
    const a = parse(remote), b = parse(local);
    if (!a || !b) return false;
    for (let i = 1; i <= 3; i++) {
      if (+a[i] !== +b[i]) return +a[i] < +b[i];
    }
    if (!a[4] || !b[4]) return Boolean(a[4] && !b[4]);
    const x = a[4].split("."), y = b[4].split(".");
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      if (x[i] === y[i]) continue;
      if (x[i] === undefined || y[i] === undefined) return x[i] === undefined;
      const xn = /^\d+$/.test(x[i]), yn = /^\d+$/.test(y[i]);
      return xn && yn ? +x[i] < +y[i] : xn !== yn ? xn : x[i] < y[i];
    }
    return false;
  }

  machineRow(t, m, localVersion) {
    const busy = this.machineBusy[m.name];
    const edit = this.machineEdit?.machine === m.name ? this.machineEdit : null;
    const state = ({
      connected: "已连接", online: "在线", connecting: "连接中", reconnecting: "正在重连",
      disconnected: "已断开", asleep: "离线", needs_login: "需要登录",
    })[m.state] ?? (m.state || "未知");
    const color = ["connected", "online"].includes(m.state) ? t.ansi2 : ["connecting", "reconnecting"].includes(m.state) ? t.working : t.blocked;
    const result = this.machineResults[m.name];
    const passwordSaved = this.sshPasswordAvailable && this.hasMachinePassword(m);
    const controls = h_flex().gap(6).items_center();
    if (busy) controls.child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900)).child(div().text_size(12).text_color(t.muted).child(({ update: "正在更新…", rename: "正在重命名…", password: "正在处理密码…", rm: "正在移除…" })[busy]));
    else {
      if (this.sshPasswordAvailable && m.id && !m.via) {
        controls.child(this.button(t, `st-m-password-${m.name}`, passwordSaved ? "SSH 密码" : "记住密码", (_e, cx) => {
          this.machineEdit = { machine: m.name, action: "password", entry: m };
          this.sshPasswordInput.set_value("");
          this.sshPasswordInput.focus();
          cx.notify();
        }));
      }
      if (this.olderCore(m.version, localVersion)) controls.child(this.button(t, `st-m-update-${m.name}`, "更新", (_e, cx) => this.machineAction(m.name, "update", cx)));
      for (const [action, label] of [["rename", "重命名"], ["rm", "移除"]]) {
        controls.child(this.button(t, `st-m-${action}-${m.name}`, label, (_e, cx) => {
          this.machineEdit = { machine: m.name, action, name: m.name };
          if (action === "rename") {
            this.renameInput.set_value(m.name);
            this.renameInput.set_selected_range({ start: 0, end: encodeURIComponent(m.name).replace(/%[0-9A-F]{2}/g, "_").length });
            this.renameFocused = true;
            this.renameInput.focus();
          }
          cx.notify();
        }));
      }
    }
    const row = v_flex().w_full().py(12).gap(8).border_b(1).border_color(t.border)
      .child(h_flex().gap(10).items_center()
        .child(div().w(7).h(7).flex_none().rounded(4).bg(color))
        .child(v_flex().flex_1().min_w(0).gap(3)
          .child(div().text_size(14).text_color(t.foreground).child(m.name))
          .child(div().text_size(12.5).text_color(t.dim).child(`${m.target ?? ""} · ${state} · ${m.version ? `hc ${m.version}` : "hc 版本未知"}`)))
        .when(m.keeps_running_after_logout === false, el => el.child(div().id(`st-m-logout-${m.name}`)
          .text_color(t.blocked).cursor_pointer().tooltip("断开连接时代理会停止。点击查看解决方式。")
          .on_click(() => openOverlay({ mod: "machine-add", kind: "dialog", width: 560 })).child("⚠")))
        .child(controls.flex_none()));
    if (m.state === "needs_login" && !edit) {
      const command = `hc machine login ${m.name}`;
      row.child(v_flex().gap(5)
        .child(div().text_size(12.5).text_color(t.blocked).child(passwordSaved ? "需要登录。如果自动登录后仍显示此状态，可以更新密码或手动登录。" : "需要登录。请运行"))
        .child(h_flex().gap(8).items_center()
          .child(div().flex_1().min_w(0).text_size(12.5).text_color(t.foreground).child(command))
          .child(this.button(t, `st-m-login-copy-${m.name}`, this.copiedLogin === command ? "已复制" : "复制", (_e, cx) => {
            cx.write_to_clipboard(command);
            this.copiedLogin = command;
            cx.notify();
          }))));
    }
    if (busy === "update") row.child(div().text_size(12.5).text_color(t.dim).child("正在复制本机的 herdr-core，远端终端保持运行。"));
    if (edit && !busy) {
      const cancel = this.button(t, `st-m-cancel-${m.name}`, "取消", (_e, cx) => {
        if (edit.action === "password") this.sshPasswordInput.set_value("");
        this.machineEdit = null;
        this.handle.focus();
        cx.notify();
      });
      if (edit.action === "rm") row.child(v_flex().gap(8)
        .child(div().text_size(12.5).text_color(t.muted).child(`移除 ${m.name}？其终端将继续在原主机运行。`))
        .child(h_flex().gap(6).child(cancel).child(this.button(t, `st-m-confirm-${m.name}`, "移除主机", (_e, cx) => this.machineAction(m.name, "rm", cx)))));
      else if (edit.action === "password") row.child(v_flex().gap(6)
        .child(h_flex().gap(6).items_center()
          .child(Input.new(this.sshPasswordInput).flex_1().min_w(0).h(32).px(10).rounded(7).border_1().border_color(t.input)
            .bg(t.background).text_color(t.foreground).text_size(13))
          .when(passwordSaved, el => el.child(this.button(t, `st-m-clear-password-${m.name}`, "清除", (_e, cx) => this.saveMachinePassword(m, null, cx))))
          .child(cancel).child(this.button(t, `st-m-save-password-${m.name}`, "保存", (_e, cx) => this.saveMachinePassword(m, this.sshPasswordInput.value(), cx)))));
      else row.child(v_flex().gap(6)
        .child(div().text_size(12).text_color(t.dim).child("新名称（旧名称对应的地址将失效）"))
        .child(h_flex().gap(6).items_center()
          .child(Input.new(this.renameInput).flex_1().min_w(0).h(32).px(10).rounded(7).border_1().border_color(this.renameFocused ? t.accent : t.input).bg(t.background).text_size(13).text_color(t.foreground))
          .child(cancel).child(this.button(t, `st-m-save-${m.name}`, "保存", (_e, cx) => this.machineAction(m.name, "rename", cx, edit.name)))));
    }
    if (result) row.child(div().text_size(12.5).text_color(result.ok ? t.ansi2 : t.blocked).child(result.message));
    return row;
  }

  machines(t) {
    const version = updates().core.version;
    return v_flex().w_full()
      .child(this.heading(t, "主机"))
      .child(div().pb(8).text_size(12.5).line_height("18px").text_color(t.dim).child("通过 SSH 连接其他主机，在工作区查看和操作终端。"))
      .child(this.row(t, "本机", `已连接 · ${version ? `hc ${version}` : "hc 版本未知"}`, div().w(7).h(7).rounded(4).bg(t.ansi2)))
      .children((this.machineList ?? []).map((m) => this.machineRow(t, m, version)))
      .when(this.machineList === null && !this.machineError, (el) => el.child(h_flex().py(14).gap(8).items_center().child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900)).child(div().text_size(12.5).text_color(t.dim).child("正在读取主机列表…"))))
      .when(this.machineList?.length === 0, (el) => el.child(div().py(14).text_size(12.5).text_color(t.dim).child("尚未添加其他主机。")))
      .when(Boolean(this.machineError), (el) => el.child(div().py(10).text_size(12.5).text_color(t.blocked).child(this.machineError)))
      .when(Boolean(this.machineNotice), (el) => el.child(div().py(10).text_size(12.5).text_color(t.ansi2).child(this.machineNotice)))
      .child(h_flex().pt(16).child(this.button(t, "st-m-add", "添加主机", () => run("mod.open", { name: "machine-add" }))));
  }

  // Alerts ---------------------------------------------------------------

  alerts(t) {
    const sounds = this.person.sounds ?? {};
    const on = sounds.enabled !== false;
    const file = (f) => (f ? f.split(/[\\/]/).pop() : "多点终端提示音");
    return v_flex()
      .w_full()
      .child(this.heading(t, "声音"))
      .child(
        this.row(
          t,
          "播放提示音",
          "代理需要你处理，或在你离开时完成任务，多点终端会播放提示音。窗口角落也会显示通知。",
          this.toggle(t, "st-sounds", on, (_e, cx) => this.change((p) => (p.sounds = { ...(p.sounds ?? {}), enabled: !on }), cx)),
        ),
      )
      .child(this.row(t, "代理需要你处理", file(sounds.blocked), this.button(t, "st-play-blocked", "播放", () => playSound("blocked"))))
      .child(this.row(t, "代理已完成", file(sounds.done), this.button(t, "st-play-done", "播放", () => playSound("done"))))
      .child(div().pt(12).text_size(12.5).line_height("18px").text_color(t.dim).child("要使用自定义提示音，可以让代理在 settings.json 中将 sounds.done 和 sounds.blocked 指向 MP3 文件。"));
  }

  // Updates --------------------------------------------------------------

  updates(t) {
    const u = updates();
    const coreChecks = u.core_checks ?? u.checks;
    const at = (secs) => {
      const d = new Date(secs * 1000);
      return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    };
    const checked = u.checked ? ` 上次检查：${at(u.checked)}.` : "";
    const result = u.checking ? "正在检查…" : u.checked
      ? `已是最新版本。${checked}`
      : "检查更新失败。请检查网络连接后重试。";
    // Pressed: "Checking\u2026" while it looks, then "Up to date" for a moment
    // (a find changes the row instead). One per row: an element shows once.
    const asked = this.asked && Date.now() - this.asked < 3000;
    const check = (id) =>
      !u.checks
        ? null
        : u.checking && this.asked
          ? div().px(12).py(5).text_size(13).text_color(t.dim).child("正在检查…")
          : asked && u.checked && !u.checking
            ? div().px(12).py(5).text_size(13).text_color(t.ansi2).child("✓ 已是最新版本")
            : this.button(t, id, "立即检查", (_e, cx) => {
                this.asked = Date.now();
                run("app.check_updates");
                cx.notify();
              });
    const primary = (id, label, f) =>
      div().id(id).px(12).py(5).rounded(7).cursor_pointer().bg(t.accent).text_color(t.accent_foreground).text_size(13).font_semibold().hover((s) => s.opacity(0.9)).on_click(f).child(label);
    const app = !u.app.updates
      ? ["这是源码构建版。可通过 Git 同步源码后重新构建。", null]
      : u.app.ready
        ? [`${u.app.ready} 已就绪。重启可以立即切换，退出时也会应用更新。`, primary("st-app-update", "重启并更新", () => run("app.update"))]
        : [result, check("st-check-app")];
    const c = u.core;
    const core = c.managed
      ? [`由 ${c.managed} 管理，请使用对应工具更新。${c.ready ? ` ${c.ready} 可更新。` : ""}`, coreChecks ? check("st-check-core") : null]
      : c.updating
        ? ["正在更新，终端保持运行。", null]
        : c.error
          ? [`更新失败：${c.error}`, primary("st-core-retry", "重试", () => run("app.update_core"))]
          : c.ready
            ? [`${c.ready} 已就绪，更新期间终端保持运行。`, primary("st-core-update", "更新 herdr-core", () => run("app.update_core"))]
            : coreChecks
              ? [result, check("st-check-core")]
              : [u.app.channel === "duodian" ? "终端运行时可独立更新。" : "源码构建版通过 Git 获取更新。", null];
    return v_flex()
      .w_full()
      .child(this.heading(t, "多点终端"))
      .child(this.row(t, `多点终端 ${u.app.version}`, app[0], h_flex().gap(8).flex_none()
        .child(this.button(t, "st-whats-new", "查看更新日志", () => { closeOverlay(props()?.overlay); run("app.whats_new"); }))
        .when(Boolean(app[1]), (el) => el.child(app[1]))))
      .child(div().h(18))
      .child(this.heading(t, "herdr-core"))
      .child(this.row(t, `herdr-core ${c.version ?? ""}`, core[0], core[1] ?? div()));
  }


  async diskCommand(action, ...args) {
    const home = appHome();
    const runtime = JSON.parse(await readTextFile(home + "/mods/lan-workspace/runtime.json"));
    if (!runtime?.ubuntu || !runtime.node) throw Error("请先完成虚拟环境初始化。");
    const result = await exec(runtime.node, [runtime.ubuntu, home, action, ...args], { timeout: 600000 });
    if (result.code !== 0) {
      if (result.code === 75) throw Error("另一项虚拟机操作正在进行，请稍后重试。");
      throw Error(result.stderr.trim().split("\n").pop() || "虚拟机操作失败，请重试。");
    }
    return JSON.parse(result.stdout);
  }

  readDisk(cx) {
    if (this.diskBusy) return;
    this.diskBusy = "read";
    this.diskError = "";
    cx.spawn(async cx => {
      try { this.disk = await this.diskCommand("disk-info"); }
      catch (e) { this.disk = null; this.diskError = e.message; }
      finally { this.diskBusy = null; cx.notify(); }
    });
  }

  resizeDisk(cx) {
    if (this.diskBusy || !this.diskForm || !this.disk) return;
    const target = String(this.disk.pendingGiB ?? this.diskInput.value()).trim();
    if (!/^[1-9][0-9]*$/.test(target) || !Number.isSafeInteger(Number(target) * 1024 ** 3) ||
        (!this.disk.pendingGiB && Number(target) <= this.disk.capacityGiB)) {
      this.diskError = "目标容量须为大于当前容量的整数。";
      cx.notify();
      return;
    }
    this.diskBusy = "grow";
    this.diskError = "";
    this.diskNotice = "";
    this.diskForm = false;
    cx.notify();
    cx.spawn(async cx => {
      try {
        this.disk = await this.diskCommand("resize-disk", target);
        this.diskNotice = "扩容完成，虚拟机已启动。";
      } catch (e) {
        this.diskError = e.message;
        try { this.disk = await this.diskCommand("disk-info"); } catch { this.disk = null; }
      } finally {
        this.diskBusy = null;
        cx.notify();
      }
    });
  }

  virtualMachine(t) {
    const disk = this.disk;
    const pending = disk?.pendingGiB;
    const panel = v_flex().w_full().child(this.heading(t, "存储空间"));
    const openForm = (_e, cx) => {
      this.diskError = "";
      this.diskNotice = "";
      this.diskInput.set_value("");
      this.diskForm = true;
      if (!pending) this.diskInput.focus();
      cx.notify();
    };
    const action = this.diskBusy || this.diskForm ? div() : disk
      ? this.button(t, "st-vm-grow", pending ? "继续扩容…" : "扩容…", openForm)
      : this.button(t, "st-vm-refresh", "重试", (_e, cx) => this.readDisk(cx));
    panel.child(this.row(t, "虚拟磁盘", disk ? `当前容量 ${disk.capacityGiB} GiB` : this.diskBusy ? "正在读取容量…" : null, action));
    if (this.diskForm && disk) {
      panel.child(v_flex().w_full().pt(14).gap(10)
        .child(div().text_size(13).text_color(t.foreground).child(pending ? `继续扩容至 ${pending} GiB` : "目标总容量（GiB）"))
        .when(!pending, el => el.child(Input.new(this.diskInput).w(170).h(32).px(10).rounded(7)
          .border_1().border_color(t.input).bg(t.background).text_size(13).text_color(t.foreground)))
        .child(div().text_size(12.5).text_color(t.muted).child(pending ? "继续扩容时可能需要重启虚拟机。请先保存工作。" : "虚拟机会重启，正在运行的终端任务会中断。请先保存工作。"))
        .child(h_flex().gap(8)
          .child(this.button(t, "st-vm-cancel", "取消", (_e, cx) => { this.diskForm = false; this.diskError = ""; cx.notify(); }))
          .child(this.button(t, "st-vm-confirm", pending ? "继续扩容" : "重启并扩容", (_e, cx) => this.resizeDisk(cx)))));
    }
    const detail = this.diskError || (this.diskBusy === "grow" ? "正在扩容并验证 Ubuntu 根分区…" : this.diskNotice);
    if (detail) panel.child(div().pt(10).text_size(12.5).text_color(this.diskError ? t.blocked : t.muted).child(detail));
    return panel;
  }

  about(t, version) {
    const paragraph = (text) => div().text_size(13.5).line_height("21px").text_color(t.muted).child(text);
    return v_flex().id("st-about").w_full().max_w(530).gap(14)
      .child(h_flex().items_center().gap(14).pb(4)
        .child(image("mods/workspace-chrome/duodian-logo-large.png").size(44).flex_none())
        .child(v_flex().gap(4)
          .child(div().text_size(22).font_semibold().text_color(t.foreground).child("多点终端"))
          .child(div().text_size(12.5).text_color(t.dim).child(`版本 ${version}`))))
      .child(paragraph("基于 Herdr 构建的远程开发终端。你可以在一个窗口里管理本机和 SSH 工作区，运行 Claude Code、Codex 等命令行工具。"))
      .child(paragraph("创建本地虚拟环境 工作区时，可以选择 Mac 上的项目目录，在虚拟机终端中直接开发。"));
  }

  // ----------------------------------------------------------------------

  render(cx) {
    const t = theme();
    const u = updates();
    const waiting = Boolean(u.app.ready || (u.core.ready && !u.core.managed));
    const nav = v_flex()
      .flex_none()
      .w(190)
      .p(10)
      .gap(2)
      .border_r(1)
      .border_color(t.border)
      .child(div().px(10).pt(6).pb(12).text_size(16).font_semibold().text_color(t.foreground).child("设置"))
      .children(
        SECTIONS.map((s) => {
          const on = s.id === this.section;
          return h_flex()
            .id(`st-s-${s.id}`)
            .gap(10)
            .px(10)
            .py(7)
            .items_center()
            .rounded(7)
            .cursor_pointer()
            .bg(on ? t.raised : "#00000000")
            .hover((st) => st.bg(t.raised))
            .on_click((_e, cx) => {
              if (s.id !== this.section) this.diskForm = false;
              this.section = s.id;
              if (s.id === "vm") this.readDisk(cx);
              this.picking = null;
              this.machineEdit = null;
              this.handle.focus();
              if (s.id === "machines") cx.spawn(async (cx) => { await this.loadMachines(); cx.notify(); });
              cx.notify();
            })
            .child(svg(I(s.icon)).size(15).text_color(on ? t.accent : t.dim))
            .child(div().flex_1().text_size(13.5).text_color(on ? t.foreground : t.muted).child(s.title))
            .when(s.id === "updates" && waiting, (el) => el.child(div().w(7).h(7).rounded(4).bg(t.accent)));
        }),
      );
    return h_flex()
      .id("settings")
      .track_focus(this.handle)
      .when(Boolean(this.picking), (el) => el.on_action("overlay.close", (_e, cx) => {
        this.picking = null;
        this.handle.focus();
        cx.stop_propagation();
        cx.notify();
      }))
      .w_full()
      .h(620)
      .min_h(0)
      .items_start()
      .on_key_down((e, cx) => {
        const k = e.key;
        if (this.machineEdit) {
          if (k === "escape") this.machineEdit = null;
          else return;
          this.handle.focus();
          cx.stop_propagation();
          cx.notify();
          return;
        }
        if (k === "escape") {
          if (this.picking) this.picking = null;
          else return this.close();
          this.handle.focus();
        } else return;
        cx.stop_propagation();
        cx.notify();
      })
      .child(nav.h_full().child(div().flex_1()).child(this.button(t, "st-feedback", "发送反馈", () => { closeOverlay(props()?.overlay); run("app.feedback"); })))
      .child(
        // A bar that always shows: the pages are taller than the dialog and
        // people should see that they scroll.
        div()
          .relative()
          .flex_1()
          .min_w(0)
          .h_full()
          .child(
            div()
              .id("st-body")
              .size_full()
              .overflow_y_scroll()
              // Padding inside, not on the scroll area: there it counts as
              // content and a page that fits still shows a bar.
              .child(
                div()
                  .px(28)
                  .py(22)
                  .child(
                    this.section === "look"
                      ? this.look(t, cx)
                      : this.section === "vm"
                        ? this.virtualMachine(t)
                      : this.section === "keyboard"
                        ? this.keyboard(t)
                      : this.section === "machines"
                        ? this.machines(t)
                      : this.section === "alerts"
                        ? this.alerts(t)
                        : this.section === "about"
                          ? this.about(t, u.app.version)
                          : this.updates(t),
                  ),
              ),
          )
          .child(Scrollbar.vertical("st-body").mode("always").absolute().inset_0()),
      );
  }
}
