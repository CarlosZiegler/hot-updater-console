import { it, expect, vi } from "vitest";
import { createMobilePush, type Installation, type MobileBindings } from "./sdk/push/src/mobile";
import { createReactNativePush, type ReactNativeBindings } from "./sdk/push/src/react-native";
import { createWebPush } from "./sdk/push/src/web";
import { createPush } from "./sdk/push/src/server";

function fixture() {
  const store = new Map<string, string>();
  let listener: Parameters<MobileBindings["listen"]>[0] | undefined;
  const bindings: MobileBindings = {
    read: async (k) => store.get(k) ?? null,
    write: async (k, id) => {
      store.set(k, id);
    },
    uuid: () => crypto.randomUUID(),
    canNotify: async () => true,
    nativeToken: async () => ({ type: "ios", data: "apple-token" }),
    expoToken: vi.fn(async () => "ExpoPushToken[abc123]"),
    listen: (f) => {
      listener = f;
      return {
        remove() {
          listener = undefined;
        },
      };
    },
    foreground: () => ({ remove() {} }),
  };
  const sync = vi.fn(async (_input: Installation) => {});
  const start = () =>
    createMobilePush({ mode: "native", projectId: "demo", sync, onError: vi.fn() }, bindings);
  return {
    start,
    bindings,
    store,
    sync,
    rotate: (token: string) => listener?.({ type: "ios", data: token }),
  };
}
it("persists only an opaque installation ID, refreshes the token and unregisters on logout", async () => {
  const { start, bindings, store, rotate, sync } = fixture();
  const one = start();
  await Promise.all([one.start(), one.start()]);
  expect(sync).toHaveBeenCalledTimes(1);
  const id = await one.getDeviceId();
  expect([...store.values()]).toEqual([id]);
  expect(id).toMatch(/^hu_[0-9a-f-]{36}$/);
  expect(bindings.expoToken).not.toHaveBeenCalled();
  rotate("new-token");
  await one.unregister();
  expect(sync).toHaveBeenLastCalledWith({ deviceId: id, action: "unregister" });
  rotate("ignored");
  const two = start();
  await two.start();
  expect(await two.getDeviceId()).toBe(id);
  rotate("second");
  await vi.waitFor(() =>
    expect(sync).toHaveBeenLastCalledWith({
      action: "register",
      deviceId: id,
      provider: "apns",
      token: "second",
    }),
  );
  two.stop();
});
it("respects permission withdrawal without scheduling, canceling or prompting", async () => {
  const { start, bindings, sync } = fixture();
  const push = start();
  bindings.canNotify = async () => false;
  await push.start();
  expect(sync).not.toHaveBeenCalled();
  bindings.canNotify = async () => true;
  bindings.nativeToken = async () => ({ type: "android", data: "google-token" });
  await push.refresh();
  expect(sync.mock.calls[0][0]).toMatchObject({ provider: "fcm", token: "google-token" });
  bindings.canNotify = async () => false;
  await push.refresh();
  expect(sync.mock.calls[1][0]).toMatchObject({ action: "unregister" });
});
it("uses the supplied native token on Expo refresh and retries failed enrollment", async () => {
  const { bindings, sync } = fixture();
  const push = createMobilePush(
    { mode: "expo", easProjectId: "example", projectId: "demo", sync, onError: vi.fn() },
    bindings,
  );
  sync.mockRejectedValueOnce(new Error("offline"));
  await expect(push.start()).rejects.toThrow("offline");
  await push.refresh();
  expect(bindings.expoToken).toHaveBeenCalledWith("example", { type: "ios", data: "apple-token" });
  expect(sync.mock.calls[1][0]).toMatchObject({ provider: "expo", token: "ExpoPushToken[abc123]" });
});
it("uses the authenticated user and drops fields supplied by the device", async () => {
  const calls: unknown[] = [];
  const client = createPush({
    key: "hu_push_" + "a".repeat(64),
    transport: async (_, init) => {
      calls.push(JSON.parse(String(init?.body)));
      return Response.json({ ok: true });
    },
  });
  const input = {
    action: "register",
    deviceId: "hu_" + crypto.randomUUID(),
    token: "demo",
    provider: "fcm",
    userId: "different",
    appId: "other",
  } as const;
  await client.sync("account", input);
  expect(calls[0]).toEqual({
    action: "register",
    deviceId: input.deviceId,
    token: "demo",
    provider: "fcm",
    userId: "account",
  });
  await expect(
    client.sync("account", { ...input, action: "send" } as unknown as Installation),
  ).rejects.toThrow();
  expect(calls).toHaveLength(1);
});
it("sends to the given account with the data the app opens and does not follow a redirect", async () => {
  const transport = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ ok: true, requestId: "r", deliveries: [] }))
    .mockResolvedValueOnce(new Response(null, { status: 302 }));
  const push = createPush({ key: "hu_push_" + "c".repeat(64), transport });
  const event = {
    to: "account",
    title: "Demo",
    body: "Update",
    data: { url: "/messages/12" },
  };
  await push.send(event);
  const init = transport.mock.calls[0][1];
  expect(init.redirect).toBe("manual");
  expect(JSON.parse(init.body)).toMatchObject({
    action: "sendUser",
    userId: "account",
    data: { url: "/messages/12" },
  });
  await expect(push.send(event)).rejects.toMatchObject({ status: 302 });
});
it("rejects Expo enrollment by default even if a mobile client submits an Expo token", async () => {
  const transport = vi.fn();
  const push = createPush({ key: "hu_push_" + "b".repeat(64), transport });
  await expect(
    push.sync("user", {
      action: "register",
      provider: "expo",
      token: "ExpoPushToken[test]",
      deviceId: "hu_" + crypto.randomUUID(),
    }),
  ).rejects.toThrow("Invalid registration");
  expect(transport).not.toHaveBeenCalled();
});

it.each(["apns", "fcm"] as const)(
  "enrolls and rotates %s through a standalone native host",
  async (provider) => {
    const { bindings, sync, store } = fixture();
    const options = { projectId: "studio", sync, onError: vi.fn() };
    const remove = vi.fn();
    let rotated!: (token: string) => void;
    const host: ReactNativeBindings = {
      read: bindings.read,
      write: bindings.write,
      uuid: bindings.uuid,
      canNotify: bindings.canNotify,
      foreground: bindings.foreground,
      provider,
      getToken: vi.fn(async () => "first-token"),
      listen: (callback) => {
        rotated = callback;
        return { remove };
      },
    };
    const enrollment = createReactNativePush(options, host);
    await enrollment.start();
    const deviceId = await enrollment.getDeviceId();
    expect([...store]).toEqual([["hu.push.studio", deviceId]]);
    expect(sync).toHaveBeenLastCalledWith({
      action: "register",
      deviceId,
      provider,
      token: "first-token",
    });
    rotated("second-token");
    await vi.waitFor(() =>
      expect(sync).toHaveBeenLastCalledWith({
        action: "register",
        deviceId,
        provider,
        token: "second-token",
      }),
    );
    expect(host.getToken).toHaveBeenCalledTimes(1);
    await enrollment.unregister();
    expect(remove).toHaveBeenCalledOnce();
    rotated("stale");
    await enrollment.refresh();
    expect(sync).toHaveBeenCalledTimes(3);
    expect(sync).toHaveBeenLastCalledWith({ action: "unregister", deviceId });
    expect(() => createReactNativePush(options, { ...host, provider: "expo" as "apns" })).toThrow(
      "Invalid native provider",
    );
  },
);

it("does not fetch tokens after stop invalidates a pending permission check", async () => {
  const { bindings, start, sync } = fixture();
  const push = start();
  bindings.nativeToken = vi.fn(bindings.nativeToken);
  bindings.canNotify = async () => {
    push.stop();
    return true;
  };
  await push.start();
  expect(bindings.nativeToken).not.toHaveBeenCalled();
  expect(sync).not.toHaveBeenCalled();
});

it("withdraws an existing installation when permission changes during token lookup", async () => {
  const { bindings, start, sync } = fixture();
  const push = start();
  await push.start();
  const deviceId = await push.getDeviceId();
  bindings.nativeToken = async () => {
    bindings.canNotify = async () => false;
    return { type: "ios", data: "revoked" };
  };
  await push.refresh();
  expect(sync).toHaveBeenCalledTimes(2);
  expect(sync).toHaveBeenLastCalledWith({ action: "unregister", deviceId });
  push.stop();
});

it("drains in-flight registration before logout", async () => {
  const { start, sync } = fixture();
  const push = start();
  let release!: () => void;
  sync.mockImplementationOnce(
    () =>
      new Promise<void>((done) => {
        release = done;
      }),
  );
  const registration = push.start();
  await vi.waitFor(() => expect(sync).toHaveBeenCalledOnce());
  const logout = push.unregister();
  expect(sync).toHaveBeenCalledOnce();
  release();
  await Promise.all([registration, logout]);
  expect(sync.mock.calls.map(([input]) => input.action)).toEqual(["register", "unregister"]);
});

it("refuses web enrollment in unsupported contexts", () => {
  expect(() =>
    createWebPush({
      projectId: "studio",
      sync: vi.fn(),
      onError: vi.fn(),
      getToken: vi.fn(),
    }),
  ).toThrow("secure browser");
});

it("refreshes FCM in visible pages and only stores an installation ID", async () => {
  const values = new Map<string, string>();
  const notification = { permission: "default" };
  const page = Object.assign(new EventTarget(), { visibilityState: "hidden" });
  vi.stubGlobal("document", page);
  vi.stubGlobal("window", {
    crypto,
    Notification: notification,
    isSecureContext: true,
    localStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
    },
  });
  try {
    const { sync } = fixture();
    const getToken = vi.fn(async () => "first-token");
    const enrollment = createWebPush({ projectId: "site", sync, onError: vi.fn(), getToken });
    await enrollment.start();
    expect(getToken).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
    notification.permission = "granted";
    await enrollment.refresh();
    const deviceId = await enrollment.getDeviceId();
    expect([...values]).toEqual([["hu.push.site", deviceId]]);
    expect(sync).toHaveBeenLastCalledWith({
      action: "register",
      deviceId,
      provider: "fcm",
      token: "first-token",
    });
    getToken.mockResolvedValue("rotated");
    page.dispatchEvent(new Event("visibilitychange"));
    page.visibilityState = "visible";
    page.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(2));
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(sync).toHaveBeenLastCalledWith({
      action: "register",
      deviceId,
      provider: "fcm",
      token: "rotated",
    });
    notification.permission = "denied";
    await enrollment.refresh();
    expect(sync).toHaveBeenLastCalledWith({ action: "unregister", deviceId });
    enrollment.stop();
    notification.permission = "granted";
    page.dispatchEvent(new Event("visibilitychange"));
    await enrollment.refresh();
    expect(getToken).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
  }
});
