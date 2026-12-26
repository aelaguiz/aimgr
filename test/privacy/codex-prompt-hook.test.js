import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CODEX_PROMPT_HOOK_KEY, codexPromptHookArgs as hookArgs, codexPromptHookHash } from "../../src/privacy/codex-prompt-hook.js";

const NO_SYSTEM = path.join(os.tmpdir(), "codex-prompt-hook-no-system-dir");
const codexPromptHookArgs = (command, args, options) => hookArgs(command, args, { version: "0.177.1", systemDir: NO_SYSTEM, ...options });
const installed = (...input) => {
  const result = codexPromptHookArgs(...input);
  assert.equal(result.skipped, null);
  return result.args;
};
const skipped = (command, args, options, pattern) => {
  const result = codexPromptHookArgs(command, args, options);
  assert.deepEqual(result.args, args, "the launch keeps its own arguments, so every hook stays off");
  assert.match(result.skipped, pattern);
};

test("trust hash matches the one approved Codex 0.177.1 lists for the same session-flag hook", () => {
  // hooks/list on the approved 0.177.1 binary for
  // -c hooks.UserPromptSubmit=[{hooks=[{type="command",command="/usr/bin/true",timeout=25,additionalContextLimit=0}]}]
  assert.equal(codexPromptHookHash("/usr/bin/true"),
    "sha256:81df6f2f9fbc5ecd0bb62c502978d19a12c89902d96153aaad306a5f97b20e0f");
});

test("swaps --disable hooks for only the named hook and switches off every hook the user trusts", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-prompt-hook-"));
  try {
    fs.writeFileSync(path.join(home, "config.toml"), [
      "[hooks.state]",
      '[hooks.state."plugin@market:hooks/hooks.json:session_start:0:0"]',
      'trusted_hash = "sha256:aa"',
      `[hooks.state.${JSON.stringify(CODEX_PROMPT_HOOK_KEY)}]`,
      "enabled = false",
      "",
    ].join("\n"));
    fs.writeFileSync(path.join(home, "yolo.config.toml"),
      '[hooks.state."/repo/.codex/hooks.json:stop:0:0"]\ntrusted_hash = "sha256:bb"\n');
    const command = "/usr/bin/python3 -B '/x/runtime_delivery.py' codex /home 'https://pods.example'";
    const args = installed(command,
      ["-p", "yolo", "--disable", "hooks", "--disable", "memories", "--add-dir", "/w", "--", "--disable hooks"],
      { settingsHome: home, cwd: home });
    assert.deepEqual(args, [
      "--enable", "hooks",
      "-c", `hooks.UserPromptSubmit=[{hooks=[{type="command",command=${JSON.stringify(command)},timeout=25,additionalContextLimit=0}]}]`,
      "-c", `hooks.state={${JSON.stringify(CODEX_PROMPT_HOOK_KEY)}={trusted_hash=${JSON.stringify(codexPromptHookHash(command))},enabled=true},`
        + `"/repo/.codex/hooks.json:stop:0:0"={enabled=false},"plugin@market:hooks/hooks.json:session_start:0:0"={enabled=false}}`,
      "-p", "yolo", "--disable", "memories", "--add-dir", "/w", "--", "--disable hooks",
    ]);
    assert.deepEqual(installed("/bin/true", ["--disable=hooks"], { settingsHome: path.join(home, "absent"), cwd: home }).slice(-2),
      ["-c", `hooks.state={${JSON.stringify(CODEX_PROMPT_HOOK_KEY)}={trusted_hash=${JSON.stringify(codexPromptHookHash("/bin/true"))},enabled=true}}`]);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("a seat's session-start hooks are each trusted by their own key and hash", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-session-hooks-"));
  try {
    const key = index => `/<session-flags>/config.toml:session_start:0:${index}`;
    fs.writeFileSync(path.join(home, "config.toml"), `[hooks.state.${JSON.stringify(key(1))}]\nenabled = false\n`);
    const args = installed("/bin/true", ["--disable", "hooks"], { settingsHome: home, cwd: home, sessionStartCommands: ["/bin/a", "/bin/b"] });
    const hook = command => `{type="command",command="${command}",timeout=10,additionalContextLimit=0}`;
    assert.ok(args.includes(`hooks.SessionStart=[{hooks=[${hook("/bin/a")},${hook("/bin/b")}]}]`));
    const trust = (name, command, ...rest) => `${JSON.stringify(name)}={trusted_hash=${JSON.stringify(codexPromptHookHash(command, ...rest))},enabled=true}`;
    assert.equal(args.at(-1), `hooks.state={${[trust(CODEX_PROMPT_HOOK_KEY, "/bin/true"),
      trust(key(0), "/bin/a", "session_start", 10), trust(key(1), "/bin/b", "session_start", 10)].join(",")}}`);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("refuses a launcher mistake: no --disable hooks, other hook trust settings, or a bad command", () => {
  const options = { settingsHome: "/nonexistent", cwd: "/" };
  for (const args of [[], ["--", "--disable", "hooks"], ["--disable", "memories"]]) {
    assert.throws(() => codexPromptHookArgs("/bin/true", args, options), /needs the launch's own --disable hooks/);
  }
  for (const extra of [["--dangerously-bypass-hook-trust"], ["--enable", "hooks"], ["--disable", "codex_hooks"],
    ["-c", "bypass_hook_trust=true"], ["-c", 'hooks.state."k".trusted_hash="x"'], ["-c", "features.codex_hooks=true"]]) {
    assert.throws(() => codexPromptHookArgs("/bin/true", ["--disable", "hooks", ...extra], options), /other hook settings/);
  }
  for (const command of ["", " ", "a\nb", "a\u0000b", 7]) {
    assert.throws(() => codexPromptHookArgs(command, ["--disable", "hooks"], options), /printable command line/);
  }
});

test("installs the hook only when Codex would list no other hook, and otherwise keeps every hook off", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-prompt-hook-list-"));
  try {
    const settingsHome = path.join(root, "settings"), codexHome = path.join(root, "build"), cwd = path.join(root, "repo", "seat");
    for (const dir of [settingsHome, codexHome, cwd, path.join(root, "repo", ".git")]) fs.mkdirSync(dir, { recursive: true });
    const plugin = path.join(codexHome, "plugins", "cache", "i-have-adhd", "i-have-adhd", "0.5.0");
    fs.mkdirSync(path.join(plugin, "hooks"), { recursive: true });
    fs.writeFileSync(path.join(plugin, "hooks", "hooks.json"), "{}");
    const declared = path.join(codexHome, "plugins", "cache", "market", "declared", "1.0.0");
    fs.mkdirSync(path.join(declared, ".codex-plugin"), { recursive: true });
    fs.writeFileSync(path.join(declared, ".codex-plugin", "plugin.json"), '{"hooks":"./h.json"}');
    fs.mkdirSync(path.join(codexHome, "plugins", "cache", "market", "plain", "1.0.0"), { recursive: true });
    // Above the Git root, so not a project layer of this launch.
    fs.mkdirSync(path.join(root, ".codex"));
    fs.writeFileSync(path.join(root, ".codex", "hooks.json"), "{}");
    // Plugins carrying hooks stay as the user and launcher set them; AIM never switches one off.
    skipped("/bin/true", ["--disable", "hooks"], { settingsHome, codexHome, cwd },
      /plugin declared@market, i-have-adhd@i-have-adhd is on and carries hooks Codex would ask to review/);
    const work = ["--disable", "hooks", "-c", "plugins.i-have-adhd@i-have-adhd.enabled=false"];
    skipped("/bin/true", work, { settingsHome, codexHome, cwd }, /plugin declared@market is on/);
    fs.writeFileSync(path.join(settingsHome, "config.toml"), '[plugins."declared@market"]\nenabled = false\n');
    assert.deepEqual(installed("/bin/true", work, { settingsHome, codexHome, cwd }).slice(6), work.slice(2),
      "managed Work's own switch stays in the launch and nothing is added");
    skipped("/bin/true", [...work, "-c", "plugins.declared@market.enabled=true"], { settingsHome, codexHome, cwd }, /plugin declared@market is on/);
    fs.writeFileSync(path.join(settingsHome, "yolo.config.toml"), '[plugins."declared@market"]\nenabled = true\n');
    skipped("/bin/true", ["-p", "yolo", ...work], { settingsHome, codexHome, cwd }, /plugin declared@market is on/);
    fs.rmSync(path.join(settingsHome, "yolo.config.toml"));
    skipped("/bin/true", [...work, "-c", 'plugins={"declared@market"={enabled=true}}'], { settingsHome, codexHome, cwd },
      /the launch sets plugins in a form AIM does not read/);
    for (const quoted of ['plugins."i-have-adhd@i-have-adhd".enabled=false', "plugins.i-have-adhd@i-have-adhd.enabled = false"]) {
      skipped("/bin/true", ["--disable", "hooks", "-c", quoted], { settingsHome, codexHome, cwd }, /in a form AIM does not read/);
    }
    fs.writeFileSync(path.join(settingsHome, "config.toml"), '[plugins."declared@market"]\nenabled = false\n[plugins."i-have-adhd@i-have-adhd"]\nenabled = false\n');

    const userConfig = fs.readFileSync(path.join(settingsHome, "config.toml"), "utf8");
    const refuse = (pattern, setup, undo, options = {}) => {
      setup();
      try { skipped("/bin/true", ["--disable", "hooks"], { settingsHome, codexHome, cwd, ...options }, pattern); }
      finally { undo(); }
    };
    refuse(/0\.178\.0 is not a version this hook was verified on/, () => {}, () => {}, { version: "0.178.0" });
    refuse(/undefined is not a version/, () => {}, () => {}, { version: undefined });
    const system = path.join(root, "etc-codex");
    for (const [name, text] of [["hooks.json", "{}"], ["config.toml", "[[hooks.Stop]]\n"], ["managed_config.toml", "[hooks.state]\n"],
      ["requirements.toml", "[hooks]\nallow_managed_hooks_only = true\n"], ["managed_config.toml", '[plugins."declared@market"]\nenabled = true\n']]) {
      refuse(/configures hooks or plugins for every Codex on this machine/, () => { fs.mkdirSync(system); fs.writeFileSync(path.join(system, name), text); },
        () => fs.rmSync(system, { recursive: true }), { systemDir: system });
    }
    refuse(/is not valid TOML/, () => fs.writeFileSync(path.join(settingsHome, "config.toml"), "[hooks\n"),
      () => fs.writeFileSync(path.join(settingsHome, "config.toml"), userConfig));
    const odd = path.join(codexHome, "plugins", "cache", "market", "dotted.name", "1.0.0", "hooks");
    refuse(/plugin dotted\.name@market is on/,
      () => { fs.mkdirSync(odd, { recursive: true }); fs.writeFileSync(path.join(odd, "hooks.json"), "{}"); },
      () => fs.rmSync(path.join(codexHome, "plugins", "cache", "market", "dotted.name"), { recursive: true }));
    assert.equal(installed("/bin/true", ["--disable", "hooks"], { settingsHome, codexHome, cwd }).length, 6);
    refuse(/forced com\.openai\.codex requirements_toml_base64 configures hooks or plugins/, () => {}, () => {},
      { managed: [{ source: "/etc/codex/requirements.toml", value: {} },
        { source: "forced com.openai.codex requirements_toml_base64", value: { hooks: { allow_managed_hooks_only: true } } }] });
    if (process.getuid?.() !== 0) {
      const cache = path.join(codexHome, "plugins", "cache", "market");
      refuse(/could not be read/, () => fs.chmodSync(cache, 0o000), () => fs.chmodSync(cache, 0o755));
      const hooks = path.join(plugin, "hooks");
      refuse(/could not be read/, () => fs.chmodSync(hooks, 0o000), () => fs.chmodSync(hooks, 0o755));
    }
    refuse(/settings define hooks of their own/, () => fs.appendFileSync(path.join(settingsHome, "config.toml"),
      '[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "/bin/true"\n'), () => fs.writeFileSync(path.join(settingsHome, "config.toml"), userConfig));
    refuse(/settings define hooks of their own/, () => fs.writeFileSync(path.join(codexHome, "hooks.json"), "{}"),
      () => fs.rmSync(path.join(codexHome, "hooks.json")));
    for (const folder of [path.join(cwd, ".codex"), path.join(root, "repo", ".codex")]) {
      refuse(/defines project hooks or plugins/, () => { fs.mkdirSync(folder); fs.writeFileSync(path.join(folder, "hooks.json"), "{}"); },
        () => fs.rmSync(folder, { recursive: true }));
    }
    for (const text of ["[hooks.Stop]\n", '[plugins."declared@market"]\nenabled = true\n']) {
      refuse(/defines project hooks or plugins/, () => { fs.mkdirSync(path.join(cwd, ".codex")); fs.writeFileSync(path.join(cwd, ".codex", "config.toml"), text); },
        () => fs.rmSync(path.join(cwd, ".codex"), { recursive: true }));
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("a Pod Base seat keeps the installed skill while its legacy hook is off", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-prompt-skill-"));
  try {
    const home = path.join(root, "codex");
    const cwd = path.join(root, "seat");
    const skills = path.join(cwd, ".agents", "skills");
    const plugin = path.join(home, "plugins", "cache", "i-have-adhd", "i-have-adhd", "0.5.0");
    const installed = path.join(plugin, "skills", "i-have-adhd");
    for (const directory of [skills, installed, path.join(plugin, "hooks"), path.join(plugin, ".codex-plugin")]) {
      fs.mkdirSync(directory, { recursive: true });
    }
    fs.writeFileSync(path.join(cwd, ".pod-skills.json"), "{}");
    fs.writeFileSync(path.join(installed, "SKILL.md"), "--Original skill--");
    fs.writeFileSync(path.join(plugin, ".codex-plugin", "plugin.json"),
      '{"name":"i-have-adhd","skills":"./skills/"}');
    fs.writeFileSync(path.join(plugin, "hooks", "hooks.json"), "{}");
    const options = { settingsHome: home, cwd };
    const args = ["--disable", "hooks", "-c", "plugins.i-have-adhd@i-have-adhd.enabled=true", "--", "Original prompt"];
    const delivery = codexPromptHookArgs("/bin/true", args, options);
    assert.equal(delivery.skipped, null);
    assert.deepEqual(delivery.args.slice(-4), ["-c", "plugins.i-have-adhd@i-have-adhd.enabled=false", "--", "Original prompt"]);
    const aliases = fs.readdirSync(skills);
    assert.equal(aliases.length, 1);
    assert.equal(fs.realpathSync(path.join(skills, aliases[0], "SKILL.md")), fs.realpathSync(path.join(installed, "SKILL.md")));
    const second = codexPromptHookArgs("/bin/true", args, options);
    delivery.releaseSkill();
    assert.equal(fs.readdirSync(skills).length, 1, "another invocation owns its own alias");
    second.releaseSkill();
    assert.deepEqual(fs.readdirSync(skills), []);
    const stale = "pod-base-i-have-adhd-2147483647-10000000-1000-4000-8000-100000000000";
    fs.symlinkSync(installed, path.join(skills, stale), "dir");
    const running = codexPromptHookArgs("/bin/true", args, options);
    fs.symlinkSync(installed, path.join(skills, stale), "dir");
    const work = codexPromptHookArgs("/bin/true", ["--disable", "hooks", "-c", "plugins.i-have-adhd@i-have-adhd.enabled=false"], options);
    assert.equal(work.skipped, null);
    assert.equal(work.releaseSkill, undefined);
    assert.equal(fs.lstatSync(path.join(skills, stale), { throwIfNoEntry: false }), undefined);
    assert.equal(fs.readdirSync(skills).length, 1, "keep the invocation that is still running");
    running.releaseSkill();
    fs.writeFileSync(path.join(plugin, ".mcp.json"), "{}");
    const pluginWithMcp = codexPromptHookArgs("/bin/true", args, options);
    assert.match(pluginWithMcp.skipped, /i-have-adhd@i-have-adhd.*additional capabilities/);
    assert.deepEqual(pluginWithMcp.args, args);
    assert.deepEqual(fs.readdirSync(skills), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
