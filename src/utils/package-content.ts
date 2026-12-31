export type IncludedItem = { label: string; imageUrl: string };
export type RequirementItem = { label: string; iconUrl: string };
export type DetailBlockKind =
  | 'TEXT'
  | 'COLLAGE'
  | 'COVERED'
  | 'EXCLUDED'
  | 'REQUIREMENTS'
  | 'ADDONS'
  | 'MEDIA'
  | 'HIGHLIGHTS'
  | 'PROCESS'
  | 'INCLUDED'
  | 'EQUIPMENT'
  | 'NOTE'
  | 'FAQ';
export type CollageLayout = `${1 | 2 | 3 | 4}x${1 | 2 | 3}`;
export type DetailProcessStep = { stepNumber: number; title: string; description: string; imageUrl: string };
export type DetailFaq = { question: string; answer: string };
export type DetailBlock = {
  id: string;
  kind: DetailBlockKind;
  title: string;
  text: string;
  imageUrl: string;
  layout: CollageLayout | '';
  items: Array<{ label: string; imageUrl: string }>;
  rows: Array<{ text: string }>;
  optionIds: string[];
  highlights: string[];
  processSteps: DetailProcessStep[];
  includedItems: IncludedItem[];
  requirements: RequirementItem[];
  pleaseNote: string[];
  faqs: DetailFaq[];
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

export const CUSTOM_LAYOUT_KEY = '__CUSTOM__';
export const BUILTIN_BLOCK_KINDS = [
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
  if (
    kind === 'COLLAGE' ||
    kind === 'COVERED' ||
    kind === 'EXCLUDED' ||
    kind === 'REQUIREMENTS' ||
    kind === 'ADDONS' ||
    kind === 'MEDIA' ||
    kind === 'HIGHLIGHTS' ||
    kind === 'PROCESS' ||
    kind === 'INCLUDED' ||
    kind === 'EQUIPMENT' ||
    kind === 'NOTE' ||
    kind === 'FAQ'
  ) {
    return kind;
  }
  return 'TEXT';
}

function isBuiltinKind(kind: DetailBlockKind): boolean {
  return (BUILTIN_BLOCK_KINDS as readonly string[]).includes(kind);
}

function stringList(value: unknown, limit = 40): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => text(item)).filter(Boolean).slice(0, limit);
}

function normalizeProcessSteps(value: unknown): DetailProcessStep[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((step, index) => ({
      stepNumber: Number(step?.stepNumber || index + 1) || index + 1,
      title: text(step?.title),
      description: text(step?.description),
      imageUrl: text(step?.imageUrl),
    }))
    .filter((step) => step.title || step.description || step.imageUrl)
    .slice(0, 20);
}

function normalizeFaqs(value: unknown): DetailFaq[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((faq) => ({
      question: text(faq?.question || faq?.[0]),
      answer: text(faq?.answer || faq?.[1]),
    }))
    .filter((faq) => faq.question)
    .slice(0, 20);
}

export function isCustomDetailLayout(order: unknown): boolean {
  return Array.isArray(order) && order.map((key) => text(key)).includes(CUSTOM_LAYOUT_KEY);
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
    const optionIds = stringList(item?.optionIds, 40);
    const highlights = stringList(item?.highlights);
    const processSteps = normalizeProcessSteps(item?.processSteps);
    const includedItems = normalizeIncludedItems(item?.includedItems);
    const requirements = normalizeRequirements(item?.requirements);
    const pleaseNote = stringList(item?.pleaseNote);
    const faqs = normalizeFaqs(item?.faqs);
    const hasContent = isBuiltinKind(kind)
      ? true
      : kind === 'COLLAGE'
        ? Boolean(title || body || items.length)
        : kind === 'COVERED' || kind === 'EXCLUDED'
          ? Boolean(title || rows.length)
          : Boolean(title || body || imageUrl);
    if (!id || seen.has(id) || !hasContent) continue;
    seen.add(id);
    blocks.push({
      id,
      kind,
      title,
      text: body,
      imageUrl,
      layout,
      items,
      rows,
      optionIds,
      highlights,
      processSteps,
      includedItems,
      requirements,
      pleaseNote,
      faqs,
    });
    if (blocks.length >= 40) break;
  }
  return blocks;
}

export function detailBlockKey(id: string): string {
  return `BLOCK:${id}`;
}

function assignedRequirementIds(blocks: DetailBlock[]): Set<string> {
  const ids = new Set<string>();
  for (const block of blocks) {
    if (block.kind !== 'REQUIREMENTS') continue;
    for (const id of block.optionIds) ids.add(id);
  }
  return ids;
}

export function sectionHasContent(pkg: Record<string, any>, key: string, blocks: DetailBlock[]): boolean {
  if (key.startsWith('BLOCK:')) {
    const block = blocks.find((item) => detailBlockKey(item.id) === key);
    if (!block) return false;
    if (block.kind === 'REQUIREMENTS') return block.optionIds.length > 0;
    if (block.kind === 'HIGHLIGHTS') return block.highlights.length > 0;
    if (block.kind === 'PROCESS') return block.processSteps.length > 0;
    if (block.kind === 'INCLUDED') return block.includedItems.length > 0;
    if (block.kind === 'EQUIPMENT') return block.requirements.length > 0;
    if (block.kind === 'NOTE') return block.pleaseNote.length > 0;
    if (block.kind === 'FAQ') return block.faqs.length > 0;
    if (block.kind === 'ADDONS' || block.kind === 'MEDIA') return true;
    if (block.kind === 'COLLAGE') return Boolean(block.title || block.text || block.items.length);
    if (block.kind === 'COVERED' || block.kind === 'EXCLUDED') return Boolean(block.title || block.rows.length);
    return Boolean(block.title || block.text || block.imageUrl);
  }
  if (key === 'REQUIREMENTS') {
    if (!Array.isArray(pkg.subPackages)) return true;
    const assigned = assignedRequirementIds(blocks);
    return pkg.subPackages.some((item: { id?: string }) => item?.id && !assigned.has(item.id)) || Boolean(pkg.allowQuantity);
  }
  if (key === 'ADDONS') return Array.isArray(pkg.addOnLinks) ? pkg.addOnLinks.length > 0 : Array.isArray(pkg.addOns) && pkg.addOns.length > 0;
  if (key === 'MEDIA') {
    return Boolean(pkg.cardImage || pkg.detailBannerVideo || (Array.isArray(pkg.detailBannerImages) && pkg.detailBannerImages.filter(Boolean).length));
  }
  if (key === 'HIGHLIGHTS') return Array.isArray(pkg.highlights) && pkg.highlights.length > 0;
  if (key === 'PROCESS') return Array.isArray(pkg.processSteps) && pkg.processSteps.length > 0;
  if (key === 'INCLUDED') return resolveIncludedItems(pkg).length > 0;
  if (key === 'EQUIPMENT') return normalizeRequirements(pkg.requirements).length > 0;
  if (key === 'NOTE') return Array.isArray(pkg.pleaseNote) && pkg.pleaseNote.length > 0;
  if (key === 'FAQ') return Array.isArray(pkg.faqs) && pkg.faqs.length > 0;
  return false;
}

export function normalizeDetailSectionOrder(order: unknown, blocks: DetailBlock[]): string[] {
  const blockKeys = blocks.map((block) => detailBlockKey(block.id));
  const allowed = new Set<string>([...DEFAULT_DETAIL_SECTIONS, ...blockKeys]);
  const custom = isCustomDetailLayout(order);
  const picked: string[] = [];
  if (Array.isArray(order)) {
    for (const key of order) {
      const value = text(key);
      if (value === CUSTOM_LAYOUT_KEY) continue;
      if (!allowed.has(value) || picked.includes(value)) continue;
      picked.push(value);
    }
  }
  for (const key of blockKeys) {
    if (!picked.includes(key)) picked.push(key);
  }
  return custom ? [CUSTOM_LAYOUT_KEY, ...picked] : picked;
}

export function customerDetailSectionOrder(pkg: Record<string, any>, blocks: DetailBlock[]): string[] {
  const saved = normalizeDetailSectionOrder(pkg.detailSectionOrder, blocks).filter((key) => key !== CUSTOM_LAYOUT_KEY);
  if (isCustomDetailLayout(pkg.detailSectionOrder)) return saved;
  const base = saved.length ? saved : [...DEFAULT_DETAIL_SECTIONS];
  const visible = base.filter((key) => sectionHasContent(pkg, key, blocks) || key.startsWith('BLOCK:'));
  for (const block of blocks) {
    const key = detailBlockKey(block.id);
    if (!visible.includes(key)) visible.push(key);
  }
  return visible;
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
    detailSectionOrder: customerDetailSectionOrder(pkg, detailBlocks),
  };
}
