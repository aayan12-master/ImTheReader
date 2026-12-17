export interface CoverPalette {
  bg: string;
  fg: string;
  accent: string;
  pattern: 'arch' | 'lines' | 'circle' | 'frame' | 'horizon';
}

const PALETTES: CoverPalette[] = [
  { bg: '#EEDFD0', fg: '#090908', accent: '#C4867B', pattern: 'arch' },
  { bg: '#1F1D1B', fg: '#F5EDE3', accent: '#C4867B', pattern: 'frame' },
  { bg: '#2C372F', fg: '#EFF3EC', accent: '#C99EA1', pattern: 'circle' },
  { bg: '#C4867B', fg: '#FAF4EE', accent: '#090908', pattern: 'lines' },
  { bg: '#E5DBD3', fg: '#26221F', accent: '#9591DA', pattern: 'horizon' },
  { bg: '#3E3631', fg: '#F3E7D9', accent: '#D24A22', pattern: 'arch' },
  { bg: '#F4ECE2', fg: '#191715', accent: '#57504A', pattern: 'frame' },
];

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function hashString(input: string): number {
  let hash = 0;
  for (let i = 0; i < input.length; i++) {
    hash = (hash << 5) - hash + input.charCodeAt(i);
    hash |= 0;
  }
  return Math.abs(hash);
}

function wrapTitle(title: string, maxCharsPerLine = 16, maxLines = 4): string[] {
  const words = title.trim().split(/\s+/);
  const lines: string[] = [];
  let current = '';

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= maxCharsPerLine) {
      current = candidate;
    } else {
      if (current) lines.push(current);
      current = word.length > maxCharsPerLine ? word.slice(0, maxCharsPerLine - 1) + '…' : word;
    }
    if (lines.length >= maxLines) break;
  }
  if (current && lines.length < maxLines) {
    lines.push(current);
  }
  return lines.length > 0 ? lines : ['Untitled'];
}

export function pickCoverPalette(seed: string): CoverPalette {
  return PALETTES[hashString(seed) % PALETTES.length];
}

export function generateEditorialCoverSvg(params: {
  title: string;
  author: string;
  category?: string;
  palette?: CoverPalette;
}): string {
  const palette = params.palette ?? pickCoverPalette(`${params.title}:${params.author}`);
  const titleLines = wrapTitle(params.title, 15, 4);
  const category = (params.category ?? 'LIBRARY EDITION').toUpperCase().slice(0, 24);
  const authorText = params.author.trim().slice(0, 34);

  let motif = '';
  switch (palette.pattern) {
    case 'arch':
      motif = `
        <path d="M90 360 V250 C90 190 210 190 210 250 V360" fill="none" stroke="${palette.accent}" stroke-width="2" opacity="0.72"/>
        <circle cx="150" cy="245" r="22" fill="${palette.accent}" opacity="0.22"/>
      `;
      break;
    case 'circle':
      motif = `
        <circle cx="150" cy="276" r="54" fill="${palette.accent}" opacity="0.24"/>
        <circle cx="150" cy="276" r="32" fill="none" stroke="${palette.accent}" stroke-width="1.75" opacity="0.78"/>
      `;
      break;
    case 'lines':
      motif = `
        <line x1="42" y1="242" x2="258" y2="242" stroke="${palette.accent}" stroke-width="1.5" opacity="0.45"/>
        <line x1="42" y1="258" x2="258" y2="258" stroke="${palette.accent}" stroke-width="1.5" opacity="0.45"/>
        <line x1="42" y1="274" x2="196" y2="274" stroke="${palette.accent}" stroke-width="2" opacity="0.8"/>
      `;
      break;
    case 'horizon':
      motif = `
        <path d="M40 296 Q150 244 260 296" fill="none" stroke="${palette.accent}" stroke-width="2" opacity="0.85"/>
        <circle cx="150" cy="252" r="14" fill="${palette.accent}" opacity="0.75"/>
      `;
      break;
    case 'frame':
    default:
      motif = `
        <rect x="44" y="218" width="212" height="142" rx="4" fill="none" stroke="${palette.accent}" stroke-width="1.5" opacity="0.55"/>
        <rect x="134" y="274" width="32" height="32" transform="rotate(45 150 290)" fill="${palette.accent}" opacity="0.35"/>
      `;
      break;
  }

  const titleSvg = titleLines
    .map((line, idx) => {
      const y = 96 + idx * 32;
      return `<text x="34" y="${y}" font-family="Georgia, 'Times New Roman', serif" font-size="25" font-weight="600" fill="${palette.fg}" letter-spacing="-0.3">${escapeXml(line)}</text>`;
    })
    .join('');

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 450" width="300" height="450">
  <rect width="300" height="450" fill="${palette.bg}"/>
  <rect x="16" y="16" width="268" height="418" fill="none" stroke="${palette.fg}" stroke-opacity="0.14" stroke-width="1"/>
  <text x="34" y="50" font-family="system-ui, -apple-system, sans-serif" font-size="9.5" font-weight="600" letter-spacing="2.2" fill="${palette.fg}" opacity="0.6">${escapeXml(category)}</text>
  <line x1="34" y1="62" x2="72" y2="62" stroke="${palette.accent}" stroke-width="2"/>
  ${titleSvg}
  ${motif}
  <line x1="34" y1="390" x2="266" y2="390" stroke="${palette.fg}" stroke-opacity="0.16" stroke-width="1"/>
  <text x="34" y="414" font-family="system-ui, -apple-system, sans-serif" font-size="12" font-weight="500" fill="${palette.fg}" opacity="0.82">${escapeXml(authorText)}</text>
</svg>`;
}

export function generateEditorialCoverDataUrl(params: {
  title: string;
  author: string;
  category?: string;
  palette?: CoverPalette;
}): string {
  const svg = generateEditorialCoverSvg(params);
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
