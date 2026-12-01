import { useEffect, useState } from "react";
import type { RefObject } from "react";

export interface AnnotationContentBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Locate the actual rendered image/PDF canvas inside a letterboxed stage and
 * express its rectangle relative to the stage. Both the presenter annotation
 * overlay and the jury-stage annotation layer use this, so saved coordinates
 * line up everywhere.
 */
export function useAnnotationContentBox(
  hostRef: RefObject<HTMLElement | null>,
  deps: unknown[],
): AnnotationContentBox | null {
  const [box, setBox] = useState<AnnotationContentBox | null>(null);

  useEffect(() => {
    let raf = 0;
    let resizeObserver: ResizeObserver | null = null;
    let mutationObserver: MutationObserver | null = null;

    const measure = () => {
      const host = hostRef.current;
      if (!host) {
        setBox(null);
        return;
      }
      const content = host.querySelector<HTMLElement>("[data-annotation-surface]");
      if (!content) {
        setBox((current) => (current === null ? current : null));
        return;
      }
      const hostRect = host.getBoundingClientRect();
      const contentRect = content.getBoundingClientRect();
      if (contentRect.width < 2 || contentRect.height < 2) return;
      const next: AnnotationContentBox = {
        left: Math.max(0, contentRect.left - hostRect.left),
        top: Math.max(0, contentRect.top - hostRect.top),
        width: contentRect.width,
        height: contentRect.height,
      };
      setBox((current) =>
        current &&
        Math.abs(current.left - next.left) < 0.5 &&
        Math.abs(current.top - next.top) < 0.5 &&
        Math.abs(current.width - next.width) < 0.5 &&
        Math.abs(current.height - next.height) < 0.5
          ? current
          : next,
      );
    };

    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(measure);
    };

    const attach = () => {
      resizeObserver?.disconnect();
      resizeObserver = new ResizeObserver(schedule);
      const host = hostRef.current;
      if (host) {
        resizeObserver.observe(host);
        const content = host.querySelector<HTMLElement>("[data-annotation-surface]");
        if (content) resizeObserver.observe(content);
      }
      schedule();
    };

    attach();
    mutationObserver = new MutationObserver(attach);
    if (hostRef.current) {
      mutationObserver.observe(hostRef.current, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["width", "height", "style", "class"],
      });
    }
    window.addEventListener("resize", schedule);
    return () => {
      cancelAnimationFrame(raf);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      window.removeEventListener("resize", schedule);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  return box;
}
