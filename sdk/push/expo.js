import * as Notifications from "expo-notifications";
import * as SecureStore from "expo-secure-store";
import { randomUUID } from "expo-crypto";
import { AppState } from "react-native";
import { createMobilePush } from "./dist/mobile.js";

export function createExpoPush(options) {
  return createMobilePush(options, {
    read: (key) => SecureStore.getItemAsync(key),
    write: (key, id) =>
      SecureStore.setItemAsync(key, id, {
        keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      }),
    uuid: randomUUID,
    canNotify: async () => {
      const status = await Notifications.getPermissionsAsync();
      return (
        status.granted || status.ios?.status === Notifications.IosAuthorizationStatus.PROVISIONAL
      );
    },
    nativeToken: () => Notifications.getDevicePushTokenAsync(),
    expoToken: async (projectId, devicePushToken) =>
      (await Notifications.getExpoPushTokenAsync({ projectId, devicePushToken })).data,
    listen: (listener) => Notifications.addPushTokenListener(listener),
    foreground: (listener) =>
      AppState.addEventListener("change", (state) => {
        if (state === "active") listener();
      }),
  });
}
