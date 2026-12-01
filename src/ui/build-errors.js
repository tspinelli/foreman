const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const names = { dependencies: "Install this copy's dependencies again", pods: 'Reinstall CocoaPods here', 'accept-lock': 'Accept CocoaPods lockfile', leftover: 'Stop the leftover build', clear: "Clear this project's build folder", simulator: 'Restart the simulator service', build: 'Build again' };
export function buildErrorHtml(task, details, busy = false, md = esc) {
  if (!details) return '';
  const fixed = details.may_be_fixed;
  const hint = fixed ? `<p class="hint"><strong>This may be fixed now.</strong> ${esc(fixed.reason)} ${fixed.checks_only ? 'Press Try again to prepare this copy and run the checks without another coding run.' : 'Press Try again to run this task again.'}</p>` : '';
  if (details.source === 'none') return hint;
  const build = details.source !== 'check' || details.diagnoses.length > 0;
  const gateFailed = details.source === 'check' && task.needs_you_reason?.startsWith("Foreman's check failed at Build:");
  const fixes = [...new Set(details.diagnoses.flatMap(d => d.fixes))].filter(f => f !== 'accept-lock' || gateFailed || /Podfile\.lock does not match its dependencies/.test(task.preparation?.error ?? ''));
  if (details.legacy) return `<section class="card form prose" id="build-problem"><h2>What went wrong</h2>${hint}
    <p><strong>The agent tried to build the app itself and could not.</strong> Agents cannot finish a full build: their build tool stops after five minutes and they cannot reach the simulator. Nothing here says your code or this copy is broken.</p>
    <p>Foreman builds the app now and agents no longer try. Finish this task without the agent's build, then use Try it to check it on the device.</p>
    <div class="actions"><button type="button" class="${task.state === 'stuck' ? '' : 'primary'}" data-build-finish ${busy ? 'disabled' : ''}>Finish without the agent's build</button><button type="button" class="quiet" data-build-diagnose ${busy ? 'disabled' : ''}>${busy ? 'Working…' : 'Ask an agent to diagnose'}</button></div>
    <details class="adv" id="build-full-log"><summary>What the agent reported</summary><pre class="log" tabindex="0" data-build-full-text data-log="build-full"><code>${esc(details.log)}</code></pre></details>
    ${details.actionError ? `<p class="inline-error" role="alert">${esc(details.actionError)}</p>` : ''}
  </section>`;
  return `<section class="card form prose" id="build-problem"><h2>What went wrong</h2>${hint}
    <pre class="log"><code>${esc(details.errors.join('\n'))}</code></pre>
    ${build ? `
    ${details.diagnoses.map(d => `<p>${esc(d.meaning)}</p>`).join('')}
    ${details.leftovers.length ? `<ul class="rows">${details.leftovers.map(b => `<li><code>${esc(b.pid)}: ${esc(b.command)}</code></li>`).join('')}</ul>` : ''}
    <div class="actions">${fixes.map(f => `<button type="button" data-build-repair="${f}" ${busy || task.trying?.running ? 'disabled' : ''}>${esc(gateFailed && f === "build" ? "Run check again" : names[f])}</button>`).join('')}
    ${details.commands ? '<button type="button" class="quiet" data-build-copy="commands">Copy the commands for Terminal</button>' : ''}
    <button type="button" class="quiet" data-build-diagnose ${busy ? 'disabled' : ''}>${busy ? 'Working…' : 'Ask an agent to diagnose'}</button></div>
    ${fixes.includes('accept-lock') ? `<p class="hint">Accept CocoaPods lockfile prepares this copy again, keeps the Podfile.lock that pod install writes, and puts every other file back as it was. It commits only Podfile.lock to this task's branch. ${gateFailed ? 'Choose Run check again to compile the updated copy.' : 'Then check the copy again.'} Review that commit in the task's changes before you accept the task.</p>` : ''}
    ${details.legacy ? `<p class="hint">This task was stopped because the agent tried to build. Foreman now owns that step.</p><button type="button" data-build-finish ${busy ? 'disabled' : ''}>Finish without the agent's build</button>` : ''}
    ` : ''}
    <details class="adv" id="build-full-log"><summary>Show the full log</summary><div class="form"><label for="build-log-search">Find in the log</label><input id="build-log-search" type="search" data-build-search data-keep="build-log-search" value="${esc(details.search || '')}"><button type="button" class="quiet" data-build-copy="log">Copy full log</button><pre class="log" tabindex="0" data-build-full-text data-log="build-full"><code>${esc(details.search ? details.log.split('\n').filter(line => line.toLowerCase().includes(details.search.toLowerCase())).join('\n') || 'No matching lines.' : details.log)}</code></pre></div></details>
    ${build ? `
    ${details.commands ? `<details class="adv" id="build-terminal"><summary>Commands for Terminal</summary><pre class="log"><code>${esc(details.commands)}</code></pre></details>` : ''}
    ${details.preparation ? `<details class="adv" id="build-preparation"><summary>Preparation log</summary><pre class="log"><code>${esc(details.preparation)}</code></pre></details>` : ''}
    ${details.diagnosis ? `<div class="prose"><h3>Agent diagnosis</h3>${md(details.diagnosis.cause)}<pre class="log"><code>${esc([...details.diagnosis.evidence, ...details.diagnosis.fixes].join('\n'))}</code></pre></div>` : ''}
    ` : ''}
    ${details.actionError ? `<p class="inline-error" role="alert">${esc(details.actionError)}</p>` : ''}
  </section>`;
}
