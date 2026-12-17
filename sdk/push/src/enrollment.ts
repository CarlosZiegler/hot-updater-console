export type Provider = "expo" | "apns" | "fcm";
export type Installation =
  | { deviceId: string; action: "register"; provider: Provider; token: string }
  | { deviceId: string; action: "unregister" };
export type Storage = {
  read: (key: string) => Promise<string | null>;
  write: (key: string, id: string) => Promise<void>;
};
export type Subscription = { remove(): void };
export type EnrollmentOptions = {
  /** Stable public project slug or ID. Use a distinct value for each environment. */
  projectId: string;
  /** Called through your application's authenticated API. Never put a server key here. */
  sync: (input: Installation) => Promise<void>;
  onError: (error: unknown) => void;
};
export type Bindings<T> = Storage & {
  uuid: () => string;
  canNotify: () => Promise<boolean>;
  listen?: (callback: (token: T) => void) => Subscription;
  foreground: (callback: () => void) => Subscription;
};

export function createEnrollment<T>(
  options: EnrollmentOptions,
  bindings: Bindings<T>,
  resolve: (token?: T) => Promise<{ provider: Provider; token: string }>,
) {
  if (typeof options.projectId !== "string" || !/^[a-zA-Z0-9._-]{1,100}$/.test(options.projectId))
    throw new Error("Invalid push project");
  const key = "hu.push." + options.projectId;
  let running = false;
  let epoch = 0;
  let subscriptions: Subscription[] = [];
  let pending: Promise<void> = Promise.resolve();
  let previous: { provider: Provider; token: string } | undefined;

  function enqueue(fn: () => Promise<void>) {
    const result = pending.then(fn);
    pending = result.catch(() => {});
    return result;
  }

  async function unregister(current: () => boolean = () => true) {
    previous = undefined;
    const id = await bindings.read(key);
    if (id && current()) await options.sync({ action: "unregister", deviceId: id });
  }

  function refresh(token?: T) {
    const generation = epoch;
    const current = () => running && generation === epoch;
    return enqueue(async () => {
      if (!current()) return;
      const allowed = await bindings.canNotify();
      if (!current()) return;
      if (!allowed) return unregister(current);
      const next = await resolve(token);
      if (!current()) return;
      if (typeof next.token !== "string" || !next.token.trim())
        throw new Error("Missing push token");
      if (previous?.provider === next.provider && previous.token === next.token) return;
      let id = await bindings.read(key);
      if (!current()) return;
      if (!id) {
        id = "hu_" + bindings.uuid();
        await bindings.write(key, id);
      }
      // A token request can outlive a permission dialog or a session.
      if (!current()) return;
      const stillAllowed = await bindings.canNotify();
      if (!current()) return;
      if (!stillAllowed) return unregister(current);
      await options.sync({ action: "register", deviceId: id, ...next });
      if (current()) previous = next;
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
        const update = (token?: T) => {
          if (generation === epoch) void refresh(token).catch(options.onError);
        };
        try {
          if (bindings.listen) subscriptions.push(bindings.listen(update));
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
