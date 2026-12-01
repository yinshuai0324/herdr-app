// Existing viewers keep the launcher they originally started with when the
// app updates. Releases before 0.1.47 do not report a connection label.
export function legacyLanViewers(records, spaces, home) {
  const runtime = `${home}/runtime/`;
  return records.flatMap(terminal => {
    const { argv, pid, labels, state, address } = terminal;
    if (state !== "live" || !Number.isInteger(pid) || pid < 1 ||
        !spaces.has(labels?.["herdr.space"]) || typeof address !== "string" ||
        !argv?.[1]?.startsWith(runtime)) return [];
    const version = /^release-0\.1\.(\d+)\/workspace\.mjs$/.exec(argv[1].slice(runtime.length));
    if (!version || Number(version[1]) >= 47) return [];
    try {
      const { host, port } = JSON.parse(argv[2]);
      if (typeof host === "string" && Number.isInteger(port) && port > 0 && port <= 65535) {
        return [{ pid, key: `${address}:${pid}`, host, port }];
      }
    } catch {}
    return [];
  });
}

function ip(address) {
  const base = address.toLowerCase().replace(/^\[|\]$/g, "");
  if (!base.includes(":")) return base;
  const [value, scope] = base.split("%");
  const [left, right] = value.split("::");
  const leading = left ? left.split(":") : [];
  const trailing = right ? right.split(":") : [];
  const missing = right === undefined ? 0 : 8 - leading.length - trailing.length;
  return [...leading, ...Array(Math.max(0, missing)).fill("0"), ...trailing]
    .map(part => part.replace(/^0+(?=[\da-f])/, "")).join(":") + (scope ? `%${scope}` : "");
}

export function connectedLegacyLanViewers(viewers, lsof) {
  const byPid = new Map(viewers.map(view => [view.pid, { view, ssh: false, smb: false }]));
  let current;
  for (const line of lsof.split("\n")) {
    if (line.startsWith("p")) {
      current = byPid.get(Number(line.slice(1)));
    } else if (current && line.startsWith("n")) {
      const [local, peer] = line.slice(1).split("->");
      const remote = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(peer ?? "");
      if (!remote) continue;
      if (Number(remote[2]) === current.view.port && ip(remote[1]) === ip(current.view.host)) {
        current.ssh = true;
      } else if (local.startsWith("127.0.0.1:") && remote[1] === "127.0.0.1") {
        // The forwarded SMB stream connects the viewer to its own local SMB server.
        current.smb = true;
      }
    }
  }
  return new Set([...byPid.values()].filter(v => v.ssh && v.smb).map(v => v.view.key));
}
