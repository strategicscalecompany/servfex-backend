export type IncludedItem = { label: string; imageUrl: string };
export type RequirementItem = { label: string; iconUrl: string };

const text = (value: unknown) => String(value ?? '').trim();

export function normalizeIncludedItems(value: unknown): IncludedItem[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => {
      if (typeof item === 'string') return { label: item.trim(), imageUrl: '' };
      return {
        label: text(item?.label || item?.title || item?.text),
        imageUrl: text(item?.imageUrl || item?.iconUrl),
      };
    })
    .filter((item) => item.label || item.imageUrl);
}

export function includedLabels(items: IncludedItem[]): string[] {
  return items.map((item) => item.label).filter(Boolean);
}

export function resolveIncludedItems(pkg: { includedItems?: unknown; whatsIncluded?: unknown }): IncludedItem[] {
  const rich = normalizeIncludedItems(pkg?.includedItems);
  if (rich.length > 0) return rich;
  return normalizeIncludedItems(pkg?.whatsIncluded);
}

export function mergeIncludedImages(incoming: unknown, existing: { includedItems?: unknown; whatsIncluded?: unknown }): IncludedItem[] {
  const previous = resolveIncludedItems(existing);
  return normalizeIncludedItems(incoming).map((item) => {
    if (item.imageUrl) return item;
    const match = previous.find((row) => row.label && row.label === item.label);
    return { label: item.label, imageUrl: match?.imageUrl || '' };
  });
}

export function normalizeRequirements(value: unknown): RequirementItem[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => {
      if (typeof item === 'string') return { label: item.trim(), iconUrl: '' };
      return {
        label: text(item?.label || item?.title),
        iconUrl: text(item?.iconUrl || item?.imageUrl),
      };
    })
    .filter((item) => item.label || item.iconUrl);
}

export function mergeRequirementImages(incoming: unknown, existing: unknown): RequirementItem[] {
  const previous = normalizeRequirements(existing);
  return normalizeRequirements(incoming).map((item) => {
    if (item.iconUrl) return item;
    const match = previous.find((row) => row.label && row.label === item.label);
    return { label: item.label, iconUrl: match?.iconUrl || '' };
  });
}

export function withCatalogContent<T extends Record<string, any>>(pkg: T): T {
  const includedItems = resolveIncludedItems(pkg);
  return {
    ...pkg,
    includedItems,
    whatsIncluded: includedLabels(includedItems).length ? includedLabels(includedItems) : pkg.whatsIncluded,
    requirements: normalizeRequirements(pkg.requirements),
  };
}
