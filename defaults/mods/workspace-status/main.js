import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { spaces, machines, agents, theme, run, window, keys } from "herdr";

function hostCounts(allSpaces) {
  const hosts = new Map();
  const addHost = (id, name) => {
    if (!hosts.has(id)) hosts.set(id, { name, count: 0, needs: 0 });
    return hosts.get(id);
  };
  for (const machine of machines()) {
    if (machine.name) addHost(machine.name, machine.name);
  }
  const bySpace = new Map();
  for (const space of allSpaces) {
    const id = space.ubuntu ? "vm:ubuntu" : space.machine ?? null;
    if (id) bySpace.set(space.id, addHost(id, space.ubuntu ? "本地虚拟环境" : id));
  }
  for (const agent of agents()) {
    const separator = agent.address.indexOf("/");
    const id = separator > 0 ? agent.address.slice(0, separator) : null;
    const host = id ? addHost(id, id) : bySpace.get(agent.space);
    if (!host) continue;
    host.count += 1;
    if (agent.status === "blocked") host.needs += 1;
  }
  return hosts.values();
}

export default class WorkspaceStatus extends View {
  // The palette key as actually bound, not a hardcoded one; without a
  // binding the hint stays useful ("命令面板") instead of lying.
  hint(t) {
    const mac = window()?.platform === "macos";
    const mod = { cmd: mac ? "⌘" : "Ctrl+", ctrl: mac ? "⌃" : "Ctrl+", shift: mac ? "⇧" : "Shift+", alt: mac ? "⌥" : "Alt+", option: mac ? "⌥" : "Alt+" };
    const b = keys().find((k) => k.section === "global" && k.action === "app.palette");
    const parts = b && b.keys.endsWith("--") ? [...b.keys.slice(0, -2).split("-"), "-"] : b?.keys.split("-");
    const key = parts && parts.map((p) => mod[p.toLowerCase()] ?? p.toUpperCase()).join("");
    return key ? `${key}  命令面板` : "命令面板";
  }

  render() {
    const t = theme();
    const proxy = window()?.proxyStatus;
    const allSpaces = spaces();
    const space = allSpaces.find(s => s.active);
    const label = (icon, text) => h_flex().flex_none().gap(6).items_center()
      .child(svg(`mods/workspace-chrome/${icon}.svg`).size(13))
      .child(div().whitespace_nowrap().child(text));
    const hosts = Array.from(hostCounts(allSpaces), host => {
      return label("server", `${host.name} ${host.count} 个代理`)
        .when(host.needs > 0, el => el.child(div().whitespace_nowrap().text_color(t.blocked).child(`· ${host.needs} 个需要你处理`)));
    });
    return h_flex().size_full().px(14).gap(16).items_center().bg(t.chrome).border_t(1).border_color(t.border).text_size(11.8).text_color(t.muted)
      .child(h_flex().id("status-hosts").flex_1().min_w(0).gap(16).items_center().overflow_x_scroll()
        .when(Boolean(proxy), row => row.child(h_flex().id("proxy-status").flex_none().gap(6).items_center()
          .child(div().size(6).rounded_full().bg(proxy.connected ? t.ansi2 : t.ansi1))
          .child(div().whitespace_nowrap().child(proxy.label))))
        .children(hosts)
        .when(Boolean(space?.branch), el => el.child(label("branch", space.branch))))
      .child(div().id("palette").flex_none().text_color(t.dim).on_click(() => run("app.palette")).child(this.hint(t)));
  }
}
