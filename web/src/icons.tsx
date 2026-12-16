import type { ComponentChildren } from 'preact';

const paths: Record<string, ComponentChildren> = {
  eye: (
    <>
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  eyeOff: <path d="M3 3l18 18M9 5.5Q17 3 22 12l-3 4M5 7l-3 5q5 9 14 6M10 10a3 3 0 0 0 4 4" />,
  moon: <path d="M20.5 14A9 9 0 0 1 10 3.5 9 9 0 1 0 20.5 14Z" />,
  sun: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5" />
    </>
  ),
  logo: <path d="M5 5h9a4 4 0 0 1 0 8H5zM9 11h6a4 4 0 0 1 0 8H9z" />,
  grid: (
    <>
      <rect x="3.5" y="3.5" width="6" height="6" rx="1.2" />
      <rect x="14.5" y="3.5" width="6" height="6" rx="1.2" />
      <rect x="3.5" y="14.5" width="6" height="6" rx="1.2" />
      <rect x="14.5" y="14.5" width="6" height="6" rx="1.2" />
    </>
  ),
  text: <path d="M4 5h16M12 5v15M8 20h8M4 5v3m16-3v3" />,
  image: (
    <>
      <rect x="3" y="3" width="18" height="18" rx="3" />
      <circle cx="8.5" cy="8.5" r="1.5" />
      <path d="m4 18 5-5 3 3 4-5 5 7" />
    </>
  ),
  file: (
    <path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9zM14 3v6h6M8 13h8M8 17h5" />
  ),
  pin: <path d="m15 3 6 6-3 1-4 4v4l-3-3-5 5m1-13h4l4-4M7 7l-1 3 8 8" />,
  clock: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </>
  ),
  settings: (
    <>
      <path d="m10 3-.7 2.2-2 .9-2.1-.5-2 3.4 1.5 1.6v2.8L3.2 15l2 3.4 2.1-.5 2 .9L10 21h4l.7-2.2 2-.9 2.1.5 2-3.4-1.5-1.6v-2.8L20.8 9l-2-3.4-2.1.5-2-.9L14 3z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  search: (
    <>
      <circle cx="10.5" cy="10.5" r="6.5" />
      <path d="m16 16 4.5 4.5" />
    </>
  ),
  lock: (
    <>
      <rect x="5" y="10" width="14" height="11" rx="2" />
      <path d="M8 10V7a4 4 0 0 1 8 0v3M12 14v3" />
    </>
  ),
  upload: <path d="M12 16V3m-5 5 5-5 5 5M4 15v5a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-5" />,
  arrow: <path d="M4 12h16m-6-6 6 6-6 6" />,
  down: <path d="M12 3v13m-5-5 5 5 5-5M4 16v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4" />,
  copy: (
    <>
      <rect x="8" y="8" width="12" height="13" rx="2" />
      <path d="M15 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h3" />
    </>
  ),
  list: <path d="M9 5h12M9 12h12M9 19h12M3 5h1M3 12h1M3 19h1" />,
  drive: (
    <path d="m5 4-3 11v4a1 1 0 0 0 1 1h18a1 1 0 0 0 1-1v-4L19 4zM2 15h20M6 18h.01M10 18h.01" />
  ),
  check: <path d="m5 12 4 4L19 6" />,
  x: <path d="m6 6 12 12M18 6 6 18" />,
  leaf: <path d="M20 3C8 2 3 7 5 14c2 7 14 5 15-11ZM3 21 14 10" />,
  zip: <path d="M12 3v2m0 3v2m0 3v2m-2 2h4v4h-4zM5 3H4v18h3M19 3h1v18h-3" />,
  shield: <path d="m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6zM8 12l3 3 5-6" />,
  home: <path d="m3 10 9-7 9 7M5 9v12h14V9M9 21v-7h6v7" />,
  trash: <path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7" />,
  info: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v6m0-10v.1" />
    </>
  ),
  exit: (
    <>
      <path d="M9 4H4v16h5M12 12h9m-4-4 4 4-4 4" />
    </>
  ),
  refresh: (
    <>
      <path d="M20 7v5h-5M4 17v-5h5" />
      <path d="M6 7a7 7 0 0 1 12-1l2 3M4 15l2 3a7 7 0 0 0 12-1" />
    </>
  ),
};

export function Icon({ name, className = '' }: { name: string; className?: string }) {
  return (
    <svg
      class={`icon ${className}`}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.7"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      {paths[name] || paths.file}
    </svg>
  );
}

export function Brand() {
  return (
    <>
      <span class="brand-mark">
        <Icon name="logo" />
      </span>
      <span class="brand-word">PureBoard</span>
    </>
  );
}
