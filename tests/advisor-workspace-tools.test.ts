import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { loadProjectContext } from "../extensions/lib/advisor/runtime.ts";
import {
  isPathWithinWorkspace,
  wrapToolsWithWorkspaceBoundary,
} from "../extensions/lib/advisor/workspace-tools.ts";

function makeDummyTool(name: string): AgentTool<any> {
  return {
    name,
    label: name,
    description: name,
    parameters: { type: "object", properties: { path: { type: "string" } } },
    execute: async (_id, params) => ({
      content: [{ type: "text", text: `ok:${params?.path ?? "(root)"}` }],
      details: {},
    }),
  };
}

describe("advisor/workspace-tools", () => {
  it("allows workspace files and denies traversal, absolute outside paths, and escaping symlinks", async () => {
    const base = mkdtempSync(join(tmpdir(), "advisor-ws-"));
    try {
      const workspace = join(base, "repo");
      const outside = join(base, "secrets");
      mkdirSync(join(workspace, "src"), { recursive: true });
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(workspace, "src", "index.ts"), "export const x = 1;");
      writeFileSync(join(outside, "key.txt"), "top-secret");
      symlinkSync(join(outside, "key.txt"), join(workspace, "src", "escape-link.txt"));

      assert.equal(isPathWithinWorkspace("src/index.ts", workspace).allowed, true);
      assert.equal(isPathWithinWorkspace(undefined, workspace).allowed, true);
      assert.equal(isPathWithinWorkspace("src/nonexistent.ts", workspace).allowed, true);
      assert.equal(isPathWithinWorkspace("../secrets/key.txt", workspace).allowed, false);
      assert.equal(isPathWithinWorkspace(join(outside, "key.txt"), workspace).allowed, false);
      assert.equal(isPathWithinWorkspace("src/escape-link.txt", workspace).allowed, false);

      const wrapped = wrapToolsWithWorkspaceBoundary(
        [makeDummyTool("read"), makeDummyTool("grep"), makeDummyTool("advise")],
        workspace,
      );
      const read = wrapped.find((t) => t.name === "read")!;
      const grep = wrapped.find((t) => t.name === "grep")!;
      const advise = wrapped.find((t) => t.name === "advise")!;

      // Valid path forwards canonical resolved path to the underlying tool.
      const okRes = await read.execute("1", { path: "src/index.ts" });
      assert.equal(okRes.isError, undefined);
      assert.match((okRes.content[0] as any).text, /ok:.*src\/index\.ts/);
      assert.ok((okRes.content[0] as any).text.startsWith("ok:/"));

      // Rejects home expansion (~) and file:// URI schemes.
      assert.equal(isPathWithinWorkspace("~/.ssh/id_rsa", workspace).allowed, false);
      assert.equal(isPathWithinWorkspace("file:///etc/passwd", workspace).allowed, false);

      // Symlinked AGENTS.md escaping workspace is ignored by loadProjectContext.
      symlinkSync(join(outside, "key.txt"), join(workspace, "AGENTS.md"));
      assert.equal(loadProjectContext(workspace), undefined);

      const blockedTraversal = await read.execute("2", { path: "../secrets/key.txt" });
      assert.equal(blockedTraversal.isError, true);
      assert.match((blockedTraversal.content[0] as any).text, /Access denied/);

      const blockedSymlink = await grep.execute("3", { path: "src/escape-link.txt" });
      assert.equal(blockedSymlink.isError, true);
      assert.match((blockedSymlink.content[0] as any).text, /Access denied/);

      // Non-filesystem tools (like advise) are passed through untouched.
      const adviseRes = await advise.execute("4", { path: "/etc/passwd" });
      assert.equal(adviseRes.isError, undefined);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
