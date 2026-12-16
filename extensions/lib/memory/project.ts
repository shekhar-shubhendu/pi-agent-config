import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename, isAbsolute, relative, sep } from "node:path";

export interface Project {
  id: string;
  root: string;
  name: string;
}

export function resolveProject(cwd: string): Project {
  const canonical = realpathSync(cwd);
  let root = canonical;
  try {
    // Ambient Git overrides must not redirect this extension into another project.
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
    const path = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: canonical, env, encoding: "utf8", timeout: 1_000, maxBuffer: 8_192,
      stdio: ["ignore", "pipe", "ignore"],
    }).replace(/\r?\n$/, "");
    const top = realpathSync(path);
    const child = relative(top, canonical);
    if (isAbsolute(path) && !isAbsolute(child) && child !== ".." && !child.startsWith(`..${sep}`)) root = top;
  } catch {
    // Missing Git, inaccessible repositories, and non-Git directories use cwd.
  }
  return { id: createHash("sha256").update(root).digest("hex"), root, name: basename(root) || root };
}
