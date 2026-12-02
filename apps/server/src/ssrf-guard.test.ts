import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import { ClientSafeError } from "@nas-copilot-desk/core";
import {
  isBlockedPrivateOrMetadataIp,
  isLoopbackIp,
  parseSafeEndpointUrl,
  safeFetchJson,
  safeFetchStream,
  validateExternalByokUrl,
  validateLocalLlmUrl,
} from "./ssrf-guard.js";

describe("ssrf-guard IP classification helpers", () => {
  it("recognizes IPv4, IPv6, and IPv4-mapped IPv6 loopback addresses", () => {
    assert.equal(isLoopbackIp("127.0.0.1"), true);
    assert.equal(isLoopbackIp("127.255.255.254"), true);
    assert.equal(isLoopbackIp("::1"), true);
    assert.equal(isLoopbackIp("[::1]"), true);
    assert.equal(isLoopbackIp("::ffff:127.0.0.1"), true);
    assert.equal(isLoopbackIp("::ffff:7f00:0001"), true);
    assert.equal(isLoopbackIp("::ffff:7f00:1"), true);

    assert.equal(isLoopbackIp("0.0.0.0"), false);
    assert.equal(isLoopbackIp("::"), false);
    assert.equal(isLoopbackIp("192.168.1.5"), false);
    assert.equal(isLoopbackIp("169.254.169.254"), false);
    assert.equal(isLoopbackIp("::ffff:169.254.169.254"), false);
    assert.equal(isLoopbackIp("::ffff:a9fe:a9fe"), false);
    assert.equal(isLoopbackIp("fe80::1%lo0"), false);
  });

  it("blocks private, loopback, CGNAT, ULA, metadata, unspecified, and IPv4-mapped non-public IPs", () => {
    for (const blocked of [
      "127.0.0.1",
      "::1",
      "10.0.0.1",
      "172.16.0.1",
      "172.31.255.254",
      "192.168.1.1",
      "100.64.0.1",
      "100.127.255.254",
      "169.254.169.254",
      "fe80::1",
      "fc00::1",
      "fd12:3456:789a::1",
      "0.0.0.0",
      "::",
      "224.0.0.1",
      "255.255.255.255",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:a9fe:a9fe",
      "::ffff:10.0.0.1",
      "::ffff:100.64.0.1",
      "64:ff9b::169.254.169.254",
      "2002:a9fe:a9fe::1",
      "not-an-ip",
    ]) {
      assert.equal(isBlockedPrivateOrMetadataIp(blocked), true, `expected ${blocked} to be blocked`);
    }

    for (const allowed of ["1.1.1.1", "8.8.8.8", "104.18.7.192", "2606:4700:4700::1111"]) {
      assert.equal(isBlockedPrivateOrMetadataIp(allowed), false, `expected ${allowed} to be allowed`);
    }
  });
});

describe("parseSafeEndpointUrl", () => {
  it("rejects credentials, control characters, fragments, and unsupported schemes", () => {
    assert.throws(
      () => parseSafeEndpointUrl("http://user:pass@127.0.0.1:11434"),
      (err) => err instanceof ClientSafeError && err.code === "endpoint_credentials_rejected",
    );
    assert.throws(
      () => parseSafeEndpointUrl("http://@127.0.0.1:11434"),
      (err) => err instanceof ClientSafeError && err.code === "endpoint_credentials_rejected",
    );
    assert.throws(
      () => parseSafeEndpointUrl("http://127.0.0.1:11434\r\nX-Injected: 1"),
      (err) => err instanceof ClientSafeError && err.code === "invalid_endpoint_url",
    );
    assert.throws(
      () => parseSafeEndpointUrl("http://127.0.0.1:11434/#frag"),
      (err) => err instanceof ClientSafeError && err.code === "invalid_endpoint_url",
    );
    assert.throws(
      () => parseSafeEndpointUrl("file:///etc/passwd"),
      (err) => err instanceof ClientSafeError && err.code === "unsupported_endpoint_protocol",
    );
  });
});

describe("validateLocalLlmUrl", () => {
  it("accepts IPv4 loopback, IPv6 loopback, and localhost resolving exclusively to loopback", async () => {
    const v4 = await validateLocalLlmUrl("http://127.0.0.1:11434");
    assert.equal(v4.resolvedIp, "127.0.0.1");
    assert.equal(v4.family, 4);
    assert.equal(v4.origin, "http://127.0.0.1:11434");

    const v6 = await validateLocalLlmUrl("http://[::1]:8080/v1");
    assert.equal(v6.resolvedIp, "::1");
    assert.equal(v6.family, 6);
    assert.equal(v6.hostname, "::1");

    const localhost = await validateLocalLlmUrl("http://localhost:11434", {
      lookup: async () => [
        { address: "127.0.0.1", family: 4 },
        { address: "::1", family: 6 },
        { address: "::ffff:127.0.0.1", family: 6 },
      ],
    });
    assert.equal(localhost.resolvedIp, "127.0.0.1");
    assert.equal(localhost.hostname, "localhost");
  });

  it("blocks DNS rebinding where localhost resolves to metadata, LAN, or IPv4-mapped metadata", async () => {
    await assert.rejects(
      () => validateLocalLlmUrl("http://localhost:11434", {
        lookup: async () => [{ address: "169.254.169.254", family: 4 }],
      }),
      (err) => err instanceof ClientSafeError && err.code === "ssrf_non_loopback_rejected",
    );

    await assert.rejects(
      () => validateLocalLlmUrl("http://localhost:11434", {
        lookup: async () => [
          { address: "127.0.0.1", family: 4 },
          { address: "192.168.1.5", family: 4 },
        ],
      }),
      (err) => err instanceof ClientSafeError && err.code === "ssrf_non_loopback_rejected",
    );

    await assert.rejects(
      () => validateLocalLlmUrl("http://localhost:11434", {
        lookup: async () => [{ address: "::ffff:169.254.169.254", family: 6 }],
      }),
      (err) => err instanceof ClientSafeError && err.code === "ssrf_non_loopback_rejected",
    );
  });

  it("blocks non-loopback hosts by default and always blocks metadata/unspecified even with allowPrivateHosts", async () => {
    await assert.rejects(
      () => validateLocalLlmUrl("http://192.168.1.50:11434"),
      (err) => err instanceof ClientSafeError && err.code === "ssrf_local_loopback_required",
    );
    await assert.rejects(
      () => validateLocalLlmUrl("http://0.0.0.0:11434"),
      (err) => err instanceof ClientSafeError && err.code === "ssrf_local_loopback_required",
    );

    const lan = await validateLocalLlmUrl("http://192.168.1.50:11434", { allowPrivateHosts: true });
    assert.equal(lan.resolvedIp, "192.168.1.50");

    for (const forbidden of [
      "http://169.254.169.254/latest/meta-data",
      "http://[fe80::1]:11434",
      "http://0.0.0.0:11434",
      "http://[::]:11434",
      "http://[::ffff:169.254.169.254]:11434",
    ]) {
      await assert.rejects(
        () => validateLocalLlmUrl(forbidden, { allowPrivateHosts: true }),
        (err) => err instanceof ClientSafeError && err.code === "ssrf_blocked_ip_rejected",
        `expected ${forbidden} to remain blocked with allowPrivateHosts`,
      );
    }
  });
});

describe("validateExternalByokUrl", () => {
  it("enforces HTTPS and allows public unicast targets", async () => {
    await assert.rejects(
      () => validateExternalByokUrl("http://api.openai.com/v1", {
        lookup: async () => [{ address: "104.18.7.192", family: 4 }],
      }),
      (err) => err instanceof ClientSafeError && err.code === "unsupported_endpoint_protocol",
    );

    const valid = await validateExternalByokUrl("https://api.openai.com/v1", {
      lookup: async () => [{ address: "104.18.7.192", family: 4 }],
    });
    assert.equal(valid.resolvedIp, "104.18.7.192");
    assert.equal(valid.origin, "https://api.openai.com");
  });

  it("blocks loopback, LAN, CGNAT, metadata, unspecified, and IPv4-mapped internal DNS answers", async () => {
    for (const ip of [
      { address: "127.0.0.1", family: 4 },
      { address: "::1", family: 6 },
      { address: "10.0.0.8", family: 4 },
      { address: "172.20.1.5", family: 4 },
      { address: "192.168.0.10", family: 4 },
      { address: "100.64.0.1", family: 4 },
      { address: "169.254.169.254", family: 4 },
      { address: "fe80::1", family: 6 },
      { address: "fc00::1", family: 6 },
      { address: "0.0.0.0", family: 4 },
      { address: "::ffff:169.254.169.254", family: 6 },
      { address: "::ffff:127.0.0.1", family: 6 },
    ]) {
      await assert.rejects(
        () => validateExternalByokUrl("https://api.example.test/v1", {
          lookup: async () => [ip],
        }),
        (err) => err instanceof ClientSafeError && err.code === "ssrf_private_or_metadata_rejected",
        `expected ${ip.address} to be blocked for external BYOK`,
      );
    }
  });
});

describe("safeFetchJson and safeFetchStream", () => {
  it("pins requests to the validated IP and rejects HTTP 302 redirects", async () => {
    let seenHost = "";
    const server = http.createServer((req, res) => {
      seenHost = req.headers.host ?? "";
      if (req.url === "/redirect") {
        res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data" });
        res.end();
        return;
      }
      if (req.url === "/ok") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");

    try {
      const endpoint = await validateLocalLlmUrl(`http://localhost:${address.port}`, {
        lookup: async () => [{ address: "127.0.0.1", family: 4 }],
      });

      const ok = await safeFetchJson<{ ok: boolean }>(endpoint, { path: "/ok" });
      assert.deepEqual(ok.data, { ok: true });
      assert.equal(seenHost, `localhost:${address.port}`);

      await assert.rejects(
        () => safeFetchJson(endpoint, { path: "/redirect" }),
        (err) => err instanceof ClientSafeError && err.code === "ssrf_redirect_rejected",
      );

      await assert.rejects(
        () => safeFetchStream(endpoint, { path: "/redirect" }),
        (err) => err instanceof ClientSafeError && err.code === "ssrf_redirect_rejected",
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
