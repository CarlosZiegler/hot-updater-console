import { createEnrollment, type Bindings, type EnrollmentOptions } from "./enrollment.js";

export type { Installation, Provider } from "./enrollment.js";
type NativeToken = { type: string; data: unknown };
export type ExpoOptions = EnrollmentOptions &
  ({ mode: "native" } | { mode: "expo"; easProjectId: string });

export type MobileBindings = Required<Bindings<NativeToken>> & {
  nativeToken: () => Promise<NativeToken>;
  expoToken?: (projectId: string, token: NativeToken) => Promise<string>;
};

export function createMobilePush(options: ExpoOptions, bindings: MobileBindings) {
  return createEnrollment(options, bindings, async (token) => {
    const current = token ?? (await bindings.nativeToken());
    if (
      (current.type !== "ios" && current.type !== "android") ||
      typeof current.data !== "string" ||
      !current.data
    )
      throw new Error("Expected an iOS or Android push token");
    if (options.mode === "expo") {
      if (!bindings.expoToken) throw new Error("Missing Expo token adapter");
      return { provider: "expo", token: await bindings.expoToken(options.easProjectId, current) };
    }
    return { provider: current.type === "ios" ? "apns" : "fcm", token: current.data };
  });
}
