import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

function loadSidecarCore() {
  const src = readFileSync(resolve(process.cwd(), 'src/lib/vendor/sidecar/composer-core.js'), 'utf8');
  const win: Record<string, unknown> = {
    SidecarI18n: { t: (k: string) => k, tn: (_n: number, s: string) => s },
    location: { protocol: 'https:', hostname: 'zap.cooking' },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {}
  };
  const ctx = vm.createContext({
    I18N: { t: (k: string) => k },
    window: win,
    self: win,
    globalThis: win,
    URL,
    URLSearchParams,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    document: {
      documentElement: { dataset: {}, style: {} },
      createElement: () => ({ style: {} }),
      addEventListener() {},
      removeEventListener() {}
    }
  });
  vm.runInContext(src, ctx);
  return win.SidecarCore as {
    cleanTrackedUrl: (raw: string) => string | null;
  };
}

describe('SidecarCore tracking-parameter stripping (dmnyc/sidecar#844)', () => {
  const core = loadSidecarCore();

  it('strips YouTube ?is= share-tracking parameter alongside ?si=', () => {
    expect(core.cleanTrackedUrl('https://youtu.be/myzwHDf3NhY?is=OtazFbXqgHhK-62q')).toBe(
      'https://youtu.be/myzwHDf3NhY'
    );
    expect(
      core.cleanTrackedUrl('https://www.youtube.com/watch?v=myzwHDf3NhY&is=OtazFbXqgHhK-62q&t=12')
    ).toBe('https://www.youtube.com/watch?v=myzwHDf3NhY&t=12');
    expect(core.cleanTrackedUrl('https://youtu.be/dQw4w9WgXcQ?si=xyz&t=43')).toBe(
      'https://youtu.be/dQw4w9WgXcQ?t=43'
    );
  });

  it('leaves is= untouched on non-YouTube hosts such as Discord CDN', () => {
    expect(
      core.cleanTrackedUrl('https://cdn.discordapp.com/attachments/1/2/a.png?ex=1&is=2&hm=3')
    ).toBeNull();
  });
});
