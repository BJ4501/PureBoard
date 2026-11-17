import { render, type ComponentChildren } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { api, APIError, getCSRF, setCSRF } from './api';
import { Brand, Icon } from './icons';
import type { Filter, Item, Listing, Session, Settings, Sort, UploadTask } from './types';
import './style.css';

const PAGE_SIZE = 60;
const MAX_TEXT_BYTES = 1024 * 1024;
const names: Record<Filter, string> = { all: '全部内容', text: '文本片段', image: '图片', file: '文件', pinned: '永久保留' };
const emptyListing: Listing = { items: [], total: 0, counts: { all: 0, text: 0, image: 0, file: 0, pinned: 0 }, used_bytes: 0, max_total_bytes: 0, max_file_bytes: 0 };

function size(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

function relativeTime(time: string) {
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(time)) / 60000));
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} 小时前`;
  if (minutes < 1440 * 30) return `${Math.floor(minutes / 1440)} 天前`;
  return new Date(time).toLocaleDateString('zh-CN');
}

const itemPath = (item: Item, action = '') => `/items/${encodeURIComponent(item.id)}${action ? `/${action}` : ''}`;
const itemURL = (item: Item, action: string) => `/api${itemPath(item, action)}`;
const messageOf = (error: unknown) => error instanceof Error ? error.message : '操作失败，请稍后重试。';

function Modal({ title, onClose, children, wide = false }: { title: string; onClose: () => void; children: ComponentChildren; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useRef(`modal-${Math.random().toString(36).slice(2)}`);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    ref.current?.showModal();
    return () => { ref.current?.close(); if (previous?.isConnected) previous.focus({ preventScroll: true }); };
  }, []);
  return <dialog ref={ref} class={`modal ${wide ? 'preview-modal' : ''}`} aria-labelledby={titleId.current}
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => { if (event.target !== event.currentTarget) return; const r = event.currentTarget.getBoundingClientRect(); if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) onClose(); }}>
    <div class="modal-header"><h2 id={titleId.current}>{title}</h2><button class="icon-button" onClick={onClose} aria-label={`关闭${title}`}><Icon name="x"/></button></div>
    <div class="modal-body">{children}</div>
  </dialog>;
}

function Login({ onLogin, initialError }: { onLogin: (session: Session) => void; initialError: string }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState(initialError);
  const [pending, setPending] = useState(false);
  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!password || pending) return;
    setPending(true); setError('');
    try { const session = await api<Session>('/login', { method: 'POST', body: JSON.stringify({ password }) }); setPassword(''); onLogin(session); }
    catch (error) { setError(messageOf(error)); }
    finally { setPending(false); }
  }
  return <main class="login-page">
    <div class="login-decoration" aria-hidden="true"><div/><div/><div/></div>
    <section class="login-panel" aria-labelledby="login-title">
      <a class="brand login-brand" href="/" aria-label="PureBoard 首页"><Brand/></a>
      <div class="eyebrow">A LITTLE SPACE BETWEEN YOUR DEVICES</div>
      <h1 id="login-title">你的内容，<br/>在这里等你<span>。</span></h1>
      <p class="login-subtitle">输入共享密码，打开设备间的小小中转站。</p>
      <form onSubmit={submit}>
        <label class="form-label" for="password">访问密码</label>
        <div class="password-field"><Icon name="lock"/><input id="password" type="password" class="form-input" value={password} onInput={e => setPassword(e.currentTarget.value)} autoComplete="current-password" placeholder="输入共享密码" required autoFocus disabled={pending}/></div>
        {error && <p class="form-error" role="alert">{error}</p>}
        <button class="button primary login-submit" disabled={pending || !password}>{pending ? <><span class="spinner"/>正在打开空间…</> : <>进入共享空间<Icon name="arrow"/></>}</button>
      </form>
      <div class="login-foot"><Icon name="shield"/><span>一个私人的空间，连接你的每一台设备。</span></div>
    </section>
    <div class="login-bottom">简单连接，自在分享。<span>LESS FRICTION. MORE FLOW.</span></div>
  </main>;
}

function Expiry({ item }: { item: Item }) {
  if (item.pinned) return <span class="expiry pinned"><Icon name="pin"/>永久保留</span>;
  if (!item.expires_at) return <span class="expiry"><Icon name="clock"/>自动清理已关闭</span>;
  const days = Math.max(0, Math.ceil((Date.parse(item.expires_at) - Date.now()) / 86400000));
  return <span class={`expiry ${days <= 2 ? 'soon' : ''}`} title={`预计 ${new Date(item.expires_at).toLocaleString('zh-CN')} 后清理`}><Icon name="clock"/>{days ? `${days} 天后清理` : '等待自动清理'}</span>;
}

function ItemCard({ item, onPin, onCopy, onDownload, onPreview, onDelete, pending }: {
  item: Item; onPin: (item: Item) => void; onCopy: (item: Item) => void; onDownload: (item: Item) => void;
  onPreview: (item: Item) => void; onDelete: (item: Item) => void; pending: boolean;
}) {
  const [imageError, setImageError] = useState(false);
  const ext = item.name.includes('.') ? item.name.split('.').at(-1)!.slice(0, 5).toUpperCase() : 'FILE';
  const download = <button class="action-primary" onClick={() => onDownload(item)} aria-label={`下载：${item.name}`}><Icon name="down"/>下载</button>;
  const meta = <div class="card-meta"><time dateTime={item.created_at} title={new Date(item.created_at).toLocaleString('zh-CN')}>{relativeTime(item.created_at)}</time><span class="meta-dot">·</span><span>{size(item.size)}</span></div>;
  return <article class={`item-card ${item.type}-card`}>
    <div class="card-menu"><button class="icon-button" onClick={() => onDelete(item)} aria-label={`删除：${item.name}`} title="删除内容" disabled={pending}><Icon name="trash"/></button></div>
    {item.type === 'image' && <button class="image-thumb" aria-label={`预览：${item.name}`} onClick={() => onPreview(item)}>{imageError ? <div class="image-error"><Icon name="image"/><span>图片暂时无法加载</span></div> : <img src={itemURL(item, 'preview')} alt={item.name} loading="lazy" decoding="async" onError={() => setImageError(true)}/>}</button>}
    <div class="card-main">
      {item.type === 'text' ? <><div class="card-type"><Icon name="text"/>文本片段</div><button class="card-title text-title" onClick={() => onPreview(item)} title="查看完整文本" disabled={pending}>{item.name}</button><p class="card-text">{item.text}</p></>
        : item.type === 'image' ? <h3 class="card-title" title={item.name}>{item.name}</h3>
          : <><div class="card-type"><Icon name="file"/>文件</div><div class="file-visual"><div class={`file-icon ${ext === 'PDF' ? 'pdf' : ['ZIP', 'RAR', '7Z'].includes(ext) ? '' : 'doc'}`}><Icon name={['ZIP', 'RAR', '7Z'].includes(ext) ? 'zip' : 'file'}/><span>{ext}</span></div><div class="file-summary"><h3 class="card-title" title={item.name}>{item.name}</h3><div class="file-size">{size(item.size)}</div></div></div><div class="file-description">随时带到另一台设备</div></>}
      {meta}
    </div>
    <div class="card-footer"><Expiry item={item}/><div class="card-actions"><button class="icon-button list-delete" onClick={() => onDelete(item)} aria-label={`删除：${item.name}`} title="删除内容" disabled={pending}><Icon name="trash"/></button><button class={`icon-button ${item.pinned ? 'pinned' : ''}`} aria-label={`${item.pinned ? '取消永久保留' : '永久保留'}：${item.name}`} aria-pressed={item.pinned} title={item.pinned ? '取消永久保留' : '永久保留'} onClick={() => onPin(item)} disabled={pending}><Icon name="pin"/></button>{item.type === 'text' ? <button class="action-primary" onClick={() => onCopy(item)} aria-label={`复制：${item.name}`} disabled={pending}><Icon name="copy"/>{pending ? '读取中' : '复制'}</button> : download}</div></div>
  </article>;
}

function Workspace({ onUnauthorized }: { onUnauthorized: (message?: string) => void }) {
  const [listing, setListing] = useState<Listing>(emptyListing);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<Sort>('newest');
  const [offset, setOffset] = useState(0);
  const [listView, setListView] = useState(false);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [note, setNote] = useState('');
  const [notePinned, setNotePinned] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [uploadPinned, setUploadPinned] = useState(false);
  const [uploads, setUploads] = useState<UploadTask[]>([]);
  const [dragging, setDragging] = useState(false);
  const [pendingIds, setPendingIds] = useState<Set<string>>(new Set());
  const [preview, setPreview] = useState<Item | null>(null);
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
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const noteInput = useRef<HTMLTextAreaElement>(null);
  const previewText = useRef<HTMLTextAreaElement>(null);
  const libraryTitle = useRef<HTMLHeadingElement>(null);
  const listController = useRef<AbortController | null>(null);
  const requestSequence = useRef(0);
  const live = useRef(true);
  const uploadRequests = useRef(new Map<string, XMLHttpRequest>());
  const toastTimer = useRef<ReturnType<typeof setTimeout>>();
  const downloadTimers = useRef(new Set<ReturnType<typeof setTimeout>>());
  const dragDepth = useRef(0);
  const hasUploads = uploads.some(task => ['queued', 'uploading'].includes(task.status));
  const noteBytes = new TextEncoder().encode(note).length;
  const modalOpen = !!preview || !!deleting || showSettings || confirmLogout;

  const notify = useCallback((message: string, isError = false) => {
    clearTimeout(toastTimer.current); setNotice(message); setNoticeError(isError);
    toastTimer.current = setTimeout(() => setNotice(''), isError ? 6500 : 3500);
  }, []);
  const handleError = useCallback((error: unknown, inModal = false) => {
    if (error instanceof APIError && error.status === 401) { onUnauthorized(error.message); return; }
    if (inModal) setModalError(messageOf(error)); else notify(messageOf(error), true);
  }, [onUnauthorized, notify]);

  const refresh = useCallback(async (background = false) => {
    const sequence = ++requestSequence.current;
    listController.current?.abort();
    const controller = new AbortController(); listController.current = controller;
    if (!background) setLoading(true);
    try {
      const params = new URLSearchParams({ type: filter, q: query, sort, limit: String(PAGE_SIZE), offset: String(offset) });
      const result = await api<Listing>(`/items?${params}`, { signal: controller.signal });
      if (!live.current || sequence !== requestSequence.current) return;
      if (offset > 0 && offset >= result.total) { setOffset(Math.max(0, Math.floor(Math.max(0, result.total - 1) / PAGE_SIZE) * PAGE_SIZE)); return; }
      setListing({ ...result, items: result.items || [] }); setLoaded(true); setListError(''); setLastUpdated(new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }));
    } catch (error) {
      if (!live.current || controller.signal.aborted || sequence !== requestSequence.current) return;
      if (error instanceof APIError && error.status === 401) onUnauthorized(error.message);
      else setListError(messageOf(error));
    } finally { if (live.current && sequence === requestSequence.current) setLoading(false); }
  }, [filter, query, sort, offset, onUnauthorized]);
  const refreshRef = useRef(refresh); refreshRef.current = refresh;

  useEffect(() => {
    const timer = setTimeout(() => { setQuery(search.trim()); setOffset(0); }, 250);
    return () => clearTimeout(timer);
  }, [search]);
  useEffect(() => {
    void refresh();
    const poll = () => { if (document.visibilityState === 'visible') void refresh(true); };
    const timer = setInterval(poll, 5000);
    window.addEventListener('focus', poll); document.addEventListener('visibilitychange', poll);
    return () => { clearInterval(timer); window.removeEventListener('focus', poll); document.removeEventListener('visibilitychange', poll); listController.current?.abort(); };
  }, [refresh]);
  useEffect(() => {
    let cancelled = false;
    const readSettings = async (background = true) => {
      if (background && document.visibilityState !== 'visible') return;
      try { const value = await api<Settings>('/settings'); if (!cancelled) setSettings(value); }
      catch (error) { if (!cancelled && (!background || error instanceof APIError && error.status === 401)) handleError(error); }
    };
    void readSettings(false);
    const poll = () => { void readSettings(); };
    const timer = setInterval(poll, 5000);
    window.addEventListener('focus', poll); document.addEventListener('visibilitychange', poll);
    return () => { cancelled = true; clearInterval(timer); window.removeEventListener('focus', poll); document.removeEventListener('visibilitychange', poll); };
  }, [handleError]);
  useEffect(() => () => {
    live.current = false; listController.current?.abort(); clearTimeout(toastTimer.current);
    uploadRequests.current.forEach(xhr => xhr.abort()); downloadTimers.current.forEach(clearTimeout);
  }, []);
  useEffect(() => {
    if (!hasUploads && !note.trim()) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [hasUploads, note]);

  function chooseFilter(value: Filter) { setFilter(value); setOffset(0); }
  function patchItem(item: Item) {
    // Mutation responses may contain full text; keep list previews bounded.
    setListing(current => ({ ...current, items: current.items.map(existing => existing.id === item.id ? { ...item, text: existing.text, text_truncated: existing.text_truncated } : existing) }));
    setPreview(current => current?.id === item.id ? { ...item, text: current.text, text_truncated: current.text_truncated } : current);
  }
  async function fullItem(item: Item) { return item.type === 'text' && item.text_truncated ? api<Item>(itemPath(item)) : item; }
  function clearPending(id: string) { setPendingIds(current => { const next = new Set(current); next.delete(id); return next; }); }
  async function touch(item: Item) {
    const updated = await api<Item>(itemPath(item, 'use'), { method: 'POST' }); patchItem(updated); return updated;
  }
  async function publish(event: SubmitEvent) {
    event.preventDefault(); if (!note.trim() || publishing || noteBytes > MAX_TEXT_BYTES) return;
    setPublishing(true);
    try {
      await api<Item>('/texts', { method: 'POST', body: JSON.stringify({ text: note.trim(), pinned: notePinned }) });
      setNote(''); setNotePinned(false); setFilter('all'); setSearch(''); setQuery(''); setOffset(0);
      await refreshRef.current(true); notify('文本已添加，其他设备现在可以查看。'); noteInput.current?.focus();
    } catch (error) { handleError(error); }
    finally { setPublishing(false); }
  }
  async function pin(item: Item) {
    setPendingIds(current => new Set(current).add(item.id));
    try {
      const updated = await api<Item>(itemPath(item), { method: 'PATCH', body: JSON.stringify({ pinned: !item.pinned }) });
      patchItem(updated); await refreshRef.current(true);
      notify(updated.pinned ? '已永久保留，不会被自动清理。' : settings?.retention_days ? `已取消永久保留，从现在起保留 ${settings.retention_days} 天。` : '已取消永久保留；自动清理当前已关闭。');
      if (filter === 'pinned' && !updated.pinned) libraryTitle.current?.focus({ preventScroll: true });
    } catch (error) { handleError(error); }
    finally { setPendingIds(current => { const next = new Set(current); next.delete(item.id); return next; }); }
  }
  async function copy(item: Item) {
    let complete = item;
    if (item.text_truncated) {
      setPendingIds(current => new Set(current).add(item.id));
      try { complete = await fullItem(item); }
      catch (error) { handleError(error); return; }
      finally { clearPending(item.id); }
    }
    if (!navigator.clipboard || !window.isSecureContext) { setManualCopy(true); setPreview(complete); return; }
    try { await navigator.clipboard.writeText(complete.text || ''); }
    catch { setManualCopy(true); setPreview(complete); return; }
    notify('文本已复制。');
    try { await touch(complete); } catch (error) { handleError(error); }
  }
  async function download(item: Item) {
    try {
      const response = await fetch(itemURL(item, 'download'), { method: 'HEAD', credentials: 'same-origin', cache: 'no-store' });
      if (!response.ok) throw new APIError(response.status === 401 ? '登录已过期，请重新输入共享密码。' : response.status === 404 ? '内容已被删除或清理。' : '暂时无法下载，请稍后重试。', response.status);
      const link = document.createElement('a'); link.href = itemURL(item, 'download'); link.download = item.type === 'text' ? `${item.name}.txt` : item.name;
      document.body.append(link); link.click(); link.remove();
      notify('已交给浏览器下载。');
      const timer = setTimeout(() => { downloadTimers.current.delete(timer); void refreshRef.current(true); }, 1000); downloadTimers.current.add(timer);
    } catch (error) { handleError(error); }
  }
  async function openPreview(item: Item) {
    setManualCopy(false);
    if (item.type === 'text' && item.text_truncated) {
      setPendingIds(current => new Set(current).add(item.id));
      try { setPreview(await fullItem(item)); } catch (error) { handleError(error); }
      finally { clearPending(item.id); }
    } else setPreview(item);
    if (item.type === 'image') { try { await touch(item); } catch (error) { handleError(error); } }
  }
  async function removeItem() {
    if (!deleting || modalPending) return;
    setModalPending(true); setModalError('');
    try { await api<void>(itemPath(deleting), { method: 'DELETE' }); setDeleting(null); await refreshRef.current(true); notify('内容已删除。'); libraryTitle.current?.focus({ preventScroll: true }); }
    catch (error) { handleError(error, true); }
    finally { setModalPending(false); }
  }
  async function openSettings() {
    setModalError(''); setConfirmShortening(false); setModalPending(true);
    try { const current = await api<Settings>('/settings'); setSettings(current); setSettingsInput(String(current.retention_days)); setShowSettings(true); }
    catch (error) { handleError(error); }
    finally { setModalPending(false); }
  }
  const retentionValue = Number(settingsInput);
  const retentionValid = settingsInput.trim() !== '' && Number.isInteger(retentionValue) && retentionValue >= 0 && retentionValue <= 3650;
  const shortening = !!settings && retentionValue > 0 && (settings.retention_days === 0 || retentionValue < settings.retention_days);
  async function saveSettings(event: SubmitEvent) {
    event.preventDefault(); if (!retentionValid || (shortening && !confirmShortening) || modalPending) return;
    setModalPending(true); setModalError('');
    try { const result = await api<Settings>('/settings', { method: 'PUT', body: JSON.stringify({ retention_days: retentionValue }) }); setSettings(result); setShowSettings(false); await refreshRef.current(true); notify('保留规则已更新。'); }
    catch (error) { handleError(error, true); }
    finally { setModalPending(false); }
  }
  async function logout() {
    setModalPending(true); setModalError('');
    try { await api<void>('/logout', { method: 'POST' }); onUnauthorized(''); }
    catch (error) { handleError(error, true); }
    finally { setModalPending(false); }
  }

  const queueFiles = useCallback((files: File[]) => {
    if (!listing.max_file_bytes) { notify('正在读取空间限制，请稍后再试。', true); return; }
    const accepted: UploadTask[] = []; const rejected: string[] = [];
    for (const file of files) {
      if (file.size > listing.max_file_bytes) { rejected.push(file.name); continue; }
      accepted.push({ id: `${Date.now()}-${Math.random().toString(36).slice(2)}`, file, pinned: uploadPinned, progress: 0, status: 'queued' });
    }
    if (accepted.length) { setUploads(current => [...current.filter(t => !['complete', 'cancelled'].includes(t.status)), ...accepted]); setFilter('all'); setSearch(''); setQuery(''); setOffset(0); }
    if (rejected.length) notify(`${rejected.length} 个文件超过单文件 ${size(listing.max_file_bytes)} 限制，已跳过。`, true);
  }, [listing.max_file_bytes, uploadPinned, notify]);

  useEffect(() => {
    if (uploadRequests.current.size) return;
    const task = uploads.find(item => item.status === 'queued');
    if (!task) return;
    const xhr = new XMLHttpRequest(); uploadRequests.current.set(task.id, xhr);
    const update = (patch: Partial<UploadTask>) => { if (live.current) setUploads(current => current.map(item => item.id === task.id ? { ...item, ...patch } : item)); };
    update({ status: 'uploading' });
    xhr.open('POST', `/api/files?pinned=${task.pinned}`); xhr.setRequestHeader('X-CSRF-Token', getCSRF()); xhr.withCredentials = true;
    xhr.upload.onprogress = event => { if (event.lengthComputable) update({ progress: Math.min(99, Math.round(event.loaded / event.total * 100)) }); };
    xhr.onload = () => {
      uploadRequests.current.delete(task.id); if (!live.current) return;
      if (xhr.status >= 200 && xhr.status < 300) { update({ status: 'complete', progress: 100 }); void refreshRef.current(true); }
      else {
        let message = `上传失败（${xhr.status}），请稍后重试。`;
        try { message = JSON.parse(xhr.responseText).error || message; } catch { /* Non-JSON proxy response. */ }
        update({ status: 'error', error: message });
        if (xhr.status === 401) onUnauthorized('登录已过期，请重新输入共享密码。');
      }
    };
    xhr.onerror = () => { uploadRequests.current.delete(task.id); update({ status: 'error', error: '网络连接中断，请重试上传。' }); };
    xhr.onabort = () => { uploadRequests.current.delete(task.id); update({ status: 'cancelled' }); };
    const form = new FormData(); form.append('file', task.file); xhr.send(form);
  }, [uploads, onUnauthorized]);

  function cancelUpload(task: UploadTask) {
    const xhr = uploadRequests.current.get(task.id);
    if (xhr) xhr.abort(); else setUploads(current => current.map(item => item.id === task.id ? { ...item, status: 'cancelled' } : item));
  }
  function retryUpload(task: UploadTask) { setUploads(current => current.map(item => item.id === task.id ? { ...item, status: 'queued', progress: 0, error: undefined } : item)); }

  useEffect(() => {
    const enter = (event: DragEvent) => { if (!event.dataTransfer?.types.includes('Files') || modalOpen) return; event.preventDefault(); dragDepth.current++; setDragging(true); };
    const over = (event: DragEvent) => { if (event.dataTransfer?.types.includes('Files')) event.preventDefault(); };
    const leave = () => { dragDepth.current = Math.max(0, dragDepth.current - 1); if (!dragDepth.current) setDragging(false); };
    const drop = (event: DragEvent) => { if (!event.dataTransfer?.types.includes('Files')) return; event.preventDefault(); dragDepth.current = 0; setDragging(false); if (!modalOpen) queueFiles([...event.dataTransfer.files]); };
    const paste = (event: ClipboardEvent) => { if (modalOpen) return; const files = [...(event.clipboardData?.items || [])].filter(item => item.kind === 'file' && item.type.startsWith('image/')).map(item => item.getAsFile()).filter((file): file is File => !!file); if (files.length) { event.preventDefault(); queueFiles(files); } };
    const keydown = (event: KeyboardEvent) => { if (event.metaKey || event.ctrlKey || event.altKey || modalOpen || (event.target as HTMLElement)?.closest('input,textarea,select,[contenteditable]')) return; if (event.key === '/') { event.preventDefault(); searchInput.current?.focus(); } else if (event.key.toLowerCase() === 'u') { event.preventDefault(); fileInput.current?.click(); } };
    window.addEventListener('dragenter', enter); window.addEventListener('dragover', over); window.addEventListener('dragleave', leave); window.addEventListener('drop', drop); window.addEventListener('paste', paste); window.addEventListener('keydown', keydown);
    return () => { window.removeEventListener('dragenter', enter); window.removeEventListener('dragover', over); window.removeEventListener('dragleave', leave); window.removeEventListener('drop', drop); window.removeEventListener('paste', paste); window.removeEventListener('keydown', keydown); };
  }, [queueFiles, modalOpen]);

  const usedPercent = listing.max_total_bytes ? Math.min(100, listing.used_bytes / listing.max_total_bytes * 100) : 0;
  const retentionCaption = settings ? settings.retention_days ? `闲置 ${settings.retention_days} 天后自动清理` : '自动清理已关闭' : '正在读取保留规则…';
  return <>
    <aside class="sidebar" aria-label="主导航">
      <a class="brand" href="/" onClick={event => { event.preventDefault(); chooseFilter('all'); setSearch(''); window.scrollTo({ top: 0, behavior: 'smooth' }); }} aria-label="PureBoard 首页"><Brand/></a>
      <div class="workspace"><span class="workspace-icon"><Icon name="home"/></span><div><div class="workspace-name">我的共享空间</div><div class="workspace-sub">所有设备，一处相连</div></div><span class="private-dot" aria-hidden="true"/></div>
      <div class="nav-label">WORKSPACE</div>
      <nav class="nav-list">{(['all', 'text', 'image', 'file'] as Filter[]).map(value => <button key={value} class={`nav-button ${filter === value ? 'active' : ''}`} aria-current={filter === value ? 'page' : undefined} onClick={() => chooseFilter(value)}><Icon name={value === 'all' ? 'grid' : value}/>{names[value]}<span class="nav-count">{loaded ? listing.counts[value] : '—'}</span></button>)}<div class="nav-divider"/><button class={`nav-button ${filter === 'pinned' ? 'active' : ''}`} aria-current={filter === 'pinned' ? 'page' : undefined} onClick={() => chooseFilter('pinned')}><Icon name="pin"/>永久保留<span class="nav-count">{loaded ? listing.counts.pinned : '—'}</span></button><button class="nav-button" onClick={openSettings}><Icon name="settings"/>空间设置</button></nav>
      <div class="sidebar-bottom"><div class="retention-note"><Icon name="leaf"/><strong>轻装上阵，空间常新。</strong><p>{retentionCaption}。<br/>重要的，记得设为永久保留。</p><button onClick={openSettings}>管理保留规则<Icon name="arrow"/></button></div><div class="storage"><div class="storage-top"><span><Icon name="drive"/>空间用量</span><span>{usedPercent.toFixed(1)}%</span></div><div class="storage-bar" role="meter" aria-label="存储使用率" aria-valuenow={Math.round(usedPercent)} aria-valuemin={0} aria-valuemax={100}><div class="storage-fill" style={{ width: `${usedPercent}%` }}/></div><div class="storage-size">{loaded ? `${size(listing.used_bytes)} / ${size(listing.max_total_bytes)}` : '正在读取…'}</div></div><div class="sidebar-footer"><span>简单连接，自在分享</span><span class="version">v1.0</span></div></div>
    </aside>
    <main class="main">
      <header class="topbar"><a href="/" class="mobile-brand" aria-label="PureBoard 首页" onClick={event => { event.preventDefault(); chooseFilter('all'); setSearch(''); }}><Brand/></a><div class="breadcrumb"><Icon name="home"/><span>个人空间</span><span class="slash">/</span><b>{names[filter]}</b></div><div class="topbar-right"><label class="search-box"><Icon name="search"/><input ref={searchInput} type="search" placeholder="搜索内容或文件名…" aria-label="搜索内容或文件名" value={search} onInput={event => setSearch(event.currentTarget.value)}/><span class="keycap">/</span></label><span class="topbar-separator"/><span class="access-pill"><Icon name="lock"/>私人空间</span><button class="icon-button" onClick={openSettings} aria-label="空间设置" title="空间设置"><Icon name="settings"/></button><button class="icon-button" onClick={() => { setModalError(''); setConfirmLogout(true); }} aria-label="退出登录" title="退出登录"><Icon name="exit"/></button></div></header>
      <div class="content">
        <section class="intro" aria-labelledby="page-title"><div><div class="eyebrow">A LITTLE SPACE BETWEEN YOUR DEVICES</div><h1 id="page-title">文件，随手传<span>。</span></h1><p>把这一刻的内容，带到下一台设备。</p></div><div class="intro-actions"><button class="button primary" onClick={() => fileInput.current?.click()} disabled={!loaded}><Icon name="upload"/>上传文件<span class="keycap">U</span></button></div></section>
        <section class="compose-grid" aria-label="添加内容"><form class="compose-card note-composer" onSubmit={publish}><div class="compose-heading"><Icon name="text"/><label for="note-input">留一段文字</label><span class="right-hint">灵感、链接，或一小段代码</span></div><textarea ref={noteInput} id="note-input" placeholder="有什么想带到另一台电脑？粘贴在这里…" aria-label="要分享的文本" value={note} onInput={event => setNote(event.currentTarget.value)} disabled={publishing} maxLength={MAX_TEXT_BYTES}/>{noteBytes > MAX_TEXT_BYTES && <p class="inline-error">文本超过 1 MB，请缩短内容。</p>}<div class="compose-footer"><label class="checkbox-label"><input type="checkbox" checked={notePinned} onChange={event => setNotePinned(event.currentTarget.checked)} disabled={publishing}/>永久保留</label><button class="button primary" disabled={publishing || !note.trim() || noteBytes > MAX_TEXT_BYTES}>{publishing ? '添加中…' : '添加文本'}<Icon name="arrow"/></button></div></form>
          <div class="upload-composer"><button class="compose-card drop-zone" type="button" onClick={() => fileInput.current?.click()} disabled={!loaded} aria-label="选择或拖放文件上传"><span class="drop-shortcut">⌘ / Ctrl + V 粘贴图片</span><span class="upload-art" aria-hidden="true"><span class="art-back"/><span class="art-front"><Icon name="image"/></span><span class="art-dot"/><span class="art-dot"/></span><strong>拖放文件到这里，或<span>点击上传</span></strong><p>图片、文档、压缩包 · 支持多选{loaded ? ` · 单个最大 ${size(listing.max_file_bytes)}` : ''}</p></button><label class="checkbox-label upload-pin"><input type="checkbox" checked={uploadPinned} onChange={event => setUploadPinned(event.currentTarget.checked)}/>本次上传永久保留</label></div>
        </section>
        <input type="file" ref={fileInput} multiple hidden onChange={event => { queueFiles([...(event.currentTarget.files || [])]); event.currentTarget.value = ''; }}/>
        {uploads.length > 0 && <section class="upload-panel" aria-label="上传队列"><div class="upload-panel-heading"><h2>上传队列 <span>{uploads.filter(task => task.status === 'complete').length} / {uploads.length}</span></h2><button class="text-button" onClick={() => setUploads(current => current.filter(task => ['queued', 'uploading', 'error'].includes(task.status)))}>清除已完成</button></div>{uploads.map(task => <div class={`upload-row upload-${task.status}`} key={task.id}><div class="upload-file-icon"><Icon name={task.status === 'complete' ? 'check' : 'file'}/></div><div class="upload-file-info"><span class="upload-file-name" title={task.file.name}>{task.file.name}</span><div class="upload-file-meta">{size(task.file.size)} · {task.status === 'queued' ? '等待上传' : task.status === 'uploading' ? task.progress >= 99 ? '正在保存…' : `${task.progress}%` : task.status === 'complete' ? '上传完成' : task.status === 'cancelled' ? '已取消' : task.error}{task.pinned ? ' · 永久保留' : ''}</div>{task.status === 'uploading' && <progress max="100" value={task.progress} aria-label={`${task.file.name} 上传进度`}/>}</div>{['uploading', 'queued'].includes(task.status) ? <button class="icon-button" aria-label={`取消上传：${task.file.name}`} title="取消上传" onClick={() => cancelUpload(task)}><Icon name="x"/></button> : task.status === 'error' ? <button class="text-button" onClick={() => retryUpload(task)}>重试</button> : <Icon name={task.status === 'complete' ? 'check' : 'x'}/>}</div>)}</section>}
        <section aria-labelledby="library-title"><div class="library-heading"><div class="section-title"><h2 id="library-title" ref={libraryTitle} tabIndex={-1}>{filter === 'all' ? '最近添加' : names[filter]}</h2><span class="section-count">{loaded ? listing.total : '—'}</span>{loading && loaded && <span class="spinner tiny" aria-label="正在更新"/>}</div><div class="library-tools"><label class="sr-only" for="sort-select">排序方式</label><select id="sort-select" class="sort-select" value={sort} onChange={event => { setSort(event.currentTarget.value as Sort); setOffset(0); }}><option value="newest">最新添加优先</option><option value="oldest">最早添加优先</option><option value="name">按名称排序</option><option value="size">文件大小优先</option></select><div class="view-switch" aria-label="显示方式"><button class={!listView ? 'active' : ''} aria-label="网格视图" aria-pressed={!listView} onClick={() => setListView(false)}><Icon name="grid"/></button><button class={listView ? 'active' : ''} aria-label="列表视图" aria-pressed={listView} onClick={() => setListView(true)}><Icon name="list"/></button></div></div></div>
          <div class="filter-row"><div class="filter-tabs" role="group" aria-label="内容类型筛选">{(['all', 'text', 'image', 'file', 'pinned'] as Filter[]).map(value => <button key={value} class={`filter-tab ${filter === value ? 'active' : ''}`} aria-pressed={filter === value} onClick={() => chooseFilter(value)} title={names[value]}>{value !== 'all' && <Icon name={value === 'pinned' ? 'pin' : value}/>}<span class={value === 'pinned' ? 'sr-only' : 'filter-name'}>{value === 'text' ? '文本' : value === 'all' ? '全部' : names[value]}</span>{value !== 'pinned' && <span class="filter-count">{loaded ? listing.counts[value] : '—'}</span>}</button>)}</div><span class="retention-caption"><Icon name="clock"/>{retentionCaption}</span></div>
          {listError && <div class="error-banner" role="alert"><Icon name="info"/><span>{listError}{loaded ? ' 当前显示上一次成功读取的内容。' : ''}</span><button class="text-button" onClick={() => refresh()}>重试</button></div>}
          {!loaded && loading ? <div class="loading-state" role="status"><span class="spinner"/>正在打开共享空间…</div> : listing.items.length ? <div class={`items-grid ${listView ? 'list-view' : ''}`} aria-busy={loading}>{listing.items.map(item => <ItemCard key={item.id} item={item} pending={pendingIds.has(item.id)} onPin={pin} onCopy={copy} onDownload={download} onPreview={openPreview} onDelete={item => { setModalError(''); setDeleting(item); }}/>)}</div> : !listError && <div class="empty-state"><Icon name={query ? 'search' : filter === 'pinned' ? 'pin' : 'leaf'}/><h3>{query ? '没有找到相关内容' : filter === 'pinned' ? '把重要的内容留下' : '从第一条内容开始'}</h3><p>{query ? '换个关键词，或试试其他分类。' : filter === 'pinned' ? '点击内容下方的图钉，就不会被自动清理。' : '留一段文字，或拖入文件，在另一台设备接着用。'}</p>{query && <button class="button mt-5" onClick={() => { setSearch(''); setQuery(''); setOffset(0); }}>清除搜索</button>}</div>}
          {listing.total > PAGE_SIZE && <nav class="pagination" aria-label="分页"><button class="button" disabled={offset === 0 || loading} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>上一页</button><span>{Math.floor(offset / PAGE_SIZE) + 1} / {Math.ceil(listing.total / PAGE_SIZE)} 页 · 共 {listing.total} 条</span><button class="button" disabled={offset + PAGE_SIZE >= listing.total || loading} onClick={() => setOffset(offset + PAGE_SIZE)}>下一页</button></nav>}
        </section>
        <footer class="page-footer"><span class="footer-left"><Icon name="shield"/>私人共享空间 · 内容保存在你的服务器</span><span class="footer-right">{listError ? '连接暂时中断' : lastUpdated ? `列表更新于 ${lastUpdated}` : '正在连接…'}</span></footer>
      </div>
    </main>
    {showSettings && <Modal title="空间设置" onClose={() => { if (!modalPending) setShowSettings(false); }}><form onSubmit={saveSettings}><p class="modal-copy">让常用内容留下，让临时文件自动收尾。</p><label class="form-label" for="retention-days">自动清理期限</label><div class="field-row"><input id="retention-days" type="number" class="form-input" min="0" max="3650" step="1" value={settingsInput} onInput={event => { setSettingsInput(event.currentTarget.value); setConfirmShortening(false); }} required disabled={modalPending}/><span>天未使用</span></div><p class="form-help">下载、复制文本或主动打开大图后重新计时。<br/>设为 0 关闭自动清理；永久保留的内容始终不受影响。</p><div class="settings-note">缩短期限可能让现有内容在下一次清理时被删除。取消单条内容的永久保留后，会从取消时重新计时。</div>{shortening && <label class="checkbox-label confirm-checkbox"><input type="checkbox" checked={confirmShortening} onChange={event => setConfirmShortening(event.currentTarget.checked)}/>我了解部分现有内容可能提前到期并被清理</label>}<div class="settings-space"><div><span>当前用量</span><strong>{size(listing.used_bytes)} / {size(listing.max_total_bytes)}</strong></div><div><span>单文件上限</span><strong>{size(listing.max_file_bytes)}</strong></div></div><p class="form-help">所有已登录设备共享内容与操作权限。</p>{modalError && <p class="form-error" role="alert">{modalError}</p>}<div class="modal-actions"><button type="button" class="button" onClick={() => setShowSettings(false)} disabled={modalPending}>取消</button><button class="button primary" disabled={modalPending || !retentionValid || (shortening && !confirmShortening)}>{modalPending ? '保存中…' : '保存设置'}</button></div></form></Modal>}
    {preview && <Modal title={preview.name} onClose={() => setPreview(null)} wide>{preview.type === 'image' ? <div class="preview-image"><img src={itemURL(preview, 'preview')} alt={preview.name}/></div> : <><textarea class="preview-text" ref={previewText} value={preview.text || ''} readOnly aria-label="完整文本内容" onCopy={() => { void touch(preview).catch(error => handleError(error)); }}/>{manualCopy && <p class="form-help">浏览器暂不支持一键复制。点击「选中全文」，再按 Ctrl / ⌘ + C 复制。</p>}</>}<div class="preview-details"><span>{size(preview.size)}</span><Expiry item={preview}/></div><div class="modal-actions"><button class="button" onClick={() => setPreview(null)}>关闭</button>{preview.type === 'text' && manualCopy ? <button class="button primary" onClick={() => { previewText.current?.focus(); previewText.current?.select(); }}>选中全文</button> : <button class="button primary" onClick={() => preview.type === 'text' ? copy(preview) : download(preview)}><Icon name={preview.type === 'text' ? 'copy' : 'down'}/>{preview.type === 'text' ? '复制文本' : '下载原图'}</button>}</div></Modal>}
    {deleting && <Modal title="删除这条内容？" onClose={() => { if (!modalPending) setDeleting(null); }}><p class="modal-copy">「{deleting.name}」将从所有设备的共享列表中移除，文件会从服务器删除。此操作无法撤销。</p>{deleting.pinned && <div class="settings-note">这条内容目前已设为永久保留。</div>}{modalError && <p class="form-error" role="alert">{modalError}</p>}<div class="modal-actions"><button class="button" onClick={() => setDeleting(null)} disabled={modalPending}>保留</button><button class="button danger" onClick={removeItem} disabled={modalPending}>{modalPending ? '删除中…' : '删除内容'}</button></div></Modal>}
    {confirmLogout && <Modal title="退出共享空间？" onClose={() => { if (!modalPending) setConfirmLogout(false); }}><p class="modal-copy">退出后需要重新输入共享密码才能访问。{hasUploads ? '正在进行的上传会被取消。' : ''}{note.trim() ? '尚未添加的文本不会保存。' : ''}</p>{modalError && <p class="form-error" role="alert">{modalError}</p>}<div class="modal-actions"><button class="button" onClick={() => setConfirmLogout(false)} disabled={modalPending}>留在这里</button><button class="button primary" onClick={logout} disabled={modalPending}>{modalPending ? '退出中…' : '退出登录'}</button></div></Modal>}
    <div class={`toast ${notice ? 'show' : ''} ${noticeError ? 'toast-error' : ''}`} role="status" aria-live="polite"><Icon name={noticeError ? 'info' : 'check'}/><span>{notice}</span></div>
    {dragging && <div class="drag-screen" aria-hidden="true"><Icon name="upload"/><strong>松开，添加到共享空间</strong><span>支持多文件 · {uploadPinned ? '本次上传永久保留' : retentionCaption}</span></div>}
  </>;
}

function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [error, setError] = useState('');
  const [checkError, setCheckError] = useState('');
  const acceptSession = useCallback((value: Session) => { setCSRF(value.csrf_token || ''); setSession(value); setError(''); }, []);
  const unauthorize = useCallback((message = '登录已过期，请重新输入共享密码。') => { setCSRF(''); setSession({ authenticated: false }); setError(message); }, []);
  const check = useCallback(async () => { setCheckError(''); try { acceptSession(await api<Session>('/session')); } catch (error) { setCheckError(messageOf(error)); } }, [acceptSession]);
  useEffect(() => { void check(); }, [check]);
  if (!session) return <main class="app-loading"><div class="brand"><Brand/></div>{checkError ? <><p role="alert">{checkError}</p><button class="button primary" onClick={check}>重新连接</button></> : <p role="status"><span class="spinner"/>正在连接你的共享空间…</p>}</main>;
  return session.authenticated ? <Workspace onUnauthorized={unauthorize}/> : <Login onLogin={acceptSession} initialError={error}/>;
}

render(<App/>, document.getElementById('app')!);
