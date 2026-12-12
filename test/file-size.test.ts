import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import test from 'node:test';

const byteLimits: Record<string, number> = {
  'src/core/store.ts': 89842,
  'src/server/app.ts': 92061,
  'src/ui/app.js': 140425,
  'src/ui/graph.js': 62535,
  'src/ui/styles.css': 88737,
  'src/worker/index.ts': 132176,
};

// Ratchet these ceilings down as files shrink. Remove an exception once its lines fit.
const lineLimits: Record<string, [count: number, longest: number, limit?: number]> = {
  'scripts/demo-data.ts': [1, 457],
  'src/core/context.ts': [1, 503],
  'src/core/proposals.ts': [1, 405],
  'src/core/repositories.ts': [1, 451],
  'src/core/review-finish-line.ts': [1, 605],
  'src/core/rules.ts': [3, 604],
  'src/core/store.ts': [10, 695],
  'src/core/transitions.ts': [7, 1068],
  'src/core/types.ts': [1, 462],
  'src/core/validation.ts': [13, 752],
  'src/integrations/telegram-presentation.ts': [1, 662],
  'src/server/app.ts': [5, 512],
  'src/server/builds.ts': [4, 924],
  'src/server/context-evaluation.ts': [2, 429],
  'src/server/graph.ts': [1, 454],
  'src/server/index.ts': [1, 579],
  'src/server/insights.ts': [2, 602],
  'src/server/release-notes.ts': [1, 471],
  'src/server/rules-review.ts': [1, 739],
  'src/server/self-update.ts': [3, 567],
  'src/server/setup.ts': [2, 603],
  'src/server/speed-hints.ts': [2, 520],
  'src/server/tuning.ts': [2, 1081],
  'src/ui/app.js': [18, 1240],
  'src/ui/build-errors.js': [3, 638],
  'src/ui/chat.js': [1, 493],
  'src/ui/context-notes.js': [1, 456],
  'src/ui/diff.js': [3, 522],
  'src/ui/features.js': [1, 473],
  'src/ui/graph.js': [4, 1076],
  'src/ui/insights.js': [6, 982],
  'src/ui/page-board.js': [4, 988],
  'src/ui/page-check-speed.js': [1, 408],
  'src/ui/page-context.js': [13, 1361],
  'src/ui/page-machine.js': [1, 552],
  'src/ui/page-project-settings.js': [2, 442],
  'src/ui/page-project.js': [3, 561],
  'src/ui/page-release.js': [7, 537],
  'src/ui/page-settings.js': [1, 795],
  'src/ui/page-task.js': [13, 1166],
  'src/ui/page-try.js': [1, 439],
  'src/ui/page-usage.js': [7, 859],
  'src/ui/project-fields.js': [16, 1024],
  'src/ui/setup.js': [7, 1772],
  'src/ui/stage-rail.js': [1, 1032],
  'src/ui/view-helpers.js': [1, 584],
  'src/worker/allowance.ts': [1, 505],
  'src/worker/build-errors.ts': [2, 443],
  'src/worker/chat-context.ts': [1, 1349],
  'src/worker/check-runner.ts': [1, 411],
  'src/worker/checks.ts': [2, 523],
  'src/worker/cleanup.ts': [2, 433],
  'src/worker/config.ts': [2, 493],
  'src/worker/git.ts': [1, 406],
  'src/worker/improvement.ts': [4, 1040],
  'src/worker/index.ts': [11, 1098],
  'src/worker/preparation.ts': [2, 468],
  'src/worker/project-map.ts': [2, 742],
  'src/worker/prompts.ts': [20, 4191],
  'src/worker/release.ts': [3, 665],
  'src/worker/research-files.ts': [2, 654],
  'src/worker/reviews.ts': [1, 419],
  'src/worker/runner.ts': [2, 952],
  'src/worker/verify.ts': [1, 456],
};

const project = join(import.meta.dirname, '..');
for (const root of ['src', 'scripts']) {
  const entries = await readdir(join(project, root), { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !/\.(ts|js|css|html)$/.test(entry.name)) continue;
    const path = join(entry.parentPath, entry.name);
    const file = relative(project, path).split(sep).join('/');
    test(`${file} stays within its size and line-length ceilings`, async t => {
      const source = await readFile(path);
      const ceiling = byteLimits[file] ?? 60000;
      if (file in byteLimits) t.diagnostic(`${file}: ${(ceiling - source.length).toLocaleString('en-US')} bytes left under its ceiling`);
      assert.ok(source.length <= ceiling, `${file} has ${source.length} bytes (limit ${ceiling}). Put new code in a smaller module.`);

      const [allowed, longest, limit = 400] = lineLimits[file] ?? [0, 400];
      let count = 0;
      for (const [index, line] of source.toString('utf8').split(/\r?\n/).entries()) {
        const length = [...line].length;
        if (length <= limit) continue;
        const maximum = ++count <= allowed ? longest : limit;
        assert.ok(length <= maximum, `${file} line ${index + 1} has ${length} characters (limit ${maximum}).`);
      }
    });
  }
}
