export type Provider = "expo" | "apns" | "fcm";
export type Installation =
  | { deviceId: string; action: "register"; provider: Provider; token: string }
  | { deviceId: string; action: "unregister" };
type NativeToken = { type: string; data: unknown };
type Subscription = { remove(): void };
export type ExpoOptions = {
  /** Stable public project slug or ID. Use a distinct value for each environment. */
  projectId: string;
  /** Called through your application's authenticated API. Never put a server key here. */
  sync: (input: Installation) => Promise<void>;
  onError: (error: unknown) => void;
} & ({ mode: "native" } | { mode: "expo"; easProjectId: string });

export type MobileBindings = {
  read: (key: string) => Promise<string | null>;
  write: (key: string, id: string) => Promise<void>;
  uuid: () => string;
  canNotify: () => Promise<boolean>;
  nativeToken: () => Promise<NativeToken>;
  expoToken?: (projectId: string, token: NativeToken) => Promise<string>;
  listen: (callback: (token: NativeToken) => void) => Subscription;
  foreground: (callback: () => void) => Subscription;
};
export function createMobilePush(options: ExpoOptions, bindings: MobileBindings) {
  if (!/^[a-zA-Z0-9._-]{1,100}$/.test(options.projectId)) throw new Error("Invalid push project");
  const key = "hu.push." + options.projectId;
  let running = false;
  let epoch = 0;
  let subscriptions: Subscription[] = [];
  let pending: Promise<void> = Promise.resolve();
  let previous: string | undefined;
  function enqueue(fn: () => Promise<void>) {
    const result = pending.then(fn);
    pending = result.catch(() => {});
    return result;
  }
  async function unregister() {
    previous = undefined;
    const id = await bindings.read(key);
    if (id) await options.sync({ action: "unregister", deviceId: id });
  }
  function refresh(token?: NativeToken) {
    const generation = epoch;
    return enqueue(async () => {
      if (!running || generation !== epoch) return;
      if (!(await bindings.canNotify())) {
        await unregister();
        return;
      }
      const current = token ?? (await bindings.nativeToken());
      if (
        (current.type !== "ios" && current.type !== "android") ||
        typeof current.data !== "string" ||
        !current.data
      )
        throw new Error("Expected an iOS or Android push token");
      const provider = options.mode === "expo" ? "expo" : current.type === "ios" ? "apns" : "fcm";
      if (options.mode === "expo" && !bindings.expoToken)
        throw new Error("Missing Expo token adapter");
      const value =
        options.mode === "expo"
          ? await bindings.expoToken!(options.easProjectId, current)
          : current.data;
      if (!running || generation !== epoch || previous === value) return;
      let id = await bindings.read(key);
      if (!id) {
        id = "hu_" + bindings.uuid();
        await bindings.write(key, id);
      }
      if (!running || generation !== epoch) return;
      await options.sync({ action: "register", deviceId: id, provider, token: value });
      if (generation === epoch) previous = value;
    });
  }
  function stop() {
    running = false;
    epoch++;
    previous = undefined;
    for (const sub of subscriptions) sub.remove();
    subscriptions = [];
  }
  return {
    start() {
      if (!running) {
        running = true;
        const generation = ++epoch;
        const update = (token?: NativeToken) => {
          if (generation === epoch) void refresh(token).catch(options.onError);
        };
        try {
          subscriptions.push(bindings.listen(update));
          subscriptions.push(bindings.foreground(() => update()));
        } catch (error) {
          stop();
          throw error;
        }
      }
      return refresh();
    },
    refresh: () => refresh(),
    stop,
    unregister() {
      stop();
      return enqueue(unregister);
    },
    getDeviceId: () => bindings.read(key),
  };
}
