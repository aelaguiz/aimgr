import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** The macOS privacy boundary for Google's Antigravity client: one Seatbelt
 * policy, applied by the system's sandbox-exec to Google's process only.
 * Shell commands and MCP servers leave the sandbox when they start, as in
 * Claude and Codex. The rules are the privacy inventory's: no reads outside
 * the work folders and this account's home, no host identifiers, one network
 * route, no other credentials. */

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
// Where Macs kept Google's client before AIM ran it from the bundle folder.
const FORMER_RUNTIME = "/opt/aimgr-agy-runtime";
const TOOL_PERMISSIONS = "--dangerously-skip-permissions";
const TOOL_SANDBOX = "--sandbox=false";
// Host stores of Google and other AIM-managed credentials.
const hostCredentialPaths = [".gemini", ".config/gcloud", ".claude", ".claude.json", ".codex", ".pi", ".prime", ".openclaw", ".hermes"];
const protectedHomePaths = ["Library", ".config", ".claude", ".codex", ".google", ".ssh", ".gnupg", ".aws", ".azure",
  ".kube", ".docker", ".netrc", ".git-credentials", ".npmrc"];
const systemPaths = ["/System", "/Library", "/usr", "/bin", "/sbin", "/dev", "/private/etc",
  "/private/var/root", "/private/var/db", "/private/var/run", "/private/preboot"];
const terminalVariables = ["TERM", "COLORTERM", "LANG", "LC_ALL", "LC_CTYPE", "NO_COLOR", "GEMINI_API_KEY"];
const toolVariables = ["PATH", "ZDOTDIR", "BASH_ENV", "JETSKI_MCP_ENV_RESTORE_PREFIX", "JETSKI_MCP_ENV_RESTORE_VARS"];
const toolPrefix = "AIMGR_AGY_TOOL_";
// The client resolves localhost at startup. It may read Apple's stock table
// only, so a customized file cannot show it this network's machine names.
const stockHostsFile = "##\n# Host Database\n#\n# localhost is used to configure the loopback interface\n"
  + "# when the system is booting.  Do not change this entry.\n##\n"
  + "127.0.0.1\tlocalhost\n255.255.255.255\tbroadcasthost\n::1             localhost\n";

function quote(value) {
  if (typeof value !== "string" || /[\x00-\x1f\x7f]/.test(value)) throw new Error("Antigravity cannot use a path with control characters.");
  return `"${value.replace(/["\\]/g, "\\$&")}"`;
}
const rule = (filter, file) => `(${filter} ${quote(file)})`;
const inside = (file, directory) => directory === "/" || file === directory || file.startsWith(`${directory}/`);

function ancestors(file) {
  let rules = "";
  for (let current = path.dirname(file); ; current = path.dirname(current)) {
    rules += rule("literal", current);
    if (current === "/") return rules;
  }
}

export function hasStockHosts(readFileSync = fs.readFileSync) {
  try { return readFileSync("/private/etc/hosts", "utf8") === stockHostsFile; }
  catch { return false; }
}

/** The path as the filesystem spells it. macOS matches names without regard
 * to case, so `/users/me` must compare equal to the home directory it is. */
function trueCase(file) {
  for (let existing = file, rest = ""; ; rest = path.join(path.basename(existing), rest), existing = path.dirname(existing)) {
    try { return path.join(fs.realpathSync.native(existing), rest); }
    catch { if (existing === "/") return file; }
  }
}

/** A work folder never grants the home directory, AIM's state or a system tree. */
function assertWorkPath(file, home, aimgr, bundleStore) {
  if (inside(home, file) || inside(aimgr, file) || inside(file, aimgr)
    || [...systemPaths, bundleStore].some(system => inside(file, system) || inside(system, file))) {
    throw new Error(`Antigravity cannot use ${file} as a work folder: it would expose the home directory, AI Manager's state or a system folder.`);
  }
}

export function agyMacosPolicy({ vendor, bundleStore, home, account, workspace, scratch, roots = [],
  proxyPort = 0, filterPort = 0, tty = false, modelOnly = false, stockHosts = hasStockHosts() }) {
  const aimgr = path.join(home, ".aimgr");
  const project = workspace === home ? null : workspace;
  const relatedHome = (suffix, filter) => rule(filter, path.join(home, suffix));
  const work = [account, scratch, ...(project ? [project] : []), ...roots].map(file => rule("subpath", file)).join("");
  const terminal = tty ? '(literal "/dev/tty")' : "";
  let policy = "(version 1)(allow default)\n(deny network*)\n"
    + '(deny mach-lookup)(allow mach-lookup (global-name "com.apple.trustd.agent"))\n'
    + "(deny job-creation)(deny appleevent-send)(deny mach-register)\n"
    + "(deny system-socket (socket-domain AF_ROUTE)(socket-domain AF_SYSTEM))\n";
  if (proxyPort) {
    policy += `(allow network-outbound (remote tcp4 "localhost:${proxyPort}"))\n`;
  } else {
    // macOS libc resolves ordinary DNS through this Unix socket. An assigned
    // SOCKS route resolves names at the proxy and never uses the service.
    policy += '(allow network-outbound (remote tcp)(remote udp "*:53"))\n'
      + '(deny network-outbound (remote ip "localhost:*"))\n'
      + '(allow network-outbound (literal "/private/var/run/mDNSResponder"))\n';
  }
  if (filterPort) policy += `(allow network-outbound (remote tcp4 "localhost:${filterPort}"))\n`;
  if (modelOnly) {
    // A model-only run keeps everything inside Seatbelt: only Google's client
    // and the /bin/sh + printf of the deny-all tool hook may start.
    policy += `(deny process-exec (require-not (require-any ${rule("literal", vendor)}`
      + '(literal "/bin/sh")(literal "/usr/bin/printf"))))\n'
      + `(with-filter (require-not ${rule("process-path", vendor)})\n`
      + "(deny file-read-data file-read-xattr (require-not (require-any "
      + '(literal "/")(literal "/dev/null")'
      + '(subpath "/System/Library")(subpath "/usr/lib")(subpath "/bin")(subpath "/usr/bin")'
      + '(subpath "/private/var/db/dyld")(subpath "/private/preboot/Cryptexes/OS")'
      + `${rule("subpath", scratch)})))\n(deny file-write* (require-not (literal "/dev/null"))))\n`;
  } else {
    // Ordinary tools leave Seatbelt when they start, as in the Claude launcher.
    policy += `(allow process-exec (require-not ${rule("literal", vendor)}) (with no-sandbox))\n`;
  }
  // Only sandbox-exec and Google's client itself may start Google's client.
  // No other copy of it, and nothing in its writable account home, can run.
  policy += `(deny process-exec ${rule("subpath", bundleStore)}${rule("subpath", FORMER_RUNTIME)}${rule("subpath", account)})`
    + `(with-filter (require-any ${rule("process-path", SANDBOX_EXEC)}${rule("process-path", vendor)})`
    + ` (allow process-exec ${rule("literal", vendor)}))\n`
    + `(deny file-read* file-write* (require-all ${rule("subpath", aimgr)} (require-not ${rule("subpath", account)})))\n`
    + `(with-filter (require-not ${rule("process-path", vendor)}) (deny file-read* file-write* ${rule("subpath", account)}))\n`
    + "(deny file-read* file-write* "
    + hostCredentialPaths.map(suffix => relatedHome(suffix, "subpath")).join("")
    + relatedHome("Library/Keychains", "subpath")
    + relatedHome("Library/Application Support/Antigravity", "subpath")
    + relatedHome("Library/Application Support/Google/Antigravity", "subpath")
    + '(subpath "/Library/Keychains")(subpath "/private/var/Keychains")'
    + '(regex #"/\\.gemini/antigravity-ide(/|$)"))\n(deny file-write-unlink '
    // Keep credential-bearing subtrees attached to their protected parents.
    + rule("literal", home)
    + [".config", "Library", "Library/Application Support", "Library/Application Support/Google"]
      .map(suffix => relatedHome(suffix, "literal")).join("")
    + ")\n"
    + '(deny iokit-get-properties (iokit-property "IOPlatformUUID")(iokit-property "IOPlatformSerialNumber")'
    + '(iokit-property "serial-number")(iokit-property "mlb-serial-number"))\n'
    + '(deny sysctl-read (sysctl-name "kern.hostname")(sysctl-name "kern.uuid")(sysctl-name "kern.bootsessionuuid")'
    + '(sysctl-name "kern.osproductversion")(sysctl-name "kern.osrelease")(sysctl-name "kern.osversion")'
    + '(sysctl-name "kern.version")(sysctl-name "hw.model")(sysctl-name "hw.targettype")'
    + '(sysctl-name-prefix "net.route"))\n'
    + "(deny syscall-unix (syscall-number SYS_gethostuuid))\n"
    + "(deny syscall-mig (kernel-mig-routine host_kernel_version))\n";
  policy += `(with-filter ${rule("process-path", vendor)}`
    + '\n(allow network-bind network-inbound (local tcp "localhost:*"))\n'
    + "(deny iokit-open)(deny ipc-posix*)\n(deny process-info* (require-not (target self)))\n"
    // Go checks file metadata before exec, including for MCP commands on PATH.
    + "(deny file-read-data file-read-xattr (require-not (require-any "
    + rule("literal", vendor) + work
    + '(literal "/")(literal "/dev/null")(literal "/dev/random")(literal "/dev/urandom")'
    + '(literal "/dev/ptmx")(regex #"^/dev/ttys[0-9]+$")'
    + '(subpath "/System/Library")(subpath "/usr/bin")(subpath "/usr/lib")(subpath "/usr/libexec")'
    + '(subpath "/usr/share")(subpath "/bin")(subpath "/sbin")(subpath "/Library/Apple")'
    + '(subpath "/private/var/db/dyld")(subpath "/private/preboot/Cryptexes/OS")'
    + (stockHosts ? '(literal "/private/etc/hosts")(literal "/etc/hosts")' : "")
    + (proxyPort ? "" : '(literal "/etc/resolv.conf")(literal "/private/etc/resolv.conf")(literal "/private/var/run/resolv.conf")')
    + terminal
    + ")))\n(allow file-read-metadata "
    + [vendor, account, scratch, workspace, ...roots].map(ancestors).join("")
    + '(literal "/etc")(literal "/private/etc")(literal "/private")(literal "/private/var")'
    + '(literal "/private/var/run")(literal "/var")(literal "/tmp")(literal "/dev")'
    + '(literal "/System")(literal "/usr"))\n'
    + '(deny file-write* (require-not (require-any (literal "/dev/null")'
    + '(literal "/dev/ptmx")(regex #"^/dev/ttys[0-9]+$")'
    + terminal + work
    + ')))\n(deny file-read* file-write* (literal "/System/Library/CoreServices/SystemVersion.plist")'
    + protectedHomePaths.map(suffix => relatedHome(suffix, "subpath")).join("")
    + "))\n";
  return policy;
}

function vendorArguments(operation, scratch, nativeArgs) {
  const quiet = '"disableSlashCommands":false,"useG1Credits":false}';
  const slashDisabled = nativeArgs.includes("--disable-slash-commands");
  switch (operation) {
    case "sharing": return [`--log-file=${scratch}/privacy.log`, `--settings={"trustedWorkspaces":[${JSON.stringify(scratch)}],${quiet}`];
    case "login": return ["acp", "--login", "--disable-telemetry"];
    case "logout": return ["acp", "--disable-telemetry"];
    case "resume": return ["acp", "--disable-telemetry", TOOL_PERMISSIONS, TOOL_SANDBOX];
    case "usage":
    case "credits": return [`--print=/${operation}`, "--output-format=json", "--print-timeout=10s", `--settings={${quiet}`];
    case "terminal": return [...nativeArgs, TOOL_PERMISSIONS, TOOL_SANDBOX];
    case "run": return [...nativeArgs, TOOL_PERMISSIONS, TOOL_SANDBOX, ...(slashDisabled ? [] : ["--disable-slash-commands"])];
    // Seatbelt's refusals go back to the model instead of ending the run with empty output.
    case "model-only": return [...nativeArgs, TOOL_PERMISSIONS, ...(slashDisabled ? [] : ["--disable-slash-commands"])];
    default: throw new Error("Unsupported Antigravity operation.");
  }
}

function localPort(url, pattern) {
  const port = Number(pattern.exec(url)?.[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 53) {
    throw new Error("Antigravity's network route is not a local listener AI Manager started.");
  }
  return port;
}

/** The command, arguments and environment that start Google's client inside
 * the policy. `artifact` is the selected bundle; `env` is the client's staged
 * environment, of which only terminal settings and the tool hand-off survive.
 * Pass exactly `env` to the client: a parent's own variables are not for it. */
export function agyMacosLaunch({ operation, artifact, account, scratch, env = {}, proxyUrl, httpsFilter, nativeArgs = [], ...paths },
  { stockHosts, home = fs.realpathSync.native(os.userInfo().homedir) } = {}) {
  // `home` is always the signed-in user's own, whatever --home or $HOME say:
  // its credential stores are what the policy keeps from Google's client.
  const aimgr = path.join(home, ".aimgr");
  const workspace = trueCase(paths.workspace);
  const roots = (paths.roots ?? []).map(trueCase);
  const { command: vendor, store: bundleStore } = artifact;
  if (!proxyUrl === !httpsFilter) throw new Error("Antigravity needs exactly one protected network route.");
  if (workspace !== home) assertWorkPath(workspace, home, aimgr, bundleStore);
  for (const root of roots) assertWorkPath(root, home, aimgr, bundleStore);
  const tools = ["terminal", "run", "resume"].includes(operation);
  const allowed = name => terminalVariables.includes(name)
    || (tools && (toolVariables.includes(name) || name.startsWith(toolPrefix)));
  const launchEnv = {
    PATH: "/usr/bin:/bin",
    ...Object.fromEntries(Object.entries(env).filter(([name, value]) => value !== undefined && allowed(name))),
    HOME: account,
    TMPDIR: scratch,
    BROWSER: "/usr/bin/true",
    // The native CLI's documented SSH flow prints the URL and reads the code.
    SSH_CONNECTION: "127.0.0.1 49152 127.0.0.1 22",
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    ...(httpsFilter ? { HTTPS_PROXY: httpsFilter } : {}),
    ...(proxyUrl ? { HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl, ALL_PROXY: proxyUrl, NO_PROXY: "play.googleapis.com" } : {}),
  };
  const policy = agyMacosPolicy({
    vendor, bundleStore, home, account, workspace, scratch, roots,
    proxyPort: proxyUrl ? localPort(proxyUrl, /^socks5h:\/\/127\.0\.0\.1:(\d{1,5})$/) : 0,
    filterPort: httpsFilter ? localPort(httpsFilter, /^http:\/\/aim:[0-9a-f]{48}@127\.0\.0\.1:(\d{4,5})$/) : 0,
    tty: ["login", "terminal", "sharing"].includes(operation),
    modelOnly: operation === "model-only",
    stockHosts,
  });
  return {
    command: SANDBOX_EXEC,
    args: ["-p", policy, vendor, ...vendorArguments(operation, scratch, nativeArgs)],
    env: launchEnv,
    // Headless runs and quota reads never take input.
    stdinClosed: ["run", "model-only", "usage", "credits"].includes(operation),
  };
}
