/**
 * src/epub.ts — Client-side EPUB2 / EPUB3 parser.
 *
 * Dynamically imports `jszip` so it adds 0 bytes to the initial entry bundle.
 * Parses OPF manifest + spine reading order, EPUB3 `nav` / EPUB2 `ncx` / heading
 * chapters, cover thumbnail, and paragraph-aware sentence chunks.
 */

import type JSZip from 'jszip';
import type { DocumentRecord } from './library';
import { splitDocumentText } from './pdf';
import type { ChapterInfo } from './types';

interface ManifestItem {
  id: string;
  path: string;
  mediaType: string;
  properties: string[];
}

interface RawTocEntry {
  title: string;
  path: string;
  fragment: string;
  level: number;
  order: number;
}

const BLOCK_TAGS = new Set([
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'p',
  'li',
  'blockquote',
  'pre',
]);

const CONTAINER_TAGS = new Set([
  'body',
  'article',
  'section',
  'div',
  'main',
  'header',
  'footer',
  'aside',
  'nav',
  'ul',
  'ol',
  'dl',
  'figure',
  'figcaption',
  'table',
  'tbody',
  'thead',
  'tr',
]);

const HEADING_TAGS = new Set(['h1', 'h2', 'h3']);

const MAX_THUMB_WIDTH = 240;
const MAX_THUMB_HEIGHT = 320;
const MAX_FALLBACK_COVER_DATA_URL_CHARS = 256 * 1024;

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizePosixPath(path: string): string {
  const parts = path.replace(/\\/g, '/').split('/');
  const stack: string[] = [];
  for (const seg of parts) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length > 0) stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return stack.join('/');
}

function dirOf(filePath: string): string {
  const norm = normalizePosixPath(filePath);
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(0, idx) : '';
}

function resolveRelativePath(
  baseFilePath: string,
  rawHref: string,
): { path: string; fragment: string } {
  const hashIdx = rawHref.indexOf('#');
  const rawPath = hashIdx >= 0 ? rawHref.slice(0, hashIdx) : rawHref;
  const rawFragment = hashIdx >= 0 ? rawHref.slice(hashIdx + 1) : '';

  const decodedPath = safeDecodeURIComponent(rawPath).trim();
  const decodedFragment = safeDecodeURIComponent(rawFragment).trim();

  let path: string;
  if (!decodedPath) {
    path = normalizePosixPath(baseFilePath);
  } else if (decodedPath.startsWith('/')) {
    path = normalizePosixPath(decodedPath.slice(1));
  } else {
    const baseDir = dirOf(baseFilePath);
    path = normalizePosixPath(baseDir ? `${baseDir}/${decodedPath}` : decodedPath);
  }

  return { path, fragment: decodedFragment };
}

function getZipEntry(zip: JSZip, targetPath: string): JSZip.JSZipObject | null {
  const normalized = normalizePosixPath(targetPath);
  const direct = zip.file(normalized);
  if (direct && !direct.dir) return direct;

  const lower = normalized.toLowerCase();
  for (const key of Object.keys(zip.files)) {
    const entry = zip.files[key];
    if (!entry.dir && normalizePosixPath(key).toLowerCase() === lower) {
      return entry;
    }
  }
  return null;
}

function parseXmlDoc(xml: string): Document {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xml, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length > 0) {
    return parser.parseFromString(xml, 'text/html');
  }
  return doc;
}

function parseXhtmlOrHtml(raw: string): Document {
  const parser = new DOMParser();
  const xhtml = parser.parseFromString(raw, 'application/xhtml+xml');
  const hasParserError =
    xhtml.getElementsByTagName('parsererror').length > 0 ||
    xhtml.getElementsByTagNameNS('*', 'parsererror').length > 0;
  if (!hasParserError && (xhtml.body || xhtml.documentElement)) {
    return xhtml;
  }
  return parser.parseFromString(raw, 'text/html');
}

function inferImageMime(path: string, mediaType: string): string {
  if (mediaType && mediaType.startsWith('image/')) return mediaType;
  const lower = path.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  return 'image/jpeg';
}

async function downscaleCoverToThumbnail(
  base64: string,
  mimeType: string,
): Promise<string> {
  const rawDataUrl = `data:${mimeType};base64,${base64}`;
  if (typeof document === 'undefined') {
    return rawDataUrl.length <= MAX_FALLBACK_COVER_DATA_URL_CHARS ? rawDataUrl : '';
  }

  let canvas: HTMLCanvasElement | null = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx || typeof Image === 'undefined') {
    canvas = null;
    return rawDataUrl.length <= MAX_FALLBACK_COVER_DATA_URL_CHARS ? rawDataUrl : '';
  }

  try {
    const img = await new Promise<HTMLImageElement | null>((resolve) => {
      const image = new Image();
      const timer = setTimeout(() => resolve(null), 3000);
      image.onload = () => {
        clearTimeout(timer);
        resolve(image);
      };
      image.onerror = () => {
        clearTimeout(timer);
        resolve(null);
      };
      image.src = rawDataUrl;
    });

    if (!img || img.width <= 0 || img.height <= 0) {
      return rawDataUrl.length <= MAX_FALLBACK_COVER_DATA_URL_CHARS ? rawDataUrl : '';
    }

    const scale = Math.min(
      1,
      MAX_THUMB_WIDTH / img.width,
      MAX_THUMB_HEIGHT / img.height,
    );
    const width = Math.max(1, Math.round(img.width * scale));
    const height = Math.max(1, Math.round(img.height * scale));
    canvas.width = width;
    canvas.height = height;
    ctx.drawImage(img, 0, 0, width, height);
    return canvas.toDataURL('image/jpeg', 0.65);
  } catch {
    return rawDataUrl.length <= MAX_FALLBACK_COVER_DATA_URL_CHARS ? rawDataUrl : '';
  } finally {
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}

function getElementsByTag(
  root: Document | Element,
  localName: string,
): Element[] {
  const nsMatches = Array.from(root.getElementsByTagNameNS('*', localName));
  if (nsMatches.length > 0) return nsMatches;
  return Array.from(root.getElementsByTagName(localName));
}

function elementHasDescendantTag(el: Element, tagSet: Set<string>): boolean {
  const queue: Element[] = Array.from(el.children);
  while (queue.length > 0) {
    const curr = queue.shift()!;
    const tag = curr.localName.toLowerCase();
    if (tagSet.has(tag)) return true;
    for (const child of Array.from(curr.children)) {
      queue.push(child);
    }
  }
  return false;
}

function elementHasDirectChildTag(el: Element, tagSet: Set<string>): boolean {
  for (const child of Array.from(el.children)) {
    if (tagSet.has(child.localName.toLowerCase())) return true;
  }
  return false;
}

function parseNavTocEntries(navHtml: string, navPath: string): RawTocEntry[] {
  const doc = parseXhtmlOrHtml(navHtml);
  const navElements = getElementsByTag(doc, 'nav');
  if (navElements.length === 0) return [];

  const tocNav =
    navElements.find((nav) => {
      const epubType =
        nav.getAttribute('epub:type') ||
        nav.getAttributeNS('http://www.idpf.org/2007/ops', 'type') ||
        '';
      return epubType.split(/\s+/).includes('toc');
    }) || navElements[0];

  const entries: RawTocEntry[] = [];
  let order = 0;

  const walkList = (olOrUl: Element, level: number) => {
    for (const child of Array.from(olOrUl.children)) {
      if (child.localName.toLowerCase() !== 'li') continue;
      let linkEl: Element | null = null;
      const childLists: Element[] = [];
      for (const liChild of Array.from(child.children)) {
        const tag = liChild.localName.toLowerCase();
        if (tag === 'a' && !linkEl) {
          linkEl = liChild;
        } else if ((tag === 'ol' || tag === 'ul')) {
          childLists.push(liChild);
        }
      }
      if (!linkEl) {
        linkEl = child.querySelector('a');
      }

      if (linkEl) {
        const title = (linkEl.textContent || '').replace(/\s+/g, ' ').trim();
        const rawHref = linkEl.getAttribute('href') || '';
        if (title && rawHref) {
          const resolved = resolveRelativePath(navPath, rawHref);
          entries.push({
            title,
            path: resolved.path,
            fragment: resolved.fragment,
            level,
            order: order++,
          });
        }
      }

      for (const subList of childLists) {
        walkList(subList, level + 1);
      }
    }
  };

  for (const child of Array.from(tocNav.children)) {
    const tag = child.localName.toLowerCase();
    if (tag === 'ol' || tag === 'ul') {
      walkList(child, 0);
    }
  }
  if (entries.length === 0) {
    const firstList = getElementsByTag(tocNav, 'ol')[0] || getElementsByTag(tocNav, 'ul')[0];
    if (firstList) walkList(firstList, 0);
  }

  return entries;
}

function parseNcxTocEntries(ncxXml: string, ncxPath: string): RawTocEntry[] {
  const doc = parseXmlDoc(ncxXml);
  const navMap = getElementsByTag(doc, 'navMap')[0] || doc.documentElement;
  if (!navMap) return [];

  const entries: RawTocEntry[] = [];
  let order = 0;

  const walkNavPoints = (parent: Element, level: number) => {
    for (const child of Array.from(parent.children)) {
      if (child.localName.toLowerCase() !== 'navpoint') continue;

      let labelText = '';
      let contentSrc = '';

      for (const npChild of Array.from(child.children)) {
        const tag = npChild.localName.toLowerCase();
        if (tag === 'navlabel') {
          const textEl = getElementsByTag(npChild, 'text')[0];
          labelText = ((textEl ? textEl.textContent : npChild.textContent) || '')
            .replace(/\s+/g, ' ')
            .trim();
        } else if (tag === 'content') {
          contentSrc = npChild.getAttribute('src') || '';
        }
      }

      if (labelText && contentSrc) {
        const resolved = resolveRelativePath(ncxPath, contentSrc);
        entries.push({
          title: labelText,
          path: resolved.path,
          fragment: resolved.fragment,
          level,
          order: order++,
        });
      }

      walkNavPoints(child, level + 1);
    }
  };

  walkNavPoints(navMap, 0);
  return entries;
}

function buildChaptersFromEntries(
  rawEntries: RawTocEntry[],
  fileStartSentenceIndex: Map<string, number>,
  anchorSentenceIndex: Map<string, number>,
  totalSentences: number,
): ChapterInfo[] {
  if (totalSentences <= 0 || rawEntries.length === 0) return [];

  interface MappedEntry {
    title: string;
    startIndex: number;
    level: number;
    order: number;
  }

  const mapped: MappedEntry[] = [];
  for (const entry of rawEntries) {
    let startIndex: number | undefined;
    if (entry.fragment) {
      startIndex = anchorSentenceIndex.get(`${entry.path}#${entry.fragment}`);
    }
    if (startIndex === undefined) {
      startIndex = fileStartSentenceIndex.get(entry.path);
    }
    if (startIndex === undefined) continue;

    mapped.push({
      title: entry.title,
      startIndex: Math.max(0, Math.min(totalSentences - 1, startIndex)),
      level: entry.level,
      order: entry.order,
    });
  }

  if (mapped.length === 0) return [];

  mapped.sort(
    (a, b) => a.startIndex - b.startIndex || a.level - b.level || a.order - b.order,
  );

  const deduped: MappedEntry[] = [];
  const seenStarts = new Set<number>();
  for (const item of mapped) {
    if (seenStarts.has(item.startIndex)) continue;
    seenStarts.add(item.startIndex);
    deduped.push(item);
  }

  const chapters: ChapterInfo[] = [];
  for (let i = 0; i < deduped.length; i++) {
    const curr = deduped[i];
    const nextStart = i + 1 < deduped.length ? deduped[i + 1].startIndex : totalSentences;
    const endIndex = Math.max(curr.startIndex, Math.min(totalSentences, nextStart));
    if (curr.startIndex >= endIndex) continue;

    chapters.push({
      id: `ch-${chapters.length + 1}`,
      title: curr.title,
      startIndex: curr.startIndex,
      endIndex,
      level: curr.level,
    });
  }

  return chapters;
}

/** Extract an EPUB archive ArrayBuffer into a DocumentRecord with chapters & paragraphs. */
export async function extractEpubFromBuffer(
  buffer: ArrayBuffer,
  fileName: string,
): Promise<DocumentRecord> {
  const JSZipCtor = (await import('jszip')).default;
  const zip = await JSZipCtor.loadAsync(buffer);

  let opfPath = '';
  const containerFile = getZipEntry(zip, 'META-INF/container.xml');
  if (containerFile) {
    const containerXml = await containerFile.async('string');
    const containerDoc = parseXmlDoc(containerXml);
    const rootfiles = getElementsByTag(containerDoc, 'rootfile');
    for (const rf of rootfiles) {
      const fullPath = rf.getAttribute('full-path');
      if (fullPath) {
        opfPath = normalizePosixPath(fullPath);
        break;
      }
    }
  }

  if (!opfPath) {
    const opfFallback = Object.keys(zip.files).find(
      (name) => !zip.files[name].dir && name.toLowerCase().endsWith('.opf'),
    );
    if (opfFallback) {
      opfPath = normalizePosixPath(opfFallback);
    }
  }

  const opfFile = opfPath ? getZipEntry(zip, opfPath) : null;
  if (!opfFile) {
    throw new Error('Invalid EPUB: missing OPF package document.');
  }

  const opfXml = await opfFile.async('string');
  const opfDoc = parseXmlDoc(opfXml);

  const titleEl = getElementsByTag(opfDoc, 'title')[0];
  const bookTitle =
    (titleEl?.textContent || '').replace(/\s+/g, ' ').trim() || fileName;

  const manifestById = new Map<string, ManifestItem>();
  const manifestItems: ManifestItem[] = [];

  for (const itemEl of getElementsByTag(opfDoc, 'item')) {
    const id = (itemEl.getAttribute('id') || '').trim();
    const rawHref = (itemEl.getAttribute('href') || '').trim();
    if (!id || !rawHref) continue;

    const resolved = resolveRelativePath(opfPath, rawHref);
    const mediaType = (itemEl.getAttribute('media-type') || '').trim().toLowerCase();
    const properties = (itemEl.getAttribute('properties') || '')
      .trim()
      .split(/\s+/)
      .filter(Boolean);

    const item: ManifestItem = {
      id,
      path: resolved.path,
      mediaType,
      properties,
    };
    manifestById.set(id, item);
    manifestItems.push(item);
  }

  const spineEl = getElementsByTag(opfDoc, 'spine')[0];
  const spineTocId = (spineEl?.getAttribute('toc') || '').trim();
  const spineItems: ManifestItem[] = [];

  for (const refEl of getElementsByTag(opfDoc, 'itemref')) {
    const idref = (refEl.getAttribute('idref') || '').trim();
    if (!idref) continue;
    const item = manifestById.get(idref);
    if (!item) continue;
    if (
      !item.mediaType ||
      item.mediaType === 'application/xhtml+xml' ||
      item.mediaType === 'text/html' ||
      item.mediaType === 'application/xml'
    ) {
      spineItems.push(item);
    }
  }

  // Locate and decode cover thumbnail
  let coverItem: ManifestItem | undefined = manifestItems.find(
    (it) =>
      it.properties.includes('cover-image') &&
      (it.mediaType.startsWith('image/') ||
        /\.(jpe?g|png|webp|gif|svg)$/i.test(it.path)),
  );
  if (!coverItem) {
    for (const metaEl of getElementsByTag(opfDoc, 'meta')) {
      if ((metaEl.getAttribute('name') || '').toLowerCase() === 'cover') {
        const coverId = (metaEl.getAttribute('content') || '').trim();
        const candidate = coverId ? manifestById.get(coverId) : undefined;
        if (
          candidate &&
          (candidate.mediaType.startsWith('image/') ||
            /\.(jpe?g|png|webp|gif|svg)$/i.test(candidate.path))
        ) {
          coverItem = candidate;
          break;
        }
      }
    }
  }
  if (!coverItem) {
    coverItem = manifestItems.find(
      (it) =>
        it.mediaType.startsWith('image/') &&
        (/cover/i.test(it.id) || /cover/i.test(it.path)),
    );
  }

  let thumbnail = '';
  if (coverItem) {
    const coverEntry = getZipEntry(zip, coverItem.path);
    if (coverEntry) {
      const base64 = await coverEntry.async('base64');
      const mime = inferImageMime(coverItem.path, coverItem.mediaType);
      thumbnail = await downscaleCoverToThumbnail(base64, mime);
    }
  }

  // Extract spine prose, paragraphBreaks, anchors, and heading fallbacks
  const textChunks: string[] = [];
  const paragraphBreaks: number[] = [];
  const fileStartSentenceIndex = new Map<string, number>();
  const anchorSentenceIndex = new Map<string, number>();
  const spineHeadingByPath = new Map<string, string>();
  const spinePathsWithText: string[] = [];

  for (const spineItem of spineItems) {
    const zipEntry = getZipEntry(zip, spineItem.path);
    if (!zipEntry) continue;

    const rawHtml = await zipEntry.async('string');
    const doc = parseXhtmlOrHtml(rawHtml);

    for (const badTag of ['script', 'style', 'noscript', 'svg']) {
      for (const el of getElementsByTag(doc, badTag)) {
        el.remove();
      }
    }

    const root = doc.body || doc.documentElement;
    if (!root) continue;

    for (const br of getElementsByTag(root, 'br')) {
      br.replaceWith(doc.createTextNode(' '));
    }

    const pendingAnchors: string[] = [];

    const recordExtractedBlock = (
      rawText: string,
      tag: string,
      extraAnchors: string[],
    ) => {
      const normalized = rawText.replace(/\s+/g, ' ').trim();
      if (!normalized) return;

      const sentences = splitDocumentText(normalized);
      if (sentences.length === 0) return;

      const blockStart = textChunks.length;
      paragraphBreaks.push(blockStart);

      if (!fileStartSentenceIndex.has(spineItem.path)) {
        fileStartSentenceIndex.set(spineItem.path, blockStart);
        spinePathsWithText.push(spineItem.path);
      }

      for (const id of [...pendingAnchors, ...extraAnchors]) {
        const key = `${spineItem.path}#${id}`;
        if (!anchorSentenceIndex.has(key)) {
          anchorSentenceIndex.set(key, blockStart);
        }
      }
      pendingAnchors.length = 0;

      if (HEADING_TAGS.has(tag) && !spineHeadingByPath.has(spineItem.path)) {
        spineHeadingByPath.set(spineItem.path, normalized);
      }

      textChunks.push(...sentences);
    };

    const collectDescendantIds = (el: Element): string[] => {
      const ids: string[] = [];
      const selfId = el.getAttribute('id');
      if (selfId) ids.push(selfId);
      for (const child of Array.from(el.querySelectorAll('[id]'))) {
        const cid = child.getAttribute('id');
        if (cid) ids.push(cid);
      }
      return ids;
    };

    const walkChildrenWithInlineBuffer = (parent: Element) => {
      let inlineBuffer = '';
      const flushInline = () => {
        if (inlineBuffer.trim().length > 0) {
          recordExtractedBlock(inlineBuffer, 'p', []);
        }
        inlineBuffer = '';
      };

      for (const child of Array.from(parent.childNodes)) {
        if (child.nodeType === 3 /* TEXT_NODE */) {
          inlineBuffer += child.textContent || '';
        } else if (child.nodeType === 1 /* ELEMENT_NODE */) {
          const el = child as Element;
          const tag = el.localName.toLowerCase();
          if (BLOCK_TAGS.has(tag) || CONTAINER_TAGS.has(tag)) {
            flushInline();
            visitElement(el);
          } else {
            const elId = el.getAttribute('id');
            if (elId) pendingAnchors.push(elId);
            for (const nested of Array.from(el.querySelectorAll('[id]'))) {
              const nid = nested.getAttribute('id');
              if (nid) pendingAnchors.push(nid);
            }
            inlineBuffer += ` ${el.textContent || ''} `;
          }
        }
      }
      flushInline();
    };

    const visitElement = (el: Element) => {
      const elId = el.getAttribute('id');
      if (elId) pendingAnchors.push(elId);

      const tag = el.localName.toLowerCase();
      if (BLOCK_TAGS.has(tag)) {
        if (elementHasDescendantTag(el, BLOCK_TAGS)) {
          walkChildrenWithInlineBuffer(el);
        } else {
          recordExtractedBlock(el.textContent || '', tag, collectDescendantIds(el));
        }
        return;
      }

      if (CONTAINER_TAGS.has(tag)) {
        if (
          elementHasDirectChildTag(el, BLOCK_TAGS) ||
          elementHasDirectChildTag(el, CONTAINER_TAGS) ||
          elementHasDescendantTag(el, BLOCK_TAGS)
        ) {
          walkChildrenWithInlineBuffer(el);
        } else {
          recordExtractedBlock(el.textContent || '', tag, collectDescendantIds(el));
        }
        return;
      }

      for (const child of Array.from(el.children)) {
        visitElement(child);
      }
    };

    visitElement(root);
  }

  // Extract chapters from EPUB3 nav -> EPUB2 ncx -> fallback spine headings
  let chapters: ChapterInfo[] = [];

  const navItem = manifestItems.find((it) => it.properties.includes('nav'));
  if (navItem) {
    const navEntry = getZipEntry(zip, navItem.path);
    if (navEntry) {
      const navHtml = await navEntry.async('string');
      const rawNavEntries = parseNavTocEntries(navHtml, navItem.path);
      chapters = buildChaptersFromEntries(
        rawNavEntries,
        fileStartSentenceIndex,
        anchorSentenceIndex,
        textChunks.length,
      );
    }
  }

  if (chapters.length === 0) {
    const ncxItem =
      (spineTocId ? manifestById.get(spineTocId) : undefined) ||
      manifestItems.find(
        (it) =>
          it.mediaType === 'application/x-dtbncx+xml' ||
          it.path.toLowerCase().endsWith('.ncx'),
      );
    if (ncxItem) {
      const ncxEntry = getZipEntry(zip, ncxItem.path);
      if (ncxEntry) {
        const ncxXml = await ncxEntry.async('string');
        const rawNcxEntries = parseNcxTocEntries(ncxXml, ncxItem.path);
        chapters = buildChaptersFromEntries(
          rawNcxEntries,
          fileStartSentenceIndex,
          anchorSentenceIndex,
          textChunks.length,
        );
      }
    }
  }

  if (chapters.length === 0 && spinePathsWithText.length > 0 && textChunks.length > 0) {
    const fallbackEntries: RawTocEntry[] = spinePathsWithText.map((path, idx) => ({
      title: spineHeadingByPath.get(path) || `Chapter ${idx + 1}`,
      path,
      fragment: '',
      level: 0,
      order: idx,
    }));
    chapters = buildChaptersFromEntries(
      fallbackEntries,
      fileStartSentenceIndex,
      anchorSentenceIndex,
      textChunks.length,
    );
  }

  const now = Date.now();
  return {
    id: `doc-${now}-${Math.random().toString(36).slice(2, 8)}`,
    name: bookTitle,
    textChunks,
    thumbnail,
    lastReadIndex: 0,
    totalSentences: textChunks.length,
    addedAt: now,
    updatedAt: now,
    chapters,
    paragraphBreaks,
    sourceType: 'epub',
  };
}

/** Parse an EPUB File into a DocumentRecord. */
export async function extractEpubDocument(file: File): Promise<DocumentRecord> {
  const buffer = await file.arrayBuffer();
  return extractEpubFromBuffer(buffer, file.name);
}
