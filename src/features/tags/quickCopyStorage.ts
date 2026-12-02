/**
 * Shared localStorage persistence for the QuickCopy / Tag Dictionary
 * (`artist-tag-quick-copy.v4`), keeping full compatibility with existing
 * user entries and backup export/import.
 */

import type { PromptSectionKey } from "../../types/generation";
import { splitTags } from "../prompt/tagChips";

export type PresetSectionKey = PromptSectionKey | "character";

export type StoredArtist = { name: string; title?: string; note?: string; pinned?: boolean };
export type StoredAction = {
  title?: string;
  prompt?: string;
  name?: string;
  category?: string;
  aliases?: string;
  note?: string;
  pinned?: boolean;
};
export type StoredTag = {
  title: string;
  category?: string;
  prompt: string;
  description?: string;
  aliases?: string;
  note?: string;
  pinned?: boolean;
};
export type StoredQuickCopy = {
  artists: StoredArtist[];
  characters: StoredAction[];
  actions: StoredAction[];
  tags: StoredTag[];
};

export type PresetSaveBucket = "artists" | "characters" | "actions" | "tags";
export type PresetSaveOption = {
  id: string;
  group: "작가" | "캐릭터" | "행동" | "구도";
  label: string;
  bucket: PresetSaveBucket;
  category?: string;
};

export const CHARACTER_CATEGORIES = ["캐릭터", "외형", "의상", "표정"] as const;
export const ACTION_CATEGORIES = ["장면", "포즈", "행동"] as const;

export const QUICKCOPY_STORAGE_KEY = "artist-tag-quick-copy.v4";
export const QUICKCOPY_UPDATED_EVENT = "nai-quickcopy-updated";

export const DEFAULT_ARTISTS: StoredArtist[] = [
  "kanzarin", "ing (ing205509)", "kim 8thhh", "konoshige (ryuun)", "toma (toma50)",
  "turisasu", "sanatsuki (user cgxu2455)", "velzhe", "laliberte", "kuromoto-kun (rina masimaro)",
  "ushio kiyoshi", "seoyong", "santa (sunflower)", "luxsumildo", "kubo tite", "mori kaoru",
  "obata takeshi", "hiramoto akira", "gurihiru", "yabuki kentarou", "katsura masakazu",
  "oogure ito", "eguchi hisashi", "fujimoto tatsuki", "rurudo", "saitou masatsugu", "mignon", "mugi (twinbox)",
].map((name) => ({ name, note: "", pinned: false }));

export const TAG_CATEGORIES = ["시점", "렌즈·원근", "프레이밍", "구도", "초점", "화면 효과", "품질", "제외"];

export const PRESET_SAVE_OPTIONS: PresetSaveOption[] = [
  { id: "artists", group: "작가", label: "작가", bucket: "artists" },
  ...CHARACTER_CATEGORIES.map((category): PresetSaveOption => ({
    id: `characters:${category}`,
    group: "캐릭터",
    label: category === "캐릭터" ? "캐릭터" : `캐릭터 · ${category}`,
    bucket: "characters",
    category,
  })),
  ...ACTION_CATEGORIES.map((category): PresetSaveOption => ({
    id: `actions:${category}`,
    group: "행동",
    label: `행동 · ${category}`,
    bucket: "actions",
    category,
  })),
  ...TAG_CATEGORIES.map((category): PresetSaveOption => ({
    id: `tags:${category}`,
    group: "구도",
    label: `구도 · ${category}`,
    bucket: "tags",
    category,
  })),
];

export function defaultPresetDestination(section: PresetSectionKey): string {
  if (section === "artist") return "artists";
  if (section === "character") return "characters:캐릭터";
  if (section === "other") return "actions:장면";
  if (section === "quality") return "tags:품질";
  return "tags:제외";
}

export function readQuickCopyData(defaultTags: StoredTag[] = []): StoredQuickCopy {
  try {
    const raw = localStorage.getItem(QUICKCOPY_STORAGE_KEY);
    if (!raw) {
      return { artists: [...DEFAULT_ARTISTS], characters: [], actions: [], tags: [...defaultTags] };
    }
    const parsed = JSON.parse(raw) as Partial<StoredQuickCopy>;
    return {
      artists: Array.isArray(parsed.artists) && parsed.artists.length ? parsed.artists : [...DEFAULT_ARTISTS],
      characters: Array.isArray(parsed.characters) ? parsed.characters : [],
      actions: Array.isArray(parsed.actions) ? parsed.actions : [],
      tags: Array.isArray(parsed.tags) && parsed.tags.length ? parsed.tags : [...defaultTags],
    };
  } catch {
    return { artists: [...DEFAULT_ARTISTS], characters: [], actions: [], tags: [...defaultTags] };
  }
}

export function writeQuickCopyData(next: StoredQuickCopy) {
  try {
    localStorage.setItem(QUICKCOPY_STORAGE_KEY, JSON.stringify(next));
    window.dispatchEvent(new Event(QUICKCOPY_UPDATED_EVENT));
  } catch {
    // ignore storage quota errors
  }
}

export function formatArtistPrompt(name: string) {
  const clean = name.trim();
  if (!clean) return "";
  if (/^artist:/i.test(clean) || clean.includes(",")) return clean;
  return `artist:${clean}`;
}

function normalizePromptPresetKey(value: string) {
  return splitTags(value)
    .map((tag) => tag.replace(/_/g, " ").replace(/\s+/g, " ").trim().toLowerCase())
    .join(",");
}

function normalizeArtistPresetKey(value: string) {
  return normalizePromptPresetKey(formatArtistPrompt(value));
}

function nextAutoPresetTitle(prefix: string, existingTitles: Iterable<string>) {
  const used = new Set<string>();
  for (const title of existingTitles) {
    const clean = title.trim();
    if (clean) used.add(clean);
  }
  let index = 1;
  while (used.has(`${prefix}(${index})`)) index += 1;
  return `${prefix}(${index})`;
}

export type SavePresetResult = {
  status: "saved" | "updated" | "duplicate" | "empty";
  targetLabel: string;
  title?: string;
};

export type SaveArtistPresetResult = {
  status: "saved" | "updated" | "duplicate" | "empty";
  entry?: StoredArtist;
};

export function saveArtistPreset(rawPrompt: string, rawTitle?: string): SaveArtistPresetResult {
  const cleanPrompt = splitTags(rawPrompt).join(", ");
  if (!cleanPrompt) return { status: "empty" };
  const cleanTitle = (rawTitle ?? "").trim();
  const targetKey = normalizeArtistPresetKey(cleanPrompt);
  const current = readQuickCopyData();
  const existingIndex = current.artists.findIndex(
    (item) => item && typeof item.name === "string" && normalizeArtistPresetKey(item.name) === targetKey,
  );

  if (existingIndex >= 0) {
    const existing = current.artists[existingIndex];
    const existingTitle = (existing.title ?? "").trim();
    if (cleanTitle && cleanTitle !== existingTitle) {
      const updated: StoredArtist = { ...existing, title: cleanTitle };
      const nextArtists = [...current.artists];
      nextArtists[existingIndex] = updated;
      writeQuickCopyData({ ...current, artists: nextArtists });
      return { status: "updated", entry: updated };
    }
    return { status: "duplicate", entry: existing };
  }

  const resolvedTitle = cleanTitle || nextAutoPresetTitle(
    "새 작가",
    current.artists.map((item) => item.title || item.name || ""),
  );
  const entry: StoredArtist = {
    name: cleanPrompt,
    title: resolvedTitle,
    note: "",
    pinned: false,
  };
  writeQuickCopyData({ ...current, artists: [entry, ...current.artists] });
  return { status: "saved", entry };
}

function saveActionListPreset(
  listKey: "characters" | "actions",
  targetLabel: string,
  category: string,
  autoPrefix: string,
  cleanPrompt: string,
  cleanTitle: string,
  defaultTags: StoredTag[],
): SavePresetResult {
  const targetKey = normalizePromptPresetKey(cleanPrompt);
  const current = readQuickCopyData(defaultTags);
  const list = current[listKey];
  const existingIndex = list.findIndex((item) => {
    const prompt = (item?.prompt ?? item?.name ?? "").trim();
    return prompt !== "" && normalizePromptPresetKey(prompt) === targetKey;
  });
  if (existingIndex >= 0) {
    const existing = list[existingIndex];
    const existingTitle = (existing.title ?? existing.name ?? "").trim();
    const existingCategory = (existing.category ?? "").trim();
    if ((cleanTitle && cleanTitle !== existingTitle) || (category && category !== existingCategory)) {
      const updated: StoredAction = {
        ...existing,
        title: cleanTitle || existingTitle || existing.prompt || existing.name || "",
        category: category || existingCategory || undefined,
      };
      const nextList = [...list];
      nextList[existingIndex] = updated;
      writeQuickCopyData({ ...current, [listKey]: nextList });
      return { status: "updated", targetLabel, title: updated.title };
    }
    return { status: "duplicate", targetLabel, title: existingTitle || undefined };
  }

  const resolvedTitle = cleanTitle || nextAutoPresetTitle(
    autoPrefix,
    list.map((item) => item.title || item.name || ""),
  );
  const entry: StoredAction = {
    title: resolvedTitle,
    prompt: cleanPrompt,
    category,
    aliases: "",
    note: "",
    pinned: false,
  };
  writeQuickCopyData({ ...current, [listKey]: [entry, ...list] });
  return { status: "saved", targetLabel, title: resolvedTitle };
}

export function savePresetToDestination(
  destinationId: string,
  rawPrompt: string,
  rawTitle?: string,
  defaultTags: StoredTag[] = [],
): SavePresetResult {
  const option = PRESET_SAVE_OPTIONS.find((item) => item.id === destinationId)
    ?? PRESET_SAVE_OPTIONS.find((item) => item.id === "actions:장면")!;

  if (option.bucket === "artists") {
    const res = saveArtistPreset(rawPrompt, rawTitle);
    return {
      status: res.status,
      targetLabel: "작가",
      title: res.entry?.title,
    };
  }

  const cleanPrompt = splitTags(rawPrompt).join(", ");
  const cleanTitle = (rawTitle ?? "").trim();

  if (option.bucket === "characters") {
    const targetLabel = "캐릭터";
    if (!cleanPrompt) return { status: "empty", targetLabel };
    const category = option.category || "캐릭터";
    return saveActionListPreset("characters", targetLabel, category, "새 캐릭터", cleanPrompt, cleanTitle, defaultTags);
  }

  if (option.bucket === "actions") {
    const targetLabel = "행동";
    if (!cleanPrompt) return { status: "empty", targetLabel };
    const category = option.category || "장면";
    return saveActionListPreset("actions", targetLabel, category, "새 행동", cleanPrompt, cleanTitle, defaultTags);
  }

  const targetLabel = "구도";
  if (!cleanPrompt) return { status: "empty", targetLabel };
  const category = option.category || "구도";
  const targetKey = normalizePromptPresetKey(cleanPrompt);
  const current = readQuickCopyData(defaultTags);
  const existingIndex = current.tags.findIndex(
    (item) => item && typeof item.prompt === "string" && normalizePromptPresetKey(item.prompt) === targetKey,
  );
  if (existingIndex >= 0) {
    const existing = current.tags[existingIndex];
    const existingTitle = (existing.title ?? "").trim();
    const existingCategory = (existing.category ?? "").trim();
    if ((cleanTitle && cleanTitle !== existingTitle) || (category && category !== existingCategory)) {
      const updated: StoredTag = {
        ...existing,
        title: cleanTitle || existingTitle,
        category: category || existingCategory || undefined,
      };
      const nextTags = [...current.tags];
      nextTags[existingIndex] = updated;
      writeQuickCopyData({ ...current, tags: nextTags });
      return { status: "updated", targetLabel, title: updated.title };
    }
    return { status: "duplicate", targetLabel, title: existingTitle || undefined };
  }

  const autoPrefix = category === "품질" ? "새 품질" : category === "제외" ? "새 제외" : `새 ${category}`;
  const resolvedTitle = cleanTitle || nextAutoPresetTitle(
    autoPrefix,
    current.tags.map((item) => item.title || ""),
  );
  const entry: StoredTag = {
    title: resolvedTitle,
    prompt: cleanPrompt,
    category,
    aliases: "",
    note: "",
    pinned: false,
  };
  writeQuickCopyData({ ...current, tags: [entry, ...current.tags] });
  return { status: "saved", targetLabel, title: resolvedTitle };
}

export function saveSectionPreset(
  section: PresetSectionKey,
  rawPrompt: string,
  rawTitle?: string,
  defaultTags: StoredTag[] = [],
): SavePresetResult {
  return savePresetToDestination(defaultPresetDestination(section), rawPrompt, rawTitle, defaultTags);
}

export async function savePresetToDestinationWithDefaults(
  destinationId: string,
  rawPrompt: string,
  rawTitle?: string,
): Promise<SavePresetResult> {
  let defaultTags: StoredTag[] = [];
  if (destinationId.startsWith("tags:") && readQuickCopyData().tags.length === 0) {
    defaultTags = await fetchDefaultDictionaryTags();
  }
  return savePresetToDestination(destinationId, rawPrompt, rawTitle, defaultTags);
}

export async function saveSectionPresetWithDefaults(
  section: PresetSectionKey,
  rawPrompt: string,
  rawTitle?: string,
): Promise<SavePresetResult> {
  return savePresetToDestinationWithDefaults(defaultPresetDestination(section), rawPrompt, rawTitle);
}

export async function fetchDefaultDictionaryTags(): Promise<StoredTag[]> {
  try {
    const res = await fetch("/data/tag-dictionary.json");
    if (!res.ok) return [];
    const rows = await res.json();
    return Array.isArray(rows) ? (rows as StoredTag[]) : [];
  } catch {
    return [];
  }
}
