import { readFile } from "node:fs/promises";
import { test, expect, mock } from "bun:test";

// What a click in the Settings window writes to settings.json, without a window or a core.
// settings.json as the mod sees it through readTextFile / writeTextFile.
const disk: {
  raw: string | null;
  writes: number;
  fail?: string;
  readFail?: string;
  race?: string;
  beforeWrite?: () => Promise<void>;
  toasts: any[];
} = { raw: null, writes: 0, toasts: [] };

function resetDisk(raw: string | null, { fail, readFail, race }: Pick<typeof disk, "fail" | "readFail" | "race"> = {}) {
  Object.assign(disk, { raw, writes: 0, fail, readFail, race, beforeWrite: undefined, toasts: [] });
  shown.name = "example";
}

function delayNextWrite() {
  let signalStarted!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => { signalStarted = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  disk.beforeWrite = () => {
    disk.beforeWrite = undefined;
    signalStarted();
    return released;
  };
  return { started, release };
}
const shown = {
  name: "example",
  options: {
    zebra: { kind: "switch", label: "Zebra", default: false },
    apple: { kind: "switch", label: "Apple", default: true },
    mode: { kind: "choice", label: "Sidebar button", default: "rail", choices: [
      { value: "rail", label: "Rail" }, { value: "hide", label: "Hide" },
    ] },
  },
};
const element: any = new Proxy({}, {
  get: () => () => element,
});
type Rendered = {
  items: (Rendered | string)[];
  id?: string;
  click?: (event: unknown, cx: unknown) => void;
};

function recordElement() {
  const node: Rendered = { items: [] };
  const proxy: any = new Proxy(node, {
    get(target, method) {
      if (method in target || method === "id" || method === "click") {
        if (method === "id" && !target.id) return (id: string) => { target.id = id; return proxy; };
        return Reflect.get(target, method);
      }
      if (method === "child") return (item: Rendered | string) => { node.items.push(item); return proxy; };
      if (method === "children") return (items: Rendered[]) => { node.items.push(...items); return proxy; };
      if (method === "when") return (yes: boolean, build: (el: Rendered) => void) => { if (yes) build(proxy); return proxy; };
      if (method === "on_click") return (action: Rendered["click"]) => { node.click = action; return proxy; };
      return () => proxy;
    },
  });
  return proxy;
}

function* renderedItems(node: Rendered | string): Iterable<Rendered | string> {
  yield node;
  if (typeof node !== "string") for (const child of node.items) yield* renderedItems(child);
}

function control(tree: Rendered | string, id: string) {
  return Array.from(renderedItems(tree)).find((item): item is Rendered => typeof item !== "string" && item.id === id);
}

function activeLayout(tree: Rendered, name: string) {
  const tile = `st-l-${name}`;
  const section = tree.items.find((item) => control(item, tile));
  expect(section).toBeDefined();
  return section!;
}

let record = false;
let platform = "linux";
let herdEnabled = true;
const overlayChanges: unknown[][] = [];
let wslList: { code: number; stdout: string; stderr: string } | Error;
const commands: string[] = [];
let otherLayouts: Record<string, { title?: string }> = {};
const makeElement = () => record ? recordElement() : element;
let unavailable: Record<string, unknown> = {};
const sharedValues = new Map();
let rejectPassword = false;
const openedOverlays: unknown[] = [];
let herdHc: ((args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>) | undefined;
mock.module("gpui-kit", () => ({ View: class {}, div: makeElement, svg: makeElement, image: makeElement, PathBuilder: {} }));
mock.module("gpui-base", () => ({
  h_flex: makeElement, v_flex: makeElement, TextView: {}, Popup: { new: makeElement },
  Scrollbar: { new: makeElement, vertical: makeElement },
  ScrollHandle: { new: () => ({ release() {} }) }, InputState: { new: makeElement }, Input: { new: makeElement },
}));
mock.module("herdr", () => ({
  theme: () => ({ background: "#17191d", foreground: "#eeeeef", border: "#ffffff18", blocked: "#f0705f" }), themes: () => [], fonts: () => [], settings: () => ({ zoom: 1 }),
  telemetry: () => ({}), playSound: () => {}, props: () => ({ overlay: "settings" }),
  closeOverlay: (id: string) => overlayChanges.push(["close", id]),
  openOverlay: (spec: unknown) => { overlayChanges.push(["open", spec]); openedOverlays.push(spec); return "test-dialog"; },
  nextCommand: () => new Promise(() => {}),
  window: () => ({ platform }),
  spaces: () => [{ ubuntu: true, tabs: [{ id: "mixed" }, { id: "guest" }] },
    { ubuntu: false, tabs: [{ id: "ssh" }] }],
  panes: () => [
    { tab: "mixed", pane: "p1", terminal: "t1", location: "remote" },
    { tab: "mixed", pane: "p2", terminal: "t2", location: "local" },
    { tab: "guest", pane: "p3", terminal: "t3" },
    { tab: "guest", pane: "p4", terminal: null },
    { tab: "ssh", pane: "p5", terminal: "server/t1", location: "remote" },
  ],
  openVmDesktop: () => commands.push("openVmDesktop"),

  updates: () => ({ app: {}, core: { version: "0.1.22" } }),
  hc: async (args: string[]) => herdHc ? herdHc(args) : ({ code: 0, stdout: '{"machines":[]}', stderr: "" }),
  exec: async () => {
    if (wslList instanceof Error) throw wslList;
    return wslList;
  },
  layout: () => otherLayouts[shown.name] ?? shown,
  layouts: () => ["example", ...Object.keys(otherLayouts)],
  run: (cmd: string, args: { name: string }) => {
    commands.push(cmd);
    if (cmd === "layout.switch") shown.name = args.name;
  },
  layoutOptions: () => ({}),
  unavailableLayoutOptions: () => unavailable,
  shared: (key: string) => key === "herd.enabled" ? herdEnabled : key === "layout" ? shown.name : sharedValues.get(key),
  home: () => "/home", appHome: () => "/home", setShared: (key: string, value: unknown) => { sharedValues.set(key, value); },
  machineSshPasswordsAvailable: () => true,
  setMachineSshPassword: async () => { if (rejectPassword) throw new Error("rejected"); },
  pickFolder: async () => null,
  notify: (n: any) => { disk.toasts.push(n); },
  readTextFile: async () => {
    if (disk.readFail) throw new Error(disk.readFail);
    return disk.raw;
  },
  writeTextFile: async (_path: string, text: string, expected: string | null) => {
    disk.writes++;
    if (disk.beforeWrite) await disk.beforeWrite();
    if (disk.fail) throw new Error(disk.fail);
    if (disk.race !== undefined) {
      disk.raw = disk.race;
      disk.race = undefined;
    }
    if (expected !== disk.raw) throw new Error("changed since read");
    disk.raw = text;
  },
}));
const { default: Settings } = await import("../defaults/frame/settings/main.js");
const { palette } = await import("../defaults/frame/settings/ui.js");
const { surfaces } = await import("../defaults/mods/machine-add/main.js");

function contrastRatio(a: string, b: string) {
  const luminance = (hex: string) => [0.2126, 0.7152, 0.0722].reduce((sum, weight, i) => {
    const offset = 1 + i * 2;
    const channel = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return sum + weight * (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  }, 0);
  const [dark, light] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (light + 0.05) / (dark + 0.05);
}

const win98 = (await Bun.file(new URL("../defaults/themes/win98.json", import.meta.url)).json()).colors;
test.each([
  ["Graphite", { background: "#17191d", popover: "#25272b", foreground: "#eeeeef", muted: "#98999b", border: "#ffffff18", blocked: "#f0705f" }],
  ["Paper", { background: "#ffffff", popover: "#ffffff", foreground: "#1b1b1e", muted: "#69696b", border: "#00000017", blocked: "#c93c2c" }],
  ["Win98", win98],
])("%s keeps Settings and Add a machine readable", (name, theme) => {
  const settingsColors = palette(theme);
  const addColors = surfaces(theme);
  for (const colors of [settingsColors, addColors]) {
    for (const surface of [colors.canvas, colors.card]) {
      for (const text of [colors.foreground, colors.muted, colors.dim, colors.danger]) {
        expect(contrastRatio(text, surface)).toBeGreaterThanOrEqual(4.5);
      }
    }
  }
  expect(settingsColors).toMatchObject(addColors);
  if (name === "Win98") {
    expect(settingsColors.card).toBe(theme.popover);
    expect(settingsColors.canvas).not.toBe(settingsColors.card);
  }
});

function settled(invoke: (cx: unknown) => void) {
  return new Promise<void>((done) => {
    invoke({ spawn: (task: (cx: unknown) => Promise<void>) => task({ notify: done }) });
  });
}

async function change(raw: string | null, edit: (q: Record<string, any>) => void, fail?: string, readFail?: string) {
  resetDisk(raw, { fail, readFail });
  const view = new Settings();
  await settled((cx) => view.change(edit, cx));
  return { view, toasts: disk.toasts };
}

test("unavailable positions keep their row, explain why, and cannot be clicked", () => {
  record = true;
  unavailable = {
    zebra: { blocked: { off: ["usage"] }, active: "on" },
    mode: { blocked: { hide: ["panel"] }, active: "rail" },
  };
  try {
    const view = new Settings();
    const tree = view.layoutOptionRows({});
    const strings = [...renderedItems(tree)].filter((item) => typeof item === "string");
    expect(strings).toContain("Zebra");
    expect(strings).toContain("需要扩展 usage。");
    expect(strings).toContain("需要扩展 panel。");
    expect(control(tree, "st-opt-zebra-0")).toBeDefined();
    expect(control(tree, "st-opt-zebra-0")?.click).toBeUndefined();
    expect(control(tree, "st-opt-zebra-1")?.click).toBeFunction();
    expect(control(tree, "st-opt-mode-0")?.click).toBeFunction();
    expect(control(tree, "st-opt-mode-1")?.click).toBeUndefined();
  } finally {
    record = false;
    unavailable = {};
  }
});

test("a change writes settings.json, keeping what else it holds", async () => {
  const { view, toasts } = await change('{"font_size": 15}', (q) => { q.wsl = "Ubuntu"; });
  expect(JSON.parse(disk.raw!)).toEqual({ font_size: 15, wsl: "Ubuntu" });
  expect(view.person).toEqual({ font_size: 15, wsl: "Ubuntu" });
  expect(toasts).toEqual([]);
});

type Choice = (value: string, cx: unknown) => void;

function captureChoice(view: InstanceType<typeof Settings>, render: () => void) {
  let choose!: Choice;
  view.layoutOptionPicker = (_t: unknown, _id: string, _options: unknown, _selected: unknown, action: Choice) => {
    choose = action;
    return element;
  };
  render();
  return (value: string) => settled((cx) => choose(value, cx));
}

async function clickFirstOption(raw: string, race?: string, clicks = 1) {
  resetDisk(raw, { race });
  const view = new Settings();
  const labels: string[] = [];
  const actions: ((event: unknown, cx: unknown) => void)[] = [];
  view.row = (_t: unknown, label: string) => { labels.push(label); return element; };
  view.toggle = (_t: unknown, _id: string, _on: boolean, action: (event: unknown, cx: unknown) => void) => {
    actions.push(action);
    return element;
  };
  captureChoice(view, () => view.layoutOptionRows({}));
  expect(labels).toEqual(["Zebra", "Apple", "Sidebar button"]);
  await Promise.all(Array.from({ length: clicks }, () => settled((cx) => actions[0](null, cx))));
  return view;
}

function layoutChoice(view: InstanceType<typeof Settings>) {
  view.row = () => element;
  view.toggle = () => element;
  return captureChoice(view, () => view.layoutOptionRows({}));
}

test("the Layout card follows a pick and brings its options with it", () => {
  resetDisk(null);
  otherLayouts = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [
    `other-${i}`, { title: `Other ${i}` },
  ]));
  record = true;
  try {
    const view = new Settings();
    view.previews = {};
    view.layoutTitles = Object.fromEntries(Object.entries(otherLayouts).map(([name, { title }]) => [name, title]));
    const cx = { spawn() {}, notify() {} };
    const first = view.layoutPicker({}, cx);
    const firstActive = activeLayout(first, "example");
    expect(Array.from(renderedItems(firstActive))).toContain("Zebra");
    expect(control(firstActive, "st-opt-zebra")).toBeDefined();
    expect(control(firstActive, "st-l-other-0")).toBeUndefined();
    expect(Array.from(renderedItems(first))).toContain("11");
    const next = control(first, "st-l-other-0");
    expect(next).toBeDefined();
    next!.click!(null, cx);

    const second = view.layoutPicker({}, cx);
    const active = activeLayout(second, "other-0");
    expect(Array.from(renderedItems(active))).toContain("Other 0");
    expect(Array.from(renderedItems(active))).toContain("此布局没有可配置项。");
    expect(control(second, "st-opt-zebra")).toBeUndefined();
    expect(control(active, "st-l-example")).toBeUndefined();
    expect(Array.from(renderedItems(second))).toContain("11");

    otherLayouts = { "other-0": otherLayouts["other-0"], "other-1": otherLayouts["other-1"] };
    const third = Array.from(renderedItems(view.layoutPicker({}, cx)));
    expect(third).toContain("2");
  } finally {
    record = false;
    otherLayouts = {};
  }
});

test("an option click can save when settings.json is empty", async () => {
  resetDisk("");
  await layoutChoice(new Settings())("hide");
  expect(JSON.parse(disk.raw!)).toEqual({ layouts: { example: { mode: "hide" } } });
  expect(disk.toasts).toEqual([]);
});

test("overlapping clicks keep the layout each control was rendered for", async () => {
  resetDisk('{"layouts":{"example":{"mode":"rail"},"other":{"mode":"hide"}},"keep":1}');
  const view = new Settings();
  const example = layoutChoice(view);
  const write = delayNextWrite();
  const pending = example("hide");
  await write.started;
  shown.name = "other";
  const other = layoutChoice(view);
  const second = other("rail");
  write.release();
  await Promise.all([pending, second]);
  expect(JSON.parse(disk.raw!)).toEqual({ layouts: { example: { mode: "hide" }, other: { mode: "rail" } }, keep: 1 });
  expect(disk.toasts).toEqual([]);
});

test("an option click retries a conflict and preserves unrelated choices", async () => {
  const raw = '{"layouts":{"example":{"retired":"keep"},"other":{"mode":"full"}},"outside":1}';
  const raced = '{"layouts":{"example":{"retired":"keep"},"other":{"mode":"full"}},"outside":2}';
  await clickFirstOption(raw, raced);
  expect(disk.writes).toBe(2);
  expect(JSON.parse(disk.raw!)).toEqual({
    layouts: { example: { retired: "keep", zebra: true }, other: { mode: "full" } },
    outside: 2,
  });
  expect(disk.toasts).toEqual([]);
});

test("two switch clicks before reload flip the latest saved value twice", async () => {
  await clickFirstOption('{"layouts":{"example":{"zebra":"retired","keep":1}}}', undefined, 2);
  expect(JSON.parse(disk.raw!)).toEqual({ layouts: { example: { zebra: false, keep: 1 } } });
  expect(disk.writes).toBeGreaterThanOrEqual(2);
  expect(disk.toasts).toEqual([]);
});

test("an option click leaves malformed settings maps alone", async () => {
  for (const raw of ['{"layouts":[]}', '{"layouts":{"example":[]}}']) {
    const view = await clickFirstOption(raw);
    expect(disk.raw).toBe(raw);
    expect(disk.writes).toBe(0);
    expect(view.settingsErrors["layout:example:zebra"]).toContain("必须是对象");
  }
});

test("a broken settings.json is never written over, and says so", async () => {
  for (const raw of ['{"font_size": 15, "theme": "x",}', "null", "[]", "42", "{broken"]) {
    const { toasts } = await change(raw, (q) => { q.wsl = "Ubuntu"; });
    expect(disk.writes).toBe(0);
    expect(toasts).toEqual([{ title: "settings.json 有错误，请先修正。", level: "error" }]);
  }
});

test("a write that keeps failing is reported, not dropped", async () => {
  const { view, toasts } = await change("{}", (q) => { q.wsl = "Ubuntu"; }, "disk full");
  expect(disk.writes).toBe(3);
  expect(toasts).toEqual([{ title: "未能保存到 settings.json。", body: "disk full", level: "error" }]);
  expect(view.person?.wsl).toBeUndefined();
});

test("a settings.json that can't be read, or an edit that throws, says why", async () => {
  const unread = await change("{}", (q) => { q.wsl = "Ubuntu"; }, undefined, "permission denied");
  expect(disk.writes).toBe(0);
  expect(unread.toasts).toEqual([{ title: "无法读取 settings.json。", body: "permission denied", level: "error" }]);

  const thrown = await change("{}", () => { throw new Error("no such section"); });
  expect(disk.writes).toBe(0);
  expect(thrown.toasts).toEqual([{ title: "无法读取 settings.json。", body: "no such section", level: "error" }]);
});

test("Settings surfaces distro list failures and recovers without losing the selected distro", async () => {
  const view = new Settings();
  view.person = { wsl: "Ubuntu" };
  view.wslDistros = [];
  platform = "windows";
  try {
    wslList = new Error("wsl.exe unavailable");
    await view.loadWsl();
    expect(view.wslListError).toContain("无法列出 WSL 发行版，Error: wsl.exe unavailable");
    expect(view.person.wsl).toBe("Ubuntu");
    wslList = { code: 1, stdout: "", stderr: "WSL is starting" };
    await view.loadWsl();
    expect(view.wslListError).toContain("WSL is starting");
    wslList = { code: 0, stdout: "Ubuntu\r\n日本語\r\nubuntu\r\ndocker-desktop\r\n", stderr: "" };
    await view.loadWsl();
    expect(view.wslListError).toBeNull();
    expect(view.wslDistros).toEqual(["Ubuntu", "日本語"]);
  } finally {
    platform = "linux";
  }
});

test("Settings WSL Restart runs app.restart without requesting an update", () => {
  const view = new Settings();
  view.person = { wsl: "Ubuntu" };
  view.wslDistros = ["Ubuntu"];
  view.machineList = [];
  commands.length = 0;
  record = true;
  platform = "windows";
  try {
    const restart = control(view.machines({}), "st-wsl-restart");
    expect(restart?.click).toBeFunction();
    restart!.click!(null, {});
    expect(commands).toEqual(["app.restart"]);
  } finally {
    record = false;
    platform = "linux";
  }
});

test("Settings saves the chosen distro at once and keeps what else settings.json holds", async () => {
  resetDisk('{"font":"Geist","core":"/home/Name With Space/hc"}');
  const view = new Settings();
  view.handle = { focus() {} };
  await view.load();
  await settled((cx) => view.selectWsl("Ubuntu", cx));
  const expected = { font: "Geist", core: "/home/Name With Space/hc", wsl: "Ubuntu" };
  expect(view.person).toEqual(expected);
  expect(JSON.parse(disk.raw!)).toEqual(expected);
});

test("Settings saves Windows as no distro", async () => {
  resetDisk('{"font":"Geist","wsl":"Ubuntu"}');
  const view = new Settings();
  view.handle = { focus() {} };
  await view.load();
  await settled((cx) => view.selectWsl(null, cx));
  expect(view.person).toEqual({ font: "Geist" });
  expect(JSON.parse(disk.raw!)).toEqual({ font: "Geist" });
});

test("Your herd keeps the paused cloud link and gates setup and invites by core state", () => {
  const view = new Settings();
  const t = { dim: "#aaa", working: "#aa0", border: "#333", background: "#111" };
  record = true;
  try {
    view.herd = { joined: true, admin: true, relay_state: "cut", sync_state: "connected" };
    let tree = view.herdStatus(t);
    expect(Array.from(renderedItems(tree))).toContain("中转服务已暂停");
    expect(control(tree, "st-herd-cloud")?.click).toBeDefined();
    expect(control(view.machineHeaderAction(t), "st-herd-invite")?.click).toBeDefined();

    view.herd = { joined: true, admin: false, mode: "hosted", sync_state: "connected" };
    tree = view.herdStatus(t);
    expect(control(view.machineHeaderAction(t), "st-herd-invite")?.click).toBeDefined();
    expect(Array.from(renderedItems(tree))).toContain("访问受限，只有设备组管理员可以邀请设备和管理权限。");

    view.herd.admin = true;
    expect(control(view.machineHeaderAction(t), "st-herd-invite")?.click).toBeDefined();
    view.herd = { joined: false };
    expect(control(view.machineHeaderAction(t), "st-herd-setup")?.click).toBeDefined();
  } finally { record = false; }
});

test("limited and last-admin devices cannot change the admin toggle", () => {
  const view = new Settings();
  const desktop = { key: "desktop", name: "Desktop", inbound: "everyone", outbound: "everyone", admin: true };
  const phone = { key: "phone", name: "Phone", inbound: "nobody", outbound: "desktop", expires_at: 4_000_000_000, admin: false };
  const t = { muted: "#ccc", blocked: "#f00", border: "#333", background: "#111" };
  view.herd = { admin: true, members: [desktop, phone] };
  record = true;
  try {
    const limited = view.deviceDetail(t, phone);
    expect(control(limited, "st-device-admin")?.click).toBeUndefined();
    expect(control(limited, "st-device-scope-desktop")?.click).toBeDefined();
    expect(control(limited, "st-device-extend")?.click).toBeDefined();
    expect(control(view.deviceDetail(t, desktop), "st-device-admin")?.click).toBeUndefined();

    phone.outbound = "everyone";
    phone.expires_at = 0;
    const calls: string[][] = [];
    view.herdAction = (args: string[]) => calls.push(args);
    control(view.deviceDetail(t, phone), "st-device-admin")?.click?.(null, null);
    expect(calls).toEqual([["machine", "access", "phone", "--admin", "on"]]);

    view.herd.admin = false;
    const readOnly = view.deviceDetail(t, phone);
    expect(control(readOnly, "st-device-admin")?.click).toBeUndefined();
    expect(control(readOnly, "st-herd-danger")).toBeUndefined();
  } finally { record = false; }
});

test("Your herd keeps SSH add available when it cannot offer setup or invites", () => {
  const view = new Settings();
  view.person = {};
  view.machineList = [];
  const tabs: string[] = [];
  view.openMachineAdd = (tab: string) => tabs.push(tab);
  const t = { working: "#aa0", border: "#333", background: "#111" };
  record = true;
  try {
    for (const status of [
      undefined,
      { error: { kind: "usage" } },
      { joined: true, admin: false, sync_state: "connected" },
      { joined: true, admin: true, sync_state: "offline" },
      { joined: true, admin: true, sync_state: "connected", relay_state: "cut" },
      { joined: true, admin: true, sync_state: "removed" },
      { joined: true, admin: true, sync_state: "connected", equivocated: true },
    ]) {
      view.herd = status;
      const tree = view.machines(t);
      expect(control(tree, "st-herd-setup")).toBeUndefined();
      expect(control(tree, "st-m-add-ssh")).toBeUndefined();
      const headerBtn = view.machineHeaderAction(t);
      expect(headerBtn).toBeDefined();
      headerBtn!.click!(null, {});
    }
    expect(tabs).toEqual(Array(7).fill("ssh"));

    for (const status of [{ joined: false }, { joined: true, admin: true, sync_state: "connected" }]) {
      view.herd = status;
      expect(control(view.machines(t), "st-m-add-ssh")).toBeUndefined();
    }
  } finally { record = false; }
});

test("legacy SSH remove stays compatible and switching requires a confirmed herd member", async () => {
  const view = new Settings();
  const t = { muted: "#ccc", accent: "#abc", border: "#333", background: "#111" };
  const machine = { name: "lab", target: "user@lab", state: "connected", shadows_network: "lab-peer" };
  const member = { name: "lab-peer", key: "peer" };
  view.machineBusy = {};
  view.machineResults = {};
  view.handle = { focus() {} };
  view.loadMachines = async () => {};
  let task: Promise<void> | undefined;
  const cx = { notify() {}, spawn(run: (cx: any) => Promise<void>) { task = run(cx); } };
  const calls: string[][] = [];
  herdHc = async (args) => { calls.push(args); return { code: 0, stdout: "{}", stderr: "" }; };
  record = true;
  try {
    view.herd = { joined: false };
    expect(control(view.machineRow(t, machine), "st-switch-lab")).toBeUndefined();
    view.machineAction("lab", "rm", cx);
    await task;
    expect(calls).toEqual([["machine", "rm", "lab"]]);

    view.herd = { admin: true, joined: true, members: [member] };
    const shadowed = view.machineRow(t, machine);
    expect(control(shadowed, "st-m-rm-lab")).toBeUndefined();
    control(shadowed, "st-switch-lab")?.click?.(null, cx);
    await task;
    expect(calls.at(-1)).toEqual(["--json", "machine", "rm", "--ssh", "lab"]);
  } finally { record = false; herdHc = undefined; }
});

test("Escape dismisses the picker, confirm strip, and device page before closing Settings", () => {
  const view = new Settings();
  const cx = { notify() {} };
  view.handle = { focus() {} };
  view.stack = [{ key: "desktop", name: "Desktop" }];
  view.picking = "wsl";
  view.herdConfirm = "danger:machine:rm:desktop";
  overlayChanges.length = 0;

  view.dismiss(cx);
  expect(view.picking).toBeNull();
  expect(view.herdConfirm).toBeTruthy();
  expect(view.stack).toHaveLength(1);
  view.dismiss(cx);
  expect(view.herdConfirm).toBeNull();
  expect(view.stack).toHaveLength(1);
  view.dismiss(cx);
  expect(view.stack).toHaveLength(0);
  expect(overlayChanges).toEqual([]);
  view.dismiss(cx);
  expect(overlayChanges).toEqual([["close", "settings"]]);
});

test("leaving the herd requires a separate confirmation control", () => {
  const view = new Settings();
  const cx = { notify() {} };
  const actions: string[][] = [];
  const args = ["network", "leave"];
  view.herdAction = (args: string[]) => actions.push(args);
  const render = () => view.herdDanger({ blocked: "#f00" }, "退出设备组", "Requires a new invite.", args);
  record = true;
  try {
    const first = render();
    expect(control(first, "st-herd-confirm-confirm")).toBeUndefined();
    const trigger = control(first, "st-herd-danger")!.click!;
    trigger(null, cx);
    trigger(null, cx);
    const armed = render();
    expect(control(armed, "st-herd-danger")).toBeUndefined();
    expect(actions).toEqual([]);
    const confirm = control(armed, "st-herd-confirm-confirm")!.click!;
    control(armed, "st-herd-confirm-cancel")!.click!(null, cx);
    confirm(null, cx);
    expect(actions).toEqual([]);
    trigger(null, cx);
    control(render(), "st-herd-confirm-confirm")!.click!(null, cx);
    expect(actions).toEqual([args]);
  } finally { record = false; }
});

test("broken settings.json shows a warning with the current section", async () => {
  const view = new Settings();
  const previous = globalThis.window;
  Object.assign(globalThis, { window: { viewport_size: () => ({ width: 1280, height: 820 }) } });
  view.stack = [];
  view.section = "alerts";
  view.handle = { focus() {} };
  const cx = { notify() {} };
  record = true;
  try {
    resetDisk("{broken");
    await view.load();
    expect([...renderedItems(view.render(cx))]).toContain("settings.json 有错误，请先查看 settings.error 并修正。");
    resetDisk('{"sounds":{"enabled":false}}');
    await view.load();
    expect([...renderedItems(view.render(cx))]).not.toContain("settings.json 有错误，请先查看 settings.error 并修正。");
  } finally {
    record = false;
    Object.assign(globalThis, { window: previous });
  }
});

test("Add a machine closes Settings before opening the settings hand-off", () => {
  const view = new Settings();
  const previous = globalThis.window;
  Object.assign(globalThis, { window: { viewport_size: () => ({ width: 1280, height: 820 }) } });
  overlayChanges.length = 0;
  try {
    view.openMachineAdd("invite", { name: "lab" });
    expect(overlayChanges).toEqual([
      ["close", "settings"],
      ["open", expect.objectContaining({
        mod: "machine-add", kind: "dialog",
        props: { from: "settings", tab: "invite", herdSsh: { name: "lab" } },
      })],
    ]);
  } finally { Object.assign(globalThis, { window: previous }); }
});

test("a saved SSH password records only the opted-in host identity in shared settings", async () => {
  const view = new Settings();
  const machine = { id: "dev-id", name: "dev", target: "dev@host" };
  const secret = "synthetic-password";
  await view.writeMachinePassword(machine, secret);
  const saved = sharedValues.get("ssh-machine.passwords");
  expect(saved[machine.id]).toEqual({ target: machine.target, revision: expect.any(String) });
  expect(JSON.stringify(saved)).not.toContain(secret);
  rejectPassword = true;
  try {
    await expect(view.writeMachinePassword(machine, "wrong-password")).rejects.toThrow("rejected");
    expect(sharedValues.get("ssh-machine.passwords")).toBe(saved);
  } finally {
    rejectPassword = false;
  }
  await view.writeMachinePassword(machine, null);
  expect(sharedValues.get("ssh-machine.passwords")).toEqual({});
});

test("desktop install is opt-in and the separate viewer opens only on request", async () => {
  record = true;
  const before = commands.length;
  try {
    const view = new Settings();
    const calls: string[][] = [];
    let result = { status: "missing" };
    view.resources = { vmStatus: "Running" };
    view.vmCommand = async (...args: string[]) => {
      calls.push(args);
      return args[0] === "disk-info" ? { ...view.resources, availableBytes: 1024 ** 3 } : result;
    };
    let job: Promise<void> | undefined;
    const cx = { notify() {}, spawn(task: (cx: unknown) => Promise<void>) { job = task(cx); } };
    const button = (id: string) => control(view.virtualMachine({}), "st-vm-desktop-" + id);
    view.refreshDesktop(cx);
    await job;
    expect(calls).toEqual([["desktop", "status"]]);
    expect(button("view")).toBeUndefined();
    result = { status: "installing" };
    const install = button("install")!;
    install.click!(null, cx);
    install.click!(null, cx);
    await job;
    expect(calls.filter(c => c[1] === "install")).toHaveLength(1);
    expect(button("install")).toBeUndefined();
    expect(control(view.virtualMachine({}), "st-vm-grow")).toBeUndefined();
    expect(control(view.virtualMachine({}), "st-image-update")).toBeUndefined();
    result = { status: "installed" };
    view.refreshDesktop(cx);
    // Installing the desktop re-reads VM resources and refreshes desktop status.
    let previous;
    do { previous = job; await previous; } while (previous !== job);
    expect(view.resources.availableBytes).toBe(1024 ** 3);
    expect(commands.length).toBe(before);
    expect(button("install")).toBeUndefined();
    button("view")!.click!(null, cx);
    expect(commands.slice(before)).toEqual(["openVmDesktop"]);
    expect(calls).toEqual([["desktop", "status"], ["desktop", "install"], ["desktop", "status"], ["disk-info"], ["desktop", "status"]]);
    view.resources.vmStatus = "Stopped";
    expect(button("view")).toBeUndefined();
    expect(button("install")).toBeUndefined();
    const menu = await readFile(new URL("../defaults/mods/new-menu/main.js", import.meta.url), "utf8");
    expect(menu).not.toMatch(/Cindy|openVmDesktop|桌面版/);
  } finally { record = false; commands.splice(before); }
});

for (const [edition, label] of [["global", "安装国际版"], ["cn", "安装大陆版"]]) {
  test(`Cindy ${label} installs only on demand and remains trackable after reopening Settings`, async () => {
    record = true;
    try {
      const calls: string[][] = [];
      let cindy: {status: string, message: string, edition?: string} = { status: "installing", message: "正在下载 · 45%" };
      let job: Promise<void> | undefined;
      const cx = { notify() {}, spawn(task: (cx: unknown) => Promise<void>) { job = task(cx); } };
      const settings = () => {
        const view = new Settings();
        view.resources = { vmStatus: "Running", cpus: 2, maxCpus: 8, memoryGiB: 4, maxMemoryGiB: 16 };
        view.vmCommand = async (...args: string[]) => {
          calls.push(args);
          return args[0] === "disk-info" ? view.resources : { status: "installed", cindy };
        };
        return view;
      };
      const view = settings();
      const id = "st-vm-install-cindy-" + edition;
      const update = "st-vm-update-cindy";
      view.desktop = { status: "missing" };
      expect(control(view.virtualMachine({}), id)).toBeUndefined();
      view.desktop = { status: "installed", cindy: { status: "missing" } };
      expect(control(view.virtualMachine({}), update)).toBeUndefined();
      const button = control(view.virtualMachine({}), id)!;
      expect(button.items).toContain(label);
      expect(calls).toEqual([]);
      button.click!(null, cx);
      button.click!(null, cx);
      await job;
      const reopened = settings();
      reopened.refreshDesktop(cx);
      await job;
      const ongoing = reopened.virtualMachine({});
      expect(Array.from(renderedItems(ongoing))).toContain(cindy.message);
      for (const button of ["st-vm-install-cindy-global", "st-vm-install-cindy-cn", "st-vm-resources", "st-vm-grow", "st-image-update"]) {
        expect(control(ongoing, button)).toBeUndefined();
      }
      cindy = { status: "installed", edition, message: "已" + label + " 1.0.1" };
      reopened.refreshDesktop(cx);
      let previous;
      do { previous = job; await previous; } while (previous !== job);
      expect(Array.from(renderedItems(reopened.virtualMachine({})))).toContain(cindy.message);
      expect(calls).toEqual([["desktop", "install-cindy-" + edition], ["desktop", "status"],
        ["desktop", "status"], ["disk-info"], ["desktop", "status"]]);
      const other = "st-vm-install-cindy-" + (edition === "global" ? "cn" : "global");
      expect(control(reopened.virtualMachine({}), id)).toBeUndefined();
      expect(control(reopened.virtualMachine({}), "st-vm-uninstall-cindy")!.items).toContain("卸载");
      const upgrade = control(reopened.virtualMachine({}), update)!;
      expect(upgrade.items).toContain("更新");
      upgrade.click!(null, cx);
      expect(control(reopened.virtualMachine({}), update)).toBeUndefined();
      expect(calls.at(-1)).toEqual(["desktop", "update-cindy"]);
      do { previous = job; await previous; } while (previous !== job);
      reopened.vmCommand = async () => { throw Error("请先重连虚拟机代理，再安装 Cindy。"); };
      control(reopened.virtualMachine({}), other)!.click!(null, cx);
      await job;
      expect(reopened.desktop.status).toBe("installed");
      expect(reopened.desktop.cindy.message).toContain("重连虚拟机代理");
      expect(control(reopened.virtualMachine({}), "st-vm-desktop-view")).toBeDefined();
      expect(control(reopened.virtualMachine({}), "st-vm-uninstall-cindy")).toBeDefined();
      expect(control(reopened.virtualMachine({}), other)).toBeDefined();
    } finally { record = false; }
  });
}

test("Cindy uninstall requires confirmation, supports cancel and retry, and restores both install options", async () => {
  record = true;
  try {
    const view = new Settings();
    view.resources = { vmStatus: "Running" };
    view.desktop = { status: "installed", cindy: { status: "installed", message: "已安装 1.0" } };
    const calls: string[][] = [];
    let job: Promise<void> | undefined;
    const cx = { notify() {}, spawn(task: (cx: unknown) => Promise<void>) { job = task(cx); } };
    const button = (id: string) => control(view.virtualMachine({}), "st-vm-" + id);
    const click = (id: string) => button(id)!.click!(null, cx);
    view.vmCommand = async (...args: string[]) => {
      calls.push(args);
      if (calls.length === 1) throw Error("卸载失败");
      if (args[0] === "disk-info") return view.resources;
      return { status: "installed", cindy: { status: args[1] === "uninstall-cindy" ? "uninstalling" : "missing" } };
    };
    expect(button("install-cindy-cn")).toBeUndefined();
    expect(button("update-cindy")).toBeUndefined();
    expect(button("install-cindy-global")).toBeUndefined();
    view.refreshDesktop(cx, "uninstall-cindy");
    click("uninstall-cindy");
    click("cindy-cancel");
    expect(button("cindy-confirm")).toBeUndefined();
    expect(calls).toEqual([]);
    click("uninstall-cindy");
    click("cindy-confirm");
    await job;
    expect(view.desktop.cindy.message).toContain("卸载失败");
    click("uninstall-cindy");
    const confirm = button("cindy-confirm")!;
    confirm.click!(null, cx);
    confirm.click!(null, cx);
    await job;
    expect(calls).toEqual([["desktop", "uninstall-cindy"], ["desktop", "uninstall-cindy"]]);
    expect(Array.from(renderedItems(view.virtualMachine({})))).toContain("卸载中");
    expect(button("uninstall-cindy")).toBeUndefined();
    expect(button("grow")).toBeUndefined();
    view.refreshDesktop(cx);
    let previous;
    do { previous = job; await previous; } while (previous !== job);
    expect(button("uninstall-cindy")).toBeUndefined();
    expect(button("install-cindy-global")).toBeDefined();
    expect(button("install-cindy-cn")).toBeDefined();
    expect(button("desktop-view")).toBeDefined();
  } finally { record = false; }
});

test("desktop status failures can be checked again without starting an installation", async () => {
  record = true;
  try {
    const view = new Settings();
    view.resources = { vmStatus: "Running" };
    let job: Promise<void> | undefined;
    const cx = { notify() {}, spawn(task: (cx: unknown) => Promise<void>) { job = task(cx); } };
    view.vmCommand = async () => { throw Error("读取失败"); };
    view.refreshDesktop(cx);
    await job;
    expect(control(view.virtualMachine({}), "st-vm-desktop-install")).toBeUndefined();
    view.vmCommand = async (action: string, operation: string) => {
      expect([action, operation]).toEqual(["desktop", "status"]);
      return { status: "error", message: "下载失败" };
    };
    control(view.virtualMachine({}), "st-vm-desktop-refresh")!.click!(null, cx);
    await job;
    expect(Array.from(renderedItems(view.virtualMachine({})))).toContain("下载失败");
    expect(control(view.virtualMachine({}), "st-vm-desktop-install")!.items).toContain("重试安装");
  } finally { record = false; }
});

test("CPU, memory and disk settings open confirmation dialogs before changing the VM", () => {
  record = true;
  openedOverlays.length = 0;
  try {
    const view = new Settings();
    view.resources = { capacityGiB: 20, pendingGiB: null, cpus: 2, maxCpus: 8, memoryGiB: 2, maxMemoryGiB: 16, vmStatus: "Running" };
    const settings = view.virtualMachine({});
    const [resources, connections, image] = settings.items;
    expect(settings.items).toHaveLength(3);
    expect(Array.from(renderedItems(resources))).toContain("虚拟机资源");
    expect(Array.from(renderedItems(connections))).toContain("SSH 连接");
    expect(control(connections, "st-vm-reconnect-proxy")).toBeDefined();
    expect(control(image, "st-image-update")).toBeDefined();
    control(resources, "st-vm-mappings-row")!.click!(null, {});
    expect(openedOverlays.pop()).toEqual({ mod: "frame-settings", kind: "dialog", modal: true,
      width: 540, props: { dialog: "directory-mappings" } });
    expect(Array.from(renderedItems(resources))).toContain("当前分配 2 核 CPU · 2 GiB 内存");
    expect(Array.from(renderedItems(resources)).filter(item => item === "调整")).toHaveLength(1);
    const allocation = control(resources, "st-vm-resources");
    expect(allocation?.items).toContain("调整");
    allocation!.click!(null, {});
    expect(openedOverlays.pop()).toEqual({ mod: "frame-settings", kind: "dialog", modal: true,
      width: 390, props: { dialog: "resize-resources" } });
    const button = control(resources, "st-vm-grow");
    expect(button?.items).toContain("扩容");
    expect(control(settings, "st-vm-confirm")).toBeUndefined();
    button!.click!(null, {});
    expect(openedOverlays).toEqual([{ mod: "frame-settings", kind: "dialog", modal: true,
      width: 390, props: { dialog: "resize-disk" } }]);
  } finally { record = false; }
});

test("VM settings copy the displayed SSH command only when available", () => {
  record = true;
  try {
    const view = new Settings();
    view.resources = { capacityGiB: 20, memoryGiB: 2 };
    expect(control(view.virtualMachine({}), "st-vm-ssh-copy")).toBeUndefined();
    const command = "ssh -F ~/.duodian-vm/0123456789abcdef/ubuntu/ssh.config lima-ubuntu";
    view.resources.sshCommand = command;
    const panel = view.virtualMachine({});
    expect(Array.from(renderedItems(panel))).toContain(command);
    let copied = "";
    control(panel, "st-vm-ssh-copy")!.click!(null, {
      write_to_clipboard(text: string) { copied = text; }, notify() {},
    });
    expect(copied).toBe(command);
    expect(control(view.virtualMachine({}), "st-vm-ssh-copy")?.items).toContain("已复制");
  } finally { record = false; }
});

test("enabling the SSH shortcut keeps the full IP command visible and separately copyable", async () => {
  record = true;
  try {
    const view = new Settings();
    const full = "ssh -p 51758 -i ~/.duodian-vm/0123456789abcdef/_config/user alice@127.0.0.1";
    view.resources = { capacityGiB: 20, memoryGiB: 2, sshPort: 51758, sshTarget: "alice@127.0.0.1", sshCommand: full, sshAlias: false };
    const before = view.virtualMachine({});
    expect(Array.from(renderedItems(before))).toContain("SSH 连接 · alice@127.0.0.1:51758");
    expect(Array.from(renderedItems(before))).toContain(full);
    expect(control(before, "st-vm-ssh-alias-copy")).toBeUndefined();
    const actions: string[] = [];
    view.vmCommand = async (action: string) => {
      actions.push(action);
      return action === "disk-info" ? { ...view.resources, sshAlias: true } : true;
    };
    let job: Promise<void> | undefined;
    const copied: string[] = [];
    const cx = {
      spawn(task: (cx: unknown) => Promise<void>) { job = task(cx); },
      write_to_clipboard(text: string) { copied.push(text); }, notify() {},
    };
    control(before, "st-vm-ssh-alias")!.click!(null, cx);
    await job;
    expect(actions).toEqual(["enable-ssh-alias", "disk-info"]);
    const after = view.virtualMachine({});
    expect(control(after, "st-vm-ssh-alias")).toBeUndefined();
    expect(Array.from(renderedItems(after))).toContain(full);
    expect(Array.from(renderedItems(after))).toContain("ssh duodian-vm");
    control(after, "st-vm-ssh-copy")!.click!(null, cx);
    control(after, "st-vm-ssh-alias-copy")!.click!(null, cx);
    expect(copied).toEqual([full, "ssh duodian-vm"]);
  } finally { record = false; }
});

test("SSH Agent switch loads immediately, retries a failed load, and works with the VM stopped", async () => {
  record = true;
  try {
    const view = new Settings();
    view.resources = { vmStatus: "Running", sshAgent: { enabled: false, status: "off" } };
    const actions: string[][] = [];
    view.vmCommand = async (...args: string[]) => {
      actions.push(args);
      if (args[1] === "disable") return { enabled: false, status: "off" };
      return { enabled: true, status: actions.length === 1 ? "unavailable" : "loaded" };
    };
    let job: Promise<void> | undefined;
    const cx = { notify() {}, spawn(task: (cx: unknown) => Promise<void>) { job = task(cx); } };
    const click = async (id: string) => {
      control(view.virtualMachine({}), id)!.click!(null, cx);
      await job;
    };
    expect(Array.from(renderedItems(view.virtualMachine({})))).toContain("自动加载 SSH 密钥");
    await click("st-vm-agent");
    expect(Array.from(renderedItems(view.virtualMachine({})))).toContain("暂时无法连接 Mac 的 SSH Agent");
    await click("st-vm-agent-retry");
    expect(Array.from(renderedItems(view.virtualMachine({})))).toContain("已加载到 Mac 的 SSH Agent");
    expect(control(view.virtualMachine({}), "st-vm-agent-retry")).toBeUndefined();
    view.resources.vmStatus = "Stopped";
    await click("st-vm-agent");
    expect(view.resources.sshAgent.enabled).toBe(false);
    expect(actions).toEqual([["ssh-agent", "enable"], ["ssh-agent", "enable"], ["ssh-agent", "disable"]]);
  } finally { record = false; }
});

test("CPU and memory adjustments wait for other VM operations and a stopped guest only needs Save", () => {
  record = true;
  try {
    const view = new Settings();
    view.resizeAction = "resize-resources";
    view.resourceInputs = { cpus: {}, memoryGiB: {} };
    view.resources = { cpus: 2, maxCpus: 8, memoryGiB: 4, maxMemoryGiB: 16, vmStatus: "Stopped" };
    expect(control(view.virtualMachine({}), "st-vm-resources")).toBeDefined();
    const dialog = view.capacityDialog({});
    expect(control(dialog, "st-vm-confirm")?.items).toContain("保存");
    expect(Array.from(renderedItems(dialog))).toContain("下次启动虚拟机时生效。");
    view.resources.pendingGiB = 30;
    expect(control(view.virtualMachine({}), "st-vm-resources")).toBeUndefined();
    view.resources.pendingGiB = null;
    view.desktop = { status: "installing" };
    expect(control(view.virtualMachine({}), "st-vm-resources")).toBeUndefined();
    view.desktop = null;
    view.imageJob = { status: "running" };
    expect(control(view.virtualMachine({}), "st-vm-resources")).toBeUndefined();
  } finally { record = false; }
});

for (const changes of [{ cpus: 4, memoryGiB: 8 }, { cpus: 4 }, { memoryGiB: 8 }]) {
  test(`one confirmation sends only changed resources ${JSON.stringify(changes)} and only guest panes`, async () => {
    const view = new Settings();
    view.resizeAction = "resize-resources";
    const resources = { cpus: 2, maxCpus: 8, memoryGiB: 4, maxMemoryGiB: 16, vmStatus: "Running" };
    const field = () => {
      let text = "";
      return { value: () => text, set_value(value: string) { text = value; }, focus() {} };
    };
    const cpus = field(), memoryGiB = field();
    view.resourceInputs = { cpus, memoryGiB };
    let closes = 0;
    const calls: string[][] = [];
    view.closeWindow = () => { closes++; };
    view.vmCommand = async (...args: string[]) => {
      if (args[0] === "disk-info") return resources;
      calls.push(args);
      return { ...resources, ...changes };
    };
    let job: Promise<void> | undefined;
    const context = { notify() {}, spawn(task: (cx: unknown) => Promise<void>) { job = task(context); } };
    view.readResources(context);
    await job;
    expect([cpus.value(), memoryGiB.value()]).toEqual(["2", "4"]);
    view.applySize(context);
    expect(closes).toBe(1);
    cpus.set_value("9");
    view.applySize(context);
    expect(view.resourceError).toContain("1 至 8 核");
    cpus.set_value("4");
    memoryGiB.set_value("17");
    view.applySize(context);
    expect(view.resourceError).toContain("1 至 16 GiB");
    expect(calls).toEqual([]);
    const target = { ...resources, ...changes };
    cpus.set_value(String(target.cpus));
    memoryGiB.set_value(String(target.memoryGiB));
    view.applySize(context);
    view.applySize(context);
    await job;
    expect(calls).toEqual([["resize-resources", JSON.stringify(changes), "Running", JSON.stringify({ p1: "t1", p3: "t3" })]]);
    expect(disk.toasts.at(-1).title).toContain(`${target.cpus} 核 CPU · ${target.memoryGiB} GiB 内存`);
    expect(closes).toBe(2);
  });
}
