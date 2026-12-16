// App-owned settings mod. Writes changes immediately; no Save step.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, InputState, Input, Popup } from "gpui-base";
import { hc, run, exec, openVmDesktop, panes, spaces, theme, themes, fonts, updates, settings, layout, layoutOptions, unavailableLayoutOptions, layouts, shared, setShared, appHome, pickFolder, readTextFile, writeTextFile, playSound, props, closeOverlay, openOverlay, notify, window, machineSshPasswordsAvailable, setMachineSshPassword } from "herdr";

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

const VM_ALLOCATIONS = [
  { key: "cpus", max: "maxCpus", unit: "核", label: "CPU 核数" },
  { key: "memoryGiB", max: "maxMemoryGiB", unit: "GiB", label: "内存（GiB）" },
];
const CINDY_INSTALLS = [
  { edition: "global", action: "install-cindy-global", label: "安装国际版" },
  { edition: "cn", action: "install-cindy-cn", label: "安装大陆版" },
];

function allocationSummary(info) {
  return `${info.cpus} 核 CPU · ${info.memoryGiB} GiB 内存`;
}

function diskSummary({ capacityGiB, availableBytes }) {
  const capacity = `当前容量 ${capacityGiB} GiB`;
  if (!Number.isSafeInteger(availableBytes) || availableBytes < 0) return capacity;
  const mib = availableBytes / 1024 ** 2;
  const free = mib >= 1024 ? `${Math.round(mib / 1024 * 10) / 10} GiB`
    : mib > 0 && mib < 1 ? "不足 1 MiB" : `${Math.floor(mib)} MiB`;
  return `${capacity} · 剩余 ${free}`;
}

export default class Settings extends View {
  init(_props, cx) {
    const dialog = props()?.dialog;
    if (dialog === "directory-mappings") {
      this.mappingRows = [];
      this.handle = cx.focus_handle();
      this.handle.focus();
      this.manageMappings(cx, "list-mappings");
      return;
    }
    if (dialog === "resize-disk" || dialog === "resize-resources") {
      this.resizeAction = dialog;
      this.handle = cx.focus_handle();
      this.handle.focus();
      const input = (placeholder, submit) => {
        const state = InputState.new({ placeholder });
        state.on("change", (_e, cx) => { this.resourceError = ""; cx.notify(); });
        state.on("submit", submit);
        return state;
      };
      const apply = (_e, cx) => this.applySize(cx);
      if (dialog === "resize-resources") {
        this.resourceInputs = {
          cpus: input("输入 CPU 核数", () => this.resourceInputs.memoryGiB.focus()),
          memoryGiB: input("输入内存大小", apply),
        };
      } else {
        this.sizeInput = input("输入目标容量", apply);
      }
      this.readResources(cx);
      return;
    }
    const asked = props()?.section;
    this.section = SECTIONS.some((s) => s.id === asked) ? asked : "look";
    this.picking = null; // "font" | "ui_font" | "wsl" while its list is open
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
    this.resourceRevision = shared("duodian.disk-revision");
    this.person = {};
    this.raw = null;
    this.previews = Object.create(null);
    this.previewsOf = "";
    this.layoutTitles = Object.create(null);
    this.machineList = null;
    this.machineLoading = false;
    this.machineError = null;
    this.machineBusy = {};
    this.machineResults = {};
    this.machineEdit = null;
    this.machineNotice = null;
    this.wslDistros = [];
    this.wslListError = null;
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.spawn(async (cx) => {
      await this.load();
      if (this.section === "machines") await this.loadMachines();
      cx.notify();
    });
    if (this.section === "vm") this.openVirtualMachine(cx);
    cx.timer.every(1200, cx => {
      if (this.section !== "vm") return;
      const revision = shared("duodian.disk-revision");
      if (revision !== this.resourceRevision && !this.resourceBusy) {
        this.resourceRevision = revision;
        this.readResources(cx);
      }
      if (["running", "configuring"].includes(this.imageJob?.status)) this.refreshImage(cx);
    });
    cx.timer.every(3000, (cx) => {
      if (this.section === "vm" && this.desktopBusy()) this.refreshDesktop(cx);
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

  // Each layout file may name itself and a picture of itself.
  loadPreviews(names, cx) {
    const key = names.join("\n");
    this.previewsOf = key;
    cx.spawn(async (cx) => {
      const previews = Object.create(null);
      const titles = Object.create(null);
      for (const name of names) {
        try {
          const { title, preview } = JSON.parse((await readTextFile(`${appHome()}/layouts/${name}.json`)) ?? "{}");
          if (typeof preview === "string" && preview) previews[name] = preview;
          if (typeof title === "string" && title.trim()) titles[name] = title.trim();
        } catch {}
      }
      if (this.previewsOf !== key) return;
      this.previews = previews;
      this.layoutTitles = titles;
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

  heading(t, text, count) {
    return h_flex().items_center().gap(6).px(2).pb(8).text_size(13).font_semibold().text_color(t.foreground)
      .child(text)
      .when(count !== undefined, (el) => el.child(div().text_color(t.muted).font_medium().child(String(count))));
  }

  caption(t, text) {
    return div().px(2).pt(8).text_size(12).line_height("17px").text_color(t.muted).child(text);
  }

  rows(t, rows) {
    return v_flex().w_full().children(rows.map((row, i) => i ? row.border_t(1).border_color(t.border) : row));
  }

  card(t, rows) {
    return this.rows(t, rows).rounded(11).border_1().border_color(t.border).bg(t.surface);
  }

  group(t, title, rows, caption) {
    return v_flex().w_full()
      .child(this.heading(t, title))
      .child(this.card(t, rows))
      .when(Boolean(caption), (el) => el.child(this.caption(t, caption)));
  }

  // One setting: what it is on the left, the control on the right.
  row(t, title, about, control) {
    return h_flex()
      .w_full()
      .min_h(52)
      .px(16)
      .py(12)
      .gap(12)
      .items_center()
      .flex_wrap()
      .child(
        v_flex()
          .flex_grow(1)
          .flex_basis(130)
          .min_w(0)
          .gap(3)
          .child(div().text_size(13.5).text_color(t.foreground).child(title))
          .when(Boolean(about), (el) => el.child(div().text_size(12).line_height("17px").text_color(t.muted).child(about))),
      )
      .child(div().flex_none().max_w_full().child(control));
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
      return frame(row()).bg(t.chrome)
        .child(col().w(36).child(lines(4)))
        .child(col().flex_1().min_w(0).pr(5).pb(6)
          .child(row().h(14).items_end().gap(4).pl(8)
            .child(div().w(24).h(10).rounded_t(3).bg(t.background))
            .child(line(14).self_center()))
          .child(row().flex_1().rounded(3).overflow_hidden().bg(t.background)
            .child(col().flex_1().border_r(1).border_color(t.border).child(lines(2)))
            .child(col().flex_1().child(lines(2)))));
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

  pickerTile(t, selected) {
    return v_flex().gap(4).p(3).rounded(8).border_2()
      .border_color(selected ? t.accent : "#00000000")
      .cursor_pointer()
      .hover((s) => s.bg(t.hover));
  }

  layoutTitle(name) {
    return this.layoutTitles?.[name] || (Object.hasOwn(LOOKS, name) ? LOOKS[name] : name);
  }

  layoutThumbnail(t, name, height) {
    const preview = this.previews[name];
    return div().w_full().h(height).overflow_hidden()
      .child(preview ? image(preview).w_full().h(height).rounded(6).border_1().border_color(t.border) : this.preview(t, name));
  }

  layoutTile(t, name, selected, title) {
    return this.pickerTile(t, selected)
      .id(`st-l-${name}`)
      .role("button")
      .accessibility_label(selected ? `${title}, in use` : title)
      .tooltip(title)
      .on_click((_e, cx) => {
        run("layout.switch", { name });
        cx.notify();
      });
  }

  layoutPicker(t, cx) {
    const current = shared("layout") ?? "main";
    // Shipped looks in the welcome's order, then the person's own; new files show up by themselves.
    const shipped = Object.keys(LOOKS);
    const rank = (n) => (shipped.includes(n) ? shipped.indexOf(n) : shipped.length);
    const names = [...layouts()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    const details = names.includes(current) ? names : [...names, current];
    if (details.join("\n") !== this.previewsOf) this.loadPreviews(details, cx);
    const others = names.filter((name) => name !== current);
    const title = layout()?.title?.trim() || this.layoutTitle(current);
    const options = this.layoutOptionRows(t);
    const active = h_flex().w_full().px(16).py(14).gap(16).items_center().flex_wrap()
      .child(this.layoutTile(t, current, true, title).w(162).max_w_full().child(this.layoutThumbnail(t, current, 86)))
      .child(v_flex().flex_grow(1).flex_basis(125).min_w(0).gap(5)
        .child(h_flex().items_center().flex_wrap().gap(8)
          .child(div().text_size(15).font_semibold().text_color(t.foreground).child(title))
          .child(div().px(7).py(2).rounded(6).bg(t.hover).text_size(11).font_medium().text_color(t.accent).child("In use")))
        .when(!options, (el) => el.child(div().text_size(12).text_color(t.muted).child("此布局暂无可调整的选项。"))));
    return v_flex().w_full().gap(26)
      .child(this.group(t, "布局", options ? [active, options] : [active]))
      .when(others.length > 0, (el) => el.child(v_flex().w_full()
        .child(this.heading(t, "其他布局", others.length))
        .child(h_flex().w_full().flex_wrap().gap(6)
          .children(others.map((name) => {
            const title = this.layoutTitle(name);
            return this.layoutTile(t, name, false, title)
              .w(98)
              .max_w_full()
              .child(this.layoutThumbnail(t, name, 50))
              .child(div().w_full().truncate().text_size(12).text_color(t.muted).child(title));
          })))));
  }

  layoutOptionRows(t) {
    const shown = layout();
    const unavailable = unavailableLayoutOptions();
    const entries = Object.entries(shown?.options ?? {}).filter(([, option]) => option.kind === "switch" || option.kind === "choice");
    if (!entries.length) return null;

    const name = shared("layout");
    const title = shown.title?.trim() || this.layoutTitle(name);
    const active = layoutOptions();
    const change = (key, edit, cx) => this.change((p) => {
      const layouts = p.layouts;
      const previous = layouts && Object.hasOwn(layouts, name) ? layouts[name] : undefined;
      const ensureMap = (object, path) => {
        if (object !== undefined && (!object || typeof object !== "object" || Array.isArray(object)))
          throw new Error(`${path} must be an object`);
      };
      ensureMap(layouts, "layouts");
      ensureMap(previous, `layouts.${name}`);
      const saved = previous && Object.hasOwn(previous, key) ? previous[key] : undefined;
      p.layouts = { ...layouts, [name]: { ...previous, [key]: edit(saved) } };
    }, cx);

    return v_flex()
      .w_full()
      .child(h_flex().px(16).pt(10).gap(8).flex_wrap().items_center()
        .child(div().text_size(12).font_medium().text_color(t.muted).child(`${title} options`))
        .child(div().text_size(12).text_color(t.muted).child("仅影响当前布局。")))
      .child(this.rows(t, entries.map(([key, option]) => {
        const id = `st-opt-${key}`;
        const value = Object.hasOwn(active, key) ? active[key] : option.default;
        const availability = Object.hasOwn(unavailable, key) ? unavailable[key] : null;
        const blocked = availability?.blocked ?? {};
        const missing = [...new Set(Object.values(blocked).flat())].join(", ");
        const description = [option.description, missing && `Requires mod: ${missing}.`].filter(Boolean).join(" ");
        const isSwitch = option.kind === "switch";
        const choose = (value, cx) => change(key, () => isSwitch ? value === "on" : value, cx);
        if (isSwitch && !availability) {
          const control = this.toggle(t, id, value, (_e, cx) => change(key, (saved) => !(typeof saved === "boolean" ? saved : option.default), cx));
          return this.row(t, option.label, description, control);
        }
        const choices = isSwitch ? [{ value: "off", label: "关闭" }, { value: "on", label: "On" }] : option.choices;
        const control = this.layoutOptionPicker(t, id, choices, availability ? availability.active : value, choose, blocked);
        return this.row(t, option.label, description, control);
      })));
  }

  layoutOptionPicker(t, id, choices, selected, choose, blocked) {
    return h_flex()
      .max_w(256)
      .flex_wrap()
      .p(2)
      .gap(2)
      .rounded(8)
      .border_1()
      .border_color(t.border)
      .bg(t.background)
      .children(
        choices.map(({ value, label }, index) => {
          const enabled = !Object.hasOwn(blocked, value);
          return div()
            .id(`${id}-${index}`)
            .max_w(240)
            .truncate()
            .tooltip(label)
            .px(12)
            .py(4)
            .rounded(6)
            .text_size(13)
            .when(selected === value, (el) => el.bg(t.raised).text_color(t.foreground).border_1().border_color(t.border))
            .when(selected !== value, (el) => el.text_color(enabled ? t.muted : t.dim))
            .when(enabled, (el) => el.cursor_pointer()
              .when(selected !== value, (el) => el.hover((s) => s.text_color(t.foreground)))
              .on_click((_e, cx) => choose(value, cx)))
            .child(label);
        }),
      );
  }

  segmented(t, id, options, current, select) {
    return h_flex()
      .p(2)
      .gap(2)
      .rounded(8)
      .border_1()
      .border_color(t.border)
      .bg(t.background)
      .children(
        options.map(([value, label]) =>
          div()
            .id(`${id}-${label}`)
            .px(12)
            .py(4)
            .rounded(6)
            .text_size(13)
            .cursor_pointer()
            .when(current === value, (el) => el.bg(t.raised).text_color(t.foreground).border_1().border_color(t.border))
            .when(current !== value, (el) => el.text_color(t.muted).hover((s) => s.text_color(t.foreground)))
            .on_click((_e, cx) => select(value, cx))
            .child(label),
        ),
      );
  }

  appearancePicker(t) {
    return this.segmented(t, "st-ap", APPEARANCES, this.person.appearance ?? null, (value, cx) =>
      this.change((p) => {
        if (value === null) delete p.appearance;
        else p.appearance = value;
      }, cx),
    );
  }

  themePicker(t, light) {
    const s = settings();
    const current = light ? s.theme_light : s.theme_dark;
    return h_flex()
      .max_w_full()
      .flex_wrap()
      .gap(6)
      .children(
        // A theme named like a layout (themes/win98.json) is that layout's own.
        themes()
          .filter((x) => Boolean(x.light) === light && (x.name === shared("layout") || !layouts().includes(x.name)))
          .map(({ name, colors: c }) => {
          const on = name === current;
          const label = ({ graphite: "石墨灰", ink: "墨色", moss: "苔绿", paper: "纸白", "atom-one-dark": "Atom One Dark", win98: "Windows98" })[name] ?? name.replace(/[-_]+/g, " ").replace(/(^|\s)\p{L}/gu, initial => initial.toUpperCase());
          const dot = (color) => div().w(6).h(6).rounded(3).bg(color);
          return this.pickerTile(t, on)
            .id(`st-t-${name}`)
            .role("button")
            .accessibility_label(label)
            .aria_selected(on)
            .tooltip(label)
            .w(90)
            .on_click((_e, cx) => {
              run("app.theme", { name });
              cx.notify();
            })
            .child(
              v_flex()
                .h(30)
                .w_full()
                .p(5)
                .justify_end()
                .gap(3)
                .rounded(6)
                .border_1()
                .border_color(t.border)
                .bg(c.background)
                .child(div().h(3).w(36).rounded(2).bg(c.terminal_foreground))
                .child(h_flex().gap(4).child(dot(c.accent)).child(dot(c.ansi1)).child(dot(c.ansi2)).child(dot(c.ansi3)).child(dot(c.ansi5))),
            )
            .child(
              div().w_full().truncate().text_center().text_size(11).text_color(on ? t.foreground : t.muted).child(label),
            );
        }),
      );
  }

  // The font in use, written in itself; a click opens the list.
  fontButton(t, which, family, def) {
    const open = this.picking === which;
    const trigger = div()
      .id(`st-f-${which}`)
      .w(200)
      .max_w_full()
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
      this.row(
        t,
        title,
        own(which, family, def) ? "此布局使用自己的样式，你的选择将在其他布局中生效。" : null,
        h_flex()
          .max_w_full()
          .flex_wrap()
          .gap(8)
          .items_center()
          .child(this.fontButton(t, which, family, def))
          // The panels' text follows zoom: they size their rows to it.
          .when(Boolean(sizeKey), (el) => el.child(this.stepper(t, `st-${sizeKey}`, `${Math.round(sizeNow)}`, (_e, cx) => step(sizeKey, sizeNow, -1, min, max, cx), (_e, cx) => step(sizeKey, sizeNow, 1, min, max, cx)))),
      );
    const typography = [
      this.row(
        t,
        "界面缩放",
        "调整终端、面板和文字的整体大小。",
        h_flex()
          .gap(8)
          .items_center()
          .child(this.stepper(t, "st-zoom", `${Math.round(s.zoom * 100)}%`, () => run("app.zoom_out"), () => run("app.zoom_in")))
          .child(this.button(t, "st-zoom-reset", "重置", () => run("app.zoom_reset"))),
      ),
      fontRow("font", "font_size", "终端字体", s.font_family, DEFAULT_FONT, s.font_size, 8, 32),
      this.row(
        t,
        "终端字体粗细",
        own("font_weight", s.font_weight, 500) ? "此布局使用自己的样式，你的选择将在其他布局中生效。" : `粗体字重为 ${s.font_weight_bold ?? 700}，可在 settings.json 中调整 font_weight_bold。`,
        this.stepper(t, "st-font_weight", `${s.font_weight}`, (_e, cx) => step("font_weight", s.font_weight, -100, 100, 900, cx), (_e, cx) => step("font_weight", s.font_weight, 100, 100, 900, cx)),
      ),
      ...[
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
      }),
      fontRow("ui_font", "ui_font_size", "界面字体", s.ui_font_family, DEFAULT_UI_FONT, s.ui_font_size, 10, 20),
    ];
    return v_flex()
      .w_full()
      .gap(26)
      .child(this.layoutPicker(t, cx))
      .child(this.group(t, "主题", [
        this.row(t, "外观", "选择亮色、深色或跟随系统。", this.appearancePicker(t)),
        this.row(t, "深色", null, this.themePicker(t, false)),
        this.row(t, "浅色", null, this.themePicker(t, true)),
      ], "每种布局可分别设置浅色和深色主题。"))
      .child(this.group(t, "大小与字体", typography));
  }

  keyboard(t) {
    const choices = [
      ["auto", "自动（美式键盘使用 Alt）"],
      ["on", "Alt"],
      ["off", "输入字符"],
      ["left", "左 Option 键作为 Alt"],
      ["right", "右 Option 键作为 Alt"],
    ];
    const rows = choices.map(([value, label], i) => {
      const on = (this.person.option_as_alt ?? "auto") === value;
      return h_flex()
        .id(`st-option-${value}`)
        .gap(10)
        .min_h(52)
        .px(16)
        .py(12)
        .items_center()
        .when(i === 0, (el) => el.rounded_t(10))
        .when(i === choices.length - 1, (el) => el.rounded_b(10))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.change((p) => { p.option_as_alt = value; }, cx))
        .child(div().text_color(on ? t.accent : t.muted).child(on ? "◉" : "○"))
        .child(div().text_size(13.5).text_color(t.foreground).child(label));
    });
    return this.group(t, "Option 键", rows, "选择 Option 键用于终端快捷键，或输入重音和特殊字符。");
  }

  // Machines -------------------------------------------------------------

  async loadMachines() {
    if (this.machineLoading) return;
    this.machineLoading = true;
    if (window()?.platform === "windows") {
      try {
        const w = await exec("wsl.exe", ["--list", "--quiet"]);
        if (w.code !== 0) throw new Error(w.stderr || w.stdout || `wsl.exe exited with ${w.code}`);
        this.wslListError = null;
        this.wslDistros = w.stdout
          .split(/\r?\n/)
          .map((s) => s.replace(/\0/g, "").trim())
          .filter((s, i, all) => s && !["docker-desktop", "docker-desktop-data"].includes(s.toLowerCase()) && all.findIndex((d) => d.toLowerCase() === s.toLowerCase()) === i);
      } catch (e) { this.wslListError = `Couldn't list WSL distros: ${String(e)}`; }
    }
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
    const controls = h_flex().max_w_full().flex_wrap().gap(6).items_center();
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
    const row = v_flex().w_full().min_h(52).px(16).py(12).gap(8)
      .child(h_flex().gap(10).items_center().flex_wrap()
        .child(div().w(7).h(7).flex_none().rounded(4).bg(color))
        .child(v_flex().flex_grow(1).flex_basis(130).min_w(0).gap(3)
          .child(div().text_size(13.5).text_color(t.foreground).child(m.name))
          .child(div().text_size(12).line_height("17px").text_color(t.muted).child(`${m.target ?? ""} · ${state} · ${m.version ? `hc ${m.version}` : "hc 版本未知"}`)))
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
          .child(this.copyCommandButton(t, `st-m-login-copy-${m.name}`, command))));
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

  selectWsl(value, cx) {
    const now = this.person.wsl ?? null;
    this.picking = null;
    this.handle.focus();
    if (now === value) {
      cx.notify();
      return;
    }
    // Saved at once: the next start applies it, and Setup installs hc or offers a retry there.
    this.change((p) => {
      if (value === null) delete p.wsl;
      else p.wsl = value;
    }, cx);
  }

  wslButton(t) {
    const open = this.picking === "wsl";
    const label = this.person.wsl ? `${this.person.wsl} (WSL)` : "Windows";
    const trigger = h_flex()
      .id("st-wsl-button")
      .min_w(140)
      .px(12)
      .py(5)
      .gap(8)
      .items_center()
      .justify_between()
      .rounded(7)
      .border_1()
      .border_color(open ? t.accent : t.border)
      .bg(t.raised)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .child(div().text_size(13).text_color(t.foreground).child(label))
      .child(svg("mods/workspace-chrome/chevron-down.svg").size(12).text_color(t.muted));
    trigger.on_click((_e, cx) => {
      this.picking = open ? null : "wsl";
      if (open) this.handle.focus();
      cx.notify();
    });
    return Popup.new("st-wsl-popover", trigger)
      .when(open, (el) => el.content(this.wslList(t)));
  }

  wslList(t) {
    const now = this.person.wsl ?? null;
    const distros = [...this.wslDistros];
    if (now && !distros.includes(now)) distros.unshift(now);
    const choices = [[null, "Windows"], ...distros.map((d) => [d, `${d} (WSL)`])];
    return v_flex()
      .id("st-wsl-list")
      .min_w(140)
      .mt(4)
      .p(4)
      .rounded(8)
      .border_1()
      .border_color(t.border)
      .bg(t.popover)
      .shadow_md()
      .children(
        choices.map(([value, label]) => {
          const on = now === value;
          return h_flex()
            .id(`st-wsl-${value ?? "windows"}`)
            .px(10)
            .py(6)
            .gap(12)
            .items_center()
            .justify_between()
            .rounded(6)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => this.selectWsl(value, cx))
            .child(div().text_size(13).text_color(on ? t.foreground : t.muted).child(label))
            .when(on, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(12).text_color(t.accent)));
        }),
      );
  }

  machines(t) {
    const version = updates().core.version;
    const activeWsl = settings()?.wsl ?? null;
    const selectedWsl = this.person.wsl ?? null;
    const hasWsl = window()?.platform === "windows" && (this.wslDistros.length > 0 || Boolean(selectedWsl) || Boolean(activeWsl));
    const connected = Boolean(version);
    const pendingRestart = hasWsl && selectedWsl !== activeWsl;
    const localAbout = `${activeWsl ? `WSL (${activeWsl}) · ` : ""}${connected || !hasWsl ? "已连接 · " : ""}${version ? `hc ${version}` : "hc 版本未知"}${pendingRestart ? ` · 重启以切换至 ${selectedWsl ?? "Windows"}` : ""}`;
    const restartBtn = div()
      .id("st-wsl-restart")
      .px(12)
      .py(5)
      .rounded(7)
      .cursor_pointer()
      .bg(t.accent)
      .text_color(t.accent_foreground)
      .text_size(13)
      .font_semibold()
      .hover((s) => s.opacity(0.9))
      .on_click(() => run("app.restart"))
      .child("Restart");
    const statusDot = div().w(7).h(7).rounded(4).bg(t.ansi2);
    const localControl = hasWsl
      ? h_flex()
          .gap(8)
          .items_center()
          .child(this.wslButton(t))
          .when(pendingRestart, (el) => el.child(restartBtn))
          .when(connected, (el) => el.child(statusDot))
      : statusDot;
    const rows = [
      this.row(t, "本机", localAbout, localControl).id("st-local-machine"),
      ...(hasWsl && this.wslListError ? [this.row(t, "WSL", this.wslListError, div())] : []),
      ...(this.machineList ?? []).map((m) => this.machineRow(t, m, version)),
    ];
    const footer = v_flex().w_full().min_h(52).px(16).py(12).gap(8).justify_center()
      .when(this.machineList === null && !this.machineError, (el) => el.child(h_flex().gap(8).items_center().child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900)).child(div().text_size(12).text_color(t.muted).child("正在读取主机…"))))
      .when(this.machineList?.length === 0, (el) => el.child(div().text_size(12).text_color(t.muted).child("暂无其他主机。")))
      .when(Boolean(this.machineError), (el) => el.child(div().text_size(12).text_color(t.blocked).child(this.machineError)))
      .when(Boolean(this.machineNotice), (el) => el.child(div().text_size(12).text_color(t.ansi2).child(this.machineNotice)))
      .child(h_flex().child(this.button(t, "st-m-add", "添加主机", () => run("mod.open", { name: "machine-add" }))));
    return this.group(t, "主机", [...rows, footer], "通过 SSH 连接其他主机。断开连接后，远端终端仍可继续运行。");
  }

  // Alerts ---------------------------------------------------------------

  alerts(t) {
    const sounds = this.person.sounds ?? {};
    const on = sounds.enabled !== false;
    const file = (f) => (f ? f.split(/[\\/]/).pop() : "Herdr 提示音");
    return this.group(t, "声音", [
      this.row(
          t,
          "播放提示音",
          "代理需要你处理，或在你离开时完成任务，多点终端会播放提示音。窗口角落也会显示通知。",
          this.toggle(t, "st-sounds", on, (_e, cx) => this.change((p) => (p.sounds = { ...(p.sounds ?? {}), enabled: !on }), cx)),
      ),
      this.row(t, "代理需要你处理", file(sounds.blocked), this.button(t, "st-play-blocked", "播放", () => playSound("blocked"))),
      this.row(t, "代理已完成", file(sounds.done), this.button(t, "st-play-done", "播放", () => playSound("done"))),
    ], "要使用自定义提示音，可以让代理在 settings.json 中将 sounds.done 和 sounds.blocked 指向 MP3 文件。");
  }

  // Updates --------------------------------------------------------------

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
    const result = transferring ? null : u.checking ? "正在查询最新版本…"
      : u.check_failed || u.error ? "检查更新失败，请重试。"
      : u.checked ? ((a.available || a.ready || c.ready ? "" : "已是最新版本。") + `上次检查：${at(u.checked)}`)
      : mode === "off" ? "已关闭自动检查。" : "尚未检查更新。";
    const primary = (id, label, f) =>
      div().id(id).px(12).py(5).rounded(7).cursor_pointer().bg(t.accent).text_color(t.accent_foreground).text_size(13).font_semibold().hover((s) => s.opacity(0.9)).on_click(f).child(label);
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
          }, cx))),
        this.row(t, "检查更新", result, !u.checking && !transferring
          ? this.button(t, "st-check-updates", u.check_failed || u.error ? "重试" : "立即检查", () => run("app.check_updates"))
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
  }


  copyCommandButton(t, id, command) {
    return this.button(t, id, this.copiedCommand === command ? "已复制" : "复制", (_e, cx) => {
      cx.write_to_clipboard(command);
      this.copiedCommand = command;
      cx.notify();
    });
  }

  async vmCommand(action, ...args) {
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

  openVirtualMachine(cx) {
    this.readResources(cx);
    this.refreshImage(cx);
  }

  desktopBusy() {
    return this.desktop?.status === "installing" || ["installing", "uninstalling"].includes(this.desktop?.cindy?.status);
  }

  // The VM owns the job. Reopening Settings only checks its progress.
  refreshDesktop(cx, action = "status") {
    if (this.desktopRequest || this.resources?.vmStatus !== "Running") return;
    const cindy = CINDY_INSTALLS.find(item => item.action === action);
    const update = action === "update-cindy";
    const remove = action === "uninstall-cindy";
    const previous = this.desktop?.cindy;
    if (action !== "status" && (this.resourceBusy || this.desktopBusy())) return;
    if (action === "install" && !["missing", "error"].includes(this.desktop?.status)) return;
    if ((cindy || remove || update) && this.desktop?.status !== "installed") return;
    if (update && (previous?.status !== "installed" || !previous.edition)) return;
    if (cindy && previous?.status === "installed" && (!previous.edition || previous.edition === cindy.edition)) return;
    if (remove && (previous?.status !== "installed" || this.cindyConfirmation !== previous)) return;
    this.cindyConfirmation = null;
    this.desktopRequest = true;
    if (action === "install") this.desktop = { status: "installing", message: "正在准备安装…" };
    if (cindy) this.desktop.cindy = { status: "installing", message: `正在准备${cindy.label}…` };
    if (update) this.desktop.cindy = { status: "installing", message: "正在检查 Cindy 更新…" };
    if (remove) this.desktop.cindy = { status: "uninstalling", message: "正在卸载 Cindy…" };
    cx.notify();
    cx.spawn(async cx => {
      try {
        const wasBusy = this.desktopBusy();
        this.desktop = await this.vmCommand("desktop", action);
        if (wasBusy && !this.desktopBusy() && this.desktop.status === "installed") this.readResources(cx);
      } catch (e) {
        if (cindy || remove || update) this.desktop.cindy = previous?.status === "installed"
          ? { ...previous, message: e.message } : { status: "error", message: e.message };
        else this.desktop = { status: action === "install" ? "error" : "unavailable", message: e.message };
      } finally {
        this.desktopRequest = false;
        cx.notify();
      }
    });
  }

  desktopRow(t, busy) {
    const row = (detail, action = div()) => this.row(t, "桌面环境", detail, action);
    if (this.resources?.vmStatus !== "Running") return row(this.resources ? "启动虚拟机后可安装和查看桌面。" : null);
    const { status, message } = this.desktop ?? {};
    if (status === "installed") {
      return row("Xfce 已安装", busy ? div() :
        this.button(t, "st-vm-desktop-view", "查看桌面", () => openVmDesktop()));
    }
    if (status === "installing") {
      return row(message || "正在安装桌面组件…", div().text_size(13).text_color(t.dim).child("安装中"));
    }
    if (!status || this.desktopRequest) return row("正在检查桌面环境…");
    if (status === "unavailable") {
      return row(message, this.button(t, "st-vm-desktop-refresh", "重新检查", (_e, cx) => this.refreshDesktop(cx)));
    }
    return row(message || "安装轻量级 Xfce 桌面，需预留 2 GiB 空间。", busy ? div() :
      this.button(t, "st-vm-desktop-install", status === "error" ? "重试安装" : "安装",
        (_e, cx) => this.refreshDesktop(cx, "install")));
  }

  cindyRow(t, busy) {
    const row = (detail, action = div()) => this.row(t, "Cindy 桌面版", detail, action);
    if (this.resources?.vmStatus !== "Running") return row(this.resources ? "启动虚拟机后可安装。" : null);
    if (this.desktop?.status !== "installed") return row(this.desktop ? "请先安装桌面环境。" : null);
    const job = this.desktop.cindy;
    if (job?.status === "installing" || job?.status === "uninstalling") {
      const label = job.status === "uninstalling" ? "卸载" : "安装";
      return row(job.message || `正在${label} Cindy…`, div().text_size(13).text_color(t.dim).child(label + "中"));
    }
    const detail = job?.message ?? "未安装";
    if (busy) return row(detail);
    const actions = h_flex().flex_wrap().gap(8);
    const installed = job?.status === "installed";
    if (installed && this.cindyConfirmation === job) {
      return row("卸载 Cindy？个人配置和数据将保留。", actions
        .child(this.button(t, "st-vm-cindy-cancel", "取消", (_e, cx) => { this.cindyConfirmation = null; cx.notify(); }))
        .child(this.button(t, "st-vm-cindy-confirm", "确认卸载", (_e, cx) => this.refreshDesktop(cx, "uninstall-cindy")).text_color(t.blocked)));
    }
    const uninstall = () => this.button(t, "st-vm-uninstall-cindy", "卸载", (_e, cx) => {
      this.cindyConfirmation = job;
      cx.notify();
    });
    if (installed && !job.edition) return row(detail, uninstall());
    if (installed) actions.child(this.button(t, "st-vm-update-cindy", "更新", (_e, cx) => this.refreshDesktop(cx, "update-cindy")));
    return row(detail, actions.children(CINDY_INSTALLS.map(({ edition, action, label }) =>
      installed && job.edition === edition ? uninstall()
        : this.button(t, "st-vm-" + action, label, (_e, cx) => this.refreshDesktop(cx, action)))));
  }

  refreshImage(cx, operation) {
    if (this.imageRequest) return;
    this.imageRequest = true;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const job = operation
          ? await this.vmCommand("begin-image", operation, this.imageJob?.digest ?? "")
          : await this.vmCommand("image-status");
        if (job.status === "updated" && this.imageJob?.status === "configuring") this.readResources(cx);
        this.imageJob = job;
      } catch (e) { this.imageJob = { status: "error", message: e.message }; }
      finally { this.imageRequest = false; cx.notify(); }
    });
  }

  imageSettings(t) {
    const job = this.imageJob ?? {};
    const busy = this.imageRequest || job.status === "running" || this.resourceBusy === "apply" || this.desktopBusy();
    const confirm = job.status === "available" && !this.imageLater && !this.desktopBusy();
    const description = {
      running: job.message || "正在准备更新…",
      available: "新镜像已下载并通过校验。",
      updated: "镜像已更新，用户主目录和项目挂载已恢复。",
      current: "当前虚拟机已使用这个版本的镜像。",
      configuring: Date.now() - job.timestamp < 90000 ? "正在重新应用当前账号的代理和终端凭据…" : "账号配置尚未完成，将自动重试。也可以重新打开客户端检查登录状态。",
      error: job.message,
    }[job.status] ?? "从服务器下载最新的 Ubuntu 基础镜像。";
    const button = busy || confirm || (job.status === "configuring" && Date.now() - job.timestamp < 90000) ? div() : job.status === "configuring"
      ? this.button(t, "st-image-restart", "重新打开", () => run("app.restart"))
      : this.button(t, "st-image-update", "更新镜像", (_e, cx) => {
          this.imageLater = false;
          this.refreshImage(cx, "download");
        });
    const rows = [this.row(t, "Ubuntu 镜像", description, button)];
    if (confirm) {
      rows.push(v_flex().w_full().px(16).py(12).gap(8)
        .child(div().text_size(12.5).text_color(t.muted).child("重建会停止当前账号的虚拟机和终端任务。用户主目录和项目挂载会迁入新系统，另行安装的系统软件需要重新安装。请先保存工作。"))
        .child(h_flex().flex_wrap().justify_end().gap(8)
          .child(this.button(t, "st-image-later", "稍后", (_e, cx) => { this.imageLater = true; cx.notify(); }))
          .child(this.button(t, "st-image-apply", "重建并迁移", (_e, cx) => this.refreshImage(cx, "apply")))));
    }
    return this.group(t, "系统镜像", rows);
  }

  readResources(cx) {
    if (this.resourceBusy) return;
    this.resourceBusy = "read";
    this.resourceError = "";
    cx.spawn(async cx => {
      try {
        this.resources = await this.vmCommand("disk-info");
        if (this.resourceInputs) {
          for (const { key } of VM_ALLOCATIONS) this.resourceInputs[key].set_value(String(this.resources[key]));
          this.resourceInputs.cpus.focus();
        } else if (this.sizeInput && !this.resources.pendingGiB) this.sizeInput.focus();
        if (!this.resizeAction && this.resources.vmStatus === "Running") this.refreshDesktop(cx);
        else this.desktop = null;
      }
      catch (e) { this.resources = null; this.resourceError = e.message; }
      finally { this.resourceBusy = null; cx.notify(); }
    });
  }

  applySize(cx) {
    const info = this.resources;
    if (this.resourceBusy || !this.resizeAction || !info) return;
    let target;
    if (this.resourceInputs) {
      const changes = {};
      for (const { key, max, unit, label } of VM_ALLOCATIONS) {
        const value = this.resourceInputs[key].value().trim();
        if (value === String(info[key])) continue;
        if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > info[max]) {
          this.resourceError = `${label}须为整数，范围为 1 至 ${info[max]} ${unit}。`;
          this.resourceInputs[key].focus();
          cx.notify();
          return;
        }
        changes[key] = Number(value);
      }
      if (!Object.keys(changes).length) return this.close();
      target = JSON.stringify(changes);
    } else {
      target = String(info.pendingGiB || this.sizeInput.value()).trim();
      const size = Number(target);
      if (!/^[1-9][0-9]*$/.test(target) || !Number.isSafeInteger(size * 1024 ** 3) || (!info.pendingGiB && size <= info.capacityGiB)) {
        this.resourceError = "目标容量须为大于当前容量的整数。";
        cx.notify();
        return;
      }
    }
    this.resourceBusy = "apply";
    this.resourceError = "";
    cx.notify();
    cx.spawn(async cx => {
      try {
        let result;
        if (this.resourceInputs) {
          const vmTabs = new Set(spaces().filter(s => s.ubuntu).flatMap(s => s.tabs.map(t => t.id)));
          // Guest-only tabs omit location; mixed tabs explicitly mark their Mac panes.
          const guestPanes = Object.fromEntries(panes().filter(p => vmTabs.has(p.tab) && p.location !== "local" && p.terminal)
            .map(p => [p.pane, p.terminal]));
          result = await this.vmCommand(this.resizeAction, target, info.vmStatus, JSON.stringify(guestPanes));
        } else {
          result = await this.vmCommand("resize-disk", target);
        }
        notify({ title: this.resourceInputs ? `虚拟机已配置 ${allocationSummary(result)}` : `扩容完成，当前容量 ${result.capacityGiB} GiB` });
        this.close();
      } catch (e) {
        this.resourceError = e.message;
        try { this.resources = await this.vmCommand("disk-info"); } catch { this.resources = null; }
      } finally {
        setShared("duodian.disk-revision", Date.now());
        this.resourceBusy = null;
        cx.notify();
      }
    });
  }

  manageMappings(cx, action, location) {
    if (this.mappingBusy) return;
    this.mappingBusy = true;
    this.mappingError = "";
    cx.notify();
    cx.spawn(async cx => {
      try {
        if (action === "add-mapping" && !location) {
          location = await pickFolder({ prompt: "选择要映射的 Mac 文件夹" });
          if (!location) return;
        }
        this.mappingRows = await this.vmCommand(action, ...(location ? [location] : []));
        this.mappingsLoaded = true;
      } catch (e) {
        this.mappingError = e.message;
      } finally {
        this.mappingBusy = false;
        cx.notify();
      }
    });
  }

  directoryMappingsDialog(t) {
    const panel = v_flex().id("st-mappings-dialog").track_focus(this.handle)
      .w_full().p(20).gap(12).rounded(10).overflow_hidden().bg(t.popover).text_color(t.foreground)
      .child(div().font_semibold().text_size(16).child("目录映射"));
    if (this.mappingRows.length) {
      const list = v_flex().id("st-mapping-list").max_h(260).overflow_y_scrollbar();
      for (const [i, m] of this.mappingRows.entries()) {
        list.child(h_flex().items_center().gap(8).py(8).border_b(1).border_color(t.border)
          .child(v_flex().flex_1().min_w(0).gap(4)
            .child(div().truncate().text_size(13).child("Mac　" + m.location).tooltip(m.location))
            .child(div().truncate().text_size(12.5).text_color(t.muted)
              .child("Ubuntu　" + m.guestPath + (m.mounted ? "" : "（未挂载）")).tooltip(m.guestPath)))
          .when(!this.mappingBusy && !m.mounted, el => el.child(this.button(t, "st-map-retry-" + i, "重试", (_e, cx) => this.manageMappings(cx, "add-mapping", m.location))))
          .when(!this.mappingBusy, el => el.child(this.button(t, "st-map-remove-" + i, "移除", (_e, cx) => this.manageMappings(cx, "remove-mapping", m.location)))));
      }
      panel.child(list);
    } else if (this.mappingsLoaded && !this.mappingBusy) {
      panel.child(this.caption(t, "尚未添加目录映射。"));
    }
    if (this.mappingBusy) panel.child(this.caption(t, "正在处理目录映射…"));
    if (this.mappingError) panel.child(this.caption(t, this.mappingError).text_color(t.blocked));
    return panel.child(h_flex().gap(8).justify_end()
      .child(this.button(t, "st-map-close", "关闭", () => this.close()))
      .when(!this.mappingBusy, el => el.child(this.mappingsLoaded
        ? this.button(t, "st-map-add", "添加目录", (_e, cx) => this.manageMappings(cx, "add-mapping"))
        : this.button(t, "st-map-refresh", "重试", (_e, cx) => this.manageMappings(cx, "list-mappings")))));
  }

  capacityDialog(t) {
    const info = this.resources;
    const allocation = this.resizeAction === "resize-resources";
    const pending = !allocation && info?.pendingGiB;
    const applying = this.resourceBusy === "apply";
    const panel = v_flex().id("st-vm-dialog").track_focus(this.handle)
      .w_full().p(20).gap(12).rounded(10).overflow_hidden().bg(t.popover).text_color(t.foreground)
      .when(applying, el => el.on_action("overlay.close", (_e, cx) => cx.stop_propagation()))
      .child(div().text_size(16).font_semibold().child(allocation ? "调整 CPU 和内存" : "虚拟磁盘扩容"));
    if (info) {
      panel.child(div().text_size(12.5).text_color(t.muted).child(allocation
        ? `当前分配 ${allocationSummary(info)}`
        : diskSummary(info)));
      if (!applying) {
        const input = state => Input.new(state).w_full().h(36).px(10).rounded(7)
          .border_1().border_color(t.input).bg(t.background).text_size(13).text_color(t.foreground);
        if (allocation) {
          panel.child(h_flex().w_full().gap(12).children(VM_ALLOCATIONS.map(({ key, label, max, unit }) =>
            v_flex().flex_1().min_w(0).gap(6)
              .child(div().text_size(13).child(label))
              .child(input(this.resourceInputs[key]))
              .child(div().text_size(12).text_color(t.muted).child(`1 至 ${info[max]} ${unit}`)))));
        } else {
          const label = pending ? `目标总容量 ${pending} GiB` : "目标总容量（GiB）";
          panel.child(v_flex().gap(6).child(div().text_size(13).child(label))
            .when(!pending, el => el.child(input(this.sizeInput))));
        }
      }
      const hint = applying
        ? (allocation ? "正在应用 CPU 和内存设置…" : "正在扩容并验证 Ubuntu 根分区…")
        : allocation && info.vmStatus === "Stopped" ? "下次启动虚拟机时生效。"
        : allocation ? "虚拟机将重启一次，工作区和分屏会保留。终端任务会中断，桌面应用会关闭。请先保存工作。"
        : "虚拟机会重启，正在运行的终端任务会中断。请先保存工作。";
      panel.child(div().text_size(12.5).line_height("18px").text_color(t.muted).child(hint));
    } else if (this.resourceBusy) {
      panel.child(div().text_size(13).text_color(t.muted).child("正在读取配置…"));
    }
    if (this.resourceError) panel.child(div().text_size(12.5).text_color(t.blocked).child(this.resourceError));
    const confirm = allocation ? (info?.vmStatus === "Stopped" ? "保存" : "重启并应用") : pending ? "继续扩容" : "重启并扩容";
    if (!applying) panel.child(h_flex().pt(4).gap(8).justify_end()
      .child(this.button(t, "st-vm-cancel", "取消", () => this.close()))
      .when(!this.resourceBusy, el => el.child(info
        ? this.button(t, "st-vm-confirm", confirm, (_e, cx) => this.applySize(cx)).bg(t.solid).text_color(t.solid_foreground).hover(s => s.bg(t.solid).opacity(0.88))
        : this.button(t, "st-vm-retry", "重试", (_e, cx) => this.readResources(cx)))));
    return panel;
  }

  sshAgentRow(t, agent, busy) {
    const pending = this.resourceBusy === "ssh-agent";
    const detail = {
      off: "开启后，登录时自动将当前虚拟机的密钥加载到 Mac 的 SSH Agent。",
      loaded: "已加载到 Mac 的 SSH Agent",
      missing: "当前密钥尚未加载",
      unavailable: "暂时无法连接 Mac 的 SSH Agent",
      "invalid-key": "请检查虚拟机密钥文件及其权限",
      failed: "密钥加载失败",
      "remove-failed": "密钥尚未从 SSH Agent 移除",
    };
    const change = (enable, cx) => {
      if (busy || this.resourceBusy) return;
      this.resourceBusy = "ssh-agent";
      this.agentError = "";
      cx.notify();
      cx.spawn(async cx => {
        try { this.resources.sshAgent = await this.vmCommand("ssh-agent", enable ? "enable" : "disable"); }
        catch (e) { this.agentError = e.message; }
        finally { this.resourceBusy = null; cx.notify(); }
      });
    };
    const retry = !busy && !["off", "loaded"].includes(agent.status);
    return this.row(t, "自动加载 SSH 密钥", pending ? "正在更新…" : this.agentError || detail[agent.status],
      h_flex().items_center().gap(10)
        .when(retry, el => el.child(this.button(t, "st-vm-agent-retry", "重试", (_e, cx) => change(agent.enabled, cx))))
        .child(this.toggle(t, "st-vm-agent", agent.enabled, (_e, cx) => change(!agent.enabled, cx))));
  }

  sshRows(t, info, busy) {
    const agent = info?.sshAgent ? [this.sshAgentRow(t, info.sshAgent, busy)] : [];
    if (!info?.sshCommand) {
      return [this.row(t, "SSH 连接", info ? "启动虚拟机后可查看连接命令。" : null, div()), ...agent];
    }
    const rows = [this.row(t, info.sshPort ? `SSH 连接 · ${info.sshTarget ?? "127.0.0.1"}:${info.sshPort}` : "SSH 连接",
      info.sshCommand, this.copyCommandButton(t, "st-vm-ssh-copy", info.sshCommand).tooltip("复制命令，在 Mac 终端运行")), ...agent];
    if (!info.sshPort) return rows;
    if (info.sshAlias) {
      const command = "ssh duodian-vm";
      rows.push(this.row(t, "SSH 别名", command, this.copyCommandButton(t, "st-vm-ssh-alias-copy", command)));
    } else {
      rows.push(this.row(t, "SSH 别名", "duodian-vm",
        this.button(t, "st-vm-ssh-alias", "启用别名", (_e, cx) => {
          if (busy) return;
          this.resourceBusy = "ssh";
          this.sshError = "";
          cx.spawn(async cx => {
            try {
              await this.vmCommand("enable-ssh-alias");
              this.resources = await this.vmCommand("disk-info");
            } catch (e) { this.sshError = e.message; }
            finally { this.resourceBusy = null; cx.notify(); }
          });
        }).tooltip("将 ssh duodian-vm 添加到 Mac 的 ~/.ssh/config")));
      if (this.sshError) rows.push(this.caption(t, this.sshError).text_color(t.blocked));
    }
    return rows;
  }

  virtualMachine(t) {
    const info = this.resources;
    const openForm = dialog => openOverlay({ mod: "frame-settings", kind: "dialog",
      modal: true, width: dialog === "directory-mappings" ? 540 : 390, props: { dialog } });
    const imageBusy = ["running", "configuring"].includes(this.imageJob?.status) || (this.imageJob?.status === "available" && !this.imageLater);
    const busy = this.resourceBusy || imageBusy || this.desktopBusy();
    const reading = this.resourceBusy === "read" ? "正在读取配置…" : null;
    const canAdjust = !busy && !info?.pendingGiB && ["Running", "Stopped"].includes(info?.vmStatus);
    const allocationAction = canAdjust && VM_ALLOCATIONS.every(({ key, max }) => info[key] && info[max])
      ? this.button(t, "st-vm-resources", "调整", () => openForm("resize-resources")) : div();
    const diskAction = busy ? div() : info
      ? this.button(t, "st-vm-grow", info.pendingGiB ? "继续扩容" : "扩容", () => openForm("resize-disk"))
      : this.button(t, "st-vm-refresh", "重试", (_e, cx) => this.readResources(cx));
    const resources = this.group(t, "虚拟机资源", [
      this.row(t, "CPU 和内存", info?.cpus && info.memoryGiB ? `当前分配 ${allocationSummary(info)}` : reading, allocationAction),
      this.row(t, "虚拟磁盘", info ? diskSummary(info) : reading, diskAction),
      this.desktopRow(t, busy),
      this.cindyRow(t, busy),
      this.row(t, "目录映射", "在虚拟环境中读写选定的 Mac 文件夹。",
        this.button(t, "st-vm-mappings", "管理", (_e, cx) => {
          cx.stop_propagation();
          openForm("directory-mappings");
        })).id("st-vm-mappings-row").cursor_pointer().on_click(() => openForm("directory-mappings")),
    ]);
    if (this.resourceError) resources.child(this.caption(t, this.resourceError).text_color(t.blocked));
    const proxy = window()?.proxyStatus;
    const reconnect = proxy?.reconnecting
      ? div().text_size(13).text_color(t.dim).child("重连中…")
      : this.button(t, "st-vm-reconnect-proxy", "重连代理", () => run("app.reconnect_proxy"));
    return v_flex().w_full().gap(26)
      .child(resources)
      .child(this.group(t, "网络与连接", [
        this.row(t, "网络代理", proxy?.error ?? proxy?.label, reconnect),
        ...this.sshRows(t, info, busy),
      ]))
      .child(this.imageSettings(t));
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
      .child(paragraph("创建虚拟环境工作区时，可以选择 Mac 上的项目目录，在虚拟机终端中直接开发。"));
  }

  // ----------------------------------------------------------------------

  render(cx) {
    const t = theme();
    if (this.mappingRows) return this.directoryMappingsDialog(t);
    if (this.resizeAction) return this.capacityDialog(t);
    const u = updates();
    const waiting = Boolean(u.app.ready || (u.app.available && !(u.mode === "auto" && u.app.downloading)) || (u.core.ready && !u.core.managed));
    const viewport = globalThis.window.viewport_size();
    const zoom = settings().zoom;
    const compact = viewport.width / zoom < 700;
    const nav = v_flex()
      .min_h_full()
      .p(10)
      .gap(2)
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
            .hover((st) => st.bg(t.hover))
            .on_click((_e, cx) => {
              this.section = s.id;
              this.cindyConfirmation = null;
              if (s.id === "vm") this.openVirtualMachine(cx);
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
      .h(Math.max(1, Math.min(620, viewport.height * 0.85 / zoom - 2)))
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
      .child(div()
        .id("st-nav")
        .flex_none()
        .w(compact ? 148 : 190)
        .h_full()
        .min_h(0)
        .border_r(1)
        .border_color(t.border)
        .overflow_y_scrollbar()
        .child(nav.child(div().flex_1()).child(
          this.button(t, "st-feedback", "发送反馈", () => { closeOverlay(props()?.overlay); run("app.feedback"); }).whitespace_nowrap(),
        )))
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
                  .px(compact ? 14 : 28)
                  .py(compact ? 16 : 22)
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
