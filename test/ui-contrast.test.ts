import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

function hexTokens(css: string, theme: 'light' | 'dark'): Record<string, string> {
  const colours = /(--[\w-]+):\s*(?:(#[\da-f]{6})|light-dark\((#[\da-f]{6}),\s*(#[\da-f]{6})\))\s*;/gi;
  return Object.fromEntries(Array.from(css.matchAll(colours), ([, name, fixed, light, dark]) =>
    [name, fixed ?? (theme === 'light' ? light : dark)]));
}

function luminance(hex: string | undefined, name: string): number {
  assert.ok(hex, `Missing hex colour for ${name}`);
  const [red, green, blue] = [1, 3, 5].map(offset => {
    const channel = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

test('light and dark theme text tokens meet 4.5:1 contrast', async () => {
  const css = await readFile(new URL('../src/ui/styles.css', import.meta.url), 'utf8');
  const root = Array.from(css.matchAll(/^:root\s*\{([^}]+)\}/gm), match => match[1]).join('\n');
  const systemDark = css.match(/@media\s*\(prefers-color-scheme: dark\)\s*\{\s*:root:not\(\[data-theme="light"\]\)\s*\{([^}]+)\}/)?.[1];
  const selectedDark = css.match(/:root\[data-theme="dark"\]\s*\{([^}]+)\}/)?.[1];
  assert.match(root, /color-scheme:\s*light;/);
  assert.equal(systemDark?.trim(), 'color-scheme: dark;');
  assert.equal(selectedDark?.trim(), 'color-scheme: dark;');

  const backgrounds = {
    '--ink': ['--bg', '--sheet', '--add', '--del'],
    '--soft': ['--bg', '--sheet', '--add', '--del'],
    '--accent': ['--bg', '--sheet', '--add', '--del'],
    '--accent-hover': ['--bg', '--sheet'],
    '--wait-ink': ['--wait', '--sheet'],
    '--bad-ink': ['--bg', '--sheet', '--bad', '--add', '--del'],
    '--accent-ink': ['--accent', '--accent-hover'],
    '--rail-ink': ['--rail-bg', '--rail-current'],
    '--rail-error': ['--rail-bg', '--rail-current'],
    '--running': ['--sheet'],
    '--done': ['--sheet'],
  };

  for (const theme of ['light', 'dark'] as const) {
    const tokens = hexTokens(root, theme);
    function check(foreground: string, surfaces: string[], minimum: number) {
      const ink = luminance(tokens[foreground], foreground);
      for (const surface of surfaces) {
        const background = luminance(tokens[surface], surface);
        const ratio = (Math.max(ink, background) + 0.05) / (Math.min(ink, background) + 0.05);
        assert.ok(ratio >= minimum, `${theme}: ${foreground} on ${surface} has ${ratio.toFixed(2)}:1 contrast`);
      }
    }
    for (const [foreground, surfaces] of Object.entries(backgrounds)) check(foreground, surfaces, 4.5);
    check('--running', ['--bg'], 3);
    check('--done', ['--bg'], 3);
    check('--button-line', ['--bg', '--sheet'], 3);
  }
});
