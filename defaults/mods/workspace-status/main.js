import { View, div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { appHome, readTextFile, exec, spaces, machines, agents, panes, theme, run, window, keys } from "herdr";

function hostCounts(allSpaces) {
  const hosts = new Map();
  const addHost = (id, name) => {
    if (!hosts.has(id)) hosts.set(id, { name, count: 0, needs: 0 });
    return hosts.get(id);
  };
  const local = addHost(null, "本机");
  const localPanes = new Set(panes().filter(pane => pane.location === "local").map(pane => pane.pane));
  for (const machine of machines()) {
    if (machine.name) addHost(machine.name, machine.name);
  }
  const bySpace = new Map();
  for (const space of allSpaces) {
    const id = space.ubuntu ? "vm:ubuntu" : space.machine ?? null;
    if (id) bySpace.set(space.id, addHost(id, space.ubuntu ? "虚拟环境" : id));
  }
  for (const agent of agents()) {
    const separator = agent.address.indexOf("/");
    const id = separator > 0 ? agent.address.slice(0, separator) : null;
    let host = bySpace.get(agent.space) ?? local;
    if (localPanes.has(agent.pane)) host = local;
    else if (id) host = addHost(id, id);
    host.count += 1;
    if (agent.status === "blocked") host.needs += 1;
  }
  if (!local.count) hosts.delete(null);
  return hosts;
}

function formatShortcut(keys, mac) {
  const labels = mac
    ? { control: "⌃", alt: "⌥", shift: "⇧", platform: "⌘", function: "Fn" }
    : { control: "Ctrl", alt: "Alt", shift: "⇧", platform: "Super", function: "Fn" };
  const modifier = new Map([
    ["ctrl", "control"], ["alt", "alt"], ["shift", "shift"], ["fn", "function"],
    ["cmd", "platform"], ["super", "platform"], ["win", "platform"],
    ["secondary", mac ? "platform" : "control"],
  ]);
  const keyLabels = new Map([...Object.entries(labels), ["escape", "Esc"], ["pageup", "Page Up"], ["pagedown", "Page Down"]]);
  const lowerAscii = text => text.replace(/[A-Z]/g, letter => letter.toLowerCase());

  return (keys ?? "").split(/\p{White_Space}+/u).filter(Boolean).map(stroke => {
    const parts = stroke.split("-");
    const held = new Set();
    let key;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const lower = lowerAscii(part);
      const mod = modifier.get(lower);
      if (mod) {
        held.add(mod);
      } else if (i === parts.length - 1) {
        if (/^[A-Z]$/.test(part)) held.add("shift");
        key = lower;
      } else if (parts[i + 1] === "" && stroke.endsWith("-")) {
        key = "-";
        break;
      } else if (parts[i + 1].length > 1 && parts[i + 1].startsWith(">")) {
        key = part;
        i++;
      } else {
        return stroke;
      }
    }
    // A modifier-only stroke presses the first held key in GPUI's priority order.
    if (key === undefined) {
      key = ["shift", "control", "alt", "platform", "function"].find(mod => held.has(mod));
      if (key === undefined) return stroke;
      held.delete(key);
    }
    const first = [...key][0] ?? "";
    const label = keyLabels.get(key) ?? first.toUpperCase() + key.slice(first.length);
    return [...Object.keys(labels).filter(mod => held.has(mod)).map(mod => labels[mod]), label].join(mac ? "" : " ");
  }).join(", ");
}

export default class WorkspaceStatus extends View {
  init(_props, cx) {
    this.usage = [];
    const refreshUsage = cx => {
      if (!window()?.proxyStatus || this.readingUsage) return;
      this.readingUsage = true;
      cx.spawn(async cx => {
        try {
          const profile = appHome();
          const runtime = JSON.parse(await readTextFile(profile + "/mods/lan-workspace/runtime.json"));
          const result = await exec(runtime.node, [runtime.ubuntu, profile, "agent-usage"], { timeout: 15000 });
          this.usage = result.code === 0 ? JSON.parse(result.stdout) : [];
        } catch { this.usage = []; }
        finally { this.readingUsage = false; cx.notify(); }
      });
    };
    refreshUsage(cx);
    cx.timer.every(120000, refreshUsage);
  }

  // The palette key as actually bound, not a hardcoded one; without a
  // binding the hint stays useful ("命令面板") instead of lying.
  hint(t) {
    const b = keys().find((k) => k.section === "global" && k.action === "app.palette");
    const key = formatShortcut(b?.keys, window()?.platform === "macos");
    return key ? `${key}  命令面板` : "命令面板";
  }

  render() {
    const t = theme();
    const win = window();
    const proxy = win?.proxyStatus;
    const localIcon = win?.platform === "macos" ? "apple" : "monitor";
    const allSpaces = spaces();
    const space = allSpaces.find(s => s.active);
    const statusTextSize = 13;
    const label = (icon, text) => h_flex().flex_none().gap(6).items_center()
      .child(icon)
      .child(div().whitespace_nowrap().child(text));
    const hosts = Array.from(hostCounts(allSpaces), ([id, host]) => {
      const icon = id === "vm:ubuntu"
        ? svg("mods/workspace-chrome/ubuntu.svg").size(14).text_color("#E95420")
        : svg(`mods/workspace-chrome/${id === null ? localIcon : "server"}.svg`).size(13)
          // The Apple silhouette carries most of its ink below the leaf.
          .when(id === null && localIcon === "apple", el => el.relative().bottom(2));
      return label(icon, `${host.name} ${host.count} 个代理`).text_size(statusTextSize)
        .when(host.needs > 0, el => el.child(div().whitespace_nowrap().text_color(t.blocked).child(`· ${host.needs} 个需要你处理`)));
    });
    const usage = (this.usage ?? []).filter(item => item.provider);
    return h_flex().size_full().px(14).pt(2).gap(16).items_center().bg(t.chrome).border_t(1).border_color(t.border).text_size(11.8).text_color(t.muted)
      .child(h_flex().id("status-hosts").flex_1().min_w(0).gap(16).items_center().overflow_x_scroll()
        .when(Boolean(proxy), row => row.child(h_flex().id("proxy-status").flex_none().gap(6).items_center().text_size(statusTextSize)
          .when(!proxy.connected && !proxy.reconnecting, el => el.cursor_pointer().hover(s => s.text_color(t.foreground))
            .tooltip("点击重连代理").on_click(() => run("app.reconnect_proxy")))
          .child(div().size(6).rounded_full().bg(proxy.connected ? t.ansi2 : t.ansi1))
          .child(div().whitespace_nowrap().child(proxy.label))))
        .children(hosts)
        .when(Boolean(space?.branch), el => el.child(label(svg("mods/workspace-chrome/branch.svg").size(13), space.branch))))
      .when(usage.length > 0, row => row.child(h_flex().id("status-usage").min_w(0).gap(16).items_center().overflow_x_scroll()
        .children(usage.map(item => label(image(`icons/${item.provider}.svg`).size(14).flex_none(), item.label)
          .id("usage-" + item.provider).text_size(statusTextSize).tooltip(item.title)))))
      .child(div().id("palette").flex_none().text_color(t.dim).on_click(() => run("app.palette")).child(this.hint(t)));
  }
}
