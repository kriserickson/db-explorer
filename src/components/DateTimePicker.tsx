import { useMemo, useState } from 'react';
import { Calendar, ChevronLeft, ChevronRight, Clock } from 'lucide-react';
import {
  formatTemporalValue,
  parseTemporalValue,
  type ParsedTemporalParts,
  type TemporalColumnKind,
} from '../utils/cellValueParser';

const WEEKDAYS = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];
const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

function nowParts(): ParsedTemporalParts {
  const d = new Date();
  return {
    year: d.getFullYear(),
    month: d.getMonth() + 1,
    day: d.getDate(),
    hours: d.getHours(),
    minutes: d.getMinutes(),
    seconds: d.getSeconds(),
    fraction: '',
    timezone: '',
    separator: ' ',
  };
}

function daysInMonth(year: number, month1Based: number): number {
  return new Date(year, month1Based, 0).getDate();
}

interface DateTimePickerProps {
  kind: TemporalColumnKind;
  value: string;
  disabled?: boolean;
  onChange: (nextValue: string) => void;
}

export function DateTimePicker({ kind, value, disabled = false, onChange }: DateTimePickerProps) {
  const parsed = useMemo(() => parseTemporalValue(value), [value]);
  const fallback = useMemo(() => nowParts(), []);
  const effective = parsed ?? fallback;

  const [viewYear, setViewYear] = useState(effective.year);
  const [viewMonth, setViewMonth] = useState(effective.month); // 1-12

  const syncViewTo = (year: number, month: number) => {
    setViewYear(year);
    setViewMonth(month);
  };

  const emitParts = (patch: Partial<ParsedTemporalParts>) => {
    const base = parsed ?? nowParts();
    const nextYear = patch.year ?? base.year;
    const nextMonth = patch.month ?? base.month;
    const maxDay = daysInMonth(nextYear, nextMonth);
    const nextDay = Math.min(patch.day ?? base.day, maxDay);
    const next: ParsedTemporalParts = {
      ...base,
      ...patch,
      year: nextYear,
      month: nextMonth,
      day: nextDay,
    };
    onChange(formatTemporalValue(next, kind));
  };

  const handlePrevMonth = () => {
    if (viewMonth === 1) {
      setViewYear((y) => y - 1);
      setViewMonth(12);
    } else {
      setViewMonth((m) => m - 1);
    }
  };

  const handleNextMonth = () => {
    if (viewMonth === 12) {
      setViewYear((y) => y + 1);
      setViewMonth(1);
    } else {
      setViewMonth((m) => m + 1);
    }
  };

  const calendarCells = useMemo(() => {
    const firstWeekday = new Date(viewYear, viewMonth - 1, 1).getDay();
    const totalDays = daysInMonth(viewYear, viewMonth);
    const prevMonthYear = viewMonth === 1 ? viewYear - 1 : viewYear;
    const prevMonthNum = viewMonth === 1 ? 12 : viewMonth - 1;
    const prevDays = daysInMonth(prevMonthYear, prevMonthNum);
    const nextMonthYear = viewMonth === 12 ? viewYear + 1 : viewYear;
    const nextMonthNum = viewMonth === 12 ? 1 : viewMonth + 1;

    const cells: { year: number; month: number; day: number; inCurrentMonth: boolean }[] = [];
    for (let i = firstWeekday - 1; i >= 0; i--) {
      cells.push({ year: prevMonthYear, month: prevMonthNum, day: prevDays - i, inCurrentMonth: false });
    }
    for (let d = 1; d <= totalDays; d++) {
      cells.push({ year: viewYear, month: viewMonth, day: d, inCurrentMonth: true });
    }
    let nextDay = 1;
    while (cells.length % 7 !== 0 || cells.length < 42) {
      cells.push({ year: nextMonthYear, month: nextMonthNum, day: nextDay++, inCurrentMonth: false });
    }
    return cells;
  }, [viewYear, viewMonth]);

  const today = new Date();
  const todayYear = today.getFullYear();
  const todayMonth = today.getMonth() + 1;
  const todayDay = today.getDate();

  const pad2 = (n: number) => String(Math.max(0, Math.min(59, n))).padStart(2, '0');
  const padHour = (n: number) => String(Math.max(0, Math.min(23, n))).padStart(2, '0');

  return (
    <div className={`space-y-3 ${disabled ? 'pointer-events-none opacity-40' : ''}`}>
      {/* Calendar Grid (for DATE and DATETIME/TIMESTAMP) */}
      {kind !== 'time' && (
        <div className="rounded-md border border-zinc-800 bg-zinc-900/70 p-3">
          {/* Month / Year Navigation */}
          <div className="mb-2.5 flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={handlePrevMonth}
              className="rounded border border-zinc-800 bg-zinc-950 p-1 text-zinc-300 hover:border-zinc-700 hover:bg-zinc-800"
              title="Previous month"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>

            <div className="flex items-center gap-1.5">
              <select
                value={viewMonth}
                onChange={(e) => setViewMonth(Number(e.target.value))}
                className="rounded border border-zinc-700 bg-zinc-950 px-2 py-1 text-xs font-medium text-zinc-100 outline-none focus:border-sky-500"
                aria-label="Month"
              >
                {MONTHS.map((m, i) => (
                  <option key={m} value={i + 1} className="bg-zinc-950 text-zinc-100">
                    {m}
                  </option>
                ))}
              </select>
              <input
                type="number"
                value={viewYear}
                onChange={(e) => {
                  const y = Number(e.target.value);
                  if (Number.isFinite(y) && y >= 1 && y <= 9999) {
                    setViewYear(y);
                  }
                }}
                className="w-20 rounded border border-zinc-700 bg-zinc-950 px-2 py-1 text-center font-mono text-xs text-zinc-100 outline-none focus:border-sky-500"
                aria-label="Year"
              />
            </div>

            <button
              type="button"
              onClick={handleNextMonth}
              className="rounded border border-zinc-800 bg-zinc-950 p-1 text-zinc-300 hover:border-zinc-700 hover:bg-zinc-800"
              title="Next month"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>

          {/* Weekday Headers */}
          <div className="mb-1 grid grid-cols-7 gap-1 text-center text-[10px] font-medium text-zinc-500">
            {WEEKDAYS.map((w) => (
              <div key={w} className="py-0.5">
                {w}
              </div>
            ))}
          </div>

          {/* Days Grid */}
          <div className="grid grid-cols-7 gap-1">
            {calendarCells.map((cell, idx) => {
              const isSelected =
                parsed !== null &&
                parsed.year === cell.year &&
                parsed.month === cell.month &&
                parsed.day === cell.day;
              const isToday = cell.year === todayYear && cell.month === todayMonth && cell.day === todayDay;

              return (
                <button
                  key={idx}
                  type="button"
                  onClick={() => {
                    syncViewTo(cell.year, cell.month);
                    emitParts({ year: cell.year, month: cell.month, day: cell.day });
                  }}
                  className={`rounded py-1.5 text-center font-mono text-[11px] transition-colors ${
                    isSelected
                      ? 'bg-sky-600 font-semibold text-white'
                      : cell.inCurrentMonth
                        ? isToday
                          ? 'border border-sky-500/60 bg-sky-500/10 text-sky-300 hover:bg-zinc-800'
                          : 'text-zinc-200 hover:bg-zinc-800'
                        : 'text-zinc-600 hover:bg-zinc-800/50 hover:text-zinc-400'
                  }`}
                >
                  {cell.day}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Time Controls (for DATETIME/TIMESTAMP and TIME) */}
      {kind !== 'date' && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-zinc-800 bg-zinc-900/70 px-3 py-2">
          <div className="flex items-center gap-1.5 text-zinc-400">
            <Clock className="h-3.5 w-3.5 text-sky-400" />
            <span>Time (24h)</span>
          </div>
          <div className="flex items-center gap-1 font-mono">
            <input
              type="number"
              min={0}
              max={23}
              value={padHour(effective.hours)}
              onChange={(e) => {
                const h = Math.max(0, Math.min(23, Number(e.target.value) || 0));
                emitParts({ hours: h });
              }}
              className="w-12 rounded border border-zinc-700 bg-zinc-950 px-1.5 py-1 text-center text-xs text-zinc-100 outline-none focus:border-sky-500"
              aria-label="Hours"
            />
            <span className="text-zinc-500">:</span>
            <input
              type="number"
              min={0}
              max={59}
              value={pad2(effective.minutes)}
              onChange={(e) => {
                const m = Math.max(0, Math.min(59, Number(e.target.value) || 0));
                emitParts({ minutes: m });
              }}
              className="w-12 rounded border border-zinc-700 bg-zinc-950 px-1.5 py-1 text-center text-xs text-zinc-100 outline-none focus:border-sky-500"
              aria-label="Minutes"
            />
            <span className="text-zinc-500">:</span>
            <input
              type="number"
              min={0}
              max={59}
              value={pad2(effective.seconds)}
              onChange={(e) => {
                const s = Math.max(0, Math.min(59, Number(e.target.value) || 0));
                emitParts({ seconds: s });
              }}
              className="w-12 rounded border border-zinc-700 bg-zinc-950 px-1.5 py-1 text-center text-xs text-zinc-100 outline-none focus:border-sky-500"
              aria-label="Seconds"
            />
            <button
              type="button"
              onClick={() => emitParts({ hours: 0, minutes: 0, seconds: 0, fraction: '' })}
              className="ml-1.5 rounded border border-zinc-700 bg-zinc-800 px-2 py-1 font-sans text-[10px] text-zinc-300 hover:bg-zinc-700"
              title="Reset time to 00:00:00"
            >
              00:00
            </button>
          </div>
        </div>
      )}

      {/* Synchronized Raw Value Input + Quick Today/Now */}
      <div className="space-y-1">
        <div className="flex items-center justify-between">
          <label className="flex items-center gap-1.5 text-[11px] text-zinc-400">
            <Calendar className="h-3 w-3 text-zinc-500" />
            Formatted Value
          </label>
          <button
            type="button"
            onClick={() => {
              const now = nowParts();
              syncViewTo(now.year, now.month);
              onChange(formatTemporalValue(now, kind));
            }}
            className="rounded border border-zinc-700 bg-zinc-800 px-2 py-0.5 text-[10px] text-sky-300 hover:bg-zinc-700"
          >
            {kind === 'date' ? 'Today' : 'Now'}
          </button>
        </div>
        <input
          type="text"
          disabled={disabled}
          className="w-full rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 font-mono text-xs text-zinc-100 outline-none focus:border-sky-500"
          value={value}
          onChange={(e) => {
            const nextVal = e.target.value;
            onChange(nextVal);
            const nextParsed = parseTemporalValue(nextVal);
            if (nextParsed) {
              syncViewTo(nextParsed.year, nextParsed.month);
            }
          }}
        />
      </div>
    </div>
  );
}
