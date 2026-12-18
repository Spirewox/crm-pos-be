import { NotFoundException } from '@nestjs/common';
/**
 * Which builds of the Android POS app (crm-pos-mobile) this API still serves.
 *
 * Tills are installed apps, not web pages, so an old build keeps running after
 * the API changes. The app reads this on start and blocks selling when its
 * versionCode is below `minVersionCode`. From build 7 on it downloads the APK
 * from `downloadUrl` itself, checks it against `apkSha256` and opens Android's
 * installer; without a checksum it opens the link in the browser instead.
 *
 *   POS_ANDROID_MIN_VERSION_CODE      builds below this must update (unset: no minimum)
 *   POS_ANDROID_LATEST_VERSION_CODE   newest published build, for an "update available" note
 *   POS_ANDROID_LATEST_VERSION_NAME   its version name, e.g. 1.2.0 (optional, shown in Settings)
 *   POS_ANDROID_UPDATE_URL            where the APK of that build is hosted (https only)
 *   POS_ANDROID_UPDATE_SHA256         SHA-256 of that APK, hex (needed for in-app install)
 *   POS_ANDROID_UPDATE_SIZE_BYTES     its size in bytes (optional, for progress)
 *   POS_PUBLIC_API_URL                this API's public https address (optional; else taken from the request)
 *
 * `downloadUrl` is GET /pos/app/android/download on this API, a redirect to
 * POS_ANDROID_UPDATE_URL, so the till and the web download page share one
 * address and the APK host can move without a new build.
 */
export type AndroidAppVersion = {
  minVersionCode: number | null;
  latestVersionCode: number | null;
  latestVersionName: string | null;
  updateUrl: string | null;
  apkSha256: string | null;
  apkSizeBytes: number | null;
  downloadUrl: string | null;
};

export const ANDROID_DOWNLOAD_PATH = '/pos/app/android/download';

const positiveInt = (value: string | undefined) => {
  const n = Number(value?.trim());
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};

const httpsUrl = (value: string | undefined) => {
  try {
    const url = new URL(value?.trim() ?? '');
    return url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
};

const sha256 = (value: string | undefined) => {
  const hex = value?.trim().toLowerCase() ?? '';
  return /^[0-9a-f]{64}$/.test(hex) ? hex : null;
};

const versionName = (value: string | undefined) => {
  const name = value?.trim() ?? '';
  return name && name.length <= 40 ? name : null;
};

/** The APK's real address, or null when unset or not https. */
export function androidUpdateUrl(env: NodeJS.ProcessEnv = process.env) {
  return httpsUrl(env.POS_ANDROID_UPDATE_URL);
}

type RequestLike = {
  headers: Record<string, string | string[] | undefined>;
  protocol?: string;
};

const firstHeader = (value: string | string[] | undefined) =>
  (Array.isArray(value) ? value[0] : value)?.split(',')[0]?.trim() || undefined;

/**
 * This API's public origin: POS_PUBLIC_API_URL when set, else the request's
 * forwarded (or own) protocol and host.
 */
export function publicApiOrigin(
  req: RequestLike | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const configured = env.POS_PUBLIC_API_URL?.trim();
  if (configured) {
    try {
      const url = new URL(configured);
      return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
    } catch {
      return null;
    }
  }
  if (!req) return null;
  const host =
    firstHeader(req.headers['x-forwarded-host']) ??
    firstHeader(req.headers.host);
  if (!host) return null;
  const proto =
    firstHeader(req.headers['x-forwarded-proto']) ?? req.protocol ?? 'https';
  return `${proto}://${host}`;
}

export function androidAppVersion(
  env: NodeJS.ProcessEnv = process.env,
  apiOrigin: string | null = null,
): AndroidAppVersion {
  const minVersionCode = positiveInt(env.POS_ANDROID_MIN_VERSION_CODE);
  const latest = positiveInt(env.POS_ANDROID_LATEST_VERSION_CODE);
  const updateUrl = androidUpdateUrl(env);
  return {
    minVersionCode,
    // A "latest" below the minimum would tell an up-to-date till it is current when it is not.
    latestVersionCode:
      latest != null && minVersionCode != null
        ? Math.max(latest, minVersionCode)
        : latest,
    latestVersionName: versionName(env.POS_ANDROID_LATEST_VERSION_NAME),
    updateUrl,
    apkSha256: updateUrl ? sha256(env.POS_ANDROID_UPDATE_SHA256) : null,
    apkSizeBytes: updateUrl
      ? positiveInt(env.POS_ANDROID_UPDATE_SIZE_BYTES)
      : null,
    downloadUrl:
      updateUrl && apiOrigin ? `${apiOrigin}${ANDROID_DOWNLOAD_PATH}` : null,
  };
}

/**
 * GET /pos/app/android/download: a 302 to the APK's real address. Throws
 * NotFoundException when POS_ANDROID_UPDATE_URL is unset or not https.
 */
export function androidDownloadRedirect(env: NodeJS.ProcessEnv = process.env) {
  const url = androidUpdateUrl(env);
  if (!url) throw new NotFoundException('No Android build is published');
  return { url, statusCode: 302 };
}
