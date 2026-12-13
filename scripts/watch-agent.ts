import { setTimeout as delay } from 'node:timers/promises';

const [base, id] = process.argv.slice(2);
const taskUrl = base + '/api/tasks/' + encodeURIComponent(id);

async function request<T>(path: string, method = 'GET') {
  const response = await fetch(taskUrl + path, { method });
  const data = await response.json() as T & { error?: string };
  if (!response.ok) throw new Error(data.error || 'Foreman could not open this view. Open a running task and try again.');
  return data;
}

try {
  await request('/watched', 'POST');
  let run = null;
  let printed = 0;
  for (;;) {
    const { task } = await request<{ task: { state: string } }>('');
    const output = await request<{ run: number | null; step: string | null; total: number; lines: string[] }>('/console');
    if (run !== output.run) {
      run = output.run;
      printed = 0;
      console.log(`— run ${run} (${output.step}) —`);
    }
    const first = output.total - output.lines.length;
    if (printed < first) console.log(`(${first - printed} earlier lines omitted)`);
    for (const line of output.lines.slice(Math.max(0, printed - first))) {
      console.log(line.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ''));
    }
    printed = output.total;
    if (!['planning', 'running', 'checking', 'landing'].includes(task.state)) {
      console.log(`The run finished: ${task.state}. You can close this window.`);
      break;
    }
    await delay(2000);
  }
} catch (error) {
  console.error('Watch stopped.', error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
