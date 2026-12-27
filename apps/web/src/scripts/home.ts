function initCopyButtons() {
  for (const button of document.querySelectorAll<HTMLButtonElement>('[data-copy-text], [data-copy-target]')) {
    let resetTimer: number | undefined;
    button.addEventListener('click', async () => {
      const targetId = button.dataset.copyTarget;
      const targetEl = targetId ? document.getElementById(targetId) : null;
      const text = button.dataset.copyText ?? targetEl?.textContent?.trim() ?? '';
      const label = button.querySelector<HTMLElement>('[data-copy-label]');
      if (!text || !label) return;

      const originalLabel = label.dataset.defaultLabel ?? label.textContent ?? 'Copy';
      label.dataset.defaultLabel = originalLabel;

      try {
        await navigator.clipboard.writeText(text);
        label.textContent = 'Copied';
        button.dataset.copied = 'true';
      } catch {
        if (targetEl) {
          const range = document.createRange();
          range.selectNodeContents(targetEl);
          const selection = window.getSelection();
          selection?.removeAllRanges();
          selection?.addRange(range);
          label.textContent = 'Selected';
        }
      }

      window.clearTimeout(resetTimer);
      resetTimer = window.setTimeout(() => {
        label.textContent = originalLabel;
        delete button.dataset.copied;
      }, 2200);
    });
  }
}

function initIntegrationTabs() {
  const tablist = document.querySelector<HTMLElement>('[data-home-tablist]');
  if (!tablist) return;

  const tabs = [...tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  const panelsRoot = document.getElementById('integration-panels');
  if (!tabs.length || !panelsRoot) return;

  const panels = new Map<string, HTMLElement>();
  for (const tab of tabs) {
    const key = tab.dataset.homeTab;
    const panel = key ? document.getElementById(`integration-panel-${key}`) : null;
    if (key && panel) panels.set(key, panel);
  }

  function selectTab(key: string, focusTab = false) {
    for (const tab of tabs) {
      const selected = tab.dataset.homeTab === key;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
      if (selected) {
        if (focusTab) tab.focus();
        tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    }
    for (const [panelKey, panel] of panels) {
      if (panelKey === key) panel.removeAttribute('hidden');
      else panel.setAttribute('hidden', 'until-found');
    }
  }

  for (const tab of tabs) {
    tab.addEventListener('click', () => {
      const key = tab.dataset.homeTab;
      if (key) selectTab(key);
    });
  }

  tablist.addEventListener('keydown', (event) => {
    const current = tabs.indexOf(document.activeElement as HTMLButtonElement);
    if (current === -1) return;
    let next = current;
    if (event.key === 'ArrowRight') next = (current + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') next = (current - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = tabs.length - 1;
    else return;
    event.preventDefault();
    const key = tabs[next]?.dataset.homeTab;
    if (key) selectTab(key, true);
  });

  panelsRoot.addEventListener('beforematch', (event) => {
    const panel = (event.target as Element | null)?.closest<HTMLElement>('[role="tabpanel"]');
    if (!panel) return;
    for (const [key, candidate] of panels) {
      if (candidate === panel) {
        selectTab(key);
        break;
      }
    }
  });
}

initCopyButtons();
initIntegrationTabs();
