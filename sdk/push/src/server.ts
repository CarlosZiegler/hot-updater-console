import type { Installation } from "./mobile.js";
export type Delivery = { requestId: string; status: number };
export type SendResult = { requestId: string; deliveries: Delivery[] };
export class PushError extends Error {
  constructor(readonly status: number) {
    super("Push operation failed (" + status + ")");
  }
}
const validUser = (id: string) => {
  if (typeof id !== "string" || !/^[A-Za-z0-9._:-]{1,160}$/.test(id))
    throw new Error("Use an opaque account ID");
  return id;
};
export function createPush({
  key,
  origin = "https://updates-console.zietec.dev",
  transport = fetch,
  allowExpo = false,
}: {
  key: string;
  origin?: string;
  transport?: typeof fetch;
  allowExpo?: boolean;
}) {
  if (
    !/^hu_push_[a-f0-9]{64}$/.test(key) ||
    new URL(origin).origin !== origin ||
    !origin.startsWith("https://")
  )
    throw new Error("Invalid push configuration");
  async function request<T>(body: object): Promise<T> {
    const response = await transport(origin + "/api/auth/push", {
      headers: { "content-type": "application/json", authorization: "Bearer " + key },
      method: "POST",
      body: JSON.stringify(body),
      // Cloudflare Workers refuse "error" before compatibility date 2026-12-22. With
      // "manual" a redirect is not followed either and fails the check below.
      redirect: "manual",
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new PushError(response.status);
    const result = (await response.json()) as T & { ok?: boolean };
    if (result.ok !== true) throw new PushError(502);
    return result;
  }
  return {
    /** Supply userId from a verified server session. Do not spread an HTTP body here. */
    async sync(userId: string, input: Installation) {
      validUser(userId);
      if (
        typeof input?.deviceId !== "string" ||
        !/^hu_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(input.deviceId)
      )
        throw new Error("Invalid installation ID");
      const { deviceId, action } = input;
      if (action === "unregister") return request<{ ok: true }>({ action, userId, deviceId });
      if (
        action !== "register" ||
        typeof input.token !== "string" ||
        !(
          input.provider === "apns" ||
          input.provider === "fcm" ||
          (allowExpo && input.provider === "expo")
        )
      )
        throw new Error("Invalid registration");
      return request<{ deviceId: string }>({
        action,
        userId,
        deviceId,
        provider: input.provider,
        token: input.token,
      });
    },
    async send({
      to,
      title,
      body,
      data,
      requestId = crypto.randomUUID(),
    }: {
      to: string;
      title: string;
      body: string;
      /** Read by the app when the notification is opened, e.g. the screen to show. */
      data?: Record<string, string>;
      requestId?: string;
    }) {
      return request<SendResult>({
        action: "sendUser",
        userId: validUser(to),
        requestId,
        title,
        body,
        data,
      });
    },
    receipt(requestId: string) {
      return request<{ requestId: string; state: string }>({ action: "receipt", requestId });
    },
  };
}
