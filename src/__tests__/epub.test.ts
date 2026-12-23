import { describe, it, expect } from 'vitest';
import JSZip from 'jszip';
import { extractEpubFromBuffer } from '../epub';

const CONTAINER_XML = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

describe('src/epub.ts', () => {
  it('parses EPUB3 archive in OPF spine order with nav chapters, cover thumbnail, and clean paragraphs', async () => {
    const zip = new JSZip();
    zip.file('META-INF/container.xml', CONTAINER_XML);

    zip.file(
      'OEBPS/content.opf',
      `<?xml version="1.0" encoding="UTF-8"?>
      <package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
        <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
          <dc:title>Synthetic EPUB3 Book</dc:title>
        </metadata>
        <manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="cover" href="images/cover.png" media-type="image/png" properties="cover-image"/>
          <item id="ch2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>
          <item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
        </manifest>
        <spine>
          <itemref idref="ch1"/>
          <itemref idref="ch2"/>
        </spine>
      </package>`,
    );

    zip.file('OEBPS/images/cover.png', TINY_PNG_BASE64, { base64: true });

    zip.file(
      'OEBPS/nav.xhtml',
      `<?xml version="1.0" encoding="UTF-8"?>
      <html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
        <body>
          <nav epub:type="toc">
            <ol>
              <li><a href="text/ch1.xhtml">Chapter One</a></li>
              <li>
                <a href="text/ch2.xhtml#sec-a">Chapter Two</a>
                <ol>
                  <li><a href="text/ch2.xhtml#sec-b">Section B</a></li>
                </ol>
              </li>
            </ol>
          </nav>
        </body>
      </html>`,
    );

    zip.file(
      'OEBPS/text/ch1.xhtml',
      `<?xml version="1.0" encoding="UTF-8"?>
      <html xmlns="http://www.w3.org/1999/xhtml">
        <head><style>body { color: black; }</style></head>
        <body>
          <script>window.ignored = true;</script>
          <h1>Opening</h1>
          <p>First sentence here. Second sentence follows!</p>
        </body>
      </html>`,
    );

    zip.file(
      'OEBPS/text/ch2.xhtml',
      `<?xml version="1.0" encoding="UTF-8"?>
      <html xmlns="http://www.w3.org/1999/xhtml">
        <body>
          <h2 id="sec-a">Second Part</h2>
          <p>Third sentence in chapter two.</p>
          <p id="sec-b">Fourth sentence in section B.</p>
        </body>
      </html>`,
    );

    const buffer = await zip.generateAsync({ type: 'arraybuffer' });
    const doc = await extractEpubFromBuffer(buffer, 'fallback-name.epub');

    expect(doc.name).toBe('Synthetic EPUB3 Book');
    expect(doc.sourceType).toBe('epub');
    expect(doc.thumbnail).toMatch(/^data:image\/png;base64,/);

    // Spine order is ch1 then ch2 (even though manifest listed ch2 first),
    // and <script>/<style> content is excluded.
    expect(doc.textChunks).toEqual([
      'Opening',
      'First sentence here.',
      'Second sentence follows!',
      'Second Part',
      'Third sentence in chapter two.',
      'Fourth sentence in section B.',
    ]);
    expect(doc.totalSentences).toBe(6);
    expect(doc.paragraphBreaks).toEqual([0, 1, 3, 4, 5]);

    expect(doc.chapters).toEqual([
      { id: 'ch-1', title: 'Chapter One', startIndex: 0, endIndex: 3, level: 0 },
      { id: 'ch-2', title: 'Chapter Two', startIndex: 3, endIndex: 5, level: 0 },
      { id: 'ch-3', title: 'Section B', startIndex: 5, endIndex: 6, level: 1 },
    ]);
  });

  it('parses EPUB2 archive with NCX toc and falls back to HTML parsing when XHTML has <parsererror>', async () => {
    const zip = new JSZip();
    zip.file('META-INF/container.xml', CONTAINER_XML);

    zip.file(
      'OEBPS/content.opf',
      `<?xml version="1.0" encoding="UTF-8"?>
      <package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="uid">
        <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
          <dc:title>EPUB2 Classic</dc:title>
          <meta name="cover" content="cover-img"/>
        </metadata>
        <manifest>
          <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
          <item id="cover-img" href="cover.png" media-type="image/png"/>
          <item id="page1" href="part1.html" media-type="application/xhtml+xml"/>
          <item id="page2" href="part2.html" media-type="text/html"/>
        </manifest>
        <spine toc="ncx">
          <itemref idref="page1"/>
          <itemref idref="page2"/>
        </spine>
      </package>`,
    );

    zip.file('OEBPS/cover.png', TINY_PNG_BASE64, { base64: true });

    zip.file(
      'OEBPS/toc.ncx',
      `<?xml version="1.0" encoding="UTF-8"?>
      <ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
        <navMap>
          <navPoint id="np-1" playOrder="1">
            <navLabel><text>Part One</text></navLabel>
            <content src="part1.html"/>
          </navPoint>
          <navPoint id="np-2" playOrder="2">
            <navLabel><text>Part Two</text></navLabel>
            <content src="part2.html"/>
          </navPoint>
        </navMap>
      </ncx>`,
    );

    // Intentionally invalid XHTML (unclosed <br> and unescaped &) -> triggers HTML fallback
    zip.file(
      'OEBPS/part1.html',
      `<html><body><p>Alpha & Beta.<br>Gamma delta.</p></body></html>`,
    );
    zip.file(
      'OEBPS/part2.html',
      `<html><body><p>Epsilon zeta.</p></body></html>`,
    );

    const buffer = await zip.generateAsync({ type: 'arraybuffer' });
    const doc = await extractEpubFromBuffer(buffer, 'classic.epub');

    expect(doc.name).toBe('EPUB2 Classic');
    expect(doc.thumbnail).toMatch(/^data:image\/png;base64,/);
    expect(doc.textChunks).toEqual(['Alpha & Beta.', 'Gamma delta.', 'Epsilon zeta.']);
    expect(doc.chapters).toEqual([
      { id: 'ch-1', title: 'Part One', startIndex: 0, endIndex: 2, level: 0 },
      { id: 'ch-2', title: 'Part Two', startIndex: 2, endIndex: 3, level: 0 },
    ]);
  });

  it('throws on invalid archive missing an OPF package document', async () => {
    const zip = new JSZip();
    zip.file('readme.txt', 'Not an EPUB');
    const buffer = await zip.generateAsync({ type: 'arraybuffer' });

    await expect(extractEpubFromBuffer(buffer, 'broken.epub')).rejects.toThrow(
      /missing OPF package/i,
    );
  });
});
