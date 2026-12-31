export type IncludedItem = { label: string; imageUrl: string };
export type RequirementItem = { label: string; iconUrl: string };
export type DetailBlockKind = 'TEXT' | 'COLLAGE' | 'COVERED' | 'EXCLUDED';
export type CollageLayout = `${1 | 2 | 3 | 4}x${1 | 2 | 3}`;
export type DetailBlock = {
  id: string;
  kind: DetailBlockKind;
  title: string;
  text: string;
  imageUrl: string;
  layout: CollageLayout | '';
  items: Array<{ label: string; imageUrl: string }>;
  rows: Array<{ text: string }>;
};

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

function detailKind(value: unknown): DetailBlockKind {
  const kind = text(value).toUpperCase();
  if (kind === 'COLLAGE' || kind === 'COVERED' || kind === 'EXCLUDED') return kind;
  return 'TEXT';
}

export function normalizeDetailBlocks(value: unknown): DetailBlock[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const blocks: DetailBlock[] = [];
  for (const item of value) {
    const id = text(item?.id);
    const kind = detailKind(item?.kind);
    const title = text(item?.title);
    const body = text(item?.text || item?.description);
    const imageUrl = text(item?.imageUrl);
    const layoutMatch = text(item?.layout).match(/^([1-4])x([1-3])$/);
    const layout = (layoutMatch ? `${layoutMatch[1]}x${layoutMatch[2]}` : kind === 'COLLAGE' ? '3x2' : '') as DetailBlock['layout'];
    const limit = layoutMatch ? Number(layoutMatch[1]) * Number(layoutMatch[2]) : 6;
    const items = (Array.isArray(item?.items) ? item.items : [])
      .map((cell: { label?: unknown; imageUrl?: unknown }) => ({
        label: text(cell?.label),
        imageUrl: text(cell?.imageUrl),
      }))
      .filter((cell: { label: string; imageUrl: string }) => cell.label || cell.imageUrl)
      .slice(0, limit);
    const rows = (Array.isArray(item?.rows) ? item.rows : [])
      .map((row: { text?: unknown } | string) => ({ text: text(typeof row === 'string' ? row : row?.text) }))
      .filter((row: { text: string }) => row.text)
      .slice(0, 20);
    const hasContent = kind === 'COLLAGE'
      ? Boolean(title || body || items.length)
      : kind === 'COVERED' || kind === 'EXCLUDED'
        ? Boolean(title || rows.length)
        : Boolean(title || body || imageUrl);
    if (!id || seen.has(id) || !hasContent) continue;
    seen.add(id);
    blocks.push({ id, kind, title, text: body, imageUrl, layout, items, rows });
    if (blocks.length >= 20) break;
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
