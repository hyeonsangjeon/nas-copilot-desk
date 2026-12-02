import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import { ClientSafeError } from "@nas-copilot-desk/core";
import {
  createByokAnthropicRunner,
  createByokOpenAiRunner,
  createByokRuntimeManager,
} from "./byok-runtime.js";
import { validateLocalLlmUrl } from "./ssrf-guard.js";

async function startMockServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => handler(req, Buffer.concat(chunks).toString("utf8"), res));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

describe("BYOK OpenAI-compatible and Anthropic-compatible adapters", () => {
  it("reports unconfigured and configured statuses without exposing API keys", async () => {
    const unconfiguredOpenAi = await createByokRuntimeManager("byok-openai", undefined).status();
    assert.equal(unconfiguredOpenAi.available, false);
    assert.equal(unconfiguredOpenAi.authenticated, false);

    const secret = "test-openai-secret-token-9999";
    const configured = await createByokRuntimeManager("byok-openai", {
      baseUrl: "https://api.openai.com/v1",
      apiKey: secret,
      models: ["gpt-5", "gpt-4o"],
    }).status();
    assert.equal(configured.available, true);
    assert.equal(configured.authenticated, true);
    assert.equal(configured.endpointLabel, "https://api.openai.com");
    assert.equal(configured.availableModels, 2);
    assert.equal(JSON.stringify(configured).includes(secret), false);
  });

  it("streams OpenAI SSE deltas, verifies Bearer auth, handles non-stream JSON, and retains bounded history", async () => {
    const seenHeaders: Array<http.IncomingHttpHeaders> = [];
    const seenBodies: Array<Record<string, unknown>> = [];
    let callCount = 0;

    const { server, baseUrl } = await startMockServer((req, rawBody, res) => {
      callCount += 1;
      seenHeaders.push(req.headers);
      seenBodies.push(JSON.parse(rawBody) as Record<string, unknown>);
      assert.equal(req.url, "/v1/chat/completions");

      if (callCount === 1) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Hello " } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "world!" }, finish_reason: "stop" }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        choices: [{ message: { content: "Second turn non-stream reply." }, finish_reason: "stop" }],
      }));
    });

    try {
      const emitted: Array<{ type: string; payload: unknown }> = [];
      let seq = 0;
      const runner = createByokOpenAiRunner({
        baseUrl: `${baseUrl}/v1`,
        apiKey: "test-byok-openai-key",
        validateUrl: (raw) => validateLocalLlmUrl(raw),
      });
      const session = await runner.start({
        cwd: "/workspace/project",
        sessionId: "byok-oa-1",
        settings: { model: "gpt-5", reasoningEffort: "medium", longContext: false, permissionMode: "ask" },
        mode: "ask",
        emit(type, payload) {
          emitted.push({ type, payload });
          return { seq: ++seq, sessionId: "byok-oa-1", emittedAt: new Date().toISOString(), type, payload };
        },
        async requestApproval() {
          throw new Error("BYOK must not request tool approvals");
        },
        signal: new AbortController().signal,
      });

      const first = await session.prompt("Greet me");
      assert.equal(first.stopReason, "end_turn");
      assert.equal(seenHeaders[0]?.authorization, "Bearer test-byok-openai-key");

      const second = await session.prompt("Follow up");
      assert.equal(second.stopReason, "end_turn");
      const secondMessages = seenBodies[1]?.messages as Array<{ role: string; content: string }>;
      assert.ok(secondMessages.some((m) => m.role === "assistant" && m.content === "Hello world!"));

      const text = emitted
        .filter((e) => e.type === "timeline.agent_text_delta")
        .map((e) => (e.payload as { text: string }).text)
        .join("");
      assert.equal(text, "Hello world!Second turn non-stream reply.");
      await session.dispose();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("streams Anthropic SSE events, verifies x-api-key and anthropic-version headers, and supports cancellation", async () => {
    const seenHeaders: Array<http.IncomingHttpHeaders> = [];
    let holdResponse: http.ServerResponse | undefined;
    let callCount = 0;

    const { server, baseUrl } = await startMockServer((req, _body, res) => {
      callCount += 1;
      seenHeaders.push(req.headers);
      assert.equal(req.url, "/v1/messages");

      if (callCount === 1) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: "hidden" } })}\n\n`);
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "Anthropic " } })}\n\n`);
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "OK" } })}\n\n`);
        res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
        res.end();
        return;
      }

      // Second call hangs until aborted by session.cancel()
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "partial" } })}\n\n`);
      holdResponse = res;
    });

    try {
      const emitted: Array<{ type: string; payload: unknown }> = [];
      let seq = 0;
      const runner = createByokAnthropicRunner({
        baseUrl,
        apiKey: "test-byok-anthropic-key",
        validateUrl: (raw) => validateLocalLlmUrl(raw),
      });
      const session = await runner.start({
        cwd: "/workspace/project",
        sessionId: "byok-anth-1",
        settings: { model: "claude-sonnet-4.5", reasoningEffort: "high", longContext: true, permissionMode: "ask" },
        mode: "plan",
        emit(type, payload) {
          emitted.push({ type, payload });
          return { seq: ++seq, sessionId: "byok-anth-1", emittedAt: new Date().toISOString(), type, payload };
        },
        async requestApproval() {
          throw new Error("BYOK must not request tool approvals");
        },
        signal: new AbortController().signal,
      });

      const first = await session.prompt("Review plan");
      assert.equal(first.stopReason, "end_turn");
      assert.equal(seenHeaders[0]?.["x-api-key"], "test-byok-anthropic-key");
      assert.equal(seenHeaders[0]?.["anthropic-version"], "2023-06-01");
      assert.ok(emitted.some((e) => e.type === "timeline.reasoning"));
      assert.equal(JSON.stringify(emitted).includes("hidden"), false);

      const secondTurn = session.prompt("Slow stream");
      await new Promise((resolve) => setTimeout(resolve, 25));
      await session.cancel();
      const cancelled = await secondTurn;
      assert.equal(cancelled.stopReason, "cancelled");
      holdResponse?.end();
      await session.dispose();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("redacts API keys from upstream errors and enforces HTTPS SSRF guard by default", async () => {
    const secretKey = "super-secret-byok-token-xyz";
    const { server, baseUrl } = await startMockServer((_req, _body, res) => {
      res.writeHead(401, { "content-type": "text/plain" });
      res.end(`Invalid key provided: ${secretKey}`);
    });

    try {
      const runner = createByokOpenAiRunner({
        baseUrl: `${baseUrl}/v1`,
        apiKey: secretKey,
        validateUrl: (raw) => validateLocalLlmUrl(raw),
      });
      const session = await runner.start({
        cwd: "/workspace/project",
        sessionId: "byok-redact",
        settings: { model: "gpt-5", reasoningEffort: "medium", longContext: false, permissionMode: "ask" },
        mode: "ask",
        emit(type, payload) {
          return { seq: 1, sessionId: "byok-redact", emittedAt: new Date().toISOString(), type, payload };
        },
        async requestApproval() {
          return { outcome: { outcome: "cancelled" } };
        },
        signal: new AbortController().signal,
      });

      await assert.rejects(
        () => session.prompt("Trigger 401"),
        (err) => err instanceof ClientSafeError && !err.message.includes(secretKey) && err.message.includes("[redacted-key]"),
      );
      await session.dispose();

      // Default validator rejects HTTP loopback endpoint for external BYOK
      const defaultGuardRunner = createByokOpenAiRunner({
        baseUrl: `${baseUrl}/v1`,
        apiKey: secretKey,
      });
      const guardedSession = await defaultGuardRunner.start({
        cwd: "/workspace/project",
        sessionId: "byok-ssrf",
        settings: { model: "gpt-5", reasoningEffort: "medium", longContext: false, permissionMode: "ask" },
        mode: "ask",
        emit(type, payload) {
          return { seq: 1, sessionId: "byok-ssrf", emittedAt: new Date().toISOString(), type, payload };
        },
        async requestApproval() {
          return { outcome: { outcome: "cancelled" } };
        },
        signal: new AbortController().signal,
      });
      await assert.rejects(
        () => guardedSession.prompt("Should fail SSRF"),
        (err) => err instanceof ClientSafeError && err.code === "unsupported_endpoint_protocol",
      );
      await guardedSession.dispose();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
