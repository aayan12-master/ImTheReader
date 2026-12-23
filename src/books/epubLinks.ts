export type EpubLinkClassification =
  | 'internal'
  | 'external'
  | 'other-scheme'
  | 'ignore';

export interface ResolvedEpubLink {
  spineHref: string;
  fragment?: string;
  displayTarget: string;
}

export interface EpubNavHistoryEntry {
  id: string;
  bookId: string;
  sourceCfi: string;
  sourceHref?: string;
  sourceFragment?: string;
  sourceLabel?: string;
  sourcePercentage?: number;
  targetHref: string;
  targetFragment?: string;
  createdAt: number;
}

export const MAX_NAV_HISTORY_DEPTH = 50;

/**
 * Classifies an EPUB `<a href>` value without mutating or opening anything.
 * Only relative / same-document / fragment links are treated as internal reading navigation.
 */
export function classifyEpubLinkHref(rawHref: string | null | undefined): EpubLinkClassification {
  if (!rawHref) return 'ignore';
  const trimmed = rawHref.trim();
  if (!trimmed) return 'ignore';

  // Protocol-relative external URL (e.g. //example.com/path)
  if (trimmed.startsWith('//')) return 'external';

  // Explicit URI scheme check (RFC 3986)
  const schemeMatch = trimmed.match(/^([a-z][a-z0-9+.-]*):/i);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme === 'http' || scheme === 'https') return 'external';
    return 'other-scheme';
  }

  return 'internal';
}

function normalizePosixPath(path: string): string {
  const isAbs = path.startsWith('/');
  const parts = path.split('/');
  const resolved: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (resolved.length > 0 && resolved[resolved.length - 1] !== '..') {
        resolved.pop();
      } else if (!isAbs) {
        resolved.push('..');
      }
      continue;
    }
    resolved.push(part);
  }
  const joined = resolved.join('/');
  return isAbs ? `/${joined}` : joined;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function dirnamePosix(path: string): string {
  const idx = path.lastIndexOf('/');
  if (idx === -1) return '';
  return path.slice(0, idx + 1);
}

function stripLeadingSlash(value: string): string {
  return value.replace(/^\/+/, '');
}

/**
 * Resolves an internal EPUB href (relative path, fragment-only `#id`, or path with `#fragment`)
 * against the active spine item href and the book's ordered spine href list.
 */
export function resolveEpubInternalHref(
  rawHref: string,
  currentSectionHref: string | undefined,
  spineHrefs: string[]
): ResolvedEpubLink | null {
  if (classifyEpubLinkHref(rawHref) !== 'internal') return null;
  const trimmed = rawHref.trim();

  const hashIdx = trimmed.indexOf('#');
  const rawPathPart = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const rawFragmentPart = hashIdx >= 0 ? trimmed.slice(hashIdx + 1) : '';
  const pathNoQuery = rawPathPart.split('?')[0];
  const fragment = rawFragmentPart ? safeDecode(rawFragmentPart) : undefined;

  // 1. Same-document fragment link (e.g. "#fn1", "#page-286")
  if (!pathNoQuery) {
    if (!currentSectionHref) return null;
    return {
      spineHref: currentSectionHref,
      fragment,
      displayTarget: fragment
        ? `${currentSectionHref}#${rawFragmentPart}`
        : currentSectionHref,
    };
  }

  // 2. Resolve path relative to active spine item's directory
  const baseDir = currentSectionHref ? dirnamePosix(currentSectionHref) : '';
  const candidateRaw = pathNoQuery.startsWith('/')
    ? stripLeadingSlash(normalizePosixPath(pathNoQuery))
    : stripLeadingSlash(normalizePosixPath(`${baseDir}${pathNoQuery}`));
  const candidateDecoded = safeDecode(candidateRaw);
  const targetClean = stripLeadingSlash(normalizePosixPath(pathNoQuery));
  const targetDecoded = safeDecode(targetClean);

  const matchSpine = (predicate: (href: string, decoded: string) => boolean): string | undefined =>
    spineHrefs.find((href) => {
      const normalized = stripLeadingSlash(normalizePosixPath(href.split('#')[0]));
      return predicate(normalized, safeDecode(normalized));
    });

  // Exact match on resolved relative path
  let matched =
    matchSpine((n, d) => n === candidateRaw || d === candidateDecoded) ??
    // Exact match on raw path (in case href was already OPF-root-relative)
    matchSpine((n, d) => n === targetClean || d === targetDecoded);

  // Suffix match when OPF prefixes differ (e.g. "/OEBPS/Text/ch12.xhtml" vs "Text/ch12.xhtml")
  if (!matched) {
    const suffixMatches = spineHrefs.filter((href) => {
      const normalized = stripLeadingSlash(normalizePosixPath(href.split('#')[0]));
      const decoded = safeDecode(normalized);
      return (
        normalized.endsWith(`/${candidateRaw}`) ||
        candidateRaw.endsWith(`/${normalized}`) ||
        decoded.endsWith(`/${candidateDecoded}`) ||
        candidateDecoded.endsWith(`/${decoded}`) ||
        normalized.endsWith(`/${targetClean}`) ||
        decoded.endsWith(`/${targetDecoded}`)
      );
    });
    if (suffixMatches.length === 1) {
      matched = suffixMatches[0];
    }
  }

  if (!matched) return null;

  return {
    spineHref: matched,
    fragment,
    displayTarget: fragment ? `${matched}#${rawFragmentPart}` : matched,
  };
}

/**
 * Normalizes an EPUB TOC item href (which may be relative to nav.xhtml/toc.ncx,
 * URL-encoded, or carry a #fragment) against the book's OPF-relative spine hrefs
 * so `rendition.display()` always receives a canonical spine target.
 */
export function resolveEpubTocHref(
  rawHref: string | undefined,
  navBaseHref: string | undefined,
  spineHrefs: string[]
): string {
  if (!rawHref) return '';
  const trimmed = rawHref.trim();
  if (!trimmed) return '';
  if (classifyEpubLinkHref(trimmed) !== 'internal') return trimmed;

  const normalizedNavBase = navBaseHref
    ? stripLeadingSlash(normalizePosixPath(navBaseHref))
    : undefined;
  const isKnownSpineHref = (href: string): boolean => {
    const clean = stripLeadingSlash(normalizePosixPath(href.split('#')[0]));
    const decoded = safeDecode(clean);
    return spineHrefs.some((s) => {
      const sc = stripLeadingSlash(normalizePosixPath(s.split('#')[0]));
      return sc === clean || safeDecode(sc) === decoded;
    });
  };
  const resolved = resolveEpubInternalHref(trimmed, normalizedNavBase, spineHrefs);
  if (resolved && isKnownSpineHref(resolved.spineHref)) {
    return resolved.displayTarget;
  }

  // Try without navBase directory (in case navHref was already OPF-relative)
  if (normalizedNavBase) {
    const direct = resolveEpubInternalHref(trimmed, undefined, spineHrefs);
    if (direct && isKnownSpineHref(direct.spineHref)) {
      return direct.displayTarget;
    }
  }

  return trimmed;
}

/**
 * Finds the DOM element targeted by a decoded fragment identifier,
 * supporting both modern `id` attributes and legacy HTML `<a name="...">` anchors.
 */
export function findFragmentTargetElement(
  doc: Document,
  rawOrDecodedFragment: string
): Element | null {
  if (!rawOrDecodedFragment) return null;
  const decoded = safeDecode(rawOrDecodedFragment);
  const direct = doc.getElementById(decoded) ?? doc.getElementById(rawOrDecodedFragment);
  if (direct) return direct;
  const named = doc.getElementsByName?.(decoded);
  if (named && named.length > 0) return named[0];
  return null;
}

export function pushNavHistory(
  stack: EpubNavHistoryEntry[],
  entry: EpubNavHistoryEntry,
  maxDepth = MAX_NAV_HISTORY_DEPTH
): EpubNavHistoryEntry[] {
  const next = [...stack, entry];
  if (next.length > maxDepth) {
    return next.slice(next.length - maxDepth);
  }
  return next;
}

export function popNavHistory(stack: EpubNavHistoryEntry[]): {
  entry: EpubNavHistoryEntry | null;
  rest: EpubNavHistoryEntry[];
} {
  if (stack.length === 0) return { entry: null, rest: stack };
  return {
    entry: stack[stack.length - 1],
    rest: stack.slice(0, stack.length - 1),
  };
}
