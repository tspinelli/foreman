import type { Gate, ModelRule, Project, Settings, Step, Task } from '../core/index.ts';

export function modelRule(settings: Settings, project: Project, step: Step, size?: Task['size']): ModelRule {
  if (step === 'research') return project.model_rules?.research ?? (Array.isArray(settings.model_rules) ? settings.model_rules.find(r => r.step === 'research') : settings.model_rules.research) ?? modelRule(settings, project, 'plan', size);
  const name = step === 'plan' ? 'plan' : step === 'review' || step === 'security' ? 'review' : 'execute';
  const defaults: ModelRule = name === 'execute' ? { agent: 'codex', model: 'gpt-6.1-sol' } : { agent: 'claude', model: 'opus' };
  const configured = Array.isArray(settings.model_rules) ? settings.model_rules.find(rule => rule.step === (name === 'execute' ? 'code' : name)) : settings.model_rules[name];
  if (size === 'small') return project.model_rules_small?.[name] ?? project.model_rules?.[name] ?? settings.model_rules_small?.[name] ?? configured ?? defaults;
  return project.model_rules?.[name] ?? configured ?? defaults;
}

export function reviewRule(rule: ModelRule, coder: ModelRule['agent']): ModelRule {
  return rule.agent !== coder ? rule : coder === 'codex' ? { agent: 'claude', model: 'opus' } : { agent: 'codex', model: 'gpt-6.1-sol' };
}

const sensitiveDefaults = ['auth', 'login', 'token', 'secret', 'credential', 'keychain', 'sync', 'cloudkit', 'purchase', 'payment', 'network', 'package.json', 'package-lock.json', 'app.json', 'eas.json', 'Podfile', '.entitlements', 'Info.plist'];

export function sensitivePath(project: Project, file: string): boolean {
  // Split camelCase, punctuation and path segments; do not match auth inside author.
  const parts = file.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2').toLowerCase();
  return (project.gates?.sensitive ?? sensitiveDefaults).some(word => {
    const escaped = word.toLowerCase().replace(/^[^a-z0-9]+/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|[^a-z0-9])${escaped}(?=$|[^a-z0-9])`).test(parts) || new RegExp(`(?:^|[^a-z0-9])${escaped}(?=$|[^a-z0-9])`).test(file.toLowerCase());
  });
}

/** The worker owns policy; planner additions can only make it stricter. */
export function requiredGates(project: Project, task: Task, files: string[]): Gate[] {
  const sensitive = files.some(file => sensitivePath(project, file));
  const gates: Gate[] = [];
  const add = (key: string, name: string, why: string) => gates.push({ key, name, why, status: 'pending', detail: '', rounds: 0 });
  for (const [key, name] of [['types', 'Type check'], ['lint', 'Lint check'], ['tests', 'Related tests']]) {
    if (key === 'tests' || project.gates?.[key] || task.requested_gates?.includes(key)) add(key, name, `This project requires ${key === 'tests' ? 'related tests' : key === 'types' ? 'type checks' : 'lint checks'} for every code task.`);
  }
  project.checks.forEach((command, i) => add(`check-${i}`, `Project check ${i + 1}`, 'This is a project check.'));
  if (task.size !== 'small' || sensitive || task.steps.includes('review') || task.requested_gates?.includes('review')) add('review', 'Adversarial review', sensitive ? 'Sensitive code changed.' : task.size !== 'small' ? `This is a ${task.size} task.` : 'The planner requested adversarial review.');
  if (sensitive || task.requested_gates?.includes('security')) add('security', 'Security review', sensitive ? 'Sensitive code changed.' : 'The planner requested security review.');
  return gates;
}

export function gateCommand(project: Project, gate: Gate, files: string[]): { command?: string; reason?: string } {
  if (gate.key.startsWith('check-')) return { command: project.checks[Number(gate.key.slice(6))] };
  const template = project.gates?.[gate.key];
  if (!template) return { reason: `No ${gate.key} command is configured for this project.` };
  // Known tools accept only their source file types. Other configured commands receive all files.
  const pattern = /\b(?:tsc)\b/.test(template) ? /\.(?:[cm]?ts|tsx)$/i : /\b(?:eslint|jest|vitest)\b/.test(template) ? /\.(?:[cm]?[jt]s|[jt]sx|vue|svelte)$/i : undefined;
  const eligible = pattern ? files.filter(file => pattern.test(file)) : files;
  if ((template.includes('{files}') || pattern) && !eligible.length) return { reason: 'No changed files apply to this tool.' };
  const quoted = eligible.map(file => file.startsWith('-') ? './' + file : file).map(file => `'${file.replace(/'/g, `'"'"'`)}'`).join(' ');
  return { command: template.replaceAll('{files}', quoted) };
}
