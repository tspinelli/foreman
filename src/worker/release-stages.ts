import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import type { ReleaseState } from './release.ts';

const minute = 60_000;
const checks = { name: 'Checks', minutes: 2, step: 'Prepare the release copy and run its tests' };
const out = { name: 'Out', minutes: 1, step: 'Finish the release and update its tasks and tickets' };
const appStoreStages = [
  checks,
  { name: 'Build', minutes: 15, step: 'Archive and package the app' },
  { name: 'Upload', minutes: 5, step: 'Send the build to App Store Connect' },
  { name: 'Apple processing', minutes: 10, step: 'Wait for Apple to process the build' },
  out,
];
const commandStages = [checks, { name: 'Run the release command', minutes: 5, step: 'Run the command from Project settings' }, out];

const androidStages = [
  checks,
  { name: 'Build', minutes: 15, step: 'Build the Android app bundle' },
  { name: 'Sign', minutes: 1, step: 'Sign the bundle and verify its app id and version' },
  { name: 'Play', minutes: 5, step: 'Send the bundle to Play internal testing when it is set up' },
  { name: 'Ready', minutes: 1, step: 'Keep the signed bundle available for download' },
];

const appStoreCommand = /\b(?:fastlane\s+(?:ios\s+)?(?:beta|release|appstore|testflight|pilot|deliver)|upload_to_(?:app_store|testflight)|(?:eas\s+submit|eas\s+build\b[^\n]*--auto-submit)\b)/i;

export async function appStoreRelease(command: string, cwd?: string) {
  const wrapper = command.trim().match(/^(?:(?:\S*\/)?(?:zsh|bash|sh)\s+-[a-z]*c\s+(['"])([^'"\n]+)\1)$/);
  const target = wrapper?.[2] ?? command.trim();
  // Treat only a literal shell-script path as a file. Never evaluate the wrapper.
  if (!/^(?:(?:\$HOME|\$\{HOME\}|~)?\/|\.\.?\/)[\w./-]+\.sh$/.test(target)) return appStoreCommand.test(command);
  const path = target.replace(/^(?:\$HOME|\$\{HOME\}|~)(?=\/)/, () => homedir());
  try {
    const file = await open(resolve(cwd ?? '.', path), constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) return false;
      const buffer = Buffer.alloc(64 * 1024);
      const { bytesRead } = await file.read(buffer);
      return appStoreCommand.test(buffer.toString('utf8', 0, bytesRead));
    } finally { await file.close(); }
  } catch { return false; }
}

/** Fastlane banners and progress messages, excluding unrelated uploads such as Sentry. */
export function releaseOutputStage(output: string) {
  if (/Waiting for (?:App Store Connect to finish processing|(?:the )?build to (?:show up|finish processing)|processing on App Store Connect)|Successfully finished processing the build|Successfully uploaded (?:the new binary|package) to App Store Connect/i.test(output)) return 3;
  if (/Step:\s*(?:upload_to_testflight|upload_to_app_store|pilot|deliver)\b|Uploading (?:a new build|the build|the IPA) to (?:App Store Connect|TestFlight)/i.test(output)) return 2;
  if (/Step:\s*(?:build_app|build_ios_app|gym)\b|\*\* ARCHIVE SUCCEEDED \*\*/i.test(output)) return 1;
  return 0;
}

export function releaseProgress(appStore: boolean, release?: ReleaseState, now = Date.now()) {
  const observed = release ? Math.max(release.output_stage ?? 0, release.android ? 0 : releaseOutputStage(release.output)) : 0;
  appStore ||= observed > 0;
  const play = release?.android?.play;
  const definitions = release?.android ? androidStages : appStore ? appStoreStages : commandStages;
  const total_ms = definitions.reduce((total, stage) => total + stage.minutes * minute, 0);
  const last = definitions.length - 1;
  const failed = release?.ok === false && !release.running;
  const end = failed ? Date.parse(release.command_finished ?? release.finished ?? release.since) : now;
  const commandTime = release?.command_started ? Math.max(0, end - Date.parse(release.command_started)) : 0;
  let active = release ? 0 : -1;
  let estimated = false;
  if (release?.ok || release?.command_succeeded) active = last;
  else if (release?.command_started) {
    estimated = !release.android && appStore && !observed;
    active = observed || (estimated && commandTime >= 20 * minute ? 3 : estimated && commandTime >= 15 * minute ? 2 : 1);
  }
  const elapsed = release ? Math.max(0, now - Date.parse(release.since)) : 0;
  const remaining_ms = release?.running ? Math.max(0, total_ms - elapsed) : undefined;
  const starts = definitions.map((_, i) => i === 0 ? release?.since : i === last
    ? (release?.ok || release?.command_succeeded ? release.command_finished : undefined)
    : release?.stage_at?.[i] ?? (i === 1 ? release?.command_started : undefined));
  return {
    total_ms, remaining_ms, estimated,
    current_stage: definitions[active]?.name,
    stages: definitions.map(({ name, minutes, step }, index) => ({
      started: starts[index] ?? null,
      duration_ms: duration(index),
      name, step, expected_ms: minutes * minute,
      state: release?.android && index === 3 && (play === 'failed' || play === 'skipped') ? play
        : release?.ok || index < active ? 'done' : index === active ? failed ? 'failed' : 'in progress' : 'not started',
    })),
  };

  function duration(index: number) {
    const start = starts[index];
    const finish = index === 0 ? release?.command_started : index === last ? release?.finished
      : index === last - 1 ? release?.command_finished : starts[index + 1];
    const stop = finish ?? (failed && index === active ? release?.command_finished ?? release?.finished : undefined);
    return start && stop ? Math.max(0, Date.parse(stop) - Date.parse(start)) : null;
  }
}

export function releasedBuilds(release?: ReleaseState) {
  if (!release?.ok) return release?.earlier_builds ?? [];
  return [{ build: release.build, at: release.finished ?? release.since, tasks: release.carried ?? release.tasks },
    ...(release.earlier_builds ?? [])].slice(0, 5);
}
