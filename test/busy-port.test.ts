import assert from 'node:assert/strict';
import test from 'node:test';
import { environmentReport, namedFailures, serverFailure, ServerFailureOutput } from '../src/worker/busy-port.ts';

test('busy port detection finds the Help demo error before or after passing tests', () => {
  const passing = 'ok 5 - renders the menu\n345 passed\n';
  const error = '[help-demo] Port 3001 is in use';
  for (const log of [error + '\n' + passing, passing + error]) {
    assert.deepEqual(serverFailure(log), { busy: true, port: 3001 });
  }
  assert.deepEqual(serverFailure('Error: listen EADDRINUSE: address already in use :::4390'), { busy: true, port: 4390 });
  assert.deepEqual(serverFailure('Error: Process from config.webServer was not able to start. Exit code: 1'), { busy: false, port: undefined });
});

test('passing titles mentioning EADDRINUSE do not hide real diagnostics or trigger an environment failure', () => {
  const tapTitle = '    # Subtest: reports EADDRINUSE\n    ok 1 - reports EADDRINUSE\n';
  assert.equal(serverFailure(tapTitle + 'PASS test/EADDRINUSE.test.ts\n  ✓ displays EADDRINUSE\nnot ok 2 - saves choices'), undefined);
  assert.equal(serverFailure('not ok 3 - retries after EADDRINUSE\n  ● reports Port 3001 is in use'), undefined);
  assert.equal(serverFailure("12 |   if (error.code === 'EADDRINUSE') return;\n> 13 | throw Error('Port 3001 is in use')"), undefined);
  assert.equal(serverFailure('Expected the error code EADDRINUSE'), undefined);
  const capture = new ServerFailureOutput(), stdout = capture.stream(), stderr = capture.stream();
  stderr('Error: listen EADDR');
  stdout(tapTitle);
  stderr('INUSE: address already in use :::4390\n');
  stdout('x'.repeat(70000) + '\n');
  assert.deepEqual(capture.failure, { busy: true, port: 4390 });
});

test('a server choosing a fallback port does not hide a later failure', () => {
  for (const warning of [
    'Port 5173 is in use, trying another one...',
    'Port 3000 is in use, using available port 3001 instead',
    '[WebServer] Port 3000 is already in use. Using another port.',
  ]) {
    assert.equal(serverFailure(warning + '\nnot ok 1 - saves choices'), undefined);
    assert.deepEqual(serverFailure(warning + '\n[help-demo] Port 4390 is in use'), { busy: true, port: 4390 });
  }
});

test('environment report lists genuine failures and their baseline result without stack traces', () => {
  const log = 'ok 1 - worked\n[help-demo] Port 3001 is in use\nnot ok 2 - updates the menu\nnot ok 3 - saves choices\n  at render (/tmp/menu.js:2)\n  Error: a diagnostic';
  const message = "The check itself couldn't run: port 3001 is already in use.";
  assert.equal(environmentReport(message, namedFailures(log, []), { problems: ['FAIL updates the menu'] }),
    message + '\nFailing tests:\nFAIL updates the menu (also failed on the original code)\nFAIL saves choices (failed only in this check)');
  assert.equal(environmentReport(message, namedFailures('Error: EADDRINUSE\n  at main (test.js:1)', [])), message);
});
