export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Element #${id} is missing.`);
  return element as T;
}

export const formatWidth = new Intl.NumberFormat('en-US', {
  maximumFractionDigits: 2,
  useGrouping: false,
}).format;
