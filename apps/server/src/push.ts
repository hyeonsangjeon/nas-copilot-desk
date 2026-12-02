import webPush from "web-push";
import type { DeskPushSubscription } from "@nas-copilot-desk/core";
import { ClientSafeError, type DeskSessionStatus } from "@nas-copilot-desk/core";
import type { Logger } from "./logger.js";
import type { SessionStore, StoredPushSubscription } from "./session-store.js";
import type { SessionActivitySnapshot, SessionActivityState, SessionSupervisor } from "./supervisor.js";

interface PushConfig {
  subject: string;
  publicKey: string;
  privateKey: string;
}

export class PushService {
  private readonly fallback = new Map<string, StoredPushSubscription>();
  private previous = new Map<string, SessionActivitySnapshot>();
  private unsubscribeActivity?: () => void;

  constructor(
    private readonly config: PushConfig | undefined,
    private readonly store: SessionStore,
    private readonly publicOrigin: string,
    private readonly logger: Logger,
  ) {
    if (config) webPush.setVapidDetails(config.subject, config.publicKey, config.privateKey);
  }

  get enabled(): boolean {
    return Boolean(this.config);
  }

  get publicKey(): string | undefined {
    return this.config?.publicKey;
  }

  start(supervisor: SessionSupervisor): void {
    if (!this.enabled || this.unsubscribeActivity) return;
    this.unsubscribeActivity = supervisor.subscribeActivity((state) => this.onActivity(state));
  }

  stop(): void {
    this.unsubscribeActivity?.();
    this.unsubscribeActivity = undefined;
  }

  subscribe(githubId: number, input: unknown): void {
    if (!this.enabled) throw new ClientSafeError(409, "push_not_configured", "Closed-app notifications are not configured.");
    const subscription = validatePushSubscription(input);
    const now = new Date().toISOString();
    const existing = this.list().find((item) => item.endpoint === subscription.endpoint);
    const stored: StoredPushSubscription = {
      ...subscription,
      githubId,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    if (this.store.savePushSubscription) this.store.savePushSubscription(stored);
    else this.fallback.set(stored.endpoint, stored);
  }

  unsubscribe(githubId: number, endpointInput: unknown): void {
    if (typeof endpointInput !== "string" || !endpointInput.trim()) {
      throw new ClientSafeError(400, "invalid_push_endpoint", "Push endpoint is required.");
    }
    const endpoint = endpointInput.trim();
    const existing = this.list().find((item) => item.endpoint === endpoint);
    if (existing && existing.githubId !== githubId) {
      throw new ClientSafeError(404, "push_subscription_not_found", "Push subscription was not found.");
    }
    this.remove(endpoint);
  }

  private onActivity(state: SessionActivityState): void {
    if (this.previous.size === 0) {
      this.previous = new Map(state.sessions.map((session) => [session.sessionId, session]));
      return;
    }
    for (const next of state.sessions) {
      const previous = this.previous.get(next.sessionId);
      const notification = pushNotificationForTransition(previous, next, this.publicOrigin);
      if (notification) void this.broadcast(notification);
    }
    this.previous = new Map(state.sessions.map((session) => [session.sessionId, session]));
  }

  private async broadcast(payload: Record<string, unknown>): Promise<void> {
    const subscriptions = this.list();
    await Promise.allSettled(subscriptions.map(async (subscription) => {
      try {
        await webPush.sendNotification({
          endpoint: subscription.endpoint,
          expirationTime: subscription.expirationTime ?? null,
          keys: subscription.keys,
        }, JSON.stringify(payload), { TTL: 24 * 60 * 60, urgency: payload.kind === "approval" ? "high" : "normal" });
      } catch (error) {
        const statusCode = typeof error === "object" && error && "statusCode" in error ? Number(error.statusCode) : undefined;
        if (statusCode === 404 || statusCode === 410) this.remove(subscription.endpoint);
        else this.logger.warn({ event: "push.delivery_failed", statusCode });
      }
    }));
  }

  private list(): StoredPushSubscription[] {
    return this.store.listPushSubscriptions?.() ?? [...this.fallback.values()];
  }

  private remove(endpoint: string): void {
    if (this.store.deletePushSubscription) this.store.deletePushSubscription(endpoint);
    else this.fallback.delete(endpoint);
  }
}

export function validatePushSubscription(input: unknown): DeskPushSubscription {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ClientSafeError(400, "invalid_push_subscription", "Push subscription is invalid.");
  }
  const candidate = input as Partial<DeskPushSubscription>;
  if (typeof candidate.endpoint !== "string" || candidate.endpoint.length > 2_048) {
    throw new ClientSafeError(400, "invalid_push_endpoint", "Push endpoint is invalid.");
  }
  let endpoint: URL;
  try {
    endpoint = new URL(candidate.endpoint);
  } catch {
    throw new ClientSafeError(400, "invalid_push_endpoint", "Push endpoint is invalid.");
  }
  if (endpoint.protocol !== "https:") {
    throw new ClientSafeError(400, "invalid_push_endpoint", "Push endpoint must use HTTPS.");
  }
  const p256dh = candidate.keys?.p256dh;
  const auth = candidate.keys?.auth;
  if (!isBase64Url(p256dh, 40, 200) || !isBase64Url(auth, 10, 100)) {
    throw new ClientSafeError(400, "invalid_push_keys", "Push encryption keys are invalid.");
  }
  const expirationTime = candidate.expirationTime;
  if (expirationTime !== undefined && expirationTime !== null && (!Number.isSafeInteger(expirationTime) || expirationTime <= 0)) {
    throw new ClientSafeError(400, "invalid_push_expiration", "Push expiration time is invalid.");
  }
  return { endpoint: endpoint.toString(), expirationTime, keys: { p256dh, auth } };
}

function isBase64Url(value: unknown, min: number, max: number): value is string {
  return typeof value === "string" && value.length >= min && value.length <= max && /^[A-Za-z0-9_-]+$/.test(value);
}

export function pushNotificationForTransition(
  previous: SessionActivitySnapshot | undefined,
  next: SessionActivitySnapshot,
  publicOrigin: string,
): Record<string, unknown> | undefined {
  if (!previous) return undefined;
  const url = `${publicOrigin}/?session=${encodeURIComponent(next.sessionId)}`;
  if (next.status === "waiting_for_approval" && previous.status !== "waiting_for_approval") {
    return {
      kind: "approval",
      title: "Copilot needs your choice",
      body: "Open NAS Copilot Desk to review a permission request.",
      tag: `desk:${next.sessionId}:approval`,
      sessionId: next.sessionId,
      url,
    };
  }
  if (next.status === "failed" && previous.status !== "failed") {
    return {
      kind: "failed",
      title: "Copilot task stopped",
      body: "Open NAS Copilot Desk to review the task status.",
      tag: `desk:${next.sessionId}:failed`,
      sessionId: next.sessionId,
      url,
    };
  }
  if (next.status === "completed" && isWorking(previous.status, previous.promptActive) && !next.promptActive) {
    return {
      kind: "completed",
      title: "Copilot turn completed",
      body: "The result is ready in NAS Copilot Desk.",
      tag: `desk:${next.sessionId}:completed`,
      sessionId: next.sessionId,
      url,
    };
  }
  return undefined;
}

function isWorking(status: DeskSessionStatus, promptActive: boolean): boolean {
  return promptActive || status === "starting" || status === "connected" || status === "streaming" || status === "waiting_for_approval";
}
