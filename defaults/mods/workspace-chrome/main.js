import { View, div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { theme, run, props, window, shared, setShared, updates, layout, settings } from "herdr";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const sidebarWidth = () => find(layout(), "sidebar")?.size?.px ?? 268;

// To the rail (on macOS wide enough for the traffic lights), or back to the width it had.
function toggleSidebar() {
  const width = sidebarWidth();
  const collapsed = width < 160;
  if (!collapsed) setShared("sidebar.width", width);
  // Mods edited before the rail went by width still read the flag.
  setShared("sidebar.collapsed", !collapsed);
  run("layout.resize", { id: "sidebar", px: collapsed ? (shared("sidebar.width") ?? 268) : window()?.platform === "macos" ? 76 : 44 });
}

export default class WorkspaceChrome extends View {
  button(id, label, action) {
    const t = theme();
    return div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(action).child(label);
  }
  render() {
    const t = theme();
    const width = sidebarWidth();
    const collapsed = width < 160;
    if (props()?.footer) {
      const row = (id, icon, label, dim, action) => h_flex().id(id).h(28).px(8).gap(9).items_center().rounded(8)
        .when(collapsed, el => el.relative().w(32).px(0).justify_center().tooltip(label))
        .text_color(dim ? t.dim : t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
        .on_click(action).child(svg(`mods/workspace-chrome/${icon}.svg`).size(14))
        .when(!collapsed, el => el.child(label));
      const { app, mode } = updates();
      const ready = div().size(6).rounded_full().bg(t.accent);
      return v_flex().size_full().bg(t.chrome).border_t(1).border_r(1).border_color(t.border).px(8).pt(2).justify_center().text_size(13)
        .when(collapsed, el => el.px(0).items_center())
        .child(row("settings", "settings", "设置", false, () => run("app.settings"))
          .when(Boolean(app.ready || (app.available && !(mode === "auto" && app.downloading))), el => el.child(collapsed ? ready.absolute().top(5).right(6) : ready)));
    }
    const zoom = settings()?.zoom ?? 1;
    const iconSize = Math.max(28, 20 / zoom);
    const lights = window()?.platform === "macos" && !window()?.fullscreen && !collapsed;
    // AppKit's window buttons stay at a fixed size even when the UI zooms out.
    const compact = lights && width < 92 / zoom + iconSize + 70;
    const gap = compact ? 2 : 4;
    const right = compact ? 4 : 10;
    const buttons = 2 * 26 + 2 * gap + right;
    const left = lights ? Math.max(76 / zoom, Math.min(92 / zoom, width - buttons - iconSize)) : collapsed ? 6 : 14;
    const brandWidth = width - left - buttons;
    const markSize = Math.min(iconSize, brandWidth);
    return h_flex().size_full().bg(t.chrome).pl(left).pr(right).gap(gap).items_center().text_size(13.5)
      .when(!collapsed, el => el.child(h_flex().flex_1().min_w(0).gap(8).items_center()
        .when(markSize * zoom >= 16, brand => brand.child(image("mods/workspace-chrome/duodian-logo.png").size(markSize).flex_none()))
        .when(brandWidth >= iconSize + 22, brand => brand.child(div().min_w(0).truncate().font_semibold().text_color(t.foreground).child("多点终端")))))
      .when(!collapsed, el => el.child(this.button("search", svg("mods/workspace-chrome/search.svg").size(15), () => run("mod.open", { name: "picker" }))))
      // On the macOS rail the traffic lights fill the row; the agents list's » unfolds it.
      .when(!(collapsed && window()?.platform === "macos"), el => el.child(this.button("sidebar-toggle", svg("mods/workspace-chrome/sidebar.svg").size(15), toggleSidebar)));
  }
}
