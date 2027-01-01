import { execFileSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, realpath, unlink, utimes, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { ForemanStore, atomicWrite, states as taskStates, transition } from '../src/core/index.ts';
import { markdown, taskBody } from '../src/core/files.ts';
import { specCleaner } from '../src/core/spec-clean.ts';
import { buildSpec, renderRow } from '../src/core/standing-spec.ts';
import { propose, saveProposal } from '../src/core/proposals.ts';
import { suggestionHistory, suggestionImpact, type EvidenceTask } from '../src/core/suggestions.ts';
import { renderResearch } from '../src/core/research.ts';
import type { ResearchReport } from '../src/core/types.ts';
import type { Action, State, Task, TaskEvent } from '../src/core/index.ts';
import { describeAssertionLoss } from '../src/worker/test-scan-detail.ts';
import { scanFinding } from '../src/worker/test-weakening.ts';
import { unrunAdvice, unrunKind, unrunNote } from '../src/worker/unrun-tests.ts';
import { readyReason } from '../src/core/transitions.ts';
import { seedTuning } from './demo-tuning.ts';

// Give the ready demo task a local diff without consulting any real project checkout.
async function demoChanges(root: string, taskId: string) {
  const worktree = await mkdtemp(join(root, 'demo-changes-'));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Foreman Demo',
    '-c', 'user.email=demo@example.invalid', ...args], { cwd: worktree, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'Develop');
  const file = join(worktree, 'photo-label.js');
  const code = (description: string) => `// Photo labels for species pages.\n\nexport function photoLabel(photo) {\n  return ${description};\n}\n\n// Used by the photo gallery and the full-screen viewer.\n`;
  await writeFile(file, code('photo.bird'));
  git('add', 'photo-label.js');
  const base = git('commit-tree', git('write-tree'), '-m', 'Before the photo label change');
  git('update-ref', 'refs/heads/Develop', base);
  await writeFile(file, code("[photo.bird, photo.angle].filter(Boolean).join(', ')"));
  await writeFile(join(worktree, 'photo-label.test.js'), "import assert from 'node:assert/strict';\nimport { photoLabel } from './photo-label.js';\n\nassert.equal(photoLabel({ bird: 'Heron', angle: 'side view' }), 'Heron, side view');\n");
  const plainLabelTest = 'photo-label-plain.test.js';
  await writeFile(join(worktree, plainLabelTest), "import assert from 'node:assert/strict';\nimport { photoLabel } from './photo-label.js';\n\nassert.equal(photoLabel({ bird: 'Heron' }), 'Heron');\n");
  git('add', 'photo-label.js', 'photo-label.test.js', plainLabelTest);
  const head = git('commit-tree', git('write-tree'), '-p', base, '-m', 'Describe the photo angle');
  const branch = 'foreman/' + taskId;
  git('update-ref', 'refs/heads/' + branch, head);
  git('symbolic-ref', 'HEAD', 'refs/heads/' + branch);
  const test_weakening: NonNullable<Task['test_weakening']> = [
    { ...scanFinding('photo-label.test.js', 'Test file added', "assert.equal(photoLabel({ bird: 'Heron', angle: 'side view' }), 'Heron, side view');"), blocking: false },
    { ...scanFinding(plainLabelTest, unrunKind, "assert.equal(photoLabel({ bird: 'Heron' }), 'Heron');"), blocking: false, excused: unrunAdvice },
  ];
  return { worktree, base, branch, test_weakening, change_report: {
    plain_words: 'Screen readers now announce the bird name and the view angle together. Photos without an angle still announce the bird name.',
    file_reasons: [
      { file: 'photo-label.js', reason: 'Include the view angle in the spoken photo label.' },
      { file: 'photo-label.test.js', reason: 'Check that the label includes both the bird name and the angle.' },
      { file: plainLabelTest, reason: 'Check that photos without an angle still announce the bird name.' },
    ],
    tests_added: 2, outside_request: '',
  } };
}

const paths = {
  inbox: [], planning: ['start-planning'], 'plan-ready': ['start-planning', 'plan-ready'],
  queued: ['start-planning', 'plan-ready', 'approve'],
  running: ['start-planning', 'plan-ready', 'approve', 'start'],
  checking: ['start-planning', 'plan-ready', 'approve', 'start', 'check'],
  ready: ['start-planning', 'plan-ready', 'approve', 'start', 'check', 'ready'],
  stuck: ['start-planning', 'plan-ready', 'approve', 'start', 'check', 'stuck'],
  done: ['start-planning', 'plan-ready', 'approve', 'start', 'check', 'ready', 'accept', 'landed'],
  cancelled: ['cancel'],
} satisfies Partial<Record<State, Action[]>>;

const destination = process.argv[2];
if (!destination) { console.error('Usage: node scripts/demo-data.ts <data-dir> [--fresh] [--size=large] [--update=N]'); process.exitCode = 1; }
else await writeDemo(destination);

async function writeDemo(destination: string) {
  const { fresh, large, updateCount } = demoOptions(process.argv.slice(3));
  const store = await ForemanStore.open(resolve(destination), { watch: false, cache: process.env.FOREMAN_CACHE });
  try {
    if (fresh) {
      if ((await store.listProjects()).length) throw new Error('Use a new data folder for a fresh demo.');
    } else if ((await store.listTasks()).length) {
      throw new Error('Use a data folder without tasks so existing work stays safe.');
    }
    await writeFile(await store.path('demo-board'), 'Foreman demo board\n');
    if (fresh) return;
    if (process.platform === 'darwin' && process.env.FOREMAN_CACHE) {
      const cache = await realpath(await store.path('cache'));
      const tempRoots = await Promise.all([realpath(tmpdir()), realpath('/tmp')]);
      if (tempRoots.some(root => cache.startsWith(root + sep))) {
        const marker = await store.path('cache', '.metadata_never_index');
        if ((await lstat(marker, { throwIfNoEntry: false }))?.isFile()) await unlink(marker);
        await mkdir(marker, { recursive: true });
      }
    }
    const owner = { agent: 'codex' as const, rules: '' };
    const ibird = await mkdtemp(join(store.root, 'demo-ibird-react-'));
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Foreman Demo',
      '-c', 'user.email=demo@example.invalid', ...args], { cwd: ibird, encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    await writeFile(join(ibird, 'filters.js'), 'export const retainedFilters = ["region", "season"];\n');
    await mkdir(join(ibird, 'android/app'), { recursive: true });
    await mkdir(join(ibird, 'ios/birdapp'), { recursive: true });
    await writeFile(join(ibird, 'android/app/build.gradle'), "android {\n    defaultConfig {\n        applicationId 'com.anonymous.birdapp'\n"
      + '        versionCode 1\n        versionName "1.0.0"\n    }\n}\n');
    await writeFile(join(ibird, 'android/gradlew'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    await writeFile(join(ibird, 'ios/birdapp/Info.plist'), '<plist><dict><key>CFBundleShortVersionString</key><string>1.0.0</string></dict></plist>\n');
    git('add', 'filters.js', 'android', 'ios');
    const landed = git('commit-tree', git('write-tree'), '-m', 'Keep filter choices when returning to results');
    git('update-ref', 'refs/heads/main', landed);
    await store.writeProject({ ...owner, id: 'ibird-react', standing_spec: true, name: 'iBird React', subdir: '', setup: 'npm ci --ignore-scripts',
      checks: ['npx tsc --noEmit'],
      repo: ibird, base: 'main', release: 'true', jira: { project: 'DEMO' } });
    const speciesFeature = 'feature/species-navigation';
    const finishFeatures = [
      { name: 'iCloud fixes', branch: 'feature/icloud-fixes' },
      { name: 'Offline labels', branch: 'feature/offline-labels' },
      { name: 'Guide downloads', branch: 'feature/guide-downloads' },
    ];
    await atomicWrite(await store.path('features', 'ibird-react.json'), JSON.stringify([
      { name: 'Species navigation', branch: speciesFeature, start: '0'.repeat(40), state: 'open' },
      ...finishFeatures.map(feature => ({ ...feature, start: '0'.repeat(40), state: 'open' })),
    ]));
    const releasedAt = new Date(Date.now() - 86400000).toISOString();
    await atomicWrite(await store.path('projects', 'ibird-react', 'release.json'), JSON.stringify({
      build: '239', ok: true, running: false, since: releasedAt, finished: releasedAt, tasks: [],
    }));
    const fieldGuide = await mkdtemp(join(store.root, 'demo-field-guide-'));
    await mkdir(join(fieldGuide, 'android'));
    await writeFile(join(fieldGuide, 'android/.gitkeep'), '');
    await mkdir(join(fieldGuide, 'client'));
    await writeFile(join(fieldGuide, 'client/package.json'), JSON.stringify({ scripts: { 'test:visual:update': 'playwright test --update-snapshots' } }));
    await store.writeProject({ id: 'field-guide', name: 'Field Guide', repo: fieldGuide,
      subdir: '', setup: 'npm ci --ignore-scripts', checks: ['npm test'], agent: 'claude',
      rules: 'Keep the guide useful on slow connections. Use descriptive headings and accessible links.',
      disabled_skills: ['check-offline-reading'],
      load_flaky: [{ test: 'opens a saved guide', count: 3, last: Date.now(), task: 'field-guide-0001' },
        { test: 'test/sync.test.ts', count: 1, last: Date.now(), task: '' }],
      test_isolation: [{ file: 'test/offline.test.ts', at: Date.now(), task: 'field-guide-0001',
        test: 'opens a saved guide', failure: 'The temporary folder was already in use.', learned: true }] });
    const earlier = new Date(Date.now() - 86400000).toISOString();
    await store.saveChat('project', 'field-guide', { id: 'demo-earlier', t: earlier, role: 'you', state: 'answered',
      text: 'Which pages work offline?', source: 'telegram' });
    await store.saveChat('project', 'field-guide', { id: 'demo-earlier-reply', t: earlier, role: 'agent', state: 'answered',
      text: 'The pages in Saved work offline after their download finishes.', reply_to: 'demo-earlier' });
    await store.archiveChat('project', 'field-guide');
    const now = new Date().toISOString();
    const reviewed = now.slice(0, 10);
    const sonnet = { agent: 'claude' as const, model: 'sonnet' }, opus = { agent: 'claude' as const, model: 'opus' };
    const change = { scope: 'all', step: 'plan', before: 'inherited', was: opus, after: sonnet };
    const reason = 'Choose this setting because more tasks were accepted without changes.';
    const entry = { id: 'demo-planning', key: 'demo-planning', when: now, title: 'Task-kind model settings', by: 'you', source: 'rules' };
    const guidance = { reviewed, checked: now, proposals: [] };
    await store.writeTuningSettings({ model_rules_by_category: { ui: { plan: sonnet }, tests: { plan: sonnet } } });
    await atomicWrite(await store.path('tuning.json'), JSON.stringify({
      remembered: [], guidance: { ...guidance, notes: `The review used the vendor model guides on ${reviewed}. Their examples cover planning and coding. Plan mode stopped writing a plan file and none was needed for this read-only research. Models missing from the catalog were left out. Benchmark tasks differ from your projects.` },
      history: [{ ...entry, why: reason + ' ' + reason, changes: ['ui', 'tests'].map(category => ({ ...change, category })) }],
    }));
    const projectReason = 'The model handled multi-step logic plans well in this project.';
    await atomicWrite(await store.path('projects', 'ibird-react', 'tuning.json'), JSON.stringify({
      remembered: [], guidance: { ...guidance, summary: 'Keep the current planning model for app logic.', notes: {
        sources: [`Vendor model guides, read ${reviewed}.`], inference: ['The planning examples resemble this project’s logic tasks.'],
        left_out: ['Preview models are unavailable in the project catalog.'], vendor_changes: ['No relevant changes in the release notes reviewed.'],
        caveats: ['Published benchmarks cover different tasks from this project.'],
      } }, history: [{ ...entry, why: projectReason, changes: [{ ...change, category: 'logic', why: projectReason }] }],
    }));
    await store.saveChat('project', 'field-guide', { id: 'demo-chat', t: now, role: 'you', state: 'answered',
      text: 'How could we make downloads easier to find?' });
    await store.saveChat('project', 'field-guide', { id: 'demo-chat-reply', t: now, role: 'agent', state: 'answered',
      reply_to: 'demo-chat', text: 'The Saved screen is a good place to show which guides are ready to read offline.',
      suggestions: [{ type: 'task', title: 'Show download status on saved guides', request: 'Show a short download status on each saved guide. Check that it remains visible offline.' }] });
    const bird = await store.getProject('ibird-react');
    await store.writeProject({ ...bird, model_rules_by_category: { logic: { plan: sonnet } }, release_launch_check: true, try: [
      { name: 'iPhone', full: 'just sim-iphone', fast: 'npx expo start --dev-client' },
      { name: 'iPad', full: 'just sim-ipad', fast: 'npx expo start --dev-client' },
      { name: 'iPhone Duo', full: 'just sim-duo', fast: 'npx expo start --dev-client' },
      { name: 'Phones', full: 'just device {device}' },
    ] });
    const skill = '---\nname: check-offline-reading\ndescription: Checks saved pages when offline reading changes.\n---\n## Goal\nKeep downloaded pages readable.\n\n## Steps\nOpen a saved guide in airplane mode.\n\n## Verify\nThe saved pages and headings are still visible.\n\n## Gotchas\nStart with a completed download.\n';
    await atomicWrite(await store.path('skills', 'check-offline-reading', 'SKILL.md'), skill);
    await propose(store, 'field-guide', { kind: 'skill-update', name: 'check-offline-reading',
      title: 'Check the return from offline reading', why: 'The guide should stay readable when a connection comes back.',
      after: skill.replace('The saved pages and headings are still visible.', 'The saved pages and headings are still visible. Turn the connection back on and check that the page stays open.') });
    await atomicWrite(await store.path('features', 'field-guide.json'), JSON.stringify([
      { name: 'Background Assets', branch: 'feature/background-assets', start: '0'.repeat(40), state: 'open' },
    ]));
    await store.writeNote('ibird-react', 'scrolling.md', '# Species navigation\n\nThe section list shares its scroll container with the details pane. Measure headings after images finish loading.\n');
    await store.writeNote('field-guide', 'offline.md', '# Offline reading\n\nSave guide pages as a set, and retain the previous copy until a download completes. See src/ui/downloads.ts.\n');
    const oldNote = 'field-guide-0001-facts.md';
    await store.writeNote('field-guide', oldNote, '# Download controls\n\nThe retry button keeps the last complete download available.\n');
    const oldDate = new Date(Date.now() - 31 * 86400000);
    await utimes(await store.path('projects', 'field-guide', 'notes', oldNote), oldDate, oldDate);
    await store.writeNote('field-guide', 'map-reading.md', '# Reading range maps\n\nKeep the legend with its map when downloading pages.\n');
    const nearingRetirement = new Date(Date.now() - 26 * 86400000);
    await utimes(await store.path('projects', 'field-guide', 'notes', 'map-reading.md'), nearingRetirement, nearingRetirement);
    const upcoming = 'topic-offline.md';
    await store.writeNote('field-guide', upcoming, '# Offline troubleshooting\n\nCheck how much space is available before downloading again.\n');
    await utimes(await store.path('projects', 'field-guide', 'notes', upcoming), nearingRetirement, nearingRetirement);
    const examples = [
      ['Keep tapped species headings visible', 'When I tap Description, scroll that heading to the top without moving the tab bar.'],
      ['Remember the last bird comparison', 'Restore the two selected species when I return from a detail page.'],
      ['Make range maps easier to read', 'Increase contrast between breeding and winter ranges, including in dark mode.'],
      ['Improve search on older phones', 'Typing a species name should remain responsive with the full guide downloaded.'],
      ['Keep downloaded guides available offline', 'Show the last complete guide when a replacement download fails.'],
      ['Fix clipped bird names in landscape', 'Long common names should wrap without hiding the favorite button.'],
      ['Describe photos for screen readers', 'Read the bird name and view angle when a species photo receives focus.'],
      ['Repair the interrupted download screen', 'Offer a clear retry action after a guide download loses its connection.'],
      ['Keep filter choices when returning to results', 'Retain the region and season filters after opening a bird.'],
      ['Remove the duplicate save button', 'The new toolbar already includes Save, so remove the extra action below the photo.'],
    ];
    const states = Object.keys(paths) as (keyof typeof paths)[];
    let queuedTryId: string | undefined;
    type DemoDeviceRun = Pick<NonNullable<Task['trying']>, 'queued' | 'issues'> & { step: string; output: string };
    const deviceRuns: Partial<Record<State, DemoDeviceRun>> = {
      queued: { step: 'Waiting to start', output: '', queued: true },
      checking: { step: 'Preparing the copy', output: "Making Foreman's build copy (first time, slower)." },
      ready: { step: 'Building', output: 'Building for Demo iPhone and Demo iPad.', issues: { warnings: 3, errors: 0 } },
    };
    for (const [index, state] of states.entries()) {
      const project = index % 3 === 1 ? 'field-guide' : 'ibird-react';
      const [title, request] = examples[index];
      const jira_key = project === 'ibird-react' && ['ready', 'done'].includes(state) ? 'DEMO-1' : undefined;
      const task = await store.createTask(project, { title, request, jira_key,
        feature: project === 'ibird-react' && ['plan-ready', 'ready'].includes(state) ? speciesFeature : undefined,
        attachments: [{ name: 'reproduction.txt', base64: Buffer.from('Open a species page, rotate the phone, then tap the section heading.\n').toString('base64') }] });
      const changes = state === 'ready' ? await demoChanges(store.root, task.id) : undefined;
      await store.updateTask(task.id, current => ({ ...current, ...changes,
        ...(state === 'ready' ? { check_steps: ['Open a species page.', 'Read the label for the photo with VoiceOver.'],
          watch_for: ['Move to the next photo and listen for its label.'],
          accepted_change: { id: 'demo-accepted', head: changes!.base },
          since_accepted: [
            { file: 'photo-label.js', removed: ['  return photo.bird;'], added: ["  return [photo.bird, photo.angle].filter(Boolean).join(', ');"] },
            { file: 'photo-label.test.js', notes: ['Renamed from photo-caption.test.js.'], removed: [], added: [] },
          ],
        } : {}),
        ...(state === 'plan-ready' ? { files: ['src/maps/RangeLegend.tsx', 'ios/RangeMapRenderer.swift'] } : {}),
        plan: state === 'plan-ready'
          ? '## Steps\n\n1. Check the current range legend in light and dark mode.\n2. Adjust the range outlines and their labels for contrast.\n3. Check the map with both themes on a phone.\n\n## Testing notes\n\n- Try it needs a native rebuild because the map renderer changes. Allow about 12 minutes.\n\n## Left out\n\n- Add a pattern to distinguish overlapping ranges.\n\n## Done when\n\nThe map legend and range boundaries are readable in both themes.'
          : '1. Reproduce the behavior using the existing screen.\n2. Reuse the current component and keep the change small.\n3. Run the project checks.\n\n**Done when**: the requested behavior works on phone and tablet, and all project checks pass.'
            + (state === 'stuck' ? '\n\nFiles: `src/ui/downloads.ts`, `src/core/offline-cache.ts`, `test/downloads.test.ts`.'
              : state === 'done' || state === 'running' || state === 'ready' ? '\n\nFiles: `src/ui/guide.ts`, `test/guide.test.ts`.' : ''),
        result: state === 'ready' || state === 'done'
          ? 'Updated the existing screen and checked the requested behavior.' + unrunNote({ test_weakening: changes?.test_weakening })
            + '\n\nHow to test: open the guide on phone and tablet and repeat the steps in Request.\n\nProject checks passed.\n\nBranch: `foreman/' + task.id + '`\nBase: `' + (changes?.base ?? 'main') + '`\nWorktree: `' + (changes?.worktree ?? '/private/tmp/foreman-demo-worktrees/' + task.id) + '`'
          : state === 'stuck' ? 'The first check found a failing layout assertion. Retry will continue with a fresh agent session.' : '',
        owner_notes: state === 'stuck' ? 'Please keep the existing download when retrying.' : '',
        ...(state === 'stuck' ? { gates: [{ key: 'tests', name: 'Tests', status: 'failed' as const,
          why: 'Check the offline guide', rounds: 2, detail: 'The last complete download disappears when its replacement loses the connection.' }] } : {}),
      }));
      for (const action of paths[state]) {
        const result = await store.transition(task.id, action, action === 'stuck' ? "The offline guide disappears when a download is interrupted." : undefined,
          undefined, action === 'landed' ? { landed: { commit: landed, text: title, members: [task.id], test_ms: 0 } } : undefined);
        if (!result.ok) throw new Error(result.error.message);
      }
      if (state === 'done' && project === 'ibird-react') {
        const lines = ['The photo viewer shows the bird name.', 'Read the view angle when a photo receives focus.',
          'The photo viewer shows the name of the bird.', 'Run the photo accessibility tests.'];
        await atomicWrite(await store.path('projects', project, 'specs', 'species-photos.md'),
          lines.map(text => renderRow(task.id, text)).join('\n') + '\n');
        await atomicWrite(await store.path('projects', project, 'spec-seed.json'), JSON.stringify({ count: 1, built: now }));
        await buildSpec(store, project, async () => { throw new Error('The demo already has spec lines.'); }, {
          clean: specCleaner(async (_, run) => run(async () => [
            { id: 1, action: 'keep' },
            { id: 2, action: 'rewrite', text: 'VoiceOver reads the view angle when a photo receives focus.' },
            { id: 3, action: 'merge', into: 1 },
            { id: 4, action: 'drop', reason: 'This line asks for a test.' },
          ])),
        });
      }
      const deviceRun = project === 'ibird-react' && deviceRuns[state];
      if (deviceRun && state === 'queued') queuedTryId = task.id;
      if (deviceRun) await store.updateTask(task.id, current => ({ ...current, trying: {
        ...deviceRun, demo: true, mode: 'full', target: 'Phones', running: true, reason: deviceRun.step,
        since: new Date(Date.now() - 120000).toISOString(),
        devices: [{ id: 'demo-iphone', name: 'Demo iPhone', status: 'waiting' }, { id: 'demo-ipad', name: 'Demo iPad', status: 'waiting' }],
      } }));
      if (['running', 'checking', 'ready', 'stuck', 'done'].includes(state)) {
        const started = new Date(Date.now() - (index + 1) * 180000).toISOString();
        await store.updateTask(task.id, current => ({ ...current, started_at: started }));
        const ended = state === 'running' ? null : new Date(Date.parse(started) + 120000).toISOString();
        await store.appendEvent(task.id, { t: started, type: 'setup-started', text: 'Getting the project ready with its setup command.', data: {} });
        await store.appendEvent(task.id, { t: started, type: 'activity', text: state === 'running' ? 'Reading the existing screen and its scroll helpers.' : 'Updated the existing component and ran the project checks.', data: {} });
        const note = project === 'field-guide' ? 'offline.md' : 'scrolling.md';
        const notePath = '.foreman/context/notes/' + note;
        await store.recordRun(task.id, { run: 1, agent: task.agent, model: 'subscription-default', step: 'code', started, ended,
          exit: ended ? (state === 'stuck' ? 1 : 0) : null, tokens: { input: 18000 + index * 1200, cached: 8000, output: 2400 + index * 200 }, commits: [], session_id: 'demo-' + task.id },
        { prompt: request + '\n\n' + (await store.getTask(task.id)).plan + '\n\nNotes index (read files when relevant):\n' + note + ': Project conventions — ' + notePath,
          transcript: JSON.stringify({ message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: notePath } }] } }) + '\n' });
        if (project === 'field-guide') {
          const fixStarted = new Date(Date.parse(started) + 125000).toISOString();
          await store.appendEvent(task.id, { t: new Date(Date.parse(fixStarted) - 1000).toISOString(), type: 'gate-finished',
            text: 'Review requested fixes.', data: { gate: 'review', status: 'failed', findings: [
              { text: 'The diff includes unrelated edits to the search page.' },
              { text: 'Missing test for the changed offline download behaviour.' },
            ] } });
          await store.recordRun(task.id, { run: 2, agent: task.agent, model: 'subscription-default', step: 'code', started: fixStarted,
            ended: new Date(Date.parse(fixStarted) + 15000).toISOString(), exit: 0, tokens: { input: 3000, cached: 2000, output: 500 },
            commits: [], session_id: 'demo-' + task.id });
        }
      }
    }
    const decision = await store.createTask('field-guide', { title: 'Choose what to show during a download',
      request: 'Decide what readers should see while a newer guide downloads.' });
    await store.updateTask(decision.id, current => ({ ...current, decision: {
      headline: 'Should readers keep seeing the old guide while the new one downloads?',
      report: 'Foreman found two ways to handle an incomplete download. Keeping the old guide available lets readers keep browsing. Pausing access avoids showing an older guide as if it were current.',
      choices: [
        { label: 'Keep the old guide available', effect: 'Show when it was last updated.', action: 'code' },
        { label: 'Pause access during the download', effect: 'Show progress until the new guide is ready.', action: 'code' },
      ],
    } }));
    for (const action of ['start-planning', 'plan-ready', 'approve', 'start', 'decide'] as const) {
      const result = await store.transition(decision.id, action);
      if (!result.ok) throw new Error(result.error.message);
    }
    const improvements = await store.createTask('field-guide', { title: 'Improve offline reading', request: 'Review the offline reading experience.' });
    await store.updateTask(improvements.id, current => ({ ...current, decision: {
      multi: true, headline: 'Which offline improvements should we make?', report: 'Each improvement can ship separately.',
      choices: [
        { label: 'Show download size', effect: 'Show the file size before downloading a guide.', action: 'code' },
        { label: 'Remember the last page', effect: 'Reopen a saved guide where the reader stopped.', action: 'code' },
        { label: 'Add a retry button', effect: 'Let readers retry a failed guide download.', action: 'code' },
      ],
    } }));
    for (const action of [...paths.running, 'decide'] as const) {
      const result = await store.transition(improvements.id, action);
      if (!result.ok) throw new Error(result.error.message);
    }
    const newer = await store.createTask('field-guide', { title: 'Keep the downloaded guide during a retry', request: 'Keep the previous download available.' });
    for (const action of paths.done) {
      const result = await store.transition(newer.id, action);
      if (!result.ok) throw new Error(result.error.message);
    }
    const review = await store.createTask('field-guide', { title: 'Show when a download can be retried', request: 'Make it clear when a guide is ready to retry.' });
    const conflict = [
      '<<<<<<< HEAD', 'const prompt = "Try the download again";', '||||||| base', 'const prompt = "Download failed";',
      '=======', 'const prompt = "Your saved guide is available";', '>>>>>>> main',
      'export { prompt };',
      '<<<<<<< HEAD', 'const status = "Ready to retry";', '||||||| base', 'const status = "Download unavailable";',
      '=======', 'const status = "Saved guide ready";', '>>>>>>> main', 'export { status };', '',
    ].join('\n');
    const proposed = [
      'const prompt = "Open your saved guide or try the download again";', 'export { prompt };',
      'const status = "Saved guide ready. Download can be retried.";', 'export { status };', '',
    ].join('\n');
    const snapshots = join(dirname(await store.taskFile(review.id)), 'merge-review');
    const worktreeRoot = await store.path('demo-worktrees');
    const worktree = join(worktreeRoot, review.id);
    const settings = await store.readSettings();
    await store.writeSettings({ ...settings, worker: { ...settings.worker, worktree_root: worktreeRoot } });
    await atomicWrite(join(snapshots, '0.conflict'), conflict);
    await atomicWrite(join(snapshots, '0.proposed'), proposed);
    await atomicWrite(join(worktree, 'download.js'), conflict);
    await store.updateTask(review.id, task => ({ ...task, state: 'landing',
      worktree, landing: { checks_pending: true }, merge_review: {
        files: ['download.js'], checks: { passed: ['Related tests'] }, with: newer.id, head: '0'.repeat(40), incoming: '1'.repeat(40), index: '2'.repeat(64),
        hashes: [createHash('sha256').update(proposed).digest('hex')],
      },
    }));
    const stopped = await store.transition(review.id, 'stuck', 'Newer work on main changed the same lines. Open Merge review below to choose what happens next.');
    if (!stopped.ok) throw new Error(stopped.error.message);
    for (const alternatives of [false, true]) {
      const title = alternatives ? 'Choose how to store downloaded guides' : 'Make field guides available offline';
      const task = await store.createTask('field-guide', { title, request: title, kind: 'research' });
      const names = alternatives ? ['Store a copy as files', 'Store a copy in a database'] : ['Save the field guide', 'Open the saved guide', 'Test offline reading'];
      const proposals: ResearchReport['proposals'] = names.map((name, index) => ({
        title: name, request: name + '.', size: 'small', finding: index + 1, ...(alternatives ? { alternative: true } : {}),
        ...(!alternatives && index > 0 ? { order_reason: index === 1 ? '2 builds on 1 because the offline reader opens the saved guide.' : '3 builds on 2 because the tests need an offline reader.' } : {}),
      }));
      const recommendation = alternatives ? 'Choose one storage approach.' : 'Save the guide, open it offline, then test the full flow.';
      const report: ResearchReport = {
        question: title, short_answer: recommendation, recommendation, uncertain: [], options: [], flags: [], proposals,
        findings: names.map(name => ({ title: name, detail: name + '.', sources: [{ title: 'Guide notes', path: 'offline.md' }] })),
        ...(!alternatives ? {
          confidence: { level: 'Medium', basis: 'The download flow is documented. Offline reading still needs a test.' },
          method: 'Compared the documented download flow with what the reader needs to open a guide without a connection.',
          looked_at: ['offline.md, line 2'],
          feature_name: 'Offline Field Guide', suggestion_note: 'These tasks build the same offline reading flow.',
        } : {}),
      };
      const note = `research/${task.id}.md`;
      const content = renderResearch(report, { date: new Date().toISOString().slice(0, 10), model: 'Demo', task: task.id });
      await store.writeNote('field-guide', note, content);
      await store.updateTask(task.id, current => ({ ...current, state: 'ready', result: content, research: { report, note },
        ...(!alternatives ? { team: {
          kind: 'research', cap: 3, phase: 'finished', reason: 'Foreman found three independent parts of the offline reading flow.',
          started: Date.now() - 43_000, after_run: 0, split_run: 1, spent_before: 0, reconcile: true,
          tokens_total: 22_400, tokens_overhead: 8_000, agent_ms: 72_000, elapsed_ms: 43_000,
          parts: report.findings.map((finding, index) => ({
            question: finding.title + '?', areas: [['downloads', 'reader', 'tests'][index]], reason: 'This part can be checked on its own.',
            state: 'done', run: index + 2, model: 'Demo model', answer: finding.detail, findings: ['See offline.md.'], tokens: 4800, agent_ms: 16_000,
          })),
        } } : {}),
      }));
    }
    const interruptedTeam = await store.createTask('field-guide', { title: 'Review how saved maps open offline', kind: 'research',
      request: 'Check how saved maps are opened and which tests cover offline reading.' }, task => ({ ...task,
      team: {
        kind: 'research', cap: 3, phase: 'report', reason: 'The research stopped before the report was saved.',
        started: Date.now(), after_run: 0, spent_before: 0, tokens_total: 0, tokens_overhead: 0, agent_ms: 0, elapsed_ms: 0,
        parts: [{ question: 'Which tests cover opening saved maps?', areas: ['tests'], reason: 'The test coverage can be checked separately.', state: 'skipped' }],
      },
    }));
    const interrupted = await store.transition(interruptedTeam.id, 'stuck', 'The research stopped before the report was saved.');
    if (!interrupted.ok) throw new Error(interrupted.error.message);
    for (const [variant, title, status, detail] of [
      ['installed', 'Check the installed photo labels at launch', 'passed', 'The app stayed open for 20 seconds.'],
      ['choose', 'Choose a release build for the photo labels', 'skipped', 'Not set up: Set a release simulator build command in Project settings.'],
      ['unknown', 'Verify the photo labels on the iPhone simulator', 'failed', 'The app closed 2 seconds after launch.'],
      ['confirmed', 'Review confirmed photo labels on Demo iPhone', undefined, undefined],
    ] as const) {
      const task = await store.createTask('ibird-react', { title, request: 'Open the release build after updating the photo labels.' });
      const changes = await demoChanges(await store.path('cache'), task.id);
      const launch_check: NonNullable<Task['launch_check']> = { files: ['photo-label.js'] };
      if (variant !== 'choose') {
        const tree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: changes.worktree, encoding: 'utf8' }).trim();
        if (variant === 'unknown') Object.assign(launch_check, { target: 'iPhone', unknown_tree: tree });
        else Object.assign(launch_check, { target: 'Phones', installed_at: task.updated, installed_tree: tree });
        if (variant === 'confirmed') Object.assign(launch_check, { installed_on: ['Demo iPhone'], confirmed_at: task.updated });
      }
      const log = status === 'failed' ? '0/gate-launch-0.log' : undefined;
      if (log && detail) await atomicWrite(join(dirname(await store.taskFile(task.id)), 'runs', log), detail);
      const gates = status ? [{ key: 'launch', name: 'Release build launches', why: 'This change touches app source.', status, detail, rounds: 0, log }] : undefined;
      const android_launch_check = variant === 'installed' ? { status: 'crashed' as const, tree: launch_check.installed_tree,
        detail: 'FATAL EXCEPTION: main\nProcess: com.example.birds\nIllegalStateException: Photo labels were not loaded.',
        log: '0/android-launch-demo.log' } : undefined;
      if (android_launch_check) await atomicWrite(join(dirname(await store.taskFile(task.id)), 'runs', android_launch_check.log), android_launch_check.detail);
      await store.updateTask(task.id, current => ({ ...current, ...changes, state: 'ready', needs_you: true, needs_you_reason: readyReason,
        launch_check, gates, android_launch_check,
        ...(variant === 'confirmed' ? { trying: { demo: true, mode: 'full', target: 'iPhone', running: true, since: now,
          running_since: now, confirmed_at: now, step: 'The app is open and ready to test', reason: 'The app is open in the simulator.', output: '' } } : {}),
      }));
      if (variant === 'confirmed' && queuedTryId) await store.updateTask(queuedTryId, current => ({ ...current, trying: {
        ...current.trying!, waiting_for: task.id, reason: `Waiting for your open Try it of ${title} on iPhone. Stop it to start this one.`,
      } }));
    }
    const stuck = await store.createTask('ibird-react', { title: 'Keep photo labels after the gallery reloads',
      request: 'Keep the bird name and view angle available after reloading the gallery.' });
    const changes = await demoChanges(await store.path('cache'), stuck.id);
    for (const [test, before, after, line, waived] of [
      ['restores the gallery label after reload', 7, 4, "assert.equal(labelAfterReload, 'Heron, side view');", false],
      ['shows labels when the view angle is missing', 3, 2, "assert.equal(labelWithoutAngle, 'Heron');", true],
    ] as const) {
      const finding = { ...scanFinding('photo-label.test.js', 'Fewer assertions', line), test, assertionChange: { before, after, dropped: [line] }, blocking: !waived };
      changes.test_weakening.push({ ...finding, description: describeAssertionLoss(finding), ...(waived ? { waived } : {}) });
    }
    const detail = 'The photo label loses the view angle after a reload.';
    await store.updateTask(stuck.id, current => ({ ...current, ...changes, launch_check: { files: ['photo-label.js'] },
      gates: [{ key: 'tests', name: 'Tests', why: 'Check the gallery labels', status: 'failed', rounds: 2, detail }] }));
    for (const action of paths.stuck) {
      const result = await store.transition(stuck.id, action, action === 'stuck' ? 'Tests still fails after two fix attempts: ' + detail : undefined);
      if (!result.ok) throw new Error(result.error.message);
    }
    const pictures = await store.createTask('field-guide', { title: 'Refresh the saved visual-test pictures',
      request: 'Update the pictures that the visual tests compare against.' });
    await store.updateTask(pictures.id, current => ({ ...current, decision: {
      headline: 'The saved visual-test pictures need your review.',
      report: 'Review and save the updated pictures in your own copy of Field Guide.',
      choices: [
        { label: 'Use the refreshed pictures', effect: 'Close the task after you save the new pictures.', action: 'none' },
        { label: 'Keep the current pictures', effect: 'Close the task with the existing pictures.', action: 'none' },
      ],
    } }));
    for (const action of [...paths.running, 'decide'] as const) {
      const result = await store.transition(pictures.id, action);
      if (!result.ok) throw new Error(result.error.message);
    }
    for (const { name, branch } of finishFeatures) {
      const cloud = name === 'iCloud fixes', checking = name === 'Guide downloads';
      const areas = ['species notes', 'sync progress', 'restored observations'];
      const conditions = ['the app reopens', 'the network returns', 'iCloud reconnects', 'a download resumes', 'the account changes'];
      const devices = ['iPhone', 'iPad', 'a second device'];
      const titles = Array.from({ length: cloud ? 45 : 1 }, (_, i) => cloud
        ? `Keep ${areas[i % 3]} available when ${conditions[Math.floor(i / 3) % 5]} on ${devices[Math.floor(i / 15)]} after an interrupted iCloud update`
        : checking ? 'Resume interrupted guide downloads' : 'Show bird labels in offline guides');
      const first = await store.createTask(bird.id, { title: titles[0], request: titles[0], feature: branch }, task =>
        ({ ...task, state: 'done', landed_commit: '1'.padStart(40, '0') }));
      const requests = [first.id + ' ' + first.title];
      // Like the Atlas seed, write the long story list without rescanning the board for each task number.
      const { request: firstRequest, plan, result, owner_notes, attachments, ...header } = first;
      const prefix = first.id.slice(0, -4), number = Number(first.id.slice(-4));
      for (const [i, title] of titles.slice(1).entries()) {
        const id = prefix + String(number + i + 1).padStart(4, '0');
        const dir = await store.path('projects', bird.id, 'tasks', id + '-icloud-story');
        const record = { ...header, id, title, landed_commit: (i + 2).toString(16).padStart(40, '0') };
        await atomicWrite(join(dir, 'task.md'), markdown(record, taskBody({ request: title, plan, result, owner_notes })));
        await atomicWrite(join(dir, 'events.jsonl'), JSON.stringify({ t: first.created, type: 'created', text: 'Created the task.', data: {} }) + '\n');
        requests.push(id + ' ' + title);
      }
      if (cloud) {
        for (const area of ['Notes', 'Restore']) {
          await store.createTask(bird.id, { title: area + ' sync research', request: 'Review the sync behaviour.', kind: 'research', feature: branch },
            task => ({ ...task, state: 'done' }));
          await store.createTask(bird.id, { title: area + ' prototype', request: 'Explore another approach.', feature: branch },
            task => ({ ...task, state: 'cancelled' }));
        }
      }
      const request = requests.join('\n');
      await store.createTask(bird.id, { title: 'Finish ' + name, request }, task => ({ ...task, state: checking ? 'landing' : 'ready',
        needs_you: !checking, needs_you_reason: checking ? '' : 'Review the combined feature and its commit message.',
        feature_work: { branch, action: 'finish', ...(checking ? {} : { reviewed_base: '0'.repeat(40), suggestion_tried: now,
          checked_at: now, checks: [{ name: 'Full test suite', passed: true }] }),
          ...(cloud ? { commit_message: request, suggested_message: 'iCloud fixes: notes, sync and restore hardening\n\n- Notes: keep edits after reconnecting.\n- Sync: resume interrupted updates.\n- Restore: retain observations across devices.' } : {}) },
        ...(checking ? { landing: { checks_pending: true } } : {}),
      }));
    }
    const species = await store.createTask(bird.id, { title: 'Species navigation', request: 'Keep the selected species visible after launch.', feature: speciesFeature });
    const speciesCopy = await demoChanges(await store.path('cache'), species.id);
    await store.updateTask(species.id, task => ({ ...task, worktree: speciesCopy.worktree, branch: speciesCopy.branch, base: speciesCopy.base,
      state: 'ready', needs_you: true, needs_you_reason: readyReason, launch_check: { target: 'Phones', files: ['photo-label.js'] } }));
    for (const [device, title, since] of [['Demo iPhone', 'Try Species navigation', earlier], ['Demo iPad', 'Check the guide on iPad', now]]) {
      await store.createTask(bird.id, { title, request: 'Open the guide on ' + device + '.' }, task => ({ ...task, state: 'ready',
        ...(device === 'Demo iPhone' ? { feature_work: { action: 'try', branch: speciesFeature }, base: speciesCopy.base } : {}),
        trying: { demo: true, target: 'Phones', mode: 'full', since, running: false, exit: 0, reason: 'Installed', output: '',
          devices: [{ id: device.toLowerCase().replace(' ', '-'), name: device, status: 'installed' }] },
      }));
    }
    const androidBase = await seedFieldGuideRepo(store, fieldGuide);
    const androidCopy = await mkdtemp(join(await store.path('cache'), 'demo-android-'));
    const baseTry = await store.createTask('field-guide', { title: 'Try main as it is now', request: 'Open the project’s base branch in Try it.' }, task => ({
      ...task, state: 'ready', worktree: androidCopy, branch: 'foreman/' + task.id, base: androidBase,
      feature_work: { action: 'try', branch: 'main', tip: androidBase },
    }));
    execFileSync('git', ['worktree', 'add', '-qb', baseTry.branch!, androidCopy, androidBase], { cwd: fieldGuide });
    await store.createTask('field-guide', { title: 'Check the Android guide', request: 'Open the guide on an Android emulator.' }, task => ({
      ...task, state: 'ready', needs_you: true, needs_you_reason: readyReason, worktree: androidCopy,
      trying: { demo: true, android: { name: 'Pixel_9_Pro', serial: 'emulator-5554', phones: [
        { name: 'Pixel 8', serial: 'demo-usb', progress: 'App opened' },
        { name: 'Pixel Tablet', serial: 'demo-wireless', progress: 'Installing the app' },
      ] }, target: 'Android emulator', mode: 'full',
        since: now, running: true, step: 'Installing the app', reason: 'Installing the debug build on the selected devices.',
        output: 'Waiting for Pixel_9_Pro to finish booting.\nBuilding and installing the app on Pixel_9_Pro.', issues: { warnings: 2, errors: 0 } },
    }));
    await seedSuggestions(store, skill, now);
    await store.createTask('field-guide', { title: 'Restore the last page when a guide opens', request: 'Return to the page I was reading.' },
      task => ({ ...task, state: 'questions', needs_you: true, needs_you_reason: 'Foreman has questions before it can plan this.',
        questions: ['1. Open a saved guide.\n2. Close it and open it again.\nWhich page do you see first?'],
        question_reasons: ['The guide saved your place, but the launch log does not show which page appeared first.'] }));
    if (large) await seedAtlas(store);
    if (updateCount) {
      const tasks = [];
      for (let i = 0; i < updateCount; i++) {
        const [example, request] = examples[i % examples.length];
        const title = i === 0 ? 'When I open a downloaded guide, return to the bird I last viewed and keep its description visible on smaller screens' : example;
        const task = await store.createTask('field-guide', { title, request });
        await store.updateTask(task.id, current => ({ ...current, state: 'done', needs_you: false }));
        tasks.push({ id: task.id, title });
      }
      await atomicWrite(await store.path('self-update.json'), JSON.stringify({ state: 'applied', project: 'field-guide', at: new Date().toISOString(),
        current: 'e170d8f', previous: '5d7f1b3', tasks, restart: false }));
    }
    await store.createTask('field-guide', { title: 'Review downloaded map storage', kind: 'research', backlog: true,
      request: 'Where do saved maps live and when is a downloaded map replaced?' });
    await seedTuning(store, now);
    if (large) console.log(`Created demo data in ${store.root}. Bird Atlas has 300 tasks and 80 notes.`);
    else console.log(`Created demo tasks across two projects in ${store.root}.`);
  } catch (error) { console.error(error instanceof Error ? error.message : 'The demo data could not be written.'); process.exitCode = 1; }
  finally { store.close(); }
}

async function seedSuggestions(store: ForemanStore, skill: string, now: string) {
  const project = 'field-guide', file = 'src/ui/downloads.ts', category = 'logic' as const;
  const at = (days: number) => new Date(Date.parse(now) + days * 86400000).toISOString();
  const done = async (title: string, day: number, proposal_id?: string) => {
    const task = await store.createTask(project, { title, request: title, proposal_id },
      task => ({ ...task, state: 'done', category, files: [file], created: at(day - 1), updated: at(day) }));
    await store.appendEvent(task.id, { t: at(day), type: 'done', text: 'Finished', data: {} });
    return task;
  };
  const defect = 'An interrupted update replaces the last complete download.';
  const reviewed: EvidenceTask[] = [];
  for (const [i, title] of ['Keep the saved guide after a failed retry', 'Resume an interrupted guide download', 'Refresh the offline guide after reconnecting'].entries()) {
    const task = await done(title, i < 2 ? i - 5 : -1);
    await store.appendEvent(task.id, { t: at(i < 2 ? i - 6 : -2), type: 'gate-finished', text: 'Review requested changes.',
      data: { gate: 'review', status: 'failed', findings: [{ text: defect }] } });
    reviewed.push({ id: task.id, title, count: 1, signals: ['review'] });
  }
  const match = [{ category, paths: [file] }];
  const reviewer = await saveProposal(store, { id: '05810000-0000-4000-8000-000000000001', project, kind: 'agent-new', status: 'open',
    title: 'Review interrupted downloads', why: 'Three reviews found the same offline regression.', created: now, path: '.claude/agents/offline-download-reviewer.md', before: null,
    after: `---\nname: offline-download-reviewer\ndescription: Checks interrupted updates to saved guides.\n---\n${defect}\n\nInspect ${file} for the replacement path.\n- Verify the old guide stays readable during retries.\n- Check that a failed download leaves the saved guide intact.\n`,
    key: defect, expected: 'Catch replacements that discard the last complete guide before they land.', prompt_tokens: { listed: 32, opened: 86 },
    match, evidence: reviewed.map(t => t.id), evidence_tasks: reviewed });
  const id = '05810000-0000-4000-8000-000000000002';
  const apply = await done('Apply the offline reading skill', -2, id);
  const adopted = await saveProposal(store, { id, project, kind: 'skill-new', status: 'approved', task: apply.id, created: at(-3),
    title: 'Check offline reading', why: 'Saved guides need the same verification when downloads change.', key: 'Verify offline reading',
    expected: 'Catch offline reading regressions during verification.', before: null, after: skill, match,
    evidence: reviewed.slice(0, 2).map(t => t.id), evidence_tasks: reviewed.slice(0, 2), prompt_tokens: { listed: 31, opened: 72 },
    path: await store.path('skills', 'check-offline-reading', 'SKILL.md'), scope: 'shared' });
  const proposals = [reviewer, adopted];
  await suggestionImpact(store, project, proposals, await suggestionHistory(store, project, [], proposals));
}

async function seedFieldGuideRepo(store: ForemanStore, repo: string) {
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Foreman Demo',
    '-c', 'user.email=demo@example.invalid', ...args], { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  const file = 'server/observations.js';
  await mkdir(join(repo, 'server'));
  await writeFile(join(repo, file), 'export const pageSize = 20;\n');
  git('add', '.');
  const base = git('commit-tree', git('write-tree'), '-m', 'Set the observation batch size');
  await writeFile(join(repo, file), 'export const pageSize = 30;\n');
  git('add', file);
  const landed_commit = git('commit-tree', git('write-tree'), '-p', base, '-m', 'Group more observations in each import batch');
  git('update-ref', 'refs/heads/main', landed_commit);
  const title = 'Group more observations in each import batch';
  await store.createTask('field-guide', { title, request: 'Import 30 observations at a time.' }, task => ({
    ...task, state: 'done', outcome: 'code', base, landed_commit, files: [file],
    change_report: { plain_words: 'The importer now processes 30 observations at a time. It used to process 20.',
      file_reasons: [{ file, reason: 'Increase the import batch size.' }], tests_added: 0, outside_request: '' },
  }));
  return landed_commit;
}

function demoOptions(args: string[]) {
  let size = process.env.FOREMAN_DEMO_SIZE ?? 'small';
  let updateCount = 0;
  for (const arg of args) {
    if (arg === '--fresh') continue;
    if (arg.startsWith('--size=')) size = arg.slice('--size='.length);
    else if (/^--update=[1-9]\d*$/.test(arg)) updateCount = Number(arg.slice('--update='.length));
    else throw new Error('Choose --fresh, --size=large or --update=N with a positive task count.');
  }
  if (!['small', 'large'].includes(size)) throw new Error('Choose --size=small or --size=large.');
  if (!Number.isSafeInteger(updateCount)) throw new Error('Use --update=N with a positive task count.');
  return { fresh: args.includes('--fresh'), large: size === 'large', updateCount };
}

async function seedAtlas(store: ForemanStore) {
  const birds = ['avocet', 'bittern', 'bunting', 'chickadee', 'curlew', 'dipper', 'egret', 'finch', 'gannet', 'grouse',
    'harrier', 'heron', 'kingfisher', 'lapwing', 'nuthatch', 'oriole', 'osprey', 'plover', 'sandpiper', 'wren'];
  const features = [
    ['maps', 'breeding range'], ['media', 'call recording'], ['migration', 'migration calendar'], ['maps', 'winter range'],
    ['ecology', 'nesting habitat'], ['identification', 'field marks'], ['surveys', 'sighting history'],
    ['identification', 'flight pattern'], ['identification', 'juvenile plumage'], ['media', 'photo gallery'],
    ['surveys', 'survey transect'], ['surveys', 'flock count'], ['ecology', 'feeding habitat'],
    ['migration', 'seasonal abundance'], ['migration', 'arrival forecast'],
  ];
  const seasons = ['spring', 'summer', 'autumn', 'winter'];
  const atlasPaths: Record<State, Action[]> = { ...paths, questions: ['start-planning', 'ask'],
    landing: [...paths.ready, 'accept'], decision: [...paths.running, 'decide'] };
  const taskCount = birds.length * features.length;
  const now = Date.now();
  // Mulberry32 keeps timing offsets, run lengths and usage reproducible across processes.
  let seed = 316;
  const draw = (limit: number) => {
    seed = (seed + 0x6D2B79F5) >>> 0;
    let value = Math.imul(seed ^ (seed >>> 15), seed | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return Math.floor(((value ^ (value >>> 14)) >>> 0) / 2 ** 32 * limit);
  };
  const cache = await store.path('cache');
  await mkdir(cache, { recursive: true });
  const repo = await mkdtemp(join(cache, 'demo-atlas-'));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Foreman Demo',
    '-c', 'user.email=demo@example.invalid', ...args], { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('update-ref', 'refs/heads/main', git('commit-tree', git('write-tree'), '-m', 'Seed Bird Atlas'));
  const project = await store.writeProject({ id: 'atlas', name: 'Bird Atlas', repo,
    subdir: '', base: 'main', setup: '', checks: [], agent: 'codex', rules: 'Label observations by species, season and region.' });
  const { budget } = await store.readSettings();
  const notes = new Map<string, string[]>();
  for (let i = 0; i < taskCount; i++) {
    const bird = birds[i % birds.length];
    const featureIndex = Math.floor(i / birds.length);
    const [area, feature] = features[featureIndex];
    const folder = feature.replaceAll(' ', '-');
    const id = `atlas-${String(i + 1).padStart(4, '0')}`;
    const state = taskStates[i % taskStates.length];
    const files = [`src/${area}/${folder}/${bird}.ts`, `src/${area}/${folder}/${bird}-view.tsx`, `test/${folder}/${bird}.test.ts`,
      `test/${folder}/${bird}-observations.ts`, `docs/${folder}/${bird}.md`];
    const season = seasons[featureIndex % seasons.length];
    const nextSeason = seasons[(featureIndex + 1) % seasons.length];
    const note = `${bird}-${season}.md`;
    if (!notes.has(note)) notes.set(note, [`# ${bird[0].toUpperCase() + bird.slice(1)} observations in ${season}`, '',
      `For observations from the following season, see [${nextSeason} field notes](${bird}-${nextSeason}.md).`, '']);
    notes.get(note)!.push(`- ${id} covers ${feature}. See \`${files[0]}\` and \`${files[4]}\`.`);

    const created = now - (taskCount - i) * 2 * 3_600_000 - draw(3_600_000);
    const stamp = (minutes: number) => new Date(created + minutes * 60_000).toISOString();
    let task: Task = { id, project: project.id, title: `Update the ${bird} ${feature}`, state: 'inbox',
      ...(state === 'inbox' && i < 2 * taskStates.length ? { backlog: true } : {}),
      source: 'direct', size: 'medium', lane: 'full', steps: ['plan', 'code', 'check'], agent: project.agent, model: '', budget,
      needs_you: false, needs_you_reason: '', created: stamp(0), updated: stamp(0),
      request: `Show ${season} observations in the ${bird} ${feature} and retain the selected region.`,
      plan: `Read the observations in ${note.slice(0, -3)}. Update \`${files[0]}\` and \`${files[1]}\`. Cover the selected region in \`${files[2]}\`.`,
      result: ['ready', 'landing', 'done'].includes(state) ? `The selected region now appears in the ${feature}. Verified with \`${files[2]}\` and documented in \`${files[4]}\`.` : '',
      ...(state === 'questions' ? { questions: ['Which region should appear first?'] } : {}),
      ...(state === 'decision' ? { decision: { headline: 'Which observations should appear first?',
        report: 'The most recent sighting comes from outside the selected region.', choices: [
          { label: 'Selected region first', effect: 'Show nearby observations at the top.' },
          { label: 'Newest first', effect: 'Keep the list in date order.' }] } } : {}),
      files, owner_notes: '', attachments: [] };
    const events: TaskEvent[] = [{ t: stamp(0), type: 'created', text: `Created the task with examples from \`${files[3]}\` and \`${files[4]}\`.`, data: {} }];
    // Replay real transitions in memory so an entire history can be dated relative to the same clock.
    for (const action of atlasPaths[state]) {
      const result = transition(task, action, action === 'stuck' ? `The regional fixture in ${files[3]} is missing its season.` : undefined);
      if (!result.ok) throw new Error(`${id}: ${result.error.message}`);
      const t = stamp(events.length * 5);
      task = { ...result.task, updated: t };
      if (action === 'start') task.started_at = t;
      if (action === 'accept') task.landing_queued_at = t;
      events.push({ ...result.event, t });
    }
    const { request, plan, result, owner_notes, attachments, ...header } = task;
    const dir = await store.path('projects', project.id, 'tasks', `${id}-${bird}-${folder}`);
    await Promise.all([atomicWrite(join(dir, 'task.md'), markdown(header, taskBody({ request, plan, result, owner_notes }))),
      atomicWrite(join(dir, 'events.jsonl'), events.map(event => JSON.stringify(event)).join('\n') + '\n')]);
    const started = task.started_at ?? events.find(e => e.type === 'plan-started')?.t;
    if (started) {
      const ended = state === 'running' || state === 'planning' ? null : new Date(Date.parse(started) + (1 + draw(4)) * 60_000).toISOString();
      await store.recordRun(id, { run: 1, agent: task.agent, model: 'subscription-default', step: task.started_at ? 'code' : 'plan',
        started, ended, exit: ended ? (state === 'stuck' ? 1 : 0) : null,
        tokens: { input: 10_000 + draw(30_000), cached: 2500 + draw(6500), output: 500 + draw(8000) }, commits: [], session_id: `demo-${id}` });
    }
  }
  for (const [name, lines] of notes) await store.writeNote(project.id, name, lines.join('\n') + '\n');
}
