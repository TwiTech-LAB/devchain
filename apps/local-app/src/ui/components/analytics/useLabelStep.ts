import { useLayoutEffect, useRef, useState } from 'react';

// Used until the axis is measured.
const MAX_LABELS = 16;
// The bars and the axis share this gap (`gap-1`), so a label of n buckets spans n bars.
const GAP_PX = 4;

/**
 * Labels every n-th bucket so that each label fits the n buckets it spans. Every bar keeps its
 * accessible label, so a bucket without an axis label loses nothing for screen readers.
 */
export function useLabelStep(labels: readonly string[]) {
  const axis = useRef<HTMLDivElement>(null);
  const probes = useRef<HTMLDivElement>(null);
  const [step, setStep] = useState(() => Math.max(1, Math.ceil(labels.length / MAX_LABELS)));
  const key = labels.join('|');
  useLayoutEffect(() => {
    const element = axis.current;
    const texts = probes.current;
    if (!element || !texts) return;
    const measure = () => {
      const pitch = (element.clientWidth + GAP_PX) / Math.max(1, texts.children.length);
      const widest = Math.max(
        0,
        ...Array.from(texts.children, (probe) => probe.getBoundingClientRect().width),
      );
      // No layout (hidden or not rendered yet): keep the current step.
      if (!element.clientWidth || !widest) return;
      setStep(Math.max(1, Math.ceil((widest + GAP_PX + 1) / pitch)));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [key]);
  return { axis, probes, step };
}
