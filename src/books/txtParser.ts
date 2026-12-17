import type { SearchMatch } from '../types';

export interface ParsedTxtChapter {
  index: number;
  title: string;
  paragraphs: string[];
  rawText: string;
  wordCount: number;
  charOffsetStart: number;
}

export interface ParsedTxtBook {
  title: string;
  chapters: ParsedTxtChapter[];
  totalWords: number;
  estimatedMinutes: number;
  excerpt: string;
}

const HEADING_PATTERN =
  /^(?:chapter\s+(?:[ivxlcdm]+|\d+)(?:[:.\s-].*)?|part\s+(?:[ivxlcdm]+|\d+|one|two|three|four|five)(?:[:.\s-].*)?|book\s+(?:[ivxlcdm]+|\d+)(?:[:.\s-].*)?|prologue|epilogue|preface|introduction|afterword|#[#\s]*\S.+|[IVXLCDM]{1,6}\.\s+[A-Z].{1,60})$/i;

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

function splitParagraphs(block: string): string[] {
  const normalized = block.trim();
  if (!normalized) return [];
  const rawParagraphs = normalized
    .split(/\n\s*\n+/)
    .map((p) => p.replace(/\s*\n\s*/g, ' ').trim())
    .filter(Boolean);
  return rawParagraphs;
}

export function parseTxtBook(
  rawInput: string,
  fallbackTitle = 'Untitled Text'
): ParsedTxtBook {
  const cleaned = rawInput.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  if (!cleaned) {
    return {
      title: fallbackTitle,
      chapters: [
        {
          index: 0,
          title: 'Beginning',
          paragraphs: ['This text document appears to be empty.'],
          rawText: 'This text document appears to be empty.',
          wordCount: 7,
          charOffsetStart: 0,
        },
      ],
      totalWords: 7,
      estimatedMinutes: 1,
      excerpt: 'Empty text document.',
    };
  }

  const lines = cleaned.split('\n');
  let detectedTitle = fallbackTitle;
  let contentStartLine = 0;

  // Check if opening lines look like a clean title block
  const firstNonEmptyIdx = lines.findIndex((l) => l.trim().length > 0);
  if (firstNonEmptyIdx >= 0) {
    const firstLine = lines[firstNonEmptyIdx].trim();
    if (
      firstLine.startsWith('# ') &&
      firstLine.length < 90 &&
      lines[firstNonEmptyIdx + 1]?.trim() === ''
    ) {
      detectedTitle = firstLine.replace(/^#\s+/, '').trim();
      contentStartLine = firstNonEmptyIdx + 1;
    }
  }

  const rawSections: Array<{ title: string; bodyLines: string[] }> = [];
  let currentTitle = 'Opening';
  let currentBody: string[] = [];

  for (let i = contentStartLine; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    const prevBlank = i === 0 || lines[i - 1].trim() === '';
    const nextBlank = i === lines.length - 1 || lines[i + 1].trim() === '';

    const isHeading =
      trimmed.length > 0 &&
      trimmed.length <= 96 &&
      prevBlank &&
      nextBlank &&
      HEADING_PATTERN.test(trimmed);

    if (isHeading) {
      if (currentBody.some((l) => l.trim().length > 0)) {
        rawSections.push({ title: currentTitle, bodyLines: currentBody });
      }
      currentTitle = trimmed.replace(/^#+\s*/, '');
      currentBody = [];
    } else {
      currentBody.push(line);
    }
  }

  if (currentBody.some((l) => l.trim().length > 0)) {
    rawSections.push({ title: currentTitle, bodyLines: currentBody });
  }

  // Fallback chunking if a plain text file has no explicit headings and is long
  const finalSections: Array<{ title: string; paragraphs: string[] }> = [];
  if (rawSections.length <= 1) {
    const allParagraphs = splitParagraphs(
      (rawSections[0]?.bodyLines ?? lines).join('\n')
    );
    const totalW = allParagraphs.reduce((acc, p) => acc + countWords(p), 0);
    if (totalW > 2800 && allParagraphs.length > 12) {
      let chunkParagraphs: string[] = [];
      let chunkWords = 0;
      let sectionNum = 1;
      for (const p of allParagraphs) {
        chunkParagraphs.push(p);
        chunkWords += countWords(p);
        if (chunkWords >= 1800) {
          finalSections.push({
            title: `Section ${sectionNum}`,
            paragraphs: chunkParagraphs,
          });
          sectionNum += 1;
          chunkParagraphs = [];
          chunkWords = 0;
        }
      }
      if (chunkParagraphs.length > 0) {
        finalSections.push({
          title: `Section ${sectionNum}`,
          paragraphs: chunkParagraphs,
        });
      }
    } else {
      finalSections.push({
        title: rawSections[0]?.title || 'Full Text',
        paragraphs:
          allParagraphs.length > 0 ? allParagraphs : [cleaned.slice(0, 5000)],
      });
    }
  } else {
    for (const sec of rawSections) {
      const paragraphs = splitParagraphs(sec.bodyLines.join('\n'));
      if (paragraphs.length > 0) {
        finalSections.push({ title: sec.title, paragraphs });
      }
    }
  }

  let runningOffset = 0;
  const chapters: ParsedTxtChapter[] = finalSections.map((sec, idx) => {
    const rawText = sec.paragraphs.join('\n\n');
    const wordCount = countWords(rawText);
    const chapter: ParsedTxtChapter = {
      index: idx,
      title: sec.title,
      paragraphs: sec.paragraphs,
      rawText,
      wordCount,
      charOffsetStart: runningOffset,
    };
    runningOffset += rawText.length + 2;
    return chapter;
  });

  const totalWords = chapters.reduce((acc, c) => acc + c.wordCount, 0);
  const estimatedMinutes = Math.max(1, Math.round(totalWords / 220));
  const firstPara = chapters[0]?.paragraphs[0] ?? '';
  const excerpt =
    firstPara.length > 260 ? `${firstPara.slice(0, 257).trim()}…` : firstPara;

  return {
    title: detectedTitle,
    chapters,
    totalWords,
    estimatedMinutes,
    excerpt,
  };
}

export function searchTxtChapters(
  chapters: ParsedTxtChapter[],
  query: string,
  limit = 60
): SearchMatch[] {
  const needle = query.trim().toLowerCase();
  if (needle.length < 2) return [];

  const matches: SearchMatch[] = [];

  for (const chapter of chapters) {
    let searchFrom = 0;
    const lowerRaw = chapter.rawText.toLowerCase();

    while (searchFrom < lowerRaw.length && matches.length < limit) {
      const idx = lowerRaw.indexOf(needle, searchFrom);
      if (idx === -1) break;

      const start = Math.max(0, idx - 48);
      const end = Math.min(chapter.rawText.length, idx + needle.length + 72);
      const prefix = start > 0 ? '…' : '';
      const suffix = end < chapter.rawText.length ? '…' : '';
      const excerpt = `${prefix}${chapter.rawText
        .slice(start, end)
        .replace(/\n+/g, ' ')}${suffix}`;

      matches.push({
        id: `txt-${chapter.index}-${idx}`,
        excerpt,
        locationLabel: chapter.title,
        chapterIndex: chapter.index,
        charOffset: idx,
      });

      searchFrom = idx + needle.length;
    }

    if (matches.length >= limit) break;
  }

  return matches;
}
