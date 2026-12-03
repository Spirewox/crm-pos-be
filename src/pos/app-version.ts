/**
 * Which builds of the Android POS app (crm-pos-mobile) this API still serves.
 *
 * Tills are installed apps, not web pages, so an old build keeps running after
 * the API changes. The app reads this on start and blocks selling when its
 * versionCode is below `minVersionCode`, pointing the till at `updateUrl`.
 *
 *   POS_ANDROID_MIN_VERSION_CODE     builds below this must update (unset: no minimum)
 *   POS_ANDROID_LATEST_VERSION_CODE  newest published build, for an "update available" note
 *   POS_ANDROID_UPDATE_URL           where to get it (https only)
 */
export type AndroidAppVersion = {
  minVersionCode: number | null;
  latestVersionCode: number | null;
  updateUrl: string | null;
};

const versionCode = (value: string | undefined) => {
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

export function androidAppVersion(
  env: NodeJS.ProcessEnv = process.env,
): AndroidAppVersion {
  const minVersionCode = versionCode(env.POS_ANDROID_MIN_VERSION_CODE);
  const latest = versionCode(env.POS_ANDROID_LATEST_VERSION_CODE);
  return {
    minVersionCode,
    // A "latest" below the minimum would tell an up-to-date till it is current when it is not.
    latestVersionCode:
      latest != null && minVersionCode != null
        ? Math.max(latest, minVersionCode)
        : latest,
    updateUrl: httpsUrl(env.POS_ANDROID_UPDATE_URL),
  };
}
