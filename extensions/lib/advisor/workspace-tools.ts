/**
 * advisor/workspace-tools — enforces strict workspace-root containment on
 * read-only filesystem tools (`read`, `grep`, `find`, `ls`), including symlink
 * resolution, canonical path rewriting (so the tool operates on the exact
 * validated path), and fail-closed error handling.
 */

import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";

const PATH_SCOPED_TOOLS = new Set(["read", "grep", "find", "ls"]);

/**
 * Canonicalize a target path by resolving symlinks. If the leaf does not exist
 * yet, walks up to the nearest existing ancestor and resolves that ancestor's
 * realpath so symlinks anywhere in the prefix are still caught.
 */
function canonicalizePath(targetPath: string): string | undefined {
  try {
    if (existsSync(targetPath)) {
      return realpathSync(targetPath);
    }
    const pendingSegments: string[] = [];
    let current = targetPath;
    while (!existsSync(current)) {
      const parent = dirname(current);
      if (parent === current) return undefined;
      pendingSegments.unshift(current.slice(parent.length).replace(/^[/\\]+/, ""));
      current = parent;
    }
    const realBase = realpathSync(current);
    return resolve(realBase, ...pendingSegments);
  } catch {
    return undefined;
  }
}

export function isPathWithinWorkspace(
  candidatePath: string | undefined,
  workspaceRoot: string,
): { allowed: true; resolvedPath: string } | { allowed: false; reason: string } {
  const canonicalRoot = canonicalizePath(resolve(workspaceRoot));
  if (!canonicalRoot) {
    return { allowed: false, reason: "Workspace root could not be canonicalized." };
  }

  const rawTarget =
    typeof candidatePath === "string" && candidatePath.trim()
      ? candidatePath.trim()
      : canonicalRoot;

  // Reject URI schemes (e.g. file://) and home-directory expansions (~) so the
  // underlying tool cannot resolve alternate paths outside the workspace.
  const cleaned = rawTarget.startsWith("@") ? rawTarget.slice(1) : rawTarget;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(cleaned)) {
    return {
      allowed: false,
      reason: `Access denied: URI paths ("${rawTarget}") are not allowed.`,
    };
  }
  if (cleaned === "~" || cleaned.startsWith("~/") || cleaned.startsWith("~\\")) {
    return {
      allowed: false,
      reason: `Access denied: home-directory paths ("${rawTarget}") are outside the workspace root.`,
    };
  }

  const absoluteTarget = isAbsolute(cleaned)
    ? resolve(cleaned)
    : resolve(canonicalRoot, cleaned);

  const canonicalTarget = canonicalizePath(absoluteTarget);
  if (!canonicalTarget) {
    return { allowed: false, reason: `Path could not be verified within workspace: ${rawTarget}` };
  }

  const rel = relative(canonicalRoot, canonicalTarget);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
    return { allowed: true, resolvedPath: canonicalTarget };
  }

  return {
    allowed: false,
    reason: `Access denied: "${rawTarget}" resolves outside the workspace root.`,
  };
}

/**
 * Wrap read-only filesystem tools (`read`, `grep`, `find`, `ls`) so any `path`
 * argument is canonicalized and verified against `workspaceRoot` (blocking `..`,
 * absolute outside paths, `~`, `file://`, and escaping symlinks), and the
 * verified canonical path is forwarded to the underlying tool.
 */
export function wrapToolsWithWorkspaceBoundary(
  tools: readonly AgentTool<any>[],
  workspaceRoot: string,
): AgentTool<any>[] {
  return tools.map((tool) => {
    if (!PATH_SCOPED_TOOLS.has(tool.name)) return tool;

    return {
      ...tool,
      execute: async (toolCallId, params, signal, onUpdate): Promise<AgentToolResult> => {
        const obj = params && typeof params === "object" ? (params as Record<string, unknown>) : {};
        const rawPath = typeof obj.path === "string" ? obj.path : undefined;
        const check = isPathWithinWorkspace(rawPath, workspaceRoot);
        if (!check.allowed) {
          return {
            content: [{ type: "text", text: check.reason }],
            details: { blocked: true, path: rawPath },
            isError: true,
          };
        }
        // Forward the exact verified canonical path so the underlying tool
        // cannot perform alternate path resolution outside the workspace.
        return tool.execute(toolCallId, { ...obj, path: check.resolvedPath }, signal, onUpdate);
      },
    };
  });
}
