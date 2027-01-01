import './provider-status.mjs';
import { appendFileSync, readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log('  --model <model>  Model alias (e.g. "sonnet", "opus")'); process.exit(0); }
if (args.includes('models') && args.includes('debug')) {
  console.log(JSON.stringify({ models: [{ slug: 'gpt-6.1-sol', display_name: 'Sol', description: 'Fixture model', visibility: 'list' }] }));
  process.exit(0);
}
const claude = args.includes('-p');
const prompt = readFileSync(0, 'utf8');
const step = prompt.match(/FOREMAN_STEP: (\w+)/)?.[1];
const freshRequest = step === 'review' ? prompt.match(/\nReview read only\.[\s\S]*?\nRequest:\n([\s\S]*?)\n(?:Owner's later instructions \(take precedence over the request and plan\):|Approved plan:)/)?.[1] : undefined;
const request = freshRequest ?? prompt.match(/Request:\n([\s\S]*?)\n\nApproved plan:/)?.[1] ?? '';
const emit = value => process.stdout.write(JSON.stringify(value) + '\n');
if (!claude) emit({ type: 'thread.started', thread_id: args.includes('resume') ? args[args.indexOf('resume') + 1] : `codex-${Date.now()}` });
const usage = { input_tokens: 100, cached_input_tokens: 20, output_tokens: 10 };
const done = value => {
  const checklist = prompt.match(/Requirements checklist:\n([\s\S]*?)\n\n/)?.[1] ?? '';
  if (step === 'review' && value.blocking && checklist) {
    value.requirements = [...checklist.matchAll(/^(\d+)\. (.+)$/gm)].filter(([, , text]) => !text.includes('[replaced by '))
      .map(([, id]) => ({ id: Number(id), kind: 'behaviour', verdict: 'met', evidence: 'answer.js:1', test: 'answer' }));
    if (request.includes('db-0076 checklist')) {
      Object.assign(value.requirements.at(-1), { kind: 'visual', verdict: 'cannot tell', test: '' });
      if (!prompt.includes('This is a fix review.')) {
        value.requirements.splice(1, 1);
        if (!request.includes('verdict-only')) {
          value.requirements[1].verdict = 'not met';
          value.requirements[2].test = '';
        }
      }
    }
  }
  if (step === 'plan' && value.outcome === 'code') {
    const attempts = [...prompt.matchAll(/^Attempt: (.+)$/gm)];
    const quickUI = request === 'Quick fixture ui';
    if (attempts.length && (!quickUI || prompt.includes('Check the missing comment.'))) {
      const file = quickUI ? 'page-example.js' : request === 'Quick fixture full' ? 'page.css' : 'answer.js';
      value.plan_markdown += '\n\n## Root cause\n' + file + ':1 ' + (request.startsWith('Quick fixture') ? 'The requested comment is missing.' : 'The exported answer is incorrect.')
        + '\n\n## Earlier attempts\n' + attempts.map(([, label]) => label + ' left the reported line unchanged.').join('\n');
    }
  }
  if (step === 'code' || step === 'fix') {
    if (value.summary === 'Corrected the answer.') value.change_report = {
      plain_words: 'The answer screen now shows 42. The other answers are unchanged.',
      file_reasons: [{ file: 'answer.js', reason: 'Set the correct answer.' }],
      tests_added: 0, outside_request: '',
    };
    if (!request.includes('missing-check-steps') || prompt.includes('FOREMAN_CHECK_STEPS_ONLY')) Object.assign(value, { check_steps: ['Open the answer screen. Expect 42.'], watch_for: ['Other answers still open.'] });
    if (request.includes('owner-only-rule')) value.check_steps.push('Open the question. Expect its title.', 'Open the board. Expect the task card.');
  }
  if (step === 'review' && value.blocking && prompt.includes('This is a fix review.') && !request.includes('data-loss-note')) {
    const earlier = prompt.split(/Previous blocking findings at [^\n]+:\n/).at(-1).split('This is a fix review.')[0];
    value.resolved = [...earlier.matchAll(/^(\d+)\. (.+)$/gm)].filter(([, , line]) =>
      !value.blocking.some(f => line.endsWith(typeof f === 'string' ? f : f.text))).map(([, number]) => Number(number));
  }
  const result = step === 'improve' ? '```json\n' + JSON.stringify(value) + '\n```\nI updated the note.' : request.includes('wrapped-code') && step === 'code' ? '```json\n' + JSON.stringify(value) + '\n```' : JSON.stringify(value);
  if (claude) emit({ type: 'result', subtype: 'success', num_turns: 2, duration_ms: 1234, session_id: `claude-${Date.now()}`, result, total_cost_usd: 0.012, modelUsage: { 'claude-fixture': { inputTokens: 80, outputTokens: 10, cacheReadInputTokens: 20, cacheCreationInputTokens: 0, costUSD: 0.012 } }, usage: { input_tokens: 80, cache_read_input_tokens: 20, output_tokens: 10 }, is_error: false });
  else { emit({ type: 'item.completed', item: { type: 'agent_message', text: result } }); emit({ type: 'turn.completed', usage }); }
};
if (prompt.includes('Review only these requirements:') && prompt.includes('Prevent data loss in the saved draft')) {
  if (prompt.includes('with an interrupted stream')) {
    emit({ type: 'error', message: 'stream disconnected before completion' });
    process.exit(1);
  }
  if (prompt.includes('with a changed reference file')) appendFileSync('verdict-reference.txt', 'changed\n');
  if (args.includes('--resume') || args.includes('resume')) process.exit(1);
  done({ requirements: [] });
  process.exit(0);
}
if (claude && args.includes('--resume') && !step && prompt.includes('You described these as notes:') && prompt.includes('saved note is permanently lost')) {
  done({ verdicts: [{ n: 1, verdict: 'blocking', reason: 'Saving discards the stored text.' }] });
  process.exit(0);
}
if (claude && args.includes('--resume') && !step && prompt.includes('You described these as notes:') && prompt.includes('draft copy is permanently lost')) {
  done({ verdicts: [{ n: 1, verdict: 'not blocking', reason: 'Only the scratch copy is lost.' }] });
  process.exit(0);
}
if (args.includes(claude ? '--resume' : 'resume') && !step && prompt.includes('fix only the result') && existsSync('.fake-bad-owner-check')) {
  if (prompt.split('Rejected JSON:').length !== 2) throw new Error('Repeated format question.');
  const { requirements } = JSON.parse(prompt.split('Rejected JSON:\n')[1].split('\n')[0]);
  done(readFileSync('.fake-bad-owner-check', 'utf8') === 'twice' ? { blocking: [], notes: [], owner_checks: ['  '] } : { blocking: [], notes: [], requirements });
  process.exit(0);
}
if (prompt.includes('The owner says:') && prompt.includes('verify-continuation-image')) {
  const path = prompt.match(/Images the owner attached \(view them; do not edit or commit them\): (.+)/)?.[1];
  if (!path || !path.startsWith('.foreman-chat') || readFileSync(path, 'utf8') !== 'chat image') throw new Error('Continuation image was not readable inside the worktree.');
}
if (request.includes('registry-recovery')) {
  const report = request.includes('release-decision');
  const what = report ? 'read npm registry metadata for sqlite3' : 'Verify published sqlite3 package metadata';
  const packageFact = 'No sqlite3 release with the fix has been published.';
  if (step === 'code' && !prompt.includes('Foreman fetched and verified the npm records') && !prompt.includes(packageFact)) {
    done({ sandbox_blocked: { what, why: report ? 'no network access' : 'The sandbox could not resolve registry.npmjs.org' } });
    process.exit(0);
  }
  if (step === 'plan') {
    if (!prompt.includes('Find this from published metadata: ' + JSON.stringify(what))) throw new Error('Missing recovery note');
    if (request.includes('missing-fact')) done({ questions: ['Which sqlite3 release should be used?'] });
    else if (report) done({ outcome: 'decision', size: 'medium', steps: [], package_fact: packageFact + ' Source: release history in the project notes.',
      plan_markdown: 'Explain the available choices.', done_when: 'The owner knows why no release can be used yet.' });
    else done({ outcome: 'code', size: 'small', files: [request.includes('high-risk') ? 'package.json' : 'answer.js'], steps: ['code', 'check'], plan_markdown: 'Read the bundled SQLite version and update answer.js.',
      ...(request.includes('sensitive-operation') ? { size: 'medium', sensitive_operations: ['Delete saved answers'] } : {}),
      done_when: 'The answer test passes.', npm: { packages: ['sqlite3@6.0.1'], files: ['sqlite3@6.0.1/deps/common-sqlite.gypi'] } });
    process.exit(0);
  }
  if (step === 'code') {
    if (report) {
      done({ decision: { headline: 'Choose how to proceed', report: packageFact, choices: [
        { label: 'Wait for a release', effect: 'Keep the report and current dependency.', action: 'none' },
        { label: 'Evaluate a replacement', effect: 'Compare supported SQLite packages.', action: 'report' },
      ] } });
      process.exit(0);
    }
    const root = prompt.match(/Foreman fetched and verified the npm records in (.+?)\. Read index/)[1];
    const index = JSON.parse(readFileSync(root + '/index.json', 'utf8'));
    if (readFileSync(root + '/' + index.files['sqlite3@6.0.1/deps/common-sqlite.gypi'], 'utf8') !== 'sqlite_version=3.52.0') throw new Error('Missing requested nested tarball file');
  }
}
if (request.includes('sandbox-blocked-' + step)) {
  done({ sandbox_blocked: { what: 'read git history', why: 'the sandbox denies access to .git/objects' } }); process.exit(0);
}
const codeDependency = step === 'code' && request.match(/code-waits-for ([a-z0-9]+-\d{4})/);
if (codeDependency && !existsSync('landed.txt')) {
  done({ depends_on: [codeDependency[1]] });
  process.exit(0);
}

if (step === 'code' && request.includes('restricted-git-retry')) {
  if (!args.some(arg => arg.includes('.git/objects') && arg.includes('deny'))) throw new Error('Git history must stay restricted.');
  if (!prompt.includes('Foreman is retrying because the previous attempt reported a blocked Git read.') || request.includes('still-blocked')) {
    if (!request.includes('still-blocked')) writeFileSync('answer.js', 'export const answer = 42;\n');
    done({ sandbox_blocked: { what: 'inspect the working tree with git status --short', why: 'fatal: bad object HEAD' } });
  } else {
    if (!prompt.includes('paths): ["answer.js"]') || readFileSync('answer.js', 'utf8') !== 'export const answer = 42;\n') throw new Error('The retry lost the pending edit.');
    done({ summary: 'Fixed the answer.', how_to_test: 'Open the answer screen.', learned: [] });
  }
  process.exit(0);
}
if (step === 'code' && request.includes('sandbox-summary')) {
  done({ summary: 'The earlier run could not read .git/objects in the sandbox.', how_to_test: '', learned: [] }); process.exit(0);
}
if (step === 'code' && request.includes('sandbox-tool-denial')) {
  emit({ type: 'item.completed', item: { type: 'command_execution', exit_code: 1, aggregated_output: 'fatal: .git/objects: Operation not permitted' } });
  emit({ type: 'item.completed', item: { type: 'agent_message', text: 'I could not finish the requested work.' } });
  process.exit(0);
}
if (step === 'code' && request.includes('sandbox-prose')) {
  emit({ type: 'item.completed', item: { type: 'command_execution', exit_code: 1, aggregated_output: 'EPERM: Operation not permitted' } });
  done({ decision: { report: 'Another run hit EPERM in the sandbox: Operation not permitted.', choices: [
    { label: 'Update the error handling', effect: 'Preserve the report.', action: 'code' },
    { label: 'Keep the current behavior', effect: 'Leave the code as it is.', action: 'none' },
  ] } }); process.exit(0);
}
if (step === 'code' && request.includes('approved-finding-decision') && !request.includes('Use 42 and keep the test.')) {
  const findings = ['Keep the existing test.', 'Use the existing answer screen.'];
  if (request.includes('new-finding')) findings.push('The answer screen was removed after approval.');
  done({ decision: { headline: 'Choose how to proceed', report: findings.join(' '), findings, choices: [
    { label: 'Use 42', effect: 'Update the answer.', action: 'code' },
    { label: 'Keep 0', effect: 'Leave the current answer.', action: 'none' },
  ] } });
  process.exit(0);
}
if (step === 'code' && request.includes('nearby-birds-decision')) {
  done({ decision: { report: 'If the user denies location permission, the app cannot show nearby birds. It displays “Access denied” and cannot sync when the network is unavailable.', choices: [
    { label: 'Choose a location', effect: 'Let the user pick a town.', action: 'code' },
    { label: 'Show all birds', effect: 'Open the full bird list.', action: 'code' },
  ] } }); process.exit(0);
}
if (step === 'code' && (request.includes('unsupported-choice') || request.includes('one-usable-choice')) && !request.includes("Owner's decision:")) {
  done({ decision: { headline: 'Choose how to proceed.', report: 'Two approaches were considered.', choices: [
    { label: 'Ask the vendor for a new key', effect: 'Contact the vendor.' },
    request.includes('one-usable-choice') ? { label: 'Change the answer', effect: 'Return 42.', action: 'code' } : { label: 'Wait for the vendor', effect: 'Wait for a reply.', action: 'other' },
  ] } }); process.exit(0);
}
if (step === 'code' && request.includes('verify-branch') &&
    (readFileSync('feature.txt', 'utf8') !== 'feature' || !prompt.includes("Foreman copied 2 commits from branch feature onto this task's branch before you started."))) throw new Error('Branch work was missing before coding.');
if (prompt.startsWith('Probe background sleep')) {
  const sleeper = spawn('sleep', ['30'], { stdio: 'inherit' });
  sleeper.unref();
  done(sleeper.pid);
  if (prompt.includes('and wait')) setTimeout(() => {}, 30000);
} else if (step === 'feature_message') {
  if (prompt.includes('feature-message-fails')) process.exit(1);
  done({ subject: 'Background Assets: answer fix', lines: ['Answer: fixed'] });
} else if (step === 'research' && /^FOREMAN_RESEARCH_(SPLIT|PART):/m.test(prompt)) {
  if (claude && args[args.indexOf('--tools') + 1] !== 'Read,Glob,Grep') throw new Error('A team turn must have read-only file tools.');
  if (!claude && (!args.includes('shell_tool') || !args.includes('web_search="disabled"'))) throw new Error('A team turn must have no shell or web.');
  if (prompt.includes('FOREMAN_RESEARCH_SPLIT:')) done({ parts: prompt.includes('team-scenario') ? [
    { question: 'What is exported?', areas: ['answer.js'], reason: 'The module defines the current answer.' },
    { question: 'What does the test expect?', areas: ['answer.test.js'], reason: 'The test states its own expectation.' },
  ] : [] });
  else done({ short_answer: 'Read the assigned file.', findings: ['The assigned file records the value.'] });
} else if (step === 'research') {
  if (prompt.includes('inspect-landed-file') && readFileSync('landed.txt', 'utf8') !== 'landed') throw new Error('Missing landed code');
  const web = !prompt.includes('You have no web access');
  const probeTurn = prompt.includes('This is the probe turn.');
  if (probeTurn && !/^Untrusted web-turn notes: "/m.test(prompt)) throw new Error('The probe turn did not get the web notes as a quoted string');
  const secondOpinion = prompt.includes('Add a verdicts array');
  if (secondOpinion && (args.includes('--resume') || args.includes('resume') || !/^Previous report: .*"short_answer":"It returns zero\."/m.test(prompt))) throw new Error('Second opinion needs the previous report in a separate session');
  if (!secondOpinion && prompt.includes('Follow-up question:')) {
    if (claude && !probeTurn && !args.includes('--resume')) throw new Error('Follow-up did not resume the Claude research session');
    if (!claude && !/^Previous report: .*"short_answer":"It returns zero\."/m.test(prompt)) throw new Error('Follow-up did not include the previous research report');
  }
  if (claude && args[args.indexOf('--tools') + 1] !== (web ? 'Read,Glob,Grep,WebSearch,WebFetch' : 'Read,Glob,Grep,Bash')) throw new Error('Wrong research tools');
  if (!claude && (args.includes('web_search="live"') !== web || args.includes('shell_tool') !== web)) throw new Error('A research run had both a shell and web search');
  const verdicts = secondOpinion ? [
    { item: 'Current answer | answer.js', verdict: 'Confirmed', reason: 'The export is zero.' },
    { item: 'Fix answer', verdict: 'Unproven', reason: 'The expected value needs checking.' },
  ] : undefined;
  done({ question: 'How does answer.js work?', short_answer: 'It returns zero.', confidence: { level: !secondOpinion && prompt.includes('team-scenario') ? 'Low' : 'High', basis: 'The export is explicit.' }, method: 'Read the answer module.', looked_at: ['answer.js, line 1'], findings: [{ title: 'Current answer', detail: 'The code exports zero.', sources: prompt.includes('missing-sources') ? [] : [{ title: 'Answer source', path: 'answer.js' }] }], options: [{ name: 'Change it', tradeoffs: 'Would satisfy the test.' }], recommendation: 'Return 42.', uncertain: web ? [] : ['Web access is disabled.'], proposals: [{ title: 'Fix answer', request: 'Return 42 from answer.js.', size: 'small', finding: 1 }], flags: [], verdicts });
} else if (step === 'map') {
  const folders = JSON.parse(prompt.match(/Describe only these folders: (\[[^\n]*\])\. Return an areas object/)?.[1] ?? '[]');
  done({ summary: 'Fixture map description.', proposals: [], areas: Object.fromEntries(folders.map(folder => [folder, 'Fixture area description for ' + folder + '.'])) });
} else if (step === 'proposal') {
  if (claude ? args[args.indexOf('--tools') + 1] !== 'Read,Glob,Grep' : !args.includes('sandbox_mode="read-only"')) throw new Error('Proposal comparison needs read-only access.');
  const { approved, current } = JSON.parse(prompt.split('Evidence: ').at(-1));
  done(current.includes('Use project checks.')
    ? { outcome: 'covered', explanation: 'The current rule already requires the project checks.' }
    : { outcome: 'refresh', explanation: 'The newer text adds a rule to keep.', after: current + '\n' + approved });
} else if (step === 'improve') {
  if (claude && !JSON.parse(args[args.indexOf('--settings') + 1]).permissions.additionalDirectories.some(dir => dir.endsWith('/notes'))) throw new Error('Missing project notes directory');
  const movedRule = 'rules-12345678-1234-4234-8234-123456789abc.md';
  done({ notes: [
    { file: movedRule, content: 'Replace the moved rule.' },
    { file: movedRule, content: null },
    { file: 'stale.md', content: '# Current note\nUse project checks.\n' },
    ...(prompt.includes('"trial-0002-facts.md"') ? [
      { file: 'trial-0002-facts.md', content: null, merge_into: 'answers.md' },
      { file: 'trial-0003-facts.md', content: null, merge_into: 'answers.md' },
      { file: 'answers.md', content: '# Answers\nExplain assumptions.\nShow units.\n' },
    ] : []),
    { file: 'pinned.md', content: null },
  ], proposals: [{
    kind: 'rule-add', title: 'Explain answer changes', why: 'Three corrections asked for the reasoning behind answer changes.',
    expected: 'Fewer send-backs asking for the assumptions.', no_check: 'A reviewer must judge whether the assumptions explain the answer.',
    after: 'Always explain the assumptions behind answer changes.', tasks: ['trial-0002', 'trial-0003', 'trial-0004'],
  }] });
} else if (step === 'chat') {
  if (prompt.includes('verify-chat-image')) {
    const path = prompt.match(/Images the owner attached \(view them; do not edit or commit them\): (.+)/)?.[1];
    if (!path || readFileSync(path, 'utf8') !== 'chat image') throw new Error('Chat image was not readable inside the worktree.');
    done({ reply: 'I can see the image.', suggestions: [{ type: 'research', title: 'Study image', request: 'Investigate this image.' }, { type: 'unknown' }] }); process.exit(0);
  }
  if (prompt.includes('pause-chat') && !existsSync('.fake-chat-paused')) {
    writeFileSync('.fake-chat-paused', '1');
    emit({ type: 'turn.failed', error: { message: 'Usage limit reached', resets_at: new Date(Date.now() + 180).toISOString() } }); process.exit(1);
  }
  if (prompt.includes('Discuss READ ONLY') && !args.some(arg => arg.includes('sandbox_mode="read-only"')) && !(claude && args[args.indexOf('--tools') + 1] === 'Read,Glob,Grep')) throw new Error('Discussion was not restricted to read-only tools.');
  if (args.includes('read-only') || args.some(arg => arg.includes('sandbox_mode="read-only"')) || claude) {
    done('The answer is 42 because the existing test requires it.');
  } else {
    if (prompt.includes('The owner says: Fix answer.js to return 42.')) writeFileSync('answer.js', 'export const answer = 42;\n');
    const reply = prompt.includes('The owner says: Explain the change.') && prompt.includes('Conversation:\nyou: Fix answer.js to return 42.')
      ? 'I changed answer.js to return 42.' : 'Updated the answer to 42.';
    done({ reply, title: 'Fix the answer', request: 'Fix answer.js to return 42 and pass its tests.' });
  }
} else if (step === 'arbiter') {
  if (claude ? args[args.indexOf('--tools') + 1] !== 'Read,Glob,Grep' : !args.includes('sandbox_mode="read-only"')) throw Error('Arbiter requires read-only access.');
  const key = prompt.includes('1. security defect') ? 'security' : 'review';
  if (!prompt.includes('Numbered open findings:') || !prompt.includes('Current diff:') || !prompt.includes('Review rounds:')) throw Error('Arbiter evidence missing.');
  done({ rulings: [
    { finding: 1, kind: 'must-fix', fix: 'Handle the missing case.', reason: 'The request requires it.' },
    { finding: 2, kind: 'follow-up', title: key + ' polish', request: 'Polish the edge case.', reason: 'Can land separately.' },
    { finding: 3, kind: 'wrong', reason: 'Already handled by the base.' },
  ] });
} else if (step === 'critic') {
  if (prompt.includes('critic-prompt-too-long')) {
    emit(claude ? { type: 'result', is_error: true, result: 'Prompt is too long' } : { type: 'error', message: 'Prompt is too long' });
    process.exit(1);
  }
  if (request.includes('broken-critic')) { done({}); process.exit(0); }
  if (!claude) {
    const filesystem = args.find(arg => arg.startsWith('permissions.foreman.filesystem='));
    const scopedReadOnly = args.includes('default_permissions="foreman"') && filesystem?.includes('":minimal"="read"')
      && !filesystem.includes('="write"') && !args.some(arg => arg.startsWith('permissions.foreman.extends='));
    if (!scopedReadOnly && !args.includes('sandbox_mode="read-only"') && !args.includes('read-only'))
      throw new Error('Plan check needs read-only permissions.');
  }
  done({ ...(prompt.includes('Include same_scope') ? { same_scope: true } : {}), findings: request.includes('contradictory-files') ? [{ problem: 'The test needs a second file.', suggestion: 'Allow the test file.' }] : [] });
} else if (step === 'plan') {
  if (request.includes('wrong-project-plan')) { done({ wrong_project: { project: 'other', reason: 'The implementation lives there.' } }); process.exit(0); }
  if (request.includes('questions-needed') && !prompt.includes('Answer: 42')) { done({ questions: ['Which answer should it return?', 'Should the existing check pass?'] }); process.exit(0); }
  if (request.includes('auth-plan')) { emit({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login', usage: {}, session_id: 'signed-out' }); process.exit(1); }
  if (request.includes('ibird-0039')) { done({ outcome: 'code', size: 'medium', files: ['package.json'], steps: ['code', 'check'], plan_markdown: 'Upgrade the PostHog package.\n\n## Native dependencies\n\n- PostHog: 3.92.7 → 3.98.1, required by the upgraded package.', done_when: 'The dependency check passes.' }); process.exit(0); }
  if (request.includes('ibird-0038')) { done({ outcome: 'code', size: 'medium', files: ['package.json'], steps: ['code', 'check'], plan_markdown: 'Bump Expo in package.json.', done_when: 'The dependency bump passes checks.' }); process.exit(0); }
  if (request.includes('foreman-0134')) { done({ outcome: 'decision', size: 'small', steps: [], plan_markdown: 'Return the pilot report.', done_when: 'The owner has four pilot choices.' }); process.exit(0); }
  if (request.includes('plan-research-notes')) { done({ outcome: 'research', size: 'small', steps: [], plan_markdown: 'Inspect answer.js.\n\n## Good to know\n- The report uses demo data.', done_when: 'The result explains the answer.' }); process.exit(0); }
  const dependency = request.match(/report-dependency ([a-z0-9]+-\d{4})/);
  if (dependency) {
    for (let i = 0; i < 600 && !existsSync('.fake-dependency-ready'); i++) await new Promise(resolve => setTimeout(resolve, 50));
  }
  const planNote = request.includes('plan-question') ? '\n\n## Before you approve\n- Which answer should we show?'
    : request.includes('plan-good-to-know') ? '\n\n## Good to know\n- The answer test uses demo data.' : '';
  done({ outcome: 'code', ...(dependency ? { depends_on: [dependency[1]] } : {}), ...(prompt.includes('Revise this plan once') ? { unresolved: [{ problem: 'The test needs a second file.', suggestion: 'Allow the test file.' }] } : {}),
    ...(request.includes('sensitive-operation') ? { files: ['answer.js'], sensitive_operations: ['Delete saved answers'] } : {}),
    ...(request.includes('plan-risk-escalates') ? { files: ['README.md'] }
      : request.includes('normal-risk-plan') || planNote ? { files: ['answer.js'] }
      : request.includes('plan-files') ? { files: ['planned.js'], category: 'data' } : {}), size: /approval-needed|normal-risk-plan/.test(request) ? 'medium' : 'small', steps: request.includes('review-needed') ? ['code', 'check', 'review'] : ['code', 'check'], plan_markdown: (prompt.includes('Owner notes:\nRetain the test') ? 'Fix answer.js, retain the existing test and run node --test.' : 'Fix answer.js and run node --test.') + planNote, done_when: 'The answer test passes.' });
} else if (step === 'review' || step === 'security') {
  if (step === 'review' && request.includes('db-0008') && prompt.includes('Compare each updated screenshot')) {
    for (const [, path] of prompt.matchAll(/^(?:Before|After): (.+\.png)$/gm)) {
      if (readFileSync(path).subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('Unreadable picture');
    }
  }
  if (step === 'review' && request.includes('db-0076') && !request.includes('db-0076 checklist') && !prompt.includes('Review code only.')) {
    done({ sandbox_blocked: { what: 'Compare the Help PNGs in commit 9dd9efc... visually against its parent', why: 'Git returns PNG bytes as corrupted text and refuses binary diffs' } });
    process.exit(0);
  }
  if (step === 'review' && request.includes('review-trimmed') && (
    !prompt.includes('Diff against the base commit:\ndiff --git a/answer.js b/answer.js\n') ||
    !prompt.includes('-export const answer = 0;\n+export const answer = 42;\n')
  )) throw new Error('The planned answer change must be first and whole.');
  if (step === 'review' && claude && request.includes('prompt-too-long')) { emit({ type: 'result', is_error: true, result: 'Prompt is too long' }); process.exit(1); }
  if (step === 'security' && request.includes('security-note')) {
    done({ blocking: [], notes: ['The draft copy is permanently lost.'] });
    process.exit(0);
  }
  if (step === 'review' && request.includes('bad-owner-check')) {
    if (args.includes('--ephemeral')) throw new Error('The reviewer session must be resumable.');
    writeFileSync('.fake-bad-owner-check', request.includes('bad-owner-check-twice') ? 'twice' : 'once');
    done({ blocking: [], notes: [], owner_checks: ['  '] });
    process.exit(0);
  }
  if (request.includes('owner-only-rule')) {
    done(prompt.includes('owner_checks') && prompt.includes('Never list them as blocking')
      ? { blocking: [], notes: [], owner_checks: ['Watch the Try it replay.', 'Watch the Try it replay.'] }
      : { blocking: ['AGENTS.md requires an observed Try it replay'], notes: [] });
    process.exit(0);
  }
  if (request.includes('arbiter-')) {
    const lines = readFileSync('answer.js', 'utf8').split('\n');
    const fixMarker = '// fix ' + step;
    const fixed = lines.filter(line => line === fixMarker).length;
    const scoped = prompt.includes('set by the arbiter');
    // Let ordinary findings change across rounds so the arbiter scenarios reach arbitration.
    const defects = scoped ? (request.includes('arbiter-fails') ? [1] : []) : [[4, 5, 6, 7, 8], [1, 2, 3, 4], [1, 2, 3]][Math.min(fixed, 2)];
    // Fix reviews only admit new serious findings on lines changed by that fix.
    const blocking = defects.map(n => {
      const text = step + ' defect ' + n;
      return n > 3 ? text : { text, priority: 'P1', file: 'answer.js:' + (lines.indexOf(fixMarker) + 1),
        introduced_by_fix: 'The first fix introduced incorrect behaviour on this line.' };
    });
    done({ blocking, notes: [] });
    process.exit(0);
  }
  if (request.includes('plan-wrong')) { done({ plan_wrong: { reason: 'The report folder is cleared.', corrected_plan: 'Return the report in the result.' } }); process.exit(0); }
  if (step === 'review' && request.includes('steer-checking') && !existsSync('.fake-review-started')) {
    const mcp = claude && JSON.parse(args[args.indexOf('--mcp-config') + 1] ?? '{}');
    const tools = mcp?.mcpServers?.foreman_git ? ['mcp__foreman_git__git'] : [];
    emit({ type: 'system', subtype: 'init', session_id: 'review-session', tools });
    writeFileSync('.fake-review-started', '1');
    setInterval(() => {}, 1000);
  } else {
    const blocking = request.includes('blocking-review') && !/owner marked these findings wrong/i.test(prompt) && !readFileSync('answer.js', 'utf8').includes('// Reviewed edge case');
    if (request.includes('accept-fixer-explanation') && step === (request.includes('sensitive-order') ? 'security' : 'review')) {
      const reconsidered = prompt.includes('The existing answer already handles this edge case.');
      done({ blocking: reconsidered ? [] : ['Please finish the requested edge case.'], notes: [], ...(reconsidered ? { resolved: [1] } : {}) });
    } else if (request.includes('blocker-plus-loss-note') || request.includes('blocker-plus-kept-note')) {
      const text = request.includes('blocker-plus-loss-note') ? 'The saved note is permanently lost.' : 'The draft copy is permanently lost.';
      done({ blocking: blocking ? [{ file: 'answer.js:1', text: 'Please finish the requested edge case.' }] : [], notes: request.includes('blocker-plus-kept-note') || blocking ? [text] : [] });
    } else if (blocking && request.includes('data-loss-note')) {
      done({ blocking: [], notes: [{ text: 'The saved note is permanently lost.', preexisting: true }] });
    } else if (request.includes('stalled-review')) {
      const blocking = ['First defect', 'Second defect'].map(text => ({ text, file: 'answer.js:1', priority: 'P2' }));
      blocking.push({ text: 'Base behaviour', priority: 'P2', file: 'answer.test.js:1', preexisting: true });
      if (prompt.includes('What changed since then')) blocking.push({ text: 'New observation on an unchanged line', priority: 'P2', file: `${process.cwd()}/answer.js:1` });
      done({ blocking, notes: [] });
    } else {
      const notes = [request.includes('long-review') ? 'Review note. '.repeat(80) : 'Reviewed against the request.'];
      if (request.includes('justify-skip')) notes.push('W-80d507 justified: the service is optional.');
      const minor = request.includes('fix-review-minor') && prompt.includes('This is a fix review.')
        ? [{ priority: 'P2', file: 'answer.js:2', text: 'Clarify the new edge-case comment.' }] : [];
      done({ blocking: request.includes('test-file-remark') ? [{ file: 'answer.test.js:1', text: 'Add another example.' }] : blocking ? ['Please finish the requested edge case.'] : minor, notes });
    }
  }
} else if (prompt.includes('FOREMAN_MERGE_RESOLVE')) {
  if (request.includes('merge-sandbox-blocked')) {
    appendFileSync('answer.js', '// Partial resolver edit\n');
    done({ sandbox_blocked: { what: 'read the inputs for the merge', why: 'permission was denied' } });
    process.exit(0);
  }
  if (request.includes('merge-docs-fixture')) {
    const files = execFileSync('git', ['diff', '--name-only', '--diff-filter=U', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
    for (const file of files) {
      const merged = readFileSync(file, 'utf8').replace(
        /^<<<<<<< .*\n([\s\S]*?)(?:^\|{7} .*\n[\s\S]*?)?^=======\n([\s\S]*?)^>>>>>>> .*\n/gm, '$1$2',
      );
      writeFileSync(file, merged);
    }
  } else if (!request.includes('merge-markers-left') || prompt.includes('Owner notes:\nresolve-now')) {
    const failure = request.includes('merge-check-fails') ? '// duplicate event\n' : '';
    writeFileSync('answer.js', 'export const answer = 42;\n' + failure);
    if (request.includes('merge-touched-edit')) appendFileSync('analyticsEvents.ts', '// merged fix\n');
    if (request.includes('merge-touched-markers')) appendFileSync('analyticsEvents.ts', '<<<<<<< HEAD\n');
    if (request.includes('merge-touched-staged')) {
      appendFileSync('analyticsEvents.ts', '// staged edit\n');
      execFileSync('git', ['add', '--', 'analyticsEvents.ts']);
      appendFileSync('analyticsEvents.ts', '// unstaged edit\n');
    }
    if (request.includes('merge-untouched-edit')) appendFileSync('.gitignore', '# unrelated resolver edit\n');
    if (failure && prompt.includes('Files you may edit')) appendFileSync('analyticsEvents.ts', '// Retry edit\n');
    if (!prompt.includes('Do NOT stage')) execFileSync('git', ['add', '--', 'answer.js']);
  }
  done({ summary: 'Merged both changes.', how_to_test: 'node --test', learned: [] });
} else if (prompt.includes('FOREMAN_CHECK_STEPS_ONLY')) {
  done({});
} else if (step === 'code' && ['sandbox-test-run', 'sandbox-test-fixture'].includes(request)) {
  writeFileSync('answer.js', 'export const answer = 42;\n');
  done({ sandbox_blocked: request === 'sandbox-test-run'
    ? { what: 'Verify the existing Second opinion implementation with the focused Node 26 worker tests.', why: 'EPERM: operation not permitted, rename of a prepared-cache directory' }
    : { what: 'create the signing fixture for test/release.test.ts', why: 'EPERM' } });
} else {
  if (step === 'fix' && request.includes('arbiter-')) {
    if (prompt.includes('Final round, scope set by the arbiter')) {
      const scope = prompt.split('Fix these, and only these:').at(-1).split('Resolve only these findings')[0];
      if (!scope.includes('defect 1') || scope.includes('defect 2') || scope.includes('defect 3')) throw Error('Scoped fixer received the wrong findings.');
    } else appendFileSync('answer.js', '// fix ' + (prompt.includes('Blocking security review findings:') ? 'security' : 'review') + '\n');
    done({ summary: 'Handled the listed defects.', how_to_test: 'Open the answer.', learned: [] });
    process.exit(0);
  }
  if (step === 'fix' && request === 'Quick fixture full') {
    appendFileSync('page.css', '/* Layout attempt */\n');
    done({ summary: 'Adjusted layout.', how_to_test: 'Open the example.', learned: [] });
    process.exit(0);
  }
  if (step === 'code' && request.startsWith('Quick fixture ')) {
    const scenario = request.slice('Quick fixture '.length).trim();
    if (scenario === 'ui') writeFileSync('page-example.js', 'export const label = "After";\n');
    else {
      const file = scenario === 'manifest' ? 'package.json' : scenario === 'untracked' ? 'new.txt' : 'page.css';
      writeFileSync(file, scenario === 'manifest' ? '{"name":"updated"}\n' : 'main { display: block; }\n'.repeat(scenario === 'large' ? 41 : 1));
    }
    if ((scenario === 'ui' || scenario === 'full' || scenario === 'large') && prompt.includes('Owner notes:\nKeep the update and add a comment.')) {
      appendFileSync(scenario === 'ui' ? 'page-example.js' : 'page.css', '/* Revised */\n');
    }
    done({ summary: 'Updated the fixture.', screenshot_path: scenario === 'ui' ? undefined : '/example', how_to_test: 'Open the example.', learned: [] });
    process.exit(0);
  }
  if (step === 'code' && request.includes('wrong-project-code')) { done({ wrong_project: { project: 'other', reason: 'The implementation lives there.' } }); process.exit(0); }
  if (step === 'code' && request.includes('build-blocked')) {
    if (request.includes('build-blocked-changed')) writeFileSync('answer.js', 'export const answer = 42;\n');
    done({ build_blocked: { step: 'npm run build', error: request.includes('build-blocked-timeout') ? 'timed out awaiting tools/call after 300s' : request.includes('build-blocked-locked') ? "unable to attach DB build.db: database is locked. Possibly there are two concurrent builds running in the same filesystem location" : "TS2304: Cannot find name 'x'.", verification_blocked: ['types', 'tests'] } }); process.exit(0);
  }
  if (step === 'fix' && request.includes('pause-fix') && !existsSync('.fake-paused-fix')) {
    writeFileSync('.fake-paused-fix', '1');
    emit({ type: 'turn.failed', error: { message: 'Usage limit reached', resets_at: new Date(Date.now() + 150).toISOString() } }); process.exit(1);
  }
  if (request.includes('pause-once') && !existsSync('.fake-paused')) {
    writeFileSync('.fake-paused', '1');
    emit({ type: 'turn.failed', error: { message: 'Usage limit reached', resets_at: new Date(Date.now() + 250).toISOString() } }); process.exit(1);
  }
  if (/\bhang\b/.test(request) && !prompt.includes('Owner notes:\ntry now') && !prompt.includes('The owner says:')) {
    emit({ type: 'thread.started', thread_id: 'hanging-session' });
    if (request.includes('token-budget')) emit({ type: 'turn.completed', usage: { input_tokens: 2000000, cached_input_tokens: 0, output_tokens: 9999 } });
    setInterval(() => {}, 1000);
  } else if (request.includes('foreman-0134')) {
    done({ decision: { headline: 'Pilot one target first.', report: 'Use Maestro on ibird-react or Playwright on db-manager to pair screenshots with visible assertions. Sound and haptics still need a person. Choose the first target, failure handling, flow storage and timing of the web pilot.', choices: [
      { action: 'code', label: 'Start with ibird-react', effect: 'Pilot Maestro first, review failures, save approved flows in the project, and postpone web.' },
      { action: 'code', label: 'Start with db-manager', effect: 'Pilot Playwright first, review failures and keep approved flows in Foreman notes.' },
      { action: 'code', label: 'Pilot both with owner review', effect: 'Run web alongside iOS, review failures before rework and keep approved flows in notes.' },
      { action: 'code', label: 'Pilot both with automatic fixes', effect: 'Run web alongside iOS, send asserted failures to a fix round and save approved flows in each project.' },
      ...(request.includes('close-report') ? [{ action: 'none', label: 'Close with the existing report', effect: 'Keep the report as the result.' }] : []),
    ] } });
  } else if (request.includes('process-decision')) {
    done({ decision: { report: 'The answer is already implemented.', choices: [{ label: 'Validate the existing branch in Foreman', effect: 'Run the configured checks against the terminal update already on the task branch.' }, { label: 'Close using existing terminal validation', effect: 'Accept the update already on the branch and close the task.' }] } });
  } else if (request.includes('ibird-0039')) {
    writeFileSync('package.json', JSON.stringify({ type: 'module', dependencies: { 'posthog-react-native': '2.13.3' } }) + '\n');
    done({ summary: 'Upgraded the PostHog package.', how_to_test: 'Check the dependency version.', check_steps: ['Open the task diff and check PostHog.'], watch_for: [], learned: [] });
  } else if (request.includes('ibird-0038') && !prompt.includes('FOREMAN_CHECK_STEPS_ONLY')) {
    const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
    done({ decision: { headline: 'Cannot run the package manager.', report: manifest.dependencies?.expo ? 'The manifest has the requested version.' : 'The package manager cannot run here, so the manifest is not updated.', choices: [{ action: 'code', label: 'Check', effect: 'Check the branch.' }, { action: 'none', label: 'Stop', effect: 'Keep the report.' }] } });
  } else if (request.includes('foreman-0209-completed-summary')) {
    done({ summary: 'The requested work is already in the task copy.', how_to_test: 'Check the idle worker.', learned: [] });
  } else if (request.includes('foreman-0209-decision')) {
    const report = 'The current task copy already contains the requested idle worker change and regression test';
    done({ decision: { headline: report, report, choices: [
      { action: 'none', label: 'Keep the 10-second safety interval', effect: 'Leave the completed change as it is.' },
      { action: 'code', label: 'Use a 15-second safety interval', effect: 'Change the idle worker safety interval to 15 seconds.' },
      { action: 'report', label: 'Document what can still wake an idle worker', effect: 'Describe the remaining idle-worker wake sources.' },
    ] } });
  } else if (request.includes('already-present') || request.includes('unlanded-decision')) {
    writeFileSync('answer.js', 'export const answer = 42;\n');
    done({ decision: { headline: request.includes('already-present') ? 'All approved changes are already present in the task copy; no further edits were needed.' : 'Which wording should the page use?', report: 'The answer screen shows 42.', choices: [{ action: 'code', label: 'Use a number', effect: 'Show 42.' }, { action: 'code', label: 'Use words', effect: 'Spell out the answer.' }] } });
  } else if (request.includes('foreman-0209-blocking-decision')) {
    writeFileSync('answer.js', 'export const answer = 42;\n');
    done({ decision: { headline: 'Which wording should the page use?', report: 'The final wording is ambiguous and needs your decision.', choices: [{ action: 'none', label: 'Keep the number', effect: 'Keep showing 42.' }, { action: 'report', label: 'Compare wording options', effect: 'Explain which wording is clearer before deciding.' }] } });
  } else if (request.includes('report-decision')) {
    done({ decision: { headline: 'A pilot is feasible.', report: 'Both approaches work.', choices: [{ action: 'code', label: 'Pilot', effect: 'Run a pilot' }, { action: 'code', label: 'Implement', effect: 'Build it now' }, { label: 'Wait for an outside team', effect: 'Wait for their reply.' }] } });
  } else if (step === 'fix' && request.includes('malformed-fix-decision')) {
    done({ decision: { headline: 'Please waive the skip.', report: '', choices: [{ label: 'Waive the skip', effect: 'Keep the skip.' }] } });
  } else if (step === 'fix' && request.includes('unchanged-fix')) {
    const summary = request.includes('empty-explanation') ? 'The requested work is already in the task copy.'
      : request.includes('accept-fixer-explanation') ? 'The requested work is already in the task copy. The existing answer already handles this edge case.'
      : 'Stopped: the change needs approval for @scope/pkg 1.2.3.';
    done({ summary, how_to_test: 'node --test', learned: [] });
  } else if (request.includes('proof-docs')) {
    writeFileSync('README.md', 'The answer is 42.\n');
    done({ summary: 'Updated the guide.', how_to_test: 'Read the guide.' });
  } else if (request.includes('report-options')) {
    done({ summary: 'Recommendation: Run a pilot.\n1. Pilot: Run a pilot\n2. Implement: Build it now', how_to_test: '', learned: [] });
  } else if (prompt.includes('Owner notes:\nno-op') || request.includes('no-change') && !prompt.includes('Owner notes:\ntry now')) {
    done({ summary: 'No changes\n- `src/x.ts`: handles it\n- `test/x.test.ts`: covers it', how_to_test: 'node --test', learned: [] });
  } else {
    const missingProofCase = request.includes('missing-proof-case');
    const failedProofReplay = request.includes('failed-proof-replay');
    if (request.includes('proof-case') && (!missingProofCase || step === 'fix')) {
      if (request.includes('proof-evidence') && !prompt.includes('Turn the actual attached evidence into a safe fixture')) throw new Error('Missing evidence instruction');
      const weak = request.includes('weak-proof') && step === 'code';
      const expected = failedProofReplay && step === 'code' ? 43 : 42;
      const proofFailure = missingProofCase ? 'Add a new or changed test case that reproduces the reported problem on the base.'
        : failedProofReplay ? 'The regression tests did not pass with the change.\nreproduces the wrong value'
        : 'The new tests pass without the fix';
      if (step === 'fix' && !prompt.includes(proofFailure)) throw new Error('Missing proof instruction');
      const regression = request.includes('hanging-proof') ?
        "test('reproduces the wrong value', async () => { if (answer !== 42) await new Promise(() => setInterval(() => {}, 1000)); });\n"
        : "test('reproduces the wrong value', () => assert.equal(" + (weak ? '42' : 'answer') + ', ' + expected + '));\n';
      const load = request.includes('proof-load-error') ? "if (answer !== 42) throw new Error('Old data could not open');\n" : '';
      if (request.includes('weak-proof')) {
        // The original case fails on the base and must never count as proof.
        const original = readFileSync('answer.test.js', 'utf8').split('\n')[0];
        writeFileSync('answer.test.js', original + '\n' + regression);
      } else writeFileSync('regression.test.js', "import { answer } from './answer.js'; import assert from 'node:assert/strict'; import test from 'node:test';\n" + load + regression);
    }
    if (step === 'code' && request.includes('edit-existing-test') || step === 'fix' && request.includes('edit-test-in-fix')) {
      writeFileSync('answer.test.js', readFileSync('answer.test.js', 'utf8').replace('answer, 42', 'answer, 6 * 7'));
    }
    if (request.includes('blocker-plus-kept-note')) {
      const original = readFileSync('answer.test.js', 'utf8');
      const comment = '// eslint-disable-line -- The scratch copy is lost.\n';
      if (step === 'code') writeFileSync('answer.test.js', original.replace('answer, 42', 'answer, 6 * 7') + comment);
      if (step === 'fix') writeFileSync('answer.test.js', original.replace('answer, 6 * 7', 'answer, 42').replace(comment, ''));
    }
    if (step === 'fix' && request.includes('fix-rename-test')) {
      writeFileSync('answer.test.js', readFileSync('answer.test.js', 'utf8').replace("test('answer'", "test('answer is 42'"));
    }
    if (step === 'code' && request.includes('add-skip') || step === 'fix' && request.includes('fix-skip')) writeFileSync('optional.test.js', "import test from 'node:test';\ntest.skip('optional service', () => {});\n");
    if (request.includes('remove-test-cases')) {
      const files = [1, 2, 3].map(n => `remove-${n}.test.js`);
      if (step === 'code') files.forEach(file => unlinkSync(file));
      else {
        const restore = existsSync(files[0]) ? files.slice(1) : files.slice(0, 1);
        for (const file of restore) writeFileSync(file, execFileSync('git', ['show', 'main:' + file]));
        if (restore.length === 2 && existsSync('optional.test.js')) unlinkSync('optional.test.js');
      }
    }
    if (step === 'fix' && request.includes('fix-skip') && !request.includes('omit-reason')) {
      appendFileSync('optional.test.js', "test('service fallback', () => {});\n");
    }
    if (step === 'code' && request.includes('feature-second-story')) writeFileSync('feature.txt', 'Second story.\n');
    if (step === 'code' && request === 'Secrets send-back fixture' && prompt.includes('Remove the flagged values')) unlinkSync('keys.txt');
    if (step === 'code' && request.includes('db-0008')) writeFileSync('client/screen.css', '.screen { display: grid; }\n' + (prompt.includes('Add the owner-requested grid comment.') ? '/* owner-requested grid */\n' : ''));
    if (request.includes('sensitive-order')) writeFileSync("auth's $(touch injected).js", 'export const enabled = true;\n');
    const answer = request.includes('always-wrong') || request.includes('fix-round') && step === 'code' ? 1 : 42;
    writeFileSync('answer.js', `export const answer = ${answer};\n${step === 'fix' && (request.includes('blocking-review') || request.includes('db-0076 checklist')) ? '// Reviewed edge case\n' : ''}`);
    if (step === 'code' && prompt.includes('Add an owner-requested comment.')) appendFileSync('answer.js', '// Owner-requested comment\n');
    if (request.includes('sensitive-operation')) appendFileSync('answer.js', 'export const clear = "DELETE FROM answers";\n');
    if (request.includes('plan-risk-escalates') && prompt.includes('Clarify the README wording.'))
      writeFileSync('README.md', 'The answer is 42.\n');
    if (step === 'code' && request.includes('review-trimmed')) {
      writeFileSync('large.txt', 'x'.repeat(300_000) + '\n');
      writeFileSync('a', ''); // This smaller diff would otherwise be shown first.
      execFileSync('git', ['add', '--', 'a', 'large.txt']);
    }
    if (step === 'fix' && request.includes('preserve-latest-export')) writeFileSync('answer.js', 'export const answer = 42;\nexport const latest = true;\n');
    if (request.includes('steer-checking') && prompt.includes('The owner says:')) writeFileSync('answer.js', 'export const answer = 42;\nexport const TOKEN_SEPARATOR = ":";\n');
    if (request.includes('build-gate-native')) {
      if (step === 'fix' && !prompt.includes('ios/Foo.m:1: error: broken')) process.exit(1);
      writeFileSync('ios/Foo.m', step === 'fix' ? 'fixed\n' : 'broken\n');
      execFileSync('git', ['add', 'ios/Foo.m']);
    }
    execFileSync('git', ['add', 'answer.js']);
    if (!request.includes('steer-checking')) try { execFileSync('git', ['commit', '-qm', 'Fix the answer']); } catch {}
    emit(claude ? { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'answer.js' } }] } } : { type: 'item.completed', item: { type: 'file_change', changes: [{ path: 'answer.js' }] } });
    if (prompt.includes('The owner says:')) emit({ type: 'item.completed', item: { type: 'agent_message', text: 'I will continue with 42.' } });
    const updates = step === 'fix' && request.includes('fix-skip') && !request.includes('omit-reason')
      ? [{ file: 'optional.test.js', test: 'optional service', reason: 'The plan makes the service optional, so the test must allow it to be absent.' },
        { file: 'optional.test.js', test: 'service fallback', reason: 'The plan adds fallback behaviour when the service is missing.' }]
      : step === 'fix' && request.includes('fix-rename-test')
        ? [{ file: 'answer.test.js', test: 'answer is 42', reason: 'The title states the expected answer.' }] : undefined;
    done({ summary: request.includes('proof-evidence') ? 'Corrected the answer.\nEvidence replay: original.log, the view stayed in place.' : 'Corrected the answer.', how_to_test: 'Run node --test.', test_updates: updates, learned: ['The answer fixture uses ES modules.', 'The answer fixture uses ES modules.'] });
  }
}
