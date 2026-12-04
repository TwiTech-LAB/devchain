/**
 * A test `IntersectionObserver` for jsdom, which has none. Like a browser, an observer reports
 * the state of a target after it starts to observe it. The test sets the state: `putInView`
 * puts every target inside a container in view and reports it to the observers of those targets.
 */
export function installIntersectionObserver() {
  const original = globalThis.IntersectionObserver;
  const inView = new Set<Element>();
  const observers = new Set<TestObserver>();
  const visible = (target: Element) => [...inView].some((container) => container.contains(target));

  class TestObserver {
    readonly targets = new Set<Element>();

    constructor(private readonly callback: IntersectionObserverCallback) {}

    observe(target: Element) {
      this.targets.add(target);
      observers.add(this);
      // A browser sends the first report after observe() returns.
      queueMicrotask(() => this.report([target]));
    }

    unobserve(target: Element) {
      this.targets.delete(target);
    }

    disconnect() {
      this.targets.clear();
      observers.delete(this);
    }

    takeRecords(): IntersectionObserverEntry[] {
      return [];
    }

    report(targets: Element[]) {
      const observed = targets.filter((target) => this.targets.has(target));
      if (observed.length === 0) return;
      this.callback(
        observed.map(
          (target) => ({ target, isIntersecting: visible(target) }) as IntersectionObserverEntry,
        ),
        this as unknown as IntersectionObserver,
      );
    }
  }

  globalThis.IntersectionObserver = TestObserver as unknown as typeof IntersectionObserver;

  return {
    putInView(container: Element) {
      inView.add(container);
      for (const observer of [...observers]) {
        observer.report([...observer.targets].filter((target) => container.contains(target)));
      }
    },
    restore() {
      globalThis.IntersectionObserver = original;
    },
  };
}
