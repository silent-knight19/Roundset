import { ZipWriter, Uint8ArrayWriter, TextReader } from '@zip.js/zip.js';
import { extractResumeCandidate } from '../lib/interview/resumeExtractionCandidate';

const marker = 'ROUNDSET_P8_SYNTHETIC_REHEARSAL_ONLY';
const output = document.getElementById('result');
if (!output) throw Error('Missing rehearsal output');
const cases: { name: string; passed: boolean }[] = [];
let violations = 0;
document.addEventListener('securitypolicyviolation', () => { violations++; });

/** ASCII-only synthetic PDF, with actual byte offsets and xref. No user data. */
function pdf(pages = 1, blank = false): File {
  const objects: string[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count ' + pages + ' /Kids [' +
      Array.from({ length: pages }, (_, i) => (5 + i) + ' 0 R').join(' ') + '] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  const stream = blank ? '' : 'BT /F1 12 Tf 50 700 Td (Synthetic Redis JavaScript) Tj ET\n';
  objects.push('<< /Length ' + stream.length + ' >>\nstream\n' + stream + 'endstream');
  for (let i = 0; i < pages; i++)
    objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 4 0 R >>');
  let text = '%PDF-1.4\n';
  const offsets = [0];
  for (const [i, obj] of objects.entries()) {
    offsets.push(text.length);
    text += (i + 1) + ' 0 obj\n' + obj + '\nendobj\n';
  }
  const xref = text.length;
  text += 'xref\n0 ' + offsets.length + '\n0000000000 65535 f \n';
  for (const offset of offsets.slice(1)) text += String(offset).padStart(10, '0') + ' 00000 n \n';
  text += 'trailer\n<< /Size ' + offsets.length + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
  return new File([text], 'synthetic.pdf', { type: 'application/pdf' });
}
const types = '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>';
const rel = '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>';
const doc = (text: string) => '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
  '<w:p><w:r><w:t>' + text + '</w:t></w:r></w:p></w:body></w:document>';
async function docx(options: { xml?: string; relationships?: string; extra?: string; level?: number; password?: string } = {}) {
  const writer = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false, level: options.level ?? 0 });
  const entries = [['[Content_Types].xml', types], ['_rels/.rels', options.relationships ?? rel],
    ['word/document.xml', options.xml ?? doc('Synthetic Redis &amp; JavaScript')]];
  if (options.extra) entries.push([options.extra, 'synthetic']);
  for (const [path, content] of entries) {
    if (!path || content === undefined) throw Error('Invalid fixture');
    await writer.add(path, new TextReader(content), { useWebWorkers: false, level: options.level ?? 0,
      ...(options.password ? { password: options.password } : {}) });
  }
  const bytes = await writer.close();
  return new File([new Uint8Array(bytes)], 'synthetic.docx', {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
}
async function check(name: string, work: () => Promise<void>) {
  try { await work(); cases.push({ name, passed: true }); }
  catch { cases.push({ name, passed: false }); }
}
const extract = (file: File) => extractResumeCandidate(file, new AbortController().signal);
async function reject(file: File) {
  try { await extract(file); } catch { return; }
  throw Error('Unexpected acceptance');
}
async function run() {
  await check('native PDF worker extracts text', async () => {
    const text = await extract(pdf());
    if (!text.includes('Synthetic Redis JavaScript')) throw Error('Unexpected text');
  });
  await check('native DOCX worker extracts text', async () => {
    if (await extract(await docx()) !== 'Synthetic Redis & JavaScript') throw Error('Unexpected text');
  });
  await check('PDF page cap', async () => reject(pdf(11)));
  await check('blank PDF rejected', async () => reject(pdf(1, true)));
  await check('malformed PDF rejected', async () => reject(new File(['%PDF-1.4\nbroken'], 'broken.pdf')));
  await check('oversize rejected', async () => reject(new File(['%PDF-' + 'x'.repeat(2 * 1024 * 1024)], 'big.pdf')));
  await check('signature mismatch rejected', async () => reject(new File(['%PDF-1.4'], 'wrong.docx')));
  await check('malformed DOCX rejected', async () => reject(new File([new Uint8Array([80,75,3,4,0])], 'broken.docx')));
  await check('external DOCX relationship rejected', async () => reject(await docx({
    relationships: rel.replace('Target="word/document.xml"', 'Target="https://example.invalid/private" TargetMode="External"'),
  })));
  await check('embedded macro part rejected', async () => reject(await docx({ extra: 'word/vbaProject.bin' })));
  await check('encrypted DOCX rejected', async () => reject(await docx({ password: 'synthetic-only' })));
  await check('DOCX expansion ratio rejected', async () => reject(await docx({ xml: doc('x'.repeat(100000)), level: 6 })));
  await check('DOCX DTD rejected', async () => reject(await docx({ xml: '<!DOCTYPE x [<!ENTITY bad "x">]>' + doc('&bad;') })));
  await check('cancelled extraction rejected', async () => {
    const file = await docx(), controller = new AbortController();
    const pending = extractResumeCandidate(file, controller.signal);
    controller.abort();
    try { await pending; } catch { return; }
    throw Error('Unexpected acceptance');
  });
  // Allow queued CSP violation notifications to arrive before publication.
  await new Promise(resolve => setTimeout(resolve, 100));
  output!.textContent = JSON.stringify({ marker, cases, violations,
    passed: cases.length === 14 && cases.every(c => c.passed) && violations === 0 });
}
void run().catch(() => { output!.textContent = JSON.stringify({ marker, passed: false, cases, violations }); });
