import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath, URL } from 'node:url';
import { resolve } from 'node:path';
import process from 'node:process';

function validate(data, fileExists) {
  const fail = message => { throw new Error(message); };
  const stages = ['backlog', 'partial', 'implemented', 'integrated', 'accepted'];
  const nonempty = x => typeof x === 'string' && x.trim() === x && x.length > 0 && !/[\r\n|]/.test(x);
  if (data.schemaVersion !== 1 || data.scopeVersion !== '1.0' || !/^[a-f0-9]{40}$/.test(data.reconciledAgainst) || !Array.isArray(data.phases) || data.phases.length !== 12 || !Array.isArray(data.tasks) || !Array.isArray(data.conditional) || !data.conditional.length || !data.conditional.every(nonempty)) fail('Invalid registry header');
  const ids = new Set();
  data.phases.forEach((p, i) => { if (p.id !== i || !nonempty(p.name)) fail('Invalid phase'); });
  for (const t of data.tasks) {
    if (!Number.isInteger(t.phase) || t.phase < 0 || t.phase > 11 || typeof t.id !== 'string' || !new RegExp('^RS-P' + String(t.phase).padStart(2, '0') + '-[0-9]{2}$').test(t.id) || ids.has(t.id)) fail('Invalid or duplicate task ID');
    ids.add(t.id);
    if (!nonempty(t.title) || !nonempty(t.criterion) || !stages.includes(t.stage) || !Array.isArray(t.evidence) || t.evidence.length === 0 || new Set(t.evidence).size !== t.evidence.length || !t.evidence.every(p => typeof p === 'string' && /^docs\/TEST_EVIDENCE\/[A-Za-z0-9_.-]+\.md$/.test(p) && fileExists(p))) fail('Invalid task or evidence: ' + t.id);
    if (t.stage === 'accepted' ? t.blocker !== null : !nonempty(t.blocker)) fail('Invalid blocker: ' + t.id);
  }
  // Frozen v1 inventory: even a syntactically valid removed or added unit is invalid.
  const phaseCounts = [4, 4, 4, 3, 6, 3, 3, 3, 4, 3, 3, 5];
  for (const p of data.phases) {
    const expected = phaseCounts[p.id];
    if (data.tasks.filter(t => t.phase === p.id).length !== expected) fail('Frozen scope count: ' + p.id);
    for (let n = 1; n <= expected; n++) {
      if (!ids.has('RS-P' + String(p.id).padStart(2, '0') + '-' + String(n).padStart(2, '0'))) fail('Frozen scope ID: ' + p.id);
    }
  }
  return data;
}

function render(data) {
  const order = ['backlog', 'partial', 'implemented', 'integrated', 'accepted'];
  const counts = tasks => [tasks.length, ...[2,3,4].map(n => tasks.filter(t => order.indexOf(t.stage) >= n).length)];
  const metric = (n, total) => n + '/' + total + ' (' + (100*n/total).toFixed(1) + '%)';
  const line = (label,tasks) => { const [total, a,b,c] = counts(tasks); return '| ' + label + ' | ' + total + ' | ' + [a,b,c].map(n => metric(n,total)).join(' | ') + ' |'; };
  const lines = ['# Roundset project status','', 'Generated from [PROJECT_TASK_REGISTRY.json](PROJECT_TASK_REGISTRY.json). Do not edit manually.','', 'Scope version: ' + data.scopeVersion + ' · Evidence reconciliation baseline: `' + data.reconciledAgainst + '`.', '', 'Use the checked-out commit SHA when quoting this report. Percentages count fixed release units equally; they do not estimate time, effort or commercial readiness. Partial candidates earn no implementation credit. See [PROJECT_RELEASE_SCOPE.md](PROJECT_RELEASE_SCOPE.md).', '', '| Phase | Units | Implemented | Integrated | Accepted |','|---|---:|---:|---:|---:|',...data.phases.map(p=>line('P'+p.id+' — '+p.name,data.tasks.filter(t=>t.phase===p.id))),line('**Overall**',data.tasks),'','**Release verdict:** '+(data.tasks.every(t=>t.stage==='accepted')?'All required units recorded accepted; verify current release authorization and conditional gates before deployment.':'NOT ACCEPTED — mandatory units remain open.'),'','## Required release units','','| ID | Requirement | Stage | Outstanding gate / evidence |','|---|---|---|---|',...data.tasks.map(t=>'| '+t.id+' | '+t.title+' | '+t.stage+' | '+(t.blocker??'None recorded')+'; '+t.evidence.map(p=>'['+p.split('/').at(-1)+']('+p.slice(5)+')').join(', ')+' |'),'','## Conditional / excluded activation','',...data.conditional.map(x=>'- '+x),''];
  return lines.join('\n');
}

export { validate, render };

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const registry = validate(JSON.parse(readFileSync(resolve(root, 'docs/PROJECT_TASK_REGISTRY.json'), 'utf8')), p => existsSync(resolve(root, p)));
  const output = render(registry);
  const destination = resolve(root, 'docs/PROJECT_STATUS.md');
  const mode = process.argv[2] ?? '--print';
  if (process.argv.length > 3) throw new Error('Unexpected arguments');
  if (mode === '--write') writeFileSync(destination, output);
  else if (mode === '--check') { if (readFileSync(destination, 'utf8') !== output) throw new Error('PROJECT_STATUS.md is stale; run node scripts/project-status.mjs --write'); }
  else if (mode === '--print') process.stdout.write(output);
  else throw new Error('Use --print, --write or --check');
}
