import fs from "node:fs";
import path from "node:path";

export function retiredSkillArgs(policy, { home, codexHome }) {
  const names = JSON.parse(policy);
  if (!Array.isArray(names) ||
      names.some(name => typeof name !== "string" || !/^[a-z][a-z0-9-]*$/.test(name))) {
    throw new Error("Retired skills must be skill directory names.");
  }
  const roots = [path.join(home, ".agents", "skills"), path.join(codexHome, "skills")];
  const files = new Set();
  for (const root of roots) {
    for (const name of names) {
      const file = path.join(root, name, "SKILL.md");
      if (fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
        files.add(fs.realpathSync(file));
      }
    }
  }
  if (files.size === 0) return [];
  const selectors = [...files].sort().map(file => `{path=${JSON.stringify(file)},enabled=false}`);
  return ["-c", `skills.config=[${selectors.join(",")}]`];
}
