import './process-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventParser, subscriptionEnvironment, classifyFailure } from '../src/worker/runner.ts';

import { codexReading } from '../src/worker/allowance.ts';
import { escalationLadder, resolveEffort } from '../src/worker/config.ts';
import type { Project, Settings, Task } from '../src/core/index.ts';

test('allowance readings use the busiest reported window and its reset', () => {
  const primary = { used_percent: 10, window_minutes: 10080, resets_at: 1795485929 };
  assert.deepEqual(codexReading({ primary, secondary: null }), { percent: 10, window_minutes: 10080, resets_at: 1795485929000 });
  assert.equal(codexReading({ primary, secondary: { used_percent: 90 } })?.percent, 90);
  const parser = new EventParser('claude');
  parser.push({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { seven_day: { utilization: 0.34, resetsAt: 1795287600 } } } });
  assert.deepEqual(parser.allowance, { percent: 34, resets_at: 1795287600000 });
});

test('effort trials cover only the selected step on new small tasks', () => {
  const started = '2026-11-20T12:00:00.000Z';
  const project = { effort_trial: { started, step: 'review', effort: 'low' } } as Project;
  const task = { size: 'small', created: started } as Task;
  const rule = { agent: 'claude', model: 'opus', effort: 'high' } as const;
  // A saved trial can no longer override even the formerly selected step.
  for (const step of ['review', 'security', 'code'] as const) {
    const effort = resolveEffort(rule, project, task, step);
    assert.equal(effort.source, 'owner');
    assert.equal(effort.requested, 'high');
  }
  const planning = { ...project, effort_trial: { started, step: 'plan', effort: 'low' } } as Project;
  assert.equal(resolveEffort(rule, planning, task, 'plan').source, 'owner');
  assert.equal(resolveEffort(rule, planning, task, 'plan').requested, 'high');
  assert.equal(resolveEffort({ ...rule, effort: 'auto' }, planning, task, 'plan').requested, 'medium');
  assert.equal(resolveEffort(rule, project, { ...task, size: 'medium' }, 'review').source, 'owner');
  assert.equal(resolveEffort(rule, project, { ...task, created: '2026-11-19' }, 'review').source, 'owner');
});

test('small coding tasks choose effort from the request and acceptance criteria unless overridden', () => {
  const project = {} as Project;
  const routine = { title: 'Footer', request: 'Fix a typo in the footer', plan: '', size: 'small' } as Task;
  const rule = { agent: 'claude', model: 'opus', effort: 'auto' } as const;
  const low = resolveEffort(rule, project, routine, 'code');
  assert.equal(low.requested, 'low');
  assert.ok(low.reason);
  for (const task of [routine, { ...routine, request: 'Change token handling' }, { ...routine, plan: 'Done when login succeeds' }]) {
    if (task !== routine) {
      const high = resolveEffort(rule, project, task, 'code');
      assert.equal(high.requested, 'high');
      assert.match(high.reason, /token|login/);
    }
    const fixed = resolveEffort({ ...rule, effort: 'medium' }, project, task, 'code');
    assert.equal(fixed.requested, 'medium');
    assert.equal(fixed.source, 'owner');
  }
});

test('only explicit agent metadata supplies reported effort', () => {
  for (const agent of ['claude', 'codex'] as const) {
    const parser = new EventParser(agent);
    const event = agent === 'claude' ? { type: 'system', subtype: 'init' } : { type: 'thread.started' };
    parser.push(event);
    assert.equal(parser.effort, undefined);
    parser.push({ ...event, reasoning_effort: 'high' });
    parser.push(event);
    assert.equal(parser.effort, 'high');
  }
});

test('Claude observed auth failure pauses even with a success subtype; cumulative usage is not doubled', () => {
  const parser = new EventParser('claude');
  parser.push({ type: 'assistant', session_id: 'c1', error: 'authentication_failed', message: { content: [{ type: 'text', text: 'Not logged in · Please run /login' }], usage: { input_tokens: 10, output_tokens: 2 } } });
  parser.push({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login', session_id: 'c1', usage: { input_tokens: 10, cache_creation_input_tokens: 3, cache_read_input_tokens: 7, output_tokens: 2 } });
  assert.equal(parser.pause?.kind, 'auth');
  assert.equal(parser.sessionId, 'c1');
  assert.deepEqual(parser.tokens, { input: 20, cached: 7, written: 3, output: 2 });
});

test('Claude result usage snapshots replace totals and survive zeroed execution errors', () => {
  const parser = new EventParser('claude');
  const result = JSON.parse(`{"type":"result","session_id":"c1","total_cost_usd":0.12,"num_turns":2,"duration_ms":1234,"subtype":"success","usage":{"input_tokens":80,"output_tokens":10,"cache_creation_input_tokens":30,"cache_read_input_tokens":20},"modelUsage":{"claude-fixture":{"inputTokens":80,"outputTokens":10,"cacheReadInputTokens":20,"cacheCreationInputTokens":30,"costUSD":0.12,"contextWindow":200000}}}`);
  parser.push(result);
  const expected = { total_cost_usd: 0.12, session_id: 'c1', num_turns: 2, duration_ms: 1234, subtype: 'success', cost_is_estimate: true, usage: result.usage, modelUsage: { 'claude-fixture': { inputTokens: 80, outputTokens: 10, cacheReadInputTokens: 20, cacheCreationInputTokens: 30, costUSD: 0.12 } } };
  assert.deepEqual(parser.usage, expected);
  const latest = { ...expected, total_cost_usd: 0.24, num_turns: 4, duration_ms: 2468, usage: { ...expected.usage, input_tokens: 160 }, modelUsage: { 'claude-fixture': { ...expected.modelUsage['claude-fixture'], inputTokens: 160, costUSD: 0.24 } } };
  parser.push({ type: 'result', ...latest, modelUsage: undefined, model_usage: latest.modelUsage });
  assert.deepEqual(parser.usage, latest);
  const zero = JSON.parse(`{"type":"result","subtype":"error_during_execution","num_turns":5,"duration_ms":3000,"is_error":true,"session_id":"c1","total_cost_usd":0,"usage":{"input_tokens":0,"output_tokens":0,"cache_creation_input_tokens":0,"cache_read_input_tokens":0},"modelUsage":{}}`);
  parser.push(zero);
  assert.deepEqual(parser.usage, { ...latest, subtype: 'error_during_execution', num_turns: 5, duration_ms: 3000 });
  const empty = new EventParser('claude'); empty.push(zero);
  assert.equal(empty.usage, undefined);
  const message = 'API Error: Repeated 529';
  empty.push({ ...zero, errors: [message] });
  assert.equal(empty.error, message);
  assert.equal(empty.pause, undefined);
});

test('exec events produce final JSON, session, tokens and readable tool activity without treating tool text as a limit', () => {
  const parser = new EventParser('codex');
  parser.push({ type: 'thread.started', thread_id: 'x1' });
  assert.match(parser.push({ type: 'item.started', item: { type: 'command_execution', command: 'node --test' } })!.text, /Running the tests/);
  assert.match(parser.push({ type: 'item.completed', item: { type: 'file_change', changes: [{ path: 'tiny.js' }] } })!.text, /Editing tiny.js/);
  const shell = new EventParser('codex');
  const command = { type: 'command_execution', command: 'cat README.md', aggregated_output: 'usage limit reached', exit_code: 0 };
  shell.push({ type: 'item.started', item: command });
  shell.push({ type: 'item.completed', item: { ...command, exit_code: 1 } });
  shell.push({ type: 'item.completed', item: { ...command, aggregated_output: '' } });
  assert.equal(shell.readOnlyToolSucceeded, false);
  shell.push({ type: 'item.completed', item: command });
  assert.equal(shell.readOnlyToolSucceeded, true);
  assert.deepEqual([shell.pause], [undefined]);
  const tool = { type: 'mcp_tool_call', server: 'research_files', status: 'completed' };
  parser.push({ type: 'item.completed', item: { ...tool, result: { isError: true } } });
  assert.equal(parser.readOnlyToolSucceeded, false);
  parser.push({ type: 'item.started', item: { ...tool, result: {} } });
  assert.equal(parser.readOnlyToolSucceeded, false);
  parser.push({ type: 'item.completed', item: { ...tool, result: {} } });
  assert.equal(parser.readOnlyToolSucceeded, true);
  parser.push({ type: 'item.completed', item: { type: 'agent_message', text: '{"summary":"Fixed"}' } });
  parser.push({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 5 } });
  assert.equal(parser.final, '{"summary":"Fixed"}');
  assert.equal(parser.sessionId, 'x1');
  assert.deepEqual(parser.tokens, { input: 100, cached: 40, output: 5 });
  parser.push({ type: 'turn.failed', error: { message: 'Usage limit reached', resets_at: '2026-11-15T12:00:00Z' } });
  assert.equal(parser.pause?.kind, 'limit');
  assert.equal(parser.pause?.until, Date.parse('2026-11-15T12:00:00Z'));
});

test('Codex reconnect notices allow a turn to finish while turn failures still surface', () => {
  const parser = new EventParser('codex');
  parser.push({ type: 'error', message: 'Reconnecting... 3/5 (Selected model is at capacity. Please try a different model.)' });
  const waiting = 'Reconnecting... waiting for network (Connection failed: error sending request)';
  parser.push({ type: 'error', message: waiting });
  parser.push({ type: 'item.completed', item: { type: 'agent_message', text: 'Finished' } });
  parser.push({ type: 'turn.completed' });
  assert.equal(parser.error, '');
  assert.equal(parser.pause, undefined);
  assert.equal(parser.final, 'Finished');
  parser.push({ type: 'turn.failed', error: { message: 'Connection failed' } });
  assert.equal(parser.error, 'Connection failed');
  parser.push({ type: 'turn.failed', error: { message: waiting } });
  assert.equal(parser.error, waiting);
});

test('tool activity hides shell syntax and paths outside the project', () => {
  const parser = new EventParser('codex', '/tmp/task');
  for (const [command, text] of [
    [`/bin/zsh -lc "sed -n '1860,1898p' /tmp/task/src/answer.ts"`, 'Reading src/answer.ts'],
    [`/bin/zsh -lc "rg answer /tmp/task/src"`, 'Looking through the code'],
    ['git status --short', 'Looking through the code'],
    ['npx tsc --noEmit', 'Running the type check'],
    ['npm run lint', 'Running the linter'],
    ['npx jest answer.test.ts', 'Running the tests'],
    ['node /tmp/scratch.js', 'Working in the terminal'],
    [`python /tmp/edit.py`, 'Working in the terminal'],
  ]) assert.equal(parser.push({ type: 'item.started', item: { type: 'command_execution', command } })!.text, text);
  for (const [path, text] of [['/tmp/task/src/answer.ts', 'Editing src/answer.ts'], ['/tmp/scratch.ts', 'Preparing an edit']]) {
    assert.equal(parser.push({ type: 'item.completed', item: { type: 'file_change', changes: [{ path }] } })!.text, text);
  }
  const claude = new EventParser('claude', '/tmp/task');
  assert.equal(claude.push({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/tmp/task/src/answer.ts' } }] } })!.text, 'Reading src/answer.ts');
  const subproject = new EventParser('codex', '/tmp/task/app', '/tmp/task');
  assert.equal(subproject.push({ type: 'item.completed', item: { type: 'file_change', changes: [{ path: '../shared.ts' }] } })!.text, 'Editing ../shared.ts');
});

test('child environment strips credential and alternate billing selectors without changing the parent', () => {
  const env = { PATH: '/bin', HOME: '/tmp/test-home', ANTHROPIC_API_KEY: 'test', ANTHROPIC_AUTH_TOKEN: 'test', OPENAI_API_KEY: 'test', CODEX_API_KEY: 'test', CLAUDE_CODE_USE_BEDROCK: '1', AWS_PROFILE: 'test', OPENAI_BASE_URL: 'test', CLAUDECODE: '1' };
  assert.deepEqual(subscriptionEnvironment(env), { LANG: 'en_US.UTF-8', PATH: '/bin', HOME: '/tmp/test-home' });
  assert.equal(subscriptionEnvironment({ ...env, LANG: 'fr_FR.UTF-8' }).LANG, 'fr_FR.UTF-8');
  assert.equal(env.OPENAI_API_KEY, 'test');
});

test('reported Claude reset clocks and rejected quota events supply a future resume time', () => {
  const pause = classifyFailure("You've hit your limit · resets 11:59pm (UTC)");
  assert.equal(pause?.kind, 'limit'); assert.ok(pause!.until! > Date.now());
  assert.equal(new Date(pause!.until!).getUTCHours(), 23); assert.equal(new Date(pause!.until!).getUTCMinutes(), 59);
  const parser = new EventParser('claude');
  parser.push({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 2000000000 } });
  assert.equal(parser.pause?.until, 2000000000000);
});

test('research CLI tool arguments are read-only and web access stays out of coding runs', async t => {
  const { mkdir, realpath, writeFile } = await import('node:fs/promises');
  const { existsSync } = await import('node:fs');
  const { homedir } = await import('node:os');
  const { fixture } = await import('./context-fixture.ts');
  const { dirname, join } = await import('node:path');
  const { runAgent } = await import('../src/worker/runner.ts');
  const { repo: dir, root, store } = await fixture(t);
  // The restore snapshot sits in a temp cache outside the task copy and must stay read-only to probes.
  const baseline = join(await realpath(root), 'cache', 'research-baseline');
  await mkdir(baseline, { recursive: true });
  const probeDenials = [store.root, join(store.root, '**'), join(dir, '.git'), join(dir, '.git', '**'), '/**/.ssh/**', '/**/.aws/**',
    '/**/.config/gh/**', '/**/.npmrc', '/**/.pypirc', '/**/*credentials*', '/**/.git-credentials', '/**/.env*', '/**/docs/agent-handoff.md'];
  // Git must still work for fixture repositories in the temp folder.
  const gitReads = ['/**/.git', '/**/.git/**', '/**/.gitconfig', '/**/gitconfig', '/**/.config/git/**'];
  const cli = join(dir, 'cli.mjs');
  await writeFile(cli, `process.stdout.write(JSON.stringify({type:process.argv.includes('-p')?'result':'item.completed',result:JSON.stringify(process.argv.slice(2)),item:{type:'agent_message',text:JSON.stringify(process.argv.slice(2))}})+'\\n');`);
  for (const agent of ['claude', 'codex'] as const) {
    const outcome = await runAgent({ agent, model: '', readonly: true, noTools: true, executable: { command: process.execPath, args: [cli] },
      cwd: dir, prompt: '', transcript: join(dir, 'stop-advice-transcript'), signal: AbortSignal.timeout(5000), onEvent() {} });
    const args: string[] = JSON.parse(outcome.parser.final);
    if (agent === 'claude') {
      assert.equal(args[args.indexOf('--tools') + 1], '');
      assert.deepEqual(JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers, {});
    } else {
      assert.ok(args.includes('web_search="disabled"') && args.includes('permissions.foreman.filesystem={":root"="deny"}'));
      assert.ok(args.includes('shell_tool') && args.includes('unified_exec') && !args.some(arg => arg.startsWith('mcp_servers.')));
    }
  }
  for (const agent of ['claude', 'codex'] as const) for (const mode of ['web', 'offline', 'plan', 'review', 'auxiliary', 'code']) for (const sessionId of agent === 'codex' ? [undefined, '00000000-0000-0000-0000-000000000000'] : [undefined]) {
    const codexResumable = agent === 'codex' && mode === 'code' && Boolean(sessionId);
    const research = mode !== 'code', web = mode === 'web', report = web || mode === 'offline', probes = mode === 'offline';
    const taskReadOnly = research && mode !== 'auxiliary';
    const readOnlyShell = agent === 'codex' && taskReadOnly && !web && !probes;
    const worktree = mode === 'auxiliary' ? undefined : dir;
    const gitDir = worktree ? join(dir, '.git') : undefined;
    const hasGit = report || Boolean(gitDir);
    const outcome = await runAgent({ agent, model: '', requestedEffort: research ? undefined : 'low', readonly: research, taskReadOnly, web, probes, probeReadOnly: probes ? [baseline] : undefined, costStore: probes ? store : undefined, research: report || mode === 'auxiliary', worktree, gitDir, readDirectories: [join(dir, 'notes')], sessionId, codexResumable, executable: { command: process.execPath, args: [cli] }, cwd: dir, prompt: '', transcript: join(dir, 'transcript'), signal: AbortSignal.timeout(5000), onEvent() {} });
    const args: string[] = JSON.parse(outcome.parser.final);
    const effortFlag = agent === 'claude' ? '--effort' : 'model_reasoning_effort="low"';
    assert.equal(args.includes(effortFlag), !research);
    if (!research && agent === 'claude') assert.equal(args[args.indexOf(effortFlag) + 1], 'low');
    if (agent === 'claude') {
      assert.equal(args.includes('--safe-mode'), !hasGit);
      assert.equal(args[args.indexOf('--permission-mode') + 1], research && !hasGit ? 'plan' : 'dontAsk');
      const tools = args[args.indexOf('--tools') + 1];
      if (report) assert.doesNotMatch(tools, /\b(?:Edit|Write)\b/);
      if (research && !probes) assert.doesNotMatch(tools, /\b(?:Edit|Write|Bash)\b/);
      assert.equal(tools, research ? 'Read,Glob,Grep' + (probes ? ',Bash' : '') + (web ? ',WebSearch,WebFetch' : '') : 'Read,Glob,Grep,Edit,Write,Bash');
      const fileTools = hasGit && research ? ',mcp__foreman_files__read_file,mcp__foreman_files__list_files,mcp__foreman_files__search_files' : '';
      assert.equal(args[args.indexOf('--allowedTools') + 1], tools + (hasGit ? ',mcp__foreman_git__git' : '') + fileTools);
      const { mcpServers } = JSON.parse(args[args.indexOf('--mcp-config') + 1]);
      assert.deepEqual(Object.keys(mcpServers), hasGit ? (research ? ['foreman_git', 'foreman_files'] : ['foreman_git']) : []);
      if (hasGit) assert.deepEqual(mcpServers.foreman_git.args.slice(2), [worktree, '{}', gitDir ?? '']);
      const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
      assert.equal(settings.disableAllHooks, hasGit ? true : undefined);
      assert.deepEqual(settings.permissions.additionalDirectories, [join(dir, 'notes')]);
      const deny = ['Read(//**/secrets*.json)', 'Glob(//**/secrets*.json)', 'Grep(//**/secrets*.json)'];
      assert.ok(settings.sandbox.filesystem.denyRead.includes('/**/.env*'));
      if (probes) {
        for (const path of probeDenials) assert.ok(settings.sandbox.filesystem.denyRead.includes(path), path);
        for (const path of gitReads) assert.ok(!settings.sandbox.filesystem.denyRead.includes(path), path);
        assert.ok(settings.sandbox.filesystem.denyRead.includes(dirname(homedir())));
        // Reads are denied by default: every top-level folder but the system ones, reopened only for the listed roots.
        for (const path of ['/Library', '/Applications', '/private']) if (existsSync(path)) assert.ok(settings.sandbox.filesystem.denyRead.includes(path), path);
        for (const path of ['/System', '/usr', '/bin']) assert.ok(!settings.sandbox.filesystem.denyRead.includes(path), path);
        assert.ok(!settings.sandbox.filesystem.allowRead.some((path: string) => path === '/Library' || path.startsWith('/Library/Application Support')));
        assert.ok(settings.sandbox.filesystem.denyWrite.includes(baseline));
        assert.ok(settings.sandbox.filesystem.allowRead.includes(await realpath(dir)));
        assert.ok(!settings.sandbox.filesystem.allowRead.includes(join(dir, 'notes')));
        assert.deepEqual(settings.sandbox.filesystem.allowWrite, []);
        assert.ok(settings.sandbox.filesystem.denyWrite.includes(gitDir));
        assert.deepEqual(settings.sandbox.network.allowedDomains, []);
        assert.equal(settings.sandbox.failIfUnavailable, true);
        assert.equal(settings.sandbox.allowUnsandboxedCommands, false);
      }
      if (research) {
        assert.ok(args[args.indexOf('--disallowedTools') + 1].includes('Read(//**/secrets.json)'));
        const disallowed = args[args.indexOf('--disallowedTools') + 1];
        assert.ok(disallowed.includes('Read(**/.env)'));
        for (const folder of ['node_modules', 'Pods']) {
          for (const tool of ['Glob', 'Grep']) assert.ok(disallowed.includes(`${tool}(**/${folder}/**)`));
          assert.ok(!disallowed.split(',').some(rule => rule.startsWith('Read(') && rule.includes(folder)));
        }
      } else {
        assert.deepEqual(settings.sandbox.filesystem.allowWrite, [gitDir]);
        assert.ok(!settings.sandbox.filesystem.denyWrite?.includes(join(dir, '.git', 'objects')));
        deny.push(`Edit(/${join(dir, 'notes')}/**)`, `Write(/${join(dir, 'notes')}/**)`);
      }
      for (const rule of deny) assert.ok(settings.permissions.deny.includes(rule));
    } else {
      assert.ok(args.includes('--ignore-user-config'));
      assert.equal(args.includes('--ephemeral'), !codexResumable);
      assert.equal(args.includes('resume'), codexResumable);
      if (codexResumable) {
        assert.deepEqual(args.slice(-3), ['resume', sessionId, '-']);
        assert.ok(!args.includes('--output-schema'));
      }
      assert.equal(args[args.indexOf('plugins') - 1], '--disable');
      assert.ok(!args.includes('--search'));
      assert.equal(args.includes('web_search="live"'), web);
      if (web) {
        const search = args.indexOf('web_search="live"');
        assert.equal(args[search - 1], '-c');
        assert.ok(search > args.indexOf('exec'));
      }
      assert.equal(args.some(a => a.includes('mcp_servers.research_files.command')), research);
      assert.equal(args.includes('mcp_servers.research_files.required=true'), taskReadOnly);
      assert.equal(args.includes('mcp_servers.research_files.tools={read_file={approval_mode="approve"},list_files={approval_mode="approve"},search_files={approval_mode="approve"}}'), research);
      assert.equal(args.filter(a => a.startsWith('mcp_servers.foreman_git.')).length, hasGit ? 3 : 0);
      if (hasGit) {
        const prefix = 'mcp_servers.foreman_git.args=';
        const gitArgs = args.find(a => a.startsWith(prefix))!.slice(prefix.length);
        assert.deepEqual(JSON.parse(gitArgs).slice(2), [worktree, '{}', gitDir ?? '']);
      }
      assert.equal(args.includes('--strict-config'), !research || probes || readOnlyShell);
      assert.ok(args.includes('approval_policy="never"'));
      for (const flag of ['shell_tool', 'unified_exec', 'sandbox_mode="read-only"']) assert.equal(args.includes(flag), research && !probes && !readOnlyShell);
      assert.equal(args.includes('permissions.foreman.extends=":workspace"'), !research);
      if (readOnlyShell) {
        const filesystem = args.find(arg => arg.startsWith('permissions.foreman.filesystem='))!;
        assert.ok(filesystem.includes(`${JSON.stringify(await realpath(dir))}="read"`));
        assert.ok(filesystem.includes('"/**/.env*"="deny"'));
        assert.ok(filesystem.includes('"/**/.git/**"="deny"'));
        for (const path of ['auth.json', 'hosts.yml', 'token.json', 'tokens.json', '.config/gh', '.config/gh/**', '.docker', '.docker/**']) {
          assert.ok(filesystem.includes(`${JSON.stringify('/**/' + path)}="deny"`), path);
        }
        assert.ok(!filesystem.includes('="write"'));
        assert.ok(args.includes('web_search="disabled"'));
      }
      if (probes) {
        const filesystem = args.find(arg => arg.startsWith('permissions.foreman.filesystem='));
        assert.ok(filesystem, 'missing probe filesystem permissions');
        for (const path of probeDenials) assert.ok(filesystem.includes(`${JSON.stringify(path)}="deny"`), path);
        for (const path of gitReads) assert.ok(!filesystem.includes(JSON.stringify(path)), path);
        assert.ok(filesystem.includes('":minimal"="read"'));
        assert.ok(filesystem.includes(`${JSON.stringify(await realpath(dir))}="write"`));
        assert.ok(filesystem.includes(`${JSON.stringify(baseline)}="read"`), 'restore snapshot is writable');
        assert.ok(!filesystem.includes(JSON.stringify(join(dir, 'notes'))));
        assert.ok(!filesystem.includes(JSON.stringify(homedir()) + '='));
      }
    }
  }
});

test('Also read gives both providers extra files and Git in report, plan and code runs', async t => {
  const { mkdtemp, mkdir, realpath, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { runAgent } = await import('../src/worker/runner.ts');
  const { researchFiles } = await import('../src/worker/research-files.ts');
  const { git } = await import('../src/core/repositories.ts');
  const dir = await mkdtemp(join(tmpdir(), 'also-read-runner-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'task'), cli = join(dir, 'cli.mjs'), repo = join(dir, 'other');
  const folder = join(repo, 'app'), gitDir = join(repo, '.git');
  await mkdir(cwd);
  await writeFile(cli, `
    const args = process.argv.slice(2), claude = args.includes('-p'), text = JSON.stringify(args);
    if (claude) console.log(JSON.stringify({type:'system',subtype:'init',tools:['mcp__foreman_git__git']}));
    console.log(JSON.stringify(claude ? {type:'result',result:text} : {type:'item.completed',item:{type:'agent_message',text}}));
  `);
  const records = join(await realpath(dir), 'records');
  await mkdir(records);
  await writeFile(join(records, 'try.log'), 'withheld log');
  await writeFile(join(records, 'chat.jsonl'), 'available chat');
  const withheld = ['own-private.txt', 'try.log'], otherWithheld = ['other-private.txt'];
  const project: Project = { id: 'trial', name: 'Trial', repo: join(dir, 'owner'), subdir: 'app', setup: '', checks: [], agent: 'codex', rules: '',
    share_agents: { [withheld[0]]: false, 'try.log': false } };
  const ownerFolder = join(project.repo, project.subdir);
  await mkdir(ownerFolder, { recursive: true });
  await git(project.repo, 'init', '-q');
  await mkdir(join(cwd, project.subdir));
  await git(cwd, 'init', '-q');
  await writeFile(join(cwd, project.subdir, withheld[0]), 'withheld fixture\n');
  await git(cwd, 'add', '-f', '--', join(project.subdir, withheld[0]));
  const scopedPaths = [await realpath(cwd), await realpath(ownerFolder), records].flatMap(root => withheld.map(name => join(root, name)));
  scopedPaths.push(join(folder, otherWithheld[0]));
  const shellPaths = [...withheld, ...otherWithheld].flatMap(path => [`/**/${path}`, `/**/${path}/**`]);
  for (const agent of ['claude', 'codex'] as const) for (const mode of ['report', 'plan', 'code']) {
    const outcome = await runAgent({
      taskRecordDir: records, readDirectories: mode === 'report' ? [] : [records],
      agent, model: '', project, readonly: mode !== 'code', research: mode === 'report', probes: mode === 'report', worktree: cwd, gitDir: join(cwd, '.git'),
      alsoRead: [{ id: 'other', name: 'Other', repo, folder, gitDir, branch: 'main', dirty: false, withheld: otherWithheld }], withheld,
      executable: { command: process.execPath, args: [cli] }, cwd, prompt: '', transcript: join(dir, 'transcript'),
      signal: AbortSignal.timeout(5000), onEvent() {},
    });
    const args: string[] = JSON.parse(outcome.parser.final);
    const flag = (key: string) => args[args.indexOf(key) + 1];
    const config = (key: string) => args.find(arg => arg.startsWith(key + '='))?.slice(key.length + 1);
    let gitArgs;
    if (agent === 'claude') {
      assert.ok(!args.includes('--safe-mode'));
      for (const key of ['--strict-mcp-config', '--disable-slash-commands', '--restricted']) assert.ok(args.includes(key));
      assert.equal(flag('--setting-sources'), '');
      assert.equal(flag('--permission-mode'), 'dontAsk');
      if (mode !== 'code') assert.equal(flag('--tools'), mode === 'report' ? 'Read,Glob,Grep,Bash' : 'Read,Glob,Grep');
      const { mcpServers } = JSON.parse(flag('--mcp-config'));
      assert.deepEqual(Object.keys(mcpServers), mode === 'code' ? ['foreman_git'] : ['foreman_git', 'foreman_files']);
      if (mode !== 'code') {
        assert.ok(mcpServers.foreman_files.args.slice(3).includes(folder));
        assert.deepEqual(JSON.parse(mcpServers.foreman_files.args[1]), [...scopedPaths, gitDir].map(path => path.slice(1)));
      }
      gitArgs = mcpServers.foreman_git.args;
      assert.match(flag('--allowedTools'), /mcp__foreman_git__git/);
      const { disableAllHooks, permissions, sandbox } = JSON.parse(flag('--settings'));
      assert.equal(disableAllHooks, true);
      assert.ok(permissions.additionalDirectories.includes(folder));
      for (const name of [...withheld, ...otherWithheld]) assert.ok(!permissions.deny.includes(`Read(//**/${name})`));
      for (const path of scopedPaths.flatMap(path => [path, path + '/**'])) assert.ok(permissions.deny.includes(`Read(/${path})`));
      for (const path of shellPaths) assert.ok(sandbox.filesystem.denyRead.includes(path));
      assert.ok(sandbox.filesystem.denyRead.includes(gitDir));
      assert.ok(sandbox.filesystem.denyWrite.includes(folder));
      assert.ok(!sandbox.filesystem.allowWrite.includes(folder));
      if (mode === 'report') {
        assert.ok(sandbox.filesystem.denyRead.includes(join(cwd, '.git', 'objects')));
        assert.ok(sandbox.filesystem.denyWrite.includes(join(cwd, '.git')));
        // Only the task's own history is hidden, so fixture repositories in the temp folder can read their objects.
        assert.ok(!sandbox.filesystem.denyRead.includes('/**/.git/objects'));
      }
      if (mode === 'code') {
        assert.ok(sandbox.filesystem.allowWrite.includes(join(cwd, '.git')));
        assert.ok(sandbox.filesystem.denyWrite.includes(join(cwd, '.git', 'objects')));
        for (const tool of ['Edit', 'Write']) assert.ok(permissions.deny.includes(`${tool}(/${folder}/**)`));
      }
    } else {
      gitArgs = JSON.parse(config('mcp_servers.foreman_git.args')!);
      assert.equal(args.filter(arg => arg.startsWith('mcp_servers.foreman_git.')).length, 3);
      const fileArgs = JSON.parse(config('mcp_servers.research_files.args')!);
      assert.ok(fileArgs.slice(3).includes(folder));
      assert.deepEqual(JSON.parse(fileArgs[1]), [...scopedPaths, gitDir].map(path => path.slice(1)));
      if (mode !== 'report') {
        const read = (name: string) => researchFiles(fileArgs.slice(3), 'read_file', { path: join(records, name) }, JSON.parse(fileArgs[1]));
        assert.equal(await read('chat.jsonl'), 'available chat');
        await assert.rejects(read('try.log'), /not available to research/);
      }
      if (mode !== 'plan') {
        const filesystem = config('permissions.foreman.filesystem')!;
        assert.ok(filesystem.includes(`${JSON.stringify(join(cwd, '.git', 'objects'))}="deny"`));
        assert.ok(filesystem.includes(`${JSON.stringify(join(cwd, '.git'))}="${mode === 'code' ? 'write' : 'deny'}"`));
        assert.equal(filesystem.includes('"/**/.git/objects"'), mode === 'code');
        assert.ok(filesystem.includes(`${JSON.stringify(gitDir)}="deny"`));
        assert.equal(filesystem.includes(`${JSON.stringify(folder)}="read"`), mode === 'code');
        assert.ok(!filesystem.includes(`${JSON.stringify(folder)}="write"`));
        for (const path of shellPaths) assert.ok(filesystem.includes(`${JSON.stringify(path)}="deny"`));
      } else assert.ok(args.includes('shell_tool'));
    }
    assert.equal(gitArgs[2], cwd);
    assert.deepEqual(JSON.parse(gitArgs[1]), withheld);
    assert.deepEqual(JSON.parse(gitArgs[3]), { other: { repo, withheld: otherWithheld } });
    assert.equal(gitArgs[4], join(cwd, '.git'));
  }
});

test('a probe run offers no web tools and gives Git a config without credential helpers', async t => {
  const { writeFile } = await import('node:fs/promises');
  const { fixture } = await import('./context-fixture.ts');
  const { join } = await import('node:path');
  const { runAgent } = await import('../src/worker/runner.ts');
  const { repo, store } = await fixture(t);
  const cli = join(repo, 'cli.mjs');
  await writeFile(cli, `
    const { readFileSync } = await import('node:fs');
    const text = JSON.stringify({ args: process.argv.slice(2), env: [process.env.GIT_CONFIG_NOSYSTEM, process.env.GIT_TERMINAL_PROMPT], config: readFileSync(process.env.GIT_CONFIG_GLOBAL, 'utf8') });
    console.log(JSON.stringify(process.argv.includes('-p') ? { type: 'result', result: text } : { type: 'item.completed', item: { type: 'agent_message', text } }));
  `);
  for (const agent of ['claude', 'codex'] as const) {
    const outcome = await runAgent({
      agent, model: '', research: true, readonly: true, web: true, probes: true, worktree: repo, cwd: repo, costStore: store,
      executable: { command: process.execPath, args: [cli] }, prompt: '', transcript: join(repo, 'transcript'), signal: AbortSignal.timeout(5000), onEvent() {},
    });
    const { args, env, config }: { args: string[]; env: string[]; config: string } = JSON.parse(outcome.parser.final);
    assert.ok(!args.some(arg => /WebSearch|WebFetch|web_search="(?:live|cached)"/.test(arg)), agent);
    if (agent === 'claude') assert.equal(args[args.indexOf('--tools') + 1], 'Read,Glob,Grep,Bash');
    else {
      assert.ok(!args.includes('shell_tool'));
      assert.equal(args[args.indexOf('web_search="disabled"') - 1], '-c');
    }
    assert.deepEqual(env, ['1', '0']);
    assert.match(config, /^(?:\[user\]\n(?:\t(?:name|email) = "[^"\n]*"\n)+)?$/);
  }
});

test('probe runs keep research job tracking and sweep background children on exit and cancellation', async t => {
  const { fixture } = await import('./context-fixture.ts');
  const { repo, store } = await fixture(t);
  const { join } = await import('node:path');
  const { runAgent } = await import('../src/worker/runner.ts');
  const { processUsage, runningProcesses } = await import('../src/worker/job-needs.ts');
  for (const cancel of [false, true]) {
    const controller = new AbortController();
    const result = await runAgent({
      agent: 'codex', model: '', research: true, probes: true, readonly: true, worktree: repo, cwd: repo,
      costStore: store, transcript: join(repo, 'transcript'), signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
      executable: { command: process.execPath, args: [join(import.meta.dirname, 'fixtures', 'agent.mjs')] },
      prompt: 'Probe background sleep' + (cancel ? ' and wait' : ''),
      onSpawn: async pid => {
        assert.ok(processUsage(store, pid));
        assert.deepEqual(runningProcesses(store).map(job => job.kind), ['plan']);
      },
      onEvent(parser) { if (cancel && parser.final) controller.abort(); },
    });
    assert.equal(result.exit === 0, !cancel);
    const pid = Number(result.parser.final);
    assert.ok(pid > 0);
    // The OS can close the inherited pipes just before it reaps the orphan.
    const gone = () => { try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; } };
    for (let i = 0; i < 40 && !gone(); i++) await new Promise(resolve => setTimeout(resolve, 25));
    assert.ok(gone(), 'background sleep survived the research run');
  }
});

test('Claude report runs stop at init when the git history tool is missing', async t => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { runAgent } = await import('../src/worker/runner.ts');
  const dir = await mkdtemp(join(tmpdir(), 'report-git-init-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cli = join(dir, 'cli.mjs');
  await writeFile(cli, `
    const event = JSON.parse(process.argv[2]);
    if (!event.tools?.includes('mcp__foreman_git__git')) {
      process.stderr.write('Usage limit reached\\n');
      setInterval(() => {}, 1000);
    }
    console.log(JSON.stringify(event));
  `);
  for (const tools of [['Read', 'Glob', 'Grep'], undefined, ['Read', 'mcp__foreman_git__git']]) {
    const signal = AbortSignal.timeout(5000);
    const init = JSON.stringify({ type: 'system', subtype: 'init', tools });
    const { parser, exit } = await runAgent({ agent: 'claude', model: '', readonly: true, research: true, worktree: dir, executable: { command: process.execPath, args: [cli, init] }, cwd: dir, prompt: '', transcript: join(dir, 'transcript'), signal, onEvent() {} });
    assert.equal(signal.aborted, false);
    assert.equal(parser.pause, undefined);
    if (tools?.includes('mcp__foreman_git__git')) {
      assert.equal(exit, 0);
      assert.equal(parser.error, '');
    } else {
      assert.notEqual(exit, 0);
      assert.match(parser.error, /^The git history tool did not start\. Foreman/);
    }
  }
});

test('research file tools read code and notes while refusing env files, credentials, links and writes', async t => {
  const { mkdtemp, mkdir, writeFile, symlink, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { researchFiles } = await import('../src/worker/research-files.ts');
  const dir = await mkdtemp(join(tmpdir(), 'research-files-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const code = join(dir, 'code'), notes = join(dir, 'notes');
  await mkdir(code); await mkdir(notes);
  await writeFile(join(code, 'answer.ts'), 'answer = 42');
  await writeFile(join(code, 'signing.p8'), 'synthetic signing canary');
  await assert.rejects(researchFiles([code], 'read_file', { path: 'signing.p8' }));
  assert.equal(await researchFiles([code], 'search_files', { query: 'synthetic signing canary' }), '');
  await writeFile(join(code, '.env'), 'private fixture');
  await writeFile(join(code, 'credentials.json'), 'private fixture');
  await writeFile(join(notes, 'lesson.md'), '# Lesson');
  // Synthetic store outside both allowed roots; never inspect real credentials.
  const store = join(dir, 'store');
  await mkdir(store);
  await writeFile(join(store, 'secrets.json'), 'private fixture');
  await writeFile(join(code, 'secrets.json'), 'private fixture');
  await symlink(join(notes, 'lesson.md'), join(code, 'linked'));
  assert.equal(await researchFiles([code, notes], 'read_file', { path: 'answer.ts' }), 'answer = 42');
  await writeFile(join(code, 'big.js'), Array.from({ length: 9000 }, (_, i) => `const line${i + 1} = '${'x'.repeat(40)}';`).join('\n'));
  const head = await researchFiles([code], 'read_file', { path: 'big.js' }) as string;
  assert.match(head, /^\[lines 1-1500 of 9000;/);
  const part = await researchFiles([code], 'read_file', { path: 'big.js', start_line: 8999, end_line: 9000 }) as string;
  assert.match(part, /const line8999 = [^\n]*\nconst line9000 = /);
  assert.match(await researchFiles([code], 'search_files', { query: 'const line8000 ' }) as string, /big\.js:8000:/);
  assert.match(await researchFiles([code], 'search_files', { path: 'big.js', query: 'const line8000 ' }) as string, /big\.js:8000:/);
  assert.equal(await researchFiles([code, notes], 'read_file', { path: join(notes, 'lesson.md') }), '# Lesson');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  await writeFile(join(notes, 'screenshot.png'), png);
  assert.deepEqual(await researchFiles([code, notes], 'read_file', { path: join(notes, 'screenshot.png') }), { type: 'image', data: png.toString('base64'), mimeType: 'image/png' });
  const list = await researchFiles([code, notes, join(dir, 'missing-attachments')], 'list_files', {});
  assert.doesNotMatch(list as string, /\.env|credentials|secrets|linked/);
  assert.match(await researchFiles([code, notes], 'search_files', { query: '42' }) as string, /answer.ts:1/);
  for (const path of ['.env', 'credentials.json', 'secrets.json', join(store, 'secrets.json'), '../outside', 'linked']) await assert.rejects(researchFiles([code, notes], 'read_file', { path }));
  await assert.rejects(researchFiles([code], 'write_file', { path: 'answer.ts' }));
});

test('coding retries use reported models within each ceiling', () => {
  const settings = { model_rules: { execute: { agent: 'claude', model: 'haiku', effort: 'low' } },
    escalation: { ceiling: { claude: 'opus', codex: 'gpt-6-luna' } } } as Settings;
  const models = (ids: string[]) => ids.map(id => ({ id, name: id, about: '' }));
  const catalog = { claude: models(['haiku', 'opus', 'fable']), codex: models(['gpt-6.1-sol']) };
  assert.deepEqual(escalationLadder(settings, {} as Project, 'medium', catalog).map(r => [r.model, r.effort]),
    [['haiku', 'low'], ['haiku', 'medium'], ['haiku', 'high'], ['opus', 'high']]);
  const project = { model_rules_by_category: { ui: { execute: { agent: 'claude', model: 'opus', effort: 'auto' } } } } as Project;
  const task = { category: 'ui', size: 'small', title: 'Adjust button spacing' } as Task;
  assert.deepEqual(escalationLadder(settings, project, task.size, catalog, task)[0], { agent: 'claude', model: 'opus', effort: 'low' });
});

test('Codex retries raise effort before choosing the newest allowed stronger tier', () => {
  const ids = ['gpt-6.2-astra', 'gpt-6-astra', 'gpt-6.2-sol', 'gpt-6.1-sol'];
  const catalog = { codex: ids.map(id => ({ id, name: id, about: '' })), claude: [] };
  for (const [base, ceiling, next] of [
    ['gpt-6.1-sol', '', 'gpt-6.2-astra'],
    ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.2-astra'],
    ['gpt-6.2-sol', 'gpt-6-astra', 'gpt-6-astra'],
  ]) {
    const settings = { model_rules: { execute: { agent: 'codex', model: base, effort: 'medium' } },
      escalation: { ceiling: { codex: ceiling } } } as Settings;
    assert.deepEqual(escalationLadder(settings, {} as Project, 'medium', catalog).map(r => [r.model, r.effort]),
      [[base, 'medium'], [base, 'high'], [next, 'high']]);
  }
});

test('a reported coding model outside the known tiers can raise effort under the default limit', () => {
  const base = { agent: 'codex', model: 'custom-sol', effort: 'medium' } as const;
  const settings = { model_rules: { execute: base } } as Settings;
  const catalog = { codex: [{ id: base.model, name: base.model, about: '' }], claude: [] };
  assert.deepEqual(escalationLadder(settings, {} as Project, 'medium', catalog), [base, { ...base, effort: 'high' }]);
  settings.escalation = { ceiling: { codex: 'gpt-6-astra' } };
  assert.deepEqual(escalationLadder(settings, {} as Project, 'medium', catalog), []);
});

test('reference folders reach every run read-only with the SQLite query tool', async t => {
  const { mkdir, mkdtemp, realpath, symlink, rm, writeFile, lstat } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { runAgent } = await import('../src/worker/runner.ts');
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'foreman-reference-runner-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const repo = join(dir, 'owner'), worktree = join(dir, 'copy'), target = join(repo, 'assets'), link = join(worktree, 'assets');
  const gitDir = join(repo, '.git'), file = join(target, 'bird.db'), fileLink = join(link, 'bird.db');
  const cli = join(dir, 'cli.mjs'), transcript = join(dir, 'transcript'), marker = join(dir, 'started');
  await mkdir(target, { recursive: true });
  await mkdir(gitDir);
  await mkdir(worktree);
  await writeFile(file, 'reference');
  await symlink(target, link);
  const project: Project = { id: 'trial', name: 'Trial', repo, subdir: '', setup: '', checks: [], agent: 'codex', rules: '', reference: ['assets'] };
  await writeFile(cli, `
    import { appendFile } from 'node:fs/promises';
    const [mode, ...args] = process.argv.slice(2);
    await appendFile(${JSON.stringify(marker)}, 'started\\n');
    if (mode === 'write') await appendFile(${JSON.stringify(fileLink)}, 'x');
    let prompt = '';
    for await (const chunk of process.stdin) prompt += chunk;
    const data = JSON.stringify({ args, prompt });
    console.log(JSON.stringify(args.includes('-p') ? { type: 'result', result: data } : { type: 'item.completed', item: { type: 'agent_message', text: data } }));
  `);
  const run = (agent: 'claude' | 'codex', readonly: boolean, mode = 'read') => runAgent({
    agent, readonly, project, model: '', gitDir, worktree, cwd: worktree, prompt: '', transcript, onEvent() {},
    executable: { command: process.execPath, args: [cli, mode] }, signal: AbortSignal.timeout(5000),
  });
  for (const readonly of [true, false]) {
    const claude = await run('claude', readonly);
    assert.equal(claude.exit, 0);
    const { args, prompt } = JSON.parse(claude.parser.final);
    assert.match(prompt, /read-only|Read-only/);
    assert.ok(prompt.includes(target));
    assert.ok(!args.includes('--safe-mode'));
    assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk');
    if (readonly) assert.doesNotMatch(args[args.indexOf('--tools') + 1], /Edit|Write|Bash/);
    assert.match(args[args.indexOf('--allowedTools') + 1], /mcp__foreman_sqlite__query/);
    assert.ok(JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers.foreman_sqlite);
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
    assert.equal(settings.disableAllHooks, true);
    assert.ok(settings.permissions.additionalDirectories.includes(target));
    assert.deepEqual(settings.sandbox.filesystem.allowWrite, [gitDir]);
    for (const path of [target, link]) {
      assert.ok(settings.sandbox.filesystem.denyWrite.includes(path));
      for (const tool of ['Edit', 'Write']) {
        assert.ok(settings.permissions.deny.includes(`${tool}(/${path})`));
        assert.ok(settings.permissions.deny.includes(`${tool}(/${path}/**)`));
        assert.ok(!settings.permissions.allow?.some((rule: string) => rule.startsWith(tool)));
      }
    }

    const codex = await run('codex', readonly);
    assert.equal(codex.exit, 0);
    const config: string[] = JSON.parse(codex.parser.final).args;
    assert.equal(config.filter(arg => arg.startsWith('mcp_servers.foreman_sqlite.')).length, 3);
    if (readonly) assert.ok(config.find(arg => arg.startsWith('mcp_servers.research_files.args='))?.includes(target));
    else {
      assert.ok(config.includes('--strict-config'));
      assert.ok(config.includes('permissions.foreman.extends=":workspace"'));
      const filesystem = config.find(arg => arg.startsWith('permissions.foreman.filesystem='))!;
      for (const path of [target, link]) assert.ok(filesystem.includes(JSON.stringify(path) + '="read"'));
      for (const path of [target, repo, dir]) assert.ok(!filesystem.includes(JSON.stringify(path) + '="write"'));
    }
  }
  const result = await run('codex', false, 'write');
  assert.equal(result.exit, 1);
  assert.match(result.parser.error, /changed assets\/bird\.db/);
  const before = (await lstat(marker)).size;
  await symlink(dir, join(target, 'outside'));
  await assert.rejects(run('claude', true), /assets\/outside is a link/);
  assert.equal((await lstat(marker)).size, before);
});

test('a missing saved Codex thread retries with the full prompt in a new session', async t => {
  const { writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { fixture } = await import('./context-fixture.ts');
  const { runAgent } = await import('../src/worker/runner.ts');
  const { repo: cwd } = await fixture(t);
  const cli = join(cwd, 'codex-missing.mjs');
  const oldThread = '11111111-2222-3333-4444-555555555555';
  const newThread = '11111111-2222-3333-4444-555555555556';
  await writeFile(cli, `
    import { readFileSync } from 'node:fs';
    const prompt = readFileSync(0, 'utf8');
    if (process.argv.includes('resume')) {
      console.error(prompt === 'short fix' ? 'invalid thread-store request: no rollout found for thread id ${oldThread}' : 'Unexpected resume prompt');
      process.exit(1);
    }
    console.log(JSON.stringify({ type: 'thread.started', thread_id: '${newThread}' }));
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: prompt } }));
  `);
  const result = await runAgent({
    agent: 'codex', model: '', readonly: false, codexResumable: true, sessionId: oldThread,
    prompt: 'short fix', historyPrompt: 'full fix', cwd, transcript: join(cwd, 'codex-fix.jsonl'),
    executable: { command: process.execPath, args: [cli] }, signal: AbortSignal.timeout(5000), onEvent() {},
  });
  assert.equal(result.exit, 0);
  assert.equal(result.parser.sessionId, newThread);
  assert.equal(result.parser.final, 'full fix');
});
