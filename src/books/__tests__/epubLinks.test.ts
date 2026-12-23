import { describe, expect, it } from 'vitest';
import {
  MAX_NAV_HISTORY_DEPTH,
  classifyEpubLinkHref,
  popNavHistory,
  pushNavHistory,
  resolveEpubInternalHref,
  resolveEpubTocHref,
  type EpubNavHistoryEntry,
} from '../epubLinks';

function makeEntry(id: string, sourceCfi: string): EpubNavHistoryEntry {
  return {
    id,
    bookId: 'book-1',
    sourceCfi,
    sourceHref: 'OEBPS/ch1.xhtml',
    sourceLabel: 'Chapter 1',
    sourcePercentage: 12,
    targetHref: 'OEBPS/ch2.xhtml',
    targetFragment: 'page-286',
    createdAt: Date.now(),
  };
}

describe('epubLinks — classification, relative resolution, and history stack', () => {
  it('classifies internal, external, other-scheme, and empty hrefs accurately', () => {
    expect(classifyEpubLinkHref('#fn1')).toBe('internal');
    expect(classifyEpubLinkHref('ch12.xhtml#page-286')).toBe('internal');
    expect(classifyEpubLinkHref('../Text/notes.xhtml#endnote-3')).toBe('internal');
    expect(classifyEpubLinkHref('/OEBPS/ch2.xhtml')).toBe('internal');

    expect(classifyEpubLinkHref('https://example.com/page')).toBe('external');
    expect(classifyEpubLinkHref('http://example.org')).toBe('external');
    expect(classifyEpubLinkHref('//cdn.example.com/file')).toBe('external');

    expect(classifyEpubLinkHref('mailto:author@example.com')).toBe('other-scheme');
    expect(classifyEpubLinkHref('tel:+15551234567')).toBe('other-scheme');
    expect(classifyEpubLinkHref('javascript:alert(1)')).toBe('other-scheme');
    expect(classifyEpubLinkHref('data:text/plain,hi')).toBe('other-scheme');

    expect(classifyEpubLinkHref('')).toBe('ignore');
    expect(classifyEpubLinkHref('   ')).toBe('ignore');
    expect(classifyEpubLinkHref(null)).toBe('ignore');
  });

  it('resolves same-document fragments, relative subdirectories, parent paths, and encoded ids', () => {
    const spineHrefs = [
      'OEBPS/Text/ch1.xhtml',
      'OEBPS/Text/ch2.xhtml',
      'OEBPS/Notes/endnotes.xhtml',
      'OEBPS/Appendix/page%20ref.xhtml',
    ];

    expect(
      resolveEpubInternalHref('#fn1', 'OEBPS/Text/ch1.xhtml', spineHrefs)
    ).toEqual({
      spineHref: 'OEBPS/Text/ch1.xhtml',
      fragment: 'fn1',
      displayTarget: 'OEBPS/Text/ch1.xhtml#fn1',
    });

    expect(
      resolveEpubInternalHref('ch2.xhtml#page-286', 'OEBPS/Text/ch1.xhtml', spineHrefs)
    ).toEqual({
      spineHref: 'OEBPS/Text/ch2.xhtml',
      fragment: 'page-286',
      displayTarget: 'OEBPS/Text/ch2.xhtml#page-286',
    });

    expect(
      resolveEpubInternalHref(
        '../Notes/endnotes.xhtml#note%204',
        'OEBPS/Text/ch1.xhtml',
        spineHrefs
      )
    ).toEqual({
      spineHref: 'OEBPS/Notes/endnotes.xhtml',
      fragment: 'note 4',
      displayTarget: 'OEBPS/Notes/endnotes.xhtml#note%204',
    });

    expect(
      resolveEpubInternalHref(
        '../Appendix/page ref.xhtml#p286',
        'OEBPS/Text/ch1.xhtml',
        spineHrefs
      )
    ).toEqual({
      spineHref: 'OEBPS/Appendix/page%20ref.xhtml',
      fragment: 'p286',
      displayTarget: 'OEBPS/Appendix/page%20ref.xhtml#p286',
    });

    // External/mailto hrefs return null
    expect(
      resolveEpubInternalHref('https://example.com', 'OEBPS/Text/ch1.xhtml', spineHrefs)
    ).toBeNull();
    expect(
      resolveEpubInternalHref('mailto:test@example.com', 'OEBPS/Text/ch1.xhtml', spineHrefs)
    ).toBeNull();

    // Unknown missing spine target returns null safely
    expect(
      resolveEpubInternalHref('does-not-exist.xhtml#x', 'OEBPS/Text/ch1.xhtml', spineHrefs)
    ).toBeNull();
  });

  it('pushes and pops nested history entries LIFO and caps depth safely', () => {
    let stack: EpubNavHistoryEntry[] = [];
    stack = pushNavHistory(stack, makeEntry('1', 'epubcfi(/6/2!/4/2/1:0)'));
    stack = pushNavHistory(stack, makeEntry('2', 'epubcfi(/6/4!/4/6/1:12)'));
    stack = pushNavHistory(stack, makeEntry('3', 'epubcfi(/6/6!/4/8/1:4)'));

    expect(stack).toHaveLength(3);

    const first = popNavHistory(stack);
    expect(first.entry?.id).toBe('3');
    expect(first.entry?.sourceCfi).toBe('epubcfi(/6/6!/4/8/1:4)');

    const second = popNavHistory(first.rest);
    expect(second.entry?.id).toBe('2');

    const third = popNavHistory(second.rest);
    expect(third.entry?.id).toBe('1');
    expect(third.rest).toHaveLength(0);

    const empty = popNavHistory(third.rest);
    expect(empty.entry).toBeNull();
    expect(empty.rest).toHaveLength(0);

    // Depth cap
    let deep: EpubNavHistoryEntry[] = [];
    for (let i = 0; i < MAX_NAV_HISTORY_DEPTH + 10; i++) {
      deep = pushNavHistory(deep, makeEntry(`e-${i}`, `epubcfi(/6/2!/4/${i})`));
    }
    expect(deep).toHaveLength(MAX_NAV_HISTORY_DEPTH);
    expect(deep[0].id).toBe('e-10');
    expect(deep[deep.length - 1].id).toBe(`e-${MAX_NAV_HISTORY_DEPTH + 9}`);
  });

  it('normalizes TOC hrefs relative to nested nav/ncx directories and OPF spine', () => {
    const spineHrefs = [
      'Text/chapter%201.xhtml',
      'Text/chapter%2010.xhtml',
    ];
    expect(
      resolveEpubTocHref('../Text/chapter%2010.xhtml#sub-10', 'toc/nav.xhtml', spineHrefs)
    ).toBe('Text/chapter%2010.xhtml#sub-10');
    expect(
      resolveEpubTocHref('Text/chapter 1.xhtml', 'toc/nav.xhtml', spineHrefs)
    ).toBe('Text/chapter%201.xhtml');
    expect(resolveEpubTocHref('   ', 'toc/nav.xhtml', spineHrefs)).toBe('');
    expect(
      resolveEpubTocHref('https://example.org/help', 'toc/nav.xhtml', spineHrefs)
    ).toBe('https://example.org/help');
    // Bare #fragment when nav.xhtml is not in spineHrefs must stay #fragment (not toc/nav.xhtml#sec-1)
    expect(resolveEpubTocHref('#sec-1', 'toc/nav.xhtml', spineHrefs)).toBe(
      '#sec-1'
    );
  });
});
