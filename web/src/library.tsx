import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { api, APIError } from './api';
import { Icon } from './icons';
import type { Filter, Listing, Sort } from './types';

export const PAGE_SIZE = 60;
export const SEARCH_LIMIT = 255;
const sortOptions = { newest: '最新添加', oldest: '最早添加', name: '名称升序', size: '大小降序' };
type Criteria = { filter: Filter; query: string; sort: Sort; offset: number };
type Target = Criteria & { debounce?: boolean; scroll?: boolean };
function initialTarget(): Target {
  let sort: Sort = 'newest';
  try {
    const saved = localStorage.getItem('pureboard.sort');
    if (saved && Object.hasOwn(sortOptions, saved)) sort = saved as Sort;
  } catch {
    /* Storage is optional. */
  }
  return { filter: 'all', query: '', sort, offset: 0 };
}
const emptyListing: Listing = {
  items: [],
  total: 0,
  counts: { all: 0, text: 0, image: 0, file: 0, pinned: 0 },
  used_bytes: 0,
  max_total_bytes: 0,
  max_file_bytes: 0,
};
function sameSelection(a: Criteria, b: Criteria) {
  return a.filter === b.filter && a.sort === b.sort && a.query === b.query;
}

export function useLibrary(onUnauthorized: (message: string) => void) {
  const [target, setTarget] = useState(initialTarget);
  const [search, setSearch] = useState('');
  const [committed, setCommitted] = useState<Criteria | null>(null);
  const [listing, setListing] = useState(emptyListing);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [updates, setUpdates] = useState(false);
  const section = useRef<HTMLElement>(null);
  const refreshRef = useRef<() => Promise<void>>(async () => {});
  const queryLength = Array.from(target.query).length;
  const invalid = queryLength > SEARCH_LIMIT;
  const matched = !!committed && sameSelection(committed, target);
  const offset = committed?.offset ?? 0;
  const paging = matched && offset !== target.offset && (loading || !!error);
  const previous = useRef({ listing, committed });
  previous.current = { listing, committed };

  useLayoutEffect(() => {
    if (invalid) {
      setLoading(false);
      setError('');
      setUpdates(false);
      refreshRef.current = async () => {};
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    // Only a new user selection can cancel the current request. Poll after it settles.
    let active = false,
      queued = false,
      ready = false;
    let timer: ReturnType<typeof setTimeout>;
    let delay = 5000;
    let pageOffset = target.offset;
    let failedPage = false;
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(poll, delay);
    };
    function poll() {
      if (document.visibilityState !== 'visible') {
        schedule();
        return;
      }
      if (ready && !active) void load('poll');
    }
    async function load(kind: 'navigate' | 'poll' | 'mutation') {
      if (signal.aborted) return;
      if (active || (!ready && kind !== 'navigate')) {
        if (kind === 'mutation') queued = true;
        return;
      }
      active = true;
      clearTimeout(timer);
      try {
        const { filter, query, sort } = target;
        let result: Listing;
        // A remote deletion may have removed the last page.
        while (true) {
          const params = new URLSearchParams({
            type: filter,
            q: query,
            sort,
            limit: String(PAGE_SIZE),
            offset: String(pageOffset),
          });
          result = await api<Listing>('/items?' + params, { signal });
          if (signal.aborted) return;
          if (!pageOffset || pageOffset < result.total) break;
          pageOffset = Math.floor(Math.max(0, result.total - 1) / PAGE_SIZE) * PAGE_SIZE;
        }
        const old = previous.current;
        const reading = pageOffset > 0 || (section.current?.getBoundingClientRect().top ?? 0) < 0;
        const shifted = result.items.some((item, i) => item.id !== old.listing.items[i]?.id);
        const defer = kind === 'poll' && reading && result.total > old.listing.total && shifted;
        setUpdates(defer);
        if (!defer) {
          setListing(result);
          if (kind === 'navigate' || old.committed?.offset !== pageOffset) {
            setCommitted({ filter, query, sort, offset: pageOffset });
          }
        }
        ready = true;
        delay = 5000;
        if (!failedPage) setError('');
        if (kind === 'navigate' && target.scroll) {
          requestAnimationFrame(() => {
            if (signal.aborted) return;
            section.current?.focus({ preventScroll: true });
            section.current?.scrollIntoView({ block: 'start' });
          });
        }
      } catch (e) {
        if (signal.aborted) return;
        if (e instanceof APIError && e.status === 401) {
          onUnauthorized(e.message);
          return;
        }
        // If a page turn failed, keep syncing the visible page while retry still targets the requested one.
        const last = previous.current.committed;
        if (kind === 'navigate' && last && sameSelection(last, target)) {
          failedPage = last.offset !== target.offset;
          pageOffset = last.offset;
          ready = true;
        }
        setError(e instanceof Error ? e.message : '暂时无法读取内容。');
        delay = Math.min(delay * 2, 60000);
      } finally {
        active = false;
        if (!signal.aborted) {
          setLoading(false);
          if (ready) {
            if (queued) {
              queued = false;
              void load('mutation');
            } else schedule();
          }
        }
      }
    }
    refreshRef.current = () => load('mutation');
    setLoading(true);
    setError('');
    setUpdates(false);
    if (target.debounce) timer = setTimeout(() => void load('navigate'), 250);
    else void load('navigate');
    window.addEventListener('focus', poll);
    document.addEventListener('visibilitychange', poll);
    return () => {
      controller.abort();
      clearTimeout(timer);
      window.removeEventListener('focus', poll);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [target, invalid, onUnauthorized]);

  function changeSearch(value: string) {
    setSearch(value);
    const query = value.trim();
    if (query !== target.query)
      setTarget({ ...target, query, offset: 0, scroll: false, debounce: !!query });
  }
  function chooseFilter(filter: Filter) {
    setTarget((current) => ({ filter, sort: current.sort, query: current.query, offset: 0 }));
  }
  function rememberSort(sort: Sort) {
    try {
      localStorage.setItem('pureboard.sort', sort);
    } catch {
      /* Keep the selection in memory. */
    }
  }
  function changeSort(sort: Sort) {
    rememberSort(sort);
    setTarget({ filter: target.filter, query: target.query, sort, offset: 0 });
  }
  function reset() {
    setSearch('');
    setTarget((current) => ({ filter: 'all', sort: current.sort, query: '', offset: 0 }));
  }
  function page(number: number) {
    setTarget({ ...target, debounce: false, scroll: true, offset: (number - 1) * PAGE_SIZE });
  }
  function retry() {
    setTarget({ ...target, debounce: false });
  }
  function restore() {
    if (committed) {
      rememberSort(committed.sort);
      setSearch(committed.query);
      setTarget({ ...committed });
    }
  }
  const loaded = !!committed;
  return {
    listing,
    setListing,
    loaded,
    loading,
    error,
    updates,
    section,
    refreshRef,
    invalid,
    queryLength,
    matched,
    paging,
    offset,
    filter: target.filter,
    query: target.query,
    sort: target.sort,
    search,
    changeSearch,
    chooseFilter,
    changeSort,
    reset,
    page,
    retry,
    restore,
  };
}

export function Highlight({ text, query }: { text: string; query: string }) {
  if (!query) return <>{text}</>;
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const parts = text.split(new RegExp('(' + escaped + ')', 'ig'));
  return <>{parts.map((value, i) => (i % 2 ? <mark key={i}>{value}</mark> : value))}</>;
}

export function Pager({
  total,
  offset,
  go,
  disabled,
  compact = false,
}: {
  total: number;
  offset: number;
  go: (n: number) => void;
  disabled: boolean;
  compact?: boolean;
}) {
  const count = Math.ceil(total / PAGE_SIZE),
    current = offset / PAGE_SIZE + 1;
  const start = Math.max(1, Math.min(current - 1, count - 2));
  const numbers = [...new Set([1, start, start + 1, start + 2, count])]
    .filter((n) => n > 0 && n <= count)
    .sort((a, b) => a - b);
  const label = current + ' / ' + count + ' 页';
  return (
    <nav class={compact ? 'quick-pages' : 'pagination'} aria-label={compact ? '快捷分页' : '分页'}>
      {compact && (
        <span class="page-range">
          第 {offset + 1}–{Math.min(offset + PAGE_SIZE, total)} 项
        </span>
      )}
      <button
        class="button"
        aria-label="上一页"
        disabled={disabled || current <= 1}
        onClick={() => go(current - 1)}
      >
        <Icon name="arrow" />
        {!compact && <span>上一页</span>}
      </button>
      {compact ? (
        <span class="page-label">{label}</span>
      ) : (
        <>
          {numbers.map((n, i) => (
            <span
              class={n < start || n > start + 2 ? 'page-number edge-page' : 'page-number'}
              key={n}
            >
              {i > 0 && n > numbers[i - 1] + 1 && <span aria-hidden="true">…</span>}
              <button
                class="button"
                aria-label={`第 ${n} 页`}
                aria-current={n === current ? 'page' : undefined}
                disabled={disabled}
                onClick={() => {
                  if (n !== current) go(n);
                }}
              >
                {n}
              </button>
            </span>
          ))}
        </>
      )}
      <button
        class="button"
        aria-label="下一页"
        disabled={disabled || current >= count}
        onClick={() => go(current + 1)}
      >
        {!compact && <span>下一页</span>}
        <Icon name="arrow" />
      </button>
    </nav>
  );
}

export function ListError({ message, retry }: { message: string; retry: () => void }) {
  return (
    <div class="error-banner" role="alert">
      <Icon name="info" />
      <span>{message}</span>
      <button class="text-button" onClick={retry}>
        重试
      </button>
    </div>
  );
}
export function SortSelect({ sort, change }: { sort: Sort; change: (s: Sort) => void }) {
  return (
    <span class="sort-control">
      <select
        id="sort-select"
        class="sort"
        aria-label="排序方式"
        value={sort}
        onChange={(e) => change(e.currentTarget.value as Sort)}
      >
        {Object.entries(sortOptions).map(([value, label]) => (
          <option key={value} value={value} selected={value === sort}>
            {label}
          </option>
        ))}
      </select>
    </span>
  );
}
