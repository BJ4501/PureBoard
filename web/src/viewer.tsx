import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Icon } from './icons';
import type { Item } from './types';

type Point = { x: number; y: number };
type Mode = 'fit' | 'width' | 'original' | 'custom';

export function ImageViewer({ item, onLoaded }: { item: Item; onLoaded: () => void }) {
  const frame = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [dimensions, setDimensions] = useState('');
  const [scale, setScale] = useState(1);
  const [mode, setMode] = useState<Mode>('fit');
  const controls = useRef({ zoom: (_factor: number) => {}, select: (_mode: Mode) => {} });
  useLayoutEffect(() => {
    if (state !== 'ready') return;
    const box = frame.current!,
      img = image.current!;
    const w = img.naturalWidth,
      h = img.naturalHeight;
    let current = 1,
      selected: Mode = h >= 3 * w ? 'width' : 'fit';
    const points = new Map<number, Point>();
    const center = () => ({ x: box.clientWidth / 2, y: box.clientHeight / 2 });
    const fit = () => Math.min(1, box.clientWidth / w, box.clientHeight / h);
    function apply(value: number, next: Mode, anchor = center(), destination = anchor) {
      // Keep the same image point under the cursor (or the pinch midpoint).
      const x =
        (box.scrollLeft + anchor.x - Math.max(0, (box.clientWidth - w * current) / 2)) / current;
      const y =
        (box.scrollTop + anchor.y - Math.max(0, (box.clientHeight - h * current) / 2)) / current;
      current = Math.min(Math.max(8, box.clientWidth / w), Math.max(fit(), value));
      selected = next;
      img.style.width = w * current + 'px';
      img.style.height = h * current + 'px';
      box.scrollLeft = next === 'width' ? 0 : x * current - destination.x;
      box.scrollTop = next === 'width' ? 0 : y * current - destination.y;
      setScale(current);
      setMode(next);
    }
    function select(next: Mode) {
      const value =
        next === 'fit'
          ? fit()
          : next === 'width'
            ? box.clientWidth / w
            : next === 'original'
              ? 1
              : current;
      apply(value, next);
    }
    controls.current = { zoom: (factor) => apply(current * factor, 'custom'), select };
    const observer = new ResizeObserver(() => select(selected));
    observer.observe(box);
    select(selected);
    function local(event: MouseEvent) {
      const rect = box.getBoundingClientRect();
      return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    }
    function wheel(event: WheelEvent) {
      // Leave ordinary vertical scrolling available for long images.
      if (
        selected === 'width' &&
        !event.ctrlKey &&
        !event.metaKey &&
        box.scrollHeight > box.clientHeight
      )
        return;
      event.preventDefault();
      apply(current * Math.exp(-Math.sign(event.deltaY) * 0.18), 'custom', local(event));
    }
    function toggle(event: MouseEvent) {
      event.preventDefault();
      if (Math.abs(current - 1) < 0.001) select('fit');
      else apply(1, 'original', local(event));
    }
    function down(event: PointerEvent) {
      if (event.button !== 0 || points.size >= 2) return;
      box.setPointerCapture(event.pointerId);
      points.set(event.pointerId, local(event));
    }
    const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
    const middle = (a: Point, b: Point) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
    function move(event: PointerEvent) {
      const before = points.get(event.pointerId);
      if (!before) return;
      const point = local(event);
      points.set(event.pointerId, point);
      if (points.size === 1) {
        box.scrollBy(before.x - point.x, before.y - point.y);
      } else {
        const other = Array.from(points.values()).find((p) => p !== point)!;
        apply(
          (current * distance(point, other)) / Math.max(1, distance(before, other)),
          'custom',
          middle(before, other),
          middle(point, other),
        );
      }
    }
    function up(event: PointerEvent) {
      points.delete(event.pointerId);
    }
    box.addEventListener('wheel', wheel, { passive: false });
    box.addEventListener('dblclick', toggle);
    box.addEventListener('pointerdown', down);
    box.addEventListener('pointermove', move);
    box.addEventListener('lostpointercapture', up);
    return () => {
      observer.disconnect();
      box.removeEventListener('wheel', wheel);
      box.removeEventListener('dblclick', toggle);
      box.removeEventListener('pointerdown', down);
      box.removeEventListener('pointermove', move);
      box.removeEventListener('lostpointercapture', up);
    };
  }, [state]);
  return (
    <div class="preview-image">
      <div
        class="image-viewport"
        ref={frame}
        tabIndex={state === 'ready' ? 0 : -1}
        aria-label="图片查看区域"
        role="region"
      >
        {state === 'loading' && (
          <div class="preview-status" role="status">
            <span class="spinner" />
            正在加载图片…
          </div>
        )}
        {state === 'error' ? (
          <div class="preview-status" role="alert">
            图片加载失败
            <button class="button" onClick={() => setState('loading')}>
              <Icon name="refresh" />
              重新加载
            </button>
          </div>
        ) : (
          <img
            ref={image}
            src={`/api/items/${encodeURIComponent(item.id)}/preview`}
            draggable={false}
            alt={item.name}
            hidden={state !== 'ready'}
            onError={() => setState('error')}
            onLoad={(event) => {
              const img = event.currentTarget;
              if (!img.isConnected || !img.naturalWidth) return;
              setDimensions(img.naturalWidth + ' × ' + img.naturalHeight);
              setState('ready');
              onLoaded();
            }}
          />
        )}
      </div>
      {state === 'ready' && (
        <div class="image-tools" role="group" aria-label="图片缩放">
          <span class="image-dimensions">{dimensions}</span>
          <button class="icon-button" aria-label="缩小" onClick={() => controls.current.zoom(0.8)}>
            −
          </button>
          <button
            class="zoom-value"
            aria-pressed={mode === 'original'}
            aria-label="原始尺寸"
            title="原始尺寸"
            onClick={() => controls.current.select('original')}
          >
            {Math.max(1, Math.round(scale * 100))}%
          </button>
          <button class="icon-button" aria-label="放大" onClick={() => controls.current.zoom(1.25)}>
            +
          </button>
          <button
            aria-pressed={mode === 'fit'}
            aria-label="适应窗口"
            onClick={() => controls.current.select('fit')}
          >
            <span class="fit-long">适应窗口</span>
            <span class="fit-short">整图</span>
          </button>
          <button
            aria-pressed={mode === 'width'}
            aria-label="适应宽度"
            onClick={() => controls.current.select('width')}
          >
            <span class="fit-long">适应宽度</span>
            <span class="fit-short">满宽</span>
          </button>
        </div>
      )}
    </div>
  );
}
