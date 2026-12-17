import * as Notifications from "expo-notifications";
import { createMobilePush } from "./dist/mobile.js";
import { deviceBindings } from "./bindings.js";
export function createExpoPush(options) {
  return createMobilePush(options, {
    ...deviceBindings(),
    expoToken: async (projectId, devicePushToken) =>
      (await Notifications.getExpoPushTokenAsync({ projectId, devicePushToken })).data,
  });
}
