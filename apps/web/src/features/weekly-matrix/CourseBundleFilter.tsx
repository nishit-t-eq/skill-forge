import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { useId, useState, type KeyboardEvent } from 'react';
import { cx } from '@/components/ui/cx';
import { fetchMatrixOptions, matrixKeys, type MatrixPeriod } from './matrixApi';

interface Option {
  param: 'course' | 'bundle';
  id: string;
  title: string;
}

export interface CourseBundleFilterProps {
  period: MatrixPeriod;
  courseId: string;
  bundleId: string;
  onChange: (patch: { course: string; bundle: string }) => void;
}

/** Searchable Course / Bundle filter: type to narrow, arrows and Enter to choose, Escape to close. */
export function CourseBundleFilter({ period, courseId, bundleId, onChange }: CourseBundleFilterProps) {
  const base = useId();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [active, setActive] = useState(-1);
  const selected = !!(courseId || bundleId);
  const options = useQuery({
    queryKey: matrixKeys.options(period),
    queryFn: ({ signal }) => fetchMatrixOptions(period, signal),
    placeholderData: keepPreviousData,
    enabled: open || selected,
    staleTime: 60_000,
  });

  const all: Option[] = [
    ...(options.data?.bundles ?? []).map((b) => ({ param: 'bundle' as const, ...b })),
    ...(options.data?.courses ?? []).map((c) => ({ param: 'course' as const, ...c })),
  ];
  const needle = text.trim().toLowerCase();
  const shown = needle ? all.filter((o) => o.title.toLowerCase().includes(needle)) : all;
  const titleOf = (param: Option['param'], id: string) =>
    id ? (all.find((o) => o.param === param && o.id === id)?.title ?? (options.isPending ? 'Loading…' : 'Not in your list')) : '';
  const label = [titleOf('bundle', bundleId), titleOf('course', courseId)].filter(Boolean).join(' + ');

  const close = () => {
    setOpen(false);
    setText('');
    setActive(-1);
  };
  const show = () => {
    if (open) return;
    setOpen(true);
    setText('');
  };
  const pick = (o: Option) => {
    onChange({ course: o.param === 'course' ? o.id : '', bundle: o.param === 'bundle' ? o.id : '' });
    close();
  };
  const optionId = (i: number) => `${base}-option-${i}`;
  const moveTo = (i: number) => {
    setActive(i);
    document.getElementById(optionId(i))?.scrollIntoView?.({ block: 'nearest' });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) return show();
      if (shown.length === 0) return;
      const step = e.key === 'ArrowDown' ? 1 : -1;
      moveTo(active === -1 ? (step === 1 ? 0 : shown.length - 1) : (active + step + shown.length) % shown.length);
    } else if (e.key === 'Enter' && open) {
      e.preventDefault();
      const o = shown[active] ?? (shown.length === 1 ? shown[0] : undefined);
      if (o) pick(o);
    } else if (e.key === 'Escape' && open) {
      e.stopPropagation();
      close();
    }
  };

  const group = (param: Option['param'], title: string) => {
    const items = shown.map((o, i) => ({ o, i })).filter(({ o }) => o.param === param);
    if (items.length === 0) return null;
    return (
      <ul role="group" aria-label={title}>
        <li role="presentation" className="px-3 pb-1 pt-2 text-xs font-semibold uppercase tracking-wide text-fg-secondary">
          {title}
        </li>
        {items.map(({ o, i }) => (
          <li
            key={o.id}
            id={optionId(i)}
            role="option"
            aria-selected={o.id === (param === 'course' ? courseId : bundleId)}
            // Before the input loses focus, so the list is still open.
            onMouseDown={(e) => {
              e.preventDefault();
              pick(o);
            }}
            className={cx('cursor-pointer px-3 py-1.5 text-sm text-fg hover:bg-surface-hover', i === active && 'bg-surface-hover outline outline-2 -outline-offset-2 outline-brand')}
          >
            {o.title}
          </li>
        ))}
      </ul>
    );
  };

  return (
    <div className="relative">
      <label htmlFor={`${base}-input`} className="sr-only">
        Course or bundle
      </label>
      <input
        id={`${base}-input`}
        role="combobox"
        type="text"
        autoComplete="off"
        aria-expanded={open}
        aria-controls={`${base}-list`}
        aria-autocomplete="list"
        aria-activedescendant={open && active >= 0 ? optionId(active) : undefined}
        placeholder={open ? 'Type to search…' : 'All Courses / Bundles'}
        value={open ? text : label}
        onClick={show}
        onChange={(e) => {
          setOpen(true);
          setText(e.target.value);
          setActive(-1);
        }}
        onKeyDown={onKeyDown}
        onBlur={close}
        className={cx('h-9 w-52 truncate rounded-md border border-border-strong bg-surface pl-2 text-sm text-fg placeholder:text-fg-secondary', selected ? 'pr-8' : 'pr-2')}
      />
      {selected && (
        <button
          type="button"
          aria-label="Clear course or bundle"
          onClick={() => onChange({ course: '', bundle: '' })}
          className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded-sm p-1 text-fg-secondary hover:bg-surface-hover"
        >
          <X size={14} aria-hidden="true" />
        </button>
      )}
      <div
        id={`${base}-list`}
        role="listbox"
        aria-label="Courses and bundles"
        hidden={!open || shown.length === 0}
        className="absolute left-0 z-30 mt-1 max-h-72 w-72 max-w-[85vw] overflow-y-auto rounded-md border border-border-strong bg-surface py-1 shadow-popover"
      >
        {group('bundle', 'Bundles')}
        {group('course', 'Courses')}
      </div>
      {open && shown.length === 0 && (
        <p role="status" className="absolute left-0 z-30 mt-1 w-72 max-w-[85vw] rounded-md border border-border-strong bg-surface px-3 py-2 text-sm text-fg-secondary shadow-popover">
          {options.isPending ? 'Loading…' : options.isError ? 'Could not load the list.' : 'No course or bundle found.'}
        </p>
      )}
    </div>
  );
}
