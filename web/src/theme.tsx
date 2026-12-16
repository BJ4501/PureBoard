import { createContext, type ComponentChildren } from 'preact';
import { useContext, useState, useEffect, useLayoutEffect } from 'preact/hooks';
import { Icon } from './icons';

const key = 'pureboard.theme';
const media = matchMedia('(prefers-color-scheme: dark)');
const Theme = createContext({ dark: false, toggle: () => {} });
function preference() {
  try {
    const value = localStorage.getItem(key);
    if (value === 'dark' || value === 'light') return value === 'dark';
  } catch {
    /* Storage may be disabled. */
  }
  return null;
}
export function ThemeProvider({ children }: { children: ComponentChildren }) {
  const [manual, setManual] = useState(preference);
  const [system, setSystem] = useState(media.matches);
  const dark = manual ?? system;
  useEffect(() => {
    const change = () => setSystem(media.matches);
    media.addEventListener('change', change);
    return () => media.removeEventListener('change', change);
  }, []);
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute(
        'content',
        getComputedStyle(document.documentElement).getPropertyValue('--paper').trim(),
      );
  }, [dark]);
  function toggle() {
    setManual(!dark);
    try {
      localStorage.setItem(key, dark ? 'light' : 'dark');
    } catch {
      /* Keep the in-memory preference. */
    }
  }
  return <Theme.Provider value={{ dark, toggle }}>{children}</Theme.Provider>;
}
export function ThemeToggle({ className = 'icon-button' }: { className?: string }) {
  const { dark, toggle } = useContext(Theme);
  const label = dark ? '切换到浅色模式' : '切换到深色模式';
  return (
    <button type="button" class={className} aria-label={label} title={label} onClick={toggle}>
      <Icon name={dark ? 'sun' : 'moon'} />
    </button>
  );
}
