import { stripVTControlCharacters } from 'node:util';

export const repairNames: Record<string, string> = {
  dependencies: "Install this copy's dependencies again", pods: 'Reinstall CocoaPods here', 'accept-lock': 'Accept CocoaPods lockfile',
  leftover: 'Stop the leftover build', clear: "Clear this project's build folder",
  simulator: 'Restart the simulator service', build: 'Build again',
};
const causes = [
  { id: 'podfile-lock', pattern: /Podfile\.lock does not match its dependencies|CocoaPods changed tracked files[^\n]*\bPodfile\.lock\b/i, meaning: "This task's Podfile.lock does not match its dependencies. Foreman keeps tracked files as they were before preparation. Use Accept CocoaPods lockfile to commit the lockfile pod install writes.", fixes: ['accept-lock', 'build'] },
  { id: 'pod-ranges', pattern: /CocoaPods incompatible ranges/i, meaning: 'Two packages need incompatible versions of the same pod. Choose package versions with overlapping requirements.', fixes: ['build'] },
  { id: 'pod-deployment', pattern: /CocoaPods deployment target/i, meaning: 'A pod needs a higher iOS deployment target. Decide whether to raise the target or use a compatible dependency version.', fixes: ['build'] },
  { id: 'pod-cdn', pattern: /CocoaPods CDN outage/i, meaning: 'The CocoaPods spec server could not be reached. Try again later.', fixes: ['build'] },
  { id: 'pod-unclear', pattern: /CocoaPods conflict could not be verified|could not find compatible versions for pod(?![^]*In snapshot \(Podfile\.lock\))/i, meaning: 'The available metadata could not establish why CocoaPods could not resolve the dependencies. Open the full log to see what it reported.', fixes: ['build'] },
  { id: 'pod-pinned', pattern: /CocoaPods lockfile pin|could not find compatible versions for pod[^]*In snapshot \(Podfile\.lock\)/i, meaning: 'Foreman retries an incompatible lockfile pin by updating the named pod. See the full log for the resolver output.', fixes: ['build'] },
  { id: 'pods', pattern: /Unable to open base configuration|Pods.*(?:not found|missing)|missing CocoaPods|CocoaPods.*(?:missing|not installed)|Manifest.lock/i, meaning: "This task's copy is missing CocoaPods files, or they do not match its lockfile.", fixes: ['pods', 'build'] },
  { id: 'codegen', pattern: /(?:codegen|generated.*(?:ios|native)).*(?:missing|not found|does not exist)|Build input file cannot be found.*(?:generated|codegen)/i, meaning: "Generated native files are missing from this task's copy. Preparing CocoaPods generates them.", fixes: ['pods', 'build'] },
  { id: 'pods-not-installed', pattern: /cannot find '[^']+' in scope[\s\S]{0,400}node_modules\/[^\n]*\/ios\/|node_modules\/[^\n]*\/ios\/[^\n]*\n?[^\n]*(?:no such module|file not found)/i, meaning: "A package's native code did not compile in this task's copy. That usually means CocoaPods was copied in instead of installed here, so files that installing generates inside the packages are missing.", fixes: ['pods', 'build'] },
  { id: 'locale', pattern: /Unicode Normalization not appropriate for ASCII-8BIT|requires your terminal to be using UTF-8/i, meaning: 'CocoaPods stopped because the command ran without a UTF-8 language setting. Foreman now sets one for everything it runs; build again.', fixes: ['pods', 'build'] },
  { id: 'leftover', pattern: /database is locked|build\.db.*lock|leftover build|build.*holding.*folder/i, meaning: 'Another build still holds this project’s build folder. Stop it before building again.', fixes: ['leftover', 'build', 'clear'] },
  { id: 'simulator', pattern: /CoreSimulatorService|simulator service.*(?:invalid|unreachable|not reachable)/i, meaning: 'The build cannot reach the simulator service on this Mac.', fixes: ['simulator', 'build'] },
  { id: 'nested-package', pattern: /react-scripts.*(?:command not found|not found)/i, meaning: 'The web client’s package folder has not had its dependencies installed.', fixes: ['dependencies', 'build'] },
  { id: 'offline', pattern: /ENOTCACHED|offline.*cache.*(?:miss|fail)|cache mode is.*only-if-cached/i, meaning: 'A required package is missing from the offline cache. Foreman needs an online dependency installation in this copy.', fixes: ['dependencies', 'build'] },
  { id: 'dependencies', pattern: /Cannot find module|ERR_MODULE_NOT_FOUND|Module not found|missing node_modules|Cannot find package|dependencies.*(?:missing|not installed)/i, meaning: "This task's copy is missing a required package.", fixes: ['dependencies', 'build'] },
  { id: 'path', pattern: /command not found|(?:sh|bash|zsh): .*not found|ENOENT.*spawn/i, meaning: 'A command is not installed or is not on Foreman’s PATH. Install that tool or correct the command in Project settings.', fixes: ['build'] },
  { id: 'signing', pattern: /provisioning|signing.*(?:error|failed|requires)|No signing certificate|requires a development team|CodeSign.*failed/i, meaning: 'Xcode needs a signing certificate, team or provisioning profile. Check signing in this task’s copy using Xcode.', fixes: ['build'] },
  { id: 'disk', pattern: /No space left on device|disk (?:is )?full|ENOSPC/i, meaning: 'This Mac has run out of disk space. Clear this project’s build folder or free space, then build again.', fixes: ['clear', 'build'] },
];
const pushCauses = [
  { pattern: /remote rejected|hook declined/i, meaning: "The remote's rules refused this push. Check the remote message before using Push again." },
  { pattern: /host key verification failed/i, meaning: 'Verify the host key and connect once with SSH in Terminal to trust this host, then use Push again.' },
  { pattern: /authentication failed|could not read username|permission denied \(publickey\)|\b403\b/i, meaning: 'Sign in to Git on this Mac with write access to this remote, then use Push again.' },
  { pattern: /could not resolve (?:host|hostname)|connection (?:timed out|refused)|unable to access/i, meaning: 'Check the internet connection and remote address, then use Push again.' },
];
export function pushProblem(output: string) {
  const lines = stripVTControlCharacters(output).split(/[\r\n]+/).map(line => line.trim()).filter(line => line && !/^To /.test(line));
  const raceDetail = lines.find(line => /cannot lock ref|but expected|stale info/i.test(line));
  const race = !!raceDetail && lines.some(line => /\[remote rejected\]/i.test(line)) && !lines.some(line => /hook declined/i.test(line));
  const cause = race ? undefined : pushCauses.find(cause => lines.some(line => cause.pattern.test(line)));
  const rejection = lines.find(line => /^!\s+\[rejected\].*\((?:fetch first|non-fast-forward)\)/i.test(line));
  const moved = !cause && (!!rejection || race);
  const line = (race && raceDetail) || (cause === pushCauses[0] && lines.find(line => /^remote:\s*\S/i.test(line))) ||
    (cause && lines.find(line => cause.pattern.test(line))) || rejection || lines.find(line => /^(?:!|error:|fatal:|remote:|hint:)/i.test(line)) || lines[0] || 'Git returned no details';
  return { moved, line, meaning: cause?.meaning ?? (moved ? 'Someone else pushed first. Use Push again to land on the latest work.' : 'Check the landing log, fix the reported problem, then use Push again.') };
}
export function buildProblems(output: string, command = '', matchCauses = true) {
  const lines = stripVTControlCharacters(output).replaceAll('\r', '\n').split('\n').map(line => line.trim()).filter(Boolean);
  const real = /(?:\berror(?:\[\w+\])?:|error [A-Z]+\d+|\bTS\d+:|timed out|fatal error|undefined symbols|ld: |Unicode Normalization not appropriate|Unable to open base configuration|Build input file cannot be found|database is locked|CoreSimulatorService|command not found|ENOTCACHED|Cannot find (?:module|package)|Module not found|ERR_MODULE_NOT_FOUND|provisioning|signing|No space left|ENOSPC|missing (?:CocoaPods|node_modules)|not found)/i;
  const noise = /in precompiled file .* is not defined in any loaded module map/;
  const marked = lines.flatMap((line, i) => /^(?:❌|✖|⚠️?\s*error)/.test(line) && !noise.test(line) ? [line.replace(/^❌\s*/, '') + (/^└─/.test(lines[i + 1] ?? '') ? '  (' + lines[i + 1].replace(/^└─/, '') + ')' : '')] : []);
  const errors = [...new Set([...marked, ...lines.filter(line => real.test(line) && !/^(?:error|fatal error|build failed):?$/i.test(line) && !/^└─/.test(line) && !noise.test(line))])].slice(0, 12);
  if (!errors.length) errors.push(...lines.slice(-12));
  const diagnoses = matchCauses ? causes.filter(cause => cause.pattern.test(output)).map(({ id, meaning, fixes }) => ({ id, meaning, fixes })) : [];
  if (diagnoses.some(cause => ['podfile-lock', 'pod-pinned', 'pod-ranges', 'pod-deployment', 'pod-cdn', 'pod-unclear'].includes(cause.id))) return { errors, diagnoses: diagnoses.filter(cause => cause.id !== 'pods') };
  if (matchCauses && !diagnoses.length) diagnoses.push({ id: 'unknown', meaning: 'Foreman does not recognize this error yet. The log and commands below show what failed.', fixes: ['build'] });
  return { errors, diagnoses };
}
export const quoteCommand = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
