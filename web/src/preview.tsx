import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { api, APIError } from './api';
import { Icon } from './icons';
import { Expiry, Modal } from './modal';
import type { Item } from './types';
import { size } from './uploads';
import { ImageViewer } from './viewer';

export async function writeClipboard(text: string) {
  if (!window.isSecureContext || !navigator.clipboard) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

interface PreviewProps {
  item: Item;
  manual: boolean;
  onClose: () => void;
  onUnauthorized: (message: string) => void;
  download: (item: Item, signal: AbortSignal) => Promise<void>;
  onUse: (item: Item) => Promise<Item>;
  onImageLoaded: () => void;
}

export function Preview({
  item,
  manual,
  onClose,
  onUnauthorized,
  download,
  onUse,
  onImageLoaded,
}: PreviewProps) {
  const isText = item.type === 'text';
  const [text, setText] = useState(item.text_truncated ? null : (item.text ?? ''));
  const [loadError, setLoadError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [succeeded, setSucceeded] = useState(false);
  const [manualCopy, setManualCopy] = useState(manual);
  const field = useRef<HTMLTextAreaElement>(null);
  const lifetime = useRef(new AbortController());
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const signal = lifetime.current.signal;

  useLayoutEffect(
    () => () => {
      lifetime.current.abort();
      clearTimeout(timer.current);
    },
    [],
  );
  function report(reason: unknown, loading = false) {
    if (signal.aborted) return;
    if (reason instanceof APIError && reason.status === 401) {
      onUnauthorized(reason.message);
      return;
    }
    const message = reason instanceof Error ? reason.message : '操作失败，请重试。';
    if (loading) setLoadError(message);
    else setError(message);
  }
  useLayoutEffect(() => {
    if (!isText || !item.text_truncated) return;
    setLoadError('');
    api<Item>('/items/' + encodeURIComponent(item.id), { signal })
      .then((result) => {
        if (!signal.aborted) setText(result.text ?? '');
      })
      .catch((reason) => report(reason, true));
  }, [attempt]);

  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    let width = 0;
    const observer = new ResizeObserver(() => {
      if (width === el.clientWidth) return;
      width = el.clientWidth;
      el.style.height = 'auto';
      el.style.height = el.scrollHeight + 2 + 'px';
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [text]);

  function used() {
    void onUse(item).catch((reason) => report(reason));
  }
  function success() {
    clearTimeout(timer.current);
    setSucceeded(true);
    timer.current = setTimeout(() => setSucceeded(false), 2000);
  }
  async function act() {
    if (pending || succeeded) return;
    if (isText && manualCopy) {
      field.current?.focus();
      field.current?.select();
      return;
    }
    setPending(true);
    setError('');
    try {
      if (isText) {
        if (text === null) return;
        if (!(await writeClipboard(text))) {
          setManualCopy(true);
          return;
        }
        used();
      } else await download(item, signal);
      if (!signal.aborted) success();
    } catch (reason) {
      report(reason);
    } finally {
      if (!signal.aborted) setPending(false);
    }
  }
  function actionLabel() {
    if (pending) return isText ? '复制中…' : '准备中…';
    if (succeeded) return isText ? '已复制' : '已交给浏览器下载';
    if (isText) return manualCopy ? '选中全文' : '复制文本';
    return item.type === 'file' ? '下载文件' : '下载原图';
  }
  return (
    <Modal
      title={isText ? '文本预览' : item.name}
      wide={item.type !== 'file'}
      onClose={onClose}
      footer={
        <>
          {error && (
            <p class="form-error" role="alert">
              {error}
            </p>
          )}
          {isText && manualCopy && (
            <p class="form-help">
              请点击「选中全文」，<span class="desktop-copy">然后按 Ctrl+C 或 ⌘+C 复制。</span>
              <span class="mobile-copy">然后在系统菜单中选择「复制」。</span>
            </p>
          )}
          <div class="preview-bar">
            <div class="preview-details">
              <span>{size(item.size)}</span>
              <Expiry item={item} />
            </div>
            <button
              class={`button primary ${succeeded ? 'success' : ''}`}
              disabled={pending || succeeded || (isText && text === null)}
              onClick={act}
              aria-live="polite"
            >
              {pending ? (
                <span class="spinner" />
              ) : (
                <Icon name={succeeded ? 'check' : isText ? 'copy' : 'down'} />
              )}
              {actionLabel()}
            </button>
          </div>
        </>
      }
    >
      {item.type === 'image' && (
        <ImageViewer
          item={item}
          onLoaded={() => {
            onImageLoaded();
            used();
          }}
        />
      )}
      {isText &&
        (loadError ? (
          <div class="preview-status" role="alert">
            {loadError}
            <button class="button" onClick={() => setAttempt((n) => n + 1)}>
              <Icon name="refresh" />
              重新加载
            </button>
          </div>
        ) : text === null ? (
          <div class="preview-status" role="status">
            <span class="spinner" />
            正在加载全文…
          </div>
        ) : (
          <textarea
            ref={field}
            class="preview-text"
            readOnly
            value={text}
            rows={2}
            aria-label="完整文本内容"
            onCopy={(event) => {
              const el = event.currentTarget;
              if (el.selectionEnd > el.selectionStart) {
                used();
                success();
              }
            }}
          />
        ))}
    </Modal>
  );
}
