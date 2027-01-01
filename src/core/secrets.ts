import { matchesGlob } from 'node:path';
import type { Project } from './types.ts';

export const loginFiles = { foreman: 'secrets.json', ssh: '.ssh', github: '.config/gh', netrc: '.netrc', codex: 'auth.json', claude: '.credentials.json' };

export const secretPatterns = ['secrets', 'secrets*.json', 'secrets*.yaml', 'secrets*.yml', 'secrets*.txt', 'secrets*.env', '.env*', '.xcode.env*', '*.pem', '*.key', '*.p8', '*.p12', '*.pfx', '*.mobileprovision', '*.keystore', '*credentials*.json', 'id_rsa*', loginFiles.netrc, 'api_key*.json', 'google-services*.json', 'GoogleService-Info*.plist'];

export function looksSecret(path: string) {
  return path.split(/[\\/]/).some(part => secretPatterns.some(pattern => matchesGlob(part.toLowerCase(), pattern.toLowerCase())));
}

export function withheldPaths(project: Project) {
  return Object.entries(project.share_agents ?? {}).filter(([, allow]) => !allow).map(([name]) => name);
}

export function agentsMayRead(project: Project, path: string) {
  const access = project.share_agents ?? {};
  if (Object.entries(access).some(([name, allow]) => !allow && (path === name || path.startsWith(name + '/')))) return false;
  return access[path] === true || !looksSecret(path);
}
