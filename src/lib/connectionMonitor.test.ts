import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$app/environment', () => ({ browser: true }));

let page: EventTarget;
let device: { onLine: boolean };
let monitor: typeof import('./connectionMonitor');
const back = vi.fn();
const lost = vi.fn();

async function open(onLine = true) {
  device.onLine = onLine;
  vi.resetModules();
  monitor = await import('./connectionMonitor');
  monitor.onConnect(back);
  monitor.onDisconnect(lost);
  await vi.advanceTimersByTimeAsync(5000);
}
async function turn(onLine: boolean, ms = 0) {
  device.onLine = onLine;
  page.dispatchEvent(new Event(onLine ? 'online' : 'offline'));
  await vi.advanceTimersByTimeAsync(ms);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  page = new EventTarget();
  device = { onLine: true };
  vi.stubGlobal('window', page);
  vi.stubGlobal('navigator', device);
  back.mockReset();
  lost.mockReset();
});

afterEach(() => {
  monitor.stopMonitoring();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('coming back online', () => {
  it('is announced once, 2 seconds later', async () => {
    await open();
    await turn(false, 60000);
    expect(lost).toHaveBeenCalledTimes(1);
    await turn(true, 1000);
    expect(monitor.isCurrentlyOnline()).toBe(true);
    expect(back).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(120000);
    await monitor.checkConnection();
    await vi.advanceTimersByTimeAsync(5000);
    expect(back).toHaveBeenCalledTimes(1);
  });

  it('is announced after opening the page offline', async () => {
    await open(false);
    await turn(true, 3000);
    expect(back).toHaveBeenCalledTimes(1);
  });

  it('is noticed by the regular check when the browser says nothing', async () => {
    await open();
    await turn(false, 1000);
    device.onLine = true;
    await vi.advanceTimersByTimeAsync(40000);
    expect(back).toHaveBeenCalledTimes(1);
  });

  it('waits for the connection to settle', async () => {
    await open();
    await turn(false, 1000);
    await turn(true, 1000);
    await turn(false, 60000);
    expect(back).not.toHaveBeenCalled();
    await turn(true, 3000);
    expect(back).toHaveBeenCalledTimes(1);
  });

  it('is not announced if it was never lost', async () => {
    await open();
    await turn(true, 5000);
    await monitor.checkConnection();
    await vi.advanceTimersByTimeAsync(120000);
    expect(back).not.toHaveBeenCalled();
  });
});
