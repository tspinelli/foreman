import { mkdir, writeFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
const checkoutRoot = fileURLToPath(new URL('../', import.meta.url));
const xml = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
export async function installLoginItem(options: { home?: string; checkout?: string; node?: string } = {}) {
  const home = options.home ?? homedir(), checkout = resolve(options.checkout ?? checkoutRoot);
  const path = join(home, 'Library/LaunchAgents/dev.foreman.plist');
  const logs = join(checkout, 'data/logs');
  await mkdir(dirname(path), { recursive: true }); await mkdir(logs, { recursive: true });
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>dev.foreman</string>
<key>ProgramArguments</key><array><string>${xml(options.node ?? process.execPath)}</string><string>${xml(join(checkout, 'src/server/index.ts'))}</string></array>
<key>WorkingDirectory</key><string>${xml(checkout)}</string>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>10</integer>
<key>EnvironmentVariables</key><dict>
<key>PATH</key><string>${xml(['/opt/homebrew/bin', '/usr/local/bin', join(home, '.local/bin'), '/usr/bin', '/bin', '/usr/sbin', '/sbin', process.env.PATH ?? ''].join(':'))}</string>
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
