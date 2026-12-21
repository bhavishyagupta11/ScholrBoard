import { useEffect, useMemo, useRef, useState } from 'react';

const isElementInViewport = (element) => {
  if (!element || typeof window === 'undefined') return true;
  const rect = element.getBoundingClientRect();
  return rect.top < window.innerHeight * 0.98 && rect.bottom > 0;
};

// Enhanced scroll animation hook with direction support
export const useScrollAnimation = (options = {}) => {
  const nodeRef = useRef(null);
  const observerRef = useRef(null);
  const [element, setElement] = useState(null);

  const compatRef = useMemo(
    () => ({
      get current() {
        return nodeRef.current;
      },
      set current(node) {
        nodeRef.current = node;
        setElement(node);
      },
    }),
    []
  );

  const {
    threshold = 0.05,
    rootMargin = '0px',
    direction = 'up',
    delay = 0,
    duration = 0.22,
    triggerOnce = true
  } = options;

  useEffect(() => {
    if (!element) return;
    const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const setVisibleStyles = () => {
      element.style.opacity = '1';
      element.style.transform = 'translate(0)';
    };

    const setInitialStyles = () => {
      element.style.opacity = '0';
      element.style.transition = `opacity ${duration}s ease-out, transform ${duration}s ease-out`;

      switch (direction) {
        case 'left':
          element.style.transform = 'translateX(-16px)';
          break;
        case 'right':
          element.style.transform = 'translateX(16px)';
          break;
        case 'up':
        default:
          element.style.transform = 'translateY(12px)';
          break;
      }

      if (delay > 0) {
        element.style.transitionDelay = `${Math.min(delay, 0.12)}s`;
      }
    };

    if (prefersReducedMotion || typeof IntersectionObserver === 'undefined' || isElementInViewport(element)) {
      setVisibleStyles();
      return;
    }

    setInitialStyles();
    const revealFallback = window.setTimeout(setVisibleStyles, 320);

    observerRef.current = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            setVisibleStyles();
            if (triggerOnce) {
              observerRef.current?.unobserve(entry.target);
            }
          } else if (!triggerOnce) {
            setInitialStyles();
          }
        });
      },
      { threshold, rootMargin }
    );

    observerRef.current.observe(element);

    return () => {
      window.clearTimeout(revealFallback);
      if (observerRef.current) {
        observerRef.current.disconnect();
      }
    };
  }, [element, threshold, rootMargin, direction, delay, duration, triggerOnce]);

  return compatRef;
};

// Enhanced staggered animation hook
export const useStaggeredAnimation = (itemCount, baseDelay = 0.08) => {
  const containerNodeRef = useRef(null);
  const [container, setContainer] = useState(null);
  const itemRefs = useRef([]);

  const containerRef = useMemo(
    () => ({
      get current() {
        return containerNodeRef.current;
      },
      set current(node) {
        containerNodeRef.current = node;
        setContainer(node);
      },
    }),
    []
  );

  useEffect(() => {
    if (!container) return;
    const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const revealItems = () => {
      itemRefs.current.forEach((item) => {
        if (item) {
          item.style.opacity = '1';
          item.style.transform = 'translateY(0)';
        }
      });
    };

    if (prefersReducedMotion || typeof IntersectionObserver === 'undefined' || isElementInViewport(container)) {
      revealItems();
      return;
    }

    itemRefs.current.forEach((item, index) => {
      if (item) {
        item.style.opacity = '0';
        item.style.transform = 'translateY(12px)';
        item.style.transition = 'opacity 0.22s ease-out, transform 0.22s ease-out';
        item.style.transitionDelay = `${Math.min(baseDelay + index * 0.04, 0.24)}s`;
      }
    });

    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            revealItems();
            observer.unobserve(entry.target);
          }
        });
      },
      { threshold: 0.05, rootMargin: '0px' }
    );

    observer.observe(container);
    const revealFallback = window.setTimeout(revealItems, 350);

    return () => {
      window.clearTimeout(revealFallback);
      observer.disconnect();
    };
  }, [container, itemCount, baseDelay]);

  const setItemRef = (index) => (el) => {
    itemRefs.current[index] = el;
  };

  return { containerRef, setItemRef };
};

// Legacy support for existing animation classes
export const useLegacyScrollAnimation = (options = {}) => {
  const elementRef = useRef(null);
  const observerRef = useRef(null);

  const {
    threshold = 0.1,
    rootMargin = '0px 0px -50px 0px',
    animationClass = 'fade-in-up',
    delay = 0,
    triggerOnce = true
  } = options;

  useEffect(() => {
    const element = elementRef.current;
    if (!element) return;

    element.classList.add(animationClass, 'gpu-accelerated');
    if (delay > 0) {
      element.style.animationDelay = `${Math.min(delay, 0.12)}s`;
    }

    if (isElementInViewport(element) || typeof IntersectionObserver === 'undefined') {
      element.classList.add('animate');
      return;
    }

    observerRef.current = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            requestAnimationFrame(() => {
              entry.target.classList.add('animate');
            });

            if (triggerOnce) {
              observerRef.current?.unobserve(entry.target);
            }
          } else if (!triggerOnce) {
            requestAnimationFrame(() => {
              entry.target.classList.remove('animate');
            });
          }
        });
      },
      {
        threshold,
        rootMargin
      }
    );

    observerRef.current.observe(element);

    return () => {
      if (observerRef.current) {
        observerRef.current.disconnect();
      }
    };
  }, [threshold, rootMargin, animationClass, delay, triggerOnce]);

  return elementRef;
};
