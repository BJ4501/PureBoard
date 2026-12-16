import { ThemeProvider, ThemeToggle } from './theme';
import { UploadQueue, PastePreview, active, size } from './uploads';
import { render, type ComponentChildren } from 'preact';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { api, APIError, getCSRF, setCSRF } from './api';
import { Brand, Icon } from './icons';
import type { Filter, Item, Listing, Session, Settings, Sort, UploadTask } from './types';
import { Login, ConnectionStatus, authError } from './login';
import './style.css';

const PAGE_SIZE = 60;
const MAX_TEXT_BYTES = 1024 * 1024;
const names: Record<Filter, string> = {
  all: '全部内容',
  text: '文本片段',
  image: '图片',
  file: '文件',
  pinned: '永久保留',
};
const emptyListing: Listing = {
  items: [],
  total: 0,
  counts: { all: 0, text: 0, image: 0, file: 0, pinned: 0 },
  used_bytes: 0,
  max_total_bytes: 0,
  max_file_bytes: 0,
};

function relativeTime(time: string) {
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(time)) / 60000));
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} 小时前`;
  if (minutes < 1440 * 30) return `${Math.floor(minutes / 1440)} 天前`;
  return new Date(time).toLocaleDateString('zh-CN');
}

const itemPath = (item: Item, action = '') =>
  `/items/${encodeURIComponent(item.id)}${action ? `/${action}` : ''}`;
const itemURL = (item: Item, action: string) => `/api${itemPath(item, action)}`;
const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : '操作失败，请稍后重试。';

function Modal({
  title,
  onClose,
  children,
  wide = false,
  closeButton = true,
}: {
  title: string;
  onClose: () => void;
  children: ComponentChildren;
  wide?: boolean;
  closeButton?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useRef(`modal-${Math.random().toString(36).slice(2)}`);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    ref.current?.showModal();
    return () => {
      ref.current?.close();
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog
      ref={ref}
      class={`modal ${wide ? 'preview-modal' : ''}`}
      aria-labelledby={titleId.current}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        const r = event.currentTarget.getBoundingClientRect();
        if (
          event.clientX < r.left ||
          event.clientX > r.right ||
          event.clientY < r.top ||
          event.clientY > r.bottom
        )
          onClose();
      }}
    >
      <div class="modal-header">
        <h2 id={titleId.current}>{title}</h2>
        {closeButton && (
          <button class="icon-button" onClick={onClose} aria-label={`关闭${title}`}>
            <Icon name="x" />
          </button>
        )}
      </div>
      <div class="modal-body">{children}</div>
    </dialog>
  );
}

function Expiry({ item }: { item: Item }) {
  if (item.pinned)
    return (
      <span class="expiry pinned">
        <Icon name="pin" />
        永久保留
      </span>
    );
  if (!item.expires_at)
    return (
      <span class="expiry">
        <Icon name="clock" />
        自动清理已关闭
      </span>
    );
  const days = Math.max(0, Math.ceil((Date.parse(item.expires_at) - Date.now()) / 86400000));
  return (
    <span
      class={`expiry ${days <= 2 ? 'soon' : ''}`}
      title={`预计 ${new Date(item.expires_at).toLocaleString('zh-CN')} 后清理`}
    >
      <Icon name="clock" />
      {days ? `${days} 天后清理` : '等待自动清理'}
    </span>
  );
}

type ItemAction = 'pin' | 'copy' | 'download' | 'preview';
const actionLabels: Record<ItemAction, string> = {
  pin: '正在更新保留状态',
  copy: '正在复制',
  download: '正在准备下载',
  preview: '正在加载预览',
};

function Thumbnail({
  item,
  failed,
  onRetry,
  onError,
  onPreview,
}: {
  item: Item;
  failed: boolean;
  onRetry: () => void;
  onError: () => void;
  onPreview: () => void;
}) {
  const [shape, setShape] = useState('landscape');
  return (
    <button
      class={`image-thumb ${shape}`}
      aria-label={`${failed ? '重新加载' : '预览'}：${item.name}`}
      onClick={failed ? onRetry : onPreview}
    >
      {failed ? (
        <span class="image-error">
          <Icon name="refresh" />
          <span>重新加载</span>
        </span>
      ) : (
        <>
          <img
            src={itemURL(item, 'preview')}
            alt={item.name}
            loading="lazy"
            decoding="async"
            onError={onError}
            onLoad={(event) => {
              const { naturalWidth, naturalHeight } = event.currentTarget;
              const ratio = naturalHeight / naturalWidth;
              setShape(ratio >= 3 ? 'tall' : ratio >= 0.9 ? 'contain' : 'landscape');
            }}
          />
          {shape === 'tall' && <span class="tall-label">长图</span>}
        </>
      )}
    </button>
  );
}

function ItemCard({
  item,
  onAction,
  onDelete,
  pending,
  imageFailed,
  setImageFailed,
  listView,
}: {
  item: Item;
  onAction: (item: Item, action: ItemAction) => void;
  onDelete: (item: Item) => void;
  pending?: ItemAction;
  imageFailed: boolean;
  listView: boolean;
  setImageFailed: (id: string, failed: boolean) => void;
}) {
  const dot = item.name.lastIndexOf('.');
  const suffix =
    dot > 0 && dot < item.name.length - 1 && item.name.length - dot <= 12
      ? item.name.slice(dot)
      : '';
  const ext = suffix.slice(1, 6).toUpperCase() || 'FILE';
  const preview = () => onAction(item, 'preview');
  const name = (
    <h3 class="card-title" title={item.name}>
      <button
        class="name-button"
        disabled={!!pending}
        onClick={preview}
        aria-label={`查看完整名称：${item.name}`}
      >
        <span>{item.name.slice(0, item.name.length - suffix.length)}</span>
        {suffix && <span>{suffix}</span>}
      </button>
    </h3>
  );
  const primary = item.type === 'text' ? 'copy' : 'download';
  const meta = (
    <div class="card-meta">
      <time dateTime={item.created_at} title={new Date(item.created_at).toLocaleString('zh-CN')}>
        {relativeTime(item.created_at)}
      </time>
      <span class="meta-dot">·</span>
      <span>{size(item.size)}</span>
    </div>
  );
  return (
    <article class={`item-card ${item.type}-card`} aria-busy={!!pending}>
      {pending && (
        <span class="sr-only" role="status">
          {actionLabels[pending]}
        </span>
      )}
      {item.type === 'image' && (
        <Thumbnail
          item={item}
          failed={imageFailed}
          onRetry={() => setImageFailed(item.id, false)}
          onError={() => setImageFailed(item.id, true)}
          onPreview={preview}
        />
      )}
      <div class="card-main">
        {item.type === 'text' ? (
          <>
            <div class="card-type">
              <Icon name="text" />
              文本
            </div>
            <button
              class="text-preview"
              onClick={preview}
              aria-label={`查看文本：${item.name}`}
              disabled={!!pending}
            >
              {listView ? item.text?.replace(/^[ \t]*\r?\n/gm, '') : item.text}
            </button>
          </>
        ) : item.type === 'image' ? (
          name
        ) : (
          <>
            <div class="card-type">
              <Icon name="file" />
              文件
            </div>
            <div class="file-visual">
              <div
                class={`file-icon ${ext === 'PDF' ? 'pdf' : ['ZIP', 'RAR', '7Z'].includes(ext) ? '' : 'doc'}`}
              >
                <Icon name={['ZIP', 'RAR', '7Z'].includes(ext) ? 'zip' : 'file'} />
                <span>{ext}</span>
              </div>
              <div class="file-summary">{name}</div>
            </div>
          </>
        )}
        {meta}
      </div>
      <div class="card-footer">
        <Expiry item={item} />
        <div class="card-actions">
          <button
            class="icon-button delete"
            onClick={() => onDelete(item)}
            aria-label={`删除：${item.name}`}
            title="删除"
            disabled={!!pending}
          >
            <Icon name="trash" />
          </button>
          <button
            class={`icon-button ${item.pinned ? 'pinned' : ''}`}
            aria-label={`${item.pinned ? '取消永久保留' : '永久保留'}：${item.name}`}
            aria-pressed={item.pinned}
            title={item.pinned ? '取消永久保留' : '永久保留'}
            onClick={() => onAction(item, 'pin')}
            disabled={!!pending}
          >
            {pending === 'pin' ? <span class="spinner" /> : <Icon name="pin" />}
          </button>
          <button
            class="item-action"
            onClick={() => onAction(item, primary)}
            aria-label={`${item.type === 'text' ? '复制' : '下载'}：${item.name}`}
            disabled={!!pending}
          >
            {pending === primary || pending === 'preview' ? (
              <span class="spinner" />
            ) : (
              <Icon name={primary === 'copy' ? 'copy' : 'down'} />
            )}
            {item.type === 'text' ? '复制' : '下载'}
          </button>
        </div>
      </div>
    </article>
  );
}

function Workspace({
  onUnauthorized,
  note,
  setNote,
  notePinned,
  setNotePinned,
}: {
  onUnauthorized: (message?: string) => void;
  note: string;
  setNote: (value: string) => void;
  notePinned: boolean;
  setNotePinned: (value: boolean) => void;
}) {
  const [listing, setListing] = useState<Listing>(emptyListing);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<Sort>('newest');
  const [offset, setOffset] = useState(0);
  const [listView, setListView] = useState(() => {
    try {
      return localStorage.getItem('pureboard.view') === 'list';
    } catch {
      return false;
    }
  });
  function toggleView() {
    setListView(!listView);
    try {
      localStorage.setItem('pureboard.view', listView ? 'grid' : 'list');
    } catch {
      /* Keep the current tab usable without storage. */
    }
  }
  const [settings, setSettings] = useState<Settings | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [uploadPinned, setUploadPinned] = useState(false);
  // Ignore late completions from earlier selections when resetting the checkbox.
  const pinSelection = useRef(0);
  const [uploads, setUploads] = useState<UploadTask[]>([]);
  const [dragging, setDragging] = useState(false);
  const inFlight = useRef(new Map<string, ItemAction>());
  const [pending, setPending] = useState(new Map<string, ItemAction>());
  const [failedImages, setFailedImages] = useState(new Set<string>());
  function setImageFailed(id: string, failed: boolean) {
    setFailedImages((current) => {
      if (current.has(id) === failed) return current;
      const next = new Set(current);
      if (failed) next.add(id);
      else next.delete(id);
      return next;
    });
  }
  const [preview, setPreview] = useState<Item | null>(null);
  const [previewError, setPreviewError] = useState<{ id: string; message: string } | null>(null);
  const [manualCopy, setManualCopy] = useState(false);
  const [deleting, setDeleting] = useState<Item | null>(null);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [settingsInput, setSettingsInput] = useState('7');
  const [confirmShortening, setConfirmShortening] = useState(false);
  const [modalError, setModalError] = useState('');
  const [modalPending, setModalPending] = useState(false);
  const [notice, setNotice] = useState('');
  const [noticeError, setNoticeError] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const noteInput = useRef<HTMLTextAreaElement>(null);
  const previewText = useRef<HTMLTextAreaElement>(null);
  const listController = useRef<AbortController | null>(null);
  const requestSequence = useRef(0);
  const live = useRef(true);
  const request = useRef<{ id: string; xhr: XMLHttpRequest; saving: boolean } | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout>>();
  const downloadTimers = useRef(new Set<ReturnType<typeof setTimeout>>());
  const dragDepth = useRef(0);
  const hasUploads = uploads.some(active);
  const [pasted, setPasted] = useState<File[]>([]);
  const [expanded, setExpanded] = useState(false);
  const noteBytes = useMemo(() => new TextEncoder().encode(note).length, [note]);
  useLayoutEffect(() => {
    const el = noteInput.current;
    if (!el) return;
    if (expanded) {
      el.style.removeProperty('height');
      return;
    }
    const resize = () => {
      const scroll = el.scrollTop;
      el.style.height = 'auto';
      el.style.height = el.scrollHeight + 'px';
      el.scrollTop = scroll;
    };
    resize();
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, [note, expanded]);
  const modalOpen = pasted.length > 0 || !!preview || !!deleting || showSettings || confirmLogout;

  const notify = useCallback((message: string, isError = false) => {
    clearTimeout(toastTimer.current);
    setNotice(message);
    setNoticeError(isError);
    toastTimer.current = setTimeout(() => setNotice(''), isError ? 6500 : 3500);
  }, []);
  const handleError = useCallback(
    (error: unknown, inModal = false) => {
      if (error instanceof APIError && error.status === 401) {
        onUnauthorized(error.message);
        return;
      }
      if (inModal) setModalError(messageOf(error));
      else notify(messageOf(error), true);
    },
    [onUnauthorized, notify],
  );

  const refresh = useCallback(
    async (background = false) => {
      const sequence = ++requestSequence.current;
      listController.current?.abort();
      const controller = new AbortController();
      listController.current = controller;
      if (!background) setLoading(true);
      try {
        const params = new URLSearchParams({
          type: filter,
          q: query,
          sort,
          limit: String(PAGE_SIZE),
          offset: String(offset),
        });
        const result = await api<Listing>(`/items?${params}`, { signal: controller.signal });
        if (!live.current || sequence !== requestSequence.current) return;
        if (offset > 0 && offset >= result.total) {
          setOffset(Math.max(0, Math.floor(Math.max(0, result.total - 1) / PAGE_SIZE) * PAGE_SIZE));
          return;
        }
        setListing({ ...result, items: result.items || [] });
        setLoaded(true);
        setListError('');
      } catch (error) {
        if (!live.current || controller.signal.aborted || sequence !== requestSequence.current)
          return;
        if (error instanceof APIError && error.status === 401) onUnauthorized(error.message);
        else setListError(messageOf(error));
      } finally {
        if (live.current && sequence === requestSequence.current) setLoading(false);
      }
    },
    [filter, query, sort, offset, onUnauthorized],
  );
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => {
    const timer = setTimeout(() => {
      setQuery(search.trim());
      setOffset(0);
    }, 250);
    return () => clearTimeout(timer);
  }, [search]);
  useEffect(() => {
    void refresh();
    const poll = () => {
      if (document.visibilityState === 'visible') void refresh(true);
    };
    const timer = setInterval(poll, 5000);
    window.addEventListener('focus', poll);
    document.addEventListener('visibilitychange', poll);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', poll);
      document.removeEventListener('visibilitychange', poll);
      listController.current?.abort();
    };
  }, [refresh]);
  useEffect(() => {
    let cancelled = false;
    const readSettings = async (background = true) => {
      if (background && document.visibilityState !== 'visible') return;
      try {
        const value = await api<Settings>('/settings');
        if (!cancelled) setSettings(value);
      } catch (error) {
        if (!cancelled && (!background || (error instanceof APIError && error.status === 401)))
          handleError(error);
      }
    };
    void readSettings(false);
    const poll = () => {
      void readSettings();
    };
    const timer = setInterval(poll, 5000);
    window.addEventListener('focus', poll);
    document.addEventListener('visibilitychange', poll);
    return () => {
      cancelled = true;
      clearInterval(timer);
      window.removeEventListener('focus', poll);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [handleError]);
  useEffect(
    () => () => {
      live.current = false;
      listController.current?.abort();
      clearTimeout(toastTimer.current);
      request.current?.xhr.abort();
      downloadTimers.current.forEach(clearTimeout);
    },
    [],
  );
  useEffect(() => {
    if (!hasUploads) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [hasUploads]);

  function chooseFilter(value: Filter) {
    setFilter(value);
    setOffset(0);
  }
  function patchItem(item: Item) {
    // Mutation responses may contain full text; keep list previews bounded.
    setListing((current) => ({
      ...current,
      items: current.items.map((existing) =>
        existing.id === item.id
          ? { ...item, text: existing.text, text_truncated: existing.text_truncated }
          : existing,
      ),
    }));
    setPreview((current) =>
      current?.id === item.id
        ? { ...item, text: current.text, text_truncated: current.text_truncated }
        : current,
    );
  }
  async function fullItem(item: Item) {
    return item.type === 'text' && item.text_truncated ? api<Item>(itemPath(item)) : item;
  }
  async function runAction(item: Item, action: ItemAction) {
    const locks = inFlight.current;
    if (locks.has(item.id)) return;
    setPreviewError(null);
    locks.set(item.id, action);
    setPending(new Map(locks));
    try {
      const actions = { pin, copy, download, preview: openPreview };
      await actions[action](item);
    } catch (error) {
      if (preview?.id === item.id && !(error instanceof APIError && error.status === 401))
        setPreviewError({ id: item.id, message: messageOf(error) });
      else handleError(error);
    } finally {
      locks.delete(item.id);
      if (live.current) setPending(new Map(locks));
    }
  }
  async function touch(item: Item) {
    const updated = await api<Item>(itemPath(item, 'use'), { method: 'POST' });
    patchItem(updated);
    return updated;
  }
  async function publish(event: SubmitEvent) {
    event.preventDefault();
    if (!note.trim() || publishing || noteBytes > MAX_TEXT_BYTES) return;
    setPublishing(true);
    try {
      await api<Item>('/texts', {
        method: 'POST',
        body: JSON.stringify({ text: note, pinned: notePinned }),
      });
      setExpanded(false);
      setNote('');
      setNotePinned(false);
      setFilter('all');
      setSearch('');
      setQuery('');
      setOffset(0);
      await refreshRef.current(true);
      notify('文本已添加。');
      noteInput.current?.focus();
    } catch (error) {
      handleError(error);
    } finally {
      setPublishing(false);
    }
  }
  async function pin(item: Item) {
    const updated = await api<Item>(itemPath(item), {
      method: 'PATCH',
      body: JSON.stringify({ pinned: !item.pinned }),
    });
    patchItem(updated);
    await refreshRef.current(true);
    notify(
      updated.pinned
        ? '已设为永久保留。'
        : settings?.retention_days
          ? `已取消永久保留，${settings.retention_days} 天后清理。`
          : '已取消永久保留；自动清理当前已关闭。',
    );
    if (filter === 'pinned' && !updated.pinned) searchInput.current?.focus({ preventScroll: true });
  }
  async function copy(item: Item) {
    const complete = item.text_truncated ? await fullItem(item) : item;
    if (!navigator.clipboard || !window.isSecureContext) {
      setManualCopy(true);
      setPreview(complete);
      return;
    }
    try {
      await navigator.clipboard.writeText(complete.text || '');
    } catch {
      setManualCopy(true);
      setPreview(complete);
      return;
    }
    notify('文本已复制。');
    await touch(complete);
  }
  async function download(item: Item) {
    const response = await fetch(itemURL(item, 'download'), {
      method: 'HEAD',
      credentials: 'same-origin',
      cache: 'no-store',
    });
    if (!response.ok)
      throw new APIError(
        response.status === 401
          ? '登录已过期，请重新输入共享密码。'
          : response.status === 404
            ? '内容已被删除或清理。'
            : '暂时无法下载，请稍后重试。',
        response.status,
      );
    if (!live.current) return;
    const link = document.createElement('a');
    link.href = itemURL(item, 'download');
    link.download = item.type === 'text' ? `${item.name}.txt` : item.name;
    document.body.append(link);
    link.click();
    link.remove();
    notify('已交给浏览器下载。');
    const timer = setTimeout(() => {
      downloadTimers.current.delete(timer);
      void refreshRef.current(true);
    }, 1000);
    downloadTimers.current.add(timer);
    // Keep a fast HEAD response from turning a double-click into two downloads.
    await new Promise((resolve) => setTimeout(resolve, 450));
  }
  async function openPreview(item: Item) {
    setManualCopy(false);
    setPreview(item.text_truncated ? await fullItem(item) : item);
    if (item.type === 'image') await touch(item);
  }
  async function removeItem() {
    if (!deleting || modalPending) return;
    setModalPending(true);
    setModalError('');
    try {
      await api<void>(itemPath(deleting), { method: 'DELETE' });
      setDeleting(null);
      await refreshRef.current(true);
      notify('内容已删除。');
      searchInput.current?.focus({ preventScroll: true });
    } catch (error) {
      handleError(error, true);
    } finally {
      setModalPending(false);
    }
  }
  async function openSettings() {
    if (modalPending) return;
    setModalError('');
    setConfirmShortening(false);
    setModalPending(true);
    try {
      const current = await api<Settings>('/settings');
      setSettings(current);
      setSettingsInput(String(current.retention_days));
      setShowSettings(true);
    } catch (error) {
      handleError(error);
    } finally {
      setModalPending(false);
    }
  }
  const retentionValue = Number(settingsInput);
  const retentionValid =
    settingsInput.trim() !== '' &&
    Number.isInteger(retentionValue) &&
    retentionValue >= 0 &&
    retentionValue <= 3650;
  const shortening =
    !!settings &&
    retentionValue > 0 &&
    (settings.retention_days === 0 || retentionValue < settings.retention_days);
  async function saveSettings(event: SubmitEvent) {
    event.preventDefault();
    if (!retentionValid || (shortening && !confirmShortening) || modalPending) return;
    setModalPending(true);
    setModalError('');
    try {
      const result = await api<Settings>('/settings', {
        method: 'PUT',
        body: JSON.stringify({ retention_days: retentionValue }),
      });
      setSettings(result);
      setShowSettings(false);
      await refreshRef.current(true);
      notify('保留规则已更新。');
    } catch (error) {
      handleError(error, true);
    } finally {
      setModalPending(false);
    }
  }
  async function logout() {
    setModalPending(true);
    setModalError('');
    try {
      await api<void>('/logout', { method: 'POST' });
      onUnauthorized('');
    } catch (error) {
      handleError(error, true);
    } finally {
      setModalPending(false);
    }
  }

  const queueFiles = useCallback(
    (files: File[]) => {
      if (!listing.max_file_bytes) {
        notify('正在读取空间限制，请稍后再试。', true);
        return;
      }
      const batch = files.map((file): UploadTask => {
        const tooLarge = file.size > listing.max_file_bytes;
        return {
          id: crypto.randomUUID?.() ?? Date.now() + '-' + Math.random(),
          file,
          pinned: uploadPinned,
          pinSelection: pinSelection.current,
          progress: 0,
          status: tooLarge ? 'rejected' : 'queued',
          error: tooLarge ? '单个文件不能超过 ' + size(listing.max_file_bytes) + '。' : undefined,
        };
      });
      if (!batch.length) return;
      setUploads((current) => [
        ...current.filter((t) => !['complete', 'cancelled'].includes(t.status)),
        ...batch,
      ]);
      if (batch.some(active)) {
        setFilter('all');
        setSearch('');
        setQuery('');
        setOffset(0);
      }
    },
    [listing.max_file_bytes, uploadPinned, notify],
  );

  useEffect(() => {
    if (request.current) return;
    const task = uploads.find((item) => item.status === 'queued');
    if (!task) return;
    const xhr = new XMLHttpRequest();
    const transfer = { id: task.id, xhr, saving: false };
    request.current = transfer;
    const update = (patch: Partial<UploadTask>) => {
      if (live.current)
        setUploads((current) =>
          current.map((item) => (item.id === task.id ? { ...item, ...patch } : item)),
        );
    };
    update({ status: 'uploading' });
    xhr.open('POST', `/api/files?pinned=${task.pinned}`);
    xhr.setRequestHeader('X-CSRF-Token', getCSRF());
    xhr.withCredentials = true;
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable)
        update({ progress: Math.min(99, Math.round((event.loaded / event.total) * 100)) });
    };
    xhr.upload.onload = () => {
      // Lock synchronously even before the saving state renders.
      transfer.saving = true;
      update({ status: 'saving' });
    };
    xhr.onload = () => {
      request.current = null;
      if (!live.current) return;
      if (xhr.status >= 200 && xhr.status < 300) {
        update({ status: 'complete', progress: 100 });
        if (task.pinned && task.pinSelection === pinSelection.current) setUploadPinned(false);
        void refreshRef.current(true);
      } else {
        const unknown = [502, 504].includes(xhr.status);
        let message = unknown
          ? '网关未能确认保存结果。'
          : `上传失败（${xhr.status}），请稍后重试。`;
        try {
          message = JSON.parse(xhr.responseText).error || message;
        } catch {
          /* Non-JSON proxy response. */
        }
        update({ status: unknown ? 'unknown' : 'error', error: message });
        if (xhr.status === 401) onUnauthorized('登录已过期，请重新输入共享密码。');
      }
    };
    xhr.onerror = () => {
      request.current = null;
      update({ status: 'unknown', error: '网络连接中断。' });
    };
    xhr.onabort = () => {
      request.current = null;
      update({ status: 'unknown', error: '已停止发送，无法确认服务器状态。' });
    };
    const form = new FormData();
    form.append('file', task.file);
    xhr.send(form);
  }, [uploads, onUnauthorized]);

  function cancelUpload(task: UploadTask) {
    const current = request.current;
    if (current?.id === task.id) {
      if (!current.saving) current.xhr.abort();
    } else
      setUploads((current) =>
        current.map((item) =>
          item.id === task.id && item.status === 'queued' ? { ...item, status: 'cancelled' } : item,
        ),
      );
  }
  function removeUpload(id?: string) {
    setUploads((current) => current.filter((t) => active(t) || (id !== undefined && t.id !== id)));
  }
  function retryUpload(id?: string) {
    setUploads((current) =>
      current.map((item) =>
        item.status === 'error' && (!id || item.id === id)
          ? { ...item, status: 'queued', progress: 0, error: undefined }
          : item,
      ),
    );
  }

  useLayoutEffect(() => {
    const enter = (event: DragEvent) => {
      if (!event.dataTransfer?.types.includes('Files') || modalOpen) return;
      event.preventDefault();
      dragDepth.current++;
      setDragging(true);
    };
    const over = (event: DragEvent) => {
      if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
    };
    const leave = () => {
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (!dragDepth.current) setDragging(false);
    };
    const drop = (event: DragEvent) => {
      if (!event.dataTransfer?.types.includes('Files')) return;
      event.preventDefault();
      dragDepth.current = 0;
      setDragging(false);
      if (!modalOpen) queueFiles([...event.dataTransfer.files]);
    };
    const paste = (event: ClipboardEvent) => {
      if (modalOpen) return;
      const files = [...(event.clipboardData?.items || [])]
        .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
        .map((item) => item.getAsFile())
        .filter((file): file is File => !!file);
      if (files.length) {
        event.preventDefault();
        if (
          event.target instanceof HTMLElement &&
          event.target.closest('input,textarea,[contenteditable]')
        )
          setPasted(files);
        else queueFiles(files);
      }
    };
    const keydown = (event: KeyboardEvent) => {
      if (
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        modalOpen ||
        (event.target as HTMLElement)?.closest('input,textarea,select,[contenteditable]')
      )
        return;
      if (event.key === '/') {
        event.preventDefault();
        searchInput.current?.focus();
      } else if (event.key.toLowerCase() === 'u') {
        event.preventDefault();
        fileInput.current?.click();
      }
    };
    window.addEventListener('dragenter', enter);
    window.addEventListener('dragover', over);
    window.addEventListener('dragleave', leave);
    window.addEventListener('drop', drop);
    window.addEventListener('paste', paste);
    window.addEventListener('keydown', keydown);
    return () => {
      window.removeEventListener('dragenter', enter);
      window.removeEventListener('dragover', over);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('drop', drop);
      window.removeEventListener('paste', paste);
      window.removeEventListener('keydown', keydown);
    };
  }, [queueFiles, modalOpen]);

  const usedPercent = listing.max_total_bytes
    ? Math.min(100, (listing.used_bytes / listing.max_total_bytes) * 100)
    : 0;
  return (
    <>
      <header class="header">
        <div class="header-inner">
          <a
            class="brand"
            href="/"
            onClick={(event) => {
              event.preventDefault();
              chooseFilter('all');
              setSearch('');
              window.scrollTo({ top: 0, behavior: 'smooth' });
            }}
            aria-label="PureBoard 首页"
          >
            <Brand />
          </a>
          <nav class="nav" aria-label="内容分类">
            {(['all', 'text', 'image', 'file', 'pinned'] as Filter[]).map((value) => (
              <button
                key={value}
                class={`nav-button ${filter === value ? 'active' : ''}`}
                aria-pressed={filter === value}
                onClick={() => chooseFilter(value)}
              >
                {value === 'pinned' && <Icon name="pin" />}
                {value === 'all' ? '全部' : value === 'text' ? '文本' : names[value]}
              </button>
            ))}
          </nav>
          <div class="header-actions">
            <ThemeToggle />
            <button
              class="icon-button"
              onClick={openSettings}
              aria-label="空间设置"
              title="空间设置"
              aria-disabled={modalPending}
            >
              <Icon name="settings" />
            </button>
            <button
              class="icon-button"
              onClick={() => {
                setModalError('');
                setConfirmLogout(true);
              }}
              aria-label="退出登录"
              title="退出登录"
            >
              <Icon name="exit" />
            </button>
          </div>
        </div>
      </header>
      <main class="main">
        <h1 class="sr-only">PureBoard 文件中转站</h1>
        <section class="compose" aria-label="添加内容">
          <form class="compose-panel note-composer" onSubmit={publish}>
            <div class="note-heading">
              <label class="compose-label" for="note-input">
                <Icon name="text" />
                新文本
              </label>
              <button
                type="button"
                class="text-button"
                aria-expanded={expanded}
                aria-controls="note-input"
                onClick={() => {
                  setExpanded(!expanded);
                  noteInput.current?.focus();
                }}
              >
                {expanded ? '收起' : '展开编辑'}
              </button>
            </div>
            <textarea
              rows={3}
              class={expanded ? 'expanded' : ''}
              ref={noteInput}
              id="note-input"
              placeholder="输入或粘贴文本…"
              aria-label="要分享的文本"
              value={note}
              onInput={(event) => setNote(event.currentTarget.value)}
              disabled={publishing}
              aria-invalid={noteBytes > MAX_TEXT_BYTES}
              aria-describedby={noteBytes >= MAX_TEXT_BYTES * 0.8 ? 'note-limit' : undefined}
            />
            {noteBytes >= MAX_TEXT_BYTES * 0.8 && (
              <p
                id="note-limit"
                class={noteBytes > MAX_TEXT_BYTES ? 'inline-error' : 'note-size'}
                role="status"
              >
                {noteBytes > MAX_TEXT_BYTES
                  ? '超出 ' + (noteBytes - MAX_TEXT_BYTES).toLocaleString() + ' 字节，请缩短内容。'
                  : noteBytes.toLocaleString() + ' / ' + MAX_TEXT_BYTES.toLocaleString() + ' 字节'}
                （UTF-8，限 1 MiB）
              </p>
            )}
            <div class="compose-bottom">
              <label class="check-label">
                <input
                  type="checkbox"
                  aria-label="文本永久保留"
                  checked={notePinned}
                  onChange={(event) => setNotePinned(event.currentTarget.checked)}
                  disabled={publishing}
                />
                永久保留
              </label>
              <button
                class="button primary"
                disabled={publishing || !note.trim() || noteBytes > MAX_TEXT_BYTES}
              >
                {publishing ? '添加中…' : '添加文本'}
              </button>
            </div>
          </form>
          <div class="compose-panel upload-panel">
            <button
              class="drop-zone"
              type="button"
              onClick={() => fileInput.current?.click()}
              disabled={!loaded}
              aria-label="选择文件上传"
            >
              <Icon name="upload" />
              <span class="drop-title">点击或拖放文件</span>
              <span class="drop-hint">
                可粘贴图片{loaded ? ` · 单个最大 ${size(listing.max_file_bytes)}` : ''}
              </span>
            </button>
            <div class="upload-bottom">
              <label class="check-label">
                <input
                  type="checkbox"
                  aria-label="上传文件永久保留"
                  checked={uploadPinned}
                  onChange={(event) => {
                    pinSelection.current++;
                    setUploadPinned(event.currentTarget.checked);
                  }}
                />
                永久保留
              </label>
            </div>
          </div>
          <input
            type="file"
            ref={fileInput}
            multiple
            hidden
            onChange={(event) => {
              queueFiles([...(event.currentTarget.files || [])]);
              event.currentTarget.value = '';
            }}
          />
        </section>

        {uploads.length > 0 && (
          <UploadQueue
            tasks={uploads}
            cancel={cancelUpload}
            retry={retryUpload}
            remove={removeUpload}
            refresh={() => {
              chooseFilter('all');
              setSearch('');
              setQuery('');
              void refreshRef.current(true);
            }}
          />
        )}
        {pasted.length > 0 && (
          <Modal title="分享粘贴的图片？" onClose={() => setPasted([])}>
            <div class="paste-preview">
              {pasted.map((file, i) => (
                <PastePreview file={file} key={i} />
              ))}
            </div>
            <p class="delete-copy">
              上传后，所有登录设备都能查看。{uploadPinned ? '本次上传将永久保留。' : ''}
            </p>
            <div class="modal-actions">
              <button class="button" onClick={() => setPasted([])}>
                取消
              </button>
              <button
                class="button primary"
                disabled={!loaded}
                onClick={() => {
                  queueFiles(pasted);
                  setPasted([]);
                }}
              >
                确认上传
              </button>
            </div>
          </Modal>
        )}
        <section aria-labelledby="library-title">
          <h2 class="sr-only" id="library-title">
            {names[filter]}
          </h2>
          <div class="toolbar">
            <label class="search">
              <Icon name="search" />
              <input
                ref={searchInput}
                type="search"
                placeholder="搜索内容"
                aria-label="搜索文本或文件名"
                value={search}
                onInput={(event) => setSearch(event.currentTarget.value)}
              />
              <kbd aria-hidden="true">/</kbd>
            </label>
            <div class="toolbar-tools">
              <span class="result-count" aria-live="polite">
                {loaded ? `${listing.total} 项` : '…'}
              </span>
              {loading && loaded && (
                <span class="spinner tiny" role="status" aria-label="正在更新" />
              )}
              <label class="sr-only" for="sort-select">
                排序方式
              </label>
              <select
                id="sort-select"
                class="sort"
                value={sort}
                onChange={(event) => {
                  setSort(event.currentTarget.value as Sort);
                  setOffset(0);
                }}
              >
                <option value="newest">最新添加</option>
                <option value="oldest">最早添加</option>
                <option value="name">按名称排序</option>
                <option value="size">文件从大到小</option>
              </select>
              <button
                class="icon-button view-toggle"
                aria-label={listView ? '切换为网格视图' : '切换为列表视图'}
                title={listView ? '切换为网格视图' : '切换为列表视图'}
                onClick={toggleView}
              >
                <Icon name={listView ? 'grid' : 'list'} />
              </button>
            </div>
          </div>
          {listError && (
            <div class="error-banner" role="alert">
              <Icon name="info" />
              <span>
                {listError}
                {loaded ? ' 当前显示上一次成功读取的内容。' : ''}
              </span>
              <button class="text-button" onClick={() => refresh()}>
                重试
              </button>
            </div>
          )}
          {!loaded && loading ? (
            <div class="loading-state" role="status">
              <span class="spinner" />
              正在加载…
            </div>
          ) : listing.items.length ? (
            <div class={`items ${listView ? 'list-view' : ''}`} aria-busy={loading}>
              {listing.items.map((item) => (
                <ItemCard
                  key={item.id}
                  item={item}
                  pending={pending.get(item.id)}
                  listView={listView}
                  imageFailed={failedImages.has(item.id)}
                  setImageFailed={setImageFailed}
                  onAction={runAction}
                  onDelete={(item) => {
                    setModalError('');
                    setDeleting(item);
                  }}
                />
              ))}
            </div>
          ) : (
            !listError && (
              <div class="empty">
                <Icon name={query ? 'search' : filter === 'pinned' ? 'pin' : 'file'} />
                <p>
                  {query
                    ? '没有找到相关内容'
                    : filter === 'pinned'
                      ? '暂无永久保留的内容'
                      : '暂无内容'}
                </p>
              </div>
            )
          )}
          {listing.total > PAGE_SIZE && (
            <nav class="pagination" aria-label="分页">
              <button
                class="button"
                disabled={offset === 0 || loading}
                onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
              >
                上一页
              </button>
              <span>
                {Math.floor(offset / PAGE_SIZE) + 1} / {Math.ceil(listing.total / PAGE_SIZE)} 页
              </span>
              <button
                class="button"
                disabled={offset + PAGE_SIZE >= listing.total || loading}
                onClick={() => setOffset(offset + PAGE_SIZE)}
              >
                下一页
              </button>
            </nav>
          )}
        </section>
      </main>

      {showSettings && (
        <Modal
          title="空间设置"
          onClose={() => {
            if (!modalPending) setShowSettings(false);
          }}
        >
          <form onSubmit={saveSettings}>
            <label class="form-label" for="retention-days">
              自动清理未使用的内容
            </label>
            <div class="field-row">
              <input
                id="retention-days"
                type="number"
                class="form-input"
                min="0"
                max="3650"
                step="1"
                value={settingsInput}
                onInput={(event) => {
                  setSettingsInput(event.currentTarget.value);
                  setConfirmShortening(false);
                }}
                required
                disabled={modalPending}
              />
              <span>天后清理</span>
            </div>
            <p class="form-help">
              下载、复制文本或打开大图后重新计时。
              <br />
              设为 0 可关闭清理；永久保留的内容不受影响。
              <br />
              取消永久保留后，从取消时重新计时。
            </p>
            {shortening && (
              <div class="retention-warning">
                缩短期限可能使现有内容在下次清理时被删除。
                <label class="check-label">
                  <input
                    type="checkbox"
                    checked={confirmShortening}
                    onChange={(event) => setConfirmShortening(event.currentTarget.checked)}
                    required
                    disabled={modalPending}
                  />
                  确认缩短清理期限
                </label>
              </div>
            )}
            <div class="settings-section">
              <div class="storage-label">
                <span>已用空间</span>
                <span>
                  {size(listing.used_bytes)} / {size(listing.max_total_bytes)}
                </span>
              </div>
              <div
                class="storage-bar"
                role="meter"
                aria-label="存储使用率"
                aria-valuenow={Math.round(usedPercent)}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div class="storage-fill" style={{ width: `${usedPercent}%` }} />
              </div>
            </div>
            <div class="settings-section">
              <span class="form-label">访问权限</span>
              <p class="form-help">使用共享密码登录，所有登录设备都可以查看、上传和删除。</p>
            </div>
            {modalError && (
              <p class="form-error" role="alert">
                {modalError}
              </p>
            )}
            <div class="modal-actions">
              <button
                class="button primary"
                disabled={modalPending || !retentionValid || (shortening && !confirmShortening)}
              >
                {modalPending ? '保存中…' : '保存设置'}
              </button>
            </div>
          </form>
        </Modal>
      )}
      {preview && (
        <Modal
          title={preview.type === 'text' ? '文本预览' : preview.name}
          onClose={() => setPreview(null)}
          wide={preview.type !== 'file'}
        >
          {preview.type === 'image' ? (
            <div class="preview-image">
              <img
                src={itemURL(preview, 'preview')}
                alt={preview.name}
                onLoad={() => setImageFailed(preview.id, false)}
              />
            </div>
          ) : (
            preview.type === 'text' && (
              <>
                <textarea
                  class="preview-text"
                  ref={previewText}
                  value={preview.text || ''}
                  readOnly
                  aria-label="完整文本内容"
                  onCopy={() => {
                    void touch(preview).catch((error) => handleError(error));
                  }}
                />
                {manualCopy && (
                  <p class="form-help">
                    浏览器暂不支持一键复制。点击「选中全文」，再按 Ctrl / ⌘ + C 复制。
                  </p>
                )}
              </>
            )
          )}
          {previewError?.id === preview.id && (
            <p class="form-error" role="alert">
              {previewError.message}
            </p>
          )}
          <div class="preview-details">
            <span>{size(preview.size)}</span>
            <Expiry item={preview} />
          </div>
          <div class="modal-actions">
            {preview.type === 'text' && manualCopy ? (
              <button
                class="button primary"
                onClick={() => {
                  previewText.current?.focus();
                  previewText.current?.select();
                }}
              >
                选中全文
              </button>
            ) : (
              <button
                class="button primary"
                disabled={pending.has(preview.id)}
                onClick={() => runAction(preview, preview.type === 'text' ? 'copy' : 'download')}
              >
                {pending.has(preview.id) ? (
                  <span class="spinner" />
                ) : (
                  <Icon name={preview.type === 'text' ? 'copy' : 'down'} />
                )}
                {preview.type === 'text'
                  ? '复制文本'
                  : preview.type === 'file'
                    ? '下载文件'
                    : '下载原图'}
              </button>
            )}
          </div>
        </Modal>
      )}
      {deleting && (
        <Modal
          title="删除这条内容？"
          closeButton={false}
          onClose={() => {
            if (!modalPending) setDeleting(null);
          }}
        >
          <p class="delete-copy">
            「{deleting.name}」将从服务器删除，所有设备都无法再访问。此操作无法撤销。
          </p>
          {deleting.pinned && <p class="form-help">这条内容目前已设为永久保留。</p>}
          {modalError && (
            <p class="form-error" role="alert">
              {modalError}
            </p>
          )}
          <div class="modal-actions">
            <button class="button" onClick={() => setDeleting(null)} disabled={modalPending}>
              取消
            </button>
            <button class="button danger" onClick={removeItem} disabled={modalPending}>
              {modalPending ? '删除中…' : '删除'}
            </button>
          </div>
        </Modal>
      )}
      {confirmLogout && (
        <Modal
          title="退出登录？"
          closeButton={false}
          onClose={() => {
            if (!modalPending) setConfirmLogout(false);
          }}
        >
          <p class="delete-copy">
            退出后需要重新输入共享密码。
            {hasUploads ? '未完成的上传可能中断，已发送的文件仍可能保存。' : ''}
            {note.trim() ? '尚未添加的文本不会保存。' : ''}
          </p>
          {modalError && (
            <p class="form-error" role="alert">
              {modalError}
            </p>
          )}
          <div class="modal-actions">
            <button class="button" onClick={() => setConfirmLogout(false)} disabled={modalPending}>
              取消
            </button>
            <button class="button primary" onClick={logout} disabled={modalPending}>
              {modalPending ? '退出中…' : '退出登录'}
            </button>
          </div>
        </Modal>
      )}
      <div
        class={`toast ${notice ? 'show' : ''} ${noticeError ? 'toast-error' : ''}`}
        role="status"
        aria-live="polite"
      >
        <Icon name={noticeError ? 'info' : 'check'} />
        <span>{notice}</span>
      </div>
      {dragging && (
        <div class="drag-screen" aria-hidden="true">
          <Icon name="upload" />
          <strong>松开以添加文件</strong>
          {uploadPinned && <span>永久保留</span>}
        </div>
      )}
    </>
  );
}

function App() {
  // Keep drafts in this tab's memory across session expiry only.
  const [note, setNote] = useState('');
  const [notePinned, setNotePinned] = useState(false);
  useEffect(() => {
    if (!note.trim()) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [!!note.trim()]);

  const [session, setSession] = useState<Session | null>(null);
  const [error, setError] = useState('');
  const [checkError, setCheckError] = useState('');
  const acceptSession = useCallback((value: Session) => {
    setCSRF(value.csrf_token || '');
    setSession(value);
    setError('');
  }, []);
  const unauthorize = useCallback((message = '登录已过期，请重新输入共享密码。') => {
    setCSRF('');
    setSession({ authenticated: false });
    if (!message) {
      setNote('');
      setNotePinned(false);
    }
    setError(message);
  }, []);
  const check = useCallback(async () => {
    setCheckError('');
    try {
      acceptSession(await api<Session>('/session'));
    } catch (error) {
      setCheckError(authError(error));
    }
  }, [acceptSession]);
  useEffect(() => {
    void check();
  }, [check]);
  if (!session) return <ConnectionStatus error={checkError} onRetry={check} />;
  return session.authenticated ? (
    <Workspace
      onUnauthorized={unauthorize}
      note={note}
      setNote={setNote}
      notePinned={notePinned}
      setNotePinned={setNotePinned}
    />
  ) : (
    <Login onLogin={acceptSession} session={session} expired={!!error} hasDraft={!!note.trim()} />
  );
}

render(
  <ThemeProvider>
    <App />
  </ThemeProvider>,
  document.getElementById('app')!,
);
