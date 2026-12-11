import { Uint8ArrayReader, ZipReader, type Entry } from '@zip.js/zip.js';
import { RESUME_FILE_CANDIDATE_LIMITS as L } from './resumeFileBoundary';

/** Conservative XML-only Office Open XML subset. No embedded binaries,
 * macros, objects, custom XML, external links or extract-to-disk operation. */
const fixed = new Set(['[Content_Types].xml', '_rels/.rels', 'docProps/core.xml',
  'docProps/app.xml', 'docProps/custom.xml', 'word/document.xml', 'word/_rels/document.xml.rels',
  'word/styles.xml', 'word/stylesWithEffects.xml', 'word/settings.xml', 'word/webSettings.xml',
  'word/fontTable.xml', 'word/numbering.xml', 'word/theme/theme1.xml', 'word/footnotes.xml',
  'word/endnotes.xml', 'word/comments.xml']);
const directories = new Set(['_rels/', 'docProps/', 'word/', 'word/_rels/', 'word/theme/']);
export const isDocxXmlPart = (name: string) => fixed.has(name) ||
  /^word\/(?:header|footer)[1-9][0-9]?\.xml$/.test(name) ||
  /^word\/_rels\/(?:header|footer|footnotes|endnotes)[0-9]*\.xml\.rels$/.test(name);
export type DocxXmlPart = { path: string; xml: string };
const invalid = () => new Error('Unsupported or invalid resume document');
const validSize = (n: number) => Number.isSafeInteger(n) && n >= 0;

export async function readDocxXmlCandidate(bytes: Uint8Array): Promise<DocxXmlPart[]> {
  if (bytes.byteLength < 5 || bytes.byteLength > L.maxFileBytes ||
      bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 3 || bytes[3] !== 4)
    throw invalid();
  const reader = new ZipReader(new Uint8ArrayReader(bytes), {
    useWebWorkers: false, useCompressionStream: true, checkSignature: true,
    checkOverlappingEntry: true, strictness: 'strict',
  });
  try {
    const seen = new Set<string>();
    const entries: Entry[] = [];
    let declared = 0;
    for await (const entry of reader.getEntriesGenerator()) {
      const name = entry.filename;
      if (seen.size >= L.maxZipEntries || seen.has(name.toLowerCase()) || entry.encrypted ||
          !validSize(entry.uncompressedSize) || !validSize(entry.compressedSize) ||
          entry.compressedSize > bytes.byteLength ||
          entry.uncompressedSize > Math.max(1, entry.compressedSize) * L.maxCompressionRatio)
        throw invalid();
      seen.add(name.toLowerCase());
      if (entry.directory) {
        if (!directories.has(name) || entry.uncompressedSize !== 0) throw invalid();
        continue;
      }
      if (!isDocxXmlPart(name) || entry.uncompressedSize > L.maxXmlBytes) throw invalid();
      declared += entry.uncompressedSize;
      if (declared > L.maxDeclaredZipBytes || declared > L.maxXmlBytes) throw invalid();
      entries.push(entry);
    }
    if (!['[content_types].xml', '_rels/.rels', 'word/document.xml'].every(name => seen.has(name)))
      throw invalid();
    const parts: DocxXmlPart[] = [];
    let total = 0;
    for (const entry of entries) {
      if (entry.directory) throw invalid();
      let actual = 0;
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let xml = '';
      // Declared ZIP sizes are untrusted. Count bytes as they are emitted,
      // before appending to the bounded output buffer.
      const sink = new WritableStream<Uint8Array>({
        write(chunk) {
          if (!(chunk instanceof Uint8Array)) throw invalid();
          actual += chunk.byteLength;
          total += chunk.byteLength;
          if (actual > entry.uncompressedSize || total > L.maxXmlBytes ||
              actual > Math.max(1, entry.compressedSize) * L.maxCompressionRatio)
            throw invalid();
          xml += decoder.decode(chunk, { stream: true });
        },
      });
      await entry.getData(sink, {
        useWebWorkers: false, useCompressionStream: true, checkSignature: true,
        checkOverlappingEntry: true, strictness: 'strict',
      });
      if (actual !== entry.uncompressedSize) throw invalid();
      xml += decoder.decode();
      parts.push({ path: entry.filename, xml });
    }
    return parts;
  } finally { await reader.close(); }
}
