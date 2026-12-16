import { spawn } from "node:child_process";

const GITLEAKS = process.env.GITLEAKS_PATH?.trim() || "gitleaks";
const SCAN_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 1_000_000;

export type GitleaksFinding = {
  RuleID?: string;
  Description?: string;
  StartLine?: number;
  EndLine?: number;
  StartColumn?: number;
  EndColumn?: number;
  File?: string;
  [key: string]: unknown;
};

/**
 * Run gitleaks against `text` through stdin.
 *
 * Returns the parsed JSON findings array. Rejects if gitleaks exits non-zero,
 * produces malformed JSON, times out, or cannot be spawned.
 */
export function runGitleaks(text: string, signal?: AbortSignal, options?: { cwd?: string; requireReport?: boolean }): Promise<GitleaksFinding[]> {
  return new Promise((resolve, reject) => {
    const configPath = process.env.GITLEAKS_CONFIG?.trim();
    const args = [
      "detect",
      "--pipe",
      "--no-banner",
      ...(configPath ? ["--config", configPath] : []),
      "--report-format",
      "json",
      "--report-path",
      "-",
      "--exit-code",
      "0",
      "--log-level",
      "error",
    ];

    const child = spawn(GITLEAKS, args, {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      cwd: options?.cwd,
    });

    let stdout = "";
    let stderr = "";
    let outputBytes = 0;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      child.kill("SIGTERM");
      const force = setTimeout(() => {
        if (!settled && child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }, 2_000);
      force.unref?.();
      reject(new Error(`gitleaks scan timed out after ${SCAN_TIMEOUT_MS}ms`));
    }, SCAN_TIMEOUT_MS);
    timer.unref?.();

    const onAbort = () => {
      if (!settled) child.kill("SIGTERM");
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const succeed = (findings: GitleaksFinding[]) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(findings);
    };

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    child.stdout.on("data", (chunk: string) => {
      if (outputBytes + Buffer.byteLength(chunk) > MAX_OUTPUT_BYTES) {
        fail(new Error("gitleaks output exceeded 1 MB"));
        child.kill("SIGTERM");
        return;
      }
      outputBytes += Buffer.byteLength(chunk);
      stdout += chunk;
    });

    child.stderr.on("data", (chunk: string) => {
      if (outputBytes + Buffer.byteLength(chunk) > MAX_OUTPUT_BYTES) {
        stderr += chunk.slice(0, Math.max(0, MAX_OUTPUT_BYTES - outputBytes));
        outputBytes = MAX_OUTPUT_BYTES;
        return;
      }
      outputBytes += Buffer.byteLength(chunk);
      stderr += chunk;
    });

    child.on("error", (error) => {
      fail(new Error(`failed to start gitleaks: ${error.message}`));
    });

    child.on("close", (code, signalCode) => {
      if (settled) return;

      if (signalCode) {
        fail(new Error(`gitleaks was terminated (${signalCode})`));
        return;
      }

      if (code !== 0) {
        const detail = stderr.trim() || `exit code ${code}`;
        fail(new Error(`gitleaks failed: ${detail}`));
        return;
      }

      const raw = stdout.trim();
      if (!raw) {
        if (options?.requireReport) fail(new Error("gitleaks did not return a scan report"));
        else succeed([]);
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        fail(new Error("gitleaks returned non-JSON output"));
        return;
      }

      if (!Array.isArray(parsed)) {
        fail(new Error("gitleaks returned an unexpected JSON shape"));
        return;
      }

      succeed(parsed as GitleaksFinding[]);
    });

    child.stdin.on("error", (error) => {
      // EPIPE while gitleaks is shutting down is not a scan failure; close handles it.
      if ((error as NodeJS.ErrnoException).code !== "EPIPE") {
        fail(new Error(`failed to write prompt to gitleaks: ${error.message}`));
      }
    });

    child.stdin.end(text);
  });
}
