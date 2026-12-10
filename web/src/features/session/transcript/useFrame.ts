import { useCallback, useEffect, useRef } from 'react';

/** Reads the view at most once a frame. */
export function useFrame(read: () => void): () => void {
  const raf = useRef(0);
  useEffect(() => () => {
    if (raf.current && typeof cancelAnimationFrame !== 'undefined') cancelAnimationFrame(raf.current);
  }, []);
  return useCallback(() => {
    if (typeof requestAnimationFrame === 'undefined') return read();
    if (raf.current) return;
    raf.current = requestAnimationFrame(() => {
      raf.current = 0;
      read();
    });
  }, [read]);
}
