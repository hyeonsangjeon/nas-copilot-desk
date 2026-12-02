import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { RuntimeCenter } from "./runtime-center.js";

const servers: http.Server[] = [];
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  await Promise.all(temporaryDirectories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

describe("RuntimeCenter", () => {
  it("discovers an allowed service, rewrites its preview, strips credentials, and lists artifacts", async () => {
    let receivedCookie: string | undefined;
    const upstream = http.createServer((request, response) => {
      receivedCookie = request.headers.cookie;
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "set-cookie": "upstream=unsafe" });
      response.end('<html><head></head><body><script src="/src/main.js"></script></body></html>');
    });
    const upstreamPort = await listen(upstream);
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "desk-runtime-"));
    temporaryDirectories.push(root);
    await fs.mkdir(path.join(root, "dist"), { recursive: true });
    await fs.writeFile(path.join(root, "dist", "index.html"), "<h1>artifact</h1>");

    const center = new RuntimeCenter({
      allowedPorts: [upstreamPort],
      previewOrigin: "http://127.0.0.1:9443",
      appOrigin: "http://127.0.0.1:3000",
    });
    const initial = await center.snapshot("session-1", root);
    assert.equal(initial.ports[0]?.online, true);
    assert.equal(initial.artifacts[0]?.relativePath, "dist/index.html");
    const preview = await center.register("session-1", upstreamPort, "Vite dev");

    const proxy = http.createServer((request, response) => {
      void center.proxyHttp(preview.previewId, request.url ?? "/", request, response);
    });
    const proxyPort = await listen(proxy);
    const response = await fetch(`http://127.0.0.1:${proxyPort}/`, { headers: { cookie: "desk_session=secret" } });
    const html = await response.text();
    assert.equal(receivedCookie, undefined);
    assert.equal(response.headers.get("set-cookie"), null);
    const policy = response.headers.get("content-security-policy") ?? "";
    assert.match(policy, /frame-ancestors http:\/\/127\.0\.0\.1:3000/);
    assert.match(policy, /connect-src 'self'/);
    assert.match(policy, /form-action 'self'/);
    assert.match(policy, /base-uri 'none'/);
    assert.match(html, new RegExp(`<base href="/preview/${preview.previewId}/">`));
    assert.match(html, new RegExp(`src="/preview/${preview.previewId}/src/main.js"`));
  });

  it("serves contained artifacts and refuses traversal", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "desk-artifact-"));
    temporaryDirectories.push(root);
    await fs.mkdir(path.join(root, "reports"), { recursive: true });
    await fs.writeFile(path.join(root, "reports", "result.json"), '{"ok":true}');
    const center = new RuntimeCenter({
      allowedPorts: [65534],
      previewOrigin: "http://127.0.0.1:9443",
      appOrigin: "http://127.0.0.1:3000",
    });
    const server = http.createServer((request, response) => {
      void center.serveArtifact("session-1", root, request.url?.slice(1) ?? "", response, false)
        .catch(() => {
          response.writeHead(404);
          response.end();
        });
    });
    const port = await listen(server);
    const response = await fetch(`http://127.0.0.1:${port}/reports/result.json`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    assert.equal((await fetch(`http://127.0.0.1:${port}/../outside.txt`)).status, 404);
  });
});

function listen(server: http.Server): Promise<number> {
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve(typeof address === "object" && address ? address.port : 0);
    });
  });
}
