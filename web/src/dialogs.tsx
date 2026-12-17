import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { api, APIError } from './api';
import { Icon } from './icons';
import { Modal } from './modal';
import type { Item, Listing, Settings } from './types';
import { size } from './uploads';

interface DialogProps {
  onClose: () => void;
  onUnauthorized: (message?: string) => void;
}

function useRequest(onUnauthorized: DialogProps['onUnauthorized']) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  function report(e: unknown) {
    if (e instanceof APIError && e.status === 401) onUnauthorized(e.message);
    else setError(e instanceof Error ? e.message : '操作失败，请稍后重试。');
  }
  async function run(action: () => Promise<void>) {
    if (pending) return;
    setError('');
    setPending(true);
    try {
      await action();
    } catch (e) {
      report(e);
    } finally {
      setPending(false);
    }
  }
  return { pending, error, run, report, clear: () => setError('') };
}

function Actions({ error, children }: { error: string; children: ComponentChildren }) {
  return (
    <>
      {error && (
        <p class="form-error" role="alert">
          {error}
        </p>
      )}
      <div class="modal-actions">{children}</div>
    </>
  );
}

export function ConfirmDialog({
  title,
  children,
  danger = false,
  onClose,
  onUnauthorized,
  onConfirm,
}: DialogProps & {
  title: string;
  children: ComponentChildren;
  danger?: boolean;
  onConfirm: () => Promise<void>;
}) {
  const { pending, error, run } = useRequest(onUnauthorized);
  return (
    <Modal
      title={title}
      closeButton={false}
      onClose={() => {
        if (!pending) onClose();
      }}
      footer={
        <Actions error={error}>
          <button class="button" onClick={onClose} disabled={pending}>
            取消
          </button>
          <button
            class={danger ? 'button danger' : 'button primary'}
            disabled={pending}
            onClick={() => run(onConfirm)}
          >
            {pending ? (danger ? '删除中…' : '退出中…') : danger ? '确认删除' : '退出登录'}
          </button>
        </Actions>
      }
    >
      {children}
    </Modal>
  );
}

export function DeleteDetails({ item, src }: { item: Item; src: string }) {
  const [failed, setFailed] = useState(false);
  const text = item.type === 'text';
  return (
    <div>
      <div class="delete-details">
        {item.type === 'image' && !failed ? (
          <img src={src} alt="" onError={() => setFailed(true)} />
        ) : (
          <Icon name={item.type} />
        )}
        <div>
          <strong>{text ? item.text || item.name : item.name}</strong>
          <p>
            {text ? '文本' : item.type === 'image' ? '图片' : '文件'} · {size(item.size)} ·{' '}
            {new Date(item.created_at).toLocaleString('zh-CN', { hour12: false })}
          </p>
          {item.pinned && (
            <span class="expiry pinned">
              <Icon name="pin" />
              永久保留
            </span>
          )}
        </div>
      </div>
      <p class="delete-copy">删除后，所有设备都将无法访问这条内容。此操作无法撤销。</p>
    </div>
  );
}

export function SettingsDialog({
  listing,
  onClose,
  onUnauthorized,
  onSaved,
}: DialogProps & { listing: Listing; onSaved: (value: Settings) => void }) {
  const [base, setBase] = useState<Settings | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [enabled, setEnabled] = useState(false);
  const [input, setInput] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const warning = useRef<HTMLDivElement>(null);
  const [conflict, setConflict] = useState(false);
  const [discard, setDiscard] = useState(false);
  const { pending, error, run, report, clear } = useRequest(onUnauthorized);
  useEffect(() => {
    const controller = new AbortController();
    api<Settings>('/settings', { signal: controller.signal })
      .then((value) => {
        if (controller.signal.aborted) return;
        setBase(value);
        setEnabled(value.retention_days > 0);
        setInput(String(value.retention_days || 7));
      })
      .catch((e) => {
        if (!controller.signal.aborted) report(e);
      });
    return () => controller.abort();
  }, [attempt]);
  const days = enabled ? Number(input) : 0;
  const valid = !enabled || (/^\d+$/.test(input) && days >= 1 && days <= 3650);
  const dirty = !!base && (!valid || days !== base.retention_days);
  const risk = base && valid && enabled && (!base.retention_days || days < base.retention_days);
  const needsCheck = dirty && valid && (risk || conflict);
  const canSave = dirty && valid && (!needsCheck || confirmed) && !pending && !discard;
  const percent = listing.max_total_bytes
    ? Math.min(100, (listing.used_bytes / listing.max_total_bytes) * 100)
    : 0;
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  useEffect(() => {
    if (conflict) warning.current?.scrollIntoView({ block: 'nearest' });
  }, [base, conflict]);
  function edit() {
    setConfirmed(false);
    setDiscard(false);
    clear();
  }
  function close() {
    if (pending) return;
    if (dirty) setDiscard(!discard);
    else onClose();
  }
  async function save() {
    if (!base || !canSave) return;
    try {
      const result = await api<Settings>('/settings', {
        method: 'PUT',
        body: JSON.stringify({ version: base.version, retention_days: days }),
      });
      onSaved(result);
    } catch (e) {
      if (!(e instanceof APIError && e.status === 409 && e.settings)) throw e;
      setBase(e.settings);
      setConfirmed(false);
      setConflict(true);
    }
  }
  const footer = discard ? (
    <Actions error="">
      <button class="button" onClick={() => setDiscard(false)}>
        继续编辑
      </button>
      <button class="button danger" onClick={onClose}>
        放弃修改
      </button>
    </Actions>
  ) : (
    <Actions error={error}>
      <button class="button" onClick={close} disabled={pending}>
        取消
      </button>
      {base ? (
        <button class="button primary" form="settings-form" disabled={!canSave}>
          {pending ? '保存中…' : '保存设置'}
        </button>
      ) : (
        error && (
          <button
            class="button primary"
            onClick={() => {
              clear();
              setAttempt(attempt + 1);
            }}
          >
            重新加载
          </button>
        )
      )}
    </Actions>
  );
  return (
    <Modal
      title={discard ? '放弃未保存的修改？' : '空间设置'}
      footer={footer}
      onClose={close}
      closeButton={!pending}
    >
      {discard ? (
        <p class="delete-copy">新的清理规则尚未保存。放弃后，空间仍使用原来的规则。</p>
      ) : !base ? (
        <p role="status">{error ? '未能读取清理规则。' : '正在读取空间设置…'}</p>
      ) : (
        <form
          id="settings-form"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            if (canSave) void run(save);
          }}
        >
          <label class="cleanup-toggle">
            自动清理未使用的内容
            <input
              type="checkbox"
              role="switch"
              checked={enabled}
              disabled={pending}
              onChange={(e) => {
                edit();
                setEnabled(e.currentTarget.checked);
              }}
            />
          </label>
          {enabled ? (
            <>
              <div class="field-row">
                <label for="retention-days">连续</label>
                <input
                  class="form-input"
                  id="retention-days"
                  aria-label="连续未使用天数"
                  inputMode="numeric"
                  value={input}
                  disabled={pending}
                  aria-invalid={!valid}
                  aria-describedby={!valid ? 'days-error' : 'days-help'}
                  onInput={(e) => {
                    edit();
                    setInput(e.currentTarget.value);
                  }}
                />
                <span>天未使用后清理</span>
              </div>
              {!valid && (
                <p id="days-error" class="form-error" role="alert">
                  请输入 1～3650 的整数。要停用清理，请关闭开关。
                </p>
              )}
              <p id="days-help" class="form-help">
                下载、复制文本、打开大图或取消永久保留后重新计时。永久保留的内容不会自动清理。
              </p>
            </>
          ) : (
            <p class="form-help">自动清理已关闭，内容将保留至手动删除。</p>
          )}
          {(conflict || risk) && (
            <div ref={warning} class="retention-warning" role="status">
              {conflict && (
                <p>
                  其他设备已更新设置。当前
                  {base.retention_days ? '保留 ' + base.retention_days + ' 天' : '已关闭自动清理'}。
                  {dirty ? '已保留你的修改，请核对后再保存。' : '与本次修改一致，无需再次保存。'}
                </p>
              )}
              {risk && (
                <p>
                  {base.retention_days ? '缩短期限' : '开启自动清理'}
                  后，已超期的内容可能在下次清理时被删除。
                </p>
              )}
              {needsCheck && (
                <label class="check-label">
                  <input
                    type="checkbox"
                    checked={confirmed}
                    disabled={pending}
                    onChange={(e) => setConfirmed(e.currentTarget.checked)}
                  />
                  {enabled ? '确认按 ' + days + ' 天清理' : '确认关闭自动清理'}
                </label>
              )}
            </div>
          )}
          <div class="settings-section">
            <div class="storage-label">
              <strong>已用空间</strong>
              <span>
                {size(listing.used_bytes)} / {size(listing.max_total_bytes)}
              </span>
            </div>
            <div
              class="storage-bar"
              role="meter"
              aria-label="存储使用率"
              aria-valuenow={Math.round(percent)}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div class="storage-fill" style={{ width: percent + '%' }} />
            </div>
          </div>
          <div class="settings-section">
            <strong>访问权限</strong>
            <p class="form-help">所有登录设备均可查看、上传和删除内容。</p>
          </div>
        </form>
      )}
    </Modal>
  );
}
