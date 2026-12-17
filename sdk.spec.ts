import { it, expect, vi } from "vitest";
import { createMobilePush, type Installation, type MobileBindings } from "./sdk/push/src/mobile";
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
