# Android till builds and in-app updates

The Z92 app (`crm-pos-mobile`) asks this API which builds it still serves and
where to get the newest one. From build 7 on, the app downloads the APK itself,
checks its SHA-256 and opens Android's install screen. Builds 5 and 6 still open
the link in the browser.

## Endpoints (no auth)

- `GET /pos/app/android`

  ```json
  {
    "minVersionCode": 7,
    "latestVersionCode": 8,
    "latestVersionName": "1.3.0",
    "updateUrl": "https://downloads.example.com/salesos-pos-8.apk",
    "apkSha256": "3f…(64 lowercase hex)",
    "apkSizeBytes": 81234567,
    "downloadUrl": "https://pos-api.example.com/pos/app/android/download"
  }
  ```

  Every field is `null` when its variable is unset or malformed. `apkSha256`,
  `apkSizeBytes` and `downloadUrl` are `null` when there is no valid
  `updateUrl`.

- `GET /pos/app/android/download`: a 302 to `POS_ANDROID_UPDATE_URL`
  (https only), `Cache-Control: no-store`. It answers 404 when no https URL is
  set. Tills and the web download page should link here, so the APK host can
  change without a new build.

## Variables

| Variable | Meaning |
| --- | --- |
| `POS_ANDROID_MIN_VERSION_CODE` | Builds below this must update before selling. Unset: no minimum. |
| `POS_ANDROID_LATEST_VERSION_CODE` | The newest published build. Tills below it get an "update available" note. Never reported below the minimum. |
| `POS_ANDROID_LATEST_VERSION_NAME` | Its version name, e.g. `1.3.0`. Optional, shown in Settings → App updates. |
| `POS_ANDROID_UPDATE_URL` | Where that build's APK is hosted. https only. |
| `POS_ANDROID_UPDATE_SHA256` | SHA-256 of that APK, 64 hex characters. Required for in-app install: without it tills open the link in the browser. |
| `POS_ANDROID_UPDATE_SIZE_BYTES` | The APK's size in bytes. Optional, for the progress bar. |
| `POS_PUBLIC_API_URL` | This API's public https address, used to build `downloadUrl`. Optional: without it the forwarded protocol and host of the request are used. |

The checksum and size describe the APK at `POS_ANDROID_UPDATE_URL`, which must
be the build named by `POS_ANDROID_LATEST_VERSION_CODE`. Change all four
together. A till refuses an APK whose checksum does not match, and deletes it.

## How to publish a build

1. Build the APK (EAS, `production` profile) with the new `versionCode` in
   `crm-pos-mobile/app.config.ts`, and download it.
2. Take its SHA-256 and size:

   ```powershell
   (Get-FileHash .\salesos-pos.apk -Algorithm SHA256).Hash.ToLower()
   (Get-Item .\salesos-pos.apk).Length
   ```

   or `sha256sum salesos-pos.apk` and `stat -c %s salesos-pos.apk`.
3. Host the APK at a stable https address (the EAS artifact link works).
4. On the POS API service set, together:
   - `POS_ANDROID_LATEST_VERSION_CODE` to the new `versionCode`
   - `POS_ANDROID_LATEST_VERSION_NAME` to its version name (optional)
   - `POS_ANDROID_UPDATE_URL` to the APK's address
   - `POS_ANDROID_UPDATE_SHA256` to the hash from step 2
   - `POS_ANDROID_UPDATE_SIZE_BYTES` to the size from step 2
5. To force the update, also raise `POS_ANDROID_MIN_VERSION_CODE` to the new
   build. Tills below it show the required-update screen; it waits for the
   current sale to finish, tries one sync, then downloads and installs.
   Offline tills are never blocked.
6. Check `GET /pos/app/android` shows the new values, and that
   `GET /pos/app/android/download` redirects to the APK.

Each till needs Android's "Install unknown apps" switch for SalesOS POS once;
the app opens that screen the first time. Android always shows its own install
confirmation.
