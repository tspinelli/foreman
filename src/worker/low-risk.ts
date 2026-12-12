import { posix } from 'node:path';
import { textFile } from '../core/files.ts';
import type { ForemanStore, Project, Task } from '../core/index.ts';
import type { ownChange } from './acceptance.ts';
import { fastLaneExit, sensitivePath, testPath } from './config.ts';
import { git } from './git.ts';

export const lowRiskLimits = { files: 3, lines: 40 };
export type LowRiskSwitch = { on: boolean; folders: string[] };
type Snapshot = Awaited<ReturnType<typeof ownChange>>;
const off: LowRiskSwitch = { on: false, folders: [] };
export const lowRiskPath = (store: Pick<ForemanStore, 'path'>, project: string) => store.path('projects', project, 'low-risk.json');

export const validLowRiskFolder = (folder: unknown): folder is string => typeof folder === 'string' &&
  folder.length <= 1024 && !/[\\\x00-\x1f\x7f]/.test(folder) &&
  folder.split('/').every(part => part && part !== '.' && part !== '..');

export async function readSwitch(store: Pick<ForemanStore, 'path'>, project: string): Promise<LowRiskSwitch> {
  const value = JSON.parse(await textFile(await lowRiskPath(store, project), JSON.stringify(off)));
  if (typeof value?.on !== 'boolean' || !Array.isArray(value.folders) || value.folders.length > 200 || !value.folders.every(validLowRiskFolder)) {
    throw new Error('Foreman could not read the low-risk settings.');
  }
  return { on: value.on, folders: value.folders };
}

const screenPath = /(?:^|\/)(?:ui|views?|screens?|components?|pages?|styles?|themes?|layouts?|assets|locales?|i18n|res|[^/]+\.xcassets)(?:\/|$)|\.(?:jsx|tsx|vue|svelte|astro|html?|xhtml|css|scss|sass|less|styl|svg|xml|xaml|storyboard|xib|strings(?:dict)?|xcstrings|arb|po|pot|ftl|properties|mdx|hbs|mustache|ejs|pug)$/i;
const dataPath = /migrat|schema|seed|\.xcdatamodel|(?:^|\/)(?:fixtures|data)\/|\.(?:sql|sqlite3?|db|realm)(?:$|\/)/i;
const nativePath = /(?:^|\/)(?:ios|android)\/|\.(?:swift|m|mm|h|c|cc|cpp|kt|kts|java|plist)$/i;
const protectedPath = /(?:^|\/)(?:fastlane\/|\.github\/actions\/|\.(?:env|xcode\.env|netrc|npmrc|yarnrc|gitmodules|gitattributes)|(?:secrets?|security|signing)\/|BUILD(?:\.bazel)?$)|\.(?:mobileprovision|p12|p8|cer|pem|pfx|key|keystore|jks)$|exportOptions|(?:^|\/)(?:Gemfile|id_rsa|google-services)/i;
const screenImport = /\b(?:SwiftUI|UIKit|AppKit|WidgetKit)\b|["'](?:react(?:-native|-dom)?|expo-[^"'\s/]+)(?:\/[^"'\s]+)?["']/i;
const removeRequest = /\b(?:remov(?:e|es|ed|ing)|delet(?:e|es|ed|ing)|drop(?:s|ped|ping)?|disabl(?:e|es|ed|ing)|deprecat(?:e|es|ed|ing)|revert(?:s|ed|ing)?|rip(?:s|ped|ping)?\s+out)\b/i;
const protectedName = /(?:^|[._-])(?:auth|credentials?|security|signing|secrets?)(?:[._-]|$)/i;
const declarations = [
  /\b(?:function\s*\*?|class|def|func|case|enum|interface)\s+([\w$]+)/g,
  /\b(?:const|let|var)\s+([\w$]+)\s*=/g,
  /\bexport\s+(?!(?:const|let|var|function|class|enum|interface)\b)([\w$]+)/g,
];
const exportsList = /\bexport\s+(?:type\s+)?\{([^}]*)\}/g;
const route = /\b(?:app|router)\s*\.\s*(?:get|post|put|patch|delete|head|options|all|use)\s*\(\s*(["'`])[^"'`]*\1/g;

function declarationRemoved(removed: string[], added: string[]) {
  const next = added.join('\n'), names = new Set(next.match(/[\w$]+/g));
  const routes = new Set([...next.matchAll(route)].map(([call]) => call.replace(/\s/g, '')));
  return removed.some(line => {
    const exported = [...line.matchAll(exportsList)].flatMap(([, list]) => list.split(',').map(name => name.trim().split(/\s+/).at(-1)));
    return declarations.some(pattern => [...line.matchAll(pattern)].some(([, name]) => !names.has(name))) ||
      exported.some(name => name && !names.has(name)) ||
      [...line.matchAll(route)].some(([call]) => !routes.has(call.replace(/\s/g, '')));
  });
}

function spacedString(line: string) {
  return [...line.matchAll(/(["'`])((?:\\.|(?!\1)[^\\])*)\1/g)].some(([, , value]) => / |\\(?:x20|u0020)/i.test(value));
}

export async function lowRiskCheck(project: Project, task: Task, settings: LowRiskSwitch, snapshot: Snapshot | undefined,
  signal: AbortSignal): Promise<NonNullable<Task['low_risk']> | { stop: string }> {
  if (task.kind || (task.outcome ?? 'code') !== 'code' || task.feature || task.feature_work || task.reverts || task.proposal_id ||
      task.merge_review || task.decision || task.stages?.length || task.stopping ||
      task.request.includes("\n\nOwner's decision: ")) return { stop: 'Only ordinary code tasks qualify.' };
  if (task.gates?.some(gate => gate.key === 'security')) return { stop: 'This task required a security review.' };
  const failed = task.gates?.find(gate => gate.status !== 'passed');
  if (failed) return { stop: `${failed.name} did not pass (${failed.status}).` };
  if (!task.gates?.some(gate => gate.key === 'tests')) return { stop: 'There is no passed Tests gate.' };
  if (task.review_scope || task.arbitration) return { stop: 'Review findings needed a decision or a waiver.' };
  if (task.test_weakening?.length || task.snapshot_update) return { stop: 'The test scan or screenshot update needs a look.' };
  if (task.secrets?.found?.length || task.secrets?.allowed?.length) return { stop: 'The secrets scan flagged a value.' };
  if (task.page_check || task.screen_proof) return { stop: 'This task included a screen check.' };
  if (removeRequest.test(task.title + '\n' + task.request)) return { stop: 'The request may remove a feature.' };
  if (!settings.folders.length) return { stop: 'Choose folders that hold no screens in Project settings.' };
  const base = task.merged_base ?? task.base;
  if (!snapshot || !base || !task.worktree || !snapshot.files.length) return { stop: 'Foreman could not verify a committed change.' };

  const files = snapshot.files.map(file => {
    const changed = file.hunks.flatMap(hunk => hunk.lines);
    return { path: file.file, old_path: file.oldPath, status: file.status, binary: Boolean(file.binary),
      added: changed.filter(line => line.startsWith('+')).length, removed: changed.filter(line => line.startsWith('-')).length };
  });
  for (const { path } of files) {
    if (screenPath.test(path)) return { stop: 'A screen file changed: ' + path };
    if (dataPath.test(path)) return { stop: 'A data or migration file changed: ' + path };
    if (nativePath.test(path)) return { stop: 'A native file changed: ' + path };
    if (protectedPath.test(path) || protectedName.test(posix.basename(path)) || sensitivePath({ ...project, gates: undefined }, path)) {
      return { stop: 'A protected file changed: ' + path };
    }
  }
  const exit = fastLaneExit({ ...project, fast_lane: lowRiskLimits }, task, { ok: true, files });
  if (exit) return { stop: exit + '.' };
  const lines = files.reduce((total, file) => total + file.added + file.removed, 0);

  try {
    const run = (args: string[]) => git(task.worktree!, args, signal);
    if (await run(['rev-parse', 'HEAD']) !== snapshot.head || await run(['status', '--porcelain', '--untracked-files=no'])) {
      return { stop: 'The checked commit no longer matches the task copy.' };
    }
    // Remote landings are squashed. A local landing must already be a single commit that Undo can revert.
    if (!await run(['remote']) && await run(['rev-list', '--parents', '-1', snapshot.head]) !== snapshot.head + ' ' + base) {
      return { stop: 'Foreman could not identify one commit to undo.' };
    }
    for (const [index, file] of snapshot.files.entries()) {
      const path = file.file, test = testPath(path);
      if (!test && !settings.folders.some(folder => path.startsWith(folder + '/'))) return { stop: 'This file is outside the folders you selected: ' + path };
      if (!(file.status === 'M' && file.oldMode === file.newMode || test && file.status === 'A') || !/^100(?:644|755)$/.test(file.newMode)) {
        return { stop: 'A file was removed, moved or changed type or permissions: ' + path };
      }

      const source = await run(['show', '-z', snapshot.head + ':' + path]);
      const before = file.status === 'M' ? await run(['show', '-z', base + ':' + path]) : '';
      if (screenImport.test(source) || screenImport.test(before)) return { stop: 'A changed file uses a screen framework: ' + path };
      const patch = await run(['--literal-pathspecs', 'diff', '-z', '-U0', '--no-ext-diff', '--no-textconv',
        '--no-color', '--no-relative', '--inter-hunk-context=0', base, snapshot.head, '--', path]);
      const hunks = patch.split(/^@@[^\n]*\n/m).slice(1).map(hunk => hunk.split('\n'));
      const added = hunks.flatMap(hunk => hunk.filter(line => line.startsWith('+')));
      const removed = hunks.flatMap(hunk => hunk.filter(line => line.startsWith('-')));
      if (!hunks.length || added.length !== files[index].added || removed.length !== files[index].removed ||
          [patch, source, before].some(value => /[\0\uFFFD]/.test(value))) return { stop: 'Foreman could not read the exact edits in ' + path };
      if (test) continue;
      if ([...added, ...removed].some(spacedString)) return { stop: 'A line with a possible user-facing string changed: ' + path };
      if (hunks.some(hunk => {
        const plus = hunk.filter(line => line.startsWith('+')).map(line => line.slice(1));
        const minus = hunk.filter(line => line.startsWith('-')).map(line => line.slice(1));
        return !plus.length || declarationRemoved(minus, plus);
      })) return { stop: 'The edit may remove behaviour in ' + path };
    }
  } catch {
    signal.throwIfAborted();
    return { stop: 'Git could not verify the low-risk change.' };
  }
  return { at: new Date().toISOString(), files: files.length, lines, fixed: task.gates.some(gate => gate.rounds > 0),
    why: 'All checks passed. The edits fit the small-change limits, and any code outside tests was in the folders you selected.' };
}
