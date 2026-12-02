import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { URL } from "node:url";
import { ClientSafeError, redactForClient } from "@nas-copilot-desk/core";

export interface LookupAddress {
  address: string;
  family: number;
}

export type LookupFn = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<LookupAddress[]>;

export interface ValidatedEndpoint {
  url: URL;
  origin: string;
  resolvedIp: string;
  family: 4 | 6;
  hostname: string;
}

export interface SafeEndpointUrlOptions {
  allowedProtocols?: ReadonlyArray<"http:" | "https:">;
}

export interface ValidateLocalLlmUrlOptions {
  allowPrivateHosts?: boolean;
  lookup?: LookupFn;
}

export interface ValidateExternalByokUrlOptions {
  lookup?: LookupFn;
  allowInsecureHttpForTest?: boolean;
}

export interface SafeFetchOptions {
  method?: "GET" | "POST";
  path?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

export interface SafeJsonResult<T = unknown> {
  status: number;
  headers: http.IncomingHttpHeaders;
  data: T;
}

export interface SafeStreamResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  response: http.IncomingMessage;
  close(): void;
}

export class SafeHttpError extends ClientSafeError {
  readonly upstreamStatus: number;

  constructor(upstreamStatus: number, code: string, message: string) {
    super(upstreamStatus >= 400 && upstreamStatus < 500 ? 502 : 502, code, message);
    this.upstreamStatus = upstreamStatus;
  }
}

const DEFAULT_MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 8 * 1024;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const DEFAULT_LOOKUP: LookupFn = (hostname, options) => dns.lookup(hostname, options);
const LOCAL_LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1"]);
const FORBIDDEN_EXTERNAL_HOST_SUFFIXES = [".localhost", ".local", ".internal"];

export function parseSafeEndpointUrl(
  rawUrl: string,
  options: SafeEndpointUrlOptions = {},
): URL {
  if (typeof rawUrl !== "string") {
    throw new ClientSafeError(400, "invalid_endpoint_url", "Endpoint URL must be a string.");
  }
  if (CONTROL_CHAR_RE.test(rawUrl)) {
    throw new ClientSafeError(400, "invalid_endpoint_url", "Endpoint URL contains forbidden control characters.");
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new ClientSafeError(400, "invalid_endpoint_url", "Endpoint URL is required.");
  }
  if (trimmed.includes("#")) {
    throw new ClientSafeError(400, "invalid_endpoint_url", "Endpoint URL must not contain a fragment.");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ClientSafeError(400, "invalid_endpoint_url", "Endpoint URL is not a valid absolute URL.");
  }

  const allowedProtocols = options.allowedProtocols ?? ["http:", "https:"];
  if (!allowedProtocols.includes(parsed.protocol as "http:" | "https:")) {
    throw new ClientSafeError(
      400,
      "unsupported_endpoint_protocol",
      `Endpoint URL must use ${allowedProtocols.join(" or ")}.`,
    );
  }

  const authority = extractRawAuthority(trimmed);
  if (parsed.username || parsed.password || authority.includes("@")) {
    throw new ClientSafeError(
      400,
      "endpoint_credentials_rejected",
      "Endpoint URL must not include embedded credentials.",
    );
  }

  if (parsed.hash) {
    throw new ClientSafeError(400, "invalid_endpoint_url", "Endpoint URL must not contain a fragment.");
  }

  const hostname = stripBrackets(parsed.hostname);
  if (!hostname) {
    throw new ClientSafeError(400, "invalid_endpoint_url", "Endpoint URL must include a host.");
  }

  if (parsed.port) {
    const port = Number(parsed.port);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
      throw new ClientSafeError(400, "invalid_endpoint_port", "Endpoint URL port is invalid.");
    }
  }

  return parsed;
}

export function isLoopbackIp(ip: string): boolean {
  const cleaned = stripBrackets(ip.trim());
  if (!cleaned || cleaned.includes("%")) return false;

  const ipv4 = parseIpv4Octets(cleaned);
  if (ipv4) return ipv4[0] === 127;

  const ipv6 = parseIpv6Groups(cleaned);
  if (!ipv6) return false;

  const isIpv6Loopback = ipv6[0] === 0
    && ipv6[1] === 0
    && ipv6[2] === 0
    && ipv6[3] === 0
    && ipv6[4] === 0
    && ipv6[5] === 0
    && ipv6[6] === 0
    && ipv6[7] === 1;
  if (isIpv6Loopback) return true;

  const mapped = extractMappedIpv4(ipv6);
  if (mapped) return mapped[0] === 127;

  return false;
}

export function isBlockedPrivateOrMetadataIp(ip: string): boolean {
  const cleaned = stripBrackets(ip.trim());
  if (!cleaned || cleaned.includes("%")) return true;

  const ipv4 = parseIpv4Octets(cleaned);
  if (ipv4) return isBlockedExternalIpv4(ipv4);

  const ipv6 = parseIpv6Groups(cleaned);
  if (!ipv6) return true;

  const mapped = extractMappedIpv4(ipv6);
  if (mapped) return isBlockedExternalIpv4(mapped);

  if (isAlwaysBlockedIpv6(ipv6)) return true;
  if (isIpv6LoopbackGroups(ipv6)) return true;
  // Unique Local Addresses fc00::/7
  if ((ipv6[0] & 0xfe00) === 0xfc00) return true;
  // Must be global unicast 2000::/3
  if ((ipv6[0] & 0xe000) !== 0x2000) return true;

  return false;
}

export function isAlwaysBlockedIp(ip: string): boolean {
  const cleaned = stripBrackets(ip.trim());
  if (!cleaned || cleaned.includes("%")) return true;

  const ipv4 = parseIpv4Octets(cleaned);
  if (ipv4) return isAlwaysBlockedIpv4(ipv4);

  const ipv6 = parseIpv6Groups(cleaned);
  if (!ipv6) return true;

  const mapped = extractMappedIpv4(ipv6);
  if (mapped) return isAlwaysBlockedIpv4(mapped);

  if (isAlwaysBlockedIpv6(ipv6)) return true;
  // Allow loopback (::1), ULA (fc00::/7), or global unicast (2000::/3, minus special ranges already filtered).
  if (isIpv6LoopbackGroups(ipv6)) return false;
  if ((ipv6[0] & 0xfe00) === 0xfc00) return false;
  if ((ipv6[0] & 0xe000) === 0x2000) return false;
  return true;
}

export function validateLocalLlmUrlSync(
  rawUrl: string,
  options: { allowPrivateHosts?: boolean } = {},
): URL {
  const url = parseSafeEndpointUrl(rawUrl, { allowedProtocols: ["http:", "https:"] });
  const hostname = stripBrackets(url.hostname);
  const lower = hostname.toLowerCase();

  if (!options.allowPrivateHosts) {
    if (!LOCAL_LOOPBACK_HOSTNAMES.has(lower)) {
      throw new ClientSafeError(
        403,
        "ssrf_local_loopback_required",
        "Local LLM endpoint must use localhost, 127.0.0.1, or ::1 unless private LAN hosts are explicitly enabled.",
      );
    }
  }

  if (net.isIP(hostname) !== 0) {
    if (!options.allowPrivateHosts) {
      if (!isLoopbackIp(hostname)) {
        throw new ClientSafeError(
          403,
          "ssrf_non_loopback_rejected",
          "Local LLM endpoint resolved to a non-loopback address.",
        );
      }
    } else if (isAlwaysBlockedIp(hostname)) {
      throw new ClientSafeError(
        403,
        "ssrf_blocked_ip_rejected",
        "Local LLM endpoint targets a blocked link-local, metadata, unspecified, or reserved IP address.",
      );
    }
  }

  return url;
}

export function validateExternalByokUrlSync(
  rawUrl: string,
  options: { allowInsecureHttpForTest?: boolean } = {},
): URL {
  const allowedProtocols: ReadonlyArray<"http:" | "https:"> = options.allowInsecureHttpForTest
    ? ["https:", "http:"]
    : ["https:"];
  const url = parseSafeEndpointUrl(rawUrl, { allowedProtocols });
  const hostname = stripBrackets(url.hostname);
  const lower = hostname.toLowerCase();

  if (lower === "localhost" || FORBIDDEN_EXTERNAL_HOST_SUFFIXES.some((suffix) => lower.endsWith(suffix))) {
    throw new ClientSafeError(
      403,
      "ssrf_private_or_metadata_rejected",
      "External BYOK endpoint must not target localhost or internal hostnames.",
    );
  }

  if (net.isIP(hostname) !== 0 && isBlockedPrivateOrMetadataIp(hostname)) {
    throw new ClientSafeError(
      403,
      "ssrf_private_or_metadata_rejected",
      "External BYOK endpoint must not target loopback, private, CGNAT, link-local, or metadata IP addresses.",
    );
  }

  return url;
}

export async function validateLocalLlmUrl(
  rawUrl: string,
  options: ValidateLocalLlmUrlOptions = {},
): Promise<ValidatedEndpoint> {
  const url = validateLocalLlmUrlSync(rawUrl, options);
  const hostname = stripBrackets(url.hostname);
  const addresses = await resolveHostname(hostname, options.lookup ?? DEFAULT_LOOKUP);

  for (const entry of addresses) {
    if (!options.allowPrivateHosts) {
      if (!isLoopbackIp(entry.address)) {
        throw new ClientSafeError(
          403,
          "ssrf_non_loopback_rejected",
          "Local LLM hostname resolved to a non-loopback address and was blocked.",
        );
      }
    } else if (isAlwaysBlockedIp(entry.address)) {
      throw new ClientSafeError(
        403,
        "ssrf_blocked_ip_rejected",
        "Local LLM hostname resolved to a blocked link-local, metadata, unspecified, or reserved IP address.",
      );
    }
  }

  const chosen = addresses[0];
  return {
    url,
    origin: url.origin,
    resolvedIp: chosen.address,
    family: chosen.family,
    hostname,
  };
}

export async function validateExternalByokUrl(
  rawUrl: string,
  options: ValidateExternalByokUrlOptions = {},
): Promise<ValidatedEndpoint> {
  const url = validateExternalByokUrlSync(rawUrl, {
    allowInsecureHttpForTest: options.allowInsecureHttpForTest,
  });
  const hostname = stripBrackets(url.hostname);
  const addresses = await resolveHostname(hostname, options.lookup ?? DEFAULT_LOOKUP);

  for (const entry of addresses) {
    if (isBlockedPrivateOrMetadataIp(entry.address)) {
      throw new ClientSafeError(
        403,
        "ssrf_private_or_metadata_rejected",
        "External BYOK hostname resolved to a loopback, private, CGNAT, link-local, or metadata IP address.",
      );
    }
  }

  const chosen = addresses[0];
  return {
    url,
    origin: url.origin,
    resolvedIp: chosen.address,
    family: chosen.family,
    hostname,
  };
}

export function joinEndpointPath(basePathname: string, subPath?: string, fallbackSearch = ""): string {
  if (!subPath) {
    const pathname = basePathname || "/";
    return `${pathname}${fallbackSearch}`;
  }
  const normalizedBase = basePathname.replace(/\/+$/, "");
  const normalizedSub = subPath.startsWith("/") ? subPath : `/${subPath}`;
  return `${normalizedBase}${normalizedSub}`;
}

export async function safeFetchStream(
  endpoint: ValidatedEndpoint,
  options: SafeFetchOptions = {},
): Promise<SafeStreamResult> {
  const isHttps = endpoint.url.protocol === "https:";
  const method = options.method ?? "GET";
  const requestPath = joinEndpointPath(endpoint.url.pathname, options.path, endpoint.url.search);
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.headers ?? {})) {
    headers[key] = value;
  }
  if (!hasHeader(headers, "host")) {
    headers.host = endpoint.url.host;
  }
  const bodyBuffer = options.body === undefined
    ? undefined
    : Buffer.isBuffer(options.body)
      ? options.body
      : Buffer.from(options.body, "utf8");
  if (bodyBuffer !== undefined && !hasHeader(headers, "content-length")) {
    headers["content-length"] = String(bodyBuffer.byteLength);
  }

  const pinnedLookup: NonNullable<http.RequestOptions["lookup"]> = (_hostname, lookupOptions, callback) => {
    if (lookupOptions && typeof lookupOptions === "object" && "all" in lookupOptions && lookupOptions.all) {
      (callback as unknown as (err: NodeJS.ErrnoException | null, addresses: Array<{ address: string; family: number }>) => void)(
        null,
        [{ address: endpoint.resolvedIp, family: endpoint.family }],
      );
      return;
    }
    callback(null, endpoint.resolvedIp, endpoint.family);
  };

  return new Promise<SafeStreamResult>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new ClientSafeError(499, "request_aborted", "Upstream request was cancelled."));
      return;
    }

    let settled = false;
    let activeResponse: http.IncomingMessage | undefined;
    let timeoutTimer: NodeJS.Timeout | undefined;
    const finishReject = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      reject(error);
    };
    const finishResolve = (result: SafeStreamResult) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      resolve(result);
    };

    const requestOptions: https.RequestOptions = {
      protocol: endpoint.url.protocol,
      hostname: endpoint.hostname,
      port: endpoint.url.port ? Number(endpoint.url.port) : (isHttps ? 443 : 80),
      method,
      path: requestPath,
      headers,
      agent: false,
      lookup: pinnedLookup,
      ...(isHttps && net.isIP(endpoint.hostname) === 0 ? { servername: endpoint.hostname } : {}),
    };

    const transport = isHttps ? https : http;
    const request = transport.request(requestOptions, (response) => {
      const status = response.statusCode ?? 0;

      if (status >= 300 && status < 400) {
        response.resume();
        request.destroy();
        finishReject(
          new ClientSafeError(
            502,
            "ssrf_redirect_rejected",
            "Upstream endpoint attempted an HTTP redirect, which is blocked.",
          ),
        );
        return;
      }

      if (status < 200 || status >= 400) {
        void readBoundedStream(response, MAX_ERROR_BODY_BYTES)
          .then((snippet) => {
            const detail = snippet.trim()
              ? `: ${redactForClient(snippet.trim()).slice(0, 240)}`
              : "";
            finishReject(
              new SafeHttpError(
                status,
                "upstream_http_error",
                `Upstream endpoint returned HTTP ${status}${detail}`,
              ),
            );
          })
          .catch(() => {
            finishReject(new SafeHttpError(status, "upstream_http_error", `Upstream endpoint returned HTTP ${status}.`));
          });
        return;
      }

      activeResponse = response;
      const close = () => {
        cleanupListeners();
        response.destroy();
        request.destroy();
      };
      response.once("close", cleanupListeners);
      response.once("end", cleanupListeners);
      finishResolve({ status, headers: response.headers, response, close });
    });

    const onAbort = () => {
      activeResponse?.destroy();
      request.destroy();
      finishReject(new ClientSafeError(499, "request_aborted", "Upstream request was cancelled."));
    };

    const cleanupListeners = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      options.signal?.removeEventListener("abort", onAbort);
    };

    options.signal?.addEventListener("abort", onAbort, { once: true });

    if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        request.destroy();
        finishReject(new ClientSafeError(504, "upstream_timeout", `Upstream request timed out after ${options.timeoutMs}ms.`));
      }, options.timeoutMs);
    }

    request.on("error", (error) => {
      finishReject(
        new ClientSafeError(
          502,
          "upstream_connection_failed",
          redactForClient(error.message || "Upstream connection failed."),
        ),
      );
    });

    if (bodyBuffer !== undefined) {
      request.write(bodyBuffer);
    }
    request.end();
  });
}

export async function safeFetchJson<T = unknown>(
  endpoint: ValidatedEndpoint,
  options: SafeFetchOptions = {},
): Promise<SafeJsonResult<T>> {
  const maxBytes = options.maxResponseBytes ?? DEFAULT_MAX_JSON_BYTES;
  const stream = await safeFetchStream(endpoint, options);
  try {
    const raw = await readBoundedStream(stream.response, maxBytes, true);
    try {
      const data = JSON.parse(raw) as T;
      return { status: stream.status, headers: stream.headers, data };
    } catch {
      throw new ClientSafeError(502, "upstream_invalid_json", "Upstream endpoint returned invalid JSON.");
    }
  } finally {
    stream.close();
  }
}

async function resolveHostname(
  hostname: string,
  lookup: LookupFn,
): Promise<Array<{ address: string; family: 4 | 6 }>> {
  const literalFamily = net.isIP(hostname);
  if (literalFamily === 4 || literalFamily === 6) {
    return [{ address: hostname, family: literalFamily }];
  }

  let results: LookupAddress[];
  try {
    results = await lookup(hostname, { all: true, verbatim: true });
  } catch (error) {
    throw new ClientSafeError(
      502,
      "ssrf_dns_lookup_failed",
      `Endpoint hostname could not be resolved: ${redactForClient(error instanceof Error ? error.message : "lookup failed")}`,
    );
  }

  if (!Array.isArray(results) || results.length === 0) {
    throw new ClientSafeError(502, "ssrf_dns_empty", "Endpoint hostname resolved to no IP addresses.");
  }

  const normalized: Array<{ address: string; family: 4 | 6 }> = [];
  for (const entry of results) {
    if (!entry || typeof entry.address !== "string" || !entry.address.trim()) {
      throw new ClientSafeError(502, "ssrf_dns_invalid", "DNS lookup returned an invalid IP address.");
    }
    const address = stripBrackets(entry.address.trim());
    const detected = net.isIP(address);
    const family = detected === 4 || detected === 6
      ? detected
      : entry.family === 4 || entry.family === 6
        ? entry.family
        : 0;
    if (family !== 4 && family !== 6) {
      throw new ClientSafeError(502, "ssrf_dns_invalid", "DNS lookup returned an unsupported IP address.");
    }
    normalized.push({ address, family });
  }
  return normalized;
}

function readBoundedStream(
  stream: http.IncomingMessage,
  maxBytes: number,
  rejectOnOverflow = false,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;

    stream.on("data", (chunk: Buffer | string) => {
      if (done) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (total + buf.byteLength > maxBytes) {
        if (rejectOnOverflow) {
          done = true;
          stream.destroy();
          reject(new ClientSafeError(502, "upstream_response_too_large", "Upstream response exceeded size limit."));
          return;
        }
        const remaining = maxBytes - total;
        if (remaining > 0) {
          chunks.push(buf.subarray(0, remaining));
          total += remaining;
        }
        done = true;
        stream.resume();
        resolve(Buffer.concat(chunks, total).toString("utf8"));
        return;
      }
      chunks.push(buf);
      total += buf.byteLength;
    });
    stream.once("end", () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks, total).toString("utf8"));
    });
    stream.once("error", (error) => {
      if (done) return;
      done = true;
      reject(error);
    });
  });
}

function extractRawAuthority(rawUrl: string): string {
  const schemeEnd = rawUrl.indexOf("://");
  if (schemeEnd < 0) return "";
  const rest = rawUrl.slice(schemeEnd + 3);
  const endIdx = rest.search(/[/?#]/);
  return endIdx < 0 ? rest : rest.slice(0, endIdx);
}

function stripBrackets(value: string): string {
  return value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value;
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  if (net.isIPv4(ip) === false) return null;
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const octets = parts.map((part) => Number(part));
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return null;
  return [octets[0], octets[1], octets[2], octets[3]];
}

function parseIpv6Groups(raw: string): number[] | null {
  if (!raw || raw.includes("%")) return null;
  const doubleColonParts = raw.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSegment = (segment: string, allowIpv4Tail: boolean): number[] | null => {
    if (!segment) return [];
    const tokens = segment.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (allowIpv4Tail && i === tokens.length - 1 && token.includes(".")) {
        const ipv4 = parseIpv4Octets(token);
        if (!ipv4) return null;
        groups.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(token)) return null;
        groups.push(parseInt(token, 16));
      }
    }
    return groups;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSegment(doubleColonParts[0], true);
    return groups && groups.length === 8 ? groups : null;
  }

  const head = parseSegment(doubleColonParts[0], false);
  const tail = parseSegment(doubleColonParts[1], true);
  if (!head || !tail) return null;
  const missing = 8 - (head.length + tail.length);
  if (missing < 1) return null;
  return [...head, ...new Array<number>(missing).fill(0), ...tail];
}

function extractMappedIpv4(groups: number[]): [number, number, number, number] | null {
  if (
    groups[0] === 0
    && groups[1] === 0
    && groups[2] === 0
    && groups[3] === 0
    && groups[4] === 0
    && groups[5] === 0xffff
  ) {
    return [
      (groups[6] >> 8) & 0xff,
      groups[6] & 0xff,
      (groups[7] >> 8) & 0xff,
      groups[7] & 0xff,
    ];
  }
  return null;
}

function isIpv6LoopbackGroups(groups: number[]): boolean {
  return groups[0] === 0
    && groups[1] === 0
    && groups[2] === 0
    && groups[3] === 0
    && groups[4] === 0
    && groups[5] === 0
    && groups[6] === 0
    && groups[7] === 1;
}

function isAlwaysBlockedIpv4([a, b, c]: [number, number, number, number]): boolean {
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

function isBlockedExternalIpv4(octets: [number, number, number, number]): boolean {
  if (isAlwaysBlockedIpv4(octets)) return true;
  const [a, b, c] = octets;
  if (a === 10) return true; // 10.0.0.0/8 RFC 1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT / Tailscale
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC 1918
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 6to4 relay
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  return false;
}

function isAlwaysBlockedIpv6(groups: number[]): boolean {
  const allZeroPrefix6 = groups[0] === 0
    && groups[1] === 0
    && groups[2] === 0
    && groups[3] === 0
    && groups[4] === 0
    && groups[5] === 0;
  // Unspecified ::
  if (allZeroPrefix6 && groups[6] === 0 && groups[7] === 0) return true;
  // Deprecated IPv4-compatible ::/96 (excluding ::1)
  if (allZeroPrefix6 && !isIpv6LoopbackGroups(groups)) return true;
  // Link-local fe80::/10
  if ((groups[0] & 0xffc0) === 0xfe80) return true;
  // Deprecated site-local fec0::/10
  if ((groups[0] & 0xffc0) === 0xfec0) return true;
  // Multicast ff00::/8
  if ((groups[0] & 0xff00) === 0xff00) return true;
  // Discard 100::/64
  if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return true;
  // NAT64 well-known 64:ff9b::/96 and local-use 64:ff9b:1::/48
  if (groups[0] === 0x0064 && groups[1] === 0xff9b) return true;
  // Teredo 2001:0000::/32
  if (groups[0] === 0x2001 && groups[1] === 0x0000) return true;
  // Benchmarking 2001:0002::/48
  if (groups[0] === 0x2001 && groups[1] === 0x0002 && groups[2] === 0x0000) return true;
  // Documentation 2001:0db8::/32
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return true;
  // 6to4 2002::/16 (can tunnel private/metadata IPv4)
  if (groups[0] === 0x2002) return true;
  return false;
}
