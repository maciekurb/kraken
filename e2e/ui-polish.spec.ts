import { expect, test } from '@playwright/test';

test.use({ viewport: { width: 390, height: 844 } });

test('UI/UX polish: Settings sheet portal & scroll lock, Candlelight Dark Mode, QR modal, confirm dialog, zero horizontal overflow', async ({
  page,
}) => {
  await page.goto('/?transport=local');

  // 1. Verify zero horizontal overflow on 390px mobile screen and app version display
  const homeOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth
  );
  expect(homeOverflow).toBe(false);
  const homeVersion = page.getByTestId('home-app-version');
  await expect(homeVersion).toBeVisible();
  await expect(homeVersion).toHaveText(/^v\d+\.\d+\.\d+ \((?:[0-9a-f]{7,}|dev)\)$/);

  // 2. Open Settings bottom sheet -> verify portaled directly to document.body + body scroll locked
  await page.getByTestId('open-settings-btn').click();
  const sheet = page.getByTestId('settings-sheet');
  await expect(sheet).toBeVisible();
  await expect(page.getByTestId('settings-app-version')).toContainText(/^.*v\d+\.\d+\.\d+ \(.+\)$/);

  const portalCheck = await sheet.evaluate((el) => {
    const parentIsBody = el.parentElement === document.body;
    const bodyOverflow = document.body.style.overflow;
    let trappedByAncestor = false;
    let cur = el.parentElement;
    while (cur && cur !== document.body) {
      const s = getComputedStyle(cur);
      if (s.transform !== 'none' || s.filter !== 'none' || s.perspective !== 'none') {
        trappedByAncestor = true;
      }
      cur = cur.parentElement;
    }
    return { parentIsBody, bodyOverflow, trappedByAncestor };
  });
  expect(portalCheck.parentIsBody).toBe(true);
  expect(portalCheck.bodyOverflow).toBe('hidden');
  expect(portalCheck.trappedByAncestor).toBe(false);

  // 3. Toggle Candlelight Dark Mode -> verify dataset, theme-color meta, and reload persistence
  await page.getByTestId('theme-dark-btn').click();
  const darkState = await page.evaluate(() => ({
    theme: document.documentElement.dataset.theme,
    metaColor: document.querySelector('meta[name="theme-color"]')?.getAttribute('content'),
  }));
  expect(darkState.theme).toBe('dark');
  expect(darkState.metaColor).toBe('#110a06');

  // Open Debug Logs from Settings sheet -> verify it portals to document.body and unlocks body scroll on close
  await page.getByTestId('open-logs-btn').click();
  const logsModal = page.getByTestId('debug-log-modal');
  await expect(logsModal).toBeVisible();
  await expect(page.getByTestId('debug-app-version')).toContainText(/v\d+\.\d+\.\d+ \((?:[0-9a-f]{7,}|dev)\)/);
  expect(await logsModal.evaluate((el) => el.parentElement === document.body)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(logsModal).toHaveCount(0);
  expect(await page.evaluate(() => document.body.style.overflow)).toBe('');

  // Reload and confirm Dark Mode persists
  await page.reload();
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');

  // Switch back to Parchment Light Mode
  await page.getByTestId('open-settings-btn').click();
  await page.getByTestId('theme-light-btn').click();
  await page.keyboard.press('Escape');
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('light');

  // 4. Host a room -> test fullscreen QR modal & Leave confirmation dialog
  await page.getByTestId('player-name-input').fill('Kapitan');
  await page.getByTestId('create-room-btn').click();
  await expect(page.getByTestId('lobby-room-code')).toBeVisible();

  await page.getByTestId('lobby-qr-enlarge-btn').click();
  const qrModal = page.getByTestId('lobby-qr-modal');
  await expect(qrModal).toBeVisible();
  expect(await qrModal.evaluate((el) => el.parentElement === document.body)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(qrModal).toHaveCount(0);

  // Leave Room -> custom confirmation dialog (cancel stays in lobby, confirm leaves)
  await page.getByTestId('leave-room-btn').click();
  const confirmDialog = page.getByTestId('confirm-leave-lobby');
  await expect(confirmDialog).toBeVisible();
  await page.getByTestId('confirm-leave-lobby-cancel').click();
  await expect(page.getByTestId('lobby-room-code')).toBeVisible();

  await page.getByTestId('leave-room-btn').click();
  await page.getByTestId('confirm-leave-lobby-confirm').click();
  await expect(page.getByTestId('create-room-btn')).toBeVisible();
});

test('Keep Screen Awake toggles ON/OFF without immediately reverting and re-acquires on visibility restore', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const state = {
      requestCount: 0,
      releaseCount: 0,
      currentSentinel: null as {
        released: boolean;
        release: () => Promise<void>;
        triggerRelease: () => void;
      } | null,
    };
    (window as unknown as Record<string, unknown>).__wakeLockMock = state;

    Object.defineProperty(navigator, 'wakeLock', {
      configurable: true,
      value: {
        async request() {
          state.requestCount += 1;
          const listeners = new Set<() => void>();
          const sentinel = {
            released: false,
            addEventListener(type: string, cb: () => void) {
              if (type === 'release') listeners.add(cb);
            },
            removeEventListener(type: string, cb: () => void) {
              if (type === 'release') listeners.delete(cb);
            },
            triggerRelease() {
              if (this.released) return;
              this.released = true;
              for (const cb of [...listeners]) cb();
            },
            async release() {
              if (this.released) return;
              state.releaseCount += 1;
              this.triggerRelease();
            },
          };
          state.currentSentinel = sentinel;
          return sentinel;
        },
      },
    });
  });

  await page.goto('/?transport=local');
  await page.getByTestId('open-settings-btn').click();
  const wakeLockBtn = page.getByTestId('settings-wakelock-btn');
  const wakeLockState = page.getByTestId('settings-wakelock-state');

  await expect(wakeLockBtn).toBeEnabled();
  await expect(wakeLockBtn).toHaveAttribute('role', 'switch');
  await expect(wakeLockBtn).toHaveAttribute('aria-checked', 'false');
  await expect(wakeLockState).toHaveText('OFF');
  await expect(wakeLockState).toBeVisible();

  // Verify the toggle control stays fully inside the mobile viewport (no clipping on iPhone 15 Pro width)
  const toggleInBounds = await wakeLockBtn.evaluate((btn) => {
    const rect = btn.getBoundingClientRect();
    const track = btn.querySelector('.toggle-switch')?.getBoundingClientRect();
    return Boolean(track && track.width >= 44 && track.right <= rect.right && track.right <= window.innerWidth);
  });
  expect(toggleInBounds).toBe(true);

  // Toggle ON -> must stay ON and not immediately release
  await wakeLockBtn.click();
  await expect(wakeLockBtn).toHaveAttribute('aria-checked', 'true');
  await expect(wakeLockState).toHaveText('ON');

  const afterEnable = await page.evaluate(() => {
    const s = (window as unknown as Record<string, { requestCount: number; releaseCount: number; currentSentinel: { released: boolean } | null }>).__wakeLockMock;
    return {
      requestCount: s.requestCount,
      releaseCount: s.releaseCount,
      released: s.currentSentinel?.released ?? true,
    };
  });
  expect(afterEnable).toEqual({ requestCount: 1, releaseCount: 0, released: false });

  // Simulate tab hidden (OS releases wake lock) -> tab visible again (should re-acquire)
  await page.evaluate(() => {
    const s = (window as unknown as Record<string, { currentSentinel: { triggerRelease: () => void } | null }>).__wakeLockMock;
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    s.currentSentinel?.triggerRelease();
    document.dispatchEvent(new Event('visibilitychange'));

    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
  });

  await expect(wakeLockBtn).toHaveAttribute('aria-checked', 'true');
  await expect(wakeLockState).toHaveText('ON');
  await expect
    .poll(() =>
      page.evaluate(() => {
        const s = (window as unknown as Record<string, { requestCount: number; currentSentinel: { released: boolean } | null }>).__wakeLockMock;
        return { requestCount: s.requestCount, released: s.currentSentinel?.released ?? true };
      })
    )
    .toEqual({ requestCount: 2, released: false });

  // Toggle OFF -> releases wake lock and displays OFF
  await wakeLockBtn.click();
  await expect(wakeLockBtn).toHaveAttribute('aria-checked', 'false');
  await expect(wakeLockState).toHaveText('OFF');

  const afterDisable = await page.evaluate(() => {
    const s = (window as unknown as Record<string, { releaseCount: number; currentSentinel: { released: boolean } | null }>).__wakeLockMock;
    return {
      releaseCount: s.releaseCount,
      released: s.currentSentinel?.released ?? false,
    };
  });
  expect(afterDisable).toEqual({ releaseCount: 1, released: true });
});

test('Blocks UI controls while awaiting delayed responses and logs response times', async ({
  context,
}) => {
  const hostPage = await context.newPage();
  await hostPage.goto('/?transport=local');
  await hostPage.getByTestId('lang-en-btn').click();
  await hostPage.getByTestId('player-name-input').fill('Alicja');
  await hostPage.getByTestId('create-room-btn').click();
  const roomCode = (await hostPage.getByTestId('lobby-room-code').textContent())?.trim() ?? '';
  expect(roomCode).toHaveLength(4);

  // Delayed client joins with 500ms simulated latency
  const delayedClient = await context.newPage();
  await delayedClient.goto(`/?transport=local&localDelayMs=500&join=${roomCode}`);
  await delayedClient.getByTestId('lang-en-btn').click();
  await delayedClient.getByTestId('player-name-input').fill('Bartek');
  await delayedClient.getByTestId('join-room-btn').click();

  // While awaiting JOIN_ACCEPTED, form controls and submit button must be blocked
  await expect(delayedClient.getByTestId('join-room-btn')).toBeDisabled();
  await expect(delayedClient.getByTestId('player-name-input')).toBeDisabled();
  await expect(delayedClient.getByTestId('room-code-input')).toBeDisabled();
  await expect(delayedClient.getByTestId('mode-host-tab')).toBeDisabled();
  await expect(delayedClient.getByTestId('mode-join-tab')).toBeDisabled();

  // Once Host responds, client lands in Lobby
  await expect(delayedClient.getByTestId('lobby-room-code')).toHaveText(roomCode);

  // Join 3 more fast players so we can start a 5-player voyage
  for (const name of ['Celina', 'Dawid', 'Ewa']) {
    const p = await context.newPage();
    await p.goto(`/?transport=local&join=${roomCode}`);
    await p.getByTestId('player-name-input').fill(name);
    await p.getByTestId('join-room-btn').click();
    await expect(p.getByTestId('lobby-room-code')).toHaveText(roomCode);
  }

  await expect(hostPage.getByTestId('lobby-crew-list')).toContainText('Ewa');
  await hostPage.getByTestId('start-voyage-btn').click();

  // Host makes Bartek (the delayed client) Captain and starts Cabin Search
  await hostPage.getByTestId('nav-tab-crew').click();
  await hostPage.getByTestId('captain-select').selectOption({ label: 'Bartek' });
  await hostPage.getByTestId('trigger-cabin-search-btn').click();

  // Bartek sees target choices -> clicks Alicja -> controls block while awaiting response
  await expect(delayedClient.getByTestId('cabin-search-target-Alicja')).toBeEnabled();
  await delayedClient.getByTestId('cabin-search-target-Alicja').click();

  await expect(delayedClient.getByTestId('action-pending-banner')).toBeVisible();
  await expect(delayedClient.getByTestId('cabin-search-target-Alicja')).toBeDisabled();
  await expect(delayedClient.getByTestId('cabin-search-target-Celina')).toBeDisabled();

  // Host responds -> reveal appears and Done button is enabled
  const doneBtn = delayedClient.getByTestId('cabin-search-done-btn');
  await expect(doneBtn).toBeVisible();
  await expect(doneBtn).toBeEnabled();

  // Click Done -> Done button blocks while awaiting response -> overlay closes
  await doneBtn.click();
  await expect(doneBtn).toBeDisabled();
  await expect(delayedClient.getByTestId('action-pending-banner')).toBeVisible();
  await expect(delayedClient.getByTestId('phase-overlay-cabin-search')).toHaveCount(0);

  // Open Diagnostic Logs on delayed client and verify response times are logged
  await delayedClient.getByTestId('open-settings-btn').click();
  await delayedClient.getByTestId('open-logs-btn').click();
  await expect(delayedClient.getByTestId('debug-last-response-time')).toContainText(/\d+ms/);

  const logDump = await delayedClient.evaluate(() => {
    const api = (window as unknown as { __FTK_LOGS__?: { dump: () => string } }).__FTK_LOGS__;
    return api?.dump() ?? '';
  });
  expect(logDump).toMatch(/Join response received: JOIN_ACCEPTED \(handshake: \d+ms, total: \d+ms\)/);
  expect(logDump).toMatch(/Action response received: cabin_search_select_target \(\d+ms\)/);
  expect(logDump).toMatch(/Action response received: cabin_search_complete \(\d+ms\)/);
});

test('Checks for new app version on open and when returning to the app', async ({ page }) => {
  let manifestFetches = 0;
  let serveNewVersion = false;

  await page.route('**/version.json*', async (route) => {
    manifestFetches += 1;
    if (!serveNewVersion) {
      await route.continue();
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        version: '9.9.9',
        commit: 'deadbee',
        buildTime: '2099-01-01T00:00:00.000Z',
      }),
    });
  });

  await page.goto('/?transport=local');
  await page.getByTestId('lang-en-btn').click();

  // Startup check runs automatically and finds no newer version
  await expect.poll(() => manifestFetches).toBeGreaterThanOrEqual(1);
  await expect(page.getByTestId('update-banner')).toHaveCount(0);

  // Settings reflects up-to-date status
  await page.getByTestId('open-settings-btn').click();
  await expect(page.getByTestId('settings-update-desc')).toContainText('latest version');
  await page.keyboard.press('Escape');

  // Simulate new release deployed while user switches away and returns to the app
  const fetchesBeforeReturn = manifestFetches;
  serveNewVersion = true;

  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
  });

  await expect.poll(() => manifestFetches).toBeGreaterThan(fetchesBeforeReturn);
  const banner = page.getByTestId('update-banner');
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('v9.9.9');

  // Ensure update banner causes zero horizontal overflow on 390px mobile screen
  const overflowWithBanner = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth
  );
  expect(overflowWithBanner).toBe(false);

  // Dismissing the banner hides it but keeps the update indicator dot on Settings
  await page.getByTestId('update-dismiss-btn').click();
  await expect(banner).toHaveCount(0);
  await expect(page.getByTestId('settings-update-dot')).toBeVisible();

  // Settings sheet shows the available update ready to install
  await page.getByTestId('open-settings-btn').click();
  await expect(page.getByTestId('settings-update-btn')).toContainText('v9.9.9');

  // Stop serving fake version so clicking Update reloads cleanly back to current app
  serveNewVersion = false;
  await Promise.all([
    page.waitForNavigation(),
    page.getByTestId('settings-update-btn').click(),
  ]);
  await expect(page.getByTestId('home-app-version')).toBeVisible();
  await expect(page.getByTestId('update-banner')).toHaveCount(0);
});

test('First-visit PWA install tip: badge, arrows, guide sheet portal, dismissal persistence, native prompt, iOS Safari & standalone suppression', async ({
  browser,
  page,
}) => {
  // 1. Default desktop/Chromium UA -> first-visit top-right toast with PWA badge & arrow
  await page.goto('/?transport=local');
  const toast = page.getByTestId('pwa-install-toast');
  await expect(toast).toBeVisible();
  await expect(toast).toHaveAttribute('data-arrow', 'up-right');
  await expect(page.getByTestId('pwa-install-badge')).toBeVisible();
  await expect(page.getByTestId('pwa-install-arrow')).toBeVisible();

  // Zero horizontal overflow with toast visible on 390px viewport
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
  ).toBe(false);

  // 2. Open "How to install" guide sheet -> verify portaled to document.body + platform tabs work
  await page.getByTestId('pwa-tip-help-btn').click();
  const guideSheet = page.getByTestId('pwa-install-guide-sheet');
  await expect(guideSheet).toBeVisible();
  expect(await guideSheet.evaluate((el) => el.parentElement === document.body)).toBe(true);
  expect(await page.evaluate(() => document.body.style.overflow)).toBe('hidden');

  await page.getByTestId('pwa-guide-tab-ios').click();
  await expect(page.getByTestId('pwa-guide-panel-ios')).toBeVisible();
  await page.getByTestId('pwa-guide-tab-android').click();
  await expect(page.getByTestId('pwa-guide-panel-android')).toBeVisible();
  await page.getByTestId('pwa-guide-tab-desktop').click();
  await expect(page.getByTestId('pwa-guide-panel-desktop')).toBeVisible();

  // Closing via Escape leaves the first-visit toast visible until explicitly dismissed
  await page.keyboard.press('Escape');
  await expect(guideSheet).toHaveCount(0);
  expect(await page.evaluate(() => document.body.style.overflow)).toBe('');
  await expect(toast).toBeVisible();

  // 3. Simulate beforeinstallprompt -> toast upgrades to direct 1-tap Install button
  await page.evaluate(() => {
    const state = { prompted: 0 };
    (window as unknown as Record<string, unknown>).__pwaPromptState = state;
    const ev = new Event('beforeinstallprompt', { cancelable: true }) as Event & {
      platforms: string[];
      prompt: () => Promise<void>;
      userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
    };
    ev.platforms = ['web'];
    ev.prompt = async () => {
      state.prompted += 1;
    };
    ev.userChoice = Promise.resolve({ outcome: 'dismissed', platform: 'web' });
    window.dispatchEvent(ev);
  });

  const installBtn = page.getByTestId('pwa-tip-install-btn');
  await expect(installBtn).toBeVisible();
  await installBtn.click();
  expect(
    await page.evaluate(
      () => (window as unknown as { __pwaPromptState?: { prompted: number } }).__pwaPromptState?.prompted
    )
  ).toBe(1);

  // 4. Dismissing toast hides it, persists across reload, and exposes Home badge + Settings row
  await page.getByTestId('pwa-tip-dismiss-btn').click();
  await expect(toast).toHaveCount(0);
  await expect(page.getByTestId('home-pwa-install-badge')).toBeVisible();

  await page.reload();
  await expect(toast).toHaveCount(0);
  await expect(page.getByTestId('home-pwa-install-badge')).toBeVisible();

  // Re-open install guide from Settings sheet
  await page.getByTestId('open-settings-btn').click();
  await page.getByTestId('settings-pwa-install-btn').click();
  await expect(guideSheet).toBeVisible();
  await page.getByTestId('pwa-guide-done-btn').click();
  await expect(guideSheet).toHaveCount(0);

  // 5. iPhone Safari context -> bottom-anchored toast with downward pointer arrow + zero overflow
  const iosContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
    hasTouch: true,
  });
  const iosPage = await iosContext.newPage();
  await iosPage.goto('/?transport=local');
  const iosToast = iosPage.getByTestId('pwa-install-toast');
  await expect(iosToast).toBeVisible();
  await expect(iosToast).toHaveAttribute('data-arrow', 'down-center');
  await expect(iosToast).toHaveAttribute('data-platform', 'ios-safari');
  await expect(iosPage.getByTestId('pwa-install-arrow')).toBeVisible();
  expect(
    await iosPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
  ).toBe(false);
  await iosContext.close();

  // 6. Standalone (already installed PWA) -> toast and Home install badge are suppressed
  const standaloneContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const standalonePage = await standaloneContext.newPage();
  await standalonePage.addInitScript(() => {
    const origMatchMedia = window.matchMedia.bind(window);
    window.matchMedia = (query: string) => {
      if (query === '(display-mode: standalone)') {
        return {
          matches: true,
          media: query,
          onchange: null,
          addListener: () => {},
          removeListener: () => {},
          addEventListener: () => {},
          removeEventListener: () => {},
          dispatchEvent: () => false,
        } as MediaQueryList;
      }
      return origMatchMedia(query);
    };
  });
  await standalonePage.goto('/?transport=local');
  await expect(standalonePage.getByTestId('pwa-install-toast')).toHaveCount(0);
  await expect(standalonePage.getByTestId('home-pwa-install-badge')).toHaveCount(0);
  await standaloneContext.close();
});

test('Top-bar Instabil brand button: scroll to top on Home, return from Player Aid, and icon-only leave confirm in Lobby', async ({
  page,
}) => {
  await page.goto('/?transport=local');

  const brandBtn = page.getByTestId('top-bar-brand-btn');
  await expect(brandBtn).toBeVisible();
  await expect(brandBtn).toContainText('Feed the Kraken');

  // 1. On Home, tapping brand scrolls back to top cleanly with zero horizontal overflow
  await page.evaluate(() => window.scrollTo(0, 260));
  await brandBtn.click();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeLessThanOrEqual(5);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
  ).toBe(false);

  // 2. On Standalone Player Aid, tapping brand returns immediately to Home
  await page.getByTestId('open-offline-aid-btn').click();
  await expect(page.getByTestId('aid-back-home-btn')).toBeVisible();
  await brandBtn.click();
  await expect(page.getByTestId('create-room-btn')).toBeVisible();

  // 3. In Lobby, only the ship medallion icon is the button; connection pill is separate & non-clickable
  await page.getByTestId('player-name-input').fill('Kapitan');
  await page.getByTestId('create-room-btn').click();
  await expect(page.getByTestId('lobby-room-code')).toBeVisible();

  const connPill = page.getByTestId('connection-pill');
  await expect(connPill).toBeVisible();
  const pillInsideBrandBtn = await brandBtn.evaluate((btn) =>
    Boolean(btn.querySelector('[data-testid="connection-pill"]'))
  );
  expect(pillInsideBrandBtn).toBe(false);

  // Clicking connection pill should NOT trigger leave confirmation
  await connPill.click();
  await expect(page.getByTestId('confirm-leave-topbar')).toHaveCount(0);

  // Clicking the ship icon opens leave confirmation -> cancel stays, confirm leaves
  await brandBtn.click();
  await expect(page.getByTestId('confirm-leave-topbar')).toBeVisible();
  await page.getByTestId('confirm-leave-topbar-cancel').click();
  await expect(page.getByTestId('lobby-room-code')).toBeVisible();

  await brandBtn.click();
  await page.getByTestId('confirm-leave-topbar-confirm').click();
  await expect(page.getByTestId('create-room-btn')).toBeVisible();
});
