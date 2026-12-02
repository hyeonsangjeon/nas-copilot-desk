import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import { ClientSafeError } from "@nas-copilot-desk/core";
import {
  createMlxRunner,
  createMlxRuntimeManager,
  createOllamaRunner,
  createOllamaRuntimeManager,
} from "./local-llm-runtime.js";

async function startLocalServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
): Promise<{ server: http.Server; baseUrl: string; port: number }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => handler(req, Buffer.concat(chunks).toString("utf8"), res));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return { server, port: address.port, baseUrl: `http://127.0.0.1:${address.port}` };
}

describe("Local Ollama and Apple Silicon MLX adapters", () => {
  it("discovers Ollama models via /api/tags, streams NDJSON /api/chat, and supports cancellation", async () => {
    let holdStream: http.ServerResponse | undefined;
    let chatCalls = 0;

    const { server, baseUrl } = await startLocalServer((req, rawBody, res) => {
      if (req.method === "GET" && req.url === "/api/tags") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          models: [{ name: "qwen2.5-coder:32b" }, { name: "llama3.3:70b" }],
        }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/chat") {
        chatCalls += 1;
        const parsed = JSON.parse(rawBody) as { model: string; stream: boolean };
        assert.equal(parsed.model, "qwen2.5-coder:32b");
        assert.equal(parsed.stream, true);
        if (chatCalls === 1) {
          res.writeHead(200, { "content-type": "application/x-ndjson" });
          res.write(`${JSON.stringify({ message: { role: "assistant", content: "Local " }, done: false })}\n`);
          res.write(`${JSON.stringify({ message: { role: "assistant", content: "Ollama!" }, done: false })}\n`);
          res.write(`${JSON.stringify({ done: true, done_reason: "stop" })}\n`);
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.write(`${JSON.stringify({ message: { role: "assistant", content: "streaming..." }, done: false })}\n`);
        holdStream = res;
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const manager = createOllamaRuntimeManager({ enabled: true, baseUrl });
      const status = await manager.status(true);
      assert.equal(status.available, true);
      assert.equal(status.authenticated, true);
      assert.equal(status.endpointLabel, baseUrl);
      assert.deepEqual(status.models?.map((m) => m.id), ["qwen2.5-coder:32b", "llama3.3:70b"]);

      const emitted: Array<{ type: string; payload: unknown }> = [];
      let seq = 0;
      const runner = createOllamaRunner({ enabled: true, baseUrl });
      const session = await runner.start({
        cwd: "/workspace/project",
        sessionId: "ollama-1",
        settings: { model: "qwen2.5-coder:32b", reasoningEffort: "medium", longContext: false, permissionMode: "ask" },
        mode: "ask",
        emit(type, payload) {
          emitted.push({ type, payload });
          return { seq: ++seq, sessionId: "ollama-1", emittedAt: new Date().toISOString(), type, payload };
        },
        async requestApproval() {
          throw new Error("Local LLM must not invoke shell approvals");
        },
        signal: new AbortController().signal,
      });

      const first = await session.prompt("Hello local");
      assert.equal(first.stopReason, "end_turn");
      const text = emitted
        .filter((e) => e.type === "timeline.agent_text_delta")
        .map((e) => (e.payload as { text: string }).text)
        .join("");
      assert.equal(text, "Local Ollama!");

      const second = session.prompt("Cancel me");
      await new Promise((resolve) => setTimeout(resolve, 25));
      await session.cancel();
      const cancelled = await second;
      assert.equal(cancelled.stopReason, "cancelled");
      holdStream?.end();
      await session.dispose();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("discovers MLX models via /v1/models and streams OpenAI-compatible SSE /v1/chat/completions", async () => {
    const { server, baseUrl } = await startLocalServer((req, rawBody, res) => {
      if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          data: [{ id: "mlx-community/Qwen2.5-Coder-32B-Instruct-4bit" }],
        }));
        return;
      }
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        const parsed = JSON.parse(rawBody) as { model: string; stream: boolean };
        assert.equal(parsed.model, "mlx-community/Qwen2.5-Coder-32B-Instruct-4bit");
        assert.equal(parsed.stream, true);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Apple " } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Silicon MLX" }, finish_reason: "stop" }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const mlxBase = `${baseUrl}/v1`;
      const status = await createMlxRuntimeManager({ enabled: true, baseUrl: mlxBase }).status(true);
      assert.equal(status.available, true);
      assert.deepEqual(status.models?.map((m) => m.id), ["mlx-community/Qwen2.5-Coder-32B-Instruct-4bit"]);

      const emitted: Array<{ type: string; payload: unknown }> = [];
      let seq = 0;
      const runner = createMlxRunner({ enabled: true, baseUrl: mlxBase });
      const session = await runner.start({
        cwd: "/workspace/project",
        sessionId: "mlx-1",
        settings: {
          model: "mlx-community/Qwen2.5-Coder-32B-Instruct-4bit",
          reasoningEffort: "medium",
          longContext: false,
          permissionMode: "ask",
        },
        mode: "ask",
        emit(type, payload) {
          emitted.push({ type, payload });
          return { seq: ++seq, sessionId: "mlx-1", emittedAt: new Date().toISOString(), type, payload };
        },
        async requestApproval() {
          throw new Error("Local LLM must not invoke shell approvals");
        },
        signal: new AbortController().signal,
      });

      const result = await session.prompt("Hi MLX");
      assert.equal(result.stopReason, "end_turn");
      const text = emitted
        .filter((e) => e.type === "timeline.agent_text_delta")
        .map((e) => (e.payload as { text: string }).text)
        .join("");
      assert.equal(text, "Apple Silicon MLX");
      await session.dispose();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("enforces strict loopback SSRF guard against non-loopback hosts, DNS rebinding, and redirects", async () => {
    const disabledStatus = await createOllamaRuntimeManager(undefined).status();
    assert.equal(disabledStatus.available, false);

    // Non-loopback host rejected by default
    const nonLoopbackStatus = await createOllamaRuntimeManager({
      enabled: true,
      baseUrl: "http://192.168.1.50:11434",
    }).status(true);
    assert.equal(nonLoopbackStatus.available, false);
    assert.match(nonLoopbackStatus.detail ?? "", /loopback|localhost/i);

    // DNS rebinding where localhost resolves to cloud metadata IP is rejected on runner prompt
    const rebindRunner = createOllamaRunner({
      enabled: true,
      baseUrl: "http://localhost:11434",
      lookup: async () => [{ address: "169.254.169.254", family: 4 }],
    });
    const rebindSession = await rebindRunner.start({
      cwd: "/workspace/project",
      sessionId: "rebind-1",
      settings: { model: "qwen2.5-coder:14b", reasoningEffort: "medium", longContext: false, permissionMode: "ask" },
      mode: "ask",
      emit(type, payload) {
        return { seq: 1, sessionId: "rebind-1", emittedAt: new Date().toISOString(), type, payload };
      },
      async requestApproval() {
        return { outcome: { outcome: "cancelled" } };
      },
      signal: new AbortController().signal,
    });
    await assert.rejects(
      () => rebindSession.prompt("Should fail DNS rebind"),
      (err) => err instanceof ClientSafeError && err.code === "ssrf_non_loopback_rejected",
    );
    await rebindSession.dispose();

    // Redirect from loopback server to metadata IP is rejected
    const { server, baseUrl } = await startLocalServer((_req, _body, res) => {
      res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data" });
      res.end();
    });
    try {
      const redirectRunner = createMlxRunner({ enabled: true, baseUrl: `${baseUrl}/v1` });
      const redirectSession = await redirectRunner.start({
        cwd: "/workspace/project",
        sessionId: "redirect-1",
        settings: {
          model: "mlx-community/Qwen2.5-Coder-14B-Instruct-4bit",
          reasoningEffort: "medium",
          longContext: false,
          permissionMode: "ask",
        },
        mode: "ask",
        emit(type, payload) {
          return { seq: 1, sessionId: "redirect-1", emittedAt: new Date().toISOString(), type, payload };
        },
        async requestApproval() {
          return { outcome: { outcome: "cancelled" } };
        },
        signal: new AbortController().signal,
      });
      await assert.rejects(
        () => redirectSession.prompt("Should reject 302"),
        (err) => err instanceof ClientSafeError && err.code === "ssrf_redirect_rejected",
      );
      await redirectSession.dispose();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
