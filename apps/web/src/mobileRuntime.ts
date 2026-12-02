import type { DeskPushSubscription } from "@nas-copilot-desk/core";
import type { SessionNotification } from "./mobileState.js";

export interface WakeLockHandle {
  released: boolean;
  release(): Promise<void>;
  addEventListener(type: "release", listener: () => void): void;
}

interface WakeLockNavigator {
  wakeLock?: { request(type: "screen"): Promise<WakeLockHandle> };
}

export function notificationPermission(): NotificationPermission | "unsupported" {
  return "Notification" in globalThis ? Notification.permission : "unsupported";
}

export async function requestDeskNotifications(): Promise<NotificationPermission | "unsupported"> {
  if (!("Notification" in globalThis)) return "unsupported";
  return Notification.requestPermission();
}

export async function showSessionNotification(notification: SessionNotification): Promise<void> {
  if (!("Notification" in globalThis) || Notification.permission !== "granted") return;
  const options: NotificationOptions = {
    body: notification.body,
    tag: `nas-copilot-desk:${notification.sessionId}:${notification.kind}`,
    data: { url: `/?session=${encodeURIComponent(notification.sessionId)}` },
  };
  if ("serviceWorker" in navigator) {
    const registration = await navigator.serviceWorker.getRegistration();
    if (registration) {
      await registration.showNotification(notification.title, options);
      return;
    }
  }
  new Notification(notification.title, options);
}

export async function subscribeClosedAppNotifications(vapidPublicKey: string): Promise<DeskPushSubscription> {
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
    throw new Error("Closed-app notifications are unavailable in this browser.");
  }
  const registration = await ensureServiceWorkerRegistration();
  const existing = await registration.pushManager.getSubscription();
  const subscription = existing ?? await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: decodeBase64Url(vapidPublicKey),
  });
  return normalizeBrowserSubscription(subscription);
}

export async function unsubscribeClosedAppNotifications(): Promise<string | undefined> {
  if (!("serviceWorker" in navigator)) return undefined;
  const registration = await navigator.serviceWorker.getRegistration();
  const subscription = await registration?.pushManager.getSubscription();
  if (!subscription) return undefined;
  const endpoint = subscription.endpoint;
  await subscription.unsubscribe();
  return endpoint;
}

export async function requestScreenWakeLock(): Promise<WakeLockHandle | undefined> {
  const wakeLock = (navigator as unknown as WakeLockNavigator).wakeLock;
  if (!wakeLock || document.visibilityState !== "visible") return undefined;
  return wakeLock.request("screen");
}

async function ensureServiceWorkerRegistration(): Promise<ServiceWorkerRegistration> {
  return await navigator.serviceWorker.getRegistration() ?? navigator.serviceWorker.register("/sw.js");
}

function normalizeBrowserSubscription(subscription: PushSubscription): DeskPushSubscription {
  const serialized = subscription.toJSON();
  const p256dh = serialized.keys?.p256dh;
  const auth = serialized.keys?.auth;
  if (!p256dh || !auth) throw new Error("Browser push encryption keys are unavailable.");
  return {
    endpoint: subscription.endpoint,
    expirationTime: subscription.expirationTime,
    keys: { p256dh, auth },
  };
}

function decodeBase64Url(value: string): ArrayBuffer {
  const padding = "=".repeat((4 - value.length % 4) % 4);
  const binary = atob((value + padding).replaceAll("-", "+").replaceAll("_", "/"));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes.buffer;
}
