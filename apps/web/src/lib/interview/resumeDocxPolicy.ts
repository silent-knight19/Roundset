/** Conservative XML-only Office Open XML subset. No embedded binaries,
 * macros, objects, custom XML, external links or extract-to-disk operation. */
const fixed = new Set(['[Content_Types].xml', '_rels/.rels', 'docProps/core.xml',
  'docProps/app.xml', 'docProps/custom.xml', 'word/document.xml', 'word/_rels/document.xml.rels',
  'word/styles.xml', 'word/stylesWithEffects.xml', 'word/settings.xml', 'word/webSettings.xml',
  'word/fontTable.xml', 'word/numbering.xml', 'word/theme/theme1.xml', 'word/footnotes.xml',
  'word/endnotes.xml', 'word/comments.xml']);
export const docxDirectories = new Set(['_rels/', 'docProps/', 'word/', 'word/_rels/', 'word/theme/']);
export const isDocxXmlPart = (name: string) => fixed.has(name) ||
  /^word\/(?:header|footer)[1-9][0-9]?\.xml$/.test(name) ||
  /^word\/_rels\/(?:header|footer|footnotes|endnotes)[0-9]*\.xml\.rels$/.test(name);
