import { createMobilePush } from "./dist/mobile.js";
import { deviceBindings } from "./bindings.js";
export function createNativePush(options) {
  return createMobilePush({ ...options, mode: "native" }, deviceBindings());
}
