// @related-folder src/ui/
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { fixture } from './server-fixture.ts';
import { taskSummary } from '../src/server/task-summary.ts';
import { chatSuggestions } from '../src/server/chat-suggestions.ts';
import { stageSummary, taskActivity } from '../src/server/task-stages.ts';
import { testsBudgetStop } from '../src/core/stuck-reasons.ts';
import type { Task, TaskEvent } from '../src/core/types.ts';
import { confirmAction } from '../src/ui/confirm-dialog.js';
import { imagePreview } from '../src/ui/chat.js';
import { taskDecisions } from '../src/ui/decisions.js';
import { taskRequirements } from '../src/ui/task-requirements.js';
import { researchPage, wireTeamChoice } from '../src/ui/page-research.js';
import { jiraNoteForm, jiraTaskState } from '../src/ui/page-task-jira.js';
import { projectTeamField } from '../src/ui/team.js';
import { baseCutButton, acceptMoveNote, bindBaseTry, baseTrySection, taskFeatureName, taskFeatureStatus, taskFeatureControls, bindTaskFeature, loadFeatureNotes } from '../src/ui/features.js';
import * as stopActionsModule from '../src/ui/stop-actions.js';
const { retryNote, stopAdvice } = stopActionsModule;
import { bindBacklog } from '../src/ui/backlog-rows.js';
import { boardMac, fallbackTitle, fitText } from '../src/ui/ui-helpers.js';
import { projectTabs } from '../src/ui/project-tabs.js';
import { searchResults } from '../src/ui/page-search.js';
import { planApproval, planApprovalActions, planFindings, planQuestion, planRiskActions } from '../src/ui/page-plan-approval.js';
import { planQuestions } from '../src/worker/plan-answer.ts';
import { decisionRows } from '../src/ui/decision-options.js';
import { tick } from '../src/ui/motion.js';
import { checkList, bindStageRail, duration, mergeReady, stageText, stageRail, stageReceipt, stageTimeBar, taskTop, unverifiedNote } from '../src/ui/stage-rail.js';
import { fullSuite } from '../src/worker/config.ts';
import { releaseProgress } from '../src/worker/release-stages.ts';
import { releaseStepper } from '../src/ui/release-stepper.js';
import { picturesStep, picturesTask, taskStop } from '../src/ui/page-task-stop.js';
import { ago, figure, short } from '../src/ui/number-format.js';
import { usageFigures, savings } from '../src/ui/usage-tiles.js';
import { insightsHtml, stepName } from '../src/ui/insights.js';
import { bindSetting, confirmLoginOff, confirmRegenerate, mountSettingsSections, panelSaves, settingSaves, settingsNav } from '../src/ui/settings-controls.js';
import { contextNotes } from '../src/ui/context-notes.js';
import { adoptedSuggestions, suggestionEvidence, suggestionForFile } from '../src/ui/context-suggestions.js';
import { bindTaskWaiting, taskWaiting } from '../src/ui/page-task-waiting.js';
import { boardRow, boardWaiting, waitingSince, needsRow, snoozed } from "../src/ui/needs-row.js";
import { cacheUsage, esc, friendlyTime, md, tokens, when } from '../src/ui/view-helpers.js';
import { launchCheckCard } from '../src/ui/page-task-changes.js';
import { boardNotices, boardOwnerNotices } from '../src/ui/notice-row.js';
import { renderMachine } from '../src/ui/page-machine.js';
import { testUpgrade, upgradeNotices } from '../src/ui/upgrade-notice.js';

test('destructive actions use the named modal and return focus after either choice or Escape', async () => {
  const ui = new URL('../src/ui/', import.meta.url);
  for (const file of await readdir(ui)) {
    if (/\.(js|html)$/.test(file)) assert.doesNotMatch(await readFile(new URL(file, ui), 'utf8'), /\bconfirm\s*\(/, file);
  }
  for (const choice of ['Escape', 'Cancel', 'Delete note']) {
    const trigger = { isConnected: true, focus() { document.activeElement = trigger; } };
    const button = () => ({ onclick() {}, focus() { document.activeElement = this; }, textContent: '' });
    const buttons = [button(), button()];
    const paragraph = { textContent: '' };
    const attrs = new Map<string, string>();
    const dialog = {
      innerHTML: '', returnValue: '', removed: false, onclose() {}, oncancel(_event: object) {}, onkeydown(_event: object) {},
      setAttribute(name: string, value: string) { attrs.set(name, value); },
      querySelector: () => paragraph, querySelectorAll: () => buttons,
      showModal() { buttons[0].focus(); }, remove() { this.removed = true; },
      close(value = '') { this.returnValue = value; this.onclose(); },
    };
    const document = { activeElement: trigger as object, createElement: () => dialog, body: { append() {} } };
    const open = runInNewContext('(' + confirmAction.toString() + ')', { document });
    const message = 'This permanently deletes the note, which cannot be undone.';
    const result = open({ action: 'Delete note', message });
    assert.equal(attrs.get('aria-label'), 'Delete note');
    assert.ok(dialog.innerHTML.includes('id="' + attrs.get('aria-describedby') + '"'));
    assert.equal(paragraph.textContent, message);
    assert.match(dialog.innerHTML, /class="quiet" autofocus>Cancel<.*class="quiet danger"/);
    assert.equal(buttons[1].textContent, 'Delete note');
    assert.equal(document.activeElement, buttons[0]);
    dialog.onkeydown({ key: 'Tab', preventDefault() {} });
    assert.equal(document.activeElement, buttons[1]);
    if (choice === 'Escape') dialog.oncancel({ preventDefault() {} });
    else buttons[choice === 'Cancel' ? 0 : 1].onclick();
    assert.equal(await result, choice === 'Delete note');
    assert.ok(dialog.removed);
    assert.equal(document.activeElement, trigger);
  }
});

test('the optional release build card shows the enabled launch gate result', () => {
  const view = { targets: [] };
  const enabled = { release_launch_check: true };
  const card = (status: string, detail: string, project = enabled, installView: typeof view | null = view) =>
    launchCheckCard({ launch_check: { files: [] }, gates: [{ key: 'launch', status, detail, log: '0/gate-launch-0.log' }] }, installView, esc, project);
  assert.match(card('passed', 'The app stayed open.'), /class="hint prose">Release build launch check passed\.<p>The app stayed open\./);
  for (const reason of ['Not set up: Choose a build command.', "Foreman's check could not run: The simulator was unavailable.", 'Network access was unavailable.']) {
    const html = card('skipped', reason);
    assert.ok(html.includes('Release build launch check skipped.<p>' + esc(reason)));
    assert.doesNotMatch(html, /class="inline-error prose"|See log in Checks/);
  }
  const failed = card('failed', 'The app closed with <SIGABRT>.', enabled, null);
  assert.match(failed, /class="inline-error prose">Release build launch check failed\.<p>The app closed with &lt;SIGABRT&gt;\./);
  assert.match(failed, /data-tab="checks">See log in Checks/);
  assert.match(failed, /<h2>Release build launch check<\/h2>/);
  assert.doesNotMatch(failed, /Optional: release build on your device|id="launch-check-action"|Show the rest/);
  const longDetail = 'a'.repeat(220) + '<' + 'b'.repeat(79);
  const longFailure = card('failed', longDetail, enabled, null);
  assert.match(longFailure, /failed\.<p>a{220}…<\/p>/);
  assert.match(longFailure, /<\/div>\s*<details class="more" id="launch-check-detail"><summary>Show the rest<\/summary><div class="prose"><p>&lt;b{79}<\/p><\/div><\/details>/);
  const off = { release_launch_check: false };
  assert.match(card('failed', 'The app closed.', off), /Optional: release build on your device/);
  assert.doesNotMatch(card('failed', 'The app closed.', off), /Release build launch check|See log in Checks/);
  assert.equal(card('failed', 'The app closed.', off, null), '');
});

test('retryNote explains automatic landing for feature updates only', () => {
  assert.equal(retryNote({ feature_work: { action: 'sync' } }),
    'Runs the merge and the full checks again. If they pass, Foreman lands the update by itself. There is nothing to accept.');
  assert.equal(retryNote({ feature_work: 'sync' }), retryNote({ feature_work: { action: 'sync' } }));
  assert.equal(retryNote({ feature_work: 'finish' }), undefined);
  assert.equal(retryNote({ feature_work: { action: 'merge' } }), undefined);
  assert.equal(retryNote({}), undefined);
});

test('release rail shows the App Store and command stages with selectable status details', () => {
  const since = '2026-01-01T00:00:00.000Z';
  const appStore = releaseProgress(true, {
    running: false, ok: false, since, command_started: since, build: '42', tasks: [],
    output: '--- Step: upload_to_testflight ---',
  });
  const html = releaseStepper(appStore, false, '');
  const names = (markup: string) => [...markup.matchAll(/<strong>([^<]+)<\/strong>/g)].map(match => match[1]);
  assert.deepEqual(names(html), ['Checks', 'Build', 'Upload', 'Apple processing', 'Out']);
  assert.match(html, /Upload<\/strong> <span class="state tone-bad">failed/);
  assert.doesNotMatch(html, /Latest build output|board-active/);
  const live = releaseProgress(true, { running: true, since, build: '42', tasks: [], output: '' });
  for (const replaced of [null, { build: '41' }]) {
    assert.doesNotMatch(releaseStepper(live, true, '', replaced), /board-active/);
  }
  const started = releaseStepper(live, true, '');
  assert.equal(started.match(/board-active/g)?.length, 1);
  assert.match(started, /<li class="board-active"[^>]*><strong>Checks<\/strong>/);
  assert.doesNotMatch(releaseStepper(live, false, ''), /board-active/);
  const deploy = releaseStepper(releaseProgress(false), false, '');
  assert.deepEqual(names(deploy), ['Checks', 'Run the release command', 'Out']);
  assert.match(deploy, /Run the release command<\/strong> <span class="state tone-quiet">not started/);
  assert.match(deploy, /Run the command from Project settings/);
});

test('feature notes refill empty and unedited drafts and preserve edits across branch changes', async () => {
  const page = { p: 'trial', selectedFeature: 'A', paint() {},
    featureNotes: { branch: null, text: '', prefill: null, loading: false, error: '' } };
  const api = async (_path: string, { body }: { body: { feature: string } }) => ({ notes: 'Notes for ' + body.feature });
  await loadFeatureNotes(page, api);
  assert.equal(page.featureNotes.text, 'Notes for A');
  page.selectedFeature = 'B';
  await loadFeatureNotes(page, api);
  assert.equal(page.featureNotes.text, 'Notes for B');

  page.selectedFeature = 'A';
  const pending = Promise.withResolvers<{ notes: string }>();
  const first = loadFeatureNotes(page, () => pending.promise);
  page.featureNotes.text = 'Check the filter twice.';
  page.selectedFeature = 'B';
  await loadFeatureNotes(page, api);
  pending.resolve({ notes: 'Late notes for A' });
  await first;
  assert.equal(page.featureNotes.text, 'Check the filter twice.');
  assert.equal(page.featureNotes.prefill, 'Notes for B');
  await loadFeatureNotes(page, api, true);
  assert.equal(page.featureNotes.text, 'Notes for B');
});

test('Usage formats counts, money and elapsed time with an exact hover value', () => {
  assert.deepEqual([short(194000123), short(1930000000), short(3212.46, 'money'), short(5.8 * 3600000, 'time')], ['194M', '1.93B', '$3,212', '5.8 h']);
  assert.equal(short(29.5, 'time'), 'under 1 s');
  assert.match(figure(194000123), /title="194000123">194M</);
});

const usageGroup = {
  foreman: false,
  current: { accepted: { value: 0.8, tasks: 10 }, waiting: { value: 10800000, tasks: 10 },
    fixed: { value: 0.2, tasks: 20 }, tokens_per_landed: { value: 68.7e6, tasks: 10 } },
  previous: { accepted: { value: 0.7, tasks: 10 }, waiting: { value: 12000000, tasks: 10 },
    fixed: { value: 0.25, tasks: 20 }, tokens_per_landed: { value: 68.7e6 / 1.25, tasks: 10 } },
};

test('Usage headlines judge directional changes and explain rework share', () => {
  const render = (group: typeof usageGroup, days = 14) => usageFigures([group], days).replace(/<[^>]+>/g, ' ');
  const group = structuredClone(usageGroup);
  const html = render(group);
  assert.match(html, /Accepted first time\s+80%\s+Better.*70%\s+in the previous 14 days/s);
  assert.match(html, /Waiting for me\s+3 h\s+Better/);
  assert.match(html, /Fixed again\s+20%\s+About the same.*14 extra days/s);
  assert.match(html, /New tokens per landed task\s+68\.7M\s+Worse/);
  group.current.accepted.tasks = 9;
  group.previous.waiting.tasks = 9;
  group.previous.fixed.value = 0.3;
  group.current.tokens_per_landed.value = group.previous.tokens_per_landed.value * 1.09;
  const few = render(group);
  assert.equal(few.match(/Too few to compare/g)?.length, 2);
  assert.match(few, /80%\s+Too few to compare\s+\(9 tasks\)/);
  assert.match(few, /Fixed again\s+20%\s+Better/);
  assert.match(few, /New tokens per landed task.*About the same/s);
  assert.equal(render(group, 0).match(/No previous period/g)?.length, 4);
});

test('Usage loads demo totals through the router and switches the token breakdown', async () => {
  const source = await readFile(new URL('../src/ui/page-usage.js', import.meta.url), 'utf8');
  const date = '2026-11-25';
  const data = {
    days: [{ k: date, i: 70e6, c: 2e6, o: 700000, runs: 2 }, { k: '2026-11-24', i: 100, c: 0, o: 0, runs: 1 }],
    models: [], biggest: [], totals: { runs: 2, input: 70e6, output: 700000 },
    cache: [{ model: 'opus', tokens: { input: 70e6, cached: 2e6, written: 500000 } }],
    titles: { 'guide-0001': 'Example task' },
    builds: { runs: 3, failed: 0, ms: 60000 },
    metrics: {
      cache: [
        { agent: 'claude', step: 'code', rate: 0.6, baseline: 0.9, first: 0.4, low: true },
        { agent: 'codex', step: 'code', rate: 0.8, first: null, low: false },
      ],
      runs: { median: 5, p90: 16, above15: [{ task: 'guide-0001', project: 'guide', runs: 16 }] },
    },
    context_usage: [
      { project: 'guide', notes: { offered: 5, opened: 3 } },
      { project: 'atlas', notes: { offered: 1, opened: 1 } },
    ],
  };
  const insights = {
    headlines: {
      groups: [usageGroup, { ...usageGroup, foreman: true }],
      stages: [
        { name: 'Plan', working_ms: 250, waiting_ms: 0 },
        { name: 'Build', working_ms: 120000, waiting_ms: 10800000 },
        { name: 'Ship', working_ms: 0, waiting_ms: 0 },
      ],
    },
    by_step: [{ label: 'code', new_tokens: 68.7e6, share: 1 }],
    by_model: [{ label: 'codex default', new_tokens: 68.7e6, share: 1 }],
    totals: data.totals,
    rework: { first_pass_share: 0.8, first_pass_tokens: 54.96e6, share: 0.2, new_tokens: 13.74e6 },
  };
  let focused = false;
  const model = { dataset: { usageBreakdown: 'model' }, click: () => {}, focus() { focused = true; } };
  const dayListeners = new Map<string, (event?: object) => void>();
  const bars = ['Nov 24: 100 new tokens', 'Nov 25: 68,700,000 new tokens'].map((dayValue, index) => ({
    dataset: { dayValue }, selected: index === 1,
    hasAttribute() { return this.selected; },
    removeAttribute() { this.selected = false; },
    setAttribute() { this.selected = true; },
  }));
  const readout = { textContent: '' };
  let captured = false;
  const slider = {
    valueAsNumber: 1, valueText: '', previousElementSibling: { children: bars },
    getBoundingClientRect: () => ({ left: 10, width: 100 }),
    setAttribute(_name: string, value: string) { this.valueText = value; },
    focus() {},
    setPointerCapture() { captured = true; },
    hasPointerCapture: () => captured,
  };
  const nodes = new Map(['u-p', 'usage-progress', 'usage-results', 'usage-body', 'usage-headlines', 'usage-breakdown', 'usage-time', 'insights-body', 'usage-by-step'].map(id => [id, {
    innerHTML: '', hidden: false, isConnected: true, addEventListener() {},
    querySelectorAll: () => id === 'usage-breakdown' ? [model] : [],
    querySelector: (selector: string) => selector === '[data-usage-breakdown="model"]' ? model : null,
  }]));
  const requests: string[] = [];
  const view = { innerHTML: '', querySelectorAll: () => [] };
  const page = runInNewContext([source, 'usage'].join('\n').replace(/^import .*;\n/gm, '').replace(/^export /gm, ''), {
    URLSearchParams, location: { search: '' }, view,
    document: { getElementById: (id: string) => id === 'usage-day-slider' ? slider : id === 'usage-day-value' ? readout : nodes.get(id) },
    store: { overview: { projects: [] } },
    api: async (path: string) => {
      requests.push(path.split('?')[0]);
      return path.startsWith('/api/usage?') ? data : insights;
    },
    patch: (node: { innerHTML: string }, html: string) => { node.innerHTML = html; },
    bind: (node: typeof model | typeof slider, event: string, handler: (event?: object) => void) => {
      if (node === slider) dayListeners.set(event, handler);
      else if ('click' in node && event === 'click') node.click = handler;
    },
    stageTimeBar, insightsHtml, stepName, figure, short, usageFigures, savings,
    esc: String, tnum: () => "", dayLabel: String, MODELS: {},
    section: (_title: string, _action: null, html: string) => html,
    allowanceSection: () => '', cacheUsage, projectName: (id: string) => id === 'guide' ? 'Field Guide' : 'Field Atlas',
  });
  // The router gives the first call and subsequent refreshes its own page state.
  const route = { refresh() { return page.refresh.call(this); }, paint() { page.paint.call(this); } };
  await page.load.call(route);
  assert.deepEqual(requests.sort(), ['/api/insights', '/api/usage']);
  assert.doesNotMatch(view.innerHTML, /Low-risk landings|usage-low-risk/);

  const html = (id: string) => nodes.get(id)!.innerHTML.replace(/<span title="[^"]*">([^<]*)<\/span>/g, '$1');
  assert.match(html('insights-body'), /<summary>First pass and rework/);
  assert.doesNotMatch(html('insights-body'), /usage-suggestions|<summary>\s*Suggestions\b/);
  const headlines = html('usage-headlines'), time = html('usage-time'), details = html('usage-body');
  const rawDetails = nodes.get('usage-body')!.innerHTML;
  assert.doesNotMatch(rawDetails, /Low-risk landings|fixed again within 14 days/);
  assert.match(rawDetails, /<summary>Run and cache readings \(median 5 runs per task\)<\/summary>/);
  assert.match(rawDetails, /<summary>Detailed totals \(2 runs\)<\/summary>/);
  assert.match(rawDetails, /<summary>Build and check times \(3 app builds\)<\/summary>/);
  assert.match(headlines, /Your apps.*Accepted first time<\/dt><dd>80%.*Foreman.*Accepted first time/s);
  assert.match(headlines, /Waiting for me<\/dt><dd>3 h/);
  assert.match(headlines, /Fixed again<\/dt><dd>20%/);
  assert.match(headlines, /New tokens per landed task<\/dt><dd>68\.7M/);
  assert.doesNotMatch(headlines, /Rework share|Working time per landed task|Cached input tokens|<dt>New tokens<|\$7\.1/);
  assert.doesNotMatch(headlines, /What these mean|popover/);
  assert.doesNotMatch(headlines, /role="img" aria-label="Daily values range from/);
  assert.match(headlines, /<input type="range" id="usage-day-slider"[^>]*max="1"[^>]*value="1" aria-valuetext="Nov 25: 68,700,000 new tokens">/s);
  assert.match(headlines, /<li data-selected data-day-value="Nov 25: 68,700,000 new tokens"><span/);
  assert.match(headlines, /id="usage-day-value">Nov 25: 68,700,000 new tokens<\/p>/);
  assert.doesNotMatch(headlines, /Busiest day|usage-day-bars[^]*<button/);
  dayListeners.get('pointermove')!({ pointerType: 'mouse', clientX: 20 });
  assert.equal(readout.textContent, bars[0].dataset.dayValue);
  assert.equal(slider.valueText, readout.textContent);
  assert.deepEqual(bars.map(bar => bar.selected), [true, false]);
  dayListeners.get('pointerdown')!({ isPrimary: true, button: 0, pointerId: 1, clientX: 90, preventDefault() {} });
  assert.equal(slider.valueAsNumber, 1);
  dayListeners.get('pointermove')!({ pointerType: 'touch', pointerId: 1, clientX: 20 });
  assert.equal(slider.valueAsNumber, 0);
  slider.valueAsNumber = 1;
  dayListeners.get('input')!();
  assert.equal(readout.textContent, bars[1].dataset.dayValue);
  assert.equal(slider.valueText, readout.textContent);
  assert.equal((headlines.match(/<dt>/g) || []).length, 8);
  assert.match(details, /id="usage-saved"><summary>Cache and notes/);
  assert.match(details, /Share of input cached<\/dt><dd>2\.86%/);
  assert.match(details, /Estimated API cache price difference<\/dt><dd>\$7\.1/);
  assert.match(details, /Cached input by day<\/summary>[\s\S]*?2M cached input tokens/);
  assert.match(details, /Field Guide<\/strong><span class="soft">offered in 5 runs, opened in 3 runs/);
  assert.match(details, /Field Atlas<\/strong><span class="soft">offered in 1 run, opened in 1 run/);
  assert.doesNotMatch(details, /Map trial|Runs offered notes or map|Too few comparable runs to tell/);
  assert.doesNotMatch(html('insights-body'), /Notes and map trials|Mapping cost and estimated savings/);
  assert.match(details, /Cache hit rate by provider and step.*Below recent average \(90%\).*60%/s);
  assert.match(details, /Cache on new sessions.*Codex reports only whole-run totals.*Claude, Coding.*40%.*Codex, Coding.*Not available/s);
  assert.match(details, /Median<\/dt><dd>5<\/dd>.*90th percentile<\/dt><dd>16<\/dd>/s);
  assert.match(details, /Tasks above 15 runs.*Example task.*Field Guide.*16 runs/s);
  assert.match(time, /Build waited longest, at 3 h/);
  assert.match(time, /Stage time legend"><li>Working<\/li><li>Waiting<\/li>/);
  assert.match(time, /Plan<\/strong><span class="hint">under 1 s working, no waiting time<\/span><\/div><div class="ins-track stage-time-track"[^>]*>\s*<span style="width:0\.\d+%"><\/span>\s*<\/div>/);
  assert.match(time, /2 min working, 3 h waiting<\/span><\/div><div class="ins-track stage-time-track"[^>]*>\s*<span style="width:1\.\d+%"><\/span>\s*<span data-stage-state="wait" style="width:98\.\d+%"><\/span>/);
  assert.match(time, /Ship<\/strong><span class="hint">No working time, no waiting time<\/span><\/div><\/li>/);
  assert.match(html('usage-breakdown'), /Coding<\/span><span class="hint">68\.7M tokens \(100%\)/);
  model.click();
  assert.match(html('usage-breakdown'), /Codex, Default model<\/span><span class="hint">68\.7M tokens \(100%\)/);
  assert.equal(focused, true);
  insights.by_model.push(...[1, 6, 4, 3, 2, 5].map(n => ({ label: 'codex model-' + n, new_tokens: n, share: n / 1e8 })));
  route.paint();
  assert.match(html('usage-breakdown'), /model-6[\s\S]*model-5[\s\S]*model-4[\s\S]*model-3[\s\S]*Other<\/span><span class="hint">3 tokens/);
  assert.doesNotMatch(html('usage-breakdown'), /model-[12]</);
  data.cache[0].model = 'gpt-6.1-sol';
  data.cache.push({ model: 'opus-5-5', tokens: { input: 0, cached: 0, written: 0 } });
  route.paint();
  const unpriced = html('usage-body');
  assert.match(unpriced, /Estimated API cache price difference<\/dt><dd>List prices unavailable/);
  assert.match(unpriced, /Foreman has no list prices for the models with cache activity in this period/);
  data.cache[0].tokens = { input: 70e6, cached: 0, written: 0 };
  data.days[0].c = 0;
  route.paint();
  assert.match(html('usage-body'), /Estimated API cache price difference<\/dt><dd>Can't tell yet<\/dd>[\s\S]*?No cache hits or writes were recorded/);
});

test('task durations use minutes, hours and days', () => {
  const minute = 60000;
  assert.deepEqual([0, 4, 59, 60, 200, 1440, 5370].map(minutes => duration(minutes * minute)),
    ['0 min', '4 min', '59 min', '1 h', '3 h 20 min', '1 day', '3 days 17 h']);
});

test('a queued stage says Waiting and shows its landing links without a running bar', () => {
  const html = stageRail({
    id: 'trial-0001', state: 'queued', current_stage: 'Build',
    stages: [{ name: 'Build', state: 'in progress', label: 'Waiting for a landing slot.',
      waiting_reason: 'Waiting for a landing slot.', expected_ms: 120000 }],
    landing_wait_tasks: [{ id: 'trial-0003', title: 'Newer task' }, { id: 'trial-0002', title: 'Older task' }],
  }, 'Build', { esc, live: true, activity: undefined, labelFor: undefined, reason: undefined, runningActions: undefined });
  assert.match(html, /data-stage-state="wait"/);
  assert.match(html, /data-check-status="waiting">Waiting</);
  assert.doesNotMatch(html, /data-tick|class="stage-bar|data-check-status="running"/);
  assert.match(html, /href="\/t\/trial-0003">Newer task<\/a>[\s\S]*href="\/t\/trial-0002">Older task<\/a>/);
});

test('the running stage card shows one headline, a live line, one timing and quiet actions in order', async () => {
  const source = await readFile(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  const backlogControls = runInNewContext(source.slice(source.indexOf('function backlogWaits'), source.indexOf('let knownTasks')) + '; backlogControls', { esc: String });
  const empty = () => '';
  const stage = { name: 'Build', label: 'Build in progress', state: 'in progress', working_ms: 60000,
    expected_ms: 180000, queue_ms: 180000, waiting_ms: 180000, holder: { agent: 'codex', model: 'gpt-6.2-sol' } };
  const task = { id: 'trial-0001', current_stage: 'Build', state: 'running', stages: [stage] };
  const panel = (activity?: string, live = true, latest_activity?: string) => taskTop({ data: { task, latest_activity } }, {
    esc: String, md: empty, projectName: empty, stateWord: String, stateClass: empty, breadcrumb: '', featureControls: '', updateHint: '',
    categoryControls: '', trialBadge: '', latestRetry: null, reviewGate: null, activeRounds: [],
    statusSentence: empty, folderPath: empty, reviewFindings: empty, imagePreview: empty, tnum: empty,
    activity, live, agentNote: empty, backlogControls, taskLinks: empty, taskEditor: empty,
    actionsHtml: (_: unknown, { stagePart }: { stagePart: string }) => stagePart === 'side'
      ? '<button class="quiet" data-act="cancel">Cancel and clean up</button>' : '',
  }).split('id="task-stage-build-panel"')[1].split('</section>')[0];

  const saved = 'Reading the existing screen and its scroll helpers.';
  assert.match(panel(undefined, true, saved), /data-activity="trial-0001"[^>]*>Reading the existing screen and its scroll helpers\.<\/span>/);
  const html = panel('Editing src/worker/ship.ts', true, saved);
  assert.deepEqual(html.match(/<h2>.*?<\/h2>/g), ['<h2>Building</h2>']);
  assert.match(html, /data-activity="trial-0001"[^>]*>Editing src\/worker\/ship.ts<\/span>/);
  assert.match(html, /About 2 min left in this stage/);
  assert.match(html, /data-key="stage-timing-trial-0001">[\s\S]*?class="stage-bar[^"]*"[\s\S]*?1 min working. Typical working time: 3 min./);
  assert.match(html, /Codex \(gpt-6\.2-sol\)\. Queue time: 3 min\./);
  assert.doesNotMatch(html, /Held by|usually|so far|stage-checks/);
  assert.deepEqual([...html.matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map(match => match[1]),
    ['Watch the agent', 'Add a note', 'Move to backlog', 'Cancel and clean up']);
  assert.match(html, /class="primary" data-task-open="console-detail"/);
  assert.match(html, /class="quiet" data-to-backlog="trial-0001" data-stop data-card title="Keeps the plan and any work on its branch\. Start it later from the backlog\."/);
  assert.match(html, /data-act="cancel" title="Stops all work and deletes/);
  const withAction = stageRail(task, 'Build', {
    esc, live: true, controls: '<button class="primary">Continue</button>',
    activity: undefined, labelFor: undefined, reason: undefined, runningActions: undefined,
  });
  assert.match(withAction, /class="quiet" data-task-open="console-detail"/);
  stage.working_ms = 300000;
  assert.match(panel(), /This stage is taking longer than usual/);
  assert.doesNotMatch(panel(), /hasn’t estimated/);
  stage.working_ms = 60000;
  delete (stage as Partial<typeof stage>).expected_ms;
  stage.waiting_ms = 29999;
  const elapsed = panel('');
  assert.match(elapsed, />Getting started\.<\/span>/);
  assert.match(elapsed, /Foreman hasn’t estimated the remaining time/);
  assert.match(elapsed, />1 min working so far<\/div>/);
  assert.doesNotMatch(elapsed, /stage-bar|Waited|of about/);
  task.state = 'queued';
  const queued = panel('', false);
  assert.match(queued, /<h2>Build<\/h2>/);
  assert.doesNotMatch(queued, /stage-running|data-activity|stage-timing/);
  assert.match(backlogControls({ ...task, state: 'planning' }, { card: true }), /data-card title="Planning starts again when you start this task\. Start it later from the backlog\."/);
  const css = await readFile(new URL('../src/ui/styles.css', import.meta.url), 'utf8');
  assert.match(css, /\[data-stop\]:not\(\[data-to-backlog\]\)[^{]+:enabled \{ color: var\(--bad-ink\)/);
  assert.match(css, /button:is\(\[data-act="cancel"\][^{]+:enabled \{ color: var\(--bad-ink\)/);
});

test('breadcrumbs and note metadata use plain separators and the three on/off controls are switches', async () => {
  const source = (name: string) => readFile(new URL('../src/ui/' + name + '.js', import.meta.url), 'utf8');
  const [app, notes, graph, tickets] = await Promise.all(['app', 'page-notes', 'graph', 'page-tickets'].map(source));
  const trail = runInNewContext(app.match(/^const trail = .*$/m)![0] + '\ntrail', { esc, pdot: () => '' });
  assert.doesNotMatch(trail(['/p/demo', 'Demo'], ['/p/demo/notes', 'Notes']), /›/);
  assert.doesNotMatch(notes, / · /);
  for (const [page, control] of [[notes, 'id="source-agents"'], [graph, 'data-idle'], [tickets, 'id="queue-auto"']]) {
    assert.match(page.match(new RegExp('<input [^>]*' + control + '[^>]*>'))?.[0] || '', /role="switch"/);
  }
});

test('the task top card places the feature picker beside the other side actions', () => {
  const empty = () => '';
  const render = (feature?: string, featureMove?: { id: string; branch: string; name: string; state: string }, state = 'plan-ready', also_read?: string[], merge_review?: object, title?: string) => {
    const data = {
      task: {
        id: 'trial-0001', project: 'trial', stage_time: { working_ms: 480000, waiting_ms: 3600000 }, state, current_stage: 'Plan', feature, also_read, merge_review, title,
        stages: [{ name: 'Plan', state: 'waiting on you', label: 'Waiting for plan approval', waiting_ms: 5370 * 60000 }],
      },
      can_move_to_feature: true, task_features: [{ name: 'Offline reading', branch: 'feature/offline', open: true }],
      picture_update: 'cd client && npm run test:visual:update',
      latest_events: merge_review ? [{ type: 'operator-repair', data: { action: 'may-be-fixed' }, text: 'This may be fixed now. Press Try again.' }] : ['Older activity', 'Copy ready', 'Planning', 'Copy ready'].map((text, i) => ({ text, t: new Date(Date.UTC(2026, 11, 19, i)).toISOString() })),
    };
    return taskTop({ data, featureMove }, {
      esc: String, md: empty, breadcrumb: '', projectName: (id: string) => id === 'trial' ? 'Trial' : 'Other project',
      stateWord: (t: { state: string }) => t.state === 'done' ? 'Done' : 'Plan ready for you', stateClass: () => 'tone-quiet', categoryControls: '', trialBadge: '',
      featureControls: taskFeatureControls(data, String), latestRetry: null, reviewGate: null, activeRounds: [],
      updateHint: '', live: false, statusSentence: empty, folderPath: empty, reviewFindings: empty, agentNote: empty,
      actionsHtml: empty, backlogControls: () => '<button>Move to backlog</button>',
      taskLinks: empty, taskEditor: empty, imagePreview: empty, tnum: empty,
    });
  };
  const html = render();
  assert.doesNotMatch(html, /What you asked for|Older activity/);
  assert.match(html, /<details class="adv" id="task-request"><summary>Read the full request/);
  assert.match(html, /<details class="adv card stack" id="task-details"><summary>Details/);
  assert.equal(html.match(/Copy ready/g)?.length, 1);
  assert.match(html, /datetime="2026-12-19T03:00:00.000Z">[^<]+<\/time><div class="prose"><p>Copy ready \(twice\)[\s\S]*Planning[\s\S]*View full history/);
  assert.match(html, /data-check-status="yours">Yours<\/span>\s*<span>Plan<\/span>\s*<span class="hint">waiting 3 days 17 h<\/span>/);
  assert.match(html, /Waiting for your approval/);
  assert.match(html, /<h2>Plan ready for your approval<\/h2>[\s\S]*?<div class="stage-side">/);
  assert.match(html, /<div class="action-bar">[\s\S]*?<summary>More<\/summary>[\s\S]*?Move to backlog[\s\S]*?<summary>Add to a feature<\/summary>[\s\S]*?<div class="stage-side">\s*<button[^>]*>Add a note/);
  assert.match(html, /<option value="feature\/offline">Offline reading<\/option>/);
  const moved = render('feature/offline', { id: 'trial-0001', branch: 'feature/offline', name: 'Offline reading', state: 'done' });
  assert.match(moved, /1 h 8 min in total<\/span>\s*<span>Offline reading<\/span>/);
  assert.match(moved, /role="status">Moved to Offline reading<\/p>/);
  assert.match(moved, /<summary>Move to another feature<\/summary>/);
  assert.match(html, /trial-0001<\/button>\s*<span>Trial<\/span>\s*<span>Full process<\/span>\s*<span class="state tone-quiet">Plan ready for you<\/span>\s*<span title="8 min working, 1 h waiting">1 h 8 min in total<\/span>/);
  assert.doesNotMatch(html, /Work has not started|Started <time|waiting so far/);
  assert.doesNotMatch(html, /Can also read/);
  assert.match(render(undefined, undefined, 'done'), /<header class="page-head task-heading">[\s\S]*?class="state tone-quiet">Done<\/span>[\s\S]*?<\/header>/);
  assert.match(render(undefined, undefined, 'done', ['other']), /<span>Can also read: Other project<\/span>/);
  const merge = render(undefined, undefined, 'stuck', undefined, { checks: { passed: ['Tests'] } });
  assert.match(merge, /data-stage-state="wait"[\s\S]*Merge ready for your review[\s\S]*href="#merge-review">Merge review/);
  assert.doesNotMatch(merge, /This may be fixed now/);
  assert.doesNotMatch(render(undefined, undefined, 'stuck', undefined, { checks: { passed: [] } }), /passed its checks/);
  const pictures = render(undefined, undefined, 'decision', undefined, undefined, 'Refresh the visual-test pictures');
  assert.match(pictures, /Refreshing visual-test pictures is your step.*cd client && npm run test:visual:update.*Then close this task/);
  for (const title of ['Update search layout; screenshots attached', 'Update unit snapshots'])
    assert.doesNotMatch(render(undefined, undefined, 'decision', undefined, undefined, title), /your step/);
  assert.equal(picturesTask('Refresh the Data Integrity visual-test pictures'), true);
});

test("the owner's turn shows one action area under the stepper", async () => {
  const source = await readFile(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  const store = { pending: new Map(), drafts: new Map(), errors: new Map(), answers: new Map() };
  const actionsHtml = runInNewContext(source.slice(source.indexOf('function actionsFor('), source.indexOf('function tryHtml(')) +
    source.slice(source.indexOf('function questionsHtml('), source.indexOf('function agentNote(')) + '; actionsHtml',
    { stopAdvice, planRiskActions, planQuestion, store, esc, decisionRows, mergeReady, current: {}, retryNote, buildBox: () => ({}) });
  const notice = 'Your local Develop has uncommitted changes, so Foreman left it alone. Pull when ready.';
  const howTo = '<section><h2>How to test it yourself</h2></section>';
  const empty = () => '';
  const render = (state: string, extra = {}, tryArea = '', localNotice = notice) => {
    const data = { task: { id: 'trial-0001', project: 'trial', state, current_stage: 'You',
      stages: [{ name: 'You', state: 'waiting on you', waiting_ms: 9 * 86400000, label: 'Waiting for you to continue.' }], ...extra },
      latest_events: [{ type: 'landing-local', text: localNotice }, { type: 'done', text: 'Landed.' }] };
    return taskTop({ data, project: { local_base: { text: localNotice } } }, {
      actionsHtml, esc, md: empty, projectName: String, stateWord: String, stateClass: () => 'wait tone-wait',
      statusSentence: (t: any) => t.decision?.headline || '', backlogControls: empty, reviewFindings: empty, folderPath: empty, agentNote: empty,
      taskLinks: empty, taskEditor: empty, featureControls: '', breadcrumb: '', updateHint: '', afterStatus: howTo, tryArea,
      activeRounds: [], reviewGate: null, latestRetry: null, live: false,
      categoryControls: '', trialBadge: '', imagePreview, tnum: String,
    });
  };
  const ready = render('ready');
  assert.equal(ready.match(/class="card stack action-area"/g)?.length, 1);
  assert.match(ready, /data-stage-rail[\s\S]*?<\/section>\s*<section class="card stack action-area" data-turn>[\s\S]*?Ready for you to check/);
  assert.match(ready, /class="primary" data-act="accept"[\s\S]*?Ask for changes[\s\S]*?<summary>More<\/summary>[\s\S]*?data-act="cancel"[\s\S]*?<\/section>\s*<section><h2>How to test it yourself/);
  assert.match(ready, /<p class="hint">Check the result, then choose Accept and land or Ask for changes\.<\/p>\s*<div class="action-bar">[\s\S]*?<\/details>\s*<\/div>[\s\S]*?<div class="stage-side">/);
  const css = await readFile(new URL('../src/ui/styles.css', import.meta.url), 'utf8');
  assert.match(css, /, #nav \.count,[^{]+\{[^}]*background: var\(--wait\)/);
  assert.match(css, /\.action-area\[data-turn\]:not\(:has\([^)]*\.decision-options\)\) \.action-bar \{\s*position: fixed/);
  assert.match(css, /:is\(\.action-bar, \.decision-options\) button\.quiet:not\(:disabled\) \{ border-color: var\(--button-line\); \}/);
  assert.match(css, /:is\(\.stage-side, \.action-more\) button\[data-act="cancel"\] \{ color: var\(--bad-ink\); \}/);
  assert.doesNotMatch(css, /\.action-more button\[data-act\][^{]*\{[^}]*color: var\(--bad-ink\)/);
  assert.doesNotMatch(ready, /tone-wait|Waiting for your approval/);
  const stuck = render('stuck', { needs_you_reason: 'Build failed.', stop_advice: 'Press Try again with a note because the failed check needs a correction.' });
  assert.equal(stuck.split('Press Try again with a note because the failed check needs a correction.').length - 1, 1);
  const decision = render('decision', { decision: { headline: 'Keep this report?', choices: [{ label: 'Keep the report', effect: 'Save it.' }] },
    stages: [{ name: 'Verify', state: 'done', label: 'Checks complete', checks: [{ key: 'reports', name: 'Report check', status: 'passed' }] },
      { name: 'You', state: 'waiting on you', waiting_ms: 9 * 86400000 }] });
  const questions = render('questions', planQuestions(['Which title?', {
    steps: ['Open the guide.', 'Tap Saved.'], question: 'Which page appears?', reason: 'The <launch> event has no page.',
  }]));
  for (const html of [ready, stuck, decision, questions]) {
    assert.match(html, /<p class="stage-current hint">Waiting on you for 9 days\.<\/p>\s*<div class="card stage-detail" hidden>/);
  }
  assert.match(stuck, /Why it is stuck<\/h2><div class="prose"><p>Build failed\.<\/p>[\s\S]*?class="primary" data-act="retry"/);
  assert.match(decision, /Your decision is needed[\s\S]*?class="rows decision-options"[\s\S]*?data-act="choose-0"[\s\S]*?<details class="adv" id="decision-checks"><summary>Checks so far<\/summary>[\s\S]*?Report check/);
  assert.equal(decision.split('Keep this report?').length - 1, 1);
  assert.doesNotMatch(decision, /class="primary" data-act=/);
  assert.match(questions, /Questions for you[\s\S]*?<textarea[\s\S]*?Send answers[\s\S]*?<summary>More/);
  assert.match(questions, /Which title\?<\/label>\s*<textarea/);
  assert.match(questions, /1\. Open the guide\.\n2\. Tap Saved\.\nWhich page appears\?<\/label>\s*<details class="adv"><summary>Why this is asked<\/summary><p[^>]*>The &lt;launch&gt; event has no page\.<\/p><\/details>\s*<textarea/);
  assert.match(render('ready', { feature_work: { action: 'try' } }, '<section id="try-it"></section>'),
    /action-area" data-turn>[\s\S]*?Try the feature[\s\S]*?<summary>More<\/summary>[\s\S]*?Close feature Try it[\s\S]*?id="try-it"/);
  assert.match(actionsHtml({ state: 'ready', kind: 'research' }, { stagePart: 'main', areaNotes: [] }), /class="primary" data-act="finish"[^>]*>Close this research/);
  const done = render('done');
  assert.match(done, /class="card stack action-area">\s*<h2>Your local branch was not updated<\/h2><div class="prose"><p>Your local Develop/);
  assert.doesNotMatch(done.slice(done.indexOf('class="card stack action-area"')), /action-bar|data-turn/);
  assert.doesNotMatch(done.slice(done.indexOf('id="task-latest"')), /uncommitted changes/);
  assert.match(done.slice(done.indexOf('id="task-latest"')), /Landed\./);
  assert.match(done, /uncommitted changes, so Foreman left it alone\. Pull it in your own folder when you are ready\./);
  for (const text of [
    'There is no local Develop branch.',
    "Your local Develop has commits that aren't on the remote, so Foreman left it alone. Push or reconcile it when ready.",
    'Your checkout has a merge, rebase or cherry-pick in progress, so Foreman left your local Develop alone. Finish it when ready.',
    'Your local Develop is checked out in another work folder, so Foreman left it alone. Pull there when ready.',
  ]) {
    const html = render('done', {}, '', text);
    assert.ok(html.includes(esc(text)));
    assert.doesNotMatch(html, /Pull it in your own folder/);
  }
});

test('a refused feature move keeps its destination, offers the exact fix and leaves Accept enabled', async () => {
  const task = { id: 'trial-0001', state: 'ready' };
  const data = { task, can_move_to_feature: true, task_features: [
    { name: 'Other feature', branch: 'feature/other', open: true },
    { name: 'Offline reading', branch: 'feature/offline', open: true },
  ] };
  const fix = { task: 'trial-0003', waits_on: 'trial-0002', after: [] };
  const reason = 'trial-0003 has already started.';
  const source = await readFile(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  const part = (start: string, end: string) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
  const actions = runInNewContext(part('function actionsFor(', 'function tryHtml(') +
    part('function actionsHtml(', 'function agentNote(') + '; actionsHtml', {
    stopAdvice, planRiskActions, esc: String, featuresModule: { acceptMoveNote }, current: { project: { try: [{}] } }, retryNote, buildBox: () => ({}),
    store: { pending: new Map(), drafts: new Map(), errors: new Map() },
  });
  const handlers = new Map<string, (event?: any) => Promise<void>>();
  const bind = (node: string, _type: string, handler: (event?: any) => Promise<void>) => handlers.set(node, handler);
  const root = { querySelector: (selector: string) => selector };
  const calls: unknown[] = [];
  let move: any;
  const setMove = (next: object) => { move = next; };
  const api = async (path: string, input: object) => {
    calls.push([path, input]);
    if (path.endsWith(task.id)) throw Object.assign(new Error(reason), { fix });
  };
  bindTaskFeature(root, bind, api, task.id, setMove, move);
  const submit = handlers.get('#task-feature-move')!({
    preventDefault() {}, submitter: { disabled: false },
    currentTarget: { elements: { namedItem: () => ({ selectedOptions: [{ value: 'feature/offline', label: 'Offline reading' }] }) } },
  });
  assert.match(taskFeatureControls(data, String, move), /disabled>Moving…<\/button>/);
  assert.match(actions(task, { stagePart: 'main', move }), /data-act="accept"[^>]*disabled[^>]*>Accept and land<\/button>.*Wait for the move to finish/);
  await submit;
  const refused = taskFeatureControls(data, String, move);
  assert.match(refused, /id="task-feature" open/);
  assert.match(refused, /value="feature\/offline" selected>Offline reading<\/option>\s*<\/select>\s*<p class="hint"[^>]*>trial-0003 has already started\.<\/p>/);
  assert.equal((refused.match(/id="task-feature-fix"/g) || []).length, 1);
  assert.match(refused, /Stop trial-0003 waiting on trial-0002<\/button>/);
  assert.match(actions(task, { stagePart: 'main', move }), /<button class="primary" data-act="accept" data-task="trial-0001"\s+aria-describedby="[^"]+">Accept and land<\/button>.*Accept and land sends this task to the project base/);
  bindTaskFeature(root, bind, api, task.id, setMove, move);
  await handlers.get('#task-feature-fix')!();
  assert.deepEqual(calls[1], ['/api/tasks/trial-0003', { method: 'PUT', body: { after: [], stop_waiting_on: 'trial-0002' } }]);
  assert.match(taskFeatureControls(data, String, move), /Wait removed\. Choose Move task again\./);
});

test('task rail shows running checks, owner actions, stuck reasons and skipped quick plans', () => {
  const rail = (state: string, current_stage: string, selected: string | null, overrides: Record<string, object> = {}, options = {}) => stageRail({
    state, current_stage,
    stages: ['Plan', 'Build', 'Verify', 'You', 'Ship'].map(name => ({
      name, holder: 'foreman', state: name === 'Plan' ? 'done' : 'not started',
      label: name === 'Plan' ? 'Done, took 1 min' : 'Not started', working_ms: 0, waiting_ms: 0, ...overrides[name],
    })),
  }, selected, { esc: String, ...options });

  const running = rail('running', 'Build', 'Verify', {
    Build: { state: 'in progress', label: 'Building', expected_ms: 120000 },
    Verify: { checks: [{ key: 'tests', name: 'Tests', status: 'running', duration_ms: 30000, remaining_ms: 60000 },
      { key: 'security', name: 'Security review', status: 'next', expected_ms: 23000 }] },
  });
  assert.equal((running.match(/data-task-stage=/g) || []).length, 5);
  assert.match(running, /class="stage-track stage-steps"/);
  assert.doesNotMatch(running, /class="stage-label"/);
  assert.match(running, /aria-current="step"\s+aria-label="Build, In progress\. About 2 min left"\s+title="In progress\. About 2 min left\. 0 min working, 0 min waiting\."[^>]*>\s*<strong>Build<\/strong>\s*<\/button>/);
  assert.match(running, /<\/div>\s*<p class="stage-current hint">About 2 min left<\/p>/);
  assert.match(running, /data-task-stage="Verify"[\s\S]*?aria-pressed="true"/);
  assert.match(running, /data-check-status="running">Running[\s\S]*?Tests[\s\S]*?1 min so far, about 1 min left/);

  assert.match(running, /Security review[\s\S]*?Usually under a minute/);

  const ready = rail('ready', 'You', null, {
    You: { state: 'waiting on you', holder: 'you', waiting_ms: 9 * 86400000, label: 'Waiting for your review.' },
  }, { controls: '<button class="primary">Accept</button>' });
  assert.match(ready, /data-task-stage="You"[\s\S]*?data-stage-state="wait" aria-pressed="true"/);
  assert.match(ready, /id="task-stage-you-panel" aria-labelledby="task-stage-you">[\s\S]*?Waiting on you for 9 days[\s\S]*?Yours[\s\S]*?Accept/);

  const approving = rail('plan-ready', 'Plan', null, {
    Plan: { state: 'waiting on you', holder: 'you', label: 'Plan ready' },
    Build: { expected_ms: 2400000 },
  }, { compact: true });
  assert.match(approving, /data-stage-state="wait" aria-pressed="false"[\s\S]*?Waiting for your approval<\/p>/);
  assert.match(approving, /data-task-stage="Build"[\s\S]*?aria-label="Build, About 40 min"/);
  assert.match(approving, /class="card stage-detail" hidden/);

  const stuck = rail('stuck', 'Verify', null, {
    Verify: { state: 'waiting on you', holder: 'you', label: 'Tests could not finish.' },
  }, { reason: 'Tests could not finish.', controls: '<button class="primary">Try again</button>' });
  assert.match(stuck, /data-task-stage="Verify"[\s\S]*?data-stage-state="failed" aria-pressed="true"/);
  assert.match(stuck, /class="stage-failure">Tests could not finish\.<[\s\S]*?Try again/);

  const quick = rail('running', 'Build', 'Plan', {
    Plan: { state: 'skipped', label: 'Skipped, quick change' },
    Build: { state: 'in progress', label: 'Build in progress' },
  });
  assert.match(quick, /data-task-stage="Plan"[\s\S]*?data-stage-state="idle" aria-pressed="true"[^>]*?Skipped, quick change[^>]*?data-skipped/);
  assert.match(quick, /id="task-stage-plan-panel" aria-labelledby="task-stage-plan">[\s\S]*?Not needed/);
  assert.match(quick, /<p class="stage-current hint">In progress<\/p>/);

  const landed = rail('done', 'Ship', null, Object.fromEntries(
    ['Plan', 'Build', 'Verify', 'You', 'Ship'].map(name => [name, { state: 'done', label: 'Done, took 1 min', working_ms: 60000 }]),
  ));
  assert.equal((landed.match(/data-stage-state="done"/g) || []).length, 5);
  assert.match(landed, /id="task-stage-ship-panel" aria-labelledby="task-stage-ship">[\s\S]*?1 min working/);
  assert.match(landed, /<p class="stage-current hint">Done, took 1 min<\/p>/);
  assert.match(landed, /id="task-stage-ship-panel" aria-labelledby="task-stage-ship">[\s\S]*?<p>Took 1 min\.<\/p>/);
  const recovered = rail('done', 'Ship', null, {
    Ship: { state: 'done', label: 'Done, took 31 min', working_ms: 31 * 60000,
      landed_at: '2026-12-22T18:00:00Z', landing_attempts: 2 },
  }).split('id="task-stage-ship-panel"')[1];
  assert.match(recovered, /<p>Landed .* in 2 attempts\.<\/p>/);
  assert.doesNotMatch(recovered, /Held by|Took 31 min/);
});

test('knowledge results group tasks first, render safe matches and disclose overflow', () => {
  const note = { kind: 'note', title: 'Reading notes', doc: 'reading.md', project: 'trial',
    href: '/p/trial/notes/reading.md', snippet: '<bird> guide', matches: [[1, 5]] };
  const task = { ...note, kind: 'task', title: 'Repair the guide', doc: 'task:trial-0001',
    href: '/t/trial-0001', state: 'stuck' };
  const reportTask = { ...task, doc: 'task:trial-0002', group: note.doc, title: 'Research question', state: 'done' };
  const { html, count } = searchResults([reportTask, note, task, ...Array(4).fill(note)], {
    esc: (value: string) => value.replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
    projectName: () => 'Trial',
    pdot: () => '<span class="pdot" aria-hidden="true"></span>',
  });

  assert.match(html, /<h2>Tasks<\/h2>[\s\S]*<span>trial-0001<\/span> Repair the guide<\/a>[\s\S]*class="state bad">Stuck[\s\S]*<h2>Notes and research<\/h2>/);
  assert.match(html, /&lt;<strong class="search-match">bird<\/strong>&gt; guide/);
  assert.match(html, /class="pdot" aria-hidden="true"><\/span> Trial/);
  assert.equal(count, 2);
  assert.equal(html.match(/href="\/p\/trial\/notes\/reading.md"/g)?.length, 1);
  assert.doesNotMatch(html, /Research question/);
  assert.match(html, /<details class="adv"><summary>Show 4 more passages<\/summary><p class="sub">/);
});

test('task stops explain the failure or question and fill only a recommendation backed by history', async () => {
  const source = await readFile(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  const part = (start: string, end: string) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
  const actions = runInNewContext(part('function actionsFor(', 'function tryHtml(') +
    part('function actionsHtml(', 'function agentNote(') + '; actionsHtml', {
    stopAdvice, planRiskActions, esc: String, decisionRows, mergeReady, retryNote, current: null, buildBox: () => ({}), store: { pending: new Map(), drafts: new Map(), errors: new Map() },
  });
  const render = (task: any, reason: string, recommendation: object | null) => {
    const stop = taskStop(task, recommendation, reason);
    const stage = { name: 'Verify', state: 'waiting on you', label: reason, holder: 'you' };
    return stageRail({ ...task, stages: [{ ...stage, checks: [{ key: 'tests', name: 'Tests', status: 'failed' }] }],
      current_stage: stage.name }, null, {
      esc: String, stop, controls: actions(task, { stop, stagePart: 'main' }),
      reason: undefined, activity: undefined, live: false, runningActions: undefined, labelFor: undefined,
    });
  };
  const failure = { id: 'demo-0001', state: 'stuck', stop_advice: 'Press Try again because this choice helped in 3 of the last 4 similar stops.', gates: [{ name: 'Tests', status: 'failed', rounds: 2,
    detail: 'The offline guide disappeared.' }] };
  const stuck = render(failure, 'The download check stopped.', { key: 'retry', recovered: 3, total: 4 });
  assert.match(stuck, /data-stage-state="failed"[\s\S]*?The download check stopped/);
  assert.match(stuck, /Tests did not pass after 2 fix attempts.*The offline guide disappeared/);
  assert.match(stuck, /data-check-status="failed">Failed/);
  assert.match(stuck, /Press Try again because.*3 of the last 4/);
  assert.match(stuck, /class="primary" data-act="retry"/);
  assert.equal((stuck.match(/class="primary"/g) || []).length, 1);
  assert.match(stuck, /class="quiet" data-act="cancel"/);

  const question = { id: 'demo-0002', state: 'decision', decision: { choices: [{ label: 'Keep the old guide', effect: 'Show its date' }] } };
  const decision = render(question, 'What should readers see during a download?', { key: 'choose-0', recovered: 3, total: 3 });
  assert.match(decision, /data-stage-state="wait"[\s\S]*?What should readers see/);
  assert.match(decision, /class="primary" data-act="choose-0"[^>]*>Keep the old guide/);
  const noHistory = render(question, 'What should readers see?', null);
  assert.doesNotMatch(noHistory, /No recommendation yet|class="primary"/);
  const stuckWithoutHistory = render({ ...failure, stop_advice: '' }, 'The download check stopped.', null);
  assert.doesNotMatch(stuckWithoutHistory, /Press /);
  assert.doesNotMatch(stuckWithoutHistory, /class="primary"/);

  question.decision.choices.push({ label: 'Show progress', effect: 'Wait for the download' });
  const optionRows: string[] = [], areaNotes: string[] = [];
  const stop = taskStop(question, { key: 'choose-1', recovered: 2, total: 3 }, 'What should readers see?');
  const bar = actions(question, { areaNotes, optionRows, stop, stagePart: 'main' });
  assert.match(optionRows[0], /<li><div><strong>Show progress<\/strong>[^<]*<span class="hint">Recommended[\s\S]*?Wait for the download[\s\S]*?2 of the last 3 similar stops[\s\S]*?class="primary" data-act="choose-1"[\s\S]*?>Choose this<\/button><\/li><li><div><strong>Keep the old guide/);
  assert.doesNotMatch(bar, /data-act="choose-\d+"|class="primary"/);
  assert.doesNotMatch(areaNotes.join(''), /<strong>Show progress<\/strong>:|Keep the old guide/);
});

test('image previews retain the original source and are labeled buttons', () => {
  const html = imagePreview('/api/image?file=a&version=2', 'Before "home".png');
  assert.match(html, /^<button type="button" class="image-preview" data-image-preview /);
  assert.match(html, /title="View at original size"/);
  assert.match(html, /aria-label="View Before &quot;home&quot;\.png at original size"/);
  assert.match(html, /src="\/api\/image\?file=a&amp;version=2"/);
});

test('Settings opens the section in the address and writes the section when selected', async () => {
  const source = await readFile(new URL('../src/ui/page-settings.js', import.meta.url), 'utf8');
  const sections = source.match(/^const sections = \{[\s\S]*?^\};/m);
  const mountCall = source.match(/^\s*(mountSettingsSections\(root, location, history, .*\));$/m);
  assert.ok(sections && mountCall, 'Settings declares its sections and mounts them');
  const mount = runInNewContext(`${sections[0]}\n(root, location, history) => ${mountCall[1]}`, { mountSettingsSections });
  const elements = new Map();
  const root = { querySelector(selector: string) {
    if (!elements.has(selector)) {
      const attributes = new Map();
      elements.set(selector, { hidden: false, attributes, setAttribute: attributes.set.bind(attributes), removeAttribute: attributes.delete.bind(attributes) });
    }
    return elements.get(selector);
  }};
  const address = { search: '?section=mac', hash: '' };
  const navigation = { replaceState(_state: unknown, _title: string, url: string) {
    address.search = new URL(url, 'http://localhost').search;
  }};
  mount(root, address, navigation);
  assert.equal(root.querySelector('#settings-mac').hidden, false);
  assert.equal(root.querySelector('#settings-appearance').hidden, true);
  root.querySelector('.settings-nav').onclick({ target: { closest: () => ({ dataset: { section: 'agents' } }) } });
  assert.equal(address.search, '?section=agents');
  assert.equal(root.querySelector('#settings-mac').hidden, true);
  assert.equal(root.querySelector('#settings-agents').hidden, false);
  assert.equal(root.querySelector('[data-section="agents"]').attributes.get('aria-current'), 'page');
  mount(root, { search: '', hash: '#health' }, navigation);
  assert.equal(root.querySelector('#settings-data').hidden, false);
  mount(root, { search: '', hash: '#providers' }, navigation);
  assert.equal(root.querySelector('#settings-agents').hidden, false);
});

test('Settings asks before replacing a secret or turning off start at login', async () => {
  let answer = false, asked = 0;
  const ask = async () => { asked++; return answer; };
  assert.equal(await confirmRegenerate(false, ask), true);
  assert.equal(asked, 0);
  assert.equal(await confirmRegenerate(true, ask), false);
  answer = true;
  assert.equal(await confirmRegenerate(true, ask), true);
  assert.equal(asked, 2);

  const input = { type: 'checkbox', checked: true, reportValidity: () => true, onchange: async () => {} };
  const status = { textContent: '', className: 'hint' };
  const writes: boolean[] = [];
  bindSetting(input, settingSaves(status, {}), (enabled: boolean) =>
    confirmLoginOff(enabled, ask, (next: boolean) => writes.push(next)));
  answer = false;
  input.checked = false;
  await input.onchange();
  assert.deepEqual(writes, []);
  assert.equal(input.checked, true);
  assert.match(status.textContent, /Start at login is still on/);
  assert.equal(status.className, 'hint');
  answer = true;
  input.checked = false;
  await input.onchange();
  assert.deepEqual(writes, [false]);
  assert.equal(status.className, 'hint saved');
  input.checked = true;
  await input.onchange();
  assert.deepEqual(writes, [false, true]);
  assert.equal(asked, 4);

  const page = await readFile(new URL('../src/ui/page-settings.js', import.meta.url), 'utf8');
  assert.match(page, /if \(!await confirmRegenerate\(this\.data\.proxy_secret_set, \(\) => confirmAction\([\s\S]*?return;\s*const .*? = await api\("\/api\/settings\/proxy-secret"/);
  assert.match(page, /field\("login-toggle", "mac", enabled => confirmLoginOff\(enabled, \(\) => confirmAction\(/);
});

test('Project settings give every existing field one home across six sections', async t => {
  const ui = new URL('../src/ui/', import.meta.url);
  const [page, fields, setup] = await Promise.all(['page-project-settings.js', 'project-fields.js', 'setup.js'].map(file => readFile(new URL(file, ui), 'utf8')));
  const stripImports = (source: string) => source.replace(/^import .*$/gm, '').replace(/^export /gm, '');
  const render = runInNewContext([
    stripImports(fields),
    stripImports(setup.slice(setup.indexOf('const esc'), setup.indexOf('export function setupProject('))),
    page.slice(page.indexOf('const sections ='), page.indexOf('export const projectSettings')),
    'const setupModule = { retentionField }; ({ projectPanels, projectFields, sections, anchors })',
  ].join('\n'), {
    store: { overview: {} }, pcOf: () => 'blue', PROJECT_COLORS: ['blue'], testFileLimits: [1, 2],
    jiraKeys: () => [], modelRuleFields: () => '<select id="mr-research-a"></select>', folderPath: String, projectTeamField,
  });
  const project = { id: 'atlas', name: 'Bird Atlas', base: 'main' };
  const branches = ['main', 'next'];
  const html = render.projectPanels(project, branches, '/tmp/atlas');
  assert.match(html, /Enter one extra command per line[\s\S]*id="check-patterns"[\s\S]*Type checks do not wait for other checks and still follow CPU and memory limits/);
  const ids = (markup: string) => [...markup.matchAll(/ id="([^"]+)"/g)].map(([, id]) => id);
  const expected = {
    basics: ['pf-name', 'pf-base', 'pf-keep-local', 'pf-color-label'],
    checks: ['pf-g-types', 'pf-g-tests', 'pf-build-enabled', 'pf-g-sens'],
    release: ['pf-try', 'pf-release', 'pf-release-checks', 'pf-release-style', 'pf-exports'],
    connections: ['pf-jira-connection', 'pf-jira', 'pf-tg-connection'],
    agents: ['pf-agent', 'pf-quick-lines', 'pf-plan-critic', 'pf-research-web', 'pf-research-team', 'project-model-table', 'project-tuning', 'kind-models'],
    preparation: ['pf-setup-review', 'pf-packages', 'pf-share', 'pf-rules'],
  };
  const nav = settingsNav(render.sections, 'Project settings sections');
  for (const [section, fields] of Object.entries(expected)) {
    assert.match(nav, new RegExp(`data-section="${section}" aria-controls="settings-${section}"`));
    const panel = html.split(`id="settings-${section}"`)[1].split('<section class="stack settings-panel"')[0];
    const controls = ids(panel);
    let previous = -1;
    for (const field of fields) {
      const index = controls.indexOf(field);
      assert.ok(index > previous, `${field} is in order in ${section}`);
      previous = index;
    }
  }
  const placed = ids(html);
  for (const id of ids(render.projectFields(project, branches)).filter(id => id !== 'pf-adv')) {
    assert.equal(placed.filter(value => value === id).length, 1, id);
  }
  assert.match(html, /Build number source[\s\S]*Xcode project version, then the BUILD file/);
  await t.test('the release launch setup link opens its details in Checks', async () => {
    assert.equal(render.anchors['#release-launch'], 'checks');
    const checks = html.split('id="settings-checks"')[1].split('<section class="stack settings-panel"')[0];
    assert.match(checks, /<details class="adv" id="release-launch"[\s>]/);
    const checkbox = /<input type="checkbox" id="pf-release-launch-check" role="switch"[^>]*>/;
    assert.match(checks, checkbox);
    assert.doesNotMatch(checks.match(checkbox)![0], /\bchecked\b/);
    const enabled = render.projectPanels({ ...project, release_launch_check: true }, branches, '/tmp/trial');
    assert.match(enabled.match(checkbox)?.[0] ?? '', /\bchecked\b/);
    const task = await readFile(new URL('page-task.js', ui), 'utf8');
    assert.match(task, /const visibleGates = .*\.filter\(g => g\.key !== "launch" \|\| this\.project\?\.release_launch_check === true\)/);
    assert.match(task, /checks: .*checkList\(visibleGates,/);
    assert.match(task, /if \(!localSkip && flags.size === 1 && !t.gates\?\.some\(g => g.key === "launch"\)\) return;/);
    const builds = await readFile(new URL('../src/server/builds.ts', import.meta.url), 'utf8');
    assert.match(builds, /release_launch_check: project.release_launch_check/);
    const openAnchor = page.match(/if \(Object\.hasOwn\(anchors, location\.hash\)\) \{[\s\S]*?\n      \}/)?.[0];
    assert.ok(openAnchor);
    const details = { open: false, scrollIntoView() {}, closest: (selector: string) => selector === 'details' ? details : null };
    runInNewContext(openAnchor, { anchors: render.anchors, location: { hash: '#release-launch' }, document: {
      getElementById: (id: string) => id === 'release-launch' ? details : null,
    } });
    assert.equal(details.open, true);
  });
});

test('Project settings shows one optional file pattern list for each extra check', async () => {
  const source = await readFile(new URL('../src/ui/page-project-settings.js', import.meta.url), 'utf8');
  const patterns = { innerHTML: '', querySelectorAll: () => [] };
  const tests = { value: 'node --test {files}' }, full = { value: '' };
  const form = { querySelector: (id: string) => id === '#pf-g-tests' ? tests : full };
  const project = { check_files: [{ command: ' browser ', files: ['client/', '*.css'] }] };
  const render = runInNewContext(source.slice(source.indexOf('const renderPatterns ='), source.indexOf('      renderPatterns();')) + 'renderPatterns', {
    form, fullSuite, patterns, project, commands: { value: 'browser\nlint\n  node --test ' }, esc: String, layoutSettingRows() {},
  });
  render();
  assert.equal(patterns.innerHTML.match(/Run while working only when these files change/g)?.length, 2);
  assert.match(patterns.innerHTML, /data-command="browser"[^>]*>client\/\n\*\.css<\/textarea>/);
  assert.match(patterns.innerHTML, /data-command="lint"[^>]*><\/textarea>/);
  assert.match(patterns.innerHTML, /Tests setting handles the full test suite <code>node --test/);
  full.value = ' browser ';
  render();
  assert.doesNotMatch(patterns.innerHTML, /data-command="browser"/);
  assert.match(patterns.innerHTML, /data-command="node --test"/);
  full.value = '';
  project.check_files = [];
  render();
  assert.doesNotMatch(patterns.innerHTML, /client\/\n\*\.css/);
});

test('Project settings save the base and quick lane separately, and Undo only the last edit', async () => {
  const source = await readFile(new URL('../src/ui/page-project-settings.js', import.meta.url), 'utf8');
  const bindProjectForm = runInNewContext(source.slice(source.indexOf('const same =')) + '\nbindProjectForm', {
    panelSaves, queueMicrotask, store: { overview: {} },
  });
  const status = { textContent: '' };
  const undo = { hidden: true, disabled: false, onclick: async () => {} };
  const feedback = { querySelector: (selector: string) => selector === '[data-save-status]' ? status : undo };
  const row = { after() {}, closest: (selector: string) => selector === '.settings-panel' ? { hidden: false } : null };
  const field = (id: string, value: string) => ({
    id, value, type: 'text', dataset: {}, closest: (selector: string) => selector === '.setting-row' ? row : null,
    reportValidity: () => true, focus() {},
  });
  const base = field('pf-base', 'main'), lines = field('pf-quick-lines', '40');
  const handlers = new Map<string, Function>();
  const form = {
    isConnected: true,
    querySelectorAll: (selector: string) => selector.startsWith('input') ? [base, lines] : [],
    addEventListener: (type: string, handler: Function) => handlers.set(type, handler),
  };
  const read = () => ({ base: base.value, fast_lane: { off: false, lines: Number(lines.value), files: 3 }, jira: null });
  const writes: unknown[] = [];
  let saved = read();
  bindProjectForm(form, read, async (body: Partial<ReturnType<typeof read>>) => {
    writes.push(JSON.parse(JSON.stringify(body)));
    saved = { ...saved, ...body };
  }, feedback, {});
  const edit = async (input: ReturnType<typeof field>, value: string) => {
    input.value = value;
    handlers.get('change')!({ target: input });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(status.textContent, 'Saved');
  };
  await edit(base, 'next');
  await edit(lines, '55');
  assert.equal(saved.base, 'next');
  assert.equal(saved.fast_lane.lines, 55);
  assert.equal(undo.hidden, false);
  await undo.onclick();
  assert.deepEqual(writes, [
    { base: 'next' }, { fast_lane: { off: false, lines: 55, files: 3 } }, { fast_lane: { off: false, lines: 40, files: 3 } },
  ]);
  assert.equal(base.value, 'next');
  assert.equal(lines.value, '40');
  assert.equal(status.textContent, 'Restored');
});

test('Context switches between four flat lists and updates the waiting count and prompt skills', async t => {
  const source = await readFile(new URL('../src/ui/page-context.js', import.meta.url), 'utf8');
  const receives = ['Project rules', 'Shared rules', 'Notes index', 'Skills index'].map(label => ({
    label, path: label, bytes: label === "Project rules" ? 8193 : 40, lines: 1,
  }));
  const data = {
    rules: { managed: '', whole: '', path: 'AGENTS.md', whole_lines: 0 }, receives, rule_budget_kb: { shared: 8, project: 8 }, scorecard: [],
    context_trend: { now: { rules: 7987, notes: 20, spec: 2048 }, before: undefined as object | undefined, results: null as (number | null)[][] | null },
    note_activity: [{ file: 'offline.md', count: 2, retiring_soon: true }],
    note_metrics: {
      before: { runs: 4, chars_per_prompt: 160, opened_runs: 1, tokens_per_day: 40 },
      after: { runs: 4, chars_per_prompt: 80, opened_runs: 2, tokens_per_day: 20 },
    },
    skills: [{ name: 'offline-reading', enabled: false, problems: [], scope: 'project', used: 0, recent_runs: 2 }],
  };
  const status = { next_automatic: { due: true }, last_finished: '2026-11-25T12:00:00Z' };
  const proposal = { id: 'a1', title: 'Check downloads', why: 'Keep the last copy.', path: 'AGENTS.md', before: 'Before', after: 'After', status: 'open', kind: 'rules-file' };
  Object.assign(proposal, { evidence_tasks: [{ id: 'trial-1', title: 'Downloads', count: 1, signals: ['review'] }] });
  let proposals = [proposal], html = '', focused = '';
  let evidenceOpen = false, ownerAction = false;
  const renderedDiff: { options?: { after: string } } = {};
  const handlers = new Map<string, Function>();
  const body = {
    addEventListener: (name: string, handler: Function) => handlers.set(name, handler),
    querySelectorAll: () => [],
  };
  const details = { open: true, dataset: { proposalChange: proposal.id }, querySelector: () => ({ hasChildNodes: () => false }) };
  const context = runInNewContext(source.slice(source.indexOf('const tabs')).replace('export const context', 'const context') + '\ncurrent = context; context;', {
    adoptedSuggestions, suggestionEvidence, suggestionForFile,
    contextNotes, ago, when, tokens, clearTimeout, view: {}, esc: (s: unknown) => String(s ?? ''), projectName: String, trail: () => '', projectNav: () => '',
    document: { getElementById: (id: string) => id === 'context-body' ? body : id === 'proposal-diff-a1' ? details : id.startsWith('context-tab-') ? { focus: () => { focused = id; } } : null },
    patch: (_: unknown, markup: string) => {
      if (evidenceOpen && !ownerAction && !markup.includes('id="context-evidence-a1"')) return;
      html = markup;
    },
    mountDiff: (_: unknown, options: { after: string }) => { renderedDiff.options = options; },
    api: async (path: string, init?: { body: { enabled: boolean } }) => {
      if (path.endsWith('/context')) return data;
      if (path.endsWith('/improve')) return status;
      if (path.endsWith('/proposals')) return { proposals };
      if (path.endsWith('/evaluate')) return { evaluation: null };
      if (path === '/api/proposals/a1/approve') { proposals = []; return { proposal }; }
      assert.equal(path, '/api/projects/trial/skills/offline-reading/enabled');
      data.skills[0].enabled = init!.body.enabled;
    },
  });
  const shell = await readFile(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  const route = runInNewContext('({' + shell.slice(shell.indexOf('  context: {'), shell.indexOf('  search: lazyPage')) + '}).context');
  context.module = { refresh: context.refresh };
  context.refresh = route.refresh;
  const paint = context.paint.bind(context);
  context.paint = (action = false) => {
    ownerAction = action;
    try { paint(); } finally { ownerAction = false; }
  };
  const active = (id: string) => {
    assert.equal([...html.matchAll(/role="tabpanel"[^>]*>/g)].filter(([tag]) => !tag.includes(' hidden')).length, 1);
    assert.match(html, new RegExp('id="context-panel-' + id + '"[^>]*tabindex="0">'));
    assert.match(html, new RegExp('id="context-tab-' + id + '"[^>]*aria-selected="true"[^>]*tabindex="0"'));
    return html.split('id="context-panel-' + id + '"')[1].split(/<div class="context-panel|<section class="card/)[0];
  };
  const button = {};
  const tabTarget = (id: string) => ({ closest: () => ({ dataset: { contextTab: id } }) });
  await context.load({ p: 'trial' });
  assert.match(html, /class="context-waiting">Waiting for you \(1\)/);
  const trend = () => html.split('<h2>Is the context getting better?</h2>')[1].split('</section>')[0];
  const trendRows = () => [...trend().matchAll(/<li><strong>([^<]*)<\/strong><div><\/div><span class="meta">([^<]*)<\/span><\/li>/g)].map(([, label, value]) => `${label}: ${value}`);
  assert.deepEqual(trendRows(), ['Rules: 7.8 KB', 'Notes in use: under 0.1 KB', 'Spec: 2 KB']);
  assert.equal(trend().match(/Comparison starts after 30 days of readings\./g)?.length, 1);
  assert.equal(trend().match(/Not enough tasks yet/g)?.length, 1);
  Object.assign(data.context_trend, { before: { rules: 9421, notes: 1024, spec: 2048 }, results: [[2e6, 1e6], [2, 1.25], [null, 0]] });
  context.selectTab('waiting');
  assert.deepEqual(trendRows(), ['Rules: 7.8 KB, was 9.2 KB', 'Notes in use: under 0.1 KB, was 1 KB', 'Spec: 2 KB, was 2 KB',
    'Tokens per task: 1.0M, was 2.0M', 'Fix rounds: 1.3, was 2']);
  assert.doesNotMatch(trend(), /Comparison starts/);
  assert.equal(trend().match(/Not enough tasks yet/g)?.length, 1);
  data.context_trend.results![2] = [1, 0];
  context.selectTab('waiting');
  assert.equal(trendRows().at(-1), 'Missed requirements: 0, was 1');
  assert.doesNotMatch(trend(), /Not enough tasks yet/);
  assert.match(active('waiting'), /Check downloads[\s\S]*Keep the last copy[\s\S]*<summary[^>]*>View change<\/summary>[\s\S]*>Approve<.*class="quiet"[^>]*>Reject</);
  assert.deepEqual([renderedDiff.options], [undefined]);
  await handlers.get('toggle')!({ target: details });
  assert.equal(renderedDiff.options?.after, 'After');
  await t.test('a background refresh holds the row while its evidence is open', async () => {
    assert.match(active('waiting'), /id="context-evidence-a1"/);
    evidenceOpen = true;
    proposals = [];
    await context.refresh();
    assert.match(active('waiting'), /id="context-evidence-a1"/);
    assert.match(html, /Waiting for you \(1\)/);
    proposals = [proposal];
    await context.refresh();
  });
  await t.test('approval removes the row with open evidence and confirms the change', async () => {
    await context.act('approve', 'a1', false, button);
    assert.equal(details.open, false);
    assert.match(active('waiting'), /Nothing is waiting for you/);
    assert.doesNotMatch(active('waiting'), /Check downloads|Approving…/);
    assert.match(html, /tabindex="0">Waiting for you \(0\)/);
    assert.match(html, /id="context-notice"[^>]*>Approved\./);
    evidenceOpen = false;
  });

  handlers.get('keydown')!({ target: tabTarget('waiting'), key: 'ArrowRight', preventDefault() {} });
  assert.equal(focused, 'context-tab-rules');
  for (const label of ['Project rules', 'Shared rules', 'Notes list', 'Skills list', 'Hand-off files blocked']) assert.ok(active('rules').includes(label));
  assert.match(active('rules'), /About 10 tokens/);
  assert.match(active('rules'), /Project rules<.*8 KB budget[\s\S]*Over budget/);
  assert.equal(active('rules').match(/Over budget/g)?.length, 1);
  assert.match(active('rules'), /No skills are enabled/);
  assert.doesNotMatch(active('rules'), /<strong>Map list<\/strong>|Project map and refresh dates/);
  assert.match(active('rules'), /Preview frequently opened notes[\s\S]*Planning and coding can still receive notes matched to the task/);

  handlers.get('click')!({ target: tabTarget('notes') });
  assert.match(active('notes'), /<p class="hint">The notes list averaged 80 characters per prompt and about 20 tokens per day\. Agents opened a note in 50% of runs \(2 of 4\)\.<\/p>\s*<ul class="rows flat context-rows">/);
  assert.match(active('notes'), /offline\.md[\s\S]*data-context-action="keep-note"[\s\S]*Opened in 2 runs/);
  handlers.get('keydown')!({ target: tabTarget('notes'), key: 'End', preventDefault() {} });
  assert.match(active('skills'), /role="switch" aria-checked="false"[^>]*>Off</);
  const enabling = context.act('enabled', 'offline-reading', true, button);
  assert.match(active('skills'), /role="switch" aria-checked="false"[^>]*disabled>Saving…</);
  await enabling;
  assert.match(active('skills'), /role="switch" aria-checked="true"[^>]*>On</);
  Object.assign(data, { notesIndex: 'offline.md: Offline reading', map_trial_off: { with: 15, without: 16 }, map_on: true });
  context.selectTab('rules');
  assert.match(active('rules'), /Enabled skills: offline-reading/);
  assert.match(active('rules'), /Preview frequently opened notes[\s\S]*offline\.md: Offline reading/);
  assert.doesNotMatch(active('rules'), /turned the map off|The map is back on/);
  assert.match(html, /<h2 id="context-review-title">Review this project<\/h2>[\s\S]*Last review finished[\s\S]*next automatic review is due now[\s\S]*<\/section>$/);

  Object.assign(data, { receives: [], note_activity: [], skills: [] });
  data.note_metrics.after.runs = 0;
  for (const [id, empty] of [['rules', 'Prompt costs are unavailable'], ['notes', 'No active notes'], ['skills', 'No skills found']]) {
    context.selectTab(id);
    assert.ok(active(id).includes(empty));
  }
  context.selectTab('notes');
  assert.match(active('notes'), /<p class="hint">Waiting for measured runs\.<\/p>\s*<p class="empty">No active notes/);
});

test('project settings show Jira tickets only when Jira is connected', async () => {
  const source = await readFile(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function paintProjectConnections(');
  const end = source.indexOf('\nasync function paintJiraPicker(', start);
  const elements = new Map<string, { dataset: Record<string, string>; hidden: boolean; innerHTML: string; addEventListener(): void }>();
  const getElementById = (id: string) => {
    if (!elements.has(id)) elements.set(id, { dataset: {}, hidden: false, innerHTML: '', addEventListener() {} });
    return elements.get(id)!;
  };
  let configured = false;
  const disclosure = { open: false };
  let botConnected = false;
  let saveBot: (event: { target: object }) => Promise<void>;
  const projects: { id: string; name: string }[] = [];
  const paint = runInNewContext(source.slice(start, end) + '; paintProjectConnections', {
    document: { getElementById },
    api: async (path: string) => {
      if (path === '/api/projects/demo/telegram' && !botConnected) throw new Error('Connection failed');
      if (path === '/api/projects/peer/connections') return { jira: { configured: true, site: 'https://peer.atlassian.net' }, telegram: { configured: true, bot_username: 'peer_bot' } };
      if (!path.endsWith('/connections')) return { projects };
      return { jira: configured ? { configured, site: 'example.atlassian.net', email: 'jira@example.test' } : { configured },
        telegram: { configured: botConnected, bot_username: 'demo_bot', pairing_code: '123456' } };
    },
    patch(el: { innerHTML: string }, html: string) {
      if (el === getElementById('pf-tg-connection') && disclosure.open) return;
      el.innerHTML = html;
    },
    bind(el: object, type: string, handler: typeof saveBot) {
      if (el === getElementById('tg-save')) saveBot = handler;
    },
    esc,
    projectName: String,
  });
  await paint('demo');
  assert.equal(getElementById('pf-jira-tickets').hidden, true);
  const jira = getElementById('pf-jira-connection'), telegram = getElementById('pf-tg-connection');
  assert.match(jira.innerHTML, /id="j-site"/);
  assert.match(telegram.innerHTML, /id="tg-token"/);
  assert.doesNotMatch(jira.innerHTML + telegram.innerHTML, /<details|Use this connection/);
  projects.push({ id: 'peer', name: 'Field Guide' });
  await paint('demo');
  assert.match(jira.innerHTML, /<option value="peer">Field Guide \(peer\.atlassian\.net\)<\/option>.*Use this connection.*<details class="adv"><summary>Connect a different Jira site<\/summary>.*id="j-site".*id="j-email".*id="j-token".*<\/details>/s);
  assert.match(telegram.innerHTML, /<option value="peer">Field Guide \(@peer_bot\)<\/option>.*Use this connection.*<details class="adv"><summary>Connect a different Telegram bot<\/summary>.*id="tg-token".*<\/details>/s);
  configured = true;
  await paint('demo');
  assert.equal(getElementById('pf-jira-tickets').hidden, false);
  assert.doesNotMatch(jira.innerHTML, /Use this connection|id="j-site"/);
  disclosure.open = true;
  const button = { closest: () => ({ querySelector: () => disclosure }) };
  await saveBot!({ target: button });
  assert.equal(disclosure.open, true, 'failed saves leave the manual fields open');
  botConnected = true;
  await saveBot!({ target: button });
  assert.match(telegram.innerHTML, /\/pair 123456.*Check pairing.*Disconnect Telegram/s);
});

test('page modules are imported by the shell and use exported helpers', async () => {
  const ui = new URL('../src/ui/', import.meta.url);
  const shell = await readFile(new URL('app.js', ui), 'utf8');
  const names = (list: string) => list.split(',').map(name => name.trim()).filter(Boolean);
  const exports = new Set(names(shell.match(/^export\s*\{([^}]*)\}/m)![1]));
  for (const name of ['chat', 'setup', 'build-errors', 'insights', 'features', 'diff', 'conflicts']) {
    assert.ok(!shell.split('\n').some(line => line.startsWith('import ') && line.includes(`"./${name}.js"`)));
  }
  const imports = [...shell.matchAll(/import\(["']\.\/([^"']+)["']\)/g)].map(match => match[1]);
  for (const file of (await readdir(ui)).filter(file => /^page-.*\.js$/.test(file))) {
    if (file === 'page-plan-approval.js') {
      const rail = await readFile(new URL('stage-rail.js', ui), 'utf8');
      assert.match(rail, /from "\.\/page-plan-approval\.js"/);
      assert.match(shell, /import \{ planRiskActions, planApprovalActions, planQuestion \} from "\.\/page-plan-approval\.js"/);
      continue;
    }
    if (file === 'page-models.js') {
      for (const owner of ['page-settings.js', 'page-project-settings.js']) {
        const source = await readFile(new URL(owner, ui), 'utf8');
        assert.match(source, /import\(["']\.\/page-models\.js["']\)/, `${owner} must import ${file} on demand`);
      }
    } else if (['page-task-stop.js', 'page-task-waiting.js', 'page-task-jira.js', 'page-check-verdicts.js', 'page-check-speed.js', 'page-check-compare.js'].includes(file)) {
      const taskPage = await readFile(new URL('page-task.js', ui), 'utf8');
      assert.ok(imports.includes('page-task.js'), 'app.js must import page-task.js on demand');
      assert.ok(taskPage.split('\n').some(line => line.startsWith('import ') && line.endsWith(` from "./${file}";`)), `page-task.js must import ${file}`);
    } else if (file === 'page-task-changes.js') {
      for (const owner of ['page-task.js', 'diff.js']) {
        const source = await readFile(new URL(owner, ui), 'utf8');
        assert.ok(imports.includes(owner), `app.js must import ${owner} on demand`);
        assert.match(source, /^import .* from "\.\/page-task-changes\.js";$/m);
      }
    } else if (file === 'page-release-android.js') {
      for (const owner of ['page-release.js', 'page-project-settings.js']) {
        const source = await readFile(new URL(owner, ui), 'utf8');
        assert.ok(imports.includes(owner), `app.js must import ${owner} on demand`);
        assert.match(source, /^import .* from "\.\/page-release-android\.js";$/m);
      }
    } else {
      assert.ok(imports.includes(file), `app.js must import ${file} on demand`);
    }
    assert.ok(!shell.split("\n").some(line => line.startsWith("import ") && line.includes(file)));
    const page = await readFile(new URL(file, ui), 'utf8');
    for (const match of page.matchAll(/^import\s*\{([^}]*)\}\s*from\s*["']\.\/app\.js["']/gm)) {
      for (const name of names(match[1])) assert.ok(exports.has(name), `${file} needs app.js to export ${name}`);
    }
  }
});

test('a saved update has its own board strip and adds nothing to either decision count', async () => {
  const source = await readFile(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  const boardSource = await readFile(new URL('../src/ui/page-board.js', import.meta.url), 'utf8');
  const part = (start: string, end: string) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
  const nav = { innerHTML: '' }, mac = { textContent: '' };
  let board = '';
  const tasks = Array.from({ length: 14 }, (_, i) => ({ id: 'task-' + i, title: 'Rough, title ' + i }));
  const self_update = { state: 'applied', current: 'abcdef1', previous: 'abcdef0', actions: ['go-back'], at: new Date().toISOString(), tasks, message: tasks.map(t => t.title).join(', ') };
  const paint = () => runInNewContext([
    part('function recentRows(', '// Where you are'), part('const updateList', 'document.addEventListener'),
    boardSource.slice(boardSource.indexOf('function boardBacklogs'), boardSource.indexOf('export function boardSections')).replace('export ', ''), part('function paintNav()', '// ---------- theme'),
    'home.paint(); paintNav();',
  ].join('\n'), {
    clearTimeout, snoozed, boardWaiting, boardOwnerNotices, bind() {}, holdAnchor: (write: Function) => write(), nav, store: { overview: { self_update, needs_you: [{ id: 'a' }, { id: 'b', snooze: {} }], running: [], recent: [], projects: [] } },
    document: { getElementById: (id: string) => id === 'mac-status' ? mac : id === 'recent-more' ? null : { querySelectorAll: () => [] }, querySelectorAll: () => [] }, location: { pathname: '/' },
    landedToday: () => '', landedTodayOpen: () => false, esc: String, tnum: String, pdot: () => '', projectName: String, remember() {}, section: () => '', boardSections: (_: unknown, { alerts }: { alerts: string }) => '<p>Waiting task</p>' + alerts, boardMac,
    bindModelCards() {}, upgradeNotices, testUpgrade, go() {},
    overviewError: null, uiStale: () => false, unreadTotal: () => 0, patch: (el: unknown, html: string) => { if (el === nav) nav.innerHTML = html; else board = html; },
    paintMachineMeter() {}, api() {},
  });
  paint();
  assert.match(board, /<h1 class="sr">Board<\/h1>/);
  assert.match(nav.innerHTML, /aria-label="1 need you">1</);
  assert.match(board, /Waiting task<\/p>\s*<details class="adv" data-key="board-updates"><summary>Foreman updates<\/summary><section[^>]+aria-label="Updates"/);
  assert.match(board, /Foreman updated at [^<]+, 14 tasks\.<\/span>/);
  assert.doesNotMatch(board.split('<details')[0], /<li>|Rough|abcdef/);
  assert.match(board, /<summary>What changed<\/summary>[\s\S]*Rough, title 0[\s\S]*Version abcdef1, previous abcdef0<\/p><\/details>\s*<button data-self-update="go-back">Go back to the previous version<\/button>/);
  assert.equal((board.split('What changed</summary>')[1].split('<details')[0].match(/<li>/g) ?? []).length, 5);
  assert.match(board, /<summary>Show all 14<\/summary>/);
  assert.equal(mac.textContent, '0 test runs, 0 agents');
  tasks.length = 0;
  paint();
  assert.match(board, /Foreman updated at [^<,]+\.<\/span>/);
  assert.match(board, /No finished tasks in this update\./);
  for (const [state, action, label] of [['available', 'apply', 'Update now'], ['restart-pending', 'restart', 'Restart now']]) {
    Object.assign(self_update, { state, actions: [action], message: label });
    paint();
    assert.match(board, /Waiting task<\/p>\s*<section[^>]+role="status"/);
    assert.ok(board.includes('data-self-update="' + action + '">' + label + '</button>'));
    assert.match(mac.textContent, /Foreman is running older code/);
    assert.match(nav.innerHTML, /aria-label="1 need you">1</);
  }
});

test('base Try card is usable on first local render while the remote is pending', async () => {
  const local = { targets: ['Phone'], branch: 'main', copy: { id: 'demo-1', running: true } };
  const remote = Promise.withResolvers<unknown>();
  let checks = 0;
  const api = (url: string) => {
    if (url.endsWith('?local=1')) return Promise.resolve(local);
    checks++;
    return remote.promise;
  };
  const button: any = { style: {}, getBoundingClientRect: () => ({ height: 84 }) }, message: any = {};
  const host = { isConnected: true, innerHTML: '', querySelector: (selector: string) =>
    selector === '[data-base-try]' ? button : message };
  const render = () => bindBaseTry(host, 'demo', api, () => {}, String, true,
    (node: any, html: string) => { node.innerHTML = html; });
  const pending = render();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(host.innerHTML, /Try main as it is now/);
  assert.match(host.innerHTML, /The copy is running/);
  assert.match(host.innerHTML, /Checking for newer commits…/);
  assert.equal(typeof button.onclick, 'function');
  const first = host.innerHTML;
  remote.resolve({ remote: true, copy: { ...local.copy, moved: true, newer: 1 } });
  await pending;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(host.innerHTML, first);
  assert.match(message.innerHTML, /1 newer commit/);
  assert.equal(button.innerHTML, 'Refresh the copy');
  assert.equal(button.style.minHeight, '84px');
  await render();
  assert.equal(checks, 1);
});

test('base Try card counts newer commits without hashes', () => {
  const state = { targets: ['Phone'], branch: 'develop', remote: true, short: 'deadbeef' };
  assert.match(baseTrySection(state, String), /class="quiet"[^>]*>Try develop as it is now</);
  for (const [newer, words] of [[1, '1 newer commit'], [3, '3 newer commits'], [undefined, 'newer commits']] as const) {
    const copy = { id: 'demo-1', moved: true, commit: 'facefeed', newer };
    const html = baseTrySection({ ...state, copy }, String, true);
    assert.ok(html.includes(`Develop has ${words} since this copy was made.`));
    assert.match(html, /class="primary"[^>]*>Refresh the copy</);
    assert.doesNotMatch(html, /deadbeef|facefeed/);
  }
});

test('board and project render statuses, actions and backlog from task summaries', async () => {
  const source = await readFile(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  const projectSource = await readFile(new URL('../src/ui/page-project.js', import.meta.url), 'utf8');
  const boardSource = await readFile(new URL('../src/ui/page-board.js', import.meta.url), 'utf8');
  const part = (start: string, end: string) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
  const task = {
    id: 'demo-0001', project: 'demo', title: 'Approve the plan', state: 'plan-ready', needs_you: true,
    needs_you_reason: 'Check the new header.', created: '2026-11-23', updated: '2026-11-23',
    request: 'Full request', plan: 'Full plan', result: 'Full result', owner_notes: 'Full notes',
  } as Task;
  const needs = taskSummary(task);
  const snooze = { state: task.state, reason: task.needs_you_reason };
  const sleeping = taskSummary({ ...task, id: 'demo-0006', title: 'Snoozed plan', snooze });
  const expired = taskSummary({ ...task, id: 'demo-0007', title: 'Expired snooze', snooze: { ...snooze, until: new Date(0).toISOString() } });
  const backlog = taskSummary({ ...task, id: 'demo-0002', title: 'Backlog task', state: 'inbox', needs_you: false, backlog: true, plan: '' });
  const trial = taskSummary({ ...task, id: 'demo-0009', title: 'Try Develop', state: 'ready', needs_you: false,
    feature_work: { action: 'try', branch: 'develop', tip: 'tip' } });
  const done = taskSummary({ ...task, id: 'demo-0003', title: 'Finished task', state: 'done', needs_you: false });
  const stuck = taskSummary({ ...task, id: 'demo-0004', title: 'Stopped task', state: 'stuck', stop_advice: 'Press Try again with a note because the failed check needs a correction.', needs_you_reason: 'Tests failed.' });
  const cli_updates = { enabled: true, agents: { claude: { state: 'failed', at: task.created, rollback: 'claude install 2.1.348' } } };
  const update = taskSummary({ ...task, id: 'demo-0005', title: 'Update Species navigation', state: 'stuck', updated: '2026-11-22',
    needs_you_reason: 'Update checks failed.', feature_work: { action: 'sync', branch: 'species-navigation' } });
  const waitingUpdate = { id: 'self-update:abc123', kind: 'self-update', project: 'demo', title: 'A Foreman update is ready.', href: '/settings',
    blocked: 'Foreman is still running the old version.', since: task.created };
  for (const row of [needs, backlog, done]) {
    for (const key of ['request', 'plan', 'result', 'owner_notes']) assert.ok(!(key in row));
  }
  const node = { innerHTML: '', dataset: {}, querySelector: () => ({}), querySelectorAll: () => [], dispatchEvent() {} };
  const featureSelect = { ...node, value: '', options: [{ value: '' }] };
  const nodes = new Map<string, typeof node>();
  const edit = { click() {}, focused: 0, focus() { this.focused++; } };
  const getElementById = (id: string) => {
    if (id === 'edit-projects') return edit;
    if (id === 'c-feature') return featureSelect;
    if (!nodes.has(id)) nodes.set(id, { ...node, dataset: {} });
    return nodes.get(id);
  };
  runInNewContext([
    part('const hasPlan', '// Re-render a region'),
    part('function actionsFor(', '// Jira tasks ask'),
    part('function actionsHtml(', 'function backlogWaits('),
    part('function backlogWaits(', 'async function rememberDependencies('),
    part('// Running work keeps', '// Where you are, as a trail'),
    boardSource.slice(boardSource.indexOf('function boardBacklogs'), boardSource.indexOf('const duration')).replace('export ', ''),
    projectSource.slice(projectSource.indexOf('function projectNeedsRow('), projectSource.indexOf('export const project')),
    projectSource.slice(projectSource.indexOf('export const project')).replace('export const project', 'const projectPage'),
    'home.paint();',
    'store.overview.projects.push({ id: "last", name: "Last", counts: {} }, { id: "loose", name: "Loose", counts: {} });',
    'store.overview.folders = [{ name: "Work", projects: ["last", "demo"] }, { name: "Empty", projects: [] }, { name: "Apps", projects: ["other"] }];',
    'featuresModule = { showFeatures() {} };',
    'Object.assign(projectPage, { p: "demo", data: { project, tasks: [needs, backlog, done, sleeping, expired, trial] } }).paint();',
  ].join('\n'), {
    stopAdvice,
    store: { overview: { projects: [{ id: 'other', name: 'Other', counts: {} }, { id: 'demo', name: 'Demo', counts: { running: 1, checking: 1, queued: 1 } }],
      waiting: [waitingUpdate], running: [], needs_you: [needs, stuck, update, sleeping], recent: [done], cli_updates, notices: [{ kind: 'battery', text: 'Low battery' }] }, activity: new Map(), pending: new Map(), drafts: new Map(), errors: new Map() },
    projectTabs, clearTimeout, snoozed, boardWaiting, needsRow, stageText, boardSections: readBoardSections(boardSource), landedToday: () => '', landedTodayOpen: () => false, planApprovalActions, overviewError: null, needs, backlog, done, sleeping, expired, trial, project: { name: 'Demo' }, document: { getElementById, querySelectorAll: () => [] },
    bind(control: unknown, event: string, handler: () => void) { if (control === edit && event === 'click') edit.click = handler; },
    pc: () => '', api() {}, installSuggestionLists() {}, featuresModule: undefined, retryNote, buildBox: () => ({}), replyMarker: () => '', unreadFor: () => 0, projectName: String,
    bindModelCards() {}, upgradeNotices, testUpgrade, go() {},
    section: (name: string, n: number | null, html: string) => `<section data-key="${name}"><div class="sec-head"><h2>${name}</h2>${n == null ? '' : `<span class="n">${n}</span>`}</div>${html}</section>`,
    when: String, esc: String, tnum: (id: string) => `<span class="tnum">${id}</span>`,
    patch: (el: typeof node, html: string) => { el.innerHTML = html; }, Event, location: { hash: '' },
    pdot: () => '', compactStageRail: () => '', featureProgress() {},
  });
  const projectHtml = nodes.get('p-body')!.innerHTML + nodes.get('p-more')!.innerHTML;
  assert.doesNotMatch(projectHtml, /built and not yet landed/);
  for (const html of [nodes.get('home')!.innerHTML, projectHtml]) {
    assert.match(html, /Approve the plan/);
    assert.match(html, /Finished task/);
    assert.doesNotMatch(html, /Full plan|Full request|Full result|Full notes/);
  }
  assert.match(nodes.get('home')!.innerHTML, /Update checks failed/);
  assert.match(nodes.get('home')!.innerHTML, /Claude is paused since .+ after an upgrade check failed\. Plans and reviews use Codex/);
  assert.match(nodes.get('home')!.innerHTML, /Rollback command <code>claude install 2\.1\.348<\/code>/);
  assert.match(nodes.get('home')!.innerHTML, /data-upgrade-test="claude">Test again/);
  const home = nodes.get('home')!.innerHTML;
  assert.doesNotMatch(home, /Landed without waiting for you|data-low-risk-undo/);
  const buttons = home.split('</nav>')[0];
  assert.match(buttons, /href="\/p\/other"[\s\S]*href="\/p\/demo"[\s\S]*class="count">4<[\s\S]*2 running[\s\S]*Add a project[\s\S]*>Edit<\/button>/);
  assert.equal(buttons.match(/class="count"/g)?.length, 1);
  assert.match(home, /<\/nav>\s*<section data-key="needs-you"[\s\S]*Stuck<\/strong>, waiting [^<]+: Tests failed\./);
  assert.doesNotMatch(home, /Why it is stuck|Press Try again|data-proj=|data-folder-drop-msg/);
  assert.match(home, /In motion[\s\S]*Test again[\s\S]*<details class="adv" data-key="board-notices">[\s\S]*class="card notice"><a [^>]*>Low battery/);
  assert.match(nodes.get('home')!.innerHTML, /<h2>In motion<\/h2><span class="n">0<\/span><\/div>/);
  edit.click();
  assert.match(nodes.get('home')!.innerHTML, /aria-expanded="true"[^>]*>Done<\/button>[\s\S]*New folder[\s\S]*data-proj="demo"[\s\S]*data-folder-drop-msg/);
  edit.click();
  assert.equal(edit.focused, 2);
  assert.doesNotMatch(buttons, /<h2>/);
  const grouped = nodes.get('home')!.innerHTML.split('</nav>')[0];
  assert.doesNotMatch(grouped, />Empty</);
  assert.match(grouped, /class="board-projects".*>Work<.*project-demo.*project-last.*>Apps<.*project-other.*>Other projects<.*project-loose.*Add a project.*>Edit<\/button>/s);
  assert.match(nodes.get('p-body')!.innerHTML, /<a class="btn" href="\/t\/demo-0001" aria-label="Review plan for Approve the plan"/);
  assert.match(nodes.get('p-body')!.innerHTML, /Foreman is still running the old version\.[\s\S]*Waiting [^<]+<\/span>[\s\S]*Open for review for A Foreman update is ready/);
  const [awakeRows, snoozedGroup] = nodes.get('p-body')!.innerHTML.split('<details class="adv" data-key="snoozed">');
  assert.match(awakeRows, /<h2>Needs you<\/h2><span class="n">3<\/span>[\s\S]*Expired snooze[\s\S]*data-snooze="day"/);
  assert.doesNotMatch(awakeRows, /Snoozed plan/);
  assert.match(snoozedGroup, /^<summary>Snoozed: 1<\/summary>[\s\S]*Snoozed plan[\s\S]*data-snooze="wake"/);
  assert.match(nodes.get('p-more')!.innerHTML, /href="\/p\/demo\/tickets">Open Backlog and Jira/);
});

test('starting the last backlog item immediately removes the open batch planner', async () => {
  const source = await readFile(new URL('../src/ui/page-tickets.js', import.meta.url), 'utf8');
  const button = { dataset: { backlogStart: 'a' } };
  const list = { querySelectorAll: () => [button] };
  const body = { querySelector: (selector: string) => selector === '.backlog-rows' ? list : null };
  const data = { project: {}, tasks: [{ id: 'a', backlog: true }] };
  const refresh = runInNewContext('({' + source.slice(source.indexOf('    async refresh('), source.indexOf('    paint() {')) + '}).refresh',
    { api: async () => data, projectTabs: () => '' });
  let plannerOpen = true, start!: () => Promise<void>;
  const page = {
    p: 'demo', refresh, ui: { current: null as unknown, rememberDependencies() {}, view: body, patch() {} },
    paint(ownerAction: boolean) { if (ownerAction && !data.tasks.some(task => task.backlog)) plannerOpen = false; },
  };
  page.ui.current = page;
  bindBacklog(body, data.tasks, page, {
    api: async (path: string, options: { body: { backlog: boolean } }) => {
      assert.equal(path, '/api/tasks/a');
      data.tasks[0].backlog = options.body.backlog;
    },
    bind: (node: unknown, type: string, handler: typeof start) => { if (node === button && type === 'click') start = handler; },
  });
  await start();
  assert.equal(plannerOpen, false);
});

test('dropping a backlog handle sends the reordered task IDs, including hidden rows', async () => {
  const listeners = new Map<string, (event: object) => unknown>();
  const list = { querySelectorAll: () => [] };
  const body = { querySelector: (selector: string) => selector === '.backlog-rows' ? list : null };
  const calls: unknown[] = [];
  bindBacklog(body, ['a', 'b', 'c', 'hidden'].map(id => ({ id })), { p: 'demo', refresh() {} }, {
    api: async (path: string, options: object) => { calls.push([path, options]); },
    bind: (_node: unknown, type: string, listener: (event: object) => unknown) => listeners.set(type, listener),
  });
  const target = (key: string) => ({ matches: () => true, closest: () => ({ dataset: { key } }) });
  const data = new Map();
  const dataTransfer = { setData: data.set.bind(data), getData: data.get.bind(data) };
  listeners.get('dragstart')!({ target: target('a'), dataTransfer });
  await listeners.get('drop')!({ target: target('c'), dataTransfer, preventDefault() {} });
  assert.deepEqual(calls, [['/api/projects/demo/backlog', { method: 'PUT', body: { order: ['b', 'c', 'a', 'hidden'] } }]]);
});

function readBoardSections(source: string, localStorage?: { getItem(key: string): string | null }, still = () => false) {
  return runInNewContext(source.slice(source.indexOf('const duration')).replaceAll('export function', 'function') + '\nboardSections', { boardWaiting, boardNotices, boardRow, waitingSince, snoozed, localStorage, still });
}

test('running check and board times advance without another overview or progress event', async () => {
  const stage = { name: 'Verify', current: true, state: 'in progress', label: 'Tests', working_ms: 0, remaining_ms: 180000,
    checks: [{ key: 'tests', name: 'Tests', status: 'running', duration_ms: 0, remaining_ms: 180000 }] };
  const task = { id: 'demo-1', project: 'Demo', title: 'Check', state: 'checking', current_stage: 'Verify', stages: [stage] };
  const rail = stageRail(task, 'Verify', { esc: String, live: true });
  const board = readBoardSections(await readFile(new URL('../src/ui/page-board.js', import.meta.url), 'utf8'));
  const html = board({ needs_you: [], running: [task] }, { esc: String, pdot: () => '', projectName: String, activity: () => '' });
  assert.match(rail, /data-tick="0" data-tick-check data-tick-left="180000"/);
  assert.match(html, /data-tick="180000" data-tick-board="Tests"/);
  function afterMinute(dataset: Record<string, string>) {
    const el = { dataset, lastChild: { nodeType: 3, data: '' } };
    tick(el, 0);
    tick(el, 60000);
    return el.lastChild.data;
  }
  assert.equal(afterMinute({ tick: '0', tickCheck: '', tickLeft: '180000' }), '1 min so far, about 2 min left');
  assert.equal(afterMinute({ tick: '0', tickCheck: '', tickOf: '180000' }), '1 min so far, usually 3 min');
  assert.equal(afterMinute({ tick: '180000', tickBoard: 'Tests' }), 'Tests, about 2 min left');
});

test('board notice paragraphs escape HTML and link evidence to tasks', async () => {
  const boardSections = readBoardSections(await readFile(new URL('../src/ui/page-board.js', import.meta.url), 'utf8'));
  const request = 'Cause\n<em>stop</em>\n\nEvidence\n- [foreman-0634](/t/foreman-0634)\n\nSmallest fix\nRetry';
  const html = boardSections({ needs_you: [], running: [], task_notices: [{ id: 'n', at: '2026-12-19T01:23:45Z', input: { title: 'Fix', request } }] }, { esc });
  assert.ok(html.includes(friendlyTime('2026-12-19T01:23:45Z')) && !html.includes('T01:23:45Z'));
  assert.match(html, /<li class="needs-row" data-key="open-notice-n" data-snooze-notice="n">[\s\S]*?<details class="adv"><summary>Technical detail<\/summary>/);
  assert.match(md('Failed in src/ui/page-board.js'), /<code class="file">src\/ui\/page-board.js<\/code>/);
  const card = html.split('data-create-notice')[0];
  assert.ok(card.includes('<h4>Cause</h4><p>&lt;em&gt;stop&lt;/em&gt;</p><h4>Evidence</h4>'));
  assert.ok(card.includes('<a href="/t/foreman-0634">foreman-0634</a>'));
  assert.ok(card.includes('<h4>Smallest fix</h4><p>Retry</p>'));
});

const boardNotice = (id: string, title: string, links?: string[]) => ({
  id, at: '2026-12-19T01:23:45Z', input: { title, request: 'Evidence', links },
});

test('board notices use a plain title and reason for each kind', () => {
  const cases = [
    ['Systemic fix: retries', '5 events in the last seven local days, compared with 2', 'Foreman tasks keep hitting: retries', 'Foreman saw 5 events this week and 2 the week before.'],
    ['Tighten quick-change limits for Demo', '2 of 4 quick changes reopened', 'Quick changes in Demo keep reopening', '2 of 4 quick changes reopened on the same problem.'],
    ['Nightly tests failed', 'not ok 1 first\nnot ok 2 second', 'Nightly tests: 2 failing', '2 tests failed in the full suite.'],
    ['Update feature', '', 'feature has new changes to bring in', 'The feature branch has new changes to bring in.'],
    ['Review item', '', 'Review item', 'A reviewer suggested this follow-up.'],
    ['Foreman could not verify the update', '', 'Foreman could not verify the update', 'The Foreman update is waiting on the start-up check.'],
    ['Nightly tests failed', '', 'Nightly tests failed', 'The full test suite reported failures.'],
  ];
  for (const [title, request, plain, reason] of cases) {
    const notice = boardNotice('n', title, title === 'Review item' ? ['demo-1'] : []);
    notice.input.request = request;
    const { waiting, suggestions } = boardNotices([{ ...notice, sync: title === 'Update feature' }]);
    assert.ok((waiting || suggestions).includes(`>${plain}</strong><p class="hint">${reason}</p>`));
  }
  const history = boardNotices([{ ...boardNotice('n', 'Earlier'), dismissed: true }]).suggestions;
  assert.match(history, /Suggestions from Foreman<\/summary>/);
  assert.match(history, /<p class="empty">No open suggestions\.<\/p>/);
});

test('board notices prefer stored copy, placement and grouping over legacy templates', () => {
  const { waiting, suggestions } = boardNotices([
    { ...boardNotice('nightly', 'Nightly tests failed'), kind: 'nightly', level: 'suggestion', seen: 2,
      plain: { title: 'One nightly test failed <twice>', why: 'First failure: A & B', action: 'File <fix>' } },
    { ...boardNotice('first', 'Review finding one', ['old-link']), kind: 'review', group: 'trial-1' },
    { ...boardNotice('second', 'Review finding two'), kind: 'review', group: 'trial-1' },
    { ...boardNotice('suggested', 'Pre-release tests failed'), level: 'suggestion' },
  ]);
  assert.match(waiting, /class="board-failed">One nightly test failed &lt;twice&gt;<\/strong><p class="hint">First failure: A &amp; B/);
  assert.match(waiting, /Failed 2 nights in a row/);
  assert.doesNotMatch(suggestions, /data-create-notice="nightly"/);
  assert.match(waiting, /data-create-notice="nightly">File &lt;fix&gt;/);
  assert.match(waiting, /<summary>Technical detail<\/summary><div class="prose"><h4>Evidence<\/h4>/);
  assert.doesNotMatch(waiting, /Pre-release tests failed/);
  assert.match(suggestions, /2 small follow-ups from the review of trial-1/);
  assert.match(suggestions, /Review finding two<\/strong><p class="hint">A reviewer suggested this follow-up/);
  assert.match(suggestions, /<strong>Pre-release tests failed<\/strong>/);
});

test('finished tasks and owner actions repaint immediately inside open sections', async () => {
  const [board, task, context] = await Promise.all(['board', 'task', 'context'].map(name =>
    readFile(new URL(`../src/ui/page-${name}.js`, import.meta.url), 'utf8')));
  const more = { onclick: async () => {} };
  const paints: boolean[] = [];
  const handler = board.slice(board.indexOf('if (more) more.onclick'), board.indexOf('document.querySelectorAll("[data-dismiss-task-notice]")'));
  runInNewContext(handler, { more, o: { recent: [{ id: 'last' }] }, api: async () => ({ tasks: [{ id: 'older' }] }),
    paint: (owner: boolean) => paints.push(owner) });
  await more.onclick();
  assert.deepEqual(paints, [true]);
  assert.match(board.split('/api/models/seen')[1].split('catch')[0], /this\.paint\(true\)/);
  for (const action of ['category.onchange', '/try/launch-check', 'waitButton.onclick', '/run-base-again', 'bindVerdicts(t,', '/wrong`']) {
    assert.match(task.split(action)[1].split('this.refresh(')[1], /^false, false, true\)/, action);
  }
  assert.match(context.split('async linkPropose()')[1].split('async linkFetch()')[0], /await this\.refresh\(true\)/);
});

test('every project page draws the shared tabs with its own page selected', async () => {
  const app = await readFile(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  const base = '/p/demo';
  const tasks = [{ backlog: true }];
  const scope = { p: 'demo', base, tasks, data: { tasks }, projectTabs, esc: String,
    store: { overview: { proposals: [{ project: 'demo' }] } }, unreadFor: () => 2 };
  const projectNav = runInNewContext(app.slice(app.indexOf('function projectNav('), app.indexOf('function lazyPage(')) + 'projectNav', scope);
  for (const page of ['project', 'tickets', 'project-chat', 'notes', 'context', 'graph', 'project-settings']) {
    const source = await readFile(new URL(`../src/ui/page-${page}.js`, import.meta.url), 'utf8');
    const call = source.match(/projectTabs\(\{[^}]+\}\)|projectNav\(p, "\w+"\)/)?.[0];
    assert.ok(call, page);
    const html = runInNewContext(call, { ...scope, projectNav });
    const url = page === 'project' ? base : base + '/' + page.replace('project-', '');
    assert.ok(html.includes('href="/p/demo"'), page);
    assert.ok(html.includes(`href="${url}" aria-current="page"`), page);
    assert.equal(html.match(/<a href=/g).length, 8, page);
    if (page === 'project' || page === 'tickets') {
      assert.match(html, /Backlog and Jira \(1\).*Chat \(2\).*Context \(1\)/, page);
    } else assert.doesNotMatch(html, /\(\d+\)/, page);
  }
});

test('dismissing a board notice repaints at once', async () => {
  const source = await readFile(new URL('../src/ui/page-board.js', import.meta.url), 'utf8');
  const handler = source.split('querySelectorAll("[data-dismiss-task-notice]")')[1].split('} catch')[0];
  assert.match(handler, /this\.paint\(true\)/);
});

test('open suggestions add nothing to the Board number', () => {
  const suggestion = boardNotice('n', 'Suggestion');
  const report = { ...boardNotice('r', 'Second opinion ready'), level: 'needs-you' };
  assert.equal(boardOwnerNotices([suggestion, report]).length, 1);
  assert.match(boardNotices([suggestion, report]).waiting, /Second opinion ready/);
  const task = { id: 't' };
  assert.equal(boardWaiting({ needs_you: [task], waiting: [task], running: [] }).length, 1);
});

test('board groups review follow-ups by their first linked task', () => {
  const { suggestions } = boardNotices([
    boardNotice('a', 'First', ['foreman-0001']),
    boardNotice('b', 'Second', ['foreman-0001']),
    boardNotice('c', 'Third', ['foreman-0002']),
  ]);
  const groupKey = 'data-key="notice-review-' + esc(JSON.stringify([null, 'foreman-0001'])) + '"';
  assert.ok(suggestions.includes(groupKey));
  assert.match(suggestions, /<summary>2 small follow-ups from the review of foreman-0001<\/summary>[\s\S]*data-create-notice="a"[\s\S]*data-create-notice="b"[\s\S]*<\/ul><\/details>\s*<div class="sub"><div class="actions flush"><button[^>]*data-create-notice="group\/a">Add all 2 to the backlog as one task<\/button>\s*<button[^>]*data-dismiss-task-notice="group\/a">Dismiss all<\/button>/);
  const refreshed = boardNotices([
    boardNotice('d', 'New follow-up', ['foreman-0001']),
    boardNotice('b', 'Second', ['foreman-0001']),
  ]).suggestions;
  assert.ok(refreshed.includes(groupKey));
  assert.match(refreshed, /data-create-notice="group\/d">Add all 2 to the backlog as one task/);
});

test('board shows the empty Needs you line with only suggestions open', async () => {
  const board = readBoardSections(await readFile(new URL('../src/ui/page-board.js', import.meta.url), 'utf8'));
  const nightly = { ...boardNotice('n', 'Nightly tests failed'), kind: 'nightly', level: 'suggestion', seen: 1 };
  const html = board({ needs_you: [], running: [], task_notices: [nightly] }, { esc });
  const [waiting, suggestions] = html.split('data-key="board-suggestions"');
  assert.match(waiting, /Nothing is waiting for you/);
  assert.doesNotMatch(waiting, /Nightly tests failed/);
  assert.match(suggestions, /Suggestions from Foreman <span class="hint">1<\/span>[\s\S]*Nightly tests failed/);
  assert.match(suggestions, /First night it has failed\. Foreman checks again tonight\./);
  const resolved = boardNotices([{ ...nightly, seen: 2, resolved: true }]);
  assert.equal(resolved.waiting, '');
  assert.doesNotMatch(resolved.suggestions, /data-create-notice/);
  assert.match(resolved.suggestions, /Earlier suggestions[\s\S]*Fixed itself/);
});

test('board keeps a feature update in Needs you with its start action', async () => {
  const board = readBoardSections(await readFile(new URL('../src/ui/page-board.js', import.meta.url), 'utf8'));
  const html = board({ needs_you: [], running: [], task_notices: [{ ...boardNotice('sync', 'Update feature'), sync: {} }] }, { esc });
  const [waiting] = html.split('data-key="board-suggestions"');
  assert.match(waiting, /data-key="needs-you"[\s\S]*No tasks are waiting for you\. See the notices below In motion\.[\s\S]*<h2>In motion<\/h2>[\s\S]*<\/section>\s*<ul class="rows">[\s\S]*data-create-notice="sync">Start the update/);
  assert.doesNotMatch(waiting, /Nothing is waiting for you/);
});

test('board backlog rows show local counts and the outcome of loading Jira counts', async () => {
  const source = await readFile(new URL('../src/ui/page-board.js', import.meta.url), 'utf8');
  const render = runInNewContext(source.slice(source.indexOf('function boardBacklogs'), source.indexOf('export const home')) + '\nboardBacklogs', { esc, pdot: () => '' });
  const projects = [
    { id: 'local', name: 'Local only', backlog_count: 2 },
    { id: 'linked', name: 'Linked', backlog_count: 0, jira_linked: true },
  ];
  assert.match(render(projects), /Local only backlog<\/a>\s*<div class="hint">Local backlog \(2\)<\/div>/);
  assert.match(render(projects), /Local backlog \(0\), Loading Jira count/);
  assert.match(render(projects, new Map([['linked', 0]])), /Local backlog \(0\), Jira backlog \(0\)/);
  assert.match(render(projects, new Map([['linked', 50]])), /Jira backlog \(50 shown\)/);
  assert.match(render(projects, new Map([['linked', null]])), /Jira count unavailable/);
});

test('a board drop saves folder membership and order together and preserves queue feedback on repaint', async () => {
  const source = await readFile(new URL('../src/ui/page-board.js', import.meta.url), 'utf8');
  const projects = ['a', 'b', 'c'].map(id => ({ id }));
  const store = { overview: { projects, folders: [{ name: 'Group', projects: ['b'] }] } };
  const page = { paint() {}, projectSave: "" };
  const reply = Promise.withResolvers<void>();
  let body: unknown;
  const { projectOrder, projectFolders, saveProjects } = runInNewContext(
    source.slice(source.indexOf('function projectOrder'), source.indexOf('let draggedProject')) + '\n({ projectOrder, projectFolders, saveProjects })',
    { store, current: page, loadOverview: async (afterWrite: boolean) => assert.equal(afterWrite, true), api: (_: string, options: { body: unknown }) => { body = options.body; return reply.promise; } },
  );
  const save = saveProjects({ projects: projectOrder('a', 'c'), folders: projectFolders('a', 'Group') }, {});
  assert.equal(JSON.stringify(body), JSON.stringify({ folders: [{ name: 'Group', projects: ['b', 'a'] }], project_order: ['b', 'a', 'c'] }));
  assert.equal(page.projectSave, 'Saving folders…');
  reply.resolve();
  await save;
  assert.equal(page.projectSave, '');

  const overview = { running: [], scheduler_waiting: [] };
  assert.match(taskWaiting({ id: 'a' }, overview, { status: 'Moving to the front…', busy: true }), /role="status">Moving to the front…/);
  assert.match(taskWaiting({ id: 'a' }, overview, { status: 'Moved to the front of the queue.' }), /role="status">Moved to the front of the queue/);
});

test('board omits the suggestions card when there are no notices', () => {
  assert.equal(boardNotices([]).suggestions, '');
});

test('board folds only waits over a week and orders both lists newest first', async () => {
  const now = Date.parse('2026-12-31T12:00:00Z'), day = 86400000;
  const open = new Set<string>();
  const board = readBoardSections(await readFile(new URL('../src/ui/page-board.js', import.meta.url), 'utf8'), {
    getItem: key => open.has(key) ? 'true' : null,
  });
  const waits = Array.from({ length: 16 }, (_, i) => ({
    id: 'task-' + i, project: 'demo', title: 'Change ' + i, state: i === 0 ? 'stuck' : 'plan-ready',
    stage_since: new Date(now - (i ? 6 + i : 3) * day).toISOString(),
    gates: [{ status: 'failed', name: 'Tests' }], needs_you_reason: 'Long log\nMore output',
  })).reverse();
  const render = (needs_you = waits) => board({ needs_you, running: [] }, { esc, pdot: () => '', projectName: String }, now);
  const html = render();
  const [fresh, older] = html.split('<details class="adv" id="older-tasks" data-live>');
  assert.equal((fresh.match(/class="board-row"/g) || []).length, 2);
  assert.match(fresh, /Change 0[\s\S]*class="board-failed">Stuck<\/strong>, waiting 3 days: Tests failed[\s\S]*Change 1[\s\S]*Plan ready, waiting 7 days/);
  assert.doesNotMatch(html.replace(/<[^>]+>/g, ''), /task-\d+|Long log|More output/);
  assert.doesNotMatch(html, /<button|stage-rail|class="tnum"/);
  const css = await readFile(new URL('../src/ui/styles.css', import.meta.url), 'utf8');
  assert.match(css, /\.board-row > :is\(strong, \.soft\)\s*\{[^}]*-webkit-line-clamp: 1;/);
  assert.match(older, /<summary>14 older tasks\. Waiting more than a week<\/summary>[\s\S]*Change 2[\s\S]*Change 15/);
  assert.equal((older.match(/class="board-row"/g) || []).length, 14);
  assert.match(render(waits.slice(0, 14)), /Nothing new is waiting[\s\S]*data-live>\s*<summary>14 older tasks/);
  open.add('foreman-older-tasks-open');
  assert.match(render(), /id="older-tasks" data-live open>/);

  const task = (id: string, waiting_reason: string) => ({
    id, title: id, project: 'demo', stages: [{ name: 'Build', current: true, waiting_reason }],
  });
  const after = Array.from({ length: 7 }, (_, i) => task('Later ' + i, 'Starts after Search (demo-0001) lands.'));
  const motion = (running: typeof after) => board({ needs_you: waits, running }, { esc, pdot: () => '', projectName: String }, now);
  const mixed = motion([...after, task('Slot', 'Waiting for a free heavy slot.'), task('Check', 'Waiting for a check.'), task('Mac', 'Waiting because the Mac is busy.')]);
  const [started, folded] = mixed.split('<details class="adv" id="waiting-to-start" data-live>');
  assert.match(started, /In motion<\/h2><span class="n">3<\/span>[\s\S]*>Slot<[\s\S]*>Check<[\s\S]*>Mac</);
  assert.doesNotMatch(started, /Starts after/);
  assert.match(folded, /<summary>7 waiting to start<\/summary>[\s\S]*>Later 0<[\s\S]*Build: Starts after Search lands\.[\s\S]*>Later 6<[\s\S]*<\/details><\/section>/);
  assert.equal(folded.match(/class="board-row"/g)?.length, 7);
  open.add('foreman-waiting-to-start-open');
  assert.match(motion(after), /In motion<\/h2><span class="n">0<\/span>[\s\S]*Nothing has started yet[\s\S]*id="waiting-to-start" data-live open>\s*<summary>7 waiting to start/);
  assert.doesNotMatch(render(), /waiting to start/);
});

test('task page offers Snooze, Wake, Mac queue priority and the action that frees a hold', () => {
  const task = { id: 'demo-1' }, overview = { running: [] };
  assert.equal(taskWaiting(task, overview), '');
  assert.match(taskWaiting({ ...task, needs_you: true }, overview), /<summary>Snooze<\/summary>[\s\S]*data-snooze="day"[\s\S]*data-snooze="week"[\s\S]*data-snooze="reopen"/);
  assert.match(taskWaiting({ ...task, needs_you: true, snooze: {} }, overview), /data-snooze="wake">Wake/);
  assert.match(taskWaiting(task, { ...overview, scheduler_waiting: [task.id] }), /id="task-front"[^>]*>Move to front/);
  const start_blocker = { id: 'demo-2', state: 'questions', title: 'Layout & colours' };
  assert.match(taskWaiting(task, { running: [{ ...task, start_blocker }] }), /answer questions on <a class="t" href="\/t\/demo-2">Layout &amp; colours<\/a>/);
  const waits = taskWaiting(task, overview, {}, [
    { id: 'demo-2', title: 'Menu', state: 'ready', hint: 'Menu stays where it is.' },
    { id: 'demo-3', title: 'List', state: 'queued', backlog: true, hint: 'List will then wait for this one.' },
  ]);
  assert.match(waits, /href="\/t\/demo-2">Menu<\/a> lands. That task is ready for you.[\s\S]*Do this one first[\s\S]*Menu stays/);
  assert.match(waits, /href="\/t\/demo-3">List<\/a> lands. That task is in the backlog.[\s\S]*Do this one first[\s\S]*Start it[\s\S]*List will then wait/);
  assert.equal(waits.match(/Start it/g)?.length, 1);
});

test('board prioritizes the oldest owner wait and renders moving rows from summaries', async () => {
  let still = false;
  const source = await readFile(new URL('../src/ui/page-board.js', import.meta.url), 'utf8');
  const boardSections = readBoardSections(source, undefined, () => still);
  const now = Date.parse('2026-11-23T12:00:00Z');
  const stages = ['Plan', 'Build', 'Verify', 'You', 'Ship'].map((name, index) => ({
    name, state: index < 2 ? 'done' : index === 2 ? 'in progress' : 'not started',
    current: index === 2, label: 'Tests', is_testing: true, remaining_ms: 240000, expected_ms: 240000,
  }));
  const task = { id: 'demo-1', project: 'Demo', title: 'Run checks', stages, created: '2026-11-23T11:00:00Z' };
  const owner = (id: string, minutes: number, project = 'Demo') => ({
    ...task, id, project, state: 'ready', title: 'Review ' + id, stage_since: new Date(now - minutes * 60000).toISOString(),
  });
  const deps = { esc: String, pdot: () => '<span class="pdot"></span>', projectName: String, activity: () => '' };
  const overview = {
    needs_you: [owner('later', 5), owner('first', 30), owner('other', 10, 'Other project')],
    waiting: [{ ...owner('skill', 2, 'Other project'), href: '/context', title: 'Review a skill', blocked: 'Skill ready for review' }],
    running: [{ ...owner('first', 30), needs_you: true }, { ...owner('flagged', 3), needs_you: true },
      { ...owner('stage-wait', 1), stages: [{ name: 'You', current: true, state: 'waiting on you' }] },
      { ...task, deep_review: { agent: 'claude', model: 'fable' }, budget: { minutes: 240, tokens: 10_000_000 } },
      { ...task, id: 'demo-2', title: 'Ship fixes', stages: [{ name: 'Ship', state: 'in progress', current: true, waiting_reason: 'Waiting for other tasks to land first.', queue_ahead: 2, expected_ms: 240000 }] },
      { ...task, id: 'demo-4', title: 'Wait for checks', stages: [{ name: 'Verify', state: 'in progress', current: true, waiting_reason: 'Waiting its turn: 2 jobs ahead', queue_ahead: 2, expected_ms: 240000 }] },
      { ...task, id: 'demo-5', title: 'Finish checks', stages: [{ ...stages[2], label: 'Tests, less than a minute left', remaining_ms: 30000 }] }],
  };
  const activeProjects = new Set<string>();
  const html = boardSections(overview, { ...deps, activeProjects }, now);
  assert.deepEqual([...activeProjects], ["Demo"]);
  const blocked = { ...task, stages: [{ ...stages[2], waiting_reason: 'Waiting for the test copy for db-0112 to stop.' }] };
  const held = boardSections({ ...overview, running: [blocked], scheduler_waiting: [blocked.id] }, deps, now);
  assert.match(held, /href="\/t\/demo-1"[\s\S]*Waiting for the test copy/);
  assert.doesNotMatch(held, /board-active|Move to front|#try-it|db-0112/);
  const [needed, moving] = ['needs-you', 'now'].map(key => html.split('data-key="' + key + '">')[1].split('</section>')[0]);
  assert.ok(html.indexOf(needed) < html.indexOf(moving));
  const rows: string[] = needed.match(/<li .*?<\/li>/gs) || [];
  assert.equal(needed.match(/<ul /g)?.length, 1);
  assert.doesNotMatch(needed, /<h3|class="needs-project"|class="btn"/);
  assert.deepEqual(rows.map(row => row.match(/data-key="([^"]+)/)![1]), ['stage-wait', 'skill', 'flagged', 'later', 'other', 'first']);
  assert.match(rows[4], /href="\/t\/other" title="Other project: Review other"[\s\S]*class="sr">Other project: [\s\S]*Result ready, waiting 10 min/);
  assert.match(rows[3], /Review later[\s\S]*waiting 5 min/);
  assert.match(rows[1], /href="\/context"[\s\S]*Ready for review, waiting 2 min/);
  for (const row of rows) {
    assert.match(row, /class="pdot"/);
    assert.equal(row.match(/<a /g)?.length, 1);
    if (row !== rows[1]) assert.match(row, /Result ready, waiting/);
  }
  assert.doesNotMatch(moving, /Review first|Review flagged|Review stage-wait|Deep review/);
  assert.equal(moving.match(/class="board-row(?: board-active)?"/g)?.length, 4);
  assert.match(moving, /In motion<\/h2><span class="n">4<\/span>.*Estimated queue time/);
  assert.match(moving, /class="board-row board-active" href="\/t\/demo-1"/);
  assert.match(moving, /class="board-row" href="\/t\/demo-2"/);
  assert.match(moving, /Verify: <span[^>]*>Tests, about 4 min left/);
  assert.match(moving, /data-step="Ship">Ship: Waiting for other tasks to land first, 2 ahead<\/span>/);
  assert.match(moving, /Tests, less than a minute left<\/span>/);
  assert.match(moving, /Waiting its turn: 2 jobs ahead<\/span>/);
  let displayed = '', time = now, deferred = false, delay = 0;
  const host = {
    querySelectorAll(selector: string) {
      if (!selector.includes('.board-rows')) return [];
      const list = displayed.split('data-key="now">')[1].split(/<details|<\/section>/)[0];
      return [...list.matchAll(/<li data-key="([^"]+)"([^>]*)>/g)].map(([, key, attrs]) =>
        ({ dataset: { key }, classList: { contains: (name: string) => attrs.includes(name) } }));
    },
  };
  const store = { overview: {}, activity: new Map() };
  const home = runInNewContext(source.slice(source.indexOf('function boardBacklogs'), source.indexOf('const duration')).replace('export ', '') + '\nhome', {
    ...deps, store, boardSections, boardWaiting, snoozed, overviewError: null, Date: { now: () => time, parse: Date.parse },
    document: { getElementById: (id: string) => id === 'home' ? host : null, querySelectorAll: () => [] },
    remember() {}, bind() {}, bindModelCards() {}, api() {}, upgradeNotices, landedToday: () => '', landedTodayOpen: () => false,
    clearTimeout() {}, setTimeout(_fn: Function, ms: number) { delay = ms; },
    patch(_host: unknown, html: string) { if (deferred) throw new Error('Open fold'); displayed = html; },
  });
  home.motionRows = new Map();
  const paint = (overview: object, at: number) => {
    store.overview = { projects: [], recent: [], ...overview };
    time = at;
    home.paint();
    return displayed;
  };
  const next = { ...task, id: 'next', title: 'Next task', created: '2026-11-23T11:01:00Z' };
  const waiting = { ...next, stages: [{ ...stages[2], waiting_reason: 'Starts after Run checks lands.' }] };
  const active = { needs_you: [], running: [task, waiting, owner('cancelled', 0), owner('review', 0)] };
  assert.match(paint(active, now), /data-step="Verify">Verify: <span[^>]*>Tests, about 4 min left/);
  const ticking = { ...task, stages: [{ ...stages[2], remaining_ms: 180000 }] };
  assert.match(paint({ ...active, running: [ticking, ...active.running.slice(1)] }, now + 1000),
    /data-step="Verify">Verify: <span[^>]*>Tests, about 3 min left/);
  const after = { needs_you: [owner('review', 0)], running: [next], landed: [task] };
  assert.doesNotMatch(boardSections(after, { ...deps, motionRows: new Map() }, now), /board-landed|Run checks/);
  deferred = true;
  assert.throws(() => paint(after, now + 2000), /Open fold/);
  assert.match(displayed, /waiting-to-start/);
  assert.equal(delay, 0);
  deferred = false;
  const landed = paint(after, now + 5000);
  assert.equal(delay, 2320);
  assert.match(landed, /In motion<\/h2><span class="n">1<\/span>.*Estimated queue time: 8 min/);
  assert.match(landed, /Run checks[\s\S]*✓<\/span> Landed[\s\S]*href="\/t\/next"/);
  assert.doesNotMatch(landed, /href="\/t\/demo-1"|cancelled/);
  assert.equal(landed.match(/board-landed/g)?.length, 1);
  assert.equal(paint(after, now + 6900).match(/board-landed/g)?.length, 1);
  assert.doesNotMatch(paint(after, now + 7400), /board-landed|Run checks/);
  assert.doesNotMatch(paint(after, now + 8000), /board-landed|Run checks/);
  still = true;
  paint(active, now + 9000);
  assert.doesNotMatch(paint(after, now + 10000), /board-landed|Run checks/);
  assert.doesNotMatch(html, /Next for you|Stage rail:|stage-rail|<button/);
  assert.equal(boardMac({ mac: { tests: 1, agents: 2 }, self_update: { state: 'available' } }), '1 test run, 2 agents. Foreman is running older code');

  const sleeping = { ...owner('sleeping', 40), state: 'stuck', needs_you: true, snooze: { until: new Date(now + 1000).toISOString() } };
  const renderWait = (at: number) => boardSections({ needs_you: [sleeping], running: [sleeping] }, deps, at);
  const [awake, group] = renderWait(now).split('<details class="adv" data-key="snoozed">');
  assert.doesNotMatch(awake, /Review sleeping/);
  assert.match(group, /^<summary>Snoozed: 1<\/summary>[\s\S]*Review sleeping[\s\S]*snoozed until [^<\d]+\d{1,2}[^<\d:]+\d{1,2}:\d{2}/);
  assert.doesNotMatch(group, /data-snooze/);
  assert.match(awake, /In motion<\/h2><span class="n">0<\/span><\/div>/);
  assert.match(renderWait(now + 1000), /Needs you[\s\S]*Review sleeping[\s\S]*waiting 40 min/);
  assert.match(renderWait(now + 1000), /In motion<\/h2><span class="n">0<\/span><\/div>/);
  assert.doesNotMatch(renderWait(now + 1000), /data-key="snoozed"/);
  assert.doesNotMatch(renderWait(now + 1000), /class="needs-project"/);

  const stuck = boardSections({ needs_you: [{ ...owner('stuck', 40), state: 'stuck', blocked: 'The check stopped.\nVerbose log', stages: [] }], running: [] }, deps, now);
  assert.doesNotMatch(stuck, /class="stage-rail"|class="stage-text"/);
  const projectStages = stageSummary({ state: 'stuck', started_at: '2026-12-22T12:00:00Z', needs_you: true } as Task).stages;
  assert.match(needsRow({ id: 'stuck', title: 'Review stuck', state: 'stuck', stages: projectStages },
    { advice: '' }),
    /class="stage-text">[\s\S]*?Build, 2 of 5[\s\S]*?class="stage-failure">Stuck:/);
  assert.match(stuck, /href="\/t\/stuck"[\s\S]*class="board-failed">Stuck<\/strong>, waiting 40 min: The check stopped\./);
  assert.doesNotMatch(stuck, /Why it is stuck|Review issue|Verbose log/);
  const merge = { ...owner('merge', 40), state: 'stuck', stop_advice: 'Press Accept and land because the merge passed its checks.', merge_review: { checks: { passed: ['Tests'] } } };
  const checked = boardSections({ needs_you: [merge, { ...merge, id: 'other-merge' }], running: [] }, deps, now);
  assert.equal((checked.match(/Merge ready, waiting 40 min/g) || []).length, 2);
  assert.match(checked, /href="\/t\/merge#merge-review"/);
  assert.doesNotMatch(checked, /Press Accept and land|data-state=/);
  assert.doesNotMatch(checked, /board-failed|Stuck/);

  const empty = boardSections({ needs_you: [], running: [] }, deps, now);
  assert.match(empty, /Nothing is waiting for you\. New plans, questions and results will appear here\.[\s\S]*In motion[\s\S]*Nothing is in motion/);
  assert.doesNotMatch(empty, /board-primary/);
});

test('Landed today starts collapsed and previews the ten newest tasks across project groups', async () => {
  const source = await readFile(new URL('../src/ui/page-board.js', import.meta.url), 'utf8');
  const render = runInNewContext(source.slice(source.indexOf('const duration')).replaceAll('export function', 'function') + '\nlandedToday', { esc: String });
  const landed = Array.from({ length: 12 }, (_, i) => ({
    id: 'task-' + i, title: 'Finished task ' + i, project: i === 11 ? 'Birds' : 'Demo', landed_at: new Date(Date.UTC(2026, 10, 27, 12, i)).toISOString(),
  }));
  const overview = { landed, landed_releases: [{ project: 'Demo', build: '239', at: landed[11].landed_at }] };
  const html = render(overview, String);
  assert.match(html, /^<details class="adv" id="landed-today"><summary>Landed today: 12 <span class="hint">Demo 11, Birds 1<\/span>/);
  assert.match(html, /Birds<\/h3>[\s\S]*task-11[\s\S]*Demo<\/h3>[\s\S]*task-10[\s\S]*task-2[\s\S]*class="board-landed-extra"><a href="\/t\/task-1"/);
  assert.equal((html.match(/<li class="board-landed-extra">/g) || []).length, 2);
  assert.match(html, /<time class="meta" datetime="2026-11-27T12:11:00.000Z">[^<]+<\/time>/);
  assert.match(html, /aria-expanded="false"><span class="board-landed-show">Show all 12/);
  assert.match(html, /href="\/p\/Demo\/release">Demo: Build 239 went out/);
  assert.doesNotMatch(html, /class="card|data-state=/);
  assert.match(render(overview, String, true, true), /id="landed-today" open[\s\S]*aria-expanded="true"/);
});

test('live task changes update the shared overview without refreshing unrelated page data', async () => {
  const source = await readFile(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('const liveTasks ='), source.indexOf('function connect()'));
  const calls: string[] = [];
  let scheduled: (() => Promise<void>) | undefined;
  const document = { hidden: false };
  const views = {
    release: { p: 'other', refresh: () => calls.push('release') },
    tickets: { p: 'other', refresh: () => calls.push('tickets') },
    task: { id: 'demo-0001', refresh: () => calls.push('task') },
    project: { p: 'demo', paint: () => calls.push('project paint'), refresh: () => calls.push('project fetch') },
  };
  const run = runInNewContext('let refreshTimer; ' + code + `
    async (page, ...changes) => {
      current = page;
      liveReady = true;
      for (const change of changes) liveTasks.set(change.id, change);
      refreshSoon();
      await flush();
    }`, {
    views, current: null, document, flush: () => {
      const callback = scheduled;
      scheduled = undefined;
      return callback?.();
    }, scrollWait: () => 0, stoppedNotice: null,
    loadOverview: () => calls.push('overview'),
    setTimeout(callback: () => Promise<void>) { scheduled = callback; return 1; },
  });
  const change = { id: 'other-0001', project: 'other' };
  for (const name of ['graph', 'notes', 'context', 'projectEdit']) {
    await run({ p: change.project, refresh: () => calls.push(name) }, change);
    assert.deepEqual(calls.splice(0), ['overview'], name);
  }
  for (const name of ['release', 'tickets'] as const) {
    await run(views[name], change);
    assert.deepEqual(calls.splice(0), ['overview', name]);
  }
  await run(views.task, change, { ...change, id: 'other-0002' });
  assert.deepEqual(calls.splice(0), ['overview']);
  await run(views.project, change);
  assert.deepEqual(calls.splice(0), ['overview', 'project paint']);
  await run(views.task, { id: 'demo-0001', project: 'demo', detail_only: true });
  assert.deepEqual(calls.splice(0), ['task']);
  document.hidden = true;
  await run(views.project, { id: 'demo-0002', project: 'demo' });
  await run(views.project, { id: 'demo-0003', project: 'demo' });
  assert.deepEqual(calls, []);
  document.hidden = false;
  await run(views.project);
  assert.deepEqual(calls, ['overview', 'project fetch']);
});

test('cancel buttons resolve to a runnable action', async () => {
  const source = await readFile(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  const actionsFor = runInNewContext(source.slice(source.indexOf('function actionsFor('), source.indexOf('// Jira tasks ask')) + '; actionsFor', { planRiskActions, retryNote, buildBox: () => ({}) });
  assert.deepEqual(Array.from(actionsFor({ state: 'done' }), (action: { key: string }) => action.key), ['reopen']);
  assert.equal(actionsFor({ state: 'done', unlanded: 2 })[0].key, 'land');
  assert.ok(actionsFor({ state: 'decision', branch: 'task', decision: { choices: [] } }).some((action: { key: string }) => action.key === 'finish-unlanded'));
  assert.deepEqual(Array.from(actionsFor({ state: 'decision', decision: { choices: [{ label: 'A', effect: 'Pilot' }, { label: 'B', effect: 'Build' }] } }), (a: { key: string }) => a.key), ['choose-0', 'choose-1', 'choose-own', 'stop-here', 'cancel']);
  for (const task of [{ state: 'done', kind: 'research' }, { state: 'cancelled' }, { state: 'inbox' }, { state: 'ready' }]) {
    assert.equal(actionsFor(task).some((action: { key: string }) => action.key === 'reopen'), false);
  }
  for (const budget of [false, true]) {
    for (const failed of [false, true]) {
      const actions = actionsFor({ state: 'stuck', needs_you_reason: (failed ? 'tests still fails after two fix attempts: ' : '') + (budget ? 'Token budget exceeded' : ''), gates: failed ? [{ status: 'failed', name: 'tests', rounds: 2 }] : [] });
      assert.deepEqual(Array.from(actions, (action: { key: string }) => action.key), [
        ...(budget ? ['more-budget'] : []), 'retry', 'retry-note', ...(failed ? ['accept-anyway'] : []), 'cancel',
      ]);
    }
  }
  assert.deepEqual(Array.from(actionsFor({ state: 'stuck', needs_you_reason: 'The agent finished without changing anything.', gates: [{ status: 'failed', name: 'tests', rounds: 2 }] }), (action: { key: string }) => action.key), ['retry', 'retry-note', 'cancel']);
  assert.deepEqual(Array.from(actionsFor({ state: 'ready' }), (action: { key: string }) => action.key), ['accept', 'request-changes', 'cancel']);
  assert.deepEqual(Array.from(actionsFor({ state: 'stuck', needs_you_reason: 'The agent finished without changing anything.', result: 'Earlier checked work', gates: [{ status: 'passed', name: 'tests' }] }), (action: { key: string }) => action.key), ['retry', 'retry-note', 'accept', 'cancel']);
  assert.deepEqual(Array.from(actionsFor({ state: 'stuck', needs_you_reason: 'The agent finished without changing anything.', gates: [{ status: 'passed', name: 'tests' }] }), (action: { key: string }) => action.key), ['retry', 'retry-note', 'accept', 'cancel']);
  assert.deepEqual(Array.from(actionsFor({ state: 'stuck', needs_you_reason: 'The agent finished without changing anything.', mismatch: { project: 'other', reason: 'Implementation lives there.' } }), (action: { key: string }) => action.key), ['retry', 'retry-note', 'cancel']);
  for (const state of ['ready', 'stuck', 'questions', 'inbox', 'planning', 'queued', 'running']) {
    assert.equal(actionsFor({ state }).find((action: { key: string }) => action.key === 'cancel')?.action, 'cancel', state);
  }
});

test('the Tests budget stop offers more test time without a plain retry', async () => {
  const source = await readFile(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  const actionsFor = runInNewContext(source.slice(source.indexOf('function actionsFor('), source.indexOf('// Jira tasks ask')) + '; actionsFor', { planRiskActions, retryNote });
  const actions = actionsFor({ state: 'stuck', needs_you_reason: testsBudgetStop });
  assert.deepEqual(Array.from(actions, (action: { action: string }) => action.action), ['more-budget', 'cancel']);
  assert.equal(actions[0].label, 'Give tests 45 more minutes');
  assert.equal(actions[0].primary, true);
});

test('the new task composer starts closed, opens on focus, and preserves the draft on close', async () => {
  const source = await readFile(new URL('../src/ui/page-project.js', import.meta.url), 'utf8');
  const listeners = new Map<string, () => void>();
  const composerEvents = new Map<string, () => void>();
  let expanded = '';
  let focused = '';
  const also = { value: 'other', checked: false };
  const requestBodies: string[] = [];
  let submit: (event: { preventDefault(): void }) => Promise<void>;
  const fields = Object.fromEntries(['c-err', 'c-files', 'c-title', 'c-req', 'c-kind-hint', 'c-pictures-hint', 'c-lane-field', 'c-go', 'c-file', 'c-after', 'c-after-list', 'c-options',
    'c-from', 'c-from-empty', 'c-feature', 'c-extra', 'c-close', 'c-attach', 'c-deep-field', 'c-deep-review', 'c-second-field', 'c-second-opinion', 'c-team-choice',
    'c-also-field', 'c-backlog', 'c-after-sum', 'c-links'].map(id => [id, {
    value: '', textContent: '', placeholder: '', checked: false, hidden: ['c-extra', 'c-deep-field', 'c-second-field'].includes(id),
    querySelectorAll: () => id === 'c-also-field' && also.checked ? [also] : [],
    addEventListener(event: string, callback: () => void) { composerEvents.set(id + '-' + event, callback); },
    setAttribute(_name: string, value: string) { expanded = value; },
    focus() { focused = id; },
  }]));
  assert.match(source, /id="c-go" aria-controls="c-extra" aria-expanded="false"/);
  assert.match(source, /id="c-extra" class="stack" hidden/);
  assert.match(source, /<details class="adv" id="c-also-field">\s*<summary>Also read other projects<\/summary>/);
  let draft: string | null = null;
  const titleLabel = { textContent: 'Title' };
  let kind = 'change';
  const form = {
    querySelector: (selector: string) => selector.includes(':checked') ? { value: kind } : selector.includes('[value=') ? { click() { kind = selector.includes('research') ? 'research' : 'change'; } } : titleLabel,
    querySelectorAll: () => ['change', 'research'].map(value => ({ addEventListener: (_event: string, callback: () => void) => listeners.set(value, callback) })),
    addEventListener(event: string, callback: typeof submit) { if (event === 'submit') submit = callback; },
  };
  const wire = runInNewContext('({' + source.slice(source.indexOf('    wireComposer() {'), source.indexOf('    async refresh(', source.indexOf('    wireComposer() {'))) + '}).wireComposer', {
    document: { getElementById: (id: string) => id === 'composer' ? form : fields[id] },
    sessionStorage: { getItem: () => draft, removeItem() {} },
    picturesTask, picturesStep,
    featuresModule: { taskBranchFields: () => ({}), resetTaskBranches() {} },
    api: (_url: string, { body }: { body: object }) => requestBodies.push(JSON.stringify(body)),
  });
  wire.call({ files: [], data: { picture_update: 'cd client && npm run test:visual:update' } });
  assert.equal(fields['c-extra'].hidden, true);
  composerEvents.get('c-title-focus')!();
  assert.equal(fields['c-extra'].hidden, false);
  assert.equal(expanded, 'true');
  fields['c-title'].value = 'Refresh the saved visual-test pictures';
  composerEvents.get('c-title-input')!();
  assert.equal(fields['c-pictures-hint'].hidden, false);
  assert.match(fields['c-pictures-hint'].textContent, /your step.*cd client && npm run test:visual:update/);
  kind = 'research'; listeners.get(kind)!();
  assert.equal(fields['c-pictures-hint'].hidden, true);
  fields['c-title'].value = 'Keep this draft';
  composerEvents.get('c-close-click')!();
  assert.equal(fields['c-extra'].hidden, true);
  assert.equal(expanded, 'false');
  assert.equal(focused, 'c-go');
  assert.equal(fields['c-title'].value, 'Keep this draft');
  draft = JSON.stringify({ title: 'From chat', request: 'Investigate this', kind: 'research' });
  const page = { files: [], refresh() {}, data: { second_opinion_available: false } };
  wire.call(page);
  assert.equal(fields['c-extra'].hidden, false);
  assert.equal(fields['c-title'].value, 'From chat');
  assert.equal(fields['c-req'].value, 'Investigate this');
  assert.equal(kind, 'research');
  fields['c-title'].value = 'Which library version should we use?';
  kind = 'research'; listeners.get(kind)!();
  assert.equal(titleLabel.textContent, 'Question');
  assert.equal(fields['c-go'].textContent, 'Start research');
  assert.equal(fields['c-lane-field'].hidden, true);
  assert.equal(fields['c-deep-field'].hidden, false);
  assert.match(fields['c-kind-hint'].textContent, /never changes code/);
  assert.match(fields['c-kind-hint'].textContent, /cannot open local ports, start a browser or simulator, build or install.*Try it.*Change task/);
  const deepReview = fields['c-deep-review'], secondField = fields['c-second-field'], secondOpinion = fields['c-second-opinion'];
  const changeDeepReview = composerEvents.get('c-deep-review-change')!;
  deepReview.checked = true;
  changeDeepReview();
  assert.equal(secondField.hidden, true);
  page.data.second_opinion_available = true;
  deepReview.checked = false;
  changeDeepReview();
  assert.equal(secondField.hidden, true);
  deepReview.checked = true;
  changeDeepReview();
  assert.equal(secondField.hidden, false);
  assert.equal(secondOpinion.checked, false);
  secondOpinion.checked = true;
  kind = 'change'; listeners.get(kind)!();
  assert.equal(titleLabel.textContent, 'New task');
  assert.equal(fields['c-go'].textContent, 'Add task');
  assert.equal(fields['c-lane-field'].hidden, false);
  assert.equal(fields['c-deep-field'].hidden, true);
  assert.equal(secondField.hidden, true);
  assert.equal(secondOpinion.checked, false);
  assert.equal(fields['c-title'].value, 'Which library version should we use?');
  for (kind of ['change', 'research']) {
    fields['c-title'].value = 'Read another project';
    fields['c-team-choice'].value = 'team';
    also.checked = true;
    listeners.get(kind)!();
    assert.equal(fields['c-also-field'].hidden, false);
    await submit!({ preventDefault() {} });
    const body = JSON.parse(requestBodies.at(-1)!);
    assert.deepEqual(body.also_read, ['other']);
    assert.equal(body.team_choice, kind === 'research' ? 'team' : undefined);
    assert.equal(also.checked, false);
  }
});

test('opened research reports remain reachable on the project page until finished', async context => {
  const source = await readFile(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  const projectSource = await readFile(new URL('../src/ui/page-project.js', import.meta.url), 'utf8');
  const recentRows = runInNewContext(source.slice(source.indexOf('function recentRows('), source.indexOf('// Where you are')) + '; recentRows');
  const afterList = { dataset: { ids: '' }, innerHTML: '', querySelectorAll: () => [], dispatchEvent() {} };
  const featureSelect = { value: '', options: [{ value: '' }] };
  const running = { id: 'check', stages: [{ name: 'Verify', current: true, remaining_ms: 240000 }] };
  const overview = { running: [] as typeof running[] };
  const paint = runInNewContext('({' + projectSource.slice(projectSource.lastIndexOf('    paint() {'), projectSource.lastIndexOf('\n  };')) + '}).paint', {
    document: { getElementById: (id: string) => {
      if (id === 'c-after-list') return afterList;
      if (id === 'c-feature') return featureSelect;
      return { id, querySelector: () => ({}), querySelectorAll: () => [] };
    }, title: '' },
    Event, location: { hash: '' }, featureProgress() {}, pdot: () => '',
    projectTabs, duration, snoozed, clearTimeout, projectNeedsRow: (t: { id: string }) => t.id,
    api() {}, bind() {},
    hasPlan: (t: { plan?: string }) => Boolean(t.plan?.trim()),
    tnum: (id: string) => id + ' ', remember() {}, esc: (s: string) => s, store: { overview, activity: new Map() }, unreadFor: () => 0,
    section: (title: string, _count: number, body: string) => `${title}:${body}\n`,
    ticket: (t: { id: string }) => t.id, row: (t: { id: string }, { sub }: { sub?: string }) => sub || t.id,
    finishedRow: (t: { id: string }) => t.id, recentRows, steady: (tasks: unknown[]) => tasks,
    featuresModule: { showFeatures() {} },
    patch: (element: { id?: string }, html: string) => {
      if (element === afterList) afterList.innerHTML = html;
      if (element.id === 'p-body') rendered = html;
      if (element.id === 'p-more') rendered += html;
    },
  });
  let rendered = '';
  const task = { id: 'research-report', title: 'Research report', kind: 'research', state: 'ready', needs_you: true, updated: '2026-11-16' };
  const page = { p: 'trial', data: { project: { name: 'Trial', checks: ['test'], gates: { landing_limit: 4 } }, tasks: [task] } };
  paint.call(page);
  assert.match(rendered, /Needs you:<ul class="rows project-needs">research-report<\/ul>/);
  assert.match(afterList.innerHTML, /type="checkbox" value="research-report"[^>]*> Research report research-report/);
  task.needs_you = false;
  paint.call(page);
  assert.match(rendered, /In motion:<p class="hint">0 tasks built and not yet landed \(limit 4\)\. At the limit, other tasks wait their turn\.<\/p><ul class="rows">research-report<\/ul>/);
  assert.doesNotMatch(rendered, /Needs you:/);
  await context.test('Project shows the running check and only matching Board time while preserving specific waits', () => {
    const check = { ...task, id: 'check', state: 'checking', kind: undefined,
      stages: [{ name: 'Verify', state: 'in progress', label: 'Tests', expected_ms: 600000 }] };
    const draw = () => paint.call({ p: 'trial', data: { ...page.data, tasks: [check] } });
    overview.running.push({ ...running, id: 'other' });
    draw();
    assert.match(rendered, /<ul class="rows">Tests<\/ul>/);
    overview.running.push(running);
    draw();
    assert.match(rendered, /Tests, about 4 min left/);
    const queued = { ...check, state: 'queued', stages: [{ waiting_reason: 'Waiting for other tasks to land first.' }] };
    paint.call({ p: 'trial', data: { ...page.data, tasks: [
      { ...queued, id: 'dependency', after: ['research-report'] }, { ...queued, id: 'shared', overlap: { task: 'other', files: ['index.js'] } },
    ] } });
    assert.match(rendered, /dependencyshared/);
    assert.doesNotMatch(rendered, /Waiting for other tasks to land/);
  });
  task.state = 'done';
  paint.call(page);
  assert.match(rendered, /<summary>Research reports \(1 shown\)<\/summary>\s*<ul class="rows">research-report<\/ul>/);
  assert.doesNotMatch(rendered, /In motion:(?:<p class="hint">[^<]*<\/p>)?<ul/);
  assert.match(afterList.innerHTML, /No open tasks to wait for/);

});

test('live edits retain keyed rows, open details, focused inputs and selected logs', async () => {
  const { actionPending } = await import('../src/ui/api-action.js');
  const source = await readFile(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  const { morph, visibleInsertions } = runInNewContext(source.slice(source.indexOf('function nodeKey('), source.indexOf('const blockedPaint')) + '\n({ morph, visibleInsertions })', { anchoring: false, actionPending });
  class Element {
    nodeType = 1;
    nodeName: string;
    localName: string;
    parentNode?: Element;
    childNodes: Element[];
    attrs: Record<string, string> = {};
    constructor(tag: string, key = '', ...children: Element[]) {
      this.localName = tag; this.nodeName = tag.toUpperCase();
      if (key) this.attrs.id = key;
      this.childNodes = children;
      children.forEach(child => { child.parentNode = this; });
    }
    get nextSibling() { const siblings = this.parentNode?.childNodes || []; return siblings[siblings.indexOf(this) + 1] || null; }
    contains(node: Element): boolean { return this === node || this.childNodes.some(child => child.contains(node)); }
    getAttributeNames() { return Object.keys(this.attrs); }
    hasAttribute(name: string) { return name in this.attrs; }
    getAttribute(name: string) { return this.attrs[name] ?? null; }
    setAttribute(name: string, value: string) { this.attrs[name] = value; }
    removeAttribute(name: string) { delete this.attrs[name]; }
    matches(selector: string) {
      const selectors = selector.split(", ");
      return selectors.includes(this.localName)
        || this.localName === "input" && selectors.includes("input:not([data-try-device])") && !this.hasAttribute("data-try-device")
        || selectors.includes(".ticket") && this.hasAttribute("data-ticket");
    }
    closest(_selector?: string): Element | null { return null; }
    getClientRects() { return [this.getBoundingClientRect()]; }
    getBoundingClientRect() { return { top: 280, bottom: 400 }; }
    querySelectorAll(): Element[] { return []; }
    isEqualNode(other: Element) { return JSON.stringify(this.attrs) === JSON.stringify(other.attrs); }
    remove() {
      if (this.parentNode) this.parentNode.childNodes.splice(this.parentNode.childNodes.indexOf(this), 1);
      this.parentNode = undefined;
    }
    insertBefore(child: Element, before: Element | null) {
      child.remove();
      this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, child);
      child.parentNode = this;
    }
  }
  const input = new Element('input', 'draft'), details = new Element('details', '', input);
  const row = new Element('li', 'running', details), log = new Element('pre', 'output');
  const root = new Element('div', '', row, log);
  details.attrs.open = '';
  const fresh = () => new Element('div', '', new Element('li', 'new'), new Element('li', 'running',
    new Element('details', '', new Element('input', 'draft'))), new Element('pre', 'output'));
  const next = fresh();
  next.childNodes[2].attrs.title = 'New output';
  assert.equal(morph(root, next, [input, log]), false);
  assert.equal(root.childNodes[1], row);
  assert.equal(row.childNodes[0], details);
  assert.equal(details.childNodes[0], input);
  assert.ok(details.hasAttribute('open'));
  assert.equal(root.childNodes[2], log);
  assert.equal(log.attrs.title, undefined);
  assert.equal(morph(root, new Element('div'), [input]), null);
  assert.equal(root.childNodes.length, 3);
  assert.equal(morph(root, new Element('div'), []), true);
  assert.equal(root.childNodes.length, 0);

  const currentCard = new Element('article', 'current'), list = new Element('section', '', currentCard);
  const cards = () => {
    const incoming = new Element('article', 'incoming');
    incoming.attrs['data-ticket'] = '';
    return new Element('section', '', incoming, new Element('article', 'current'));
  };
  const waitForCards = (top: number, bottom: number, alreadyWaiting = false) =>
    (parent: Element, order: Element[], used: Set<Element>) => visibleInsertions(parent, order, used, top, bottom, alreadyWaiting);
  assert.equal(morph(list, cards(), [], false, [], waitForCards(80, 650)), false);
  assert.deepEqual(list.childNodes, [currentCard], 'a card is held when it would push visible content down');
  assert.equal(morph(list, cards(), [], false, [], waitForCards(300, 650, true)), false, 'scrolling farther down keeps a waiting card held');
  assert.equal(morph(list, cards(), [], false, [], waitForCards(300, 650)), true, 'a fresh card above the reading area can use scroll anchoring');
  assert.equal(list.childNodes[1], currentCard);

  const nextCard = new Element('article', 'next');
  nextCard.getBoundingClientRect = () => ({ top: 420, bottom: 540 });
  const spacedList = new Element('section', '', currentCard, nextCard);
  const incomingCard = new Element('article', 'incoming');
  incomingCard.attrs['data-ticket'] = '';
  const withNewCard = new Element('section', '', new Element('article', 'current'), incomingCard, new Element('article', 'next'));
  assert.equal(morph(spacedList, withNewCard, [], false, [], waitForCards(80, 410)), false, 'a card in a visible gap waits even when the next card is below the viewport');
  assert.deepEqual(spacedList.childNodes, [currentCard, nextCard]);

  const tryPanel = new Element('details', 'feature-try-panel');
  tryPanel.attrs['data-ticket'] = '';
  tryPanel.closest = (selector?: string) => selector?.includes('#feature-try-panel') ? tryPanel : null;
  assert.equal(visibleInsertions(list, [tryPanel, currentCard], new Set([currentCard]), 80, 650), 0,
    'a new Try it panel is shown immediately');

  const checkbox = Object.assign(new Element('input'), { defaultChecked: false, checked: true });
  const textarea = Object.assign(new Element('textarea'), { defaultValue: '', value: 'Edited' });
  const build = Object.assign(new Element('input', 'jira-build'), { defaultValue: '41', value: '42' });
  const diff = new Element('div', '', new Element('pre'));
  diff.attrs['data-diff-host'] = '';
  const emptySlot = new Element('div');
  emptySlot.attrs['data-diff-host'] = '';
  const fields = new Element('div', '', checkbox, textarea, build, diff);
  const renderFields = (number: string) => new Element('div', '',
    Object.assign(new Element('input'), { defaultChecked: false, checked: false }),
    Object.assign(new Element('textarea'), { defaultValue: '', value: '' }),
    Object.assign(new Element('input', 'jira-build'), { defaultValue: number, value: number }), emptySlot);
  morph(fields, renderFields('41'), []);
  assert.equal(checkbox.checked, true);
  assert.equal(textarea.value, 'Edited');
  assert.equal(build.value, '42');
  assert.equal(diff.childNodes.length, 1);
  morph(fields, renderFields('43'), []);
  assert.equal(build.value, '43', 'a changed build default is applied');

  const option = (value: string, saved: boolean, selected = saved) => Object.assign(new Element('option'), { value, defaultSelected: saved, selected });
  const select = (...options: Element[]) => Object.defineProperty(Object.assign(new Element('select', 'model', ...options), { multiple: false }), 'options', { get() { return this.childNodes; } });
  const model = select(option('a', true, false), option('b', false, true));
  const form = new Element('div', '', model);
  morph(form, new Element('div', '', select(option('a', true), option('b', false))), []);
  assert.equal((model.childNodes[1] as any).selected, true, 'an unsaved choice survives an unrelated paint');
  morph(form, new Element('div', '', select(option('a', false), option('b', false, false), option('c', true))), []);
  assert.deepEqual(model.childNodes.map((o: any) => o.selected), [false, false, true], 'a changed saved choice is applied');

  const output = new Element('details', 'console-detail');
  output.attrs.open = '';
  const task = new Element('div', '', output);
  assert.equal(morph(task, new Element('div'), [], false, [output]), null, 'a live paint cannot remove an open section on screen');
  assert.equal(task.childNodes[0], output);
  assert.equal(morph(task, new Element('div'), [], true, [output]), true, 'the owner can still dismiss it');

  const line = new Element('p', 'line'), reading = new Element('details', 'output', line);
  reading.attrs.open = '';
  const page = new Element('div', '', reading, new Element('p', 'count'));
  const finished = () => { const next = new Element('p', 'line'); next.attrs.title = 'Finished'; return new Element('div', '', new Element('details', 'output', next), new Element('p', 'count', new Element('span'))); };
  assert.equal(morph(page, finished(), [], false, [reading]), false, 'a live paint defers changes inside an open section on screen');
  assert.equal(line.attrs.title, undefined);
  assert.equal(page.childNodes[1].childNodes.length, 1, 'the rest of the region still updates');
  assert.equal(morph(page, finished(), [], false, []), true, 'the change lands once the section is closed');
  assert.equal(line.attrs.title, 'Finished');
  const feed = new Element('p', 'feed'), watched = new Element('details', 'console-detail', feed);
  watched.attrs.open = ''; watched.attrs['data-loading'] = '';
  const box = new Element('div', '', watched);
  const commands = (title: string) => { const next = new Element('p', 'feed'); next.attrs.title = title; return new Element('div', '', new Element('details', 'console-detail', next)); };
  assert.equal(morph(box, commands('first'), [], false, [watched]), true, 'a section still loading fills in once');
  assert.equal(feed.attrs.title, 'first');
  assert.equal(watched.attrs['data-loading'], undefined);
  assert.equal(morph(box, commands('newer'), [], false, [watched]), false, 'an open output box on screen is not changed by later commands');
  assert.equal(feed.attrs.title, 'first');
  assert.equal(morph(box, commands('newer'), [], false, []), true, 'the latest commands land once it is closed');
  assert.equal(feed.attrs.title, 'newer');

  const listeners = new Map<string, Function>();
  let frame: Function | undefined;
  const region = Object.assign(new Element('div', '', row), {
    isConnected: true, querySelectorAll: () => [], closest: () => null,
  });
  const document = {
    activeElement: input as Element | null,
    addEventListener: (event: string, fn: Function) => listeners.set(event, fn),
    createElement: () => ({ content: new Element('div') }),
  };
  const { patch, queuePaint } = runInNewContext(source.slice(source.indexOf('const queued ='), source.indexOf('// ---------- actions')) + '\n({ patch, queuePaint })', {
    document, window: { getSelection: () => null }, scrollY: 0, setTimeout: () => 1, clearTimeout() {},
    requestAnimationFrame: (fn: Function) => { frame = fn; return 1; },
  });
  let retried = false;
  patch(region, '', () => { retried = true; patch(region, ''); });
  assert.equal(region.childNodes[0], row);
  document.activeElement = null;
  listeners.get('focusout')!();
  frame!();
  assert.ok(retried, 'focusout calls the renderer for the latest state');
  assert.equal(region.childNodes.length, 0);
  const dismiss = new Element('button');
  region.insertBefore(dismiss, null);
  document.activeElement = dismiss;
  patch(region, '');
  assert.equal(region.childNodes.length, 0, 'a focused action can disappear after success');

  const editor = new Element('details', 'task-edit');
  editor.attrs.open = '';
  const tab = Object.assign(new Element('div', 'task-rest', editor), {
    querySelectorAll: (selector: string) => selector.includes('#task-edit[open]') ? [editor] : [],
    closest: () => null,
  });
  listeners.get('change')!({ isTrusted: false });
  patch(tab, '');
  assert.equal(tab.childNodes[0], editor, 'a change event the page dispatches itself does not count as the owner acting');
  queuePaint(tab, () => patch(tab, ''));
  listeners.get('click')!({ isTrusted: true });
  frame!();
  assert.equal(tab.childNodes[0], editor, 'a live frame during an input turn leaves the open editor in place');
  patch(tab, '');
  assert.equal(tab.childNodes.length, 0, 'switching tabs dismisses the open editor immediately');
});

test('live paint bursts coalesce and navigation discards the previous page work', async () => {
  const source = await readFile(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  const callbacks: Function[] = [];
  const api = runInNewContext(source.slice(source.indexOf('const queued ='), source.indexOf('function showAbove')) +
    '\n({ queuePaint, clear: () => queued.clear() })', {
    document: { addEventListener() {} }, holdAnchor: (write: Function) => write(),
    requestAnimationFrame: (fn: Function) => callbacks.push(fn),
  });
  const paints: string[] = [];
  api.queuePaint('task', () => paints.push('first'));
  api.queuePaint('task', () => paints.push('latest'));
  assert.equal(callbacks.length, 1);
  callbacks.pop()!();
  assert.deepEqual(paints, ['latest']);
  api.queuePaint('task', () => paints.push('old page'));
  api.clear();
  callbacks.pop()!();
  assert.deepEqual(paints, ['latest']);
  assert.match(source, /async function render\(\) \{\s*queued.clear\(\)/);
});

test('live paints wait until scrolling stops', async () => {
  const source = await readFile(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  const frames: Function[] = [], timers: Function[] = [], scroll: Function[] = [];
  const { queuePaint } = runInNewContext(source.slice(source.indexOf('const queued ='), source.indexOf('function showAbove')) + '\n({ queuePaint })', {
    document: { addEventListener() {} }, holdAnchor: (write: Function) => write(),
    addEventListener: (type: string, fn: Function) => { if (type === 'scroll') scroll.push(fn); },
    requestAnimationFrame: (fn: Function) => frames.push(fn), setTimeout: (fn: Function) => timers.push(fn),
  });
  const paints: string[] = [];
  scroll[0]();
  queuePaint('board', () => paints.push('painted'));
  frames.pop()!();
  assert.deepEqual(paints, [], 'nothing moves while the page is scrolling');
  assert.equal(timers.length, 1);
});

test('scroll anchoring uses a surviving reading position and leaves the page top alone', async () => {
  const source = await readFile(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  let offset = 0;
  const first = { isConnected: true, closest: () => null, getBoundingClientRect: () => ({ top: offset }) };
  const second = { ...first, getBoundingClientRect: () => ({ top: offset + 32 }) };
  const movements: number[] = [];
  const scope = {
    scrollY: 50, innerWidth: 800, scrollBy: (_x: number, y: number) => movements.push(y), showAbove() {},
    view: { contains: () => true, clientWidth: 800, getBoundingClientRect: () => ({ left: 0 }), querySelector: () => null },
    rail: { getBoundingClientRect: () => ({ bottom: 0 }) },
    document: { elementsFromPoint: (_x: number, y: number) => [y < 32 ? first : second] },
  };
  const hold = runInNewContext(source.slice(source.indexOf('let anchoring'), source.indexOf('// A surviving control')) + '\nholdAnchor', scope);
  hold(() => { offset += 20; });
  hold(() => { first.isConnected = false; offset -= 12; });
  scope.scrollY = 0;
  hold(() => { offset += 30; });
  assert.deepEqual(movements, [20, -12]);

  // The sample lands in list padding: the list's top stays put while its visible rows move down.
  let rowTop = 40;
  const visible = { isConnected: true, closest: () => null, nextElementSibling: null, getBoundingClientRect: () => ({ top: rowTop, bottom: rowTop + 30 }) };
  const gone = { ...visible, nextElementSibling: visible, getBoundingClientRect: () => ({ top: -60, bottom: -20 }) };
  const list = { ...first, firstElementChild: gone, getBoundingClientRect: () => ({ top: -100, bottom: 600 }) };
  scope.scrollY = 50;
  scope.document.elementsFromPoint = () => [list];
  hold(() => { rowTop += 30; });
  assert.deepEqual(movements, [20, -12, 30], 'a row inserted above the visible rows is corrected');
});

test('local addresses in output are clickable', async () => {
  const source = await readFile(new URL('../src/ui/view-helpers.js', import.meta.url), 'utf8');
  const webLinks = runInNewContext(source.slice(source.indexOf('function webLinks('), source.indexOf('\n// Minimal, safe markdown')) + '\nwebLinks');
  assert.equal(webLinks('Open http://127.0.0.1:3000'), 'Open <a href="http://127.0.0.1:3000" target="_blank" rel="noopener">http://127.0.0.1:3000</a>');
});

test('the UI sends the selected artifact in a DELETE request body', async () => {
  const source = await readFile(new URL('../src/ui/view-helpers.js', import.meta.url), 'utf8');
  let request: RequestInit | undefined;
  const api = runInNewContext(source.slice(source.indexOf('function api('), source.indexOf('\nconst sameDay')) + '\napi', {
    runApiAction: (request: () => Promise<unknown>) => request(),
    fetch: async (_path: string, init: RequestInit) => {
      request = init;
      return { ok: true, json: async () => ({}) };
    },
  });
  await api('/api/projects/trial/release/storage/file', { method: 'DELETE', body: { file: '/temp/app.zip' } });
  assert.equal(request?.method, 'DELETE');
  assert.equal(request?.body, '{"file":"/temp/app.zip"}');
});

test('research page uses task styling, live history and usage without note metadata or repeated sources', async () => {
  const source = await readFile(new URL('../src/ui/page-task.js', import.meta.url), 'utf8');
  const app = await readFile(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  const actionsHtml = runInNewContext(app.slice(app.indexOf('function actionsFor('), app.indexOf('function tryHtml('))
    + app.slice(app.indexOf('function actionsHtml('), app.indexOf('function agentNote(')) + '\nactionsHtml', {
    stopAdvice, planRiskActions, esc, mergeReady, store: { pending: new Map(), drafts: new Map(), errors: new Map() },
  });
  const helpers = await readFile(new URL('../src/ui/view-helpers.js', import.meta.url), 'utf8');
  const cacheUsage = runInNewContext(helpers.slice(helpers.indexOf('const PRICES ='), helpers.indexOf('// Link plain web')) + '\ncacheUsage');
  const start = source.indexOf('    paint(immediate', source.indexOf('export const task'));
  const elements = Object.fromEntries(['task', 'task-rest', 'conversation', 'diff-host'].map(id => [id, { innerHTML: '', addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] }]));
  let boundJiraTask: string | undefined;
  const paint = runInNewContext(source.slice(source.indexOf('function reviewDetail'), source.indexOf('function reviewNotes'))
    + source.slice(source.indexOf('function taskLinks('), source.indexOf('\nexport const task')) + '\n({' + source.slice(start, source.lastIndexOf('\n  };')) + '}).paint', {
    bind() {}, api() {}, taskRequirements, researchModule: { researchPage, wireTeamChoice }, bindStageRail, taskStop, imagePreview, featuresModule: { bindTaskFeature, taskFeatureName, taskFeatureStatus, taskFeatureControls }, document: { getElementById: (id: string) => elements[id], querySelector: () => null },
    jiraNoteForm, bindTaskJira: (_root: unknown, _changes: unknown, task: Task) => { boundJiraTask = task.id; },
    tnum: (id: string) => id + ' ', remember() {}, friendlyTime, esc: (s: unknown) => String(s ?? ''), clock: (s: string) => s,
    taskWaiting, bindTaskWaiting, loadOverview() {},
    LIVE: new Set(['running']), store: { overview: { running: [] }, activity: new Map([['r', 'Reading official docs']]) },
    cacheUsage, tokens: (n: number) => String(n), section: (name: string, _count: unknown, body: string) => name + body,
    trail: ([href, name]: string[]) => `<nav><a href="${href}">${name}</a></nav>`, projectName: (id: string) => id === 'other' ? 'Other project' : 'Trial',
    stateClass: () => 'tone-info', stateWord: (t: { state: string }) => t.state === 'ready' ? 'Report ready' : 'Researching', agentNote: () => '', statusSentence: () => 'Investigating', actionsHtml, backlogControls: () => '',
    md: (s: string) => s, patch: (el: { innerHTML: string }, html: string) => { el.innerHTML = html; },
  });
  const page = { data: { task: { id: 'r', kind: 'research', project: 'trial', title: 'Question', state: 'ready', result: '---\ndescription: private metadata\n---\n## Short answer\nAnswer\n## Sources\nDuplicate URL\n\n## Follow-up: More\nMore answer\n## Sources\nOther duplicate', research: { note: 'research/answer.md', report: { short_answer: 'Answer', flags: [], findings: [], proposals: [{ title: 'Next', request: 'Do it', size: 'small', finding: 1 }] } } }, events: [{ t: 'today', text: 'Started' }], runs: [{ step: 'research', tokens: { input: 10 } }] } };
  Object.assign(page.data, {
    category_info: { category: 'research', source: 'research' }, categories: { research: 'Research and reports' },
    can_move_to_feature: true, task_features: [{ name: 'Offline reading', branch: 'feature/offline', open: true }],
  });
  paint.call(page);
  assert.match(elements.task.innerHTML, /<h1[^>]*>Question<\/h1>\s*<div class="task-meta soft">\s*<button[^>]*data-copy-id="r"[^>]*>r<\/button>\s*<span>Trial<\/span>\s*<span>Research<\/span>\s*<span class="state tone-info">Report ready<\/span>\s*<span[^>]+>0 min in total<\/span>\s*<\/div><\/header>\s*<section class="card stack action-area" data-turn>[\s\S]*?<h2>The short answer<\/h2>/);
  assert.equal((elements.task.innerHTML.match(/>Trial<\/a>/g) || []).length, 1);
  assert.equal((elements.task.innerHTML.match(/>Question</g) || []).length, 1);
  assert.doesNotMatch(elements.task.innerHTML, /task-bar|pchip/);
  assert.match(elements.task.innerHTML, /Looked at[\s\S]*<summary>Add to a feature<\/summary>[\s\S]*<label for="task-category">Kind of task<\/label>/);
  assert.match(elements.task.innerHTML, /<foreman-suggestions data-key="\/api\/tasks\/r\/suggested-tasks\/research">/);
  assert.doesNotMatch(elements.task.innerHTML, /private metadata|Duplicate URL|Other duplicate/);
  assert.match(elements.task.innerHTML, /More answer/);
  assert.match(elements['task-rest'].innerHTML, /What happened.*Started/);
  Object.assign(page.data.task, { also_read: ['other'] });
  page.data.task.state = 'running';
  paint.call(page);
  assert.match(elements.task.innerHTML, /<span>Can also read: Other project<\/span>/);
  assert.match(elements['task-rest'].innerHTML, /Reading official docs/);
  assert.match(elements['task-rest'].innerHTML, /id="usage-detail"/);

  Object.assign(page.data.task, { jira_key: 'HELP-95' });
  paint.call({ ...page, taskJira: jiraTaskState('r'), jira: { done_assignee: 'owner', done_assignee_name: 'Mitch' } });
  assert.match(elements.task.innerHTML, /Add a note to Jira[\s\S]*Assign to Mitch[\s\S]*Add note to Jira/);
  assert.equal(boundJiraTask, 'r');

  paint.call({ data: { task: { id: 'b', kind: 'batch', project: 'trial', state: 'ready', batch: { order: [] } }, events: [], runs: [] } });
  assert.deepEqual(elements.task.innerHTML.match(/<button class="primary"[^>]*>[^<]*/g), ['<button class="primary" id="approve-batch">Approve batch']);
});

test('research report renders findings, empty suggestions and older reports', () => {
  const page = { data: { task: { id: 'r', kind: 'research', project: 'trial', title: 'Question', state: 'ready', result: '---\ndescription: private metadata\n---\n## Short answer\nAnswer\n## Sources\nDuplicate URL\n\n## Follow-up: More\nMore answer\n## Sources\nOther duplicate', current_stage: 'You', stages: [
    { name: 'Research', state: 'done', label: 'Research complete' },
    { name: 'You', state: 'waiting on you', label: 'Report ready' },
    { name: 'Done', state: 'not started', label: 'Not started' },
  ], research: { note: 'research/answer.md', report: {
    short_answer: 'Answer', flags: [], findings: [{ title: 'Finding', detail: 'Evidence', sources: [{ title: 'Code', path: 'answer.js' }] }],
    proposals: [{ title: 'Next', request: 'Do it', size: 'small', finding: 1 }],
  } } } } };
  const empty = () => '';
  const render = () => researchPage(page, {
    esc: String, md: String, trail: empty, projectName: () => 'Trial',
    categoryControls: '', trialBadge: '', statusSentence: () => 'Investigating', stateClass: empty, agentNote: empty,
    live: false, stop: undefined,
    actionsHtml: empty, backlogControls: empty, taskLinks: empty, taskEditor: empty, imagePreview, tnum: String, stateWord: empty,
  });
  let html = render();
  assert.match(html, /The short answer<\/h2>\s*<p class="research-answer">Answer/);
  assert.match(html, /data-task-stage="Research"[\s\S]+data-task-stage="You"[\s\S]+data-task-stage="Done"/);
  assert.match(html, /Trial<\/span>\s*<span>Research<\/span>[\s\S]*?0 min in total/);
  assert.match(html, /data-stage-rail[\s\S]*?data-turn[\s\S]*?The short answer/);
  assert.match(html, /This report did not record a confidence rating/);
  assert.match(html, /<foreman-suggestions data-key="\/api\/tasks\/r\/suggested-tasks\/research">/);
  assert.doesNotMatch(html, /private metadata|Duplicate URL|Other duplicate/);
  assert.match(html, /More answer/);

  const { report } = page.data.task.research;
  Object.assign(report, {
    confidence: { level: 'High', basis: 'The evidence agrees.' },
    method: 'Compared the code with the sample output.',
    looked_at: ['answer.js, lines 1–3', 'sample.txt'],
  });
  page.data.task.state = 'done';
  page.data.task.current_stage = 'Done';
  html = render();
  assert.doesNotMatch(html, /data-turn/);
  assert.match(html, /High\. The evidence agrees\./);
  assert.match(html, /Compared the code with the sample output/);
  assert.match(html, /href="\/p\/trial\/notes\/research%2Fanswer.md">Read the full report/);
  assert.match(html, /Looked at[\s\S]+answer.js, lines 1–3[\s\S]+sample.txt/);
  report.findings = [];
  report.proposals = [];
  html = render();
  assert.match(html, /This report suggests no tasks to create/);
  assert.doesNotMatch(html, /foreman-suggestions/);
});

async function loadSuggestionList(api: Function = () => {}) {
  const source = await readFile(new URL('../src/ui/suggested-tasks.js', import.meta.url), 'utf8');
  class Element { innerHTML = ''; dataset = { key: '/api/tasks/r/suggested-tasks/research' }; }
  let List: any;
  runInNewContext(source.replace(/^import .*\n/gm, '').replace(/^export /gm, '') + '\ninstallSuggestionLists(api, () => "Queued");', {
    api, stageReceipt,
    HTMLElement: Element, customElements: { define: (_name: string, constructor: unknown) => { List = constructor; } },
  });
  return new List();
}

test('suggestion controls default dependent work to ordered and offer alternatives individually', async () => {
  const list = await loadSuggestionList();
  list.data = { project: 'trial', source_project: 'trial', feature_name: 'Offline reading', features: [] };
  list.rows = [{ index: 0, title: 'Save', size: 'small', evidence: { title: 'Offline copy', detail: 'No local copy exists.' } }, { index: 1, title: 'Open', order_reason: '2 builds on 1.', after: [0], project: 'other' }];
  list.paint();
  assert.match(list.innerHTML, /<ul class="rows flat"><li class="suggestion-row"/);
  assert.doesNotMatch(list.innerHTML, /class="card/);
  assert.match(list.innerHTML, /value="ordered" selected/);
  assert.match(list.innerHTML, /Make all 2 tasks/);
  assert.match(list.innerHTML, /Finding and task details[\s\S]+Offline copy[\s\S]+Small[\s\S]+<\/details>[\s\S]+Make this a task/);
  assert.match(list.innerHTML, /A new feature: Offline reading/);
  assert.match(list.innerHTML, /create Save first[\s\S]*?Suggested project: other[\s\S]*?<details[\s\S]*?<\/details>[\s\S]*?data-project="other">Make this a task/);
  list.rows.forEach((row: { alternative?: boolean }) => { row.alternative = true; });
  list.paint();
  assert.doesNotMatch(list.innerHTML, /data-batch|data-mode|data-feature/);
  assert.match(list.innerHTML, /Alternative\. Pick one option\.<\/p>\s*<details/);
  assert.equal((list.innerHTML.match(/Make this a task/g) ?? []).length, 2);
  list.dataset.key = '/api/tasks/r/suggested-tasks/options';
  list.paint();
  assert.match(list.innerHTML, /<ul class="rows"><li class="card suggestion-row"/);
});

test('making a chat suggestion replaces the button with the linked task and its stage', async () => {
  const posts: string[] = [];
  const list = await loadSuggestionList(async (path: string, options?: { method: string }) => {
    if (options?.method === 'POST') posts.push(path);
    return { task: { id: 'trial-0001', state: 'queued' } };
  });
  const status = { textContent: '' };
  list.dataset = { key: '/api/projects/trial/suggested-tasks/chat/reply' };
  list.data = { project: 'trial', source_project: 'trial', features: [] };
  list.rows = [{ index: 0, title: 'Save the guide' }];
  list.querySelectorAll = () => [];
  list.querySelector = (selector: string) => selector === '[data-status]' ? status : null;
  list.setAttribute = list.removeAttribute = () => {};
  list.paint();
  assert.match(list.innerHTML, /Make this a task/);
  const button = {
    dataset: {}, closest: () => ({ dataset: { index: '0' } }),
    hasAttribute: (name: string) => name === 'data-single',
  };
  await list.choose({ target: { closest: () => button } });
  assert.deepEqual(posts, ['/api/projects/trial/chat/suggestions/reply/0']);
  assert.match(list.innerHTML, /href="\/t\/trial-0001">trial-0001<\/a>.*data-stage-state="idle">Queued/);
  assert.doesNotMatch(list.innerHTML, /Make this a task/);
  assert.equal(status.textContent, 'Task created.');
});

test('task Overview names the shared file missing in the current run', async () => {
  const source = await readFile(new URL('../src/ui/page-task.js', import.meta.url), 'utf8');
  const start = source.indexOf('      const baseHint ='), end = source.indexOf('      const tabBar =', start);
  const render = runInNewContext('(events, tab = "overview", turn = false) => {' + source.slice(start, end)
    + 'return typeof missingShareHint === "undefined" ? "" : missingShareHint; }', { behind: false, esc: String });
  const missing = { type: 'share', text: "Couldn't find .env in your checkout to share.", t: 'today', data: {} } as TaskEvent;
  const missingLocal = { ...missing, text: "Couldn't find .env.local in your checkout to share." };
  const started = { ...missing, type: 'run-started', text: 'Started' };
  const oldMissing = { ...missing, text: "Couldn't find old-input in your checkout to share." };
  const events = [oldMissing, started, missing, missingLocal, missing];
  for (const history of [false, true]) {
    const hint = render(taskActivity(events, history).events);
    assert.match(hint, /<p class="hint" role="status">/);
    assert.match(hint, /\.env, \.env\.local/);
    assert.equal(hint.match(/\.env\b/g)?.length, 2);
    assert.doesNotMatch(hint, /old-input/);
  }
  assert.equal(render(taskActivity([missing, started], false).events), '');
  assert.equal(render(taskActivity([started], false).events), '');
  assert.equal(render(taskActivity([started, missing], false).events, 'changes'), '');
  assert.match(render(taskActivity([started, missing], false).events, 'changes', true), /missing shared files/);
});

test('task history shows review findings and notes separately and keeps older review text readable', async () => {
  const source = await readFile(new URL('../src/ui/page-task.js', import.meta.url), 'utf8');
  const render = runInNewContext(source.slice(source.indexOf('function reviewDetail'), source.indexOf('function reviewNotes')) + '\n({ history: reviewHistoryEvent, checks: gateDetail })', { esc, md });
  const event = { type: 'gate-finished', text: 'Adversarial review failed: 1 blocking finding: Fix the retry.',
    data: { gate: 'review', status: 'failed', findings: [{ priority: 'P1', file: 'src/retry.ts', text: 'Fix the retry.' }],
      notes: [{ text: 'Cover the empty response.' }] } };
  assert.match(render.history(event), /<summary>Adversarial review failed: 1 blocking finding<\/summary>[\s\S]*<h4>Blocking findings<\/h4>[\s\S]*<code>src\/retry.ts<\/code>[\s\S]*<h4>Follow-up notes<\/h4>[\s\S]*Cover the empty response/);
  assert.match(render.history({ ...event, text: 'Adversarial review passed: No blocking findings. Check retry. W-123abc Tests updated.',
    data: { gate: 'review', status: 'passed' } }), /<summary>Adversarial review passed: No blocking findings<\/summary><p>Check retry\.<\/p><p>W-123abc Tests updated\.<\/p>/);
  const notes = ['First ordinary note without punctuation', 'Second ordinary note.', 'Needs a device check: Open the task.', 'Needs a device check: Expand the result.'];
  const record = { gate: 'security', at: '2026-12-21T10:00:00Z', findings: [], notes };
  const detail = ['No blocking findings.', ...notes, 'Reviewed by a different provider.'].join(' ');
  const passed = { type: 'gate-finished', t: '2026-12-21T10:01:00Z', text: 'Security review passed: ' + detail,
    data: { gate: 'security', status: 'passed', notes: [{ text: notes[0] }, { text: notes[1] }] } };
  for (const html of [render.history(passed, [record]), render.checks({ key: 'security', detail }, [record])]) {
    assert.match(html, /Follow-up notes[\s\S]*<li>\s*<p>First ordinary note without punctuation<\/p><\/li><li>\s*<p>Second ordinary note\.<\/p><\/li>/);
    assert.match(html, /Device checks[\s\S]*<p>Open the task\.<\/p><\/li><li>\s*<p>Expand the result\.<\/p><\/li><\/ul><p>Reviewed by a different provider\.<\/p>/);
    assert.equal(html.split('First ordinary note').length, 2);
  }
  assert.match(render.checks({ key: 'review', detail: '1 blocking finding: Fix the retry.' }, [
    { gate: 'review', findings: [{ text: 'Fix the retry.' }], notes: [] },
  ]), /Show details[\s\S]*Blocking findings[\s\S]*Fix the retry/);
});

test('task history keeps the same row keys when the oldest visible event rolls off', async () => {
  const source = await readFile(new URL('../src/ui/page-task.js', import.meta.url), 'utf8');
  const start = source.indexOf('      const stepLabels ='), end = source.indexOf('      const total =', start);
  const renderLog = runInNewContext('(events => {' + source.slice(start, end) + 'return log; })', {
    live: null, friendlyTime, md, esc: String, reviewHistoryEvent: () => "", data: {},
  });
  const events = Array.from({ length: 74 }, (_, i) => ({ t: 'same time', type: 'activity', text: String(i) }));
  const rows = () => [...String(renderLog(events)).matchAll(/<li data-key="([^"]+)"><time[^>]*>[^<]*<\/time><div class="prose"><p>(\d+)<\/p>/g)]
    .map(([, key, text]) => ({ key, text }));
  const before = rows();
  events.push({ t: 'same time', type: 'activity', text: '74' });
  const after = rows();
  assert.equal(before.length, 10);
  assert.equal(new Set([...before, ...after].map(row => row.key)).size, 11);
  assert.deepEqual(after.slice(1), before.slice(0, -1));
});

test('research model picker uses shared labels and disables the inherited model', async () => {
  const source = await readFile(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  const fields = runInNewContext(source.slice(source.indexOf('const MODELS ='), source.indexOf('function readModelRule(')) + '\nmodelRuleFields', { esc: (s: string) => s });
  const inherited = fields('research', 'research', null, { agent: 'codex', model: 'gpt-6.1-sol' }, 'Same as planning');
  assert.match(inherited, /Research agent/);
  assert.match(inherited, />Claude<\/option>/);
  assert.match(inherited, />Codex<\/option>/);
  assert.match(inherited, /id="mr-research-m" disabled/);
  assert.match(inherited, /Same as planning/);
  const explicit = fields('research', 'research', { agent: 'codex', model: 'gpt-6.1-sol' }, { agent: 'claude', model: 'opus' }, 'Same as planning');
  assert.doesNotMatch(explicit, /id="mr-research-m" disabled/);
  assert.match(explicit, /GPT-6.1 Sol/);
});

test('stuck research shows the reason and recommendation alongside the original request', async () => {
  const source = await readFile(new URL('../src/ui/page-task.js', import.meta.url), 'utf8');
  const start = source.indexOf('      if (t.kind === "research") {');
  const end = source.indexOf('        patch(document.getElementById("task-rest"), history);', start);
  const reason = 'The research source could not be reached.';
  const recommendation = { key: 'retry', recovered: 2, total: 3 };
  const task = {
    kind: 'research', needs_you: true, stop_advice: 'Press Try again with a note because the source needs clarification.', title: 'Which version?', request: 'Compare support dates.', project: 'trial',
    attachments: [{ name: 'context.txt', url: '/attachment' }], state: 'stuck', current_stage: 'Research',
    stages: [{ name: 'Research', state: 'in progress', label: 'Researching' }],
  };
  let rendered = '';
  const render = runInNewContext(source.slice(source.indexOf('function taskLinks('), source.indexOf('\nexport const task')) + '\n(function (immediate = false) {\n' + source.slice(start, end) + '\n}})', {
    t: task, live: null, waiting: taskWaiting(task, { running: [] }), howTo: '', stop: taskStop(task, recommendation, reason), researchModule: { researchPage }, imagePreview,
    tnum: (id: string) => id + ' ',
    categoryControls: '', trialBadge: '', stateClass: () => 'tone-bad', wireTaskControls() {}, bindStageRail() {},
    root: {}, esc: (s: string) => s, md: (s: string) => s, trail: () => '', projectName: () => 'Trial',
    stateWord: () => 'Researching', agentNote: () => '', statusSentence: () => reason, backlogControls: () => '',
    actionsHtml: () => '',
    patch: (_element: unknown, html: string) => { rendered = html; },
  });
  render.call({ data: { task } });
  assert.match(rendered, /data-stage-state="failed"/);
  assert.match(rendered, /Why it is stuck[\s\S]*The research source could not be reached[\s\S]*<summary>Snooze<\/summary>/);
  assert.doesNotMatch(rendered, /Choose an option below/);
  assert.match(rendered, /Press Try again with a note because/);
  assert.match(rendered, /Your question and details/);
  assert.match(rendered, /Which version\?/);
  assert.match(rendered, /Compare support dates\./);
  assert.match(rendered, /href="\/attachment"/);
});

async function loadChatInSandbox(globals: Record<string, unknown>) {
  const source = await readFile(new URL('../src/ui/chat.js', import.meta.url), 'utf8');
  const { suggestionList } = await import('../src/ui/suggested-tasks.js');
  const script = source.replace(/^(?:import |export \{).*\n/gm, '').replace(/^export (?=function )/gm, '');
  return runInNewContext(script + '\nObject.assign(mountChat, { chatEvent })', { ...globals, fallbackTitle, fitText, imagePreview, suggestionList });
}

test('script changes show copyable lines without a task or an apply action', async t => {
  const { store, json } = await fixture(t, undefined, { inMemory: true });
  const change = { type: 'script-change', file: 'data/projects/ibird-react/release.sh', old: '  echo <old>', new: '  echo "new"\n  exit' };
  const changes = [change, { ...change, new: '' }, { ...change, old: '' }];
  const suggestions = chatSuggestions(changes, 'project');
  assert.deepEqual(suggestions, changes);
  assert.deepEqual(chatSuggestions([{ ...change, new: change.old }, { ...change, old: '', new: '' }], 'task'), []);
  const message = await store.saveChat('project', 'ibird-react', { id: 'reply', t: new Date().toISOString(), role: 'agent', state: 'answered', text: 'Change these lines.', suggestions });
  let click!: Function;
  const host = { innerHTML: '', querySelector: () => null, addEventListener(name: string, fn: Function) { if (name === 'click') click = fn; } };
  const mount = await loadChatInSandbox({ addEventListener() {} });
  mount(host, { scope: 'project', id: 'ibird-react', api: async () => ({ messages: [message] }) });
  await new Promise(resolve => setImmediate(resolve));
  for (const archived of [false, true]) {
    if (archived) await click({ target: { closest: (s: string) => s === '[data-conversation]' && { dataset: { conversation: 'previous' } } } });
    assert.equal(host.innerHTML.includes('Earlier conversation</h2>'), archived);
    assert.match(host.innerHTML, /Edit this file on your Mac\. No task can change it\./);
    assert.match(host.innerHTML, /Insert the new lines/);
    assert.match(host.innerHTML, /Remove the old lines/);
    for (const value of [change.file, change.old, change.new]) assert.ok(host.innerHTML.includes('data-copy="' + esc(value) + '"'));
    assert.doesNotMatch(host.innerHTML, /New task from this|data-apply|data-copy=""|<old>/);
  }
  assert.equal((await json('/api/projects/ibird-react/chat/suggestions/reply/0', 'POST', {})).status, 409);
});

test('Wrong project blocks handoff only for files in Foreman data', async t => {
  const { store, json } = await fixture(t, undefined, { inMemory: true });
  await store.writeProject({ ...await store.getProject('ibird-react'), id: 'other', name: 'Other' });
  const source = await readFile(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  const actionsFor = runInNewContext(source.slice(source.indexOf('function actionsFor('), source.indexOf('function tryHtml(')) + '; actionsFor', { planRiskActions, retryNote });
  for (const file of [store.root + '/settings.json', 'data/projects/ibird-react/release.sh', 'data/projects/ibird-react/Release Scripts/release.sh', store.root + '/Try it/run.sh', 'data/species.json', '/repo/data/projects/other/file']) {
    const { id } = await store.createTask('ibird-react', { title: 'Fix release', request: 'Fix this file.' });
    const reason = file.includes(' ') ? 'In ' + store.root + '/projects/ edit `' + file + '`.' : 'Edit ' + file + '.';
    await store.updateTask(id, task => ({ ...task, mismatch: { project: 'other', reason } }));
    assert.ok((await store.transition(id, 'stuck', 'Wrong project: this work belongs in other. Hand it off.')).ok);
    const task = await store.getTask(id), actions = actionsFor(task);
    const result = await json('/api/tasks/' + id + '/handoff', 'POST', {});
    if (file.startsWith(store.root) || file.startsWith('data/projects/')) {
      assert.ok(task.stop_advice?.includes(file.replace(/^data\//, store.root + '/')));
      assert.doesNotMatch(task.needs_you_reason, /Hand it off/);
      assert.ok(!actions.some((a: { key: string }) => a.key === 'handoff'));
      assert.equal(result.status, 409);
    } else {
      assert.equal(actions[0].key, 'handoff');
      assert.ok(actions[0].primary);
      assert.equal(actions[1].label, 'Try again');
      assert.ok(!actions[1].primary);
      const later = actionsFor({ ...task, needs_you_reason: testsBudgetStop });
      assert.equal(later[0].label, 'Give tests 45 more minutes');
      assert.ok(later[0].primary);
      assert.equal(result.status, 201);
    }
  }
});

test('chat drafts and converted conversations shorten paths before cutting titles', async t => {
  const { store, json } = await fixture(t, undefined, { inMemory: true });
  const text = 'Fix iOS/Android in /Users/' + 'long/'.repeat(15) + 'release.sh. More details.';
  const title = 'Fix iOS/Android in release.sh.';
  let draft, click!: Function;
  const mount = await loadChatInSandbox({ addEventListener() {}, location: {}, sessionStorage: { setItem(_key: string, value: string) { draft = JSON.parse(value); } } });
  const host = { innerHTML: '', querySelector: () => null, addEventListener(name: string, fn: Function) { if (name === 'click') click = fn; } };
  mount(host, { scope: 'project', id: 'ibird-react', api: async () => ({ messages: [{ id: 'reply', role: 'agent', text }] }) });
  await new Promise(resolve => setImmediate(resolve));
  await click({ target: { closest: (s: string) => s === '[data-work]' && { dataset: { message: 'reply', work: 'task' } } } });
  assert.deepEqual(draft, { title, request: text, kind: 'task' });
  await store.saveChat('project', 'ibird-react', { id: 'question', t: new Date().toISOString(), role: 'you', state: 'answered', text });
  assert.equal((await json('/api/projects/ibird-react/chat/task', 'POST', {})).data.task.title, title);
  assert.equal(fallbackTitle('Fix "/Users/Anthony/My Project/release.sh"'), 'Fix "release.sh"');
  assert.equal(fallbackTitle("Use '/Users/Me/My Project/Try it.sh' on iOS/Android"), "Use 'Try it.sh' on iOS/Android");
  assert.ok(fallbackTitle('  \n').trim());
});

for (const state of ['ready', 'running', 'stuck'] as const) test(`task chat addition on ${state} saves once and explains the next step`, async t => {
  const { store, json } = await fixture(t, undefined, { inMemory: true });
  const { id } = await store.createTask('ibird-react', { title: 'Chat', request: 'Original' });
  await store.updateTask(id, task => ({ ...task, state: state === 'stuck' ? 'running' : state }));
  if (state === 'stuck') assert.ok((await store.transition(id, 'stuck', 'The check failed.')).ok);
  const text = 'Check images too.';
  const message = await store.saveChat('task', id, { id: 'reply', t: new Date().toISOString(), role: 'agent', state: 'answered', text, suggestions: [{ type: 'amend', text }] });
  const mount = await loadChatInSandbox({ addEventListener() {}, innerHeight: 800, scrollY: 0, document: { body: { scrollHeight: 800 } } });
  let click!: Function;
  const host = { innerHTML: '', querySelector: () => null, addEventListener(name: string, fn: Function) { if (name === 'click') click = fn; } };
  let posts = 0;
  const source = await readFile(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  const actionsFor = runInNewContext(source.slice(source.indexOf('function actionsFor('), source.indexOf('function tryHtml(')) + '; actionsFor', { planRiskActions, retryNote });
  const stopped = await store.getTask(id);
  const chat = mount(host, { scope: 'task', id, canStart: () => state === 'ready',
    stuckContext: () => ({ task: stopped, actions: actionsFor(stopped) }),
    async api(path: string, options: any) {
      if (!options) return { messages: [message] };
      posts++;
      const response = await json(path, options.method, options.body);
      if (response.status !== 200) throw new Error(response.data.error);
      return response.data;
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  const start = String(state === 'ready');
  assert.equal(host.innerHTML.split(state === 'ready' ? 'Add and start work' : 'Add to this task').length, 3);
  const suggestion = state !== 'running';
  const dataset = suggestion ? { apply: 'reply', index: '0', start } : { message: 'reply', work: 'amend', start };
  const event = { target: { closest: (selector: string) => selector === (suggestion ? '[data-apply]' : '[data-work]') ? { dataset } : null } };
  await Promise.all([click(event), click(event)]);
  assert.equal(posts, 1);
  assert.match(host.innerHTML, { ready: /Changes queued/, running: /at its next step/, stuck: /Press Try again with a note/ }[state]);
  if (state === 'stuck') {
    stopped.needs_you_reason = testsBudgetStop;
    chat.repaint();
    assert.match(host.innerHTML, /Press Give tests 45 more minutes to continue\. The agent will read it the next time it works on this task/);
    assert.doesNotMatch(host.innerHTML, /Press Try again/);
  }
  assert.doesNotMatch(host.innerHTML, /data-work="amend"|data-apply=/);
  const task = await store.getTask(id);
  assert.equal(task.state, state === 'ready' ? 'queued' : state);
  assert.equal(task.request, state === 'ready' ? 'Original' : 'Original\n\nAdded from chat:\n' + text);
  const changes = (await store.readEvents(id)).filter(e => e.data.action === 'request-changes');
  assert.deepEqual(changes.map(e => e.data.note), state === 'ready' ? [text] : []);
});

test('project chat with only a preparation failure offers its fix without conversation conversion', async () => {
  const host = { innerHTML: '', querySelector: () => null, addEventListener() {} };
  const mount = await loadChatInSandbox({ addEventListener() {} });
  mount(host, {
    scope: 'project', id: 'trial', title: 'Chat', hint: 'Message', onConvert() {},
    async api() {
      return { messages: [{
        id: 'failed', t: '2026-12-21T14:00:00Z', role: 'agent', state: 'failed',
        text: 'This project has no .gitignore.',
        suggestions: [{ type: 'task', title: 'Add a .gitignore with node_modules/' }],
      }] };
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(host.innerHTML, /suggested-tasks\/chat\/failed/);
  assert.doesNotMatch(host.innerHTML, /data-convert|New task from this|Research this/);
});

test('chat shows the receipt before the reply and switches to and from a saved conversation', async () => {
  const listeners = new Map<string, Function[]>();
  const textarea = { value: '', style: {}, scrollHeight: 60, offsetHeight: 62, clientHeight: 60, focus() {} };
  const host = {
    innerHTML: '', isConnected: true,
    querySelector: (selector: string) => selector === 'textarea' && host.innerHTML.includes('<textarea') ? textarea : null,
    querySelectorAll: () => [],
    addEventListener(event: string, callback: Function) { listeners.set(event, [...(listeners.get(event) || []), callback]); },
  };
  const t = '2026-11-22T14:00:00Z';
  const message = { id: 'current', t, role: 'you', state: 'sent', text: 'Where is the guide?' };
  const current: object[] = [];
  const mount = await loadChatInSandbox({
    document: { activeElement: null, body: { scrollHeight: 300 } }, innerHeight: 100, scrollY: 0,
    sessionStorage: { getItem: () => '', removeItem() {} },
    addEventListener() {}, removeEventListener() {}, clearTimeout() {}, setTimeout: () => 1,
  });
  const chat = mount(host, {
    scope: 'project', id: 'trial', title: 'Chat', hint: 'Message',
    async api(path: string, options?: { method: string }) {
      if (options?.method === 'POST') {
        current.push(message);
        return { message };
      }
      if (path.endsWith('/earlier/previous')) return {
        messages: [
          { id: 'previous', t, role: 'you', state: 'answered', text: 'Previous question', source: 'telegram' },
          { id: 'previous-reply', t, role: 'agent', state: 'answered', text: 'Try this.', reply_to: 'previous',
            suggestions: [{ type: 'task', title: 'Save the guide', done: 'trial-0001' }] },
        ],
      };
      return { messages: [...current], conversations: [{ id: 'previous', title: 'Previous question', t }] };
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  listeners.get('input')![0]({ target: Object.assign(textarea, { tagName: 'TEXTAREA', value: message.text }) });
  listeners.get('submit')![0]({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(host.innerHTML, /chat-receipt working" role="status">Received\. Waiting for the worker to start\./);
  assert.doesNotMatch(host.innerHTML, /In the Saved tab/);

  mount.chatEvent({ scope: 'project', id: 'trial', message: { ...message, state: 'waiting', waiting_reason: 'Waiting for a test run to finish.' } });
  assert.match(host.innerHTML, /chat-receipt" role="status">Received\. Waiting for a test run to finish\./);
  mount.chatEvent({ scope: 'project', id: 'trial', message: { ...message, state: 'waiting', waiting_reason: 'Answering now.' } });
  assert.match(host.innerHTML, /chat-receipt working" role="status">Received\. Answering now\./);

  current.splice(0, 1, { ...message, state: 'answered' }, { id: 'reply', t, role: 'agent', state: 'answered', text: 'In the Saved tab.', reply_to: message.id });
  for (const message of current) mount.chatEvent({ scope: 'project', id: 'trial', message });
  assert.match(host.innerHTML, /chat-receipt" role="status">Received\.<[\s\S]*In the Saved tab/);

  const choose = async (conversation: string) => {
    for (const click of listeners.get('click')!) {
      await click({ target: { closest: (selector: string) => selector === '[data-conversation]' ? { dataset: { conversation } } : null } });
    }
  };
  await choose('previous');
  assert.match(host.innerHTML, /Earlier conversation<\/h2>[\s\S]*<span>You<\/span><span>from Telegram<\/span><time/);
  assert.match(host.innerHTML, /<li>Save the guide \(created as <a href="\/t\/trial-0001">trial-0001<\/a>\)<\/li>/);
  assert.doesNotMatch(host.innerHTML, /Where is the guide|<textarea/);
  await choose('current');
  assert.match(host.innerHTML, /Where is the guide[\s\S]*<textarea/);
  chat.unmount();
});

test('chat repaint preserves a long draft, focus, selection and internal scroll', async () => {
  const listeners = new Map<string, Function>();
  const document = { activeElement: null as any };
  const draft = 'A long prompt with wrapped lines. '.repeat(200);
  const makeTextarea = (value = '') => ({
    tagName: 'TEXTAREA', value, style: { height: '' }, scrollHeight: 900, offsetHeight: 102, clientHeight: 100,
    selectionStart: 0, selectionEnd: 0, scrollTop: 0,
    focus() { document.activeElement = this; },
    setSelectionRange(start: number, end: number) { this.selectionStart = start; this.selectionEnd = end; },
  });
  let textarea = makeTextarea(), html = '';
  const host = {
    isConnected: false, contains: (el: unknown) => el === textarea,
    get innerHTML() { return html; },
    set innerHTML(value: string) { html = value; textarea = makeTextarea(value.match(/<textarea[^>]*>([\s\S]*?)<\/textarea>/)![1]); },
    querySelector: () => textarea,
    addEventListener(event: string, callback: Function) { listeners.set(event, callback); },
  };
  const mount = await loadChatInSandbox({
    document, sessionStorage: { getItem: () => '', removeItem() {} },
    addEventListener() {}, removeEventListener() {}, clearTimeout() {},
  });
  let defer = false, retry: (() => void) | undefined;
  const chat = mount(host, { scope: 'task', id: 'trial', title: 'Chat', hint: 'Message', api: async () => ({ messages: [] }),
    patch(el: typeof host, markup: string, repaint: () => void) {
      if (defer) retry = repaint;
      else el.innerHTML = markup;
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  textarea.value = draft;
  listeners.get('input')!({ target: textarea });
  textarea.focus(); textarea.setSelectionRange(1200, 1220); textarea.scrollTop = 240;
  chat.repaint();
  assert.equal(textarea.value, draft);
  assert.equal(document.activeElement, textarea);
  assert.equal(textarea.selectionStart, 1200);
  assert.equal(textarea.selectionEnd, 1220);
  assert.equal(textarea.scrollTop, 240);
  assert.equal(textarea.style.height, '902px');
  defer = true;
  chat.repaint();
  textarea.value += 'One more detail.';
  listeners.get('input')!({ target: textarea });
  document.activeElement = null;
  defer = false;
  assert.ok(retry);
  retry();
  assert.equal(textarea.value, draft + 'One more detail.', 'a deferred chat repaint includes typing since the update');
  chat.unmount();
});

test('chat accepts clipboard image items when the files list is empty', async () => {
  const listeners = new Map<string, Function[]>();
  const host = {
    innerHTML: '', isConnected: false, contains: () => false,
    querySelector: () => ({ style: {}, scrollHeight: 100, offsetHeight: 102, clientHeight: 100 }),
    addEventListener(event: string, callback: Function) { listeners.set(event, [...(listeners.get(event) || []), callback]); },
  };
  const mount = await loadChatInSandbox({
    document: { activeElement: null }, sessionStorage: { getItem: () => '', removeItem() {} },
    addEventListener() {}, removeEventListener() {}, clearTimeout() {},
    FileReader: class {
      result = 'data:image/png;base64,aGk=';
      onload = () => {};
      readAsDataURL() { this.onload(); }
    },
  });
  mount(host, { scope: 'project', id: 'trial', title: 'Chat', hint: 'Message', api: async () => ({ messages: [] }) });
  await new Promise(resolve => setImmediate(resolve));
  let prevented = false;
  const file = { name: 'image.png', type: 'image/png', size: 2 };
  listeners.get('paste')![0]({ target: { closest: () => ({}) }, preventDefault() { prevented = true; },
    clipboardData: { files: [], items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }] },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(prevented, true);
  assert.match(host.innerHTML, /class="thumb"><button\b[^>]*\bdata-image-preview\b[^>]*><img\b[^>]* src="data:image\/png;base64,aGk=" alt="image\.png"><\/button>/);
  assert.match(host.innerHTML, /class="thumb-remove" data-remove="0"\s+aria-label="Remove image\.png">×/);
  for (const click of listeners.get('click')!) {
    await click({ target: { closest: (selector: string) => selector === '[data-remove]' ? { dataset: { remove: '0' } } : null } });
  }
  assert.doesNotMatch(host.innerHTML, /class="thumb"/);
});

test('task numbers accept short and case-insensitive input', async () => {
  const { normTaskId: normalize } = await import('../src/ui/jump.js');
  for (const value of ['IBIRD-23', 'ibird-0023', '  ibird-00023  ']) assert.equal(normalize(value), 'ibird-0023');
  for (const value of ['x', 'ibird-0', 'ibird-0000', 'ibird-12345', 'ibird-23 extra']) assert.equal(normalize(value), null);
});

test('jump results rank tasks before pages and the status chip describes Mac activity', async () => {
  const { jumpItems } = await import('../src/ui/jump.js');
  const { statusLabels } = await import('../src/ui/machine-meter.js');
  const tasks = [{ id: 'demo-0002', title: 'Review demo-1 usage' }, { id: 'demo-0001', title: 'First task' }];
  assert.deepEqual(jumpItems('demo-1', tasks).map(row => row.href), ['/t/demo-0001', '/t/demo-0002', '/search?q=demo-1']);
  assert.deepEqual(jumpItems('demo-1', tasks.slice(0, 1))[0], { label: 'Open task demo-0001', href: '/t/demo-0001' });
  assert.deepEqual(jumpItems('usage', tasks).map(row => row.href), ['/t/demo-0002', '/usage', '/search?q=usage']);
  assert.equal(jumpItems('1', tasks)[0].href, '/t/demo-0001');
  assert.equal(statusLabels({ agents: 1, tests: 1 }, { running: 3 }).full, '1 agent running');
  assert.equal(statusLabels({ tests: 1 }, { running: 3, waiting: 2 }).full, '1 test running, 2 waiting');
  assert.equal(statusLabels({}, { waiting: 2 }).full, '2 waiting for the Mac');
  assert.equal(statusLabels({}, { running: 1 }).full, '1 job running');
  assert.deepEqual(statusLabels({}, { running: 2, waiting: 1 }), { running: 2, full: '2 jobs running, 1 waiting', short: '2 running' });
  assert.equal(statusLabels({}, { waiting: 1 }).running, 0);
  assert.equal(statusLabels({}).full, 'Idle');
});

test('reopening Search or jump finds a task created since the last search', async () => {
  const { installJump, jumpItems } = await import('../src/ui/jump.js');
  const input = { value: '', focus() {}, setAttribute() {}, oninput() {} };
  const dialog = { open: false, querySelector: () => input, showModal() { this.open = true; } };
  const opener = { onclick() {} };
  const list = { innerHTML: '', children: [{ setAttribute() {} }] };
  const elements = { jump: dialog, 'jump-open': opener, 'jump-list': list, 'jump-hint': {}, 'jump-retry': {} };
  const document = { getElementById: (id: keyof typeof elements) => elements[id], addEventListener() {} };
  const tasks: { id: string, title: string }[] = [];
  const api = async () => ({ tasks: tasks.slice() });
  runInNewContext('(' + installJump.toString() + ')({ api, esc })', { document, jumpItems, api, esc, clearTimeout, setTimeout: () => 0 });
  opener.onclick();
  await new Promise(resolve => setImmediate(resolve));
  dialog.open = false;
  tasks.push({ id: 'demo-0002', title: 'Repair the fence' });
  opener.onclick();
  input.value = 'fence';
  input.oninput();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(list.innerHTML, /demo-0002 Repair the fence/);
});

async function staleTaskPage(fail = false) {
  const { tryHtml } = await import('../src/ui/page-try.js');
  const app = await readFile(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  const taskPage = await readFile(new URL('../src/ui/page-task.js', import.meta.url), 'utf8');
  const helpers = app.slice(app.indexOf('function uiStale()'), app.indexOf('addEventListener("unhandledrejection", showStale)'));
  const live = app.slice(app.indexOf('let refreshTimer;'), app.indexOf('function connect()'));
  const refresh = taskPage.slice(taskPage.indexOf('async refresh(taskOnly'), taskPage.indexOf('    paint(immediate = false)'));
  const note = { value: 'Check Duo', defaultValue: '', matches: () => false };
  const notice = { innerHTML: '', hidden: true };
  const timers = ['data-elapsed', 'data-tick'].map(attr => ({ outerHTML: `<span ${attr}></span>`, closest: () => null }));
  const view = { innerHTML: 'Try it', querySelectorAll: (selector: string) => selector.includes('data-elapsed') ? timers : [] };
  const store = { overview: { ui_version: 'first' }, pending: new Map(), drafts: new Map(), answers: new Map() };
  const project = { try: [{ name: 'Duo' }] };
  const building = { target: 'Duo', running: true, since: '2027-01-01T04:02:32Z' };
  const task = { id: 'react-0370', project: 'react', state: 'ready', trying: building };
  let requests = 0;
  const callbacks: Function[] = [];
  const update = runInNewContext(`let loadedUi = "first";
    ${helpers}
    ${live}
    const current = views.task = { id: task.id, data: { task }, paint, ${refresh} };
    liveReady = true;
    store.overview.ui_version = "next"; showStale();
    current.paint();
    () => { liveTasks.set(task.id, { id: task.id }); refreshSoon(); }`, {
    task, store, view, views: {}, URLSearchParams, scrollWait: () => 0, loadOverview: () => {},
    rememberDependencies: () => {}, readTaskDecisions: async () => ({}),
    document: { querySelectorAll: () => [note], getElementById: () => notice },
    holdAnchor: (write: Function) => write(), activeRequests: 0, diffModule: null, openChats: [],
    setTimeout: (fn: Function) => callbacks.push(fn),
    paint(this: any) {
      if (this.error) { note.value = ''; return; }
      view.innerHTML = tryHtml(this.data.task, project, { esc, webLinks: String, folderPath: String, pending: false });
    },
    api: async (url: string) => {
      if (url.startsWith('/api/projects/')) return { project };
      requests++;
      if (fail) throw new Error('Cannot load task');
      return { task: { ...task, trying: { ...building, confirmed_at: '2027-01-01T04:04:22Z', step: 'The app is open and ready to test' } } };
    },
  });
  callbacks.shift()!(); // The unsent note delays the automatic reload.
  assert.match(view.innerHTML, /Building…[\s\S]*data-elapsed/);
  return { view, note, notice, timers, requests: () => requests, async change() {
    const index = callbacks.length;
    update();
    await callbacks[index]?.();
  } };
}

test('a stale task page with an unsent note shows Try it finishing', async () => {
  const page = await staleTaskPage();
  await page.change();
  assert.equal(page.requests(), 1, 'the live update fetches the finished task before painting');
  assert.match(page.view.innerHTML, /Confirmed[\s\S]*The app is open and ready to test/);
  assert.doesNotMatch(page.view.innerHTML, /data-elapsed/);
  assert.match(page.view.innerHTML, /data-keep="try-note-react-0370"/);
  assert.equal(page.note.value, 'Check Duo');
});

test('a stale task page stops clocks and keeps the note when the task cannot refresh', async () => {
  const page = await staleTaskPage(true);
  await page.change();
  assert.equal(page.notice.hidden, false);
  assert.match(page.notice.innerHTML, /This page stopped updating at .+\. Reload to see the latest\..*data-reload>Reload/);
  for (const timer of page.timers) {
    assert.ok(timer.outerHTML.includes(page.notice.innerHTML));
    assert.doesNotMatch(timer.outerHTML, /data-elapsed|data-tick/);
  }
  assert.equal(page.note.value, 'Check Duo');
  await page.change();
  assert.equal(page.requests(), 1);
});

test('a stale tab reloads in place only after requests, dialogs and typed text are clear', async () => {
  const source = await readFile(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  const helpers = source.slice(source.indexOf('function uiStale()'), source.indexOf('addEventListener("unhandledrejection", showStale)'));
  let retry = () => {};
  let reloads = 0, saved;
  const fields = [{ value: '', defaultValue: '', matches: () => false }];
  let dialog = false;
  const context = {
    store: { overview: { ui_version: 'next' }, drafts: new Map(), answers: new Map(), pending: new Map() },
    view: { innerHTML: 'Try it', querySelectorAll: () => [] }, holdAnchor: (write: Function) => write(),
    document: { querySelectorAll: () => fields, querySelector: () => dialog },
    current: { tab: 'checks', files: [] as string[], readingFiles: 0 }, scrollY: 820, activeRequests: 1,
    diffModule: { hasComments: () => false }, openChats: [] as { hasDraft: () => boolean }[],
    history: { replaceState: (state: unknown) => { saved = state; } }, location: { reload: () => reloads++ },
    setTimeout: (fn: () => void) => { retry = fn; return 1; },
  };
  runInNewContext('let loadedUi = "first";\n' + helpers + '\nshowStale()', context);
  retry();
  assert.equal(reloads, 0);
  context.activeRequests = 0;
  dialog = true;
  retry();
  assert.equal(reloads, 0);
  dialog = false;
  fields[0].value = 'draft';
  retry();
  assert.equal(reloads, 0);
  assert.equal(fields[0].value, 'draft');
  fields[0].value = '';
  context.diffModule.hasComments = () => true;
  retry();
  assert.equal(reloads, 0);
  context.diffModule.hasComments = () => false;
  context.current.readingFiles++;
  retry();
  assert.equal(reloads, 0);
  context.current.readingFiles--;
  context.current.files.push('screenshot.png');
  retry();
  assert.equal(reloads, 0);
  context.current.files.pop();
  context.openChats.push({ hasDraft: () => true });
  retry();
  assert.equal(reloads, 0);
  context.openChats.pop();
  retry();
  assert.equal(reloads, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(saved)), { uiReturn: { tab: 'checks', y: 820 } });
  assert.match(await readFile(new URL('../src/ui/styles.css', import.meta.url), 'utf8'), /#update-notice\s*\{[^}]*position: sticky/);
  assert.match(await readFile(new URL('../src/ui/index.html', import.meta.url), 'utf8'), /This page still updates, and reloads by itself once your edits are sent or cleared/);
});

test('restoring Changes waits for the diff before scrolling', async () => {
  const source = await readFile(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  const restore = source.slice(source.indexOf('  const saved = history.state?.uiReturn;'), source.indexOf('\n}\nconst started = start();'));
  const diff = Promise.withResolvers<void>();
  const task = {
    tab: 'overview', diffView: null as { ready: Promise<void> } | null,
    async refresh() { this.paint(); },
    paint(immediate = false) {
      if (immediate && this.tab === 'changes') this.diffView = { ready: diff.promise };
    },
  };
  const positions: number[] = [];
  const restoring = runInNewContext('(async () => {' + restore + '})()', {
    history: { state: { uiReturn: { tab: 'changes', y: 5400 } }, replaceState() {} },
    views: { task }, current: task, startingPage: task, scrollTo: (_x: number, y: number) => positions.push(y),
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(task.tab, 'changes');
  assert.deepEqual(positions, []);
  diff.resolve();
  await restoring;
  assert.deepEqual(positions, [5400]);
});

test('a stale UI shows a reload notice in place of loading or errors without clearing forms', async () => {
  const source = await readFile(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  const helpers = source.slice(source.indexOf('function uiStale()'), source.indexOf('addEventListener("unhandledrejection", showStale)'));
  const loading = { textContent: 'Loading…', outerHTML: '<p>Loading…</p>', hidden: false, matches: () => true };
  const error = { textContent: 'Request failed', outerHTML: '<p>Request failed</p>', hidden: false, matches: () => false };
  const emptyError = { ...error, textContent: '', outerHTML: '<p hidden></p>', hidden: true };
  const view = { innerHTML: '<form>Owner draft</form>', querySelectorAll: () => [loading, error, emptyError] };
  const store = { overview: { ui_version: 'first' } };
  const { showStale, uiStale } = runInNewContext('let loadedUi = "first";\n' + helpers + '\n({ showStale, uiStale });', { store, view, setTimeout: () => 1, holdAnchor: (write: Function) => write() });
  assert.equal(uiStale(), false);
  showStale();
  assert.equal(loading.outerHTML, '<p>Loading…</p>');
  assert.equal(error.outerHTML, '<p>Request failed</p>');
  store.overview.ui_version = 'next';
  assert.equal(uiStale(), true);
  showStale();
  for (const el of [loading, error]) {
    assert.match(el.outerHTML, /Foreman was updated\. Reload to use the new version\./);
    assert.match(el.outerHTML, /data-reload>Reload<\/button>/);
  }
  assert.equal(view.innerHTML, '<form>Owner draft</form>');
  assert.equal(emptyError.outerHTML, '<p hidden></p>');
  view.innerHTML = '';
  showStale();
  assert.match(view.innerHTML, /Foreman was updated/);
});

test('the stuck card shows the agent explanation under the no-change headline', async () => {
  const source = await readFile(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  const reason = 'The agent finished without changing anything.';
  const agentNote = runInNewContext(source.slice(source.indexOf('function agentNote('), source.indexOf('function backlogWaits(')) +
    '\nagentNote', { esc, md });
  const task = { id: 'trial-0001', project: 'trial', state: 'stuck', needs_you_reason: reason, agent_note: 'Already implemented.',
    current_stage: 'You', stages: [{ name: 'You', state: 'waiting on you' }] };
  const empty = () => '';
  const html = taskTop({ data: { task } }, {
    esc, md, agentNote, projectName: String, stateWord: String, stateClass: empty, breadcrumb: '', featureControls: '', updateHint: '',
    categoryControls: '', trialBadge: '', latestRetry: null, reviewGate: null, activeRounds: [], live: false,
    statusSentence: () => reason, folderPath: empty, reviewFindings: empty, actionsHtml: empty, backlogControls: empty,
    taskLinks: empty, taskEditor: empty, imagePreview, tnum: String,
  });
  assert.match(html, /The agent finished without changing anything\.[\s\S]*Already implemented\./);
});

test('reports render aligned tables and nested lists with escaped text', async () => {
  const source = await readFile(new URL('../src/ui/view-helpers.js', import.meta.url), 'utf8');
  const md = runInNewContext(source.match(/^const esc = .*$/m)![0] + '\n' + source.slice(source.indexOf('function webLinks('), source.indexOf('// Zero represents Automatic')) + '\nmd');
  const report = md('| Name | Count |\n| :-- | --: |\n| <script> | 2 |\n\n3. One\n  - "><img onerror>\n4. Two');
  assert.match(report, /class="table-wrap"[^>]*><table>/);
  assert.match(report, /<td class="align-right">2/);
  assert.match(report, /&lt;script&gt;/);
  assert.match(report, /<ol start="3"><li>One<ul><li>&quot;&gt;&lt;img onerror&gt;<\/li><\/ul><\/li><li>Two/);
});

test('Notes counts matching kinds, selects a row, and removes a kept note from Retiring soon', async () => {
  const source = await readFile(new URL('../src/ui/page-notes.js', import.meta.url), 'utf8');
  const { noteSelection, setNoteRetirement, withoutTitle } = runInNewContext(
    source.slice(source.indexOf('const filters'), source.indexOf('export const notes'))
      .replaceAll('export ', '') + '\n({ noteSelection, setNoteRetirement, withoutTitle })',
  );
  const topic = { file: 'topic-offline.md', kind: 'Topic', content: '# Offline reading', retiring_on: '2026-11-28', retired: false };
  const facts = { file: 'guide-0001-facts.md', kind: 'Task facts', content: '# Download retry\nUsed for offline reading' };
  const research = { file: 'research/layout.md', kind: 'Research', content: '# Layout' };
  assert.equal(withoutTitle(facts.content, 'Download retry'), 'Used for offline reading');
  assert.equal(withoutTitle(facts.content, 'Downloads'), facts.content);
  const notes = [topic, facts, research];

  const match = noteSelection(notes, 'offline', 'all', '', facts.file);
  assert.deepEqual([...match.counts], [2, 1, 1, 0, 1]);
  assert.equal(match.selected, facts);
  assert.equal(noteSelection(notes, '', 'Research', '', null).selected, research);
  assert.equal(noteSelection(notes, '', 'soon', '', null).selected, topic);

  const calls: unknown[] = [];
  const api = async (path: string, options: any) => calls.push([path, options.method, options.body.file, options.body.action]);
  await assert.rejects(setNoteRetirement(async () => { throw new Error('Try again'); }, 'guide', topic, 'keep'), /Try again/);
  assert.equal(noteSelection(notes, '', 'soon', '', null).selected, topic);
  await setNoteRetirement(api, 'guide', topic, 'keep');
  assert.equal(noteSelection(notes, '', 'soon', '', null).visible.length, 0);
  await setNoteRetirement(api, 'guide', topic, 'retire');
  assert.equal(noteSelection(notes, '', 'all', '', topic.file).selected.retired, true);
  assert.deepEqual(calls, [
    ['/api/projects/guide/context/retired-note', 'POST', topic.file, 'keep'],
    ['/api/projects/guide/context/retired-note', 'POST', topic.file, 'retire'],
  ]);
});

test('task checks collapse after passing and put failures and waiting work first', () => {
  const render = (statuses: string[]) => checkList(statuses.map(status => ({ status })), (check: { status: string }) => `<li>${check.status}</li>`);
  assert.match(render(['passed', 'not needed', 'skipped']), /^<details class="adv"><summary>All 3 checks passed<\/summary>/);
  assert.equal(render(['passed', 'pending', 'failed', 'running', 'overridden']),
    '<ul class="rows"><li>failed</li><li>pending</li><li>running</li><li>passed</li><li>overridden</li></ul>');
});

test('a skipped page layout warning stays visible alongside passing task checks', () => {
  const html = checkList([{ key: 'tests', status: 'passed', detail: 'Tests passed' },
    { key: 'layout', status: 'skipped', detail: 'Warning: Check the changed pages in Try it.' }],
  (check: { detail: string }) => `<li>${check.detail}</li>`);
  assert.equal(html, '<ul class="rows"><li>Tests passed</li><li>Warning: Check the changed pages in Try it.</li></ul>');
});

test('plan approval shows steps, expected files, testing notes and separate follow-ups', () => {
  const task = {
    state: 'plan-ready', plan_findings: [{ problem: 'Contrast is low.', suggestion: 'Use a darker label.' }],
    plan: '## Outcome\n\nCode changes\n\n## What will behave differently\n\n1. Added. The legend names each colour.\n\n## Steps\n\n1. Check **contrast**.\n   - Adjust `ink`.\n2. Update the legend.\n\n## Sensitive operations\n\n- Delete saved answers\n\n## Testing notes\n\n- Try it needs a native rebuild. Allow about 12 minutes.\n\n## Left out\n\n- Add range patterns.\n\n## Done when\n\nBoth themes work.',
    files: ['ios/Map.swift'],
    stages: [
      { name: 'Plan', state: 'waiting on you', working_ms: 120000 },
      { name: 'Build', state: 'not started', expected_ms: 2400000 },
    ],
  };
  const services = { esc, md, duration, actions: '', controls: '', more: '' };
  const html = planApproval(task, { author: 'Codex', check: 'The plan check found one issue.' }, services);
  assert.match(html, /What will behave differently[\s\S]*The legend names each colour\.[\s\S]*Check <strong>contrast/);
  assert.match(html, /Written by Codex\. 2 min of planning\./);
  assert.match(html, /<ol[^>]*><li>Check <strong>contrast<\/strong>\.<ul><li>Adjust <code>ink<\/code>\.<\/li><\/ul><\/li><li>Update the legend\.<\/li><\/ol>/);
  assert.match(html, /card notice tone-wait"><h3>Open plan check findings[\s\S]*Contrast is low\.[\s\S]*Suggested fix: Use a darker label\.[\s\S]*Ask for changes/);
  assert.match(planFindings({ ...task, state: 'running' }, esc), /class="card"><h3>Plan check findings<\/h3>[\s\S]*These were open when the plan was approved\./);
  assert.match(planFindings({ ...task, state: 'planning' }, esc), /class="card"><h3>Plan check findings<\/h3>[\s\S]*Foreman is updating the plan\./);
  assert.equal(planFindings({}, esc), '');
  assert.match(html, /Expected files \(1\)[\s\S]*?ios\/Map\.swift/);
  assert.match(html, /Sensitive operations<\/h3><ul><li>Delete saved answers/);
  assert.match(html, /Affects testing<\/span> Try it needs a native rebuild/);
  assert.match(html, /Add range patterns\.[\s\S]*?Create follow-up task/);
  assert.match(html, /Plan ready for your approval[\s\S]*Approving starts Build, about 40 min\.[\s\S]*How to test it yourself[\s\S]*<h2>The plan/);
  assert.deepEqual(planApprovalActions(false).map(a => a.label), ['Approve and start', 'Approve, start later', 'Ask for changes', 'Cancel this task']);

  const overlaps = planApproval({ ...task, files: ['README.md', 'ios/Map.swift'] }, {
    hot_files: { 'README.md': ['trial-1'], 'ios/Map.swift': ['trial-2'] },
    wait_files: ['ios/Map.swift'],
  }, services);
  assert.match(overlaps, /<code>README\.md<\/code>\s*<p class="hint">Also changed by trial-1\.<\/p>/);
  assert.match(overlaps, /<code>ios\/Map\.swift<\/code>\s*<p class="hint">Also changed by trial-2\.[^<]*Choose Start anyway/);

  const noNotes = planApproval({ ...task, plan: '## Steps\n\n1. Update the legend.\n\n## Testing notes\n\n## Left out\n' }, {}, services);
  assert.match(noNotes, /no special testing requirements/);
  assert.doesNotMatch(noNotes, /Affects testing|Create follow-up task/);
  const oldPlan = planApproval({ plan: 'Update the legend with the existing controls.' }, {}, services);
  assert.match(oldPlan, /Approving starts the work\./);
  assert.match(oldPlan, /Read the saved plan[\s\S]*?Update the legend with the existing controls/);
});

test('Ready shows an amber note when device verification is missing', () => {
  const label = 'Not verified on a device or simulator';
  const note = (state: string, result: string) => unverifiedNote({ state, result }, String);
  assert.match(note('ready', label + '\nUpdated the menu.'), /class="state">Not verified on a device or simulator<.*Use Try it/);
  assert.equal(note('running', label), '');
  assert.equal(note('ready', 'Updated the menu.\n' + label), '');
});

test('Ready shows the simulator screenshot pair or the capture failure reason', () => {
  const task = { id: 'trial-0001', state: 'ready', result: 'Not verified on a device or simulator' };
  const proof = { at: '2026-12-02', device: 'iPhone Simulator', before: 'screen-proof-before.png', after: 'screen-proof-after.png' };
  const rendered = unverifiedNote({ ...task, screen_proof: proof }, String);
  assert.match(rendered, /Simulator screens before and after this change.*snapshot-pair.*screen-proof-before\.png.*screen-proof-after\.png.*iPhone Simulator/s);
  assert.doesNotMatch(rendered, /tone-wait/);
  const failed = unverifiedNote({ ...task, screen_proof: { ...proof, reason: 'Update Maestro to 2.12 or later.' } }, String);
  assert.match(failed, /Not verified on a device or simulator.*Foreman could not take simulator screenshots: Update Maestro to 2\.12 or later\./s);
  assert.doesNotMatch(failed, /snapshot-pair/);
});

test('stopped task buttons explain the next step from the recorded failure', async () => {
  const { recordedStopAdvice } = await import('../src/core/stop-advice.ts');
  const advice = (reason: string, fields = {}) => recordedStopAdvice({ state: 'stuck', title: 'Check the change', needs_you_reason: reason, ...fields } as Task);
  for (const [reason, label] of [
    ['This check cannot pass on the base either:', 'Run checks again'],
    ['Some failures here also fail without this change or passed when re-run; Try again re-runs the checks.', 'Try again'],
    ['The Mac stayed too busy to retry the check.', 'Try again'],
    ["The check itself couldn't run:", 'Try again'],
    ['The agent finished without changing anything.', 'Try again with a note'],
    ['The base moved while Foreman was checking.', 'Try again'],
    ["Couldn't finish the task: Selected model is at capacity. Please try a different model.", 'Try again'],
    ["Couldn't finish the task: stream disconnected before completion", 'Try again'],
    ['The checks failed after merging newer work:', 'Try again'],
    ['The Mac stayed busy for 10 minutes (critical memory pressure). The tests did not start. Choose Try again when the Mac is quieter.', 'Try again'],
  ]) assert.ok(advice(reason)?.includes(label), reason);
  assert.match(advice(testsBudgetStop, { gates: [{ key: 'tests', tests_result: { busy: true } }] })!, /Give tests 45 more minutes.*Mac was busy/);
  assert.match(advice('The push was rejected: ECONNRESET', { landing: {} })!, /Push again/);
  assert.equal(advice('', { merge_review: { checks: { passed: [] } } }), 'Press Accept and land because the merge is prepared and ready for review.');
  assert.match(advice('', { merge_review: { checks: { passed: ['Tests'] } } })!, /Accept and land because the merge passed its checks/);
  assert.match(advice('', { merge_review: { checks: { failed: ['Tests'] } } })!, /Ask for changes/);
  assert.match(advice('', { plan_risk_pending: 'high' })!, /Approve to continue/);
  assert.match(advice('', { title: 'Update Background Assets' })!, /Cancel and clean up/);
  assert.match(advice('', { worker: { environment: { folder: '/copy', message: 'The task folder is missing. Restore the folder or reconnect its drive.' } } })!, /Restore the missing task folder.*Try again/);
  assert.equal(advice('', { gates: [{ status: 'failed', detail: 'command not found; changed nothing' }] }), undefined);
  assert.equal(advice('', { state: 'decision', decision: { choices: [{ label: 'Keep it' }] } }), undefined);
  assert.match(advice('', { state: 'decision' })!, /Answer in my own words/);
});

test('merge conflict advice names the first action in the recorded landing reason', async () => {
  const { recordedStopAdvice } = await import('../src/core/stop-advice.ts');
  const advice = (reason: string) => recordedStopAdvice({ state: 'stuck', title: 'Merge changes', needs_you_reason: "Couldn't merge: the latest main changed the same lines in " + reason } as Task);
  assert.equal(advice("answer.js, and the agent could not resolve it: conflict markers remain in answer.js. Foreman undid the unfinished merge and saved the agent's edits in merge-attempt-1.patch. Try again starts the merge again."),
    'Press Try again because Foreman undid the unfinished merge.');
  for (const reason of [
    'package-lock.json, and Foreman could not find a prepared manifest for package-lock.json. Press Cancel task, then file the change again so it starts from the latest main.',
    'dependency-settings.json, package-lock.json, and both sides changed dependency-settings.json, which Foreman uses to regenerate package-lock.json, so Foreman cannot regenerate it until that file is resolved. Press Cancel task, fix dependency-settings.json on the latest main, then file the change again.',
  ]) assert.match(advice(reason)!, /^Press Cancel and clean up because /);
  assert.equal(advice('package-lock.json, and Foreman regenerated package-lock.json and found changes neither side explains in foo. Press Try again to merge again. If it stops the same way, press Cancel task and file the change again on the latest main.'),
    'Could not merge (merge conflicts). Press Try again to merge again.');
});

test('stop advice keeps the button and the required step from the recorded reason', async () => {
  const { recordedStopAdvice } = await import('../src/core/stop-advice.ts');
  const { packageFactReason } = await import('../src/worker/package-recovery.ts');
  const { buildProblems, pushProblem } = await import('../src/worker/build-errors.ts');
  const { mergeRetryAdvice } = await import('../src/worker/merge-state.ts');
  const { withheldHistoryAdvice } = await import('../src/core/shared.ts');
  const advice = (reason: string, fields = {}) => recordedStopAdvice({ state: 'stuck', title: 'Check the change', needs_you_reason: reason, ...fields } as Task);
  const build = (output: string, next = 'Use the repair shown on this task or press Run check again.') =>
    advice(`Foreman's check failed at Build: ${buildProblems(output).diagnoses[0].meaning} ${next}`);
  assert.equal(build('Cannot find module'), "This task's copy is missing a required package. Use the repair shown on this task or press Run check again.");
  assert.match(build('CoreSimulatorService', 'Press Restart the simulator service, then Run check again.')!, /^Press Restart the simulator service, then Run check again because/);
  assert.match(build('Podfile.lock does not match its dependencies')!, /^Press Accept CocoaPods lockfile, then Run check again because/);

  const approved = { merge_review: { approved: true, checks: { passed: ['Tests'] } } };
  assert.match(advice("Couldn't merge: ECONNRESET.", approved)!, /^Check the connection, then press Try again/);
  assert.match(advice('Foreman restarted during this task.', approved)!, /^Press Try again because Foreman restarted/);
  assert.equal(advice("Couldn't merge: No base branch was found. " + mergeRetryAdvice('main'), approved),
    "Couldn't merge: No base branch was found. Press Try again to continue the merge.");
  assert.match(advice("Couldn't merge: Unmerged files remain.", approved)!, /^Press I'll resolve it myself/);
  const unavailable = (message: string) => advice(`Couldn't merge: package.json is marked sensitive. The prepared resolution still fails Tests. The check itself couldn't run: ${message} Open Merge review below to choose what happens next. ` + mergeRetryAdvice('main'),
    { merge_review: { checks: { passed: [], failed: [{ name: 'Tests' }] } } });
  assert.equal(unavailable('port 3000 is already in use. Stop the server using that port, then press Try again.'),
    'Stop the server on port 3000, then press Try again so the check can use that port.');
  assert.equal(unavailable('the web server could not start. Check the web server and press Try again.'),
    "The check itself couldn't run: the web server could not start. Check the web server and press Try again.");

  for (const [reason, expected] of [
    ['demo-0001 was cancelled, so this task will not start on its own. Try again to start it now, or cancel it.',
      'demo-0001 was cancelled, so this task will not start on its own. Press Try again to start it now.'],
    ["The secrets scan couldn't run. Try again.", "The secrets scan couldn't run. Press Try again."],
    ["Couldn't merge: Foreman could not save the scanned commit on the task branch. Try again.",
      "Couldn't merge: Foreman could not save the scanned commit on the task branch. Press Try again."],
    ['Screenshot update stopped: Save or discard your changes to a.png, b.png and choose Try again. Your note is saved and will be used once this is cleared.',
      'Screenshot update stopped: Save or discard your changes to a.png, b.png and press Try again.'],
    ["Couldn't finish the task: The local base branch main now points at this task's own work. Point the branch back to its previous commit in your checkout and choose Try again.",
      "Couldn't finish the task: The local base branch main now points at this task's own work. Point the branch back to its previous commit in your checkout and press Try again."],
    ["A withheld shared file is tracked in the task copy: notes.json. Agents may not read it. Remove it from the task's commits, then choose Try again.",
      "A withheld shared file is tracked in the task copy: notes.json. Remove it from the task's commits, then press Try again."],
    ['An earlier commit on this feature branch contains notes.json, which agents may not read. ' + withheldHistoryAdvice('feature/maps', 'local'),
      'An earlier commit on this feature branch contains notes.json, which agents may not read. Rewrite the commits so the file is absent from all of them, then press Try again.'],
    [packageFactReason('Which version supports Node 26?'),
      'Published package information is missing. Press Try again with a note and put the answer in the note.'],
  ]) assert.equal(advice(reason), expected);
  const push = pushProblem('fatal: Authentication failed');
  assert.match(advice(`The push was rejected: ${push.line}. ${push.meaning}`, { landing: {} })!, /Sign in to Git on this Mac.*, then press Push again\.$/);
});

test('an exhausted agent budget recommends Give it more time without asking the model', async () => {
  const { recordedStopAdvice } = await import('../src/core/stop-advice.ts');
  for (const budget of ['time', 'token']) {
    const task = { state: 'stuck', needs_you_reason: `Ran out of its ${budget} budget.` } as Task;
    assert.equal(recordedStopAdvice(task), `Press Give it more time because the agent reached its ${budget} limit.`);
  }
});

test('opening an unfamiliar stop on the board and task only reads the saved advice', async () => {
  const source = await readFile(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  const line = 'Press Try again with a note because the agent still needs a failing test.';
  const task = { id: 'trial-0001', state: 'stuck', needs_you: true, stop_advice: line,
    needs_you_reason: 'Add a new or changed test case that reproduces the reported problem on the base.' };
  const ui = runInNewContext(source.slice(source.indexOf('function actionsFor('), source.indexOf('function tryHtml(')) +
    source.slice(source.indexOf('function actionsHtml('), source.indexOf('function agentNote(')) + '; ({ boardStopAdvice, actionsHtml })', {
    stopAdvice, retryNote, planRiskActions, esc, current: null, store: { pending: new Map(), drafts: new Map(), errors: new Map() },
    modelStopAdvice: () => assert.fail('Opening a page must not ask a model'),
  });
  assert.equal(ui.boardStopAdvice(task), line);
  const html = ui.actionsHtml(task);
  assert.ok(html.indexOf(line) >= 0 && html.indexOf(line) < html.indexOf('<button'));
  assert.match(html, /class="primary" data-act="retry"/);
  assert.equal(ui.boardStopAdvice({ ...task, stop_advice: '' }), '');
});

test('simultaneous views of one stop share a saved model answer', async t => {
  const { store } = await fixture(t, undefined, { inMemory: true });
  const task = await store.createTask('ibird-react', { title: 'Check downloads', request: 'Check the download status.' });
  let calls = 0;
  const line = 'Press Try again with a note because the failed check still needs a correction.';
  store.suggestStopAdvice = async () => ++calls === 1 ? line : undefined;
  for (const expected of [line, '']) {
    await store.updateTask(task.id, t => ({ ...t, state: 'running' }));
    const stopped = await store.transition(task.id, 'stuck', 'Add a new or changed test case that reproduces the reported problem on the base.');
    assert.ok(stopped.ok);
    assert.equal(stopped.event.data.stop_advice, expected);
    const [board, detail] = await Promise.all([store.getTaskSummary(task.id, taskSummary), store.getTask(task.id)]);
    assert.equal(stopAdvice(board), expected);
    assert.equal(stopAdvice(detail), expected);
    assert.equal((await store.readEvents(task.id)).at(-1)?.data.stop_advice, expected);
    assert.equal(calls, expected ? 1 : 2);
  }
});

test('an unfamiliar stop asks the model once without tools, saves the answer and shows no line when it fails', async t => {
  const { suggestStopAdvice } = await import('../src/worker/stop-advice.ts');
  const { recordProviderProbe } = await import('../src/worker/providers.ts');
  for (const name of ['FOREMAN_WORKER', 'FOREMAN_DEMO_SIZE', 'FOREMAN_TRY_PORT']) {
    const value = process.env[name];
    delete process.env[name];
    t.after(() => { if (value === undefined) delete process.env[name]; else process.env[name] = value; });
  }
  const { store, dir } = await fixture(t, undefined, { inMemory: true });
  const cli = dir + '/advice-cli.mjs', log = dir + '/advice-calls.jsonl', answer = dir + '/advice-answer';
  await writeFile(cli, `import { appendFileSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2), text = readFileSync(${JSON.stringify(answer)}, 'utf8');
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, prompt: readFileSync(0, 'utf8') }) + '\\n');
process.stdout.write(JSON.stringify({ type: args.includes('-p') ? 'result' : 'item.completed', result: text, item: { type: 'agent_message', text } }) + '\\n');`);
  const settings = await store.readSettings(), command = { command: process.execPath, args: [cli] };
  const fakeSettings = { ...settings, worker: { ...settings.worker, executables: { codex: command, claude: command } } };
  await store.writeSettings(fakeSettings);
  for (const agent of ['codex', 'claude'] as const) await recordProviderProbe(store, fakeSettings, agent, { installed: true, signed_in: true, version: '1.0.0' });
  store.suggestStopAdvice = task => suggestStopAdvice(store, task);
  const task = await store.createTask('ibird-react', { title: 'Check downloads', request: 'Check the download status.' });
  const reason = "Couldn't get npm records for: left-pad. Foreman stopped before coding.";
  const calls = async () => (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const stop = async () => {
    await store.updateTask(task.id, t => ({ ...t, state: 'running' }));
    const stopped = await store.transition(task.id, 'stuck', reason);
    assert.ok(stopped.ok);
    return stopped.event.data.stop_advice;
  };
  await writeFile(answer, JSON.stringify({ button: 'Try again', why: 'the npm records could not be fetched' }));
  const line = 'Press Try again because the npm records could not be fetched.';
  assert.equal(await stop(), line);
  assert.equal((await store.getTask(task.id)).stop_advice, line);
  assert.equal(stopAdvice(await store.getTaskSummary(task.id, taskSummary)), line);
  assert.equal((await store.readEvents(task.id)).at(-1)?.data.stop_advice, line);
  const [call, ...repeats] = await calls();
  assert.equal(repeats.length, 0);
  assert.ok(call.prompt.includes(reason));
  assert.ok(call.args.includes('-p') ? call.args[call.args.indexOf('--tools') + 1] === '' : call.args.includes('shell_tool'));
  const usage = (await store.readUsage()).filter(row => row.task === task.id);
  assert.deepEqual(usage.map(row => row.step), ['chat']);

  await writeFile(answer, 'not JSON');
  assert.equal(await stop(), '');
  assert.equal((await store.getTask(task.id)).stop_advice, '');
  assert.equal((await calls()).length, 2);
  process.env.FOREMAN_WORKER = 'off';
  assert.equal(await stop(), '');
  assert.equal((await calls()).length, 2);
});

test('repeated stops omit the old recommendation on the board and task', () => {
  const reason = 'The Mac stayed too busy to retry the check. Recommended: choose Try again if you want to continue, or cancel the task.';
  const task = { state: 'stuck', needs_you_reason: reason, stop_advice: 'Press Try again because the Mac was too busy earlier.' };
  const advice = stopAdvice(task);
  const row = needsRow(task, { advice });
  assert.match(row, /Press Try again because/);
  assert.doesNotMatch(row, /Recommended:/);
  assert.doesNotMatch(JSON.stringify(taskStop(task, null, reason)), /Recommended:/);
});

test('notice history keeps the newest ten collapsed rows above Show older', async () => {
  const board = readBoardSections(await readFile(new URL('../src/ui/page-board.js', import.meta.url), 'utf8'));
  const notices = Array.from({ length: 11 }, (_, i) => ({
    id: 'notice-' + i, at: new Date(Date.UTC(2026, 11, i + 1)).toISOString(), dismissed: true,
    input: { title: 'Finding ' + i, request: 'Evidence: example' },
  }));
  const history = board({ needs_you: [], running: [], task_notices: notices }, { esc }).split('Earlier suggestions</summary>')[1];
  const [recent, older] = history.split('Show older</summary>');
  assert.deepEqual([...recent.matchAll(/<details class="adv" data-key="notice-(\d+)">/g)].map(m => Number(m[1])), [10,9,8,7,6,5,4,3,2,1]);
  assert.ok(recent.includes(friendlyTime(notices[10].at)));
  assert.match(recent, /class="state">Dismissed</);
  assert.match(older, /data-key="notice-0"/);
});

test('generated reasons shorten machine paths inline and preserve original evidence', () => {
  const source = '# Evidence from /opt/local/bin/node\n- Recorded example: /tmp/run/output.log\n- Keep /Users/x/app/tmp/cache/foo.log and data/tmp/a/b.json\nENOTEMPTY: rmdir "/private/var/folders/pr/run/T/foreman-prepare/repo/file.log" [/tmp/run/a.log] out=/tmp/run/b.log\n$ /opt/local/bin/node /tmp/run/build.js 2026-12-20T00:43:33.004Z\nnode scripts/report.js --output=/tmp/run/result.txt';
  const [visible, details] = md(source).split('<summary>Show details</summary>');
  assert.match(visible, /<h2>Evidence from <code>node<\/code><\/h2>/);
  assert.match(visible, /<li>Recorded example: <code[^>]*>output.log<\/code>/);
  assert.ok(visible.includes('/Users/x/app/tmp/cache/foo.log') && visible.includes('data/tmp/a/b.json'));
  assert.doesNotMatch(visible, /foreman-prepare|\/tmp\/run|\/opt\/local|T00:43/);
  for (const file of ['file.log', 'a.log', 'b.log']) assert.ok(visible.includes('<code class="file">' + file + '</code>'));
  assert.ok(visible.includes('<code>$ node build.js ' + friendlyTime('2026-12-20T00:43:33.004Z') + '</code>'));
  assert.ok(visible.includes('<code>node scripts/report.js --output=result.txt</code>'));
  assert.ok(details.includes(esc(source)));
});

test('choosing a decision replaces Queuing and the options before the overview refresh', async () => {
  const source = await readFile(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  const task = { id: 'demo-0001', state: 'decision', current_stage: 'Build',
    stages: [{ name: 'Build', state: 'waiting on you', label: 'Waiting on you' }], decision: { choices: [{ label: 'Keep it', effect: 'Save it' }] } };
  const store = { pending: new Map(), drafts: new Map(), errors: new Map() };
  const empty = () => '';
  const part = (start: string, end: string) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
  const actionsHtml = runInNewContext(part('function actionsFor(', 'function tryHtml(') +
    part('function actionsHtml(', 'function agentNote(') + '; actionsHtml', {
    stopAdvice, planRiskActions, esc, decisionRows, mergeReady, retryNote, current: null, buildBox: () => ({}), store,
  });
  let html = '', fail = true;
  const queued = { ...task, state: 'queued', decision: undefined, stages: [{ name: 'Build', state: 'in progress', label: 'Waiting for a worker' }] };
  const paints: boolean[] = [];
  const current = { id: task.id, data: { task }, paint(immediate = false) {
    paints.push(immediate);
    if (html && !immediate) return;
    html = taskTop(this, { esc, md: empty, projectName: empty, stateWord: String, stateClass: empty,
      breadcrumb: '', featureControls: '', updateHint: '', categoryControls: '', trialBadge: '',
      latestRetry: null, reviewGate: null, activeRounds: [], live: false,
      folderPath: empty, reviewFindings: empty, imagePreview: empty, tnum: empty,
      statusSentence: () => 'Which guide?', agentNote: empty, backlogControls: empty, taskLinks: empty, taskEditor: empty,
      actionsHtml: this.data.task.state === 'decision' ? actionsHtml : empty });
  } };
  const act = runInNewContext(source.slice(source.indexOf('async function act('), source.indexOf('\ndocument.addEventListener', source.indexOf('async function act('))) + '; act', {
    current, store, knownTasks: new Map([[task.id, task]]), document: { getElementById: empty },
    actionsFor: () => [{ key: 'choose-0', action: 'choose', label: 'Keep it', answer: 'Keep it — Save it', busy: 'Queuing…' }],
    api: async () => {
      assert.match(html, /Choose this[\s\S]*role="status">Queuing…/);
      const buttons = actionsHtml(task);
      assert.match(buttons, /data-act="choose-0"[^>]*>Queuing…</);
      assert.match(buttons, /data-act="choose-own"[^>]*>Answer in my own words</);
      if (fail) throw new Error('Choice failed');
      return { task: { id: task.id, state: queued.state, decision: undefined } };
    },
    refreshAll: empty,
  });
  await act(task.id, 'choose-0');
  assert.match(html, /Choose this[\s\S]*<\/ul><p class="inline-error" role="alert">Choice failed<\/p>/);
  assert.doesNotMatch(html, /Queuing…|You chose/);

  fail = false;
  html = '';
  await act(task.id, 'choose-0');
  assert.match(html, /You chose "Keep it". Foreman is working on it. <a href="#task-stage-build">Current stage/);
  assert.doesNotMatch(html, /Choose this|Queuing…/);

  const page = await readFile(new URL('../src/ui/page-task.js', import.meta.url), 'utf8');
  const refresh = runInNewContext('({' + page.slice(page.indexOf('async refresh('), page.indexOf('    paint(immediate = false)')) + '}).refresh', {
    current, URLSearchParams, LIVE: new Set(['running']), rememberDependencies: empty,
    readTaskDecisions: async () => ({ entries: [] }), api: async () => ({ task: queued }),
  });
  // Another tab made the choice while this page still showed the options.
  current.data = { task };
  current.paint(true);
  assert.match(html, /Choose this/);
  paints.length = 0;
  await refresh.call(current);
  assert.match(html, /Waiting for a worker/);
  assert.ok(paints.includes(true));
  assert.doesNotMatch(html, /Choose this|Queuing…|You chose/);
});

test('the API action shows progress, repaints on success and restores the control after errors', async () => {
  const { runApiAction } = await import('../src/ui/api-action.js');
  const line = { isConnected: false, className: '', textContent: '', setAttribute() {}, remove() { this.isConnected = false; } };
  const button = {
    isConnected: true, disabled: false, tagName: 'BUTTON', children: [], textContent: 'Dismiss',
    ownerDocument: { createElement: () => line }, closest: () => null,
    after: () => { line.isConnected = true; },
  };
  let finish!: (value: string) => void;
  let painted = '';
  const action = runApiAction(() => new Promise<string>(resolve => { finish = resolve; }), {
    control: button, busy: 'Dismissing…', repaint: (data: string) => { painted = data; },
  });
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, 'Dismissing…');
  finish('updated');
  await action;
  assert.equal(painted, 'updated');
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, 'Dismiss');

  await assert.rejects(runApiAction(async () => { throw new Error('Try again.'); }, { control: button }), /Try again/);
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, 'Dismiss');
  assert.equal(line.textContent, 'Try again.');

  await new Promise(resolve => setTimeout(resolve, 0));
  const feedback = { isConnected: true, textContent: '' };
  button.disabled = true;
  button.textContent = 'Cleaning up…';
  await assert.rejects(runApiAction(async () => {
    assert.equal(button.textContent, 'Cleaning up…');
    throw new Error('The folder is in use.');
  }, { control: button, error: feedback }), /folder is in use/);
  assert.equal(feedback.textContent, 'The folder is in use.');
  assert.equal(line.isConnected, false);
  assert.equal(button.textContent, 'Cleaning up…');

  const nested = { ...button, children: [{}], disabled: false, textContent: 'Add to backlog' };
  await assert.rejects(runApiAction(async () => {
    assert.equal(nested.disabled, true);
    assert.equal(nested.textContent, 'Add to backlog');
    assert.equal(line.isConnected, true);
    assert.equal(line.textContent, 'Creating task…');
    throw new Error('Try again.');
  }, { control: nested, busy: 'Creating task…', error: feedback }), /Try again/);
  assert.equal(line.isConnected, false);
  assert.equal(feedback.textContent, 'Try again.');
  assert.equal(nested.disabled, false);
});

test('the API action explains an ignored duplicate while the first request is pending', async () => {
  const { runApiAction } = await import('../src/ui/api-action.js');
  const line = { className: '', textContent: '', setAttribute() {}, remove() {} };
  const control = {
    isConnected: true, disabled: false, tagName: 'BUTTON', children: [], textContent: 'Dismiss',
    ownerDocument: { createElement: () => line }, closest: () => null, after() {},
  };
  const response = Promise.withResolvers<void>();
  const first = runApiAction(() => response.promise, { control, key: 'dismiss' });
  await assert.rejects(runApiAction(async () => assert.fail('Duplicate request ran'), { control, key: 'dismiss' }), /already running/);
  assert.match(line.textContent, /Wait for it to finish/);
  assert.equal(control.disabled, true);
  response.resolve();
  await first;
  assert.equal(control.disabled, false);
});

test('simulator Try it uses one progress line through starting, running and stopping when devices are configured', async () => {
  const { handleTryClick, tryHtml } = await import('../src/ui/page-try.js');
  const task = { id: 'sim-progress', state: 'ready', trying: null as any };
  const project = { try: [{ name: 'Simulator' }, { name: 'Device', full: '{device}' }] };
  const current = { data: { task }, paint() {} };
  const render = () => tryHtml(task, project, { esc, webLinks: String, folderPath: String, pending: false });
  async function submit(stop: boolean, trying: object) {
    const reply = Promise.withResolvers<unknown>(), refreshed = Promise.withResolvers<void>();
    const button = {
      hasAttribute: (name: string) => name === (stop ? 'data-try-stop' : 'data-try-start'),
      dataset: { tryStart: 'Simulator' },
      closest: () => ({ dataset: { tryTask: task.id } }),
    };
    handleTryClick({ target: { closest: () => button } }, { current, api: () => reply.promise, refreshAll: refreshed.resolve } as never);
    const html = render();
    assert.match(html, stop ? /role="status">Stopping Try it…/ : /role="status">Starting Try it…/);
    assert.doesNotMatch(html, /A Try it action is running|role="status">Launching/);
    reply.resolve({ task: { trying } });
    await refreshed.promise;
  }
  await submit(false, { target: 'Simulator', running: true, step: 'Launching' });
  assert.match(render(), /role="status">Launching/);
  await submit(true, { target: 'Simulator', running: false, reason: 'Stopped' });
  assert.match(render(), /role="status">Stopped/);
});

test('UI API requests use the shared transport and writes use the action helper', async () => {
  const root = new URL('../src/ui/', import.meta.url);
  for (const file of (await readdir(root)).filter(name => name.endsWith('.js'))) {
    let source = await readFile(new URL(file, root), 'utf8');
    if (file === 'view-helpers.js') {
      assert.match(source, /function api\(path, options\)[\s\S]*?return runApiAction\(\(\) => requestJson\(path, options\), \{[^}]*\.\.\.options\?\.action,/);
      assert.doesNotMatch(source, /export\s+(?:async\s+)?function\s+requestJson/);
      source = source.replace('return runApiAction(() => requestJson(path, options)', '')
        .replace(/async function requestJson\(path, options\) \{([^]*?)const res = await fetch\(path,/, '$1');
    }
    assert.doesNotMatch(source, /\brequestJson\b|(?<![\w.])fetch\s*(?:\(|[;,])|\b(?:window|globalThis|self)\s*(?:\.\s*fetch\b|\[\s*["']fetch["']\s*\])|\b(?:XMLHttpRequest|sendBeacon)\b/, file);
  }
});

test('multiline activity cleans the summary and keeps the original event', () => {
  const at = '2026-12-20T00:43:33Z';
  const text = `${at} /usr/local/bin/node /tmp/demo/file <tag>\n- First\n- Second`;
  const html = md(text, true);
  assert.ok(html.includes(`<summary>${friendlyTime(at)} node file &lt;tag&gt;</summary>`));
  assert.ok(html.includes(`<pre><code>${esc(text)}</code></pre>`));
  assert.match(html, /<ul><li>First<\/li><li>Second<\/li><\/ul>/);
});

test('Node restarts show ten recent entries and share upgrade notice times', () => {
  const node_restarts = Array.from({ length: 11 }, (_, i) => ({
    at: new Date(Date.UTC(2026, 11, 20, 12 - i)).toISOString(), text: 'Restart ' + i,
  }));
  const at = node_restarts[0].at;
  const usage = { jobs: 2, server: 0.2, other: 1, total: 3.2 };
  const reading = { logicalCores: 10, totalMemoryBytes: 100, cores: usage, memory: usage, allowed: { cores: 5, memoryBytes: 40 } };
  const now = Date.now();
  const history = { from: now - 86400000, now, utilization: 0, waiting: [], points: [], changes: [] };
  const [recent, older] = renderMachine({ now, reading, history, node_restarts }).split('Show older</summary>');
  assert.equal(recent.match(/Restart \d+/g)?.length, 10);
  assert.ok(recent.includes(`>${friendlyTime(at)}</time> Restart 0`));
  assert.match(older, /Restart 10/);
  assert.ok(upgradeNotices({ agents: { codex: { state: 'failed', failed_since: at } } }).includes(friendlyTime(at)));
});

test('Health check opens problem groups and folds away passing checks and small cleanups', async () => {
  const source = await readFile(new URL('../src/ui/page-settings.js', import.meta.url), 'utf8');
  const { buildStorageHtml } = await import('../src/ui/setup.js');
  const render = runInNewContext(source.slice(source.indexOf('function healthCard('), source.indexOf('\ndocument.addEventListener')) + '\nhealthCard', {
    esc: String, when: () => '2:13 PM', setupModule: { buildStorageHtml }, folderPath: String,
  });
  const html = render({ checked_at: '2026-12-22T19:13:00Z', items: [
    { group: 'remote', title: 'Trial remote', status: 'pass', message: 'Connected.' },
    { group: 'remote', title: 'Remote note', status: 'info', message: 'Nothing to do.' },
    { group: 'disk', title: 'Disk note', status: 'info', message: 'Nothing to do.' },
    { group: 'disk', id: 'space', title: 'Disk space is low', status: 'fail', message: 'Free space to build.' },
    { group: 'disk', project: 'trial', title: 'Trial storage', status: 'pass',
      storage: { copies: [], total_removable: 9_999_999 } },
  ] });
  assert.match(html, /id="health-disk" open>/);
  assert.match(html, /id="health-remote"><summary>/);
  assert.ok(html.indexOf('id="health-disk"') < html.indexOf('id="health-remote"'));
  assert.match(html, /Remotes: 1 check is fine<\/span><span class="health-meta"><span class="hint">checked 2:13 PM<\/span><span class="state good">Pass/);
  assert.match(html, /Remote note/);
  assert.ok(html.indexOf('Disk space is low') < html.indexOf('Disk note'));
  assert.match(html, /<summary>1 check is fine<\/summary>/);
  assert.match(html, /Nothing to clean up/);
  assert.doesNotMatch(html, /data-cleanup=|<h3>Project storage/);
  const withCleanup = render({ items: [
    { group: 'disk', id: 'space', title: 'Low disk space', status: 'fail', message: 'Free space to build.' },
    { group: 'disk', project: 'trial', title: 'Trial storage', status: 'pass',
      storage: { copies: [], total_removable: 10_000_000 } },
  ] });
  assert.match(withCleanup, /look for Clean up all in the project storage rows/);
  assert.match(buildStorageHtml('trial', { copies: [], total_removable: 10_000_000 }, String), /data-cleanup="trial"/);
});

test('task requirements lead with unmet items and keep evidence and other requirements closed', () => {
  const html = taskRequirements([
    { text: 'Context only', review: { verdict: 'context' } },
    { text: 'Works on phones', review: { verdict: 'met' } },
    { text: 'Shows timings', review: { verdict: 'not met', evidence: 'Missing in task.js', test: 'Task timings' } },
    { text: 'Works in dark mode' },
  ]);
  assert.doesNotMatch(html, /Context only|<details[^>]* open/);
  assert.match(html, /1 not met, 1 met, 1 not checked/);
  assert.match(html, /Not met<\/strong> Shows timings[\s\S]*?<summary>See evidence<\/summary>[\s\S]*?Missing in task.js[\s\S]*?Task timings/);
  assert.match(html, /<summary>Other requirements<\/summary>[\s\S]*?Works on phones[\s\S]*?Works in dark mode/);
});

test('task decisions show what was decided and when without placeholder reasons', () => {
  const html = taskDecisions([
    { decided: 'Approved the plan', date: '2026-12-22', why: '(not recorded)' },
    { decided: 'Keep the existing layout', date: '2026-12-23', why: 'It fits on phones.' },
  ]);
  assert.match(html, /Approved the plan<\/span><time[^>]*datetime="2026-12-22">2026-12-22/);
  assert.match(html, /Keep the existing layout<\/span><time[^>]*datetime="2026-12-23">2026-12-23<\/time><p[^>]*>It fits on phones/);
  assert.doesNotMatch(html, /not recorded/);
});

test('task progress omits unconfigured checks and keeps configured checks', () => {
  const task = { state: 'checking', current_stage: 'Verify', stages: [{ name: 'Verify', state: 'in progress', label: 'Checking', checks: [
    { key: 'build', name: 'Build gate', status: 'not set' },
    { key: 'tests', name: 'Tests', status: 'running' },
  ] }] };
  const html = stageRail(task, 'Verify', { esc, live: false, activity: undefined, reason: undefined, runningActions: undefined, labelFor: undefined });
  assert.match(html, /data-check-status="running"[\s\S]*?<span>Tests<\/span>/);
  assert.doesNotMatch(html, /Build gate|Not set/);
});

test('finished tasks keep actions and notices visible while timing stays closed', () => {
  const empty = () => '';
  const task = { id: 'trial-0001', project: 'trial', state: 'done', unlanded: 2, current_stage: 'Ship',
    stages: [{ name: 'Ship', state: 'done', label: 'Done' }], mismatch: { project: 'other', handoff: 'other-0001' } };
  const html = taskTop({ data: { task } }, {
    esc, md, breadcrumb: '', projectName: String, stateWord: empty, stateClass: empty,
    categoryControls: '', trialBadge: '', featureControls: '', latestRetry: null, reviewGate: null, activeRounds: [],
    updateHint: '<p>Shared files missing.</p>', live: false,
    statusSentence: () => 'Code not landed. Choose Land it now.', folderPath: empty, reviewFindings: empty,
    agentNote: () => '<p>Report check and saved note</p>', backlogControls: empty, taskLinks: empty, taskEditor: empty, imagePreview: empty, tnum: empty,
    actionsHtml: (_task: unknown, { stagePart }: { stagePart: string }) => stagePart === 'main'
      ? '<button data-act="land">Land it now</button><button data-act="reopen">Report a problem</button><p role="alert">Action failed</p>' : '',
    finishedStatus: '<section>Result</section>',
  });
  const [visible, collapsed] = html.split('<details class="adv" id="finished-progress">');
  assert.match(visible, /Result[\s\S]*?Code not landed[\s\S]*?Report check and saved note[\s\S]*?other-0001[\s\S]*?Shared files missing[\s\S]*?data-act="land"[\s\S]*?data-act="reopen"[\s\S]*?Action failed/);
  assert.match(collapsed, /Task progress and timing[\s\S]*?data-stage-rail/);
  assert.doesNotMatch(collapsed, /data-act="land"|data-act="reopen"|Action failed/);
});

test('Cut stays available as a secondary action when the release list is empty', () => {
  const render = (waiting: object[]) => baseCutButton({ data: { waiting, next_build: 28, base: 'main' } }, false, false, String);
  assert.match(render([]), /class="quiet" data-release-start=""\s*>Cut build 28 from main/);
  assert.match(render([{}]), /class="primary" data-release-start=""\s*>Cut build 28 from main/);
});

test('Notes leaves selected text in place on identical refreshes and paints changed notes', async () => {
  const source = await readFile(new URL('../src/ui/page-notes.js', import.meta.url), 'utf8');
  let selected = 'Birds';
  const current = { p: 'demo', list: [{ content: selected }], paint() { selected = ''; } };
  let content = selected;
  const refresh = runInNewContext('({' + source.slice(source.indexOf('  async refresh('), source.indexOf('  paint() {')) + '}).refresh',
    { current, document: { getElementById: () => null }, api: async () => ({ notes: [{ content }] }), clearTimeout });
  await refresh.call(current);
  assert.equal(selected, 'Birds');
  content = 'Bird calls';
  await refresh.call(current);
  assert.equal(selected, '');
});

test('Backlog loads Jira once and refreshes the list on the Jira tab', async t => {
  const { tickets } = await import('../src/ui/page-tickets.js');
  t.mock.method(globalThis, 'fetch', async () => Response.json({ project: { jira: { project: 'BIRD' } }, tasks: [] }));
  let loads = 0;
  const page = { ...tickets, tickets: null as unknown[] | null, p: 'demo', base: '/p/demo', tab: 'backlog', importDrafts: {}, paint() {},
    loadTickets() { loads++; this.tickets = []; }, ui: { current: null as any, rememberDependencies() {}, patch() {}, view: { querySelector() {} } } };
  page.ui.current = page;
  await page.refresh();
  await page.refresh();
  assert.equal(loads, 1);
  page.tab = 'jira';
  await page.refresh();
  assert.equal(loads, 2);
});
