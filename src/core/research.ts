import type { ResearchReport } from './types.ts';
import { markdown } from './files.ts';

export function renderResearch(report: ResearchReport, meta: { date: string; model: string; task: string }): string {
  const sources = report.findings.flatMap(f => f.sources);
  const cell = (text: string) => text.replaceAll('|', '\\|').replace(/\s+/g, ' ').trim();
  const evidence = (f: ResearchReport['findings'][number]) => f.evidence === 'ran' ? 'Ran and saw: ' + f.ran
    : 'Read only.' + (f.not_run?.trim() ? ' Not run because ' + f.not_run.trim() : '');
  return markdown({ description: report.question.replace(/\s+/g, ' '), ...meta }, `
# ${report.question}

## Question as understood
${report.question}

## The short answer
${report.short_answer}
${report.verdicts ? `
## Second opinion verdicts
| Item | Verdict | Why |
| --- | --- | --- |
${report.verdicts.map(v => `| ${cell(v.item)} | ${v.verdict} | ${cell(v.reason)} |`).join('\n')}
` : ""}
${report.confidence ? `
**Confidence:** ${report.confidence.level}. ${report.confidence.basis}
` : ""}
${report.method ? `
## How it was found
${report.method}
` : ""}
${report.looked_at?.length ? `
## Looked at
${report.looked_at.map(item => `- ${item}`).join('\n')}
` : ""}

## Findings
${report.findings.map((f, i) => `### ${i + 1}. ${f.severity ? f.severity + ' ' : ''}${f.title}\n${f.detail}\n\n${evidence(f)}\n\n${f.sources.map(s => `- ${s.path ? `File: ${s.path}` : `${s.title}: ${s.url} (accessed ${s.accessed})`}`).join('\n')}`).join('\n\n')}

${report.probe_files?.length ? `## Probe files left out
${report.probe_files.map(file => `- ${file}`).join('\n')}

` : ''}## Options with trade-offs
${report.options.map(o => `### ${o.name}\n${o.tradeoffs}`).join('\n\n')}

## Recommendation
${report.recommendation}

## Uncertain or unverified
${report.uncertain.map(x => `- ${x}`).join('\n') || 'None reported.'}

## Proposed follow-up tasks
${report.proposals.map(p => `### ${p.title} (${p.size}; finding ${p.finding})\n${p.request}`).join('\n\n') || 'None.'}

## Flags
${report.flags.map(x => `- ${x}`).join('\n') || 'None.'}

## Sources
${sources.map(s => `- ${s.title}: ${s.path ?? s.url}${s.accessed ? ` (accessed ${s.accessed})` : ''}`).join('\n')}
`);
}
