import { useCallback, useEffect, useRef, useState } from 'react';

export function useMapFullscreen() {
  const root = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(false);
  const nativeActive = useRef(false);
  const requested = useRef(false);
  const returnFocus = useRef<HTMLElement | null>(null);

  const exit = useCallback(() => {
    requested.current = false;
    if (document.fullscreenElement === root.current) {
      void document.exitFullscreen().then(() => setActive(false)).catch(() => setActive(false));
    } else setActive(false);
  }, []);

  const toggle = () => {
    if (active) { exit(); return; }
    returnFocus.current = document.activeElement as HTMLElement | null;
    requested.current = true;
    setActive(true);
    const element = root.current;
    if (element?.requestFullscreen) void element.requestFullscreen().catch(() => {});
  };

  useEffect(() => {
    const onFullscreenChange = () => {
      if (document.fullscreenElement === root.current) {
        nativeActive.current = true;
        if (!requested.current) void document.exitFullscreen().catch(() => {});
      } else if (nativeActive.current) { nativeActive.current = false; requested.current = false; setActive(false); }
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange);
  }, []);

  useEffect(() => {
    if (!active) return;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    root.current?.querySelector<HTMLButtonElement>('[data-map-fullscreen]')?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (document.querySelector('dialog[open]')) return;
      if (event.key === 'Escape') { event.preventDefault(); exit(); return; }
      if (event.key !== 'Tab') return;
      const controls = [...(root.current?.querySelectorAll<HTMLElement>('summary,button:not(:disabled),a[href],input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex]:not([tabindex="-1"])') ?? [])].filter(element => element.getClientRects().length);
      const first = controls[0]; const last = controls.at(-1);
      if (event.shiftKey && document.activeElement === first) { last?.focus(); event.preventDefault(); }
      else if (!event.shiftKey && document.activeElement === last) { first?.focus(); event.preventDefault(); }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = overflow;
      document.removeEventListener('keydown', onKey);
      if (returnFocus.current?.isConnected) returnFocus.current.focus({ preventScroll: true });
    };
  }, [active, exit]);

  return { root, active, toggle };
}
