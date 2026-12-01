import { expect, test } from "bun:test";
import { connectedLegacyLanViewers, legacyLanViewers } from "../defaults/mods/spaces/legacy-lan.js";

const home = "/fixture/app";
const spaces = new Set(["shared-office"]);
function record(pid = 112, host = "192.0.2.12", version = 45) {
  return {
    address: `t${pid}`, pid, state: "live", labels: { "herdr.space": "shared-office" },
    argv: ["/bin/node", `${home}/runtime/release-0.1.${version}/workspace.mjs`, JSON.stringify({ host, port: 22 })],
  };
}

test("probe only includes running company viewers started by an older launcher", () => {
  const newer = record(113, "192.0.2.12", 47);
  const unrelated = { ...record(114), labels: { "herdr.space": "other" } };
  const exited = { ...record(115), state: "finished" };
  const impostor = { ...record(116), argv: ["/bin/node", "/other/workspace.mjs", "{}"] };
  expect(legacyLanViewers([record(), newer, unrelated, exited, impostor], spaces, home))
    .toEqual([{ pid: 112, key: "t112:112", host: "192.0.2.12", port: 22 }]);
});

test("a legacy viewer is online only when its SSH and SMB sockets are both established", () => {
  const viewers = legacyLanViewers([record(), record(113, "2001:0DB8:0000:0:0:0:0:0001")], spaces, home);
  const ssh = "f17\nn192.0.2.10:57000->192.0.2.12:22";
  const smb = "f19\nn127.0.0.1:57001->127.0.0.1:57002";
  const ssh6 = "f17\nn[2001:db8::10]:57000->[2001:db8::1]:22";
  expect([...connectedLegacyLanViewers(viewers, `p112\n${ssh}\n${smb}\np113\n${ssh6}\n${smb}`)])
    .toEqual(["t112:112", "t113:113"]);
  expect([...connectedLegacyLanViewers(viewers, `p112\n${ssh}\np113\n${smb}`)]).toEqual([]);
  expect([...connectedLegacyLanViewers(viewers, `p112\n${ssh.replace(":22", ":443")}\n${smb}`)]).toEqual([]);
});
