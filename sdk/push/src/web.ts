import { createEnrollment, type EnrollmentOptions } from "./enrollment.js";

export type { Installation } from "./enrollment.js";
export type WebOptions = EnrollmentOptions & {
  /** Return an FCM registration token using the host's Firebase messaging instance. */
  getToken: () => Promise<string>;
};

export function createWebPush(options: WebOptions) {
  if (typeof window === "undefined" || !window.isSecureContext || !("Notification" in window))
    throw new Error("Web notifications require a supported secure browser context");

  return createEnrollment(
    options,
    {
      read: async (key) => window.localStorage.getItem(key),
      write: async (key, id) => window.localStorage.setItem(key, id),
      uuid: () => window.crypto.randomUUID(),
      canNotify: async () => window.Notification.permission === "granted",
      foreground: (refresh) => {
        const onChange = () => {
          if (document.visibilityState === "visible") refresh();
        };
        document.addEventListener("visibilitychange", onChange);
        return { remove: () => document.removeEventListener("visibilitychange", onChange) };
      },
    },
    async () => ({ provider: "fcm", token: await options.getToken() }),
  );
}
