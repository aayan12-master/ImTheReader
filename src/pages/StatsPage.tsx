import React, { useMemo, useState } from 'react';
import { BookOpen, CheckCircle2, Clock, Plus, Target } from 'lucide-react';
import { useLibrary } from '../context/LibraryContext';
import { useTheme } from '../context/ThemeContext';
import { useRouter } from '../context/RouterContext';
import { formatDurationMinutes, getLocalDateKey } from '../utils/format';

const STATS_DAY_FORMATTER = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
});
const STATS_MONTH_FORMATTER = new Intl.DateTimeFormat(undefined, {
  month: 'short',
});

export const StatsPage: React.FC = () => {
  const { books, sessions, logManualSession } = useLibrary();
  const { settings, updateGoals } = useTheme();
  const { navigate } = useRouter();

  const [manualBookId, setManualBookId] = useState<string>('');
  const [manualMinutes, setManualMinutes] = useState<number>(20);
  const [loggedSuccess, setLoggedSuccess] = useState(false);

  const completedBooks = useMemo(
    () => books.filter((b) => b.status === 'completed'),
    [books]
  );
  const inProgressBooks = useMemo(
    () => books.filter((b) => b.status === 'currently_reading'),
    [books]
  );
  const totalReadingSeconds = useMemo(
    () => sessions.reduce((sum, s) => sum + s.seconds, 0),
    [sessions]
  );

  // Build 14-day daily activity series
  const dailySeries = useMemo(() => {
    const minutesByDate = new Map<string, number>();
    sessions.forEach((s) => {
      minutesByDate.set(
        s.dateKey,
        (minutesByDate.get(s.dateKey) ?? 0) + s.seconds / 60
      );
    });

    const days: Array<{
      dateKey: string;
      shortLabel: string;
      dayNumber: string;
      minutes: number;
    }> = [];

    const today = new Date();
    for (let i = 13; i >= 0; i--) {
      const d = new Date(today);
      d.setDate(today.getDate() - i);
      const key = getLocalDateKey(d);
      days.push({
        dateKey: key,
        shortLabel: STATS_DAY_FORMATTER.format(d),
        dayNumber: String(d.getDate()),
        minutes: Math.round(minutesByDate.get(key) ?? 0),
      });
    }
    return days;
  }, [sessions]);

  // Build 6-month history series
  const monthlySeries = useMemo(() => {
    const minutesByMonth = new Map<string, number>();
    sessions.forEach((s) => {
      const monthKey = s.dateKey.slice(0, 7); // YYYY-MM
      minutesByMonth.set(
        monthKey,
        (minutesByMonth.get(monthKey) ?? 0) + s.seconds / 60
      );
    });

    const months: Array<{
      monthKey: string;
      label: string;
      minutes: number;
    }> = [];
    const now = new Date();
    for (let i = 5; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(
        2,
        '0'
      )}`;
      months.push({
        monthKey: key,
        label: STATS_MONTH_FORMATTER.format(d),
        minutes: Math.round(minutesByMonth.get(key) ?? 0),
      });
    }
    return months;
  }, [sessions]);

  const todayMinutes = dailySeries[dailySeries.length - 1]?.minutes ?? 0;
  const maxDailyVal = Math.max(
    settings.goals.dailyMinutes,
    ...dailySeries.map((d) => d.minutes),
    10
  );
  const maxMonthlyVal = Math.max(...monthlySeries.map((m) => m.minutes), 30);

  const selectedBook = manualBookId || books[0]?.id || '';

  const handleManualLog = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedBook || manualMinutes <= 0) return;
    await logManualSession(selectedBook, manualMinutes);
    setLoggedSuccess(true);
    window.setTimeout(() => setLoggedSuccess(false), 2500);
  };

  return (
    <div className="page-container space-y-9">
      <header className="border-b border-[var(--site-border)] pb-5">
        <h1 className="font-editorial text-2xl sm:text-3xl font-semibold tracking-tight">
          Reading Statistics
        </h1>
        <p className="mt-1 text-sm text-[var(--site-charcoal)]">
          A calm chronicle of time spent with your books—measured automatically
          whenever you read.
        </p>
      </header>

      {/* Summary Cards */}
      <section className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4 min-w-0">
        <div className="min-w-0 rounded-2xl border border-[var(--site-border)] bg-[var(--site-surface)] p-3.5 sm:p-5">
          <div className="flex items-center justify-between gap-1 text-xs text-[var(--site-muted)] min-w-0">
            <span className="truncate">Books Completed</span>
            <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--site-terracotta-strong)]" />
          </div>
          <p className="mt-2 sm:mt-3 font-editorial text-2xl sm:text-3xl font-semibold tabular-nums truncate">
            {completedBooks.length}
          </p>
          <p className="mt-1 text-xs text-[var(--site-charcoal)] truncate">
            Goal: {settings.goals.yearlyBooks} this year
          </p>
        </div>

        <div className="min-w-0 rounded-2xl border border-[var(--site-border)] bg-[var(--site-surface)] p-3.5 sm:p-5">
          <div className="flex items-center justify-between gap-1 text-xs text-[var(--site-muted)] min-w-0">
            <span className="truncate">Total Time</span>
            <Clock className="h-4 w-4 shrink-0 text-[var(--site-terracotta-strong)]" />
          </div>
          <p className="mt-2 sm:mt-3 font-editorial text-2xl sm:text-3xl font-semibold tabular-nums truncate">
            {totalReadingSeconds > 0
              ? formatDurationMinutes(totalReadingSeconds)
              : '0m'}
          </p>
          <p className="mt-1 text-xs text-[var(--site-charcoal)] truncate">
            Across {sessions.length}{' '}
            {sessions.length === 1 ? 'session' : 'sessions'}
          </p>
        </div>

        <div className="min-w-0 rounded-2xl border border-[var(--site-border)] bg-[var(--site-surface)] p-3.5 sm:p-5">
          <div className="flex items-center justify-between gap-1 text-xs text-[var(--site-muted)] min-w-0">
            <span className="truncate">Today’s Reading</span>
            <Target className="h-4 w-4 shrink-0 text-[var(--site-terracotta-strong)]" />
          </div>
          <p className="mt-2 sm:mt-3 font-editorial text-2xl sm:text-3xl font-semibold tabular-nums truncate">
            {todayMinutes}m
          </p>
          <p className="mt-1 text-xs text-[var(--site-charcoal)] truncate">
            Daily target: {settings.goals.dailyMinutes}m
          </p>
        </div>

        <div className="min-w-0 rounded-2xl border border-[var(--site-border)] bg-[var(--site-surface)] p-3.5 sm:p-5">
          <div className="flex items-center justify-between gap-1 text-xs text-[var(--site-muted)] min-w-0">
            <span className="truncate">In Progress</span>
            <BookOpen className="h-4 w-4 shrink-0 text-[var(--site-terracotta-strong)]" />
          </div>
          <p className="mt-2 sm:mt-3 font-editorial text-2xl sm:text-3xl font-semibold tabular-nums truncate">
            {inProgressBooks.length}
          </p>
          <p className="mt-1 text-xs text-[var(--site-charcoal)] truncate">
            {books.length} total on shelf
          </p>
        </div>
      </section>

      {/* Charts Row */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-6 min-w-0">
        {/* Daily Activity (14 Days) */}
        <div className="lg:col-span-7 min-w-0 rounded-2xl border border-[var(--site-border)] bg-[var(--site-surface)] p-4 sm:p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
            <div className="min-w-0">
              <h2 className="font-editorial text-lg font-semibold">
                Daily Reading Activity
              </h2>
              <p className="text-xs text-[var(--site-muted)]">
                Minutes read over the past 14 days (dashed line = daily goal)
              </p>
            </div>
            <span className="text-xs font-medium text-[var(--site-charcoal)] shrink-0">
              Goal {settings.goals.dailyMinutes}m
            </span>
          </div>

          <div className="relative pt-2 sm:pt-4 min-w-0">
            <svg
              viewBox="0 0 560 184"
              className="w-full max-w-full h-40 sm:h-44 block"
              role="img"
              aria-label="14-day reading minutes bar chart"
            >
              {/* Daily goal reference line */}
              {(() => {
                const goalY =
                  154 - (settings.goals.dailyMinutes / maxDailyVal) * 126;
                return (
                  <line
                    x1={0}
                    x2={560}
                    y1={goalY}
                    y2={goalY}
                    stroke="var(--site-terracotta)"
                    strokeDasharray="4 4"
                    strokeWidth="1.5"
                    opacity="0.7"
                  />
                );
              })()}

              {dailySeries.map((day, idx) => {
                const barW = 24;
                const gap = 16;
                const x = idx * (barW + gap) + 6;
                const h = Math.max(
                  day.minutes > 0 ? 6 : 2,
                  (day.minutes / maxDailyVal) * 126
                );
                const y = 154 - h;
                const metGoal = day.minutes >= settings.goals.dailyMinutes;

                return (
                  <g key={day.dateKey}>
                    <title>
                      {day.shortLabel}: {day.minutes} min
                    </title>
                    <rect
                      x={x}
                      y={y}
                      width={barW}
                      height={h}
                      rx={5}
                      fill={
                        day.minutes === 0
                          ? 'var(--site-elevated)'
                          : metGoal
                          ? 'var(--site-terracotta-strong)'
                          : 'var(--site-terracotta)'
                      }
                      opacity={day.minutes === 0 ? 0.65 : 0.92}
                    />
                    {day.minutes > 0 && (
                      <text
                        x={x + barW / 2}
                        y={Math.max(16, y - 6)}
                        textAnchor="middle"
                        fontSize="12.5"
                        fontWeight="500"
                        fill="var(--site-charcoal)"
                      >
                        {day.minutes}
                      </text>
                    )}
                    {idx % 2 === 0 && (
                      <text
                        x={x + barW / 2}
                        y={174}
                        textAnchor="middle"
                        fontSize="12"
                        fill="var(--site-muted)"
                      >
                        {day.dayNumber}
                      </text>
                    )}
                  </g>
                );
              })}
            </svg>
            {dailySeries.every((d) => d.minutes === 0) && (
              <p className="mt-1 text-center text-xs text-[var(--site-muted)]">
                Open any book to begin tracking daily reading minutes.
              </p>
            )}
          </div>
        </div>

        {/* Monthly Reading History */}
        <div className="lg:col-span-5 min-w-0 rounded-2xl border border-[var(--site-border)] bg-[var(--site-surface)] p-4 sm:p-6 space-y-4">
          <div>
            <h2 className="font-editorial text-lg font-semibold">
              Monthly Reading History
            </h2>
            <p className="text-xs text-[var(--site-muted)]">
              Total minutes across the last six months
            </p>
          </div>

          <div className="space-y-3 pt-2">
            {monthlySeries.map((m) => {
              const pct = Math.round((m.minutes / maxMonthlyVal) * 100);
              return (
                <div key={m.monthKey} className="space-y-1">
                  <div className="flex justify-between text-xs">
                    <span className="font-medium">{m.label}</span>
                    <span className="tabular-nums text-[var(--site-charcoal)]">
                      {m.minutes} min
                    </span>
                  </div>
                  <div className="h-2 w-full rounded-full bg-[var(--site-elevated)] overflow-hidden">
                    <div
                      className="h-full rounded-full bg-[var(--site-periwinkle)] transition-all duration-300"
                      style={{ width: `${Math.max(m.minutes > 0 ? 4 : 0, pct)}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </section>

      {/* Reading Goals + Log Offline Session + Current Progress */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-6 min-w-0">
        {/* Adjust Goals & Log Session */}
        <div className="lg:col-span-5 space-y-6 min-w-0">
          <div className="rounded-2xl border border-[var(--site-border)] bg-[var(--site-surface)] p-5 sm:p-6 space-y-4">
            <h2 className="font-editorial text-lg font-semibold">
              Reading Goals
            </h2>

            <div className="grid grid-cols-2 gap-4">
              <label className="block space-y-1.5 text-xs">
                <span className="text-[var(--site-charcoal)]">
                  Daily Minutes
                </span>
                <input
                  type="number"
                  min={5}
                  max={360}
                  value={settings.goals.dailyMinutes}
                  onChange={(e) =>
                    updateGoals({
                      dailyMinutes: Math.max(5, Number(e.target.value) || 15),
                    })
                  }
                  className="w-full min-h-[44px] rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-bg)] px-3 py-2 text-base sm:text-sm tabular-nums"
                />
              </label>

              <label className="block space-y-1.5 text-xs">
                <span className="text-[var(--site-charcoal)]">
                  Yearly Books
                </span>
                <input
                  type="number"
                  min={1}
                  max={365}
                  value={settings.goals.yearlyBooks}
                  onChange={(e) =>
                    updateGoals({
                      yearlyBooks: Math.max(1, Number(e.target.value) || 12),
                    })
                  }
                  className="w-full min-h-[44px] rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-bg)] px-3 py-2 text-base sm:text-sm tabular-nums"
                />
              </label>
            </div>
          </div>

          {books.length > 0 && (
            <form
              onSubmit={(e) => void handleManualLog(e)}
              className="rounded-2xl border border-[var(--site-border)] bg-[var(--site-surface)] p-5 sm:p-6 space-y-4"
            >
              <div>
                <h2 className="font-editorial text-lg font-semibold">
                  Log Offline Session
                </h2>
                <p className="text-xs text-[var(--site-muted)]">
                  Record minutes spent reading a physical or offline copy.
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 min-w-0">
                <select
                  aria-label="Book for session"
                  value={selectedBook}
                  onChange={(e) => setManualBookId(e.target.value)}
                  className="sm:col-span-2 w-full min-w-0 min-h-[44px] truncate rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-bg)] px-3 py-2 text-base sm:text-sm"
                >
                  {books.map((b) => (
                    <option
                      key={b.id}
                      value={b.id}
                      className="bg-[var(--site-surface)] text-[var(--site-ink)]"
                    >
                      {b.title}
                    </option>
                  ))}
                </select>
                <input
                  type="number"
                  min={1}
                  max={600}
                  value={manualMinutes}
                  onChange={(e) =>
                    setManualMinutes(Math.max(1, Number(e.target.value) || 1))
                  }
                  aria-label="Minutes read"
                  className="w-full min-w-0 min-h-[44px] rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-bg)] px-3 py-2 text-base sm:text-sm tabular-nums"
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                {loggedSuccess ? (
                  <span className="text-xs font-medium text-emerald-700 dark:text-emerald-400">
                    Session added to today’s log
                  </span>
                ) : (
                  <span />
                )}
                <button
                  type="submit"
                  className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[var(--site-ink)] text-[var(--site-surface)] px-4 py-2.5 min-h-[44px] sm:min-h-0 text-xs font-medium hover:opacity-90"
                >
                  <Plus className="h-3.5 w-3.5" /> Add Minutes
                </button>
              </div>
            </form>
          )}
        </div>

        {/* Active Book Progress */}
        <div className="lg:col-span-7 min-w-0 rounded-2xl border border-[var(--site-border)] bg-[var(--site-surface)] p-5 sm:p-6 space-y-4">
          <h2 className="font-editorial text-lg font-semibold">
            Current Reading Progress
          </h2>
          {books.length === 0 ? (
            <div className="space-y-3">
              <p className="text-sm text-[var(--site-muted)]">
                Add a book to track chapter and page completion here.
              </p>
              <button
                type="button"
                onClick={() => navigate({ name: 'library' })}
                className="inline-flex items-center justify-center rounded-xl border border-[var(--site-border-strong)] px-4 py-2 min-h-[44px] sm:min-h-0 text-xs font-medium hover:bg-[var(--site-hover)]"
              >
                Go to Library
              </button>
            </div>
          ) : (
            <div className="space-y-4 min-w-0">
              {books.slice(0, 6).map((book) => (
                <button
                  key={book.id}
                  type="button"
                  onClick={() => navigate({ name: 'book', bookId: book.id })}
                  className="w-full min-w-0 text-left group space-y-1.5 block"
                >
                  <div className="flex items-center justify-between gap-2 text-sm min-w-0">
                    <span className="font-medium truncate min-w-0 flex-1 group-hover:text-[var(--site-terracotta-strong)]">
                      {book.title}
                    </span>
                    <span className="text-xs tabular-nums text-[var(--site-charcoal)] shrink-0">
                      {book.progress.percentage}% ·{' '}
                      {book.readingSeconds > 0
                        ? formatDurationMinutes(book.readingSeconds)
                        : '0m'}
                    </span>
                  </div>
                  <div className="h-2 w-full rounded-full bg-[var(--site-elevated)] overflow-hidden">
                    <div
                      className="h-full rounded-full bg-[var(--site-terracotta)] transition-all duration-300"
                      style={{ width: `${book.progress.percentage}%` }}
                    />
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  );
};
