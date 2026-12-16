#!/usr/bin/env python3
"""Check native Antigravity filesystem policy against temporary macOS fixtures."""

from pathlib import Path
import json
import os
import platform
import pty
import shutil
import subprocess
import tempfile


def main():
    if platform.system() != "Darwin":
        raise SystemExit("This fixture requires macOS Seatbelt.")
    repo = Path(__file__).resolve().parents[2]
    node = shutil.which("node") or "/opt/homebrew/bin/node"
    with tempfile.TemporaryDirectory(prefix="aim-agy-credential-boundary-") as directory:
        root = Path(directory).resolve()
        home, workspace, scratch = (root / leaf for leaf in ("home", "workspace", "scratch"))
        aimgr = home / ".aimgr"
        account = aimgr / "agy/fixture/home"
        fixture_paths = [
            aimgr / "claude-integrations/figma/grant.json", aimgr / "accounts/fixture-auth",
            home / ".gemini/antigravity-cli/installation_id", home / ".claude.json", home / ".codex/.env",
            home / ".pi/agent/auth.json", home / ".prime/agent/auth.json",
            home / ".openclaw/agents/fixture/agent/auth-profiles.json", home / ".hermes/profiles/fixture/auth.json",
            account / ".gemini/antigravity-cli/antigravity-oauth-token", workspace / "fixture-input",
        ]
        for path in fixture_paths:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("synthetic\n")
        (home / "fixture-input").write_text("private home file")
        (home / "workspace").mkdir()
        (home / "workspace/fixture-input").write_text("ordinary working file")
        scratch.mkdir()
        store, tool = root / "bundles", root / "tool"
        vendor = store / "reviewed/agy"
        vendor.parent.mkdir(parents=True)
        subprocess.run([
            "/usr/bin/clang", "-O2", "-Wall", "-Wextra", "-Werror",
            repo / "test/fixtures/agy/privacy-macos.c", "-o", vendor,
        ], check=True, timeout=30)
        shutil.copy2(vendor, tool)

        def sandboxed(mode, cwd, tty=False):
            options = {"vendor": str(vendor), "bundleStore": str(store), "home": str(home), "account": str(account),
                       "workspace": str(cwd), "scratch": str(scratch), "roots": [str(home / "workspace")] if cwd == home else [],
                       "proxyPort": 9, "tty": tty}
            policy = subprocess.run([
                node, "--input-type=module", "-e",
                "import { agyMacosPolicy } from " + json.dumps(str(repo / "src/privacy/agy-macos-sandbox.js")) + ";"
                "process.stdout.write(agyMacosPolicy(JSON.parse(process.argv[1])));", json.dumps(options),
            ], check=True, capture_output=True, text=True, timeout=30).stdout
            return ["/usr/bin/sandbox-exec", "-p", policy, str(vendor), mode, home, aimgr, account, cwd, scratch, tool]

        subprocess.run([vendor, "control", home, aimgr, account, workspace, scratch, tool], cwd=workspace, check=True, timeout=15)
        for cwd in (workspace, home):
            if subprocess.run(sandboxed("vendor", cwd), cwd=cwd, timeout=15).returncode:
                raise SystemExit(f"Native policy check failed in {cwd.name}.")
        command = [str(part) for part in sandboxed("terminal", workspace, tty=True)]
        pid, master = pty.fork()
        if pid == 0:
            os.chdir(workspace)
            os.execv(command[0], command)
        output = b""
        try:
            while True:
                try:
                    chunk = os.read(master, 4096)
                except OSError:
                    break
                if not chunk:
                    break
                output += chunk
            _, status = os.waitpid(pid, 0)
            if os.waitstatus_to_exitcode(status) != 0:
                raise SystemExit(f"Native terminal policy check failed: {output[-300:]!r}")
        finally:
            os.close(master)
    print("Antigravity Seatbelt protects host credentials and retains selected vendor and workspace access.")


if __name__ == "__main__":
    main()
