import crypto, { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as oauth from "oauth4webapi";
import { ClientSafeError, redactForClient } from "@nas-copilot-desk/core";
import type { AuthConfig } from "./config.js";

const SESSION_COOKIE = "__Host-desk_session";
const OAUTH_COOKIE = "__Host-desk_oauth";
const CSRF_COOKIE = "__Host-desk_csrf";
const GITHUB_OAUTH_ISSUER = "https://github.com/login/oauth";
const GITHUB_AUTHORIZATION_ENDPOINT = "https://github.com/login/oauth/authorize";
const GITHUB_TOKEN_ENDPOINT = "https://github.com/login/oauth/access_token";
const GITHUB_USER_ENDPOINT = "https://api.github.com/user";
const GITHUB_API_VERSION = "2022-11-28";
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const MAX_SESSIONS = 128;
const MAX_PENDING_OAUTH = 128;

export interface AuthenticatedUser {
  githubId: number;
  githubLogin: string;
  tailscaleLogin: string;
}

interface SessionRecord {
  id: string;
  user: AuthenticatedUser;
  createdAt: number;
  lastSeenAt: number;
  csrfToken: string;
}

interface OAuthPendingRecord {
  state: string;
  codeVerifier: string;
  tailscaleLogin: string;
  createdAt: number;
}

export interface GitHubIdentity {
  id: number;
  login: string;
}

export interface GitHubOAuthProvider {
  buildAuthorizationUrl(params: { state: string; codeVerifier: string; redirectUri: string }): Promise<URL>;
  completeCallback(params: { callbackUrl: URL; expectedState: string; codeVerifier: string; redirectUri: string }): Promise<GitHubIdentity>;
}

export class AuthService {
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly pendingOAuth = new Map<string, OAuthPendingRecord>();

  constructor(
    private readonly config: AuthConfig,
    private readonly provider: GitHubOAuthProvider,
    private readonly now = () => Date.now(),
  ) {}

  mode(): AuthConfig["mode"] {
    return this.config.mode;
  }

  userFromRequest(request: IncomingMessage): AuthenticatedUser | undefined {
    if (this.config.mode === "local-dev") {
      return {
        githubId: 0,
        githubLogin: "local-dev",
        tailscaleLogin: "local-dev",
      };
    }
    const sessionId = parseCookies(request.headers.cookie)[SESSION_COOKIE];
    if (!sessionId) return undefined;
    const session = this.sessions.get(sessionId);
    if (!session) return undefined;
    if (this.isExpired(session)) {
      this.sessions.delete(sessionId);
      return undefined;
    }
    const tailscaleLogin = this.assertTailscaleAllowed(request);
    if (tailscaleLogin !== session.user.tailscaleLogin) {
      throw new ClientSafeError(401, "session_identity_mismatch", "Session identity no longer matches.");
    }
    session.lastSeenAt = this.now();
    return session.user;
  }

  requireUser(request: IncomingMessage): AuthenticatedUser {
    const user = this.userFromRequest(request);
    if (!user) throw new ClientSafeError(401, "unauthenticated", "Authentication required.");
    return user;
  }

  requireCsrf(request: IncomingMessage): void {
    if (this.config.mode === "local-dev") return;
    const sessionId = parseCookies(request.headers.cookie)[SESSION_COOKIE];
    const session = sessionId ? this.sessions.get(sessionId) : undefined;
    const header = request.headers["x-csrf-token"];
    if (!session || typeof header !== "string" || !constantEqual(header, session.csrfToken)) {
      throw new ClientSafeError(403, "csrf_required", "A valid CSRF token is required.");
    }
  }

  validateOrigin(request: IncomingMessage): void {
    if (this.config.mode === "local-dev") return;
    const origin = request.headers.origin;
    if (typeof origin !== "string" || origin !== this.config.publicOrigin) {
      throw new ClientSafeError(403, "invalid_origin", "Request origin is not allowed.");
    }
  }

  assertTailscaleAllowed(request: IncomingMessage): string {
    if (this.config.mode === "local-dev") return "local-dev";
    const login = request.headers["tailscale-user-login"];
    if (typeof login !== "string" || !this.config.allowedTailscaleLogins.has(login)) {
      throw new ClientSafeError(403, "tailscale_identity_denied", "Tailscale identity is not allowed.");
    }
    return login;
  }

  async startLogin(request: IncomingMessage, response: ServerResponse): Promise<URL> {
    if (this.config.mode === "local-dev") {
      throw new ClientSafeError(400, "local_dev_no_oauth", "OAuth is disabled in local development mode.");
    }
    this.clearExpired();
    const tailscaleLogin = this.assertTailscaleAllowed(request);
    const state = randomToken();
    const codeVerifier = randomToken();
    const redirectUri = `${this.config.publicOrigin}/auth/github/callback`;
    this.pendingOAuth.set(state, { state, codeVerifier, tailscaleLogin, createdAt: this.now() });
    trimOldest(this.pendingOAuth, MAX_PENDING_OAUTH);
    setCookie(response, OAUTH_COOKIE, signValue(state, this.config.sessionSecret), {
      maxAge: 600,
      secure: true,
      httpOnly: true,
      sameSite: "Lax",
    });
    return this.provider.buildAuthorizationUrl({ state, codeVerifier, redirectUri });
  }

  async completeLogin(request: IncomingMessage, response: ServerResponse, callbackUrl: URL): Promise<AuthenticatedUser> {
    if (this.config.mode === "local-dev") {
      throw new ClientSafeError(400, "local_dev_no_oauth", "OAuth is disabled in local development mode.");
    }
    this.clearExpired();
    const tailscaleLogin = this.assertTailscaleAllowed(request);
    const cookies = parseCookies(request.headers.cookie);
    const state = verifySignedValue(cookies[OAUTH_COOKIE], this.config.sessionSecret);
    if (!state) throw new ClientSafeError(401, "oauth_state_missing", "OAuth state is missing.");
    const pending = this.pendingOAuth.get(state);
    this.pendingOAuth.delete(state);
    clearCookie(response, OAUTH_COOKIE);
    if (!pending || pending.tailscaleLogin !== tailscaleLogin || this.now() - pending.createdAt > OAUTH_STATE_TTL_MS) {
      throw new ClientSafeError(401, "oauth_state_invalid", "OAuth state is invalid.");
    }
    const identity = await this.provider.completeCallback({
      callbackUrl,
      expectedState: pending.state,
      codeVerifier: pending.codeVerifier,
      redirectUri: `${this.config.publicOrigin}/auth/github/callback`,
    });
    if (!this.config.allowedGitHubUserIds.has(identity.id)) {
      throw new ClientSafeError(403, "github_identity_denied", "GitHub identity is not allowed.");
    }
    const session: SessionRecord = {
      id: randomToken(),
      user: {
        githubId: identity.id,
        githubLogin: identity.login,
        tailscaleLogin,
      },
      createdAt: this.now(),
      lastSeenAt: this.now(),
      csrfToken: randomToken(),
    };
    this.sessions.set(session.id, session);
    trimOldest(this.sessions, MAX_SESSIONS);
    setCookie(response, SESSION_COOKIE, session.id, {
      maxAge: Math.floor(this.config.absoluteTimeoutMs / 1000),
      secure: true,
      httpOnly: true,
      sameSite: "Lax",
    });
    setCookie(response, CSRF_COOKIE, session.csrfToken, {
      maxAge: Math.floor(this.config.absoluteTimeoutMs / 1000),
      secure: true,
      httpOnly: false,
      sameSite: "Lax",
    });
    return session.user;
  }

  logout(request: IncomingMessage, response: ServerResponse): void {
    const sessionId = parseCookies(request.headers.cookie)[SESSION_COOKIE];
    if (sessionId) this.sessions.delete(sessionId);
    clearCookie(response, SESSION_COOKIE);
    clearCookie(response, CSRF_COOKIE);
  }

  clearExpired(): void {
    for (const [id, session] of this.sessions.entries()) {
      if (this.isExpired(session)) this.sessions.delete(id);
    }
    if (this.config.mode !== "local-dev") {
      for (const [state, pending] of this.pendingOAuth.entries()) {
        if (this.now() - pending.createdAt > OAUTH_STATE_TTL_MS) this.pendingOAuth.delete(state);
      }
    }
  }

  private isExpired(session: SessionRecord): boolean {
    if (this.config.mode === "local-dev") return false;
    const now = this.now();
    return now - session.lastSeenAt > this.config.idleTimeoutMs || now - session.createdAt > this.config.absoluteTimeoutMs;
  }
}

export function createGitHubOAuthProvider(clientId: string, clientSecret: string): GitHubOAuthProvider {
  const as = githubAuthorizationServer();
  const client: oauth.Client = { client_id: clientId };
  const clientAuth = oauth.ClientSecretPost(clientSecret);

  return {
    async buildAuthorizationUrl({ state, codeVerifier, redirectUri }) {
      const challenge = await oauth.calculatePKCECodeChallenge(codeVerifier);
      const url = new URL(GITHUB_AUTHORIZATION_ENDPOINT);
      url.searchParams.set("client_id", clientId);
      url.searchParams.set("redirect_uri", redirectUri);
      url.searchParams.set("scope", "");
      url.searchParams.set("state", state);
      url.searchParams.set("code_challenge", challenge);
      url.searchParams.set("code_challenge_method", "S256");
      url.searchParams.set("allow_signup", "false");
      return url;
    },
    async completeCallback({ callbackUrl, expectedState, codeVerifier, redirectUri }) {
      const params = validateGitHubAuthorizationResponse(callbackUrl, expectedState, clientId);
      const response = await oauth.authorizationCodeGrantRequest(as, client, clientAuth, params, redirectUri, codeVerifier);
      const token = await oauth.processAuthorizationCodeResponse(as, client, response);
      assertIdentityOnlyScope(token);
      const userResponse = await fetch(GITHUB_USER_ENDPOINT, {
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token.access_token}`,
          "x-github-api-version": GITHUB_API_VERSION,
          "user-agent": "nas-copilot-desk",
        },
      });
      if (!userResponse.ok) throw new ClientSafeError(401, "github_user_failed", "Could not revalidate GitHub identity.");
      const user = (await userResponse.json()) as { id?: unknown; login?: unknown };
      if (typeof user.id !== "number" || !Number.isSafeInteger(user.id) || typeof user.login !== "string") {
        throw new ClientSafeError(401, "github_user_invalid", "GitHub identity response was invalid.");
      }
      return { id: user.id, login: redactForClient(user.login) };
    },
  };
}

export function validateGitHubAuthorizationResponse(
  callbackUrl: URL,
  expectedState: string,
  clientId: string,
): URLSearchParams {
  return oauth.validateAuthResponse(githubAuthorizationServer(), { client_id: clientId }, callbackUrl, expectedState);
}

function githubAuthorizationServer(): oauth.AuthorizationServer {
  return {
    issuer: GITHUB_OAUTH_ISSUER,
    authorization_endpoint: GITHUB_AUTHORIZATION_ENDPOINT,
    token_endpoint: GITHUB_TOKEN_ENDPOINT,
  };
}

export function createLocalDevAuthService(): AuthService {
  return new AuthService({ mode: "local-dev", publicOrigin: "http://127.0.0.1" }, createFakeProvider());
}

export function createFakeProvider(identity: GitHubIdentity = { id: 1, login: "octocat" }): GitHubOAuthProvider {
  return {
    async buildAuthorizationUrl({ state, redirectUri }) {
      const url = new URL("https://github.example.test/login/oauth/authorize");
      url.searchParams.set("state", state);
      url.searchParams.set("redirect_uri", redirectUri);
      return url;
    },
    async completeCallback({ callbackUrl, expectedState }) {
      if (callbackUrl.searchParams.get("state") !== expectedState) {
        throw new ClientSafeError(401, "oauth_state_invalid", "OAuth state is invalid.");
      }
      if (!callbackUrl.searchParams.get("code")) {
        throw new ClientSafeError(401, "oauth_code_missing", "OAuth code is missing.");
      }
      return identity;
    },
  };
}

export function parseCookies(header: string | undefined): Record<string, string> {
  try {
    return Object.fromEntries(
      (header ?? "")
        .split(";")
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => {
          const index = part.indexOf("=");
          return index === -1
            ? [decodeURIComponent(part), ""]
            : [decodeURIComponent(part.slice(0, index)), decodeURIComponent(part.slice(index + 1))];
        }),
    );
  } catch {
    throw new ClientSafeError(400, "malformed_cookie", "Cookie header is malformed.");
  }
}

export function csrfFromCookie(header: string | undefined): string | undefined {
  return parseCookies(header)[CSRF_COOKIE];
}

function randomToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

function signValue(value: string, secret: string): string {
  const signature = createHmac("sha256", secret).update(value).digest("base64url");
  return `${value}.${signature}`;
}

function verifySignedValue(value: string | undefined, secret: string): string | undefined {
  if (!value) return undefined;
  const index = value.lastIndexOf(".");
  if (index === -1) return undefined;
  const payload = value.slice(0, index);
  const expected = signValue(payload, secret);
  return constantEqual(value, expected) ? payload : undefined;
}

function constantEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  if (leftBuffer.byteLength !== rightBuffer.byteLength) return false;
  return timingSafeEqual(leftBuffer, rightBuffer);
}

export function assertIdentityOnlyScope(token: { scope?: unknown }): void {
  if (typeof token.scope === "string" && token.scope.trim() !== "") {
    throw new ClientSafeError(403, "github_scope_not_allowed", "GitHub OAuth returned an unexpected scope.");
  }
}

function trimOldest<TKey, TValue>(map: Map<TKey, TValue>, maxEntries: number): void {
  while (map.size > maxEntries) {
    const oldest = map.keys().next();
    if (oldest.done) return;
    map.delete(oldest.value);
  }
}

function setCookie(
  response: ServerResponse,
  name: string,
  value: string,
  options: { maxAge: number; secure: boolean; httpOnly: boolean; sameSite: "Lax" },
): void {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    "Path=/",
    `Max-Age=${options.maxAge}`,
    "SameSite=Lax",
    "Secure",
  ];
  if (options.httpOnly) parts.push("HttpOnly");
  response.appendHeader("set-cookie", parts.join("; "));
}

function clearCookie(response: ServerResponse, name: string): void {
  response.appendHeader("set-cookie", `${name}=; Path=/; Max-Age=0; SameSite=Lax; Secure; HttpOnly`);
}
