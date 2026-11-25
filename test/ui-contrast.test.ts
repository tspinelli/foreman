import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

function hexTokens(css: string): Record<string, string> {
  return Object.fromEntries(
    Array.from(css.matchAll(/(--[\w-]+):\s*(#[\da-f]{6})\s*;/gi), ([, name, hex]) => [name, hex]),
  );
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
  const light = hexTokens(Array.from(css.matchAll(/^:root\s*\{([^}]+)\}/gm), match => match[1]).join('\n'));
  const systemDark = css.match(/:root:not\(\[data-theme="light"\]\)\s*\{([^}]+)\}/)?.[1];
  const selectedDark = css.match(/:root\[data-theme="dark"\]\s*\{([^}]+)\}/)?.[1];
  assert.ok(systemDark && selectedDark, 'Both dark theme blocks must exist');
  assert.equal(
    systemDark.trim().replace(/^\s+/gm, ''),
    selectedDark.trim().replace(/^\s+/gm, ''),
    'System and selected dark theme declarations must match',
  );

  // Project initials sit on the solid swatches. The -bg tokens are mixed tints.
  const swatches = Object.keys(light).filter(name => name.startsWith('--pc-'));
  assert.ok(swatches.length, 'Project swatches must exist');
  const backgrounds = {
    '--ink': ['--bg', '--sheet', '--accent-soft', '--add', '--del'],
    '--soft': ['--bg', '--sheet', '--add', '--del'],
    '--accent': ['--bg', '--sheet', '--accent-soft', '--add', '--del'],
    '--accent-hover': ['--bg', '--sheet'],
    '--wait-ink': ['--wait'],
    '--bad-ink': ['--bg', '--sheet', '--add', '--del'],
    '--accent-ink': ['--accent', '--accent-hover'],
    '--rail-ink': ['--rail-bg', '--rail-current'],
    '--rail-error': ['--rail-bg'],
    '--project-letter': swatches,
  };

  const dark = { ...light, ...hexTokens(selectedDark) };
  for (const [theme, tokens] of Object.entries({ light, dark })) {
    for (const [foreground, surfaces] of Object.entries(backgrounds)) {
      const text = luminance(tokens[foreground], foreground);
      for (const surface of surfaces) {
        const background = luminance(tokens[surface], surface);
        const ratio = (Math.max(text, background) + 0.05) / (Math.min(text, background) + 0.05);
        assert.ok(ratio >= 4.5, `${theme}: ${foreground} on ${surface} has ${ratio.toFixed(2)}:1 contrast`);
      }
    }
  }
});
