import React, { useCallback, useRef, useState } from 'react';
import {
  AlertCircle,
  BookPlus,
  CheckCircle2,
  FileText,
  Lock,
  Upload,
  X,
} from 'lucide-react';
import type { BookRecord } from '../../types';
import type { ImportProgress } from '../../books/importer';
import { useLibrary } from '../../context/LibraryContext';
import { useRouter } from '../../context/RouterContext';
import { formatBytes } from '../../utils/format';

interface ImportModalProps {
  open: boolean;
  onClose: () => void;
  initialFiles?: File[] | null;
}

export const ImportModal: React.FC<ImportModalProps> = ({
  open,
  onClose,
  initialFiles,
}) => {
  const { importFiles } = useLibrary();
  const { navigate } = useRouter();
  const inputRef = useRef<HTMLInputElement>(null);

  const [isDragging, setIsDragging] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const [progress, setProgress] = useState<ImportProgress | null>(null);
  const [addedBooks, setAddedBooks] = useState<BookRecord[]>([]);
  const [duplicateBooks, setDuplicateBooks] = useState<BookRecord[]>([]);
  const [errors, setErrors] = useState<string[]>([]);

  const handleFiles = useCallback(
    async (files: FileList | File[]) => {
      const list = Array.from(files);
      if (list.length === 0) return;
      setIsImporting(true);
      setErrors([]);
      setAddedBooks([]);
      setDuplicateBooks([]);

      const result = await importFiles(list, (p) => setProgress(p));
      setAddedBooks(result.added);
      setDuplicateBooks(result.duplicates);
      setErrors(result.errors);
      setIsImporting(false);
      setProgress(null);
    },
    [importFiles]
  );

  React.useEffect(() => {
    if (!open) {
      setIsDragging(false);
      setProgress(null);
      setAddedBooks([]);
      setDuplicateBooks([]);
      setErrors([]);
      return;
    }
    if (initialFiles && initialFiles.length > 0) {
      void handleFiles(initialFiles);
    }
  }, [open, initialFiles, handleFiles]);

  React.useEffect(() => {
    if (!open || isImporting) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, isImporting, onClose]);

  if (!open) return null;

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    if (e.dataTransfer.files?.length) {
      void handleFiles(e.dataTransfer.files);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/45 p-0 sm:p-6 backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="import-modal-title"
      onClick={onClose}
    >
      <div
        className="w-full sm:max-w-lg max-h-[90dvh] overflow-y-auto calm-scroll rounded-t-2xl sm:rounded-2xl border border-[var(--site-border)] bg-[var(--site-surface)] text-[var(--site-ink)] shadow-[var(--site-shadow-elevated)] p-4 sm:p-6 pb-safe"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2
              id="import-modal-title"
              className="font-editorial text-xl font-semibold tracking-tight"
            >
              Import Books
            </h2>
            <p className="mt-1 text-sm text-[var(--site-charcoal)]">
              Add EPUB or TXT files directly to your local shelf.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close import dialog"
            className="inline-flex min-h-[44px] min-w-[44px] sm:min-h-[36px] sm:min-w-[36px] items-center justify-center rounded-lg text-[var(--site-charcoal)] hover:bg-[var(--site-hover)] hover:text-[var(--site-ink)] transition-colors shrink-0"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div
          onDragOver={(e) => {
            e.preventDefault();
            setIsDragging(true);
          }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={onDrop}
          className={`mt-4 sm:mt-5 rounded-xl border-2 border-dashed p-5 sm:p-7 text-center transition-colors ${
            isDragging
              ? 'border-[var(--site-terracotta)] bg-[var(--site-hover)]'
              : 'border-[var(--site-border-strong)] bg-[var(--site-bg)]/60'
          }`}
        >
          <input
            ref={inputRef}
            type="file"
            accept=".epub,.txt,application/epub+zip,text/plain"
            multiple
            className="sr-only"
            onChange={(e) => {
              if (e.target.files?.length) {
                void handleFiles(e.target.files);
                e.target.value = '';
              }
            }}
          />

          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-[var(--site-elevated)] text-[var(--site-terracotta-strong)]">
            <Upload className="h-5 w-5" />
          </div>

          <p className="mt-3 text-sm font-medium">
            Drag and drop books here, or{' '}
            <button
              type="button"
              onClick={() => inputRef.current?.click()}
              disabled={isImporting}
              className="font-semibold text-[var(--site-terracotta-strong)] underline underline-offset-4 hover:opacity-80"
            >
              browse files
            </button>
          </p>
          <p className="mt-1.5 text-xs text-[var(--site-muted)]">
            Supports .epub and .txt up to 150 MB
          </p>
        </div>

        {isImporting && progress && (
          <div className="mt-4 rounded-xl border border-[var(--site-border)] bg-[var(--site-bg)] p-4">
            <div className="flex items-center justify-between text-xs font-medium">
              <span className="truncate pr-3">{progress.fileName}</span>
              <span className="text-[var(--site-charcoal)]">
                {progress.percent}%
              </span>
            </div>
            <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[var(--site-elevated)]">
              <div
                className="h-full bg-[var(--site-terracotta)] transition-all duration-200"
                style={{ width: `${progress.percent}%` }}
              />
            </div>
            <p className="mt-1.5 text-xs text-[var(--site-muted)]">
              {progress.stage}
            </p>
          </div>
        )}

        {errors.length > 0 && (
          <div
            role="alert"
            className="mt-4 rounded-xl border border-[var(--site-orange)]/35 bg-[var(--site-orange)]/10 p-3.5 text-sm text-[var(--site-ink)]"
          >
            <div className="flex items-start gap-2.5">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--site-orange)]" />
              <div className="space-y-1">
                {errors.map((err, i) => (
                  <p key={i} className="text-xs leading-relaxed">
                    {err}
                  </p>
                ))}
              </div>
            </div>
          </div>
        )}

        {addedBooks.length > 0 && (
          <div className="mt-4 space-y-2.5">
            <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-emerald-700 dark:text-emerald-400">
              <CheckCircle2 className="h-4 w-4" />
              <span>
                {addedBooks.length === 1
                  ? 'Book added to your library'
                  : `${addedBooks.length} books added to your library`}
              </span>
            </div>

            <div className="max-h-44 space-y-2 overflow-y-auto calm-scroll">
              {addedBooks.map((book) => (
                <div
                  key={book.id}
                  className="flex items-center justify-between gap-3 rounded-xl border border-[var(--site-border)] bg-[var(--site-bg)] px-3.5 py-2.5"
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <FileText className="h-4 w-4 shrink-0 text-[var(--site-terracotta-strong)]" />
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium">
                        {book.title}
                      </p>
                      <p className="truncate text-xs text-[var(--site-muted)]">
                        {book.author} · {book.format.toUpperCase()} ·{' '}
                        {formatBytes(book.fileSize)}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      navigate({ name: 'reader', bookId: book.id });
                    }}
                    className="shrink-0 rounded-lg bg-[var(--site-ink)] px-3 py-1.5 text-xs font-medium text-[var(--site-surface)] hover:opacity-90 transition-opacity"
                  >
                    Read now
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {duplicateBooks.length > 0 && (
          <div
            role="status"
            data-testid="duplicate-import-notice"
            className="mt-4 space-y-2.5"
          >
            <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-amber-700 dark:text-amber-300">
              <AlertCircle className="h-4 w-4" />
              <span>
                {duplicateBooks.length === 1
                  ? 'Already in your library — existing data preserved'
                  : `${duplicateBooks.length} files already in your library — existing data preserved`}
              </span>
            </div>

            <div className="max-h-40 space-y-2 overflow-y-auto calm-scroll">
              {duplicateBooks.map((book) => (
                <div
                  key={book.id}
                  className="flex items-center justify-between gap-3 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3.5 py-2.5"
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <FileText className="h-4 w-4 shrink-0 text-[var(--site-terracotta-strong)]" />
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium">
                        {book.title}
                      </p>
                      <p className="truncate text-xs text-[var(--site-muted)]">
                        {book.author} · {book.format.toUpperCase()} ·{' '}
                        {book.progress.percentage}% read
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      navigate({ name: 'reader', bookId: book.id });
                    }}
                    className="shrink-0 rounded-lg border border-[var(--site-border-strong)] bg-[var(--site-surface)] px-3 py-1.5 text-xs font-medium text-[var(--site-ink)] hover:bg-[var(--site-hover)] transition-colors"
                  >
                    Open book
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-[var(--site-border)] pt-4 text-xs text-[var(--site-muted)]">
          <span className="inline-flex items-center gap-1.5 min-w-0">
            <Lock className="h-3.5 w-3.5 shrink-0" />
            <span>Stored privately in IndexedDB on this device</span>
          </span>
          <button
            type="button"
            onClick={() => inputRef.current?.click()}
            disabled={isImporting}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--site-border-strong)] px-3 py-2 min-h-[40px] sm:min-h-0 font-medium text-[var(--site-ink)] hover:bg-[var(--site-hover)] transition-colors shrink-0"
          >
            <BookPlus className="h-3.5 w-3.5" />
            Choose file
          </button>
        </div>
      </div>
    </div>
  );
};
