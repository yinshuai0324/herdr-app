import { View, div, svg } from "gpui-kit";
import { Checkbox, Input, InputState, h_flex, v_flex } from "gpui-base";
import { closeOverlay, machines, openOverlay, pickFolder, probeLanSessions, props, restoreLanSessions, run, setLanSshPassword, setShared, shared, theme } from "herdr";

const hostsKey = "lan-workspace.hosts";
const removedKey = "lan-workspace.removed-hosts";
const storageKey = "last-project";
const fields = {
  customName: ["主机名称（可选）", "公司开发机"],
  host: ["IP 地址", "管理员分配的 IP"],
  port: ["SSH 端口", "22"],
  username: ["SSH 用户名", "管理员分配的用户名"],
  directory: ["本机项目目录", "选取 Mac 上的项目"],
};

function button(id, label, primary, action) {
  const t = theme();
  return h_flex().id(id).h(32).px(12).items_center().rounded(8).border_1()
    .border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
    .text_color(primary ? t.solid_foreground : t.foreground).text_size(12.5)
    .cursor_pointer().hover(style => style.opacity(0.88)).on_click(action).child(label);
}

function hosts() {
  const entries = shared(hostsKey);
  return Array.isArray(entries) ? entries : [];
}

function hostKey({ host, username, port, directory }) {
  return JSON.stringify([host, username, port, directory]);
}

function formerHostId(entry, sessions) {
  const known = shared(removedKey)?.[hostKey(entry)];
  if (known && (!known.project || !entry.project || known.project === entry.project)) {
    if (!entry.project && known.project) entry.project = known.project;
    return known.id;
  }
  // Older remove dialogs saved their lookup privately. Verified session groups
  // still identify their archived workspaces after upgrading.
  const groups = new Set(sessions.map(s => s.group).filter(Boolean));
  return shared("lan-workspace.detached-legacy")?.spaces?.find(s => groups.has(s.lanGroup))?.lanHost;
}

function hasDetachedProject(entry) {
  const detached = new Set((shared("lan-workspace.detached-legacy")?.spaces ?? []).map(s => s.lanHost));
  for (const [key, saved] of Object.entries(shared(removedKey) ?? {})) {
    if (!detached.has(saved.id)) continue;
    const [host, user, port, directory] = JSON.parse(key);
    if (host === entry.host && user === entry.username && port === entry.port &&
        (directory !== entry.directory || (saved.project && entry.project && saved.project !== entry.project))) return true;
  }
  return false;
}

function rememberRemoved(entry) {
  setShared(removedKey, { ...shared(removedKey), [hostKey(entry)]: { id: entry.id, project: entry.project } });
}

function validAddress(host) {
  if (host.includes(":")) return /^[a-f0-9:.]+(?:%[a-z0-9_.-]+)?$/i.test(host);
  const parts = host.split(".");
  return parts.length === 4 && parts.every(part => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
}

function defaultHostName({ host, username, port, directory }) {
  const project = directory.split("/").filter(Boolean).pop() || "共享项目";
  const endpoint = Number(port) === 22 ? host : (host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`);
  return `${project} · ${username}@${endpoint}`;
}

export default class LanWorkspace extends View {
  init(_props, cx) {
    const p = props();
    this.action = p?.action ?? "pick";
    this.entry = hosts().find(host => host.id === p?.hostId);
    this.handle = cx.focus_handle();
    if (this.action !== "resume" && this.action !== "directory-mismatch") this.handle.focus();
    this.at = 0;
    this.busy = false;
    this.error = "";
    if (this.action === "resume") this.resume(cx);
    if (this.action !== "add" && this.action !== "edit") return;
    let prior = {};
    if (this.entry) {
      const { customName, name } = this.entry;
      prior = { ...this.entry, customName: customName ?? (name === defaultHostName(this.entry) ? "" : name) };
    } else {
      try {
        const last = JSON.parse(localStorage.getItem(storageKey) || "{}");
        prior = { port: last?.port, directory: last?.directory };
      } catch {}
    }
    this.inputs = Object.fromEntries(Object.entries(fields).map(([key, [_label, placeholder]]) => {
      const state = InputState.new({ value: String(prior[key] ?? (key === "port" ? "22" : "")), placeholder });
      state.on("submit", (_event, cx) => this.save(cx));
      return [key, state];
    }));
    this.password = InputState.new({ placeholder: "管理员分配的密码" });
    this.password.set_masked(true);
    this.password.on("submit", (_event, cx) => this.save(cx));
    this.remember = this.entry?.remember ?? true;
    this.inputs.customName.focus();
  }

  resume(cx) {
    if (this.busy || !this.entry) return;
    this.busy = true;
    this.error = "";
    cx.spawn(async cx => {
      try {
        await restoreLanSessions(this.entry.id, [props().session]);
      } catch (error) {
        this.error = error.message || "暂时无法接回终端。";
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  chooseFolder(cx) {
    if (this.busy) return;
    cx.spawn(async cx => {
      try {
        const directory = await pickFolder({ prompt: "选取本机项目" });
        if (directory) this.inputs.directory.set_value(directory);
      } catch {
        this.error = "无法打开目录选择器。";
      }
      cx.notify();
    });
  }

  save(cx, { skip = false, confirm = false } = {}) {
    if (this.busy) return;
    const values = Object.fromEntries(Object.entries(this.inputs).map(([key, field]) => [key, field.value().trim()]));
    const { customName, host, username, port, directory } = values;
    if (!validAddress(host) || !/^[a-zA-Z0-9._-]{1,64}$/.test(username) ||
        !/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535 ||
        !directory.startsWith("/") || directory === "/") {
      this.error = "请填写有效的 IP、SSH 用户名和端口，并选取本机项目目录。";
      cx.notify();
      return;
    }
    const duplicate = (dir = directory) => hosts().some(row => row.id !== this.entry?.id && row.host === host && row.username === username &&
        row.port === Number(port) && row.directory === dir);
    if (duplicate()) {
      this.error = "此主机和共享目录已经添加。";
      cx.notify();
      return;
    }
    const entry = {
      id: this.entry?.id ?? "",
      host, username, port: Number(port), directory, remember: this.remember,
    };
    entry.name = customName || defaultHostName(entry);
    if (customName) entry.customName = customName;
    const previous = this.entry?.credential;
    const retain = previous && entry.remember && this.entry.host === host &&
      this.entry.username === username && this.entry.port === entry.port;
    const password = this.password.value();
    if (retain && !password) entry.credential = previous;
    const endpointKey = JSON.stringify([host, Number(port), username]);
    const fingerprint = confirm && this.pendingHost?.endpoint === endpointKey ? this.pendingHost.fingerprint : null;
    this.pendingHost = null;
    this.canSaveOffline = false;
    this.error = "";
    this.busy = true;
    cx.notify();
    cx.spawn(async cx => {
      try {
        let sessions = [];
        let mismatch = false;
        if (!skip) {
          let result;
          try {
            result = await probeLanSessions(entry, password || null, fingerprint);
          } catch (error) {
            this.canSaveOffline = true;
            this.error = error.message || "无法连接主机。";
            return;
          }
          if (result.fingerprint) {
            this.pendingHost = { endpoint: endpointKey, fingerprint: result.fingerprint };
            return;
          }
          if (result.error) {
            this.canSaveOffline = true;
            this.error = result.error;
            return;
          }
          sessions = result.sessions ?? [];
          entry.directory = result.directory ?? directory;
          if (result.project) entry.project = result.project;
          mismatch = result.directoryMismatch === true || (!sessions.length && hasDetachedProject(entry));
        }
        const sameEntry = this.entry && hostKey(this.entry) === hostKey(entry) &&
          !(entry.project && this.entry.project && entry.project !== this.entry.project);
        if (sameEntry && !entry.project && this.entry.project) entry.project = this.entry.project;
        if (!sameEntry) {
          entry.id = formerHostId(entry, sessions) ?? Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
        }
        if (!customName) entry.name = defaultHostName(entry);
        const savePassword = Boolean(password && this.remember);
        if (savePassword) {
          entry.credential = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
          await setLanSshPassword(entry, entry.credential, password);
        }
        const all = hosts();
        if (duplicate(entry.directory) || (this.entry && !all.some(row => row.id === this.entry.id && row.credential === previous))) {
          if (savePassword) await setLanSshPassword(entry, entry.credential, null);
          this.error = "主机列表已变更，请关闭此表单后重试。";
          return;
        }
        this.password.set_value("");
        if (this.entry && this.entry.id !== entry.id) rememberRemoved(this.entry);
        setShared(hostsKey, this.entry ? all.map(row => row.id === this.entry.id ? entry : row) : [...all, entry]);
        localStorage.setItem(storageKey, JSON.stringify({ port, directory }));
        if (previous && entry.credential !== previous) {
          await setLanSshPassword(this.entry, previous, null).catch(() => {});
        }
        this.entry = entry;
        try {
          if (sessions.length || mismatch) await restoreLanSessions(entry.id, sessions, mismatch);
        } catch (error) {
          this.error = error.message || "无法打开已找到的远端会话。";
          return;
        }
        this.busy = false;
        this.close();
      } catch (error) {
        this.error = error.message || "无法保存主机。";
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  close() {
    if (!this.busy) closeOverlay(props().overlay);
  }

  remove(cx) {
    if (this.busy) return;
    this.busy = true;
    this.error = "";
    cx.notify();
    cx.spawn(async cx => {
      try {
        if (this.entry.credential) {
          await setLanSshPassword(this.entry, this.entry.credential, null);
        }
        rememberRemoved(this.entry);
        setShared(hostsKey, hosts().filter(row => row.id !== this.entry.id));
        this.busy = false;
        this.close();
      } catch (error) {
        this.error = error.message || "无法移除 SSH 密码。";
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  targets() {
    return [
      { machine: "", title: "本机" },
      ...machines().filter(machine => machine.name && machine.layout === "ready")
        .map(machine => ({ machine: machine.name, title: machine.name })),
      ...hosts().map(host => ({ machine: "lan:" + host.id, title: host.name, detail: host.directory })),
      { title: "添加主机…" },
    ];
  }

  select(target) {
    this.close();
    if (target.machine === undefined) run("mod.open", { name: "machine-add" });
    else run("space.new", { machine: target.machine });
  }

  key(event, cx) {
    if (this.action === "resume" || this.action === "directory-mismatch") return;
    if (event.key === "escape") this.close();
    else if (this.action === "pick") {
      const targets = this.targets();
      this.at = Math.min(this.at, targets.length - 1);
      if (event.key === "enter") this.select(targets[this.at]);
      else if (event.key === "up") this.at = (this.at + targets.length - 1) % targets.length;
      else if (event.key === "down") this.at = (this.at + 1) % targets.length;
      else return;
      cx.notify();
    } else return;
    cx.stop_propagation();
  }

  picker(t) {
    return v_flex().min_h(0).gap(8)
      .child(div().text_size(16).font_semibold().child("新建工作区"))
      .child(div().text_size(12).text_color(t.muted).child("选择终端运行的主机"))
      .child(v_flex().id("lan-targets").max_h(350).min_h(0).gap(2).overflow_y_scroll()
        .children(this.targets().map((target, index) => h_flex().id("lan-target-" + (target.machine ?? "add"))
          .px(10).py(7).gap(8).items_center().rounded(7)
          .when(index === this.at, el => el.bg(t.hover))
          .cursor_pointer().hover(s => s.bg(t.hover)).on_click(() => this.select(target))
          .child(v_flex().flex_1().min_w(0).gap(3)
            .child(div().truncate().text_size(13).child(target.title))
            .when(Boolean(target.detail), el => el.child(div().truncate().text_size(11).text_color(t.muted).child(target.detail))))
          .when(Boolean(target.detail), el => el.child(div().text_size(11).text_color(t.muted).child("公司内部登录"))))));
  }

  field(key, accessory) {
    const t = theme();
    const secret = key === "password";
    return v_flex().flex_1().min_w(0).gap(5)
      .child(div().text_size(12).text_color(t.muted).child(secret ? "SSH 密码（可选）" : fields[key][0]))
      .child(h_flex().gap(8).items_center()
        .child(Input.new(secret ? this.password : this.inputs[key]).flex_1().min_w(0).h(34).px(9).rounded(8).border_1()
          .border_color(t.input).bg(t.background).text_color(t.foreground).text_size(13))
        .when(Boolean(accessory), row => row.child(accessory)));
  }

  render() {
    const t = theme();
    const root = v_flex().id("lan-workspace").w_full().min_h(0).p(18).gap(12)
      .track_focus(this.handle).on_key_down((event, cx) => this.key(event, cx))
      .text_color(t.foreground);
    if (this.action === "directory-mismatch") {
      return root.child(div().text_size(13).child("恢复失败，目录不一致。"))
        .child(div().text_size(12).text_color(t.muted).child("请在原来的 Mac 上选取原共享目录，再连接这台主机。"));
    }
    if (this.action === "resume") {
      return root.child(div().text_size(13).text_color(t.muted).child(this.error || "正在恢复远程终端…"))
        .when(Boolean(this.error), el => el.child(button("lan-resume", "重试", false, (_event, cx) => this.resume(cx))));
    }
    if (this.action === "pick") return root.child(this.picker(t));
    if ((this.action === "edit" || this.action === "remove") && !this.entry) {
      return root.child(div().text_size(13).child("找不到该公司内部主机。"))
        .child(h_flex().justify_end().child(button("lan-close", "关闭", false, () => this.close())));
    }
    if (this.action === "remove") {
      return root.child(div().text_size(16).font_semibold().child("移除公司内部主机？"))
        .child(div().text_size(12).text_color(t.muted).child(this.entry.name))
        .child(div().text_size(12).text_color(t.muted).child("本机和远程终端都会继续运行。在这台 Mac 上重新添加主机并选择原目录，即可接回原分屏。"))
        .when(Boolean(this.error), el => el.child(div().text_size(12).text_color(t.blocked).child(this.error)))
        .child(h_flex().justify_end().gap(8)
          .child(button("lan-cancel", "取消", false, () => this.close()))
          .child(button("lan-remove", this.busy ? "正在移除…" : "移除", true, (_event, cx) => this.remove(cx))));
    }
    return root
      .child(div().text_size(16).font_semibold().child(this.action === "edit" ? "编辑公司内部主机" : "添加主机"))
      .when(this.action === "add", el => el.child(h_flex().gap(6).items_center().text_size(12)
        .child(div().px(10).py(5).rounded(6).bg(t.hover).child("公司内部登录"))
        .child(div().id("lan-ordinary-ssh").px(10).py(5).rounded(6).cursor_pointer().text_color(t.muted)
          .hover(s => s.bg(t.hover).text_color(t.foreground)).on_click(() => {
            this.close();
            openOverlay({ mod: "machine-add", kind: "dialog", width: 560 });
          }).child("SSH 主机"))))
      .child(this.field("customName"))
      .child(h_flex().gap(8).child(this.field("host")).child(this.field("port")))
      .child(h_flex().gap(8).child(this.field("username")).child(this.field("password")))
      .child(this.field("directory", button("lan-folder", "选取…", false, (_event, cx) => this.chooseFolder(cx))))
      .child(Checkbox.new("lan-remember").checked(this.remember).disabled(this.busy)
        .accessibility_label("在这台 Mac 上记住 SSH 密码")
        .flex().items_center().gap(8).cursor_pointer()
        .on_change((checked, cx) => {
          this.remember = checked;
          cx.notify();
        })
        .child(h_flex().size(16).flex_none().items_center().justify_center().rounded(4).border_1()
          .border_color(this.remember ? t.accent : t.input).bg(this.remember ? t.accent : t.background)
          .when(this.remember, el => el.child(svg("mods/workspace-chrome/check.svg").size(12).text_color(t.accent_foreground))))
        .child(div().text_size(12).child("在这台 Mac 上记住 SSH 密码")))
      .when(Boolean(this.error), el => el.child(div().text_size(12).text_color(t.blocked).child(this.error)))
      .when(Boolean(this.pendingHost), el => el.child(v_flex().gap(4)
        .child(div().text_size(12).child("请核对远端 SSH 主机指纹。"))
        .child(div().text_size(11).text_color(t.muted).child(this.pendingHost.fingerprint))))
      .child(h_flex().justify_end().gap(8)
        .child(button("lan-cancel", "取消", false, () => this.close()))
        .when(this.canSaveOffline, row => row.child(button("lan-save-offline", "稍后连接", false, (_event, cx) => this.save(cx, { skip: true }))))
        .child(button("lan-save", this.busy ? "正在连接…" : this.pendingHost ? "信任并保存" : "保存", true,
          (_event, cx) => this.save(cx, { confirm: Boolean(this.pendingHost) }))));
  }
}
