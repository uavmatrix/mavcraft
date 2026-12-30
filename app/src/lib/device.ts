// What this device is, from what its web view says. Kept apart from
// platform.ts so the translations can ask before the app's state exists.

/**
 * Whether this is an iPhone or iPad. An iPad's web view calls itself a Mac, and
 * no Mac has a touch screen.
 */
export function iosDevice(ua: string, touchPoints: number): boolean {
  return /iPhone|iPad/i.test(ua) || (/Macintosh/i.test(ua) && touchPoints > 1);
}

/** True in the iPhone and iPad app. */
export const isIOS: boolean = typeof navigator !== "undefined" && iosDevice(navigator.userAgent, navigator.maxTouchPoints);

/** True in the Android, iPhone and iPad app (and a mobile browser previewing the UI). */
export const isMobile: boolean = isIOS || (typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent));

/**
 * Whether a button can open a folder of the app in a file manager. On a
 * computer it can, and an iPhone or iPad has the Files app. Android keeps the
 * app's folder away from every other app, so there is nothing to open there.
 */
export const canShowFolder = (ua: string, touchPoints: number): boolean => iosDevice(ua, touchPoints) || !/Android/i.test(ua);

/** Whether this device can show a folder of the app. */
export const showsFolders: boolean = typeof navigator === "undefined" || canShowFolder(navigator.userAgent, navigator.maxTouchPoints);
