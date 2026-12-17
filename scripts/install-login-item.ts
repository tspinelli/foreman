import { existsSync } from 'node:fs';
import { replacementNode } from '../src/core/node-runtime.ts';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { homedir, userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const checkoutRoot = fileURLToPath(new URL('../', import.meta.url));
const xml = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
export async function installLoginItem(options: { home?: string; checkout?: string; node?: string; loginPath?: string } = {}) {
  const home = options.home ?? homedir(), checkout = resolve(options.checkout ?? checkoutRoot);
  const loginPath = options.loginPath ?? (await promisify(execFile)(userInfo().shell || process.env.SHELL || '/bin/zsh', ['-ilc', 'printf "\\nFOREMAN_PATH=%s\\n" "$PATH"'], { timeout: 10000 })).stdout.match(/^FOREMAN_PATH=(.*)$/m)?.[1];
  if (!loginPath) throw new Error('Could not read your login-shell PATH.');
  const path = join(home, 'Library/LaunchAgents/dev.foreman.plist');
  const logs = join(checkout, 'data/logs');
  await mkdir(dirname(path), { recursive: true }); await mkdir(logs, { recursive: true });
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>dev.foreman</string>
<key>ProgramArguments</key><array><string>${xml(options.node ?? supportedNode())}</string><string>${xml(join(checkout, 'src/server/index.ts'))}</string></array>
<key>WorkingDirectory</key><string>${xml(checkout)}</string>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>10</integer>
<key>EnvironmentVariables</key><dict>
<key>PATH</key><string>${xml(['/opt/homebrew/bin', loginPath, '/usr/local/bin', join(home, '.local/bin'), '/usr/bin', '/bin', '/usr/sbin', '/sbin', process.env.PATH ?? ''].join(':'))}</string>
<key>FOREMAN_DATA</key><string>${xml(join(checkout, 'data'))}</string>
</dict>
<key>StandardOutPath</key><string>${xml(join(logs, 'foreman.out.log'))}</string>
<key>StandardErrorPath</key><string>${xml(join(logs, 'foreman.err.log'))}</string>
</dict></plist>
`;
  await writeFile(path, plist, { mode: 0o644 }); return path;
}
export async function uninstallLoginItem(home = homedir()) {
  await rm(join(home, 'Library/LaunchAgents/dev.foreman.plist'), { force: true });
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await installLoginItem();
  console.log('launchctl bootstrap gui/$(id -u) "$HOME/Library/LaunchAgents/dev.foreman.plist"');
}

/** Foreman needs Node 26. If the login item is being installed from an older Node, use Homebrew's instead of pinning the old one. */
function supportedNode(): string {
  const brew = /^(\/opt\/homebrew|\/usr\/local)\/Cellar\/(node(?:@\d+)?)\//.exec(process.execPath);
  const stable = brew && replacementNode([`${brew[1]}/opt/${brew[2]}/bin/node`]);
  if (stable) return stable.path;
  if (Number(process.versions.node.split('.')[0]) >= 26 && existsSync(process.execPath)) return process.execPath;
  const fallback = replacementNode() ?? replacementNode(['/opt/homebrew/bin/node', '/usr/local/bin/node']);
  if (fallback) return fallback.path;
  throw new Error('Install Node 26 or newer before setting up the Foreman login item.');
}
