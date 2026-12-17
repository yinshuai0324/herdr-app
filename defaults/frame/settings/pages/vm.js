import { div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { exec, openVmDesktop, openAccountBrowser, receiveEnvironment, panes, spaces, run, shared, setShared, appHome, pickFolder, readTextFile, openOverlay, notify, window, props } from "herdr";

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

export const vmPage = {
  initVmDialog(cx) {
    const dialog = props()?.dialog;
    if (dialog === "directory-mappings") {
      this.mappingRows = [];
      this.handle = cx.focus_handle();
      this.handle.focus();
      this.manageMappings(cx, "list-mappings");
      return true;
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
      return true;
    }
    return false;
  },

  initVm(cx) {
    if (!shared("duodian.ubuntu")) return;
    this.resourceRevision = shared("duodian.disk-revision");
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
    });
  },

  copyCommandButton(t, id, command) {
    return this.button(t, id, this.copiedCommand === command ? "已复制" : "复制", (_e, cx) => {
      cx.write_to_clipboard(command);
      this.copiedCommand = command;
      cx.notify();
    });
  },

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
  },

  openVirtualMachine(cx) {
    this.readResources(cx);
    this.refreshImage(cx);
  },

  desktopBusy() {
    return this.desktop?.status === "installing" || ["installing", "uninstalling"].includes(this.desktop?.cindy?.status);
  },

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
  },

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
  },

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
  },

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
  },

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
  },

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
  },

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
      if (!Object.keys(changes).length) return this.closeWindow();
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
        this.closeWindow();
      } catch (e) {
        this.resourceError = e.message;
        try { this.resources = await this.vmCommand("disk-info"); } catch { this.resources = null; }
      } finally {
        setShared("duodian.disk-revision", Date.now());
        this.resourceBusy = null;
        cx.notify();
      }
    });
  },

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
  },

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
      .child(this.button(t, "st-map-close", "关闭", () => this.closeWindow()))
      .when(!this.mappingBusy, el => el.child(this.mappingsLoaded
        ? this.button(t, "st-map-add", "添加目录", (_e, cx) => this.manageMappings(cx, "add-mapping"))
        : this.button(t, "st-map-refresh", "重试", (_e, cx) => this.manageMappings(cx, "list-mappings")))));
  },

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
      .child(this.button(t, "st-vm-cancel", "取消", () => this.closeWindow()))
      .when(!this.resourceBusy, el => el.child(info
        ? this.button(t, "st-vm-confirm", confirm, (_e, cx) => this.applySize(cx)).bg(t.solid).text_color(t.solid_foreground).hover(s => s.bg(t.solid).opacity(0.88))
        : this.button(t, "st-vm-retry", "重试", (_e, cx) => this.readResources(cx)))));
    return panel;
  },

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
  },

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
  },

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
      ...(props()?.canProvision === true ? [
        this.row(t, "开户虚拟机", "创建独立环境，交付给已授权的账号。",
          this.button(t, "st-vm-provision", "管理", () => openAccountBrowser())),
      ] : []),
      ...(props()?.receivedEnvironment === "pending" ? [
        this.row(t, "接收虚拟机", "有一台待接收的虚拟机，导入后独立运行。",
          this.button(t, "st-vm-receive", "导入并打开", () => receiveEnvironment())),
      ] : ["local", "local-pending"].includes(props()?.receivedEnvironment) ? [
        this.row(t, "已接收的虚拟机", props().receivedEnvironment === "local-pending"
          ? "有待处理的交付，本机副本已保留。" : "使用当前账号的网络代理。",
          this.button(t, "st-vm-receive", "管理", () => receiveEnvironment())),
      ] : []),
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
        this.row(t, "手机接回终端", "允许同账号的 iPhone 查看和操作当前虚拟环境中已打开的终端。",
          info ? this.button(t, "st-mobile-access", info.mobileAccess ? "关闭" : "开启", (_e, cx) => {
            if (this.resourceBusy) return;
            this.resourceBusy = "mobile";
            cx.spawn(async cx => {
              try { info.mobileAccess = await this.vmCommand("mobile-access", info.mobileAccess ? "disable" : "enable"); }
              catch (e) { this.resourceError = e.message; }
              finally { this.resourceBusy = null; cx.notify(); }
            });
          }) : div()),
        this.row(t, "网络代理", proxy?.error ?? proxy?.label, reconnect),
        ...this.sshRows(t, info, busy),
      ]))
      .child(this.imageSettings(t));
  },
};
