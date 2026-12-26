export const viewportRange = { min: 320, max: 1920, initial: 1280 } as const;

export const defaultPictureFormatOrder = ['image/heic', 'image/avif', 'image/webp'] as const;

export const exampleSizes = '(min-width: 1024px) 960px,\ncalc(100vw - 64px)';
export const heroUnreachableSizes = '(min-width: 640px) 50vw, (min-width: 1024px) 960px, 100vw';
export const cardSizes = '(min-width: 1024px) 304px, (min-width: 640px) calc((100vw - 88px) / 2), calc(100vw - 64px)';
export const cardUnreachableSizes = '(min-width: 640px) 50vw, (min-width: 1024px) 304px, 100vw';
export const cardInvalidSizes = 'screen and (min-width: 640px) 50vw, 100vw';
export const heroPlaceholder = `${import.meta.env.BASE_URL.replace(/\/$/, '')}/images/alpine-ridge-placeholder-960.avif`;

export const exampleCss = `.layout {
  width: calc(100% - 64px);
  max-width: 960px;
  margin-inline: auto;
}
.image {
  display: block;
  width: 100%;
  height: auto;
  background: #52625e url("${heroPlaceholder}") center / cover no-repeat;
}
.cards {
  display: grid;
  gap: 24px;
  grid-template-columns: 1fr;
}
@media (min-width: 640px) {
  .cards { grid-template-columns: repeat(2, 1fr); }
}
@media (min-width: 1024px) {
  .cards { grid-template-columns: repeat(3, 1fr); }
}
.card {
  aspect-ratio: 3 / 2;
}`;
