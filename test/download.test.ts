import { describe, expect, it } from 'vitest';
import { detectOs, downloadUrl } from '../src/ui/download';

describe('Download plugin', () => {
  it('offers the zip for the computer the page runs on', () => {
    expect(detectOs('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15', 0)).toBe('macOS');
    expect(detectOs('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140.0 Safari/537.36', 0)).toBe('Windows');
    expect(detectOs('Mozilla/5.0 (X11; Linux x86_64) Firefox/140.0', 0)).toBe('Linux');
  });

  it("doesn't pick one on phones and tablets", () => {
    // iPadOS asks for the desktop site as a Mac.
    expect(detectOs('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15', 5)).toBeNull();
    expect(detectOs('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1', 5)).toBeNull();
    expect(detectOs('Mozilla/5.0 (Linux; Android 15; Pixel 9) Chrome/140.0 Mobile Safari/537.36', 5)).toBeNull();
    expect(detectOs('Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) Chrome/140.0', 0)).toBeNull();
  });

  it('links to the latest release', () => {
    expect(downloadUrl('Windows')).toBe('https://github.com/agallant/donkey/releases/latest/download/Donkey-Windows.zip');
  });
});
