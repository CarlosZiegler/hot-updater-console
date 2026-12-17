import { createEnrollment, type Bindings, type EnrollmentOptions } from "./enrollment.js";

export type { Installation } from "./enrollment.js";
export type ReactNativeBindings = Bindings<string> & {
  /** Match the token source, including FCM on iOS if the app uses Firebase messaging there. */
  provider: "apns" | "fcm";
  getToken: () => Promise<string>;
};

export function createReactNativePush(options: EnrollmentOptions, native: ReactNativeBindings) {
  const { provider } = native;
  if (provider !== "apns" && provider !== "fcm") throw new Error("Invalid native provider");
  return createEnrollment(options, native, async (value) => ({
    provider,
    token: value ?? (await native.getToken()),
  }));
}
