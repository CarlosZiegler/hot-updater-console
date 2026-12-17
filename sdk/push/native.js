import { createMobilePush } from "./dist/mobile.js";
import { deviceBindings } from "./bindings.js";
export function createNativePush({ storage, ...options }) {
  const bindings = deviceBindings();
  if (storage) {
    bindings.read = (key) => storage.read(key);
    bindings.write = (key, id) => storage.write(key, id);
  }
  return createMobilePush({ ...options, mode: "native" }, bindings);
}
