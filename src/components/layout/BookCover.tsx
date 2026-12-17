import React from 'react';
import { BookOpen } from 'lucide-react';
import type { BookFormat } from '../../types';

interface BookCoverProps {
  title: string;
  author: string;
  coverDataUrl?: string;
  format?: BookFormat;
  size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl';
  className?: string;
  progressPercent?: number;
}

const SIZE_CLASSES: Record<NonNullable<BookCoverProps['size']>, string> = {
  xs: 'w-12 aspect-[2/3] rounded-[4px]',
  sm: 'w-16 aspect-[2/3] rounded-[5px]',
  md: 'w-full aspect-[2/3] rounded-[7px]',
  lg: 'w-40 sm:w-48 aspect-[2/3] rounded-[8px]',
  xl: 'w-48 sm:w-56 md:w-64 aspect-[2/3] rounded-[10px]',
};

export const BookCover: React.FC<BookCoverProps> = React.memo(({
  title,
  author,
  coverDataUrl,
  format,
  size = 'md',
  className = '',
  progressPercent,
}) => {
  return (
    <div
      className={`book-cover-frame overflow-hidden select-none bg-[var(--site-elevated)] border border-[var(--site-border)] ${SIZE_CLASSES[size]} ${className}`}
    >
      {coverDataUrl ? (
        <img
          src={coverDataUrl}
          alt={`Cover of ${title} by ${author}`}
          className="h-full w-full object-cover"
          loading="lazy"
        />
      ) : (
        <div className="flex h-full w-full flex-col justify-between p-3 text-[var(--site-ink)]">
          <span className="text-[10px] font-medium uppercase tracking-widest text-[var(--site-muted)]">
            {format ?? 'BOOK'}
          </span>
          <div>
            <p className="font-editorial text-sm font-semibold leading-snug line-clamp-3">
              {title}
            </p>
            <p className="mt-1 text-xs text-[var(--site-charcoal)] line-clamp-1">
              {author}
            </p>
          </div>
          <BookOpen className="h-4 w-4 text-[var(--site-terracotta)]" />
        </div>
      )}

      {typeof progressPercent === 'number' && progressPercent > 0 && (
        <div
          className="absolute inset-x-0 bottom-0 h-1 bg-black/15"
          aria-hidden="true"
        >
          <div
            className="h-full bg-[var(--site-terracotta)] transition-all duration-300"
            style={{ width: `${Math.min(100, Math.max(2, progressPercent))}%` }}
          />
        </div>
      )}
    </div>
  );
});
BookCover.displayName = 'BookCover';
