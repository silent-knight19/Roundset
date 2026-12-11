import { RESUME_FILE_CANDIDATE_LIMITS as L, validateExtractedResumeText } from './resumeFileBoundary';
import { isDocxXmlPart } from './resumeDocxPolicy';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';
const OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument';
const DOC = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml';
const invalid = () => new Error('Unsupported or invalid resume document');
const MAX_XML_DEPTH = 64;
const MAX_XML_ELEMENTS = 16_000;
const forbidden = new Set(['altChunk', 'object', 'control', 'oleObject', 'drawing', 'pict', 'instrText', 'fldSimple']);

function parseXml(xml: string): Document {
  // Only UTF-8 plain XML. Reject DTD, comments, CDATA and processing
  // instructions except an ordinary leading XML declaration.
  const body = xml.replace(/^\uFEFF?<\?xml\s[^?]*\?>/, '');
  if (body.includes('<!') || body.includes('<?') || xml.includes(String.fromCharCode(0)))
    throw invalid();
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.doctype || doc.getElementsByTagNameNS('*', 'parsererror').length || !doc.documentElement)
    throw invalid();
  return doc;
}

/** Validate the single-use worker response again at the browser boundary.
 * XML remains detached; never append DOM nodes, interpret markup or follow URLs. */
export function extractDocxTextCandidate(raw: unknown): string {
  if (!Array.isArray(raw) || raw.length < 3 || raw.length > L.maxZipEntries) throw invalid();
  const parts = new Map<string, Document>();
  let total = 0, elements = 0;
  for (const part of raw as unknown[]) {
    if (!part || typeof part !== 'object' || Object.keys(part).length !== 2 ||
        !('path' in part) || !('xml' in part) || typeof part.path !== 'string' ||
        typeof part.xml !== 'string' || !isDocxXmlPart(part.path) || parts.has(part.path))
      throw invalid();
    if (part.xml.length > L.maxXmlBytes) throw invalid();
    total += new TextEncoder().encode(part.xml).byteLength;
    if (total > L.maxXmlBytes) throw invalid();
    const doc = parseXml(part.xml);
    // Iterate once without recursive descendant queries. Nested w:p elements
    // are outside the supported OOXML subset and would repeat extraction.
    const stack: { node: Element; depth: number; inParagraph: boolean }[] =
      [{ node: doc.documentElement, depth: 1, inParagraph: false }];
    while (stack.length) {
      const { node, depth, inParagraph } = stack.pop()!;
      const paragraph = node.namespaceURI === W && node.localName === 'p';
      if (++elements > MAX_XML_ELEMENTS || depth > MAX_XML_DEPTH || (paragraph && inParagraph) ||
          forbidden.has(node.localName) || node.namespaceURI === 'http://www.w3.org/2001/XInclude')
        throw invalid();
      for (let child = node.lastElementChild; child; child = child.previousElementSibling)
        stack.push({ node: child, depth: depth + 1, inParagraph: inParagraph || paragraph });
    }
    parts.set(part.path, doc);
  }
  const content = parts.get('[Content_Types].xml'), relationships = parts.get('_rels/.rels');
  const main = parts.get('word/document.xml');
  if (!content || !relationships || !main || content.documentElement.namespaceURI !== TYPES ||
      content.documentElement.localName !== 'Types') throw invalid();
  let mainType = 0;
  for (const node of Array.from(content.documentElement.children)) {
    const type = node.getAttribute('ContentType') ?? '';
    if (node.namespaceURI !== TYPES || !['Override', 'Default'].includes(node.localName) ||
        !type || /macro|vba|activex|oleobject|template/i.test(type)) throw invalid();
    if (node.getAttribute('PartName') === '/word/document.xml') {
      if (node.localName !== 'Override' || type !== DOC) throw invalid();
      mainType++;
    }
  }
  if (mainType !== 1) throw invalid();
  let mainRelationship = 0;
  for (const [path, doc] of parts) {
    if (!path.endsWith('.rels')) continue;
    if (doc.documentElement.namespaceURI !== REL || doc.documentElement.localName !== 'Relationships') throw invalid();
    const ids = new Set<string>();
    for (const node of Array.from(doc.documentElement.children)) {
      const mode = node.getAttribute('TargetMode');
      const target = node.getAttribute('Target') ?? '';
      const id = node.getAttribute('Id') ?? '';
      if (node.namespaceURI !== REL || node.localName !== 'Relationship' || !id || ids.has(id) ||
          (mode !== null && mode !== 'Internal') || !target ||
          /[:\\%?#]/.test(target) || target.startsWith('//') ||
          /macro|vba|activex|oleobject|attachedtemplate|hyperlink/i.test(node.getAttribute('Type') ?? ''))
        throw invalid();
      // Only existing allowlisted internal XML parts may be referenced.
      // Reject traversal, empty segments, controls and relationship-part targets.
      if (Array.from(target).some(c => c.charCodeAt(0) <= 32 || c.charCodeAt(0) === 127))
        throw invalid();
      const relative = target.startsWith('/') ? target.slice(1) :
        (path === '_rels/.rels' ? '' : 'word/') + target;
      if (relative.split('/').some(segment => !segment || segment === '.' || segment === '..') ||
          relative.endsWith('.rels') || !parts.has(relative)) throw invalid();
      ids.add(id);
      if (path === '_rels/.rels' && node.getAttribute('Type') === OFFICE) {
        if (target !== 'word/document.xml' && target !== '/word/document.xml') throw invalid();
        mainRelationship++;
      }
    }
  }
  if (mainRelationship !== 1 || main.documentElement.namespaceURI !== W ||
      main.documentElement.localName !== 'document' ||
      main.getElementsByTagNameNS(W, 'body').length !== 1) throw invalid();
  const body = main.getElementsByTagNameNS(W, 'body')[0]!;
  let text = '';
  for (const paragraph of Array.from(body.getElementsByTagNameNS(W, 'p'))) {
    for (const run of Array.from(paragraph.getElementsByTagNameNS(W, 't'))) {
      if (run.children.length) throw invalid();
      text += run.textContent ?? '';
      if (text.length > 12000) throw invalid();
    }
    text += '\n';
    if (text.length > 12000) throw invalid();
  }
  return validateExtractedResumeText(text.trim());
}
