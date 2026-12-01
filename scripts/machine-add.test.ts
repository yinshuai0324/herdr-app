import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const source = await readFile(new URL("../defaults/mods/machine-add/main.js", import.meta.url), "utf8");

function setup(result: any) {
  const calls: string[][] = [];
  const overlays: unknown[] = [];
  const machines: any[] = [];
  const probes: unknown[] = [];
  const timers: ((cx: any) => void)[] = [];
  let task: Promise<void>;
  const values = {
    View: class {}, div() {}, svg() {}, TextView: {}, v_flex() {}, h_flex() {},
    InputState: { new: () => ({ on() {}, focus() {}, set_value() {} }) }, Input: {},
    home: () => "/home/test", readTextFile: async () => null, window: () => null,
    theme() {}, props: () => ({}), closeOverlay() {},
    openOverlay: (...args: unknown[]) => overlays.push(args),
    exec: async (_cmd: string, _args: string[], options: any) => {
      probes.push(options.on);
      return { stdout: "Darwin\n/remote/herdr-core\n" };
    },
    hc: async (args: string[]) => {
      calls.push(args);
      if (args[1] === "add") {
        if (result.code === 0) machines.push({ target: args[2], name: args[2] });
        return result;
      }
      return { code: 0, stdout: JSON.stringify({ machines }) };
    },
  };
  const MachineAdd = new Function(...Object.keys(values), source.replace(/^import .*;\n/gm, "").replace("export default class MachineAdd", "return class MachineAdd"))(...Object.values(values));
  const view = new MachineAdd();
  const cx = {
    notify() {}, focus_handle() {}, spawn(fn: any) { task = fn(cx); },
    timer: { after() {}, every(_ms: number, fn: any) { timers.push(fn); } },
  };
  view.init({}, cx);
  return {
    view, calls, overlays, machines, probes,
    async add(target = "my-host") {
      await task;
      view.typed = target;
      view.add(` ${target} `, cx);
      await task;
    },
    async poll() { timers.forEach((fn) => fn(cx)); await task; },
  };
}

for (const kind of ["hc_missing", "incompatible", "login_needed", "auth_failed", "host_key"]) {
  test(`${kind} gives terminal instructions without starting a terminal`, async () => {
    const s = setup({ code: 1, stdout: JSON.stringify({ error: { kind, message: "needs attention" } }) });
    await s.add();
    expect(s.view.state["my-host"]).toContain("无法添加 my-host");
    expect(s.view.state["my-host"]).toContain("`hc machine add my-host`");
    expect(s.view.state["my-host"]).toContain("`hc machine --help`");
    expect(s.view.isAdded("my-host")).toBe(false);
    expect(s.calls.every((args) => args[0] === "machine")).toBe(true);
    expect(s.overlays).toEqual([]);
  });
}

for (const message of ["Enter password", "Enter passphrase", "new host key", "Permission denied", "needs a login"]) {
  test(`${message} also gives instructions`, async () => {
    const s = setup({ code: 1, stderr: JSON.stringify({ error: { kind: "other", message } }) });
    await s.add();
    expect(s.view.state["my-host"]).toContain("`hc machine add my-host`");
  });
}

for (const [target, quoted] of [
  ["ssh://user@[::1]:2222", "'ssh://user@[::1]:2222'"],
  ["host';echo $HOME", "'host'\\'';echo $HOME'"],
]) {
  test(`instructions quote ${target} as one shell argument`, async () => {
    const s = setup({ code: 1, stdout: JSON.stringify({ error: { kind: "host_key" } }) });
    await s.add(target);
    expect(s.view.state[target]).toContain(`\`hc machine add ${quoted}\``);
    expect(s.calls.find((args) => args[1] === "add")?.[2]).toBe(target);
    const shell = Bun.spawnSync(["sh", "-c", `printf '%s' ${quoted}`]);
    expect(shell.exitCode).toBe(0);
    expect(shell.stdout.toString()).toBe(target);
  });
}

test("pending guidance clears when another terminal adds the host and checks Mac permissions", async () => {
  const s = setup({ code: 1, stdout: JSON.stringify({ error: { kind: "host_key" } }) });
  await s.add();
  await s.poll();
  expect(s.view.pending.has("my-host")).toBe(true);
  expect(s.view.state["my-host"]).toContain("hc machine add my-host");
  expect(s.probes).toEqual([]);
  s.machines.push({ target: "my-host", name: "remote" });
  await s.poll();
  expect(s.view.isAdded("my-host")).toBe(true);
  expect(s.view.state["my-host"]).toBeUndefined();
  expect(s.view.pending.size).toBe(0);
  expect(s.view.typed).toBe("");
  expect(s.view.macs["my-host"]).toEqual({ name: "remote", core: "/remote/herdr-core" });
  expect(s.probes).toEqual(["remote"]);
  const count = s.calls.length;
  await s.poll();
  expect(s.calls.length).toBeGreaterThan(count);
});

test("other failures keep their message and do not poll", async () => {
  const s = setup({ code: 1, stdout: JSON.stringify({ error: { kind: "offline", message: "connection refused" } }) });
  await s.add();
  expect(s.view.state["my-host"]).toBe("connection refused");
  const count = s.calls.length;
  await s.poll();
  expect(s.calls.length).toBe(count);
});

test("success refreshes the list and clears the typed target without opening anything", async () => {
  const s = setup({ code: 0, stdout: "{}" });
  await s.add();
  expect(s.view.isAdded("my-host")).toBe(true);
  expect(s.view.state["my-host"]).toBeUndefined();
  expect(s.view.typed).toBe("");
  expect(s.probes).toEqual(["my-host"]);
  expect(s.calls.every((args) => args[0] === "machine")).toBe(true);
  expect(s.overlays).toEqual([]);
});

test("company hosts support an optional editable name without changing their SSH credential", async () => {
  const lanSource = await readFile(new URL("../integrations/lan-workspace/mod/main.js", import.meta.url), "utf8");
  const endpoint = { host: "192.0.2.12", port: 22, username: "dev", directory: "/project" };
  const legacy = { ...endpoint, id: "legacy", directory: "/legacy", name: "legacy · dev@192.0.2.12", remember: true };
  let hosts: Array<typeof legacy & { customName?: string; credential?: string }> = [legacy];
  let form: { action: string; hostId?: string };
  let pending: Promise<void>;
  const savedPasswords: string[] = [];
  const removedPasswords: string[] = [];
  let storage = new Map<string, string>();
  const common = new Map<string, unknown>();
  const sessions = [{ id: "first" }, { id: "second" }];
  const restores: Array<[string, typeof sessions]> = [];
  let fingerprint: string | null = null;
  const values = {
    View: class {},
    props: () => form,
    closeOverlay() {},
    localStorage: { getItem: (key: string) => storage.get(key), setItem: (key: string, value: string) => storage.set(key, value) },
    InputState: {
      new({ value = "" }) {
        return { value: () => value, set_value(next: string) { value = next; }, on() {}, focus() {}, set_masked() {} };
      },
    },
    shared: (key: string) => key === "lan-workspace.hosts" ? hosts : common.get(key),
    setShared(key: string, next: typeof hosts) {
      if (key === "lan-workspace.hosts") hosts = next;
      else common.set(key, next);
    },
    async probeLanSessions(_entry: object, _password: string | null, trusted: string | null) {
      if (fingerprint) return trusted === fingerprint ? { sessions } : { fingerprint };
      return { sessions: [] };
    },
    async restoreLanSessions(id: string, found: typeof sessions) { restores.push([id, found]); },
    async setLanSshPassword(_entry: object, credential: string, password: string | null) {
      (password === null ? removedPasswords : savedPasswords).push(credential);
    },
  };
  const body = lanSource.replace(/^import .*;\r?\n/gm, "").replace("export default class LanWorkspace", "return class LanWorkspace");
  const LanWorkspace = new Function(...Object.keys(values), body)(...Object.values(values));
  const cx = { notify() {}, focus_handle: () => ({ focus() {} }), spawn(fn: any) { pending = fn(cx); } };
  const open = (action: string, hostId?: string) => {
    storage = new Map(); // Each overlay has its own localStorage.
    form = { action, hostId };
    const view = new LanWorkspace();
    view.init({}, cx);
    return view;
  };
  const save = async (view: any) => {
    view.save(cx);
    await pending;
    expect(view.error).toBe("");
  };

  expect(open("edit", legacy.id).inputs.customName.value()).toBe("");
  const added = open("add");
  for (const [key, value] of Object.entries(endpoint)) added.inputs[key].set_value(String(value));
  added.inputs.customName.set_value("  公司开发机  ");
  added.password.set_value("fixture-password");
  await save(added);
  const host = hosts[1];
  expect(host).toMatchObject({ ...endpoint, name: "公司开发机", customName: "公司开发机" });
  const edit = open("edit", host.id);
  expect(edit.inputs.customName.value()).toBe("公司开发机");
  edit.inputs.customName.set_value("研发主机");
  await save(edit);
  expect(hosts[1]).toMatchObject({ ...endpoint, id: host.id, name: "研发主机", credential: host.credential });
  const reset = open("edit", host.id);
  reset.inputs.customName.set_value(" ");
  await save(reset);
  expect(hosts[1].name).toBe("project · dev@192.0.2.12");
  expect(hosts[1].customName).toBeUndefined();
  expect(hosts[1].credential).toBe(host.credential);
  expect(savedPasswords).toEqual([host.credential!]);

  open("remove", host.id).remove(cx);
  await pending;
  expect(hosts).toEqual([legacy]);
  expect(removedPasswords).toEqual([host.credential!]);
  fingerprint = "SHA256:fixture";
  const readded = open("add");
  for (const [key, value] of Object.entries(endpoint)) readded.inputs[key].set_value(String(value));
  readded.password.set_value("fixture-password");
  await save(readded);
  expect(readded.pendingHost.fingerprint).toBe(fingerprint);
  expect(hosts).toEqual([legacy]);
  expect(restores).toEqual([]);
  readded.save(cx, { confirm: true });
  await pending;
  expect(readded.error).toBe("");
  expect(hosts[1].id).toBe(host.id);
  expect(restores).toEqual([[host.id, sessions]]);
});

// The ssh config reading with real files and a real sh, started the way Herdr
// starts programs, so a Windows home (C:\Users\...) behaves as it does there.
async function hostsUnder(prefix: string) {
  const home = await mkdtemp(join(tmpdir(), prefix));
  try {
    await mkdir(join(home, ".ssh", "config.d"), { recursive: true });
    const config = "Include config.d/*\nHost direct\n";
    await writeFile(join(home, ".ssh", "config"), config);
    await writeFile(join(home, ".ssh", "config.d", "a-work"), "Host work\n  HostName 10.0.0.1\n");
    await writeFile(join(home, ".ssh", "config.d", "b-lab"), "Host lab\n");
    const values = {
      View: class {}, div() {}, svg() {}, TextView: {}, v_flex() {}, h_flex() {}, InputState: {}, Input: {},
      hc() {}, theme() {}, props: () => ({}), closeOverlay() {}, openOverlay() {},
      home: () => home,
      readTextFile: (file: string) => readFile(file, "utf8"),
      exec: async (program: string, args: string[]) => {
        const p = Bun.spawnSync([program, ...args]);
        return { code: p.exitCode, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
      },
    };
    const body = source.replace(/^import .*;\r?\n/gm, "").replace("export default class MachineAdd", "class MachineAdd");
    const parseConfig = new Function(...Object.keys(values), `${body}; return parseConfig;`)(...Object.values(values));
    return (await parseConfig(config)).map((h: any) => [h.alias, h.hostname]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

test("every file a wildcard Include matches is listed", async () => {
  expect(await hostsUnder("herdr-ssh-")).toEqual([["work", "10.0.0.1"], ["lab", null], ["direct", null]]);
});

test("a wildcard Include is listed under a home with a space", async () => {
  expect(await hostsUnder("herdr ssh ")).toEqual([["work", "10.0.0.1"], ["lab", null], ["direct", null]]);
});
