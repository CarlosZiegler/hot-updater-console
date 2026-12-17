import type { Storage } from "./dist/enrollment.js";
import type { createMobilePush, ExpoOptions } from "./dist/mobile.js";
export type { Installation } from "./dist/mobile.js";
export type NativeOptions = Omit<Extract<ExpoOptions, { mode: "native" }>, "mode"> & {
  storage?: Storage;
};
export declare function createNativePush(
  options: NativeOptions,
): ReturnType<typeof createMobilePush>;
