import type { ComponentChildren } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { Item } from './types';
import { Icon } from './icons';

export function Modal({
  title,
  onClose,
  children,
  wide = false,
  footer,
  closeButton = true,
}: {
  title: string;
  onClose: () => void;
  children: ComponentChildren;
  wide?: boolean;
  footer?: ComponentChildren;
  closeButton?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useRef(`modal-${Math.random().toString(36).slice(2)}`);
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const dialog = ref.current!;
    dialog.showModal();
    const observer = new ResizeObserver(() => {
      const el = heading.current;
      if (el && !el.classList.contains('expanded'))
        setClipped(el.scrollHeight > el.clientHeight + 1);
    });
    if (footer && heading.current) observer.observe(heading.current);
    return () => {
      observer.disconnect();
      dialog.close();
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog
      ref={ref}
      class={`modal ${wide ? 'preview-modal' : ''} ${footer ? 'has-footer' : ''}`}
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
        <h2 ref={heading} class={expanded ? 'expanded' : ''} title={title} id={titleId.current}>
          {title}
        </h2>
        {clipped && (
          <button
            class="icon-button expand-name"
            aria-expanded={expanded}
            aria-label={expanded ? '收起文件名' : '展开完整文件名'}
            onClick={() => setExpanded(!expanded)}
          >
            <Icon name="arrow" />
          </button>
        )}
        {closeButton && (
          <button class="icon-button" onClick={onClose} aria-label={`关闭${title}`}>
            <Icon name="x" />
          </button>
        )}
      </div>
      <div class="modal-body">{children}</div>
      {footer && <footer class="modal-footer">{footer}</footer>}
    </dialog>
  );
}

export function Expiry({ item }: { item: Item }) {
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
