interface NavItem {
  link: HTMLAnchorElement;
  target: HTMLElement;
}

function getNavItems(nav: HTMLElement): NavItem[] {
  const items: NavItem[] = [];
  for (const link of nav.querySelectorAll<HTMLAnchorElement>('a[href^="#"]')) {
    const id = link.getAttribute('href')?.slice(1);
    if (!id) continue;
    const target = document.getElementById(id);
    if (!target) continue;
    items.push({ link, target });
  }
  return items;
}

function initDocsNav(nav: HTMLElement | null = document.querySelector<HTMLElement>('.docs-nav')) {
  if (!nav) return;
  const items = getNavItems(nav);
  if (items.length === 0) return;

  for (const { target } of items) {
    if (!target.hasAttribute('tabindex')) {
      target.setAttribute('tabindex', '-1');
    }
  }

  const setAriaCurrent = (activeLink: HTMLAnchorElement | null) => {
    for (const { link } of items) {
      if (link === activeLink) link.setAttribute('aria-current', 'true');
      else link.removeAttribute('aria-current');
    }
  };

  if (CSS.supports('scroll-target-group: auto')) {
    let raf1 = 0;
    let raf2 = 0;
    const syncAriaCurrent = () => {
      const currentLink = nav.querySelector<HTMLAnchorElement>('a:target-current');
      setAriaCurrent(currentLink);
    };
    const scheduleSync = () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      // Wait for the rendering step that updates :target-current after scrolling.
      raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(syncAriaCurrent);
      });
    };

    scheduleSync();
    document.fonts?.ready.then(scheduleSync);
    document.addEventListener('scrollend', scheduleSync);
    window.addEventListener('hashchange', scheduleSync);
    window.addEventListener('resize', scheduleSync, { passive: true });
    return;
  }

  let currentLink: HTMLAnchorElement | null = null;
  const setFallbackActive = (activeLink: HTMLAnchorElement | null) => {
    if (activeLink === currentLink) return;
    currentLink = activeLink;
    for (const { link } of items) {
      link.classList.toggle('target-current', link === activeLink);
    }
    setAriaCurrent(activeLink);
  };

  const resolveActiveLink = (): HTMLAnchorElement | null => {
    const atBottom =
      window.scrollY > 0 &&
      window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2;
    if (atBottom) {
      return items[items.length - 1]?.link ?? null;
    }

    const threshold = window.innerHeight * 0.5;
    let active = items[0]?.link ?? null;
    for (const { link, target } of items) {
      if (target.getBoundingClientRect().top <= threshold) {
        active = link;
      } else {
        break;
      }
    }
    return active;
  };

  let frame = 0;
  const scheduleResolve = () => {
    if (frame !== 0) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      setFallbackActive(resolveActiveLink());
    });
  };

  const observer = new IntersectionObserver(scheduleResolve, {
    rootMargin: '0px 0px -50% 0px',
    threshold: 0,
  });
  for (const { target } of items) {
    observer.observe(target);
  }

  window.addEventListener('scroll', scheduleResolve, { passive: true });
  window.addEventListener('resize', scheduleResolve, { passive: true });
  window.addEventListener('hashchange', scheduleResolve);
  setFallbackActive(resolveActiveLink());
}

initDocsNav();
