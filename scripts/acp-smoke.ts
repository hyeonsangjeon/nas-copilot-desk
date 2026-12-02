import * as acp from "@agentclientprotocol/sdk";
import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { redactForClient } from "../packages/core/src/index.js";

const executable = process.env.COPILOT_CLI_PATH ?? "copilot";
const timeoutMs = Number(process.env.ACP_SMOKE_TIMEOUT_MS ?? 30_000);

const child = spawn(executable, ["--acp", "--stdio"], {
  cwd: process.cwd(),
  stdio: ["pipe", "pipe", "pipe"],
});

const stderrChunks: Buffer[] = [];
child.stderr.on("data", (chunk: Buffer) => {
  stderrChunks.push(chunk);
});

if (!child.stdin || !child.stdout) {
  throw new Error("Failed to start Copilot ACP process with piped stdio.");
}

const output = Writable.toWeb(child.stdin) as WritableStream<Uint8Array>;
const input = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
const stream = acp.ndJsonStream(output, input);

const observedUpdates = new Set<string>();
let permissionRequests = 0;

const client: acp.Client = {
  async requestPermission(params) {
    permissionRequests += 1;
    console.log(
      JSON.stringify({
        event: "requestPermission",
        keys: Object.keys(params).sort(),
        decision: "cancelled",
      }),
    );
    return { outcome: { outcome: "cancelled" } };
  },
  async sessionUpdate(params) {
    const update = params.update as { sessionUpdate?: string };
    observedUpdates.add(update.sessionUpdate ?? "unknown");
    console.log(
      JSON.stringify({
        event: "sessionUpdate",
        update: update.sessionUpdate ?? "unknown",
      }),
    );
  },
};

const connection = new acp.ClientSideConnection((_agent) => client, stream);

async function shutdown(): Promise<void> {
  child.stdin?.end();
  if (!child.killed) {
    child.kill("SIGTERM");
  }
  await new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    setTimeout(resolve, 2_000);
  });
}

async function main(): Promise<void> {
  const timer = setTimeout(() => {
    child.kill("SIGTERM");
  }, timeoutMs);

  try {
    console.log(JSON.stringify({ step: "spawned", executable, args: ["--acp", "--stdio"] }));
    await connection.initialize({
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: {},
    });
    console.log(JSON.stringify({ step: "initialized", protocolVersion: acp.PROTOCOL_VERSION }));

    const session = await connection.newSession({
      cwd: process.cwd(),
      mcpServers: [],
    });
    console.log(JSON.stringify({ step: "newSession", keys: Object.keys(session).sort() }));

    const prompt = "Reply with exactly: ACP smoke OK";
    const result = await connection.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: "text", text: prompt }],
    });

    console.log(
      JSON.stringify({
        step: "prompt",
        stopReason: result.stopReason,
        observedUpdates: [...observedUpdates].sort(),
        permissionRequests,
      }),
    );
  } catch (error) {
    console.error(
      redactForClient(error instanceof Error ? error.stack ?? error.message : String(error)),
    );
    process.exitCode = 1;
  } finally {
    clearTimeout(timer);
    await shutdown();

    const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
    if (stderr.length > 0) {
      console.error(redactForClient(stderr));
    }
  }
}

process.on("SIGINT", () => {
  void shutdown().finally(() => process.exit(130));
});

await main();

