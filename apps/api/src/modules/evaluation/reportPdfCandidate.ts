import { ServiceUnavailableError } from '../../core/errors.js';
import type { PremiumReportCandidate } from './reportCandidate.js';

// Minimal bounded, text-only PDF for isolated evaluation fixtures. All content
// is PDF-literal escaped; no links, scripting, attachments, disk or remote fonts.
// Standard Courier is ASCII-only. Non-ASCII/control characters are represented
// visibly by code point rather than silently dropped; Unicode fonts are a release gate.
function printable(text: string): string {
  return Array.from(text, c => {
    const n = c.codePointAt(0)!;
    return c === '\n' || (n >= 32 && n <= 126) ? c : '[U+' + n.toString(16).toUpperCase().padStart(4, '0') + ']';
  }).join('');
}
const literal = (s: string) => s.replace(/[\\()]/g, '\\$&');

export function renderReportPdfCandidate(report: PremiumReportCandidate): Buffer {
  if (process.env.NODE_ENV !== 'test') throw new ServiceUnavailableError('Report unavailable');
  const blocks = ['Roundset - Detailed interview report (candidate)', 'Interview: ' + report.interviewId,
    'Completed: ' + report.completedAt, 'Overall score: ' + report.overallScore.toFixed(1) + '/10',
    'Follow-ups contribute to their parent score; no independent follow-up grades.', '', 'Chronological transcript'];
  for (const t of report.transcript) {
    blocks.push('', (t.parentQuestionId ? 'Follow-up: ' : 'Question: ') + t.question,
      'Turn: ' + t.turnId + ' | Asked: ' + t.askedAt, 'Answer: ' + (t.answer ?? '[Unanswered]'),
      'Answered: ' + (t.answeredAt ?? 'Not answered'), 'Scored question: ' + t.scoredQuestionId);
    for (const a of t.annotations) blocks.push('Annotation (' + a.criterion + '): ' + a.quote);
  }
  blocks.push('', 'Question scores and reference answers');
  for (const s of report.scores) {
    blocks.push('', 'Question: ' + s.questionId + ' | Score: ' + s.score.toFixed(1) + '/10');
    for (const c of s.criteria) {
      blocks.push(c.criterion + ': ' + c.score.toFixed(1) + '/' + c.maxScore, c.requirement);
      for (const e of c.evidence) blocks.push('Evidence (' + e.turnId + '): ' + e.quote);
      if (c.improvement) blocks.push(c.improvement);
    }
    blocks.push('Reference answer (restricted catalog): ' + s.modelAnswer);
  }
  const raw = blocks.join('\n');
  if (raw.length > 250_000) throw new ServiceUnavailableError('Report too large');
  const lines = printable(raw).split('\n').flatMap(s => s.match(/.{1,88}/g) ?? ['']);
  const objects: string[] = ['<< /Type /Catalog /Pages 2 0 R >>', '', '<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>'];
  const pageIds: number[] = [];
  for (let offset = 0; offset < lines.length; offset += 49) {
    const page = objects.length + 1, stream = page + 1;
    pageIds.push(page);
    const contents = 'BT /F1 10 Tf 13 TL 36 756 Td\n' +
      lines.slice(offset, offset + 49).map(line => '(' + literal(line) + ') Tj T*').join('\n') + '\nET\n';
    objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ' + stream + ' 0 R >>',
      '<< /Length ' + Buffer.byteLength(contents, 'ascii') + ' >>\nstream\n' + contents + 'endstream');
  }
  objects[1] = '<< /Type /Pages /Count ' + pageIds.length + ' /Kids [' + pageIds.map(n => n + ' 0 R').join(' ') + '] >>';
  let document = '%PDF-1.4\n';
  const offsets = [0];
  for (const [i, object] of objects.entries()) {
    offsets.push(document.length);
    document += (i + 1) + ' 0 obj\n' + object + '\nendobj\n';
  }
  const xref = document.length;
  document += 'xref\n0 ' + offsets.length + '\n0000000000 65535 f \n' +
    offsets.slice(1).map(n => String(n).padStart(10, '0') + ' 00000 n \n').join('') +
    'trailer\n<< /Size ' + offsets.length + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
  if (document.length > 2_000_000) throw new ServiceUnavailableError('Report too large');
  return Buffer.from(document, 'ascii');
}
