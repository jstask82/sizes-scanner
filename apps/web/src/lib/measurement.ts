import { hasWidthDescriptorInSrcset, scanImageLayout } from 'sizes-scanner/layout';
import type { SizeUnit } from 'sizes-scanner';
import { exampleCss, heroPlaceholder, viewportRange } from './example';

async function createFrame(
  host: HTMLElement,
  template: HTMLTemplateElement,
  mode: 'preview' | 'measurement',
) {
  const preview = mode === 'preview';
  const layout = template.cloneNode(true) as HTMLTemplateElement;
  // Firefox can speculatively fetch even the <template>'s image URLs in the parent page.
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
  }

  const frame = document.createElement('iframe');
  frame.title = preview ? 'Image layout preview' : 'Image layout measurement frame';
  frame.style.width = viewportRange.initial + 'px';
  frame.tabIndex = -1;
  // Chrome DevTools' paint observer triggers a sandbox error in visible frames.
  // The preview contains only our static template and blocks scripts via CSP.
  if (!preview) frame.setAttribute('sandbox', 'allow-same-origin');
  const ready = new Promise<void>((resolve) =>
    frame.addEventListener('load', () => resolve(), { once: true }),
  );
  frame.srcdoc = `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'; img-src ${location.origin} data:">
    ${preview ? `<link rel="preload" as="image" href="${heroPlaceholder}" type="image/avif">` : ''}
    <style>
      *{box-sizing:border-box}html,body{margin:0;overflow:hidden}
      body{background:#f3f5f1;color:#17231c;font-family:system-ui,sans-serif;padding-bottom:24px}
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
  const images = [...doc.images];
  const measure = (viewport: number) => {
    frame.style.width = viewport + 'px';
    // Flush the parent layout before reading media queries and geometry in its child document.
    frame.getBoundingClientRect();
  };
  return { frame, doc, frameWindow, images, measure };
}

export async function createPlaygroundLayout(
  previewHost: HTMLElement,
  measurementHost: HTMLElement,
  template: HTMLTemplateElement,
) {
  const [preview, measurement] = await Promise.all([
    createFrame(previewHost, template, 'preview'),
    createFrame(measurementHost, template, 'measurement'),
  ]);
  const { frame, doc, measure } = preview;
  const { frameWindow, images } = measurement;
  const rootFontSize = parseFloat(frameWindow.getComputedStyle(measurement.doc.documentElement).fontSize);
  const image = doc.querySelector<HTMLImageElement>('.image');
  const cardImage = doc.querySelector<HTMLImageElement>('.card-image');
  const layout = doc.querySelector<HTMLElement>('.layout');
  if (!image || !cardImage || !layout) throw new Error('The example layout is incomplete.');

  return {
    frame,
    rootFontSize,
    setSizes(heroSizes: string, cardSizes: string) {
      if (image.sizes !== heroSizes) image.sizes = heroSizes;
      if (cardImage.sizes !== cardSizes) cardImage.sizes = cardSizes;
    },
    getLayoutHtml() {
      const children = [...layout.children].map((child) => '  ' + child.outerHTML);
      return [doc.querySelector('.example-header')!.outerHTML, '<main class="layout">', ...children, '</main>'].join('\n');
    },
    getContentHeight() {
      return Math.ceil(doc.body.getBoundingClientRect().height);
    },
    measure,
    async scan(densities: number[], unit: SizeUnit, requireSrcset: boolean, requireAutoFallback: boolean) {
      // Both frames share the same template order. Audit the live preview's attributes
      // and read only geometry and media queries from the resized frame.
      const describeImage = (element: HTMLImageElement, index: number) => {
        const imgSrcset = element.getAttribute('srcset')?.trim() ?? '';
        return {
          id: String(index),
          selector: element.className ? `.${element.className.split(/\s+/).join('.')}` : `img:nth-of-type(${index + 1})`,
          src: element.getAttribute('src') ?? '',
          alt: element.alt,
          loading: element.getAttribute('loading'),
          hasSrcset: Boolean(imgSrcset),
          hasWidthSrcset: hasWidthDescriptorInSrcset(imgSrcset),
          currentSizes: element.getAttribute('sizes'),
        };
      };
      return scanImageLayout(
        preview.images.map(describeImage),
        (viewport, queries) => {
          measurement.measure(viewport);
          return {
            widths: new Map(images.map((element, index) => [String(index), element.getBoundingClientRect().width])),
            matchingQueries: new Set(queries.filter((query) => frameWindow.matchMedia(query).matches)),
          };
        },
        {
          minViewport: viewportRange.min,
          maxViewport: viewportRange.max,
          densities,
          unit,
          requireSrcset,
          requireAutoFallback,
          rootFontSize,
        },
      );
    },
  };
}
