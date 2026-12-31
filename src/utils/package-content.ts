export type IncludedItem = { label: string; imageUrl: string };
export type RequirementItem = { label: string; iconUrl: string };
export type DetailBlock = { id: string; title: string; text: string; imageUrl: string };

export const DEFAULT_DETAIL_SECTIONS = [
  'REQUIREMENTS',
  'ADDONS',
  'MEDIA',
  'HIGHLIGHTS',
  'PROCESS',
  'INCLUDED',
  'EQUIPMENT',
  'NOTE',
  'FAQ',
] as const;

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

export function normalizeDetailBlocks(value: unknown): DetailBlock[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const blocks: DetailBlock[] = [];
  for (const item of value) {
    const id = text(item?.id);
    const title = text(item?.title);
    const body = text(item?.text || item?.description);
    const imageUrl = text(item?.imageUrl);
    if (!id || seen.has(id) || (!title && !body && !imageUrl)) continue;
    seen.add(id);
    blocks.push({ id, title, text: body, imageUrl });
    if (blocks.length >= 12) break;
  }
  return blocks;
}

export function detailBlockKey(id: string): string {
  return `BLOCK:${id}`;
}

export function normalizeDetailSectionOrder(order: unknown, blocks: DetailBlock[]): string[] {
  const blockKeys = blocks.map((block) => detailBlockKey(block.id));
  const allowed = new Set<string>([...DEFAULT_DETAIL_SECTIONS, ...blockKeys]);
  const picked: string[] = [];
  if (Array.isArray(order)) {
    for (const key of order) {
      const value = text(key);
      if (!allowed.has(value) || picked.includes(value)) continue;
      picked.push(value);
    }
  }
  for (const key of DEFAULT_DETAIL_SECTIONS) {
    if (!picked.includes(key)) picked.push(key);
  }
  for (const key of blockKeys) {
    if (!picked.includes(key)) picked.push(key);
  }
  return picked;
}

export function withCatalogContent<T extends Record<string, any>>(pkg: T): T {
  const includedItems = resolveIncludedItems(pkg);
  const detailBlocks = normalizeDetailBlocks(pkg.detailBlocks);
  return {
    ...pkg,
    includedItems,
    whatsIncluded: includedLabels(includedItems).length ? includedLabels(includedItems) : pkg.whatsIncluded,
    requirements: normalizeRequirements(pkg.requirements),
    detailBlocks,
    detailSectionOrder: normalizeDetailSectionOrder(pkg.detailSectionOrder, detailBlocks),
  };
}
