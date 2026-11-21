export const PLAN_VERSION = 2;
export const managedPaths = ['.foreman', '.foreman-chat*', 'node_modules', 'Pods', 'build', 'DerivedData', 'dist', 'coverage'];
export const isManaged = (path: string) => path.split('/').some(part => managedPaths.some(name => name.endsWith('*') ? part.startsWith(name.slice(0, -1)) : part === name));
export const managedPathsPrompt = 'Foreman owns these paths in the task copy and removes or ignores them. They are read-only. Never write there or name them as output locations: ' + managedPaths.join(', ') + '.';

export function* claimedWritePaths(text: string) {
  const write = /\b(?:wrote|created|added|edited|updated|saved)(?:[ \t]+(?:the|a|report|file|note|to|at|in))*[ \t]+(?:`([^`\n]+)`|([\w./-]+))/gi;
  for (const match of text.matchAll(write)) {
    if (/\b(?:not|never|(?:was|has|had)n['’]t)\s+$/i.test(text.slice(0, match.index))) continue;
    const path = match[1] ?? match[2].replace(/\.+$/, '');
    if (isManaged(path) || path.includes('/') || /\.(?:[cm]?[jt]sx?|md|json|ya?ml|css|html|sh|txt|swift|py|rb|xml|toml|sql|png|svg)$/i.test(path)) yield path;
  }
}
