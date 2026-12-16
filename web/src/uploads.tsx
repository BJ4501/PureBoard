import { useEffect, useState } from 'preact/hooks';
import { Icon } from './icons';
import type { UploadTask } from './types';

export function size(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

export function PastePreview({ file }: { file: File }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    const src = URL.createObjectURL(file);
    setUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [file]);
  return (
    <figure>
      {url && <img src={url} alt="待分享图片预览" />}
      <figcaption>
        {file.name} · {size(file.size)}
      </figcaption>
    </figure>
  );
}

const labels: Record<UploadTask['status'], string> = {
  queued: '等待上传',
  uploading: '上传中',
  saving: '正在保存',
  complete: '已完成',
  cancelled: '已取消',
  error: '失败',
  rejected: '超出限制',
  unknown: '结果未知',
};
export function active(task: UploadTask) {
  return ['queued', 'uploading', 'saving'].includes(task.status);
}
export function UploadQueue({
  tasks,
  cancel,
  retry,
  remove,
  refresh,
}: {
  tasks: UploadTask[];
  cancel: (task: UploadTask) => void;
  retry: (id?: string) => void;
  remove: (id?: string) => void;
  refresh: () => void;
}) {
  const summary = Object.entries(labels)
    .map(([status, label]) => {
      const count = tasks.filter((task) => task.status === status).length;
      return count ? `${label} ${count}` : '';
    })
    .filter(Boolean)
    .join(' · ');
  return (
    <section class="upload-queue" aria-label="上传队列">
      <div class="upload-queue-heading">
        <h2>上传队列</h2>
        {tasks.some((t) => t.status === 'error') && (
          <button class="text-button" onClick={() => retry()}>
            全部重试
          </button>
        )}
        {tasks.some((t) => !active(t)) && (
          <button class="text-button" onClick={() => remove()}>
            清除已结束
          </button>
        )}
      </div>
      <p class="queue-summary" role="status">
        {summary}
      </p>
      {tasks.map((task) => {
        const { file, status, id } = task;
        return (
          <div class={`upload-row upload-${status}`} key={id}>
            <div class="upload-file-icon">
              <Icon name="file" />
            </div>
            <div class="upload-file-info">
              <span class="upload-file-name" title={file.name}>
                {file.name}
              </span>
              <div class="upload-file-meta">
                {size(file.size)} · {labels[status]}
                {status === 'uploading' && ` ${task.progress}%`}
                {task.pinned && status !== 'cancelled' && status !== 'rejected' && ' · 永久保留'}
                {task.error && <div>{task.error}</div>}
                {status === 'unknown' && <div>请刷新列表核对文件，避免重复上传。</div>}
              </div>
              {status === 'uploading' && (
                <progress max="100" value={task.progress} aria-label={`${file.name} 上传进度`} />
              )}
            </div>
            {status === 'error' && (
              <button class="text-button" onClick={() => retry(id)}>
                重试
              </button>
            )}
            {status === 'unknown' && (
              <button class="text-button" onClick={refresh}>
                刷新列表
              </button>
            )}
            {status !== 'saving' && (
              <button
                class="icon-button"
                aria-label={`${active(task) ? '取消上传' : '移除记录'} ${file.name}`}
                onClick={() => (active(task) ? cancel(task) : remove(id))}
              >
                <Icon name="x" />
              </button>
            )}
          </div>
        );
      })}
    </section>
  );
}
