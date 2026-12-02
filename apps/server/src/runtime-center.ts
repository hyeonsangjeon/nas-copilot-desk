import fs from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type {
  DiscoveredServicePort,
  PreviewServiceView,
  RuntimeCenterSnapshot,
  WorkspaceArtifact,
} from "@nas-copilot-desk/core";
import { ClientSafeError } from "@nas-copilot-desk/core";

const PROBE_TIMEOUT_MS = 1_200;
const PROXY_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const MAX_REWRITE_BYTES = 20 * 1024 * 1024;
const MAX_ARTIFACT_BYTES = 100 * 1024 * 1024;
const MAX_ARTIFACTS = 250;
const MAX_ARTIFACT_DEPTH = 5;
const ARTIFACT_DIRECTORIES = new Set([
  "artifacts",
  "build",
  "coverage",
  "dist",
  "docs",
  "out",
  "playwright-report",
  "reports",
  "test-results",
]);

interface RegisteredPreview {
  previewId: string;
  sessionId: string;
  port: number;
  label: string;
  createdAt: string;
}

export interface RuntimeCenterOptions {
  allowedPorts: number[];
  previewOrigin?: string;
  appOrigin: string;
}

export class RuntimeCenter {
  private readonly previews = new Map<string, RegisteredPreview>();
  private readonly allowedPorts: Set<number>;

  constructor(private readonly options: RuntimeCenterOptions) {
    this.allowedPorts = new Set(options.allowedPorts);
  }

  get enabled(): boolean {
    return Boolean(this.options.previewOrigin);
  }

  get previewOrigin(): string | undefined {
    return this.options.previewOrigin;
  }

  async snapshot(sessionId: string, workingRoot: string): Promise<RuntimeCenterSnapshot> {
    const [ports, artifacts] = await Promise.all([
      Promise.all([...this.allowedPorts].sort((a, b) => a - b).map((port) => probePort(port))),
      this.listArtifacts(sessionId, workingRoot),
    ]);
    const portMap = new Map(ports.map((port) => [port.port, port]));
    const services = [...this.previews.values()]
      .filter((preview) => preview.sessionId === sessionId)
      .map((preview) => this.toView(preview, portMap.get(preview.port)))
      .sort((a, b) => a.port - b.port);
    return {
      previewEnabled: this.enabled,
      previewOrigin: this.options.previewOrigin,
      services,
      ports,
      artifacts,
      refreshedAt: new Date().toISOString(),
    };
  }

  async register(sessionId: string, portInput: unknown, labelInput: unknown): Promise<PreviewServiceView> {
    if (!this.options.previewOrigin) {
      throw new ClientSafeError(409, "preview_origin_required", "Secure Preview Hub is not configured on this server.");
    }
    const port = Number(portInput);
    if (!Number.isSafeInteger(port) || !this.allowedPorts.has(port)) {
      throw new ClientSafeError(400, "preview_port_not_allowed", "Choose a port from the configured Preview Hub allowlist.");
    }
    const label = normalizeLabel(labelInput, `Port ${port}`);
    const existing = [...this.previews.values()].find((preview) => preview.sessionId === sessionId && preview.port === port);
    const preview: RegisteredPreview = existing ?? {
      previewId: randomUUID(),
      sessionId,
      port,
      label,
      createdAt: new Date().toISOString(),
    };
    preview.label = label;
    this.previews.set(preview.previewId, preview);
    return this.toView(preview, await probePort(port));
  }

  remove(sessionId: string, previewId: string): void {
    const preview = this.previews.get(previewId);
    if (!preview || preview.sessionId !== sessionId) {
      throw new ClientSafeError(404, "preview_not_found", "Preview service was not found.");
    }
    this.previews.delete(previewId);
  }

  sessionIdForPreview(previewId: string): string {
    return this.requirePreview(previewId).sessionId;
  }

  private requirePreview(previewId: string): RegisteredPreview {
    const preview = this.previews.get(previewId);
    if (!preview) throw new ClientSafeError(404, "preview_not_found", "Preview service was not found.");
    return preview;
  }

  upstreamWebSocketUrl(previewId: string, suffix: string): string {
    const preview = this.requirePreview(previewId);
    return `ws://127.0.0.1:${preview.port}${normalizeProxySuffix(suffix)}`;
  }

  async proxyHttp(previewId: string, suffix: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const preview = this.requirePreview(previewId);
    const prefix = `/preview/${preview.previewId}`;
    const upstreamPath = normalizeProxySuffix(suffix);
    const headers = filteredProxyHeaders(request.headers);
    headers.host = `127.0.0.1:${preview.port}`;
    headers.origin = `http://127.0.0.1:${preview.port}`;
    headers["accept-encoding"] = "identity";

    await new Promise<void>((resolve, reject) => {
      const upstream = http.request({
        hostname: "127.0.0.1",
        port: preview.port,
        method: request.method,
        path: upstreamPath,
        headers,
        timeout: PROXY_TIMEOUT_MS,
      }, (upstreamResponse) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        upstreamResponse.on("data", (chunk) => {
          const buffer = Buffer.from(chunk);
          bytes += buffer.byteLength;
          if (bytes <= MAX_REWRITE_BYTES) chunks.push(buffer);
        });
        upstreamResponse.on("end", () => {
          if (bytes > MAX_REWRITE_BYTES) {
            reject(new ClientSafeError(502, "preview_response_too_large", "Preview response is too large to proxy safely."));
            return;
          }
          const contentType = String(upstreamResponse.headers["content-type"] ?? "application/octet-stream");
          const raw = Buffer.concat(chunks, bytes);
          const body = isRewritableContent(contentType)
            ? Buffer.from(rewritePreviewText(raw.toString("utf8"), prefix, contentType))
            : raw;
          const responseHeaders = filteredResponseHeaders(upstreamResponse.headers, prefix, preview.port);
          responseHeaders["content-length"] = String(body.byteLength);
          responseHeaders["cache-control"] = "no-store";
          responseHeaders["content-security-policy"] = previewContentSecurityPolicy(this.options.appOrigin);
          responseHeaders["x-content-type-options"] = "nosniff";
          responseHeaders["referrer-policy"] = "no-referrer";
          response.writeHead(upstreamResponse.statusCode ?? 502, responseHeaders);
          if (request.method !== "HEAD") response.end(body);
          else response.end();
          resolve();
        });
        upstreamResponse.on("error", reject);
      });
      upstream.on("timeout", () => upstream.destroy(new Error("preview proxy timeout")));
      upstream.on("error", () => reject(new ClientSafeError(502, "preview_service_unavailable", "The preview service is not responding on that port.")));
      request.on("aborted", () => upstream.destroy());
      request.pipe(upstream);
    });
  }

  async serveArtifact(sessionId: string, workingRoot: string, encodedRelativePath: string, response: ServerResponse, headOnly: boolean): Promise<void> {
    if (!this.options.previewOrigin) throw new ClientSafeError(404, "not_found", "Route not found.");
    const relativePath = decodeArtifactPath(encodedRelativePath);
    const resolved = await resolveContainedFile(workingRoot, relativePath);
    const stat = await fs.stat(resolved);
    if (!stat.isFile()) throw new ClientSafeError(404, "artifact_not_found", "Artifact was not found.");
    if (stat.size > MAX_ARTIFACT_BYTES) throw new ClientSafeError(413, "artifact_too_large", "Artifact is too large to open in the browser.");
    const contentType = contentTypeFor(resolved);
    const previewable = isPreviewable(contentType);
    const data = headOnly ? undefined : await fs.readFile(resolved);
    response.writeHead(200, {
      "content-type": contentType,
      "content-length": String(stat.size),
      "cache-control": "no-store",
      "content-disposition": `${previewable ? "inline" : "attachment"}; filename="${safeHeaderFilename(path.basename(resolved))}"`,
      "content-security-policy": previewContentSecurityPolicy(this.options.appOrigin),
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "x-desk-session": sessionId,
    });
    response.end(data);
  }

  private async listArtifacts(sessionId: string, workingRoot: string): Promise<WorkspaceArtifact[]> {
    if (!this.options.previewOrigin) return [];
    const root = await fs.realpath(workingRoot).catch(() => undefined);
    if (!root) return [];
    const artifacts: WorkspaceArtifact[] = [];
    const addFile = async (absolutePath: string, relativePath: string) => {
      if (artifacts.length >= MAX_ARTIFACTS) return;
      const stat = await fs.stat(absolutePath).catch(() => undefined);
      if (!stat?.isFile() || stat.size > MAX_ARTIFACT_BYTES) return;
      const contentType = contentTypeFor(absolutePath);
      artifacts.push({
        relativePath,
        name: path.basename(relativePath),
        size: stat.size,
        modifiedAt: stat.mtime.toISOString(),
        kind: artifactKind(contentType, relativePath),
        previewable: isPreviewable(contentType),
        openUrl: `${this.options.previewOrigin}/artifact/${encodeURIComponent(sessionId)}/${encodePathSegments(relativePath)}`,
      });
    };
    const walk = async (directory: string, relativeDirectory: string, depth: number): Promise<void> => {
      if (depth > MAX_ARTIFACT_DEPTH || artifacts.length >= MAX_ARTIFACTS) return;
      const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (artifacts.length >= MAX_ARTIFACTS || entry.name.startsWith(".")) break;
        const absolute = path.join(directory, entry.name);
        const relative = relativeDirectory ? path.posix.join(relativeDirectory, entry.name) : entry.name;
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) await walk(absolute, relative, depth + 1);
        else if (entry.isFile()) await addFile(absolute, relative);
      }
    };
    const rootEntries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of rootEntries) {
      if (entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
      const absolute = path.join(root, entry.name);
      if (entry.isDirectory() && ARTIFACT_DIRECTORIES.has(entry.name)) await walk(absolute, entry.name, 1);
      else if (entry.isFile() && isRootArtifact(entry.name)) await addFile(absolute, entry.name);
    }
    return artifacts.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt)).slice(0, MAX_ARTIFACTS);
  }

  private toView(preview: RegisteredPreview, probe?: DiscoveredServicePort): PreviewServiceView {
    const checkedAt = new Date().toISOString();
    return {
      ...preview,
      online: probe?.online ?? false,
      responseMs: probe?.responseMs,
      lastCheckedAt: checkedAt,
      openUrl: `${this.options.previewOrigin ?? ""}/preview/${preview.previewId}/`,
    };
  }
}

async function probePort(port: number): Promise<DiscoveredServicePort> {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const request = http.request({ hostname: "127.0.0.1", port, path: "/", method: "HEAD", timeout: PROBE_TIMEOUT_MS }, (response) => {
      response.resume();
      response.on("end", () => resolve({ port, online: true, responseMs: Date.now() - startedAt, statusCode: response.statusCode }));
    });
    request.on("timeout", () => {
      request.destroy();
      resolve({ port, online: false });
    });
    request.on("error", () => resolve({ port, online: false }));
    request.end();
  });
}

function normalizeLabel(input: unknown, fallback: string): string {
  if (input === undefined || input === null || input === "") return fallback;
  if (typeof input !== "string") throw new ClientSafeError(400, "invalid_preview_label", "Preview label must be text.");
  const label = input.trim().replace(/\s+/g, " ");
  if (!label || label.length > 60) throw new ClientSafeError(400, "invalid_preview_label", "Preview label must be 1 to 60 characters.");
  return label;
}

function normalizeProxySuffix(suffix: string): string {
  if (!suffix) return "/";
  return suffix.startsWith("/") ? suffix : `/${suffix}`;
}

function filteredProxyHeaders(headers: IncomingMessage["headers"]): http.OutgoingHttpHeaders {
  const filtered: http.OutgoingHttpHeaders = {};
  const blocked = new Set(["authorization", "cookie", "host", "origin", "referer", "x-csrf-token"]);
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || blocked.has(name) || name.startsWith("x-forwarded-")) continue;
    filtered[name] = value;
  }
  return filtered;
}

function filteredResponseHeaders(headers: http.IncomingHttpHeaders, prefix: string, port: number): http.OutgoingHttpHeaders {
  const filtered: http.OutgoingHttpHeaders = {};
  const blocked = new Set(["content-length", "content-encoding", "content-security-policy", "set-cookie", "transfer-encoding", "x-frame-options"]);
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || blocked.has(name)) continue;
    if (name === "location" && typeof value === "string") filtered[name] = rewriteLocation(value, prefix, port);
    else filtered[name] = value;
  }
  return filtered;
}

function rewriteLocation(location: string, prefix: string, port: number): string {
  if (location.startsWith("/")) return `${prefix}${location}`;
  try {
    const parsed = new URL(location);
    if ((parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") && Number(parsed.port || 80) === port) {
      return `${prefix}${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
  } catch {
    // Relative locations already resolve under the preview prefix.
  }
  return location;
}

function isRewritableContent(contentType: string): boolean {
  return /(?:text\/|javascript|json|xml|svg)/i.test(contentType);
}

function rewritePreviewText(text: string, prefix: string, contentType: string): string {
  let rewritten = text
    .replace(/((?:src|href|action)\s*=\s*["'])\/(?!\/)/gi, `$1${prefix}/`)
    .replace(/(url\(\s*["']?)\/(?!\/)/gi, `$1${prefix}/`);
  if (/javascript|json/i.test(contentType)) {
    rewritten = rewritten.replace(/(["'`])\/(?!\/)(?=(?:@|src|assets|api|static|favicon|manifest))/g, `$1${prefix}/`);
  }
  if (/text\/html/i.test(contentType) && !/<base\b/i.test(rewritten)) {
    rewritten = rewritten.replace(/<head(\s[^>]*)?>/i, (match) => `${match}<base href="${prefix}/">`);
  }
  return rewritten;
}

function previewContentSecurityPolicy(appOrigin: string): string {
  return [
    "default-src 'self' data: blob:",
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    `frame-ancestors ${appOrigin}`,
    "form-action 'self'",
    "base-uri 'none'",
    "object-src 'none'",
  ].join("; ");
}

async function resolveContainedFile(rootInput: string, relativePath: string): Promise<string> {
  if (!relativePath || path.isAbsolute(relativePath) || relativePath.split(/[\\/]+/).includes("..")) {
    throw new ClientSafeError(400, "invalid_artifact_path", "Artifact path is invalid.");
  }
  const root = await fs.realpath(rootInput).catch(() => undefined);
  if (!root) throw new ClientSafeError(404, "artifact_not_found", "Artifact workspace was not found.");
  const candidate = await fs.realpath(path.join(root, relativePath)).catch(() => undefined);
  if (!candidate || (candidate !== root && !candidate.startsWith(`${root}${path.sep}`))) {
    throw new ClientSafeError(404, "artifact_not_found", "Artifact was not found.");
  }
  return candidate;
}

function decodeArtifactPath(value: string): string {
  try {
    return value.split("/").map((segment) => decodeURIComponent(segment)).join("/");
  } catch {
    throw new ClientSafeError(400, "invalid_artifact_path", "Artifact path is invalid.");
  }
}

function encodePathSegments(value: string): string {
  return value.split("/").map(encodeURIComponent).join("/");
}

function isRootArtifact(name: string): boolean {
  return /\.(?:html?|md|pdf|png|jpe?g|gif|webp|svg|json|csv|log|txt)$/i.test(name);
}

function contentTypeFor(filePath: string): string {
  const extension = path.extname(filePath).toLowerCase();
  return ({
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".log": "text/plain; charset=utf-8",
    ".csv": "text/csv; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".pdf": "application/pdf",
  } as Record<string, string>)[extension] ?? "application/octet-stream";
}

function isPreviewable(contentType: string): boolean {
  return /^(?:text\/|image\/|application\/(?:json|pdf))/.test(contentType);
}

function artifactKind(contentType: string, relativePath: string): WorkspaceArtifact["kind"] {
  if (contentType.startsWith("text/html")) return "html";
  if (contentType.startsWith("image/")) return "image";
  if (contentType === "application/pdf" || /\.(?:md|txt)$/i.test(relativePath)) return "document";
  if (/coverage|report|test-results/i.test(relativePath)) return "report";
  if (/json|csv/.test(contentType)) return "data";
  if (/\.log$/i.test(relativePath)) return "log";
  return "file";
}

function safeHeaderFilename(value: string): string {
  return value.replace(/["\r\n\\/]/g, "_").slice(0, 160) || "artifact";
}
