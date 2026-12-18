import { NotFoundException } from '@nestjs/common';
import {
  androidAppVersion,
  androidDownloadRedirect,
  publicApiOrigin,
} from './app-version';
import { DEFAULT_APP_ORIGINS, isAllowedLiveOrigin } from './live-gateway';

describe('live socket origins', () => {
  const browser = new Set([
    'https://pos.example.com',
    'https://crm.example.com',
  ]);
  const app = new Set([DEFAULT_APP_ORIGINS]);

  it('admits the configured browser origins', () => {
    expect(isAllowedLiveOrigin('https://pos.example.com', browser, app)).toBe(
      true,
    );
    expect(isAllowedLiveOrigin('https://crm.example.com', browser, app)).toBe(
      true,
    );
  });

  it('admits the Android app origin and clients that send no origin', () => {
    expect(isAllowedLiveOrigin('salesos-pos://app', browser, app)).toBe(true);
    expect(isAllowedLiveOrigin(undefined, browser, app)).toBe(true);
    expect(isAllowedLiveOrigin('', browser, app)).toBe(true);
  });

  it('refuses any other web page, including look-alikes and the null origin', () => {
    for (const origin of [
      'https://evil.example',
      'https://pos.example.com.evil.example',
      'http://pos.example.com',
      'null',
      'salesos-pos://evil',
    ])
      expect(isAllowedLiveOrigin(origin, browser, app)).toBe(false);
  });

  it('can turn the app origin off', () => {
    expect(isAllowedLiveOrigin('salesos-pos://app', browser, new Set())).toBe(
      false,
    );
  });
});

describe('androidAppVersion', () => {
  const sha = 'AB'.repeat(32);

  it('is all null when unconfigured', () => {
    expect(androidAppVersion({}, 'https://api.example.com')).toEqual({
      minVersionCode: null,
      latestVersionCode: null,
      latestVersionName: null,
      updateUrl: null,
      apkSha256: null,
      apkSizeBytes: null,
      downloadUrl: null,
    });
  });

  it('reads version codes, the https link, checksum, size and name', () => {
    expect(
      androidAppVersion(
        {
          POS_ANDROID_MIN_VERSION_CODE: '7',
          POS_ANDROID_LATEST_VERSION_CODE: '9',
          POS_ANDROID_LATEST_VERSION_NAME: ' 1.3.0 ',
          POS_ANDROID_UPDATE_URL:
            'https://downloads.example.com/salesos-pos.apk',
          POS_ANDROID_UPDATE_SHA256: ` ${sha} `,
          POS_ANDROID_UPDATE_SIZE_BYTES: '81234567',
        },
        'https://api.example.com',
      ),
    ).toEqual({
      minVersionCode: 7,
      latestVersionCode: 9,
      latestVersionName: '1.3.0',
      updateUrl: 'https://downloads.example.com/salesos-pos.apk',
      apkSha256: 'ab'.repeat(32),
      apkSizeBytes: 81234567,
      downloadUrl: 'https://api.example.com/pos/app/android/download',
    });
  });

  it('ignores junk and never reports a latest below the minimum', () => {
    expect(
      androidAppVersion(
        {
          POS_ANDROID_MIN_VERSION_CODE: '12',
          POS_ANDROID_LATEST_VERSION_CODE: '3',
          POS_ANDROID_UPDATE_URL: 'http://insecure.example.com/app.apk',
          POS_ANDROID_UPDATE_SHA256: sha,
          POS_ANDROID_UPDATE_SIZE_BYTES: '100',
        },
        'https://api.example.com',
      ),
    ).toMatchObject({
      minVersionCode: 12,
      latestVersionCode: 12,
      updateUrl: null,
      // No published APK: no checksum, size or download address either.
      apkSha256: null,
      apkSizeBytes: null,
      downloadUrl: null,
    });
    expect(
      androidAppVersion({
        POS_ANDROID_MIN_VERSION_CODE: 'x',
        POS_ANDROID_LATEST_VERSION_CODE: '-1',
      }).minVersionCode,
    ).toBeNull();
  });

  it('drops a malformed checksum or size, which sends tills to the browser', () => {
    const v = androidAppVersion(
      {
        POS_ANDROID_UPDATE_URL: 'https://downloads.example.com/a.apk',
        POS_ANDROID_UPDATE_SHA256: 'abc123',
        POS_ANDROID_UPDATE_SIZE_BYTES: '12.5',
      },
      'https://api.example.com',
    );
    expect(v.apkSha256).toBeNull();
    expect(v.apkSizeBytes).toBeNull();
    expect(v.downloadUrl).toBe(
      'https://api.example.com/pos/app/android/download',
    );
  });
});

describe('publicApiOrigin', () => {
  it('prefers POS_PUBLIC_API_URL, without a trailing slash', () => {
    expect(
      publicApiOrigin(
        { headers: { host: 'internal:3478' } },
        { POS_PUBLIC_API_URL: 'https://pos-api.example.com/' },
      ),
    ).toBe('https://pos-api.example.com');
  });

  it('uses the forwarded protocol and host behind a proxy', () => {
    expect(
      publicApiOrigin(
        {
          headers: {
            host: 'internal:3478',
            'x-forwarded-host': 'pos-api.example.com',
            'x-forwarded-proto': 'https, http',
          },
          protocol: 'http',
        },
        {},
      ),
    ).toBe('https://pos-api.example.com');
  });

  it("falls back to the request's own protocol and host", () => {
    expect(
      publicApiOrigin(
        { headers: { host: 'localhost:3478' }, protocol: 'http' },
        {},
      ),
    ).toBe('http://localhost:3478');
    expect(publicApiOrigin(undefined, {})).toBeNull();
  });
});

describe('androidDownloadRedirect', () => {
  it('redirects 302 to the published https APK', () => {
    expect(
      androidDownloadRedirect({
        POS_ANDROID_UPDATE_URL: 'https://downloads.example.com/salesos-pos.apk',
      }),
    ).toEqual({
      url: 'https://downloads.example.com/salesos-pos.apk',
      statusCode: 302,
    });
  });

  it('answers 404 when no URL is set, or it is not https', () => {
    expect(() => androidDownloadRedirect({})).toThrow(NotFoundException);
    expect(() =>
      androidDownloadRedirect({
        POS_ANDROID_UPDATE_URL: 'http://downloads.example.com/a.apk',
      }),
    ).toThrow(NotFoundException);
  });
});
