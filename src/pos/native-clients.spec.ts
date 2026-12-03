import { androidAppVersion } from './app-version';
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
  it('is all null when unconfigured', () => {
    expect(androidAppVersion({})).toEqual({
      minVersionCode: null,
      latestVersionCode: null,
      updateUrl: null,
    });
  });

  it('reads version codes and an https update link', () => {
    expect(
      androidAppVersion({
        POS_ANDROID_MIN_VERSION_CODE: '7',
        POS_ANDROID_LATEST_VERSION_CODE: '9',
        POS_ANDROID_UPDATE_URL: 'https://downloads.example.com/salesos-pos.apk',
      }),
    ).toEqual({
      minVersionCode: 7,
      latestVersionCode: 9,
      updateUrl: 'https://downloads.example.com/salesos-pos.apk',
    });
  });

  it('ignores junk and never reports a latest below the minimum', () => {
    expect(
      androidAppVersion({
        POS_ANDROID_MIN_VERSION_CODE: '12',
        POS_ANDROID_LATEST_VERSION_CODE: '3',
        POS_ANDROID_UPDATE_URL: 'http://insecure.example.com/app.apk',
      }),
    ).toEqual({ minVersionCode: 12, latestVersionCode: 12, updateUrl: null });
    expect(
      androidAppVersion({
        POS_ANDROID_MIN_VERSION_CODE: 'x',
        POS_ANDROID_LATEST_VERSION_CODE: '-1',
      }).minVersionCode,
    ).toBeNull();
  });
});
