import { useEffect, useRef, useState } from 'preact/hooks';
import type { RefObject } from 'preact';
import { api, APIError } from './api';
import { Brand, Icon } from './icons';
import type { Session } from './types';

function Loading({ children }: { children: string }) {
  return (
    <span class="auth-loading" role="status">
      <span class="spinner" aria-hidden="true" />
      {children}
    </span>
  );
}

function Feedback({ message }: { message: string }) {
  return (
    <p id="auth-feedback" role="alert" class="auth-feedback">
      {message}
    </p>
  );
}

export function authError(error: unknown) {
  if (error instanceof APIError) {
    if (error.status >= 500) return '服务暂不可用，请稍后重试。';
    return error.message;
  }
  return '连接中断，请重试。';
}

function useAuthTheme() {
  const [dark, setDark] = useState(() => matchMedia('(prefers-color-scheme: dark)').matches);
  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)');
    const change = () => setDark(media.matches);
    media.addEventListener('change', change);
    return () => media.removeEventListener('change', change);
  }, []);
  return [dark, setDark] as const;
}

export function ConnectionStatus({ error, onRetry }: { error: string; onRetry: () => void }) {
  const [dark] = useAuthTheme();
  return (
    <main class="app-loading auth" data-theme={dark ? 'dark' : 'light'}>
      <div class="brand">
        <Brand />
      </div>
      {error ? (
        <>
          <Feedback message={error} />
          <button class="button primary" onClick={onRetry}>
            重新连接
          </button>
        </>
      ) : (
        <Loading>正在连接…</Loading>
      )}
    </main>
  );
}

function PasswordField({
  input,
  value,
  onChange,
  invalid,
  pending,
  locked,
}: {
  input: RefObject<HTMLInputElement>;
  value: string;
  onChange: (value: string) => void;
  invalid: boolean;
  pending: boolean;
  locked: boolean;
}) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (pending || locked) setVisible(false);
  }, [pending, locked]);
  const label = visible ? '隐藏密码' : '显示密码';
  return (
    <>
      <label class="form-label" for="password">
        共享密码
      </label>
      <div class="password-field">
        <input
          ref={input}
          id="password"
          type={visible ? 'text' : 'password'}
          class="form-input"
          value={value}
          onInput={(e) => onChange(e.currentTarget.value)}
          autoComplete="current-password"
          autoCapitalize="none"
          spellcheck={false}
          required
          autoFocus={!locked}
          readOnly={pending}
          disabled={locked}
          aria-invalid={invalid}
          aria-describedby="auth-feedback"
        />
        <button
          type="button"
          aria-label={label}
          title={label}
          disabled={pending || locked}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => setVisible(!visible)}
        >
          <Icon name={visible ? 'eyeOff' : 'eye'} />
        </button>
      </div>
    </>
  );
}

function retryLabel(seconds: number) {
  const pad = (n: number) => String(n).padStart(2, '0');
  if (seconds >= 86400)
    return (
      Math.floor(seconds / 86400) + ' 天 ' + Math.floor((seconds % 86400) / 3600) + ' 小时后重试'
    );
  const hours = seconds >= 3600 ? pad(Math.floor(seconds / 3600)) + ':' : '';
  return hours + pad(Math.floor((seconds % 3600) / 60)) + ':' + pad(seconds % 60) + ' 后重试';
}

export function Login({
  session,
  onLogin,
  expired,
  hasDraft,
}: {
  session: Session;
  onLogin: (value: Session) => void;
  expired: boolean;
  hasDraft: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [password, setPassword] = useState('');
  const [pending, setPending] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const [error, setError] = useState(session.error || '');
  const [deadline, setDeadline] = useState(() =>
    session.retry_after ? Date.now() + session.retry_after * 1000 : 0,
  );
  const [until, setUntil] = useState(session.blocked_until);
  const [clock, setClock] = useState(Date.now);
  const remaining = Math.max(0, Math.ceil((deadline - clock) / 1000));
  const [dark, setDark] = useAuthTheme();
  useEffect(() => {
    if (!deadline) return;
    const tick = () => {
      const now = Date.now();
      setClock(now);
      if (now >= deadline) {
        setDeadline(0);
        setError('');
        setUntil(undefined);
      }
    };
    const timer = setInterval(tick, 1000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [deadline]);
  useEffect(() => {
    if (invalid && !pending) {
      input.current?.focus();
      input.current?.select();
    }
  }, [invalid, pending]);
  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!password || pending || remaining) return;
    setPending(true);
    setError('');
    setInvalid(false);
    try {
      onLogin(await api<Session>('/login', { method: 'POST', body: JSON.stringify({ password }) }));
    } catch (err) {
      setError(authError(err));
      if (err instanceof APIError) {
        setInvalid(err.status === 401);
        if (err.retryAfter) {
          const now = Date.now();
          setPassword('');
          setClock(now);
          setDeadline(now + err.retryAfter * 1000);
          setUntil(err.blockedUntil);
        }
      }
    } finally {
      setPending(false);
    }
  }
  const themeLabel = dark ? '切换到浅色模式' : '切换到深色模式';
  const retryDate = new Date(until || deadline);
  return (
    <main class="login-page auth" data-theme={dark ? 'dark' : 'light'}>
      <section class="login-panel" aria-labelledby="login-title">
        <div class="login-header">
          <div class="brand login-brand">
            <Brand />
          </div>
          <button
            type="button"
            class="theme-toggle"
            aria-label={themeLabel}
            title={themeLabel}
            onClick={() => setDark(!dark)}
          >
            <Icon name={dark ? 'sun' : 'moon'} />
          </button>
        </div>
        <h1 id="login-title">{expired ? '重新登录共享空间' : '登录共享空间'}</h1>
        {expired && (
          <p role="status" class="session-hint">
            {hasDraft
              ? '登录已过期。重新登录后将恢复本页草稿。'
              : '登录已过期，请重新输入共享密码。'}
          </p>
        )}
        <form onSubmit={submit}>
          <PasswordField
            input={input}
            value={password}
            onChange={(value) => {
              setPassword(value);
              setInvalid(false);
              setError('');
            }}
            invalid={invalid}
            pending={pending}
            locked={remaining > 0}
          />
          <Feedback message={error} />
          {remaining > 0 && (
            <p class="retry-time">
              可重试时间{' '}
              <time dateTime={retryDate.toISOString()}>
                {retryDate.toLocaleString('zh-CN', { hour12: false })}
              </time>
            </p>
          )}
          <button
            class="button primary login-submit"
            disabled={pending || !password || remaining > 0}
          >
            {pending ? <Loading>登录中…</Loading> : remaining ? retryLabel(remaining) : '登录'}
          </button>
        </form>
      </section>
    </main>
  );
}
