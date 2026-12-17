import { fileURLToPath } from 'node:url';
import { git } from './git.ts';

const codeFolder = fileURLToPath(new URL('../../', import.meta.url));

async function measure(folder: string) {
  const signal = AbortSignal.timeout(5000);
  const run = (args: string[]) => git(folder, args, signal);
  const sizes = async (revision: string) => {
    const tree = await run(['ls-tree', '-r', '-l', '-z', revision, '--', 'src', 'scripts']);
    const files = new Map<string, number>();
    for (const entry of tree.split('\0')) {
      const match = /^100\d+ blob \w+ +(\d+)\t(.+\.(?:ts|js|css|html))$/s.exec(entry);
      if (match) files.set(match[2], Number(match[1]));
    }
    return files;
  };

  const current = await sizes('HEAD');
  const baseline = await run(['rev-list', '--first-parent', '-1', '--before=14 days ago', 'HEAD']).catch(() => '');
  const previous = baseline ? await sizes(baseline).catch(() => undefined) : undefined;
  return [...current].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([file, size]) => {
    const before = previous?.get(file);
    const growth = previous ? size - (before ?? 0) : null;
    return { file, size, growth, suggest: before !== undefined && before > 0 && size * 100 >= before * 105 };
  });
}

// Machine refreshes every five seconds. Share a minute of results across viewers.
let cached: { until: number; rows: ReturnType<typeof measure> } | undefined;
export function sizeReport(folder = codeFolder) {
  if (folder === codeFolder && cached && cached.until > Date.now()) return cached.rows;
  const rows = measure(folder).catch(() => []);
  if (folder === codeFolder) cached = { until: Date.now() + 60000, rows };
  return rows;
}
