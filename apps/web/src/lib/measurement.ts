import { hasWidthDescriptorInSrcset, scanImageLayout, type LayoutImage, type PictureSource } from 'sizes-scanner/layout';
import type { SizeUnit } from 'sizes-scanner';
import { exampleCss, heroPlaceholder, viewportRange } from './example';

export type LogoSrcsetMode = 'none' | 'density';
export type CardPictureMode = 'avif-first' | 'webp-first' | 'mismatched-sizes';

export interface PlaygroundScanOptions {
  readonly minViewport: number;
  readonly maxViewport: number;
  readonly unit: SizeUnit;
  readonly rootFontSize: number;
  readonly tolerance: number;
  readonly densities: readonly number[];
  readonly selector: string;
  readonly requireSrcset: boolean;
  readonly requireAutoFallback: boolean;
  readonly pictureFormatOrder: readonly string[] | false;
  readonly extraViewports: readonly number[];
}

type RawPictureSource = {
  readonly srcset: string;
  readonly sizes: string | null;
  readonly media: string | null;
  readonly type: string | null;
};

type RawImageDescription = {
  readonly id: string;
  readonly selector: string;
  readonly src: string;
  readonly alt: string;
  readonly loading: string | null;
  readonly imgSrcset: string;
  readonly pictureSources: readonly RawPictureSource[];
  readonly currentSizes: string | null;
};

const PROBE_DATA_URI =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';

function measureContentWidth(node: Element, frameWindow: Window): number {
  const bounds = node.getBoundingClientRect();
  if (bounds.width === 0) return 0;
  const style = frameWindow.getComputedStyle(node);
  const width = Number.parseFloat(style.width);
  if (!Number.isFinite(width)) return bounds.width;
  const edges =
    style.boxSizing === 'border-box'
      ? Number.parseFloat(style.paddingLeft) +
        Number.parseFloat(style.paddingRight) +
        Number.parseFloat(style.borderLeftWidth) +
        Number.parseFloat(style.borderRightWidth)
      : 0;
  return Math.max(0, width - edges);
}

async function resolveSourceTypes(
  images: readonly RawImageDescription[],
  cache: Map<string, boolean>,
): Promise<readonly LayoutImage[]> {
  const unseenTypes = [
    ...new Set(
      images.flatMap((image) =>
        image.pictureSources
          .map((source) => source.type?.trim().toLowerCase())
          .filter((type): type is string => Boolean(type) && !cache.has(type!)),
      ),
    ),
  ];

  if (unseenTypes.length > 0) {
    const probes = unseenTypes.map((type) => {
      const picture = document.createElement('picture');
      const source = document.createElement('source');
      source.type = type;
      source.srcset = `${PROBE_DATA_URI}#source`;
      const img = document.createElement('img');
      img.src = `${PROBE_DATA_URI}#fallback`;
      picture.append(source, img);
      return img;
    });
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
      setTimeout(resolve, 32);
    });
    unseenTypes.forEach((type, index) => {
      cache.set(type, probes[index]?.currentSrc.endsWith('#source') ?? false);
    });
  }

  return images.map(({ imgSrcset, pictureSources, ...rest }) => {
    const resolvedSources: PictureSource[] = pictureSources.map((source) => {
      const type = source.type?.trim().toLowerCase();
      return type ? { ...source, typeSupported: cache.get(type) ?? false } : source;
    });
    return {
      ...rest,
      hasSrcset: Boolean(imgSrcset) || resolvedSources.length > 0,
      hasWidthSrcset: hasWidthDescriptorInSrcset(imgSrcset),
      pictureSources: resolvedSources,
    };
  });
}

function readPictureSources(element: Element): readonly RawPictureSource[] {
  const picture = element.parentElement?.tagName === 'PICTURE' ? element.parentElement : null;
  if (!picture) return [];
  const children = [...picture.children];
  const nodeIndex = children.indexOf(element);
  return children
    .slice(0, nodeIndex)
    .filter((node) => node.tagName === 'SOURCE' && Boolean(node.getAttribute('srcset')?.trim()))
    .map((source) => ({
      srcset: source.getAttribute('srcset')?.trim() ?? '',
      sizes: source.getAttribute('sizes'),
      media: source.getAttribute('media')?.trim() || null,
      type: source.getAttribute('type')?.trim() || null,
    }));
}

async function createFrame(
  host: HTMLElement,
  template: HTMLTemplateElement,
  mode: 'preview' | 'measurement',
) {
  const preview = mode === 'preview';
  const layout = template.cloneNode(true) as HTMLTemplateElement;
  // Firefox can speculatively fetch even the <template>'s image URLs in the parent page.
  for (const source of layout.content.querySelectorAll('source')) {
    if (preview) {
      if (source.dataset.srcset) source.srcset = source.dataset.srcset;
    } else {
      source.removeAttribute('srcset');
    }
    delete source.dataset.srcset;
  }
  for (const image of layout.content.querySelectorAll('img')) {
    if (preview) {
      if (image.dataset.srcset) image.srcset = image.dataset.srcset;
      image.src = image.dataset.src!;
    } else {
      // Keep intrinsic dimensions without selecting a new srcset candidate at every width.
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${image.width}" height="${image.height}"/>`;
      image.src = 'data:image/svg+xml,' + encodeURIComponent(svg);
    }
    delete image.dataset.src;
    delete image.dataset.srcset;
    delete image.dataset.densitySrcset;
  }

  const frame = document.createElement('iframe');
  frame.title = preview ? 'Image layout preview' : 'Image layout measurement frame';
  frame.style.width = viewportRange.initial + 'px';
  frame.tabIndex = -1;
  // Omit `sandbox` on both static frames: Chromium logs a sandbox script error when
  // DevTools or extensions run observers/callbacks in any `about:srcdoc` iframe
  // without `allow-scripts` (including hidden frames). Document scripts stay blocked via CSP.
  const ready = new Promise<void>((resolve) =>
    frame.addEventListener('load', () => resolve(), { once: true }),
  );
  frame.srcdoc = `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'; img-src ${location.origin} data:">
    ${preview ? `<link rel="preload" as="image" href="${heroPlaceholder}" type="image/avif">` : ''}
    <style>
      *{box-sizing:border-box}html,body{margin:0;overflow:hidden}
      body{background:#f3f5f1;color:#17231c;font-family:system-ui,sans-serif;padding-bottom:24px}
      picture{display:contents}
      .example-header{padding:20px 24px;border-bottom:1px solid #dce2d9;display:flex;justify-content:space-between;align-items:center;font-size:13px;font-weight:700;letter-spacing:.04em}
      .example-brand{display:flex;align-items:center;gap:8px}.example-logo{width:28px;height:28px;object-fit:cover;border-radius:5px}
      .example-intro{padding:32px 0 20px}
      .example-intro small{color:#62766a;font-size:11px;letter-spacing:.12em;text-transform:uppercase}
      .example-intro h1{margin:8px 0;font-size:clamp(22px,3vw,40px);letter-spacing:-.05em}
      .example-intro p{margin:0;color:#66756b;font-size:14px}
      .image{aspect-ratio:2.3;object-fit:cover}
      .story{max-width:680px;margin:32px auto;color:#44564a;font-size:16px;line-height:1.6}
      .story h2{color:#17231c;font-size:24px;letter-spacing:-.03em}
      .cards{margin:32px 0}
      .card{position:relative;overflow:hidden;display:flex;flex-direction:column;justify-content:flex-end;padding:24px;border-radius:5px;color:white;background:linear-gradient(145deg,#819d86,#324c47)}
      .card-image{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
      .card:first-child::after{content:'';position:absolute;inset:20% 0 0;background:linear-gradient(transparent,#101a18d9);pointer-events:none}
      .card:nth-child(2){background:linear-gradient(145deg,#b49b77,#574d4a)}
      .card:nth-child(3){background:linear-gradient(145deg,#7b9da8,#2c4650)}
      .card small{position:relative;z-index:1;font-size:11px;letter-spacing:.1em;text-transform:uppercase}
      .card h3{position:relative;z-index:1;margin:6px 0 0;font-size:clamp(18px,2vw,26px);line-height:1.1}
      .example-header{padding-inline:max(32px, calc((100% - 960px) / 2))}
      @media(max-width:639px){.example-header{padding-block:12px}.example-intro{padding-block:20px 16px}}
      ${exampleCss}
      ${preview ? '' : '.image{background-image:none}'}
    </style></head><body>${layout.innerHTML}</body></html>`;
  host.append(frame);
  // Give srcdoc its initial viewport before the browser chooses responsive images.
  frame.getBoundingClientRect();
  await ready;

  const doc = frame.contentDocument;
  if (!doc?.defaultView) throw new Error('The layout frame could not be loaded.');
  const frameWindow = doc.defaultView;
  const measure = (viewport: number) => {
    frame.style.width = viewport + 'px';
    // Flush the parent layout before reading media queries and geometry in its child document.
    frame.getBoundingClientRect();
  };
  return { frame, doc, frameWindow, measure };
}

export async function createPlaygroundLayout(
  previewHost: HTMLElement,
  measurementHost: HTMLElement,
  template: HTMLTemplateElement,
) {
  const logoDensitySrcset =
    template.content.querySelector<HTMLImageElement>('.example-logo')?.dataset.densitySrcset ?? '';

  const [preview, measurement] = await Promise.all([
    createFrame(previewHost, template, 'preview'),
    createFrame(measurementHost, template, 'measurement'),
  ]);
  const { frame, doc, measure } = preview;
  const { frameWindow } = measurement;
  const rootFontSize = parseFloat(frameWindow.getComputedStyle(measurement.doc.documentElement).fontSize);
  const logo = doc.querySelector<HTMLImageElement>('.example-logo');
  const image = doc.querySelector<HTMLImageElement>('.image');
  const cardImage = doc.querySelector<HTMLImageElement>('.card-image');
  const cardPicture = cardImage?.closest('picture') ?? null;
  const cardAvifSource = cardPicture?.querySelector<HTMLSourceElement>('source[type="image/avif"]') ?? null;
  const cardWebpSource = cardPicture?.querySelector<HTMLSourceElement>('source[type="image/webp"]') ?? null;
  const layout = doc.querySelector<HTMLElement>('.layout');
  if (!logo || !image || !cardImage || !cardPicture || !cardAvifSource || !cardWebpSource || !layout) {
    throw new Error('The example layout is incomplete.');
  }

  const typeSupportCache = new Map<string, boolean>();

  return {
    frame,
    rootFontSize,
    setSizes(heroSizes: string | null, cardSizes: string | null) {
      if (heroSizes === null) {
        if (image.hasAttribute('sizes')) image.removeAttribute('sizes');
      } else if (image.getAttribute('sizes') !== heroSizes) {
        image.setAttribute('sizes', heroSizes);
      }
      if (cardSizes === null) {
        if (cardImage.hasAttribute('sizes')) cardImage.removeAttribute('sizes');
      } else if (cardImage.getAttribute('sizes') !== cardSizes) {
        cardImage.setAttribute('sizes', cardSizes);
      }
    },
    setLogoSrcset(mode: LogoSrcsetMode) {
      if (mode === 'density' && logoDensitySrcset) {
        if (logo.getAttribute('srcset') !== logoDensitySrcset) {
          logo.setAttribute('srcset', logoDensitySrcset);
        }
      } else if (logo.hasAttribute('srcset')) {
        logo.removeAttribute('srcset');
      }
    },
    setCardPictureMode(mode: CardPictureMode, activeCardSizes: string | null) {
      const desiredOrder =
        mode === 'webp-first'
          ? [cardWebpSource, cardAvifSource, cardImage]
          : [cardAvifSource, cardWebpSource, cardImage];
      if (
        cardPicture.children.length !== desiredOrder.length ||
        desiredOrder.some((node, index) => cardPicture.children[index] !== node)
      ) {
        cardPicture.replaceChildren(...desiredOrder);
      }
      if (activeCardSizes === null) {
        if (cardAvifSource.hasAttribute('sizes')) cardAvifSource.removeAttribute('sizes');
      } else if (cardAvifSource.getAttribute('sizes') !== activeCardSizes) {
        cardAvifSource.setAttribute('sizes', activeCardSizes);
      }
      if (mode === 'mismatched-sizes') {
        const alternateSizes =
          activeCardSizes === null || activeCardSizes.trim() === '100vw' ? '50vw' : '100vw';
        if (cardWebpSource.getAttribute('sizes') !== alternateSizes) {
          cardWebpSource.setAttribute('sizes', alternateSizes);
        }
      } else if (activeCardSizes === null) {
        if (cardWebpSource.hasAttribute('sizes')) cardWebpSource.removeAttribute('sizes');
      } else if (cardWebpSource.getAttribute('sizes') !== activeCardSizes) {
        cardWebpSource.setAttribute('sizes', activeCardSizes);
      }
    },
    getLayoutHtml() {
      const children = [...layout.children].map((child) => '  ' + child.outerHTML);
      return [doc.querySelector('.example-header')!.outerHTML, '<main class="layout">', ...children, '</main>'].join('\n');
    },
    getContentHeight() {
      return Math.ceil(doc.body.getBoundingClientRect().height);
    },
    measure,
    async scan(options: PlaygroundScanOptions) {
      const selector = options.selector.trim() || 'img';
      let selectedPreview: Element[];
      let selectedMeasurement: Element[];
      try {
        selectedPreview = [...preview.doc.querySelectorAll(selector)];
        selectedMeasurement = [...measurement.doc.querySelectorAll(selector)];
      } catch {
        throw new Error(`Invalid CSS selector: "${selector}"`);
      }

      // Both frames share the same template order. Audit the live preview's attributes
      // and read only geometry and media queries from the resized frame.
      const rawImages: RawImageDescription[] = selectedPreview.map((element, index) => {
        const imgSrcset = element.getAttribute('srcset')?.trim() ?? '';
        const classList = typeof element.className === 'string' ? element.className.trim() : '';
        return {
          id: String(index),
          selector: classList
            ? `.${classList.split(/\s+/).join('.')}`
            : `${element.tagName.toLowerCase()}:nth-of-type(${index + 1})`,
          src: element.getAttribute('src') ?? '',
          alt: element.getAttribute('alt') ?? '',
          loading: element.getAttribute('loading'),
          imgSrcset,
          pictureSources: readPictureSources(element),
          currentSizes: element.getAttribute('sizes'),
        };
      });

      const layoutImages = await resolveSourceTypes(rawImages, typeSupportCache);
      return scanImageLayout(
        layoutImages,
        (viewport, queries) => {
          measurement.measure(viewport);
          return {
            widths: new Map(
              selectedMeasurement.map((element, index) => [
                String(index),
                measureContentWidth(element, frameWindow),
              ]),
            ),
            matchingQueries: new Set(queries.filter((query) => frameWindow.matchMedia(query).matches)),
          };
        },
        {
          minViewport: options.minViewport,
          maxViewport: options.maxViewport,
          densities: options.densities,
          unit: options.unit,
          tolerance: options.tolerance,
          requireSrcset: options.requireSrcset,
          requireAutoFallback: options.requireAutoFallback,
          rootFontSize: options.rootFontSize,
          pictureFormatOrder: options.pictureFormatOrder,
          extraViewports: options.extraViewports,
        },
      );
    },
  };
}
