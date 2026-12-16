import { div } from "gpui-kit";
import { h_flex } from "gpui-base";

export const keyboardPage = {
  keyboard(t) {
    const choices = [
      ["auto", "自动（美式键盘使用 Alt）"],
      ["on", "Alt"],
      ["off", "输入字符"],
      ["left", "左 Option 用作 Alt"],
      ["right", "右 Option 用作 Alt"],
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
        .hover((s) => s.bg(t.rowHover))
        .on_click((_e, cx) => this.change((p) => { p.option_as_alt = value; }, cx, "option"))
        .child(div().text_color(on ? t.accent : t.muted).child(on ? "◉" : "○"))
        .child(div().text_size(13.5).font_medium().text_color(t.foreground).child(label));
    });
    if (this.settingsErrors?.option) rows.push(div().px(16).py(8).child(this.notice(t, this.settingsErrors.option)));
    return this.group(t, "Option 键", rows, "选择将 Option 键用于终端快捷键，或用于输入重音和特殊字符。");
  },
};
