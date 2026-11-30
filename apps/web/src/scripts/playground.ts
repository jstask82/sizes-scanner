import { byId } from '../lib/dom';
import { createMeasurement } from '../lib/measurement';
import { cardSizes, exampleCss, exampleSizes, viewportRange } from '../lib/example';
import { enableCopy, setStatus, showMessage, showResults } from './results';

async function startPlayground() {
  const measurement = await createMeasurement(
    byId('measurement-host'),
    byId<HTMLImageElement>('preview-photo'),
    byId<HTMLImageElement>('card-photo'),
  );
  const preview = await createMeasurement(
    byId('preview-frame-host'),
    byId<HTMLImageElement>('preview-photo'),
    byId<HTMLImageElement>('card-photo'),
  );
  const slider = byId<HTMLInputElement>('viewport');
  const number = byId<HTMLInputElement>('viewport-number');
  const devices = document.querySelectorAll<HTMLButtonElement>('[data-viewport]');
  const sizes = byId('sizes');
  const form = byId<HTMLFormElement>('config');
  let revision = 0;
  let scanning = false;
  let scanTimer: number | undefined;
  const sizesMode = (kind: 'hero' | 'card') =>
    new FormData(form).get(kind === 'hero' ? 'sizes-mode' : 'card-sizes-mode');

  function currentSizes(kind: 'hero' | 'card') {
    if (sizesMode(kind) === 'auto') {
      if (kind === 'card') {
        const fallback = new FormData(form).get('card-fallback');
        if (fallback === 'valid') return `auto, ${cardSizes}`;
        if (fallback === 'invalid') return 'auto, 100vw';
      }
      return 'auto';
    }
    if (sizesMode(kind) === 'invalid') return '100vw';
    return kind === 'hero' ? exampleSizes : cardSizes;
  }

  function updateViewport(value: number) {
    const viewport = Math.max(viewportRange.min, Math.min(Math.round(value), viewportRange.max));
    slider.value = number.value = String(viewport);
    slider.setAttribute('aria-valuetext', viewport + ' pixels');
    slider.style.setProperty(
      '--progress',
      (100 * (viewport - viewportRange.min)) / (viewportRange.max - viewportRange.min) + '%',
    );
    for (const device of devices)
      device.setAttribute('aria-pressed', String(Number(device.dataset.viewport) === viewport));
    preview.measure(viewport);
    const canvas = byId('preview-canvas');
    const canvasStyle = getComputedStyle(canvas);
    const availableWidth =
      canvas.clientWidth - parseFloat(canvasStyle.paddingLeft) - parseFloat(canvasStyle.paddingRight);
    const scale = Math.min(1, availableWidth / viewport);
    const contentHeight = preview.getContentHeight();
    const scaledHeight = Math.ceil(contentHeight * scale);
    const frameHost = byId('preview-frame-host');
    frameHost.style.width = viewport * scale + 'px';
    frameHost.style.height = scaledHeight + 'px';
    preview.frame.style.height = contentHeight + 'px';
    canvas.style.height =
      scaledHeight +
      parseFloat(canvasStyle.paddingTop) +
      parseFloat(canvasStyle.paddingBottom) +
      parseFloat(canvasStyle.borderTopWidth) +
      parseFloat(canvasStyle.borderBottomWidth) +
      'px';
    preview.frame.style.transform = `scale(${scale})`;
  }

  function changed() {
    sizes.removeAttribute('aria-invalid');
    byId('card-sizes').removeAttribute('aria-invalid');
    revision++;
    setStatus('Updating results …');
    if (byId('result-content').hidden) {
      showMessage('Measuring the image layouts.');
    }
    window.clearTimeout(scanTimer);
    scanTimer = window.setTimeout(() => { void scan(); }, 80);
  }

  function updateHtml() {
    byId('card-fallback').hidden = sizesMode('card') !== 'auto';
    preview.setSizes(currentSizes('hero'), currentSizes('card'));
    for (const kind of ['hero', 'card'] as const) {
      const prefix = kind === 'hero' ? 'sizes' : 'card-sizes';
      byId(prefix + '-value').textContent = `sizes="${currentSizes(kind)}"`;
      byId(prefix + '-description').textContent =
        sizesMode(kind) === 'auto'
          ? kind === 'hero'
            ? 'Auto requires lazy loading. The hero image loads eagerly.'
            : 'Uses the rendered width for this lazy-loaded image.'
          : sizesMode(kind) === 'invalid'
            ? 'Uses 100vw, which does not match this layout at every viewport.'
            : 'Matches the example layout across viewports.';
    }
    byId('layout-html').textContent = preview.getLayoutHtml();
  }

  async function scan() {
    if (scanning) return;
    scanning = true;
    const scanRevision = revision;
    const heroSizes = currentSizes('hero');
    const cardSizes = currentSizes('card');
    byId('results').setAttribute('aria-busy', 'true');
    setStatus('Scanning …');
    try {
      const unit = new FormData(form).get('unit') === 'rem' ? 'rem' : 'px';
      const densities = String(new FormData(form).get('densities')).split(',').map(Number);
      const result = await measurement.scan(heroSizes, cardSizes, densities, unit, byId<HTMLInputElement>('require-srcset').checked, byId<HTMLInputElement>('require-auto-fallback').checked);
      if (scanRevision !== revision) return;
      if (result.images.length) showResults(result.images, result.measuredViewports.length, densities, measurement.rootFontSize);
      else {
        setStatus('No visible image', 'warn');
        showMessage('The image has no width across the measurement range. Check its CSS rules.');
      }
    } catch (error) {
      if (scanRevision !== revision) return;
      setStatus('Measurement error', 'warn');
      showMessage(
        error instanceof Error ? error.message : 'The layout could not be measured.',
      );
    } finally {
      updateViewport(slider.valueAsNumber);
      scanning = false;
      if (scanRevision !== revision) {
        window.clearTimeout(scanTimer);
        scanTimer = window.setTimeout(() => { void scan(); }, 80);
      } else {
        byId('results').removeAttribute('aria-busy');
      }
    }
  }

  slider.addEventListener('input', () => updateViewport(slider.valueAsNumber));
  new ResizeObserver(() => updateViewport(slider.valueAsNumber)).observe(byId('preview-canvas'));
  number.addEventListener('input', () => {
    if (number.validity.valid && Number.isFinite(number.valueAsNumber))
      updateViewport(number.valueAsNumber);
  });
  number.addEventListener('change', () =>
    updateViewport(
      Number.isFinite(number.valueAsNumber) ? number.valueAsNumber : slider.valueAsNumber,
    ),
  );
  for (const device of devices)
    device.addEventListener('click', () => updateViewport(Number(device.dataset.viewport)));
  sizes.addEventListener('change', () => {
    updateHtml();
    changed();
  });
  byId('card-sizes').addEventListener('change', () => {
    updateHtml();
    changed();
  });
  for (const input of form.querySelectorAll<HTMLInputElement>('[name="unit"], [name="densities"], [name="card-fallback"], #require-srcset, #require-auto-fallback')) {
    input.addEventListener('change', () => {
      updateHtml();
      changed();
    });
  }
  form.addEventListener('submit', (event) => {
    event.preventDefault();
  });
  byId('reset').addEventListener('click', () => {
    form.reset();
    slider.value = String(viewportRange.initial);
    updateHtml();
    updateViewport(slider.valueAsNumber);
    changed();
  });
  enableCopy();
  measurement.setCss(exampleCss);
  preview.setCss(exampleCss);
  updateHtml();
  updateViewport(slider.valueAsNumber);
  changed();
}

void startPlayground().catch(() => {
  setStatus('Measurement frame unavailable', 'warn');
  showMessage(
    'The measurement frame could not start. Reload the page or use a current browser.',
  );
});
