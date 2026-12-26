import { byId } from '../lib/dom';
import {
  createPlaygroundLayout,
  type CardPictureMode,
  type LogoSrcsetMode,
  type PlaygroundScanOptions,
} from '../lib/measurement';
import {
  cardInvalidSizes,
  cardSizes,
  cardUnreachableSizes,
  exampleSizes,
  heroUnreachableSizes,
  viewportRange,
} from '../lib/example';
import { enableCopy, setStatus, showMessage, showResults } from './results';

const MIME_TYPE_PATTERN = /^image\/[a-z0-9!#$&^_.+-]+$/;

function setFieldError(inputs: HTMLInputElement | readonly HTMLInputElement[], errorId: string, message: string) {
  const list = Array.isArray(inputs) ? inputs : [inputs];
  for (const input of list) {
    if (message) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  }
  const errorEl = byId(errorId);
  errorEl.textContent = message;
  errorEl.hidden = !message;
}

function isValidCssSelector(selector: string): boolean {
  try {
    document.createDocumentFragment().querySelector(selector);
    return true;
  } catch {
    return false;
  }
}

async function startPlayground() {
  const preview = await createPlaygroundLayout(
    byId('preview-frame-host'),
    byId('measurement-host'),
    byId<HTMLTemplateElement>('example-layout'),
  );
  const defaultRootFontSize = preview.rootFontSize;

  const slider = byId<HTMLInputElement>('viewport');
  const number = byId<HTMLInputElement>('viewport-number');
  const devices = document.querySelectorAll<HTMLButtonElement>('[data-viewport]');
  const sizes = byId('sizes');
  const form = byId<HTMLFormElement>('config');
  const checkFormatOrderInput = byId<HTMLInputElement>('check-picture-format-order');
  const formatOrderInput = byId<HTMLInputElement>('picture-format-order');
  const toleranceInput = byId<HTMLInputElement>('tolerance');
  const minViewportInput = byId<HTMLInputElement>('min-viewport');
  const maxViewportInput = byId<HTMLInputElement>('max-viewport');
  const selectorInput = byId<HTMLInputElement>('selector');
  const selectorPresetButtons = document.querySelectorAll<HTMLButtonElement>('[data-selector-preset]');
  const rootFontSizeInput = byId<HTMLInputElement>('root-font-size');
  const extraViewportsInput = byId<HTMLInputElement>('extra-viewports');
  const scanParamsBadge = byId('scan-params-badge');

  rootFontSizeInput.defaultValue = String(defaultRootFontSize);
  rootFontSizeInput.value = String(defaultRootFontSize);

  let revision = 0;
  let scanning = false;
  let scanTimer: number | undefined;

  const sizesMode = (kind: 'hero' | 'card') =>
    String(new FormData(form).get(kind === 'hero' ? 'sizes-mode' : 'card-sizes-mode') ?? 'valid');

  const logoSrcsetMode = (): LogoSrcsetMode =>
    new FormData(form).get('logo-srcset-mode') === 'density' ? 'density' : 'none';

  const cardPictureMode = (): CardPictureMode => {
    const raw = new FormData(form).get('card-picture-mode');
    if (raw === 'webp-first' || raw === 'mismatched-sizes') return raw;
    return 'avif-first';
  };

  function currentSizes(kind: 'hero' | 'card'): string | null {
    const mode = sizesMode(kind);
    if (mode === 'missing') return null;
    if (mode === 'auto') {
      if (kind === 'card') {
        const fallback = new FormData(form).get('card-fallback');
        if (fallback === 'valid') return `auto, ${cardSizes}`;
        if (fallback === 'drift') return 'auto, 100vw';
        if (fallback === 'invalid') return `auto, ${cardInvalidSizes}`;
      }
      return 'auto';
    }
    if (mode === 'drift') return '100vw';
    if (mode === 'unreachable') return kind === 'hero' ? heroUnreachableSizes : cardUnreachableSizes;
    if (mode === 'invalid') return cardInvalidSizes;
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

  function syncControlStates() {
    formatOrderInput.disabled = !checkFormatOrderInput.checked;
    if (!checkFormatOrderInput.checked) {
      setFieldError(formatOrderInput, 'picture-format-order-error', '');
    }

    const activeSelector = selectorInput.value.trim();
    for (const button of selectorPresetButtons) {
      button.setAttribute('aria-pressed', String(button.dataset.selectorPreset === activeSelector));
    }

    let overrides = 0;
    if (toleranceInput.value.trim() !== '1') overrides++;
    if (
      minViewportInput.value.trim() !== String(viewportRange.min) ||
      maxViewportInput.value.trim() !== String(viewportRange.max)
    ) {
      overrides++;
    }
    if (activeSelector !== 'img') overrides++;
    if (rootFontSizeInput.value.trim() !== String(defaultRootFontSize)) overrides++;
    if (extraViewportsInput.value.trim() !== '') overrides++;

    scanParamsBadge.textContent = overrides ? `${overrides} custom` : '';
    scanParamsBadge.hidden = overrides === 0;
  }

  function readScanOptions(reportErrors: boolean): PlaygroundScanOptions | null {
    let valid = true;

    let pictureFormatOrder: readonly string[] | false = false;
    if (checkFormatOrderInput.checked) {
      const parts = formatOrderInput.value
        .split(',')
        .map((part) => part.trim().toLowerCase());
      const invalidFormat =
        parts.length === 0 ||
        parts.some((type) => !MIME_TYPE_PATTERN.test(type)) ||
        new Set(parts).size !== parts.length;
      if (invalidFormat) {
        valid = false;
        if (reportErrors) {
          setFieldError(
            formatOrderInput,
            'picture-format-order-error',
            'Enter unique image MIME types separated by commas (e.g. image/avif, image/webp).',
          );
        }
      } else {
        setFieldError(formatOrderInput, 'picture-format-order-error', '');
        pictureFormatOrder = parts;
      }
    } else {
      setFieldError(formatOrderInput, 'picture-format-order-error', '');
    }

    const tolerance = Number(toleranceInput.value);
    if (toleranceInput.value.trim() === '' || !Number.isFinite(tolerance) || tolerance < 0 || tolerance > 2000) {
      valid = false;
      if (reportErrors) {
        setFieldError(toleranceInput, 'tolerance-error', 'Enter a tolerance between 0 and 2000 px.');
      }
    } else {
      setFieldError(toleranceInput, 'tolerance-error', '');
    }

    const minViewport = Number(minViewportInput.value);
    const maxViewport = Number(maxViewportInput.value);
    const validMin =
      minViewportInput.value.trim() !== '' &&
      Number.isInteger(minViewport) &&
      minViewport >= 100 &&
      minViewport <= 4096;
    const validMax =
      maxViewportInput.value.trim() !== '' &&
      Number.isInteger(maxViewport) &&
      maxViewport >= 100 &&
      maxViewport <= 4096;
    if (!validMin || !validMax) {
      valid = false;
      if (reportErrors) {
        setFieldError(
          [minViewportInput, maxViewportInput],
          'viewport-range-error',
          'Enter whole pixel widths between 100 and 4096 px.',
        );
      }
    } else if (minViewport >= maxViewport) {
      valid = false;
      if (reportErrors) {
        setFieldError(
          [minViewportInput, maxViewportInput],
          'viewport-range-error',
          'Minimum viewport must be smaller than maximum viewport.',
        );
      }
    } else {
      setFieldError([minViewportInput, maxViewportInput], 'viewport-range-error', '');
    }

    const selector = selectorInput.value.trim();
    if (!selector || !isValidCssSelector(selector)) {
      valid = false;
      if (reportErrors) {
        setFieldError(
          selectorInput,
          'selector-error',
          selector ? `Invalid CSS selector: "${selector}".` : 'Enter a CSS selector (e.g. img or main img).',
        );
      }
    } else {
      setFieldError(selectorInput, 'selector-error', '');
    }

    const rootFontSize = Number(rootFontSizeInput.value);
    if (
      rootFontSizeInput.value.trim() === '' ||
      !Number.isFinite(rootFontSize) ||
      rootFontSize < 8 ||
      rootFontSize > 64
    ) {
      valid = false;
      if (reportErrors) {
        setFieldError(
          rootFontSizeInput,
          'root-font-size-error',
          'Enter a root font size between 8 and 64 px.',
        );
      }
    } else {
      setFieldError(rootFontSizeInput, 'root-font-size-error', '');
    }

    const rawExtra = extraViewportsInput.value.trim();
    const extraViewports: number[] = [];
    if (rawExtra !== '') {
      const parts = rawExtra.split(',').map((part) => part.trim());
      const parsed = parts.map((part) => (part === '' ? Number.NaN : Number(part)));
      if (parsed.some((value) => !Number.isInteger(value) || value < 1 || value > 4096)) {
        valid = false;
        if (reportErrors) {
          setFieldError(
            extraViewportsInput,
            'extra-viewports-error',
            'Enter comma-separated whole pixel widths between 1 and 4096 (e.g. 374, 375).',
          );
        }
      } else {
        setFieldError(extraViewportsInput, 'extra-viewports-error', '');
        extraViewports.push(...parsed);
      }
    } else {
      setFieldError(extraViewportsInput, 'extra-viewports-error', '');
    }

    if (!valid) return null;

    const unit = new FormData(form).get('unit') === 'rem' ? 'rem' : 'px';
    const densities = String(new FormData(form).get('densities')).split(',').map(Number);

    return {
      minViewport,
      maxViewport,
      unit,
      rootFontSize,
      tolerance,
      densities,
      selector,
      requireSrcset: byId<HTMLInputElement>('require-srcset').checked,
      requireAutoFallback: byId<HTMLInputElement>('require-auto-fallback').checked,
      pictureFormatOrder,
      extraViewports,
    };
  }

  function changed(reportErrors = true) {
    syncControlStates();
    sizes.removeAttribute('aria-invalid');
    byId('card-sizes').removeAttribute('aria-invalid');
    const options = readScanOptions(reportErrors);
    if (!options) return;
    revision++;
    setStatus('Updating results …');
    if (byId('result-content').hidden) {
      showMessage('Measuring the image layouts.');
    }
    window.clearTimeout(scanTimer);
    scanTimer = window.setTimeout(() => {
      void scan();
    }, 80);
  }

  function updateHtml() {
    byId('card-fallback').hidden = sizesMode('card') !== 'auto';
    const heroSizes = currentSizes('hero');
    const activeCardSizes = currentSizes('card');
    const logoMode = logoSrcsetMode();
    const pictureMode = cardPictureMode();

    preview.setSizes(heroSizes, activeCardSizes);
    preview.setLogoSrcset(logoMode);
    preview.setCardPictureMode(pictureMode, activeCardSizes);

    byId('logo-srcset-description').textContent =
      logoMode === 'density'
        ? 'Uses 1x and 2x density descriptors (28px / 56px). Satisfies srcset checks without requiring sizes.'
        : 'No srcset attribute. Triggers a warning by default, or an error when Flag missing srcset is enabled.';

    byId('card-picture-description').textContent =
      pictureMode === 'webp-first'
        ? 'Lists image/webp before image/avif, triggering a format order warning unless reordered or disabled.'
        : pictureMode === 'mismatched-sizes'
          ? 'Sets a different sizes attribute on the WebP source for the same media condition.'
          : 'Lists image/avif before image/webp, matching the default format order.';

    for (const kind of ['hero', 'card'] as const) {
      const prefix = kind === 'hero' ? 'sizes' : 'card-sizes';
      const value = kind === 'hero' ? heroSizes : activeCardSizes;
      const mode = sizesMode(kind);
      byId(prefix + '-value').textContent =
        value === null ? '<!-- sizes attribute omitted -->' : `sizes="${value}"`;
      byId(prefix + '-description').textContent =
        mode === 'auto'
          ? kind === 'hero'
            ? 'Auto requires lazy loading. The hero image loads eagerly.'
            : 'Uses the rendered width for this lazy-loaded image.'
          : mode === 'drift'
            ? 'Uses 100vw, which does not match this layout at every viewport.'
            : mode === 'unreachable'
              ? 'Orders (min-width: 640px) before (min-width: 1024px), shadowing the wider breakpoint.'
              : mode === 'invalid'
                ? 'Uses the media type "screen", which is rejected in HTML sizes attributes.'
                : mode === 'missing'
                  ? 'Omits sizes even though srcset uses width descriptors.'
                  : 'Matches the example layout across viewports.';
    }
    byId('layout-html').textContent = preview.getLayoutHtml();
  }

  async function scan() {
    if (scanning) return;
    const options = readScanOptions(true);
    if (!options) return;
    scanning = true;
    const scanRevision = revision;
    byId('results').setAttribute('aria-busy', 'true');
    setStatus('Scanning …');
    try {
      const result = await preview.scan(options);
      if (scanRevision !== revision) return;
      if (result.images.length) {
        showResults(result.images, {
          viewportCount: result.measuredViewports.length,
          densities: options.densities,
          rootFontSize: options.rootFontSize,
          minViewport: options.minViewport,
          maxViewport: options.maxViewport,
          logoHasDensitySrcset: logoSrcsetMode() === 'density',
        });
      } else {
        setStatus('No matching images', 'warn');
        showMessage(
          `No visible images matched selector "${options.selector}" across ${options.minViewport}–${options.maxViewport} px.`,
        );
      }
    } catch (error) {
      if (scanRevision !== revision) return;
      setStatus('Measurement error', 'error');
      showMessage(
        error instanceof Error ? error.message : 'The layout could not be measured.',
      );
    } finally {
      updateViewport(slider.valueAsNumber);
      scanning = false;
      if (scanRevision !== revision) {
        window.clearTimeout(scanTimer);
        scanTimer = window.setTimeout(() => {
          void scan();
        }, 80);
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

  for (const input of form.querySelectorAll<HTMLInputElement>(
    '[name="unit"], [name="densities"], [name="sizes-mode"], [name="card-sizes-mode"], [name="card-fallback"], [name="logo-srcset-mode"], [name="card-picture-mode"], #require-srcset, #require-auto-fallback, #check-picture-format-order',
  )) {
    input.addEventListener('change', () => {
      updateHtml();
      changed(true);
    });
  }

  const textAndNumberInputs = [
    formatOrderInput,
    toleranceInput,
    minViewportInput,
    maxViewportInput,
    selectorInput,
    rootFontSizeInput,
    extraViewportsInput,
  ];
  for (const input of textAndNumberInputs) {
    input.addEventListener('input', () => changed(false));
    input.addEventListener('change', () => changed(true));
    input.addEventListener('blur', () => {
      readScanOptions(true);
    });
  }

  for (const button of selectorPresetButtons) {
    button.addEventListener('click', () => {
      selectorInput.value = button.dataset.selectorPreset ?? 'img';
      changed(true);
    });
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    changed(true);
  });
  byId('reset').addEventListener('click', () => {
    form.reset();
    slider.value = String(viewportRange.initial);
    setFieldError(formatOrderInput, 'picture-format-order-error', '');
    setFieldError(toleranceInput, 'tolerance-error', '');
    setFieldError([minViewportInput, maxViewportInput], 'viewport-range-error', '');
    setFieldError(selectorInput, 'selector-error', '');
    setFieldError(rootFontSizeInput, 'root-font-size-error', '');
    setFieldError(extraViewportsInput, 'extra-viewports-error', '');
    updateHtml();
    updateViewport(slider.valueAsNumber);
    changed(true);
  });

  enableCopy();
  updateHtml();
  syncControlStates();
  updateViewport(slider.valueAsNumber);
  changed(true);
}

void startPlayground().catch(() => {
  setStatus('Measurement frame unavailable', 'error');
  showMessage(
    'The measurement frame could not start. Reload the page or use a current browser.',
  );
});
