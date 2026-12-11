// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { ZipWriter, Uint8ArrayWriter, TextReader } from '@zip.js/zip.js/index-native.js';
import { readDocxXmlCandidate, type DocxXmlPart } from '../lib/interview/resumeDocxCandidate';
import { extractDocxTextCandidate } from '../lib/interview/resumeDocxXmlCandidate';

const content = '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>';
const rel = '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>';
const documentXml = (text: string) => '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
  '<w:p><w:r><w:t>' + text + '</w:t></w:r></w:p></w:body></w:document>';
const parts = (xml = documentXml('Synthetic JavaScript &amp; Redis')): DocxXmlPart[] => [
  { path: '[Content_Types].xml', xml: content }, { path: '_rels/.rels', xml: rel },
  { path: 'word/document.xml', xml },
];
async function archive(entries: DocxXmlPart[], level = 0, password?: string) {
  const writer = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false, level });
  for (const entry of entries) await writer.add(entry.path, new TextReader(entry.xml), {
    level, useWebWorkers: false, ...(password ? { password } : {}),
  });
  return writer.close();
}
describe('bounded document-only DOCX extraction', () => {
  it('extracts a real synthetic ZIP and returns text, not markup', async () => {
    const result = await readDocxXmlCandidate(await archive(parts()));
    expect(extractDocxTextCandidate(result)).toBe('Synthetic JavaScript & Redis');
  });
  it('rejects invalid archives, missing required parts and unsupported embedded binaries', async () => {
    await expect(readDocxXmlCandidate(new Uint8Array([80, 75, 3, 4, 0]))).rejects.toThrow();
    await expect(readDocxXmlCandidate(await archive(parts().slice(0, 2)))).rejects.toThrow();
    for (const path of ['word/vbaProject.bin', 'word/embeddings/object1.bin', 'word/media/image1.png',
      '../outside.xml', 'word/../document.xml', 'word/Document.xml']) {
      // Some ZIP writers reject traversal themselves; either boundary must refuse.
      await expect((async () => readDocxXmlCandidate(await archive([...parts(), { path, xml: 'synthetic' }])))()).rejects.toThrow();
    }
  });
  it('rejects encrypted entries, declared expansion bombs and XML larger than the aggregate cap', async () => {
    await expect(readDocxXmlCandidate(await archive(parts(), 0, 'synthetic-password'))).rejects.toThrow();
    await expect(readDocxXmlCandidate(await archive(parts(documentXml('x'.repeat(100000))), 6))).rejects.toThrow();
    await expect(readDocxXmlCandidate(await archive(parts(documentXml('x'.repeat(512 * 1024))), 0))).rejects.toThrow();
  });
  it('rejects external relationships, macro declarations, DTD, processing instructions and malformed XML', () => {
    for (const xml of [
      '<!DOCTYPE x [<!ENTITY bad "secret">]>' + documentXml('&bad;'),
      '<?xml-stylesheet href="https://example.invalid/a"?>' + documentXml('safe'),
      '<broken>', documentXml('x'.repeat(12001)),
      documentXml('<w:object/>'), documentXml(''),
    ]) expect(() => extractDocxTextCandidate(parts(xml))).toThrow();
    const external = rel.replace('Target="word/document.xml"', 'Target="https://example.invalid/file" TargetMode="External"');
    expect(() => extractDocxTextCandidate(parts().map(p => p.path === '_rels/.rels' ? { ...p, xml: external } : p))).toThrow();
    const macro = content.replace('wordprocessingml.document.main+xml', 'ms-word.document.macroEnabled.main+xml');
    expect(() => extractDocxTextCandidate(parts().map(p => p.path === '[Content_Types].xml' ? { ...p, xml: macro } : p))).toThrow();
  });
  it('rejects nested paragraphs, excessive depth and references outside the supported package', () => {
    expect(() => extractDocxTextCandidate(parts(documentXml('<w:p><w:r><w:t>nested</w:t></w:r></w:p>')))).toThrow();
    expect(() => extractDocxTextCandidate(parts(documentXml('<w:x>'.repeat(65) + 'x' + '</w:x>'.repeat(65))))).toThrow();
    expect(() => extractDocxTextCandidate(parts(documentXml('<w:x/>'.repeat(16001))))).toThrow();
    const mainRel = (target: string) => '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="' + target + '"/></Relationships>';
    const style = { path: 'word/styles.xml', xml: '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>' };
    for (const target of ['../word/styles.xml', 'missing.xml', './styles.xml', ' styles.xml', 'word//styles.xml', '_rels/document.xml.rels']) {
      expect(() => extractDocxTextCandidate([...parts(), style, { path: 'word/_rels/document.xml.rels', xml: mainRel(target) }])).toThrow();
    }
    expect(extractDocxTextCandidate([...parts(), style, { path: 'word/_rels/document.xml.rels', xml: mainRel('styles.xml') }]))
      .toBe('Synthetic JavaScript & Redis');
  });
  it('validates the worker response and rejects unexpected or duplicate parts', () => {
    expect(() => extractDocxTextCandidate([...parts(), parts()[0]])).toThrow();
    expect(() => extractDocxTextCandidate([...parts(), { path: 'bad.xml', xml: '<x/>' }])).toThrow();
    expect(() => extractDocxTextCandidate(parts().map(p => ({ ...p, secret: 'synthetic' })))).toThrow();
    expect(() => extractDocxTextCandidate(null)).toThrow();
  });
});
