import type { ScannedImage } from 'sizes-scanner';
import { byId, formatWidth } from '../lib/dom';

export interface ShowResultsOptions {
  readonly viewportCount: number;
  readonly densities: readonly number[];
  readonly rootFontSize: number;
  readonly minViewport: number;
  readonly maxViewport: number;
  readonly logoHasDensitySrcset: boolean;
}

const statusLabels = {
  ok: 'Attribute matches',
  drift: 'Drift detected',
  unreachable: 'Unreachable rule',
  invalid: 'Invalid attribute',
  missing: 'Attribute missing',
  'no-sizes': 'Suggestion ready',
  'missing-srcset': 'srcset missing',
  auto: 'Automatic image width',
} as const;

function explainDrift({ audit, currentSizes, loading }: ScannedImage): string {
  if (!audit.worstDrift) return '';
  const { viewport, renderedWidth, predictedWidth } = audit.worstDrift;
  if (loading?.toLowerCase() === 'lazy' && /^auto\s*,/i.test(currentSizes?.trim() ?? '')) {
    return `At a viewport width of ${viewport} px, the image is ${formatWidth(renderedWidth)} px wide, but the fallback specifies ${formatWidth(predictedWidth)} px. Browsers that use auto use the rendered width instead.`;
  }
  return `At a viewport width of ${viewport} px, the image is ${formatWidth(renderedWidth)} px wide. Your sizes attribute specifies ${formatWidth(predictedWidth)} px.`;
}

function explainAudit(image: ScannedImage): string {
  const { audit } = image;
  const notes: string[] = [];

  if (audit.status === 'missing-srcset') {
    notes.push('No srcset found. Use the suggested widths to create responsive image variants.');
  } else if (audit.status === 'invalid') {
    if (audit.issues.includes('sizes="auto" requires loading="lazy"')) {
      notes.push('sizes="auto" requires loading="lazy". This image loads eagerly.');
    } else if (audit.issues[0]) {
      notes.push(audit.issues[0]);
    } else {
      notes.push(
        'The sizes attribute could not be evaluated across the measurement range. Check its CSS lengths, media queries, and fallback value.',
      );
    }
  } else if (audit.status === 'unreachable') {
    notes.push(
      'Unreachable entries in the attribute are “' +
        audit.unreachableEntries.join('”, “') +
        '”. Check their order and conditions.',
    );
    if (audit.issues.some((issue) => issue.startsWith('Max drift'))) {
      const driftNote = explainDrift(image);
      if (driftNote) notes.push(driftNote);
    }
  } else if (audit.status === 'missing') {
    notes.push(
      audit.issues.some((issue) => issue.includes('fallback'))
        ? 'The auto value has no fallback. Use the suggested sizes attribute for browsers that need one.'
        : 'The srcset is missing a sizes attribute. You can use the suggested value.',
    );
  } else if (audit.status === 'auto') {
    notes.push(
      'The browser determines the slot width for this lazy-loaded image. The suggestion provides an explicit alternative.',
    );
  } else if (audit.status === 'drift') {
    const driftNote = explainDrift(image);
    if (driftNote) notes.push(driftNote);
  }

  if (
    audit.status !== 'missing-srcset' &&
    audit.issues.includes('No srcset found on image or picture sources')
  ) {
    notes.push('No srcset found on image or picture sources.');
  }

  return notes.join(' ');
}

export function setStatus(label: string, tone = 'neutral') {
  const status = byId('result-status');
  status.textContent = label;
  status.dataset.tone = tone;
}

export function showMessage(message: string) {
  byId('result-content').hidden = true;
  const element = byId('result-message');
  element.textContent = message;
  element.hidden = false;
}

function setMetric(root: HTMLElement, name: string, value: number | undefined, unit = '') {
  const metric = root.querySelector<HTMLElement>(`[data-${name}]`)!;
  metric.textContent = value === undefined ? '–' : formatWidth(value);
  if (value !== undefined && unit) {
    const small = document.createElement('small');
    small.textContent = unit;
    metric.append(small);
  }
}

export function showResults(
  images: readonly ScannedImage[],
  {
    viewportCount,
    densities,
    rootFontSize = 16,
    minViewport = 320,
    maxViewport = 1920,
    logoHasDensitySrcset = false,
  }: ShowResultsOptions,
) {
  const template = byId<HTMLTemplateElement>('image-result-template');
  const content = byId('result-content');
  const issues = images.filter((image) => image.audit.issues.length > 0).length;
  setStatus(
    `${images.length} image${images.length === 1 ? '' : 's'} detected${issues ? ` · ${issues} with issues` : ''}`,
    issues ? 'error' : 'good',
  );
  const hero = images.find((image) => image.selector === '.image');
  byId('sizes').setAttribute(
    'aria-invalid',
    String(hero?.audit.status === 'invalid' || hero?.audit.status === 'unreachable'),
  );
  const cardImage = images.find((image) => image.selector === '.card-image');
  byId('card-sizes').setAttribute(
    'aria-invalid',
    String(cardImage?.audit.status === 'invalid' || cardImage?.audit.status === 'unreachable'),
  );
  const cards = images.map((image, index) => {
    const card = template.content.firstElementChild!.cloneNode(true) as HTMLElement;
    const name =
      image.selector === '.image'
        ? 'Hero image'
        : image.selector === '.card-image'
          ? 'Card image'
          : image.selector === '.example-logo'
            ? 'Logo'
            : image.selector;
    card.dataset.selector = image.selector;
    card.querySelector('[data-image-name]')!.textContent = name;
    card.querySelector('[data-image-alt]')!.textContent = image.alt || image.src;
    const status = card.querySelector<HTMLElement>('[data-image-status]')!;
    status.textContent = image.audit.issues.length
      ? `Error: ${statusLabels[image.audit.status]}`
      : image.warnings.length === 1 && image.warnings[0] === 'No srcset found on image or picture sources'
        ? 'Warning: srcset missing'
        : image.warnings.length
          ? 'Warning'
          : statusLabels[image.audit.status];
    status.dataset.tone = image.audit.issues.length
      ? 'error'
      : image.warnings.length
        ? 'warn'
        : 'good';
    const note = card.querySelector<HTMLElement>('[data-audit-note]')!;
    note.textContent = [explainAudit(image), ...image.warnings].filter(Boolean).join(' ');
    note.dataset.tone = image.audit.issues.length ? 'error' : 'warn';
    note.hidden = !note.textContent;
    setMetric(card, 'max-width', image.suggestedMaxWidth, 'CSS px');
    setMetric(card, 'variant-count', image.suggestedWidths.length);
    setMetric(card, 'drift', image.audit.maxDrift, 'px');
    setMetric(card, 'viewport-count', viewportCount);
    const sizes = card.querySelector<HTMLElement>('[data-suggested-sizes]')!;
    const widths = card.querySelector<HTMLElement>('[data-suggested-widths]')!;
    sizes.id = `suggested-sizes-${index}`;
    widths.id = `suggested-widths-${index}`;
    sizes.textContent = `sizes="${image.suggestedSizes.replaceAll(', ', ',\n       ')}"`;
    widths.textContent = '[' + image.suggestedWidths.join(', ') + ']';
    const copySizes = card.querySelector<HTMLButtonElement>('[data-copy-kind="sizes"]')!;
    const copyWidths = card.querySelector<HTMLButtonElement>('[data-copy-kind="widths"]')!;
    copySizes.dataset.copy = sizes.id;
    copySizes.setAttribute('aria-label', `Copy ${name} sizes attribute`);
    copyWidths.dataset.copy = widths.id;
    copyWidths.setAttribute('aria-label', `Copy ${name} srcset widths`);
    const astro = card.querySelector<HTMLElement>('[data-astro-example]')!;
    astro.id = `astro-example-${index}`;
    const importName =
      image.selector === '.image'
        ? 'heroImage'
        : image.selector === '.card-image'
          ? 'cardImage'
          : image.selector === '.example-logo'
            ? 'logoImage'
            : 'myImage';
    const className =
      image.selector === '.image'
        ? 'image'
        : image.selector === '.card-image'
          ? 'card-image'
          : image.selector === '.example-logo'
            ? 'example-logo'
            : '';
    const loading = image.loading?.toLowerCase();
    const isHero = image.selector === '.image';
    const isCard = image.selector === '.card-image';
    const hasAutoSuggestion = image.suggestedSizes.startsWith('auto, ');
    const usesCustomFontSize = rootFontSize !== 16 && /\drem\b/.test(image.suggestedSizes);
    const widthsOptionEntries = [
      ...(minViewport !== 320 ? [`minViewport: ${minViewport}`] : []),
      ...(maxViewport !== 1920 ? [`maxViewport: ${maxViewport}`] : []),
      ...(densities.join(',') !== '1,2' ? [`densities: [${densities.join(', ')}]`] : []),
      ...(usesCustomFontSize ? [`rootFontSize: ${rootFontSize}`] : []),
    ];
    const maxWidthOptionEntries = [
      ...(maxViewport !== 1920 ? [`maxViewport: ${maxViewport}`] : []),
      ...(usesCustomFontSize ? [`rootFontSize: ${rootFontSize}`] : []),
    ];
    const sizesExpr = hasAutoSuggestion ? 'fallbackSizes' : 'sizes';
    const widthsCall = widthsOptionEntries.length
      ? `deriveWidthsFromSizes(${sizesExpr}, { ${widthsOptionEntries.join(', ')} })`
      : `deriveWidthsFromSizes(${sizesExpr})`;
    const maxWidthCall = maxWidthOptionEntries.length
      ? `deriveMaxWidthFromSizes(sizes, { ${maxWidthOptionEntries.join(', ')} })`
      : 'deriveMaxWidthFromSizes(sizes)';
    const astroComponent = isCard ? 'Picture' : 'Image';
    astro.textContent = [
      '---',
      isHero
        ? "import { getImage, Image } from 'astro:assets';"
        : isCard
          ? "import { Picture } from 'astro:assets';"
          : "import { Image } from 'astro:assets';",
      isHero
        ? "import { deriveMaxWidthFromSizes, deriveWidthsFromSizes } from 'sizes-scanner';"
        : "import { deriveWidthsFromSizes } from 'sizes-scanner';",
      `import ${importName} from '../assets/your-image.jpg';`,
      '',
      ...(hasAutoSuggestion
        ? [
            `const fallbackSizes = ${JSON.stringify(image.suggestedSizes.slice(6))};`,
            'const sizes = `auto, ${fallbackSizes}`;',
          ]
        : [`const sizes = ${JSON.stringify(image.suggestedSizes)};`]),
      `const widths = ${widthsCall};`,
      ...(isHero
        ? [
            `const maxWidth = ${maxWidthCall};`,
            'const placeholder = await getImage({',
            `  src: ${importName},`,
            '  width: maxWidth,',
            `  height: Math.round((${importName}.height / ${importName}.width) * maxWidth),`,
            "  format: 'avif',",
            '  quality: 25,',
            '});',
          ]
        : []),
      '---',
      '',
      ...(isHero
        ? [
            '<!-- Simplified page example: add this link to your existing head. -->',
            '<head>',
            '  <!-- Preload the AVIF placeholder used as the hero background. -->',
            '  <!-- The placeholder can become the LCP image instead of a srcset candidate. -->',
            '  <link rel="preload" as="image" href={placeholder.src} type="image/avif" />',
            '  <!-- Other head elements omitted. -->',
            '</head>',
            '',
          ]
        : []),
      '<!-- Surrounding layout and styles omitted. -->',
      `<${astroComponent}`,
      `  src={${importName}}`,
      `  alt={${JSON.stringify(image.alt)}}`,
      ...(isCard ? ["  formats={['avif', 'webp']}"] : []),
      '  sizes={sizes}',
      '  widths={widths}',
      ...(isHero
        ? [
            '  width={maxWidth}',
            '  style={`background: #52625e url("${placeholder.src}") center / cover no-repeat`}',
          ]
        : []),
      ...(className ? [`  class="${className}"`] : []),
      ...(loading === 'eager' || loading === 'lazy' ? [`  loading="${loading}"`] : []),
      '/>',
    ].join('\n');
    card.querySelector('[data-astro-help]')!.textContent =
      (isHero
        ? `The maximum rendered width (${image.suggestedMaxWidth} CSS px) determines the AVIF background width. Depending on timing and browser heuristics, the placeholder may be reported as the LCP image instead of a srcset candidate. `
        : isCard
          ? 'Astro’s <Picture> component outputs AVIF and WebP <source> elements in the order listed in formats. '
          : '') +
      `Use an image at least ${Math.max(...image.suggestedWidths)} px wide to generate every listed srcset width.`;
    const copyAstro = card.querySelector<HTMLButtonElement>('[data-copy-kind="astro"]')!;
    copyAstro.dataset.copy = astro.id;
    copyAstro.setAttribute('aria-label', `Copy ${name} Astro example`);
    if (image.selector === '.example-logo') {
      const notes = card.querySelector<HTMLElement>('.astro-example')!;
      const heading = document.createElement('h3');
      heading.textContent = 'Usage notes';
      const explanation = document.createElement('p');
      explanation.textContent =
        'This logo is a raster image, so srcset variants can help serve an appropriate resolution. An SVG logo scales without raster variants, so requiring srcset for an SVG may flag an intentional choice (use --selector to exclude it).' +
        (logoHasDensitySrcset
          ? ' With 1x / 2x density descriptors set, srcset checks pass without requiring a sizes attribute.'
          : '');
      notes.replaceChildren(heading, explanation);
    }
    const rows = image.segments.map((segment) => {
      const row = document.createElement('tr');
      row.insertCell().textContent = `${segment.startViewport}–${segment.endViewport} px`;
      row.insertCell().textContent = segment.cssExpression;
      return row;
    });
    card.querySelector('[data-segments]')!.replaceChildren(...rows);
    return card;
  });
  content.replaceChildren(...cards);
  byId('result-message').hidden = true;
  content.hidden = false;
}

export function enableCopy() {
  byId('result-content').addEventListener('click', async (event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>('[data-copy]');
    if (!button) return;
    const code = byId(button.dataset.copy!);
    const label = button.querySelector('span')!;
    try {
      const text =
        button.dataset.copyKind === 'astro'
          ? code.textContent
          : code.textContent.replace(/\n\s+/g, ' ');
      await navigator.clipboard.writeText(text);
      label.textContent = 'Copied';
    } catch {
      const range = document.createRange();
      range.selectNodeContents(code);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      label.textContent = 'Text selected';
    }
    window.setTimeout(() => {
      label.textContent = 'Copy';
    }, 2200);
  });
}
