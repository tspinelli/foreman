const setup = 'To start a test copy, open the task and choose Try it.';
const testCopy = /\bon a test copy \(try it\)/i;

export function ownerCheckSteps(steps: readonly string[] = []) {
  const unique = [...new Set(steps.map(step => step.trim().replace(/\s*\r?\n\s*/g, ' ').replace(/^(?:(?:Needs a device check|On your screen):\s*)+/i, 'On your screen: '))
    .filter(step => step && step !== setup))];
  const proof = unique.find(step => step.startsWith('Proof:'));
  return [...(proof ? [proof] : []), ...unique.filter(step => !step.startsWith('Proof:')).slice(0, 3)];
}

export function ownerWatchFor(items: readonly string[] = []) {
  return [...new Set(items.map(item => item.trim().replace(/\s*\r?\n\s*/g, ' ')).filter(Boolean))].slice(0, 2);
}

export function ownerChecks(result: { check_steps?: string[]; watch_for?: string[] }) {
  const steps = ownerCheckSteps(result.check_steps);
  const watch = ownerWatchFor(result.watch_for);
  return [
    steps.length ? ['How to check it:', ...steps.map((step, i) => `${i + 1}. ${step}`)].join('\n') : '',
    watch.length ? ['Also watch for:', ...watch.map(item => '- ' + item)].join('\n') : '',
    steps.some(step => testCopy.test(step)) ? setup : '',
  ].filter(Boolean).join('\n\n');
}
