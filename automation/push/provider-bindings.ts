// A credential can serve multiple explicitly enrolled projects. The application
// cannot choose a credential, APNs topic, environment or Firebase destination.
export type ProviderBindings = {
  NATIVE_PUSH_PROJECTS?: string;
  [name: `PUSH_APNS_${string}`]: string | undefined;
  [name: `PUSH_FCM_${string}`]: string | undefined;
};

export function projectCredentials(env: ProviderBindings, appId: string, provider: "apns" | "fcm") {
  const raw = env.NATIVE_PUSH_PROJECTS;
  if (!raw) return undefined;
  try {
    const route = JSON.parse(raw)?.[appId]?.[provider];
    if (!route || route.credential === undefined) return raw;
    const alias = route.credential;
    if (typeof alias !== "string" || !/^[A-Z][A-Z0-9_]{0,47}$/.test(alias)) return "invalid";
    const source = provider === "apns" ? env[`PUSH_APNS_${alias}`] : env[`PUSH_FCM_${alias}`];
    if (!source) return "invalid";
    const credential = JSON.parse(source);
    if (!Object.hasOwn(credential.targets, appId)) return "invalid";
    const destination = credential.targets[appId];
    if (typeof destination !== "string" || !destination) return "invalid";
    const { privateKey, teamId, keyId, sandbox, clientEmail } = credential;
    const selected =
      provider === "apns"
        ? { privateKey, teamId, keyId, sandbox, bundleId: destination }
        : { privateKey, clientEmail, projectId: destination };
    return JSON.stringify({ [appId]: { [provider]: selected } });
  } catch {
    return "invalid";
  }
}
