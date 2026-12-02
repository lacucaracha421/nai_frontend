import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createPortal, flushSync } from "react-dom";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { useGenerationStore } from "../../stores/generationStore";
import { useCharacterLibraryStore } from "../../stores/characterLibraryStore";
import { usePromptHistoryStore } from "../../stores/promptHistoryStore";
import { useUiStore } from "../../stores/uiStore";
import { useConnectionStore } from "../../stores/connectionStore";
import type { CharacterPrompt, GenerationImage, PromptSectionKey } from "../../types/generation";
import { joinPositivePrompt } from "../../adapters/novelai/buildRequest";
import { CharacterSheet } from "../prompt/CharacterSheet";
import { CharacterFinderSheet, type FinderSelection } from "../prompt/CharacterFinderSheet";
import { CharacterCatalogPrefetch } from "../prompt/CharacterCatalogPrefetch";
import { characterLabel, insertCharacter } from "../prompt/characterCatalog";
import { CharacterStageOverlay } from "../prompt/CharacterStageOverlay";
import { RawPromptSheet } from "../prompt/RawPromptSheet";
import { TagBoard, switchCarriesEditing, type TagBoardTools } from "../prompt/TagBoard";
import { formatTagDiff, promptTagDiff, splitTags, type TagDiff } from "../prompt/tagChips";
import { copyWholePrompt } from "../prompt/promptClipboard";
import { chooseCharacterTag, containsCharacterTag, detectCharacterTagFromPrompt } from "../prompt/characterTag";
import { randomCharacterPool, randomPickLabel, type RandomCharacterPick } from "../prompt/randomCharacter";
import { QuickCopySheet } from "../tags/QuickCopySheet";
import { InlineTagDictionary } from "../tags/InlineTagDictionary";
import { TagDictionaryManagerSheet, type ManageableDictTab } from "../tags/TagDictionaryManagerSheet";
import {
  PRESET_SAVE_OPTIONS,
  defaultPresetDestination,
  savePresetToDestinationWithDefaults,
  type PresetSectionKey,
} from "../tags/quickCopyStorage";
import type { TagCategory } from "../tags/localTagIndex";
import { SettingsSheet, type SettingsScope } from "../options/SettingsSheet";
import { ImageViewer } from "../../components/ImageViewer";
import { Icon } from "../../components/Icon";
import { isTauriRuntime, readImageBytes, saveImageBytes } from "../../adapters/novelai/client";
import {
  UPSCALE_ANLAS,
  estimateAnlas,
  formatAnlasCost,
  formatUsageLabel,
} from "../../adapters/novelai/anlas";
import { FinishSupersededError } from "./finish/finishProtocol";
import { finishPreviewSource, finishRunner, imageObjectUrl, prepareFinishSourceWhenIdle, prewarmFinish } from "./finish/finishImage";
import { formatFileSize, prepareSave } from "./save/prepareSave";
import { browserSaveDeps } from "./save/saveDeps";
import { FinishSheet } from "./finish/FinishSheet";
import { ReferenceSheet } from "./reference/ReferenceSheet";
import { ReferencePanel } from "./reference/ReferencePanel";
import { prepareReferenceBytes } from "./reference/prepareReference";
import { insertTagsAt, removeTagsAt } from "../prompt/tagChips";
import "./s11-studio.css";
import { useQuotaClock } from "./useQuotaClock";
import { useImageLoader } from "./load/ImageLoadButton";
import { useDesktopLayout, nativeTextTarget } from "../../app/desktopLayout";
import { backStack, useBackLayer } from "../../app/backStack";
import { classifyEditorSwipe } from "./editorSwipe";
import { useSettledFlag, useVisualViewport } from "./useVisualViewport";
import { StageImage } from "./StageImage";

function imageFilename(createdAt: number, seed: number | null, kind: "generation" | "upscale") {
  const date = new Date(createdAt);
  const pad = (value: number) => String(value).padStart(2, "0");
  const stamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  return `NovelAI_${stamp}${seed !== null ? `_seed${seed}` : ""}${kind === "upscale" ? "_upscale" : ""}.png`;
}

function savedName(path: string) {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

type SaveState = "idle" | "saving" | "success" | "error";
type Tab = "artist" | "character" | "other" | "reference" | "fixed";
type FixedPart = "quality" | "negative";

const RATING_OPTIONS = [
  { tag: "rating:general", label: "General" },
  { tag: "rating:sensitive", label: "Sensitive" },
  { tag: "rating:questionable", label: "Questionable" },
  { tag: "rating:explicit", label: "Explicit" },
] as const;

const RATING_TAG_SET = new Set<string>(RATING_OPTIONS.map((item) => item.tag));

function normalizeRatingTag(value: string) {
  return value.replace(/_/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
}
type MenuItem = { label: string; hint?: string; disabled?: boolean; danger?: boolean; onSelect: () => void };

const TABS: { key: Tab; label: string; dot?: string }[] = [
  { key: "artist", label: "작가", dot: "artist" },
  { key: "character", label: "캐릭터", dot: "character" },
  { key: "other", label: "장면", dot: "general" },
  { key: "reference", label: "레퍼런스", dot: "ref" },
  { key: "fixed", label: "품질·제외" },
];
const S11_STAGE_SNAPS = [56, 44, 24] as const;
const S11_WIDE_SNAPS = [48, 38, 58] as const;

function readSavedSplitPct(key: string, fallback: number, min: number, max: number) {
  try {
    const n = Number(localStorage.getItem(key));
    if (Number.isFinite(n) && n >= min && n <= max) return n;
  } catch {}
  return fallback;
}

function readSavedBool(key: string, fallback: boolean) {
  try {
    const raw = localStorage.getItem(key);
    if (raw === "1" || raw === "true") return true;
    if (raw === "0" || raw === "false") return false;
  } catch {}
  return fallback;
}

const SECTION_CONFIG: Record<PromptSectionKey, { title: string; categories: TagCategory[]; tagPrefix?: string; placeholder: string }> = {
  artist: { title: "작가", categories: ["artist", "general", "meta"], tagPrefix: "artist:", placeholder: "artist:toma 또는 toma로 검색 가능" },
  other: { title: "장면", categories: ["general", "copyright", "meta"], placeholder: "장면, 행동, 구도, 배경…" },
  quality: { title: "품질", categories: ["general", "meta"], placeholder: "거의 고정해둘 품질 프롬프트" },
  negative: { title: "제외", categories: ["general", "meta"], placeholder: "원하지 않는 요소" },
};
const CHARACTER_CATEGORIES: TagCategory[] = ["character", "general", "copyright", "meta"];

/** Positive prompt of the latest plain generation before `before` (upscales repeat their source prompt). */
function previousGenerationPrompt(images: GenerationImage[], before = images.length) {
  for (let index = Math.min(before, images.length) - 1; index >= 0; index -= 1) {
    if (images[index].kind === "generation") return images[index].positivePrompt;
  }
  return null;
}

function diffWords(diff: TagDiff) {
  return [...diff.added.map((tag) => `+${tag}`), ...diff.removed.map((tag) => `−${tag}`)].join(" ");
}

/** Tap = `onTap`; hold ~0.45 s = `onHold` (no click afterwards). */
function useHold(onTap: () => void, onHold: () => void) {
  const timer = useRef<number | null>(null);
  const held = useRef(false);
  const clear = () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
  };
  return {
    onPointerDown: () => {
      held.current = false;
      clear();
      timer.current = window.setTimeout(() => {
        held.current = true;
        onHold();
      }, 450);
    },
    onPointerUp: clear,
    onPointerLeave: clear,
    onPointerCancel: clear,
    onContextMenu: (event: { preventDefault: () => void }) => event.preventDefault(),
    onClick: () => {
      if (held.current) {
        held.current = false;
        return;
      }
      onTap();
    },
  };
}

export function promptToolbarLabels(typing: boolean, dictionaryLabel: string, sectionMenuLabel: string) {
  const core = [dictionaryLabel, "번역", "되돌리기", "다시 실행", sectionMenuLabel];
  return typing ? ["−0.1", "+0.1", ...core, "생성"] : core;
}

export function imageMenuLabels() {
  return ["프롬프트 복사", "이 설정 불러오기", "파일에서 불러오기", "마무리 조절"];
}

export function promptMenuLabels() {
  return ["전체 복사", "텍스트로 편집", "전체 지우기"];
}

type PromptToolbarProps = {
  typing: boolean;
  desktop?: boolean;
  dictionaryLabel: string;
  sectionMenuLabel: string;
  tools: TagBoardTools;
  onDictionary: () => void;
  onMenu: () => void;
  onGenerate: () => void;
  generateLabel: string;
  generateDisabled?: boolean;
};

export function PromptToolbar({
  typing,
  desktop = false,
  dictionaryLabel,
  sectionMenuLabel,
  tools,
  onDictionary,
  onMenu,
  onGenerate,
  generateLabel,
  generateDisabled = false,
}: PromptToolbarProps) {
  const keepFocus = (event: { preventDefault: () => void }) => event.preventDefault();
  return (
    <div className={`b2-tools ${typing ? "compact" : ""}`}>
      {(typing || desktop) && (
        <>
          <button type="button" className="num" data-keeps-selection={desktop ? true : undefined} disabled={!tools.canWeight} onPointerDown={keepFocus} onClick={() => tools.weight(-0.1)}>−0.1</button>
          <button type="button" className="num" data-keeps-selection={desktop ? true : undefined} disabled={!tools.canWeight} onPointerDown={keepFocus} onClick={() => tools.weight(0.1)}>+0.1</button>
          <span className="b2-tools-divider" aria-hidden="true" />
        </>
      )}
      <button type="button" onClick={onDictionary}>
        <Icon name={dictionaryLabel === "캐릭터 찾기" ? "search" : "book"} />{dictionaryLabel}
      </button>
      <button type="button" data-keeps-selection disabled={!tools.canTranslate || tools.translating} onPointerDown={keepFocus} onClick={tools.translate}>
        <Icon name="translate" />{tools.translating ? "번역 중…" : "번역"}
      </button>
      <button type="button" className="icon-only" aria-label="되돌리기" disabled={!tools.canUndo} onPointerDown={keepFocus} onClick={tools.undo}>
        <Icon name="undo" />
      </button>
      <button type="button" className="icon-only" aria-label="다시 실행" disabled={!tools.canRedo} onPointerDown={keepFocus} onClick={tools.redo}>
        <Icon name="redo" />
      </button>
      <span className="b2-tools-spacer" />
      <button type="button" className="b2-section-menu" onClick={onMenu}>
        <Icon name="more" />{sectionMenuLabel}
      </button>
      {typing && (
        <button type="button" className="b2-generate-mini" disabled={generateDisabled} onPointerDown={keepFocus} onClick={onGenerate}>
          {generateLabel}
        </button>
      )}
    </div>
  );
}

export function RandomPickLine({ pick, onKeep }: { pick: RandomCharacterPick | undefined; onKeep: () => void }) {
  if (!pick) return null;
  const label = randomPickLabel(pick);
  return (
    <div className="b2-image-pick" aria-live="polite">
      <span><span aria-hidden="true">🎲</span> <b>{label.name}</b>{label.series && ` · ${label.series}`}</span>
      <button type="button" onClick={onKeep}>고정</button>
    </div>
  );
}

function PrivacyGlyph() {
  return (
    <div className="b2-privacy" aria-hidden="true">
      <Icon name="eyeoff" />
    </div>
  );
}

function MenuSheet({ title, items, onClose, anchor }: { title: string; items: MenuItem[]; onClose: () => void; anchor?: CSSProperties }) {
  return (
    <div className="b2-menu-scrim" onClick={onClose}>
      <div className="b2-menu" style={anchor} role="menu" aria-label={title} onClick={(event) => event.stopPropagation()}>
        <div className="b2-menu-title">{title}</div>
        {items.map((item) => (
          <button
            type="button"
            role="menuitem"
            key={item.label}
            className={item.danger ? "danger" : ""}
            disabled={item.disabled}
            onClick={() => {
              onClose();
              item.onSelect();
            }}
          >
            <span>{item.label}</span>
            {item.hint && <small>{item.hint}</small>}
          </button>
        ))}
      </div>
    </div>
  );
}

export function V5Studio() {
  const desktop = useDesktopLayout();
  const artist = useGenerationStore((s) => s.artistPrompt);
  const other = useGenerationStore((s) => s.otherPrompt);
  const quality = useGenerationStore((s) => s.qualityPrompt);
  const negative = useGenerationStore((s) => s.negativePrompt);
  const chars = useGenerationStore((s) => s.characters);
  const addCharacter = useGenerationStore((s) => s.addCharacter);
  const randomCharacterEnabled = useGenerationStore((s) => s.randomCharacterEnabled);
  const setRandomCharacterEnabled = useGenerationStore((s) => s.setRandomCharacterEnabled);
  const keepRandomCharacter = useGenerationStore((s) => s.keepRandomCharacter);
  // Same pool the 🎲 draws from (deduplicated), so the number shown is the number drawn from.
  const randomCharacterCount = useCharacterLibraryStore((s) => randomCharacterPool(s.entries, s).length);
  const settings = useGenerationStore((s) => s.settings);
  const references = useGenerationStore((s) => s.references);
  const addReference = useGenerationStore((s) => s.addReference);
  const setActiveImage = useGenerationStore((s) => s.setActiveImage);
  const images = useGenerationStore((s) => s.images);
  const active = useGenerationStore((s) => s.activeImage);
  const updateCharacter = useGenerationStore((s) => s.updateCharacter);
  const setPrompt = useGenerationStore((s) => s.setPrompt);
  const status = useGenerationStore((s) => s.status);
  const error = useGenerationStore((s) => s.errorMessage);
  const clearError = useGenerationStore((s) => s.clearError);
  const generate = useGenerationStore((s) => s.generate);
  const useSeed = useGenerationStore((s) => s.useSeed);
  const upscale = useGenerationStore((s) => s.upscaleActive);
  const appendPrompt = useGenerationStore((s) => s.appendPrompt);
  const finishEnabled = useUiStore((s) => s.finishEnabled);
  const finishParams = useUiStore((s) => s.finishParams);
  const saveFormat = useUiStore((s) => s.saveFormat);
  const setFinishEnabled = useUiStore((s) => s.setFinishEnabled);
  const showTagDiff = useUiStore((s) => s.showTagDiff);
  const showHints = useUiStore((s) => s.showHints);
  const connectionStatus = useConnectionStore((s) => s.status);
  const quota = useConnectionStore((s) => s.quota);
  const quotaStatus = useConnectionStore((s) => s.quotaStatus);
  const refreshQuota = useConnectionStore((s) => s.refreshQuota);
  const checkpoint = usePromptHistoryStore((s) => s.checkpoint);

  const [tab, setTab] = useState<Tab>("other");
  const [fixedPart, setFixedPart] = useState<FixedPart>("quality");
  const [characterId, setCharacterId] = useState<string | null>(chars[0]?.id ?? null);
  const [characterSheet, setCharacterSheet] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [quickCopy, setQuickCopy] = useState<PromptSectionKey | null>(null);
  const [finderAdd, setFinderAdd] = useState(false);
  const [finderRandom, setFinderRandom] = useState(false);
  const [rawEditor, setRawEditor] = useState(false);
  const [settingsScope, setSettingsScope] = useState<SettingsScope | null>(null);
  // Full-screen viewer shows any session image without changing the current one.
  const [viewerIndex, setViewerIndex] = useState<number | null>(null);
  const viewer = viewerIndex !== null;
  const [menu, setMenu] = useState<"prompt" | "image" | null>(null);
  const [menuAnchor, setMenuAnchor] = useState<CSSProperties>({ left: 16, bottom: 100 });
  const [diffOpen, setDiffOpen] = useState(false);
  const [placementId, setPlacementId] = useState<string | null>(null);
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const saveResetTimer = useRef<number | null>(null);
  const [finishPreview, setFinishPreview] = useState<{ key: string; url: string } | null>(null);
  const finishPreviewUrlRef = useRef<string | null>(null);
  const [finishBusy, setFinishBusy] = useState(false);
  const [finishError, setFinishError] = useState<string | null>(null);
  const [finishOpen, setFinishOpen] = useState(false);
  const [referenceOpen, setReferenceOpen] = useState(false);
  const [inlineDictOpen, setInlineDictOpen] = useState(false);
  const [dictManagerTab, setDictManagerTab] = useState<ManageableDictTab | null>(null);
  const [presetSaveOpen, setPresetSaveOpen] = useState(false);
  const [presetSaveName, setPresetSaveName] = useState("");
  const [presetSaveTarget, setPresetSaveTarget] = useState<string | null>(null);
  const [presetSaveDest, setPresetSaveDest] = useState<string>("actions:장면");
  const [stagePct, setStagePct] = useState<number>(() => readSavedSplitPct("nai-v5-split-stage-pct", 56, 16, 74));
  const [wideCanvasPct, setWideCanvasPct] = useState<number>(() => readSavedSplitPct("nai-v5-split-wide-pct", 48, 28, 68));
  const [resizingSplit, setResizingSplit] = useState(false);
  const s11ShellRef = useRef<HTMLElement | null>(null);
  const splitDragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    moved: boolean;
    horizontal: boolean;
    lastPct: number;
  } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const noticeTimer = useRef<number | null>(null);
  const [imagesHidden, setImagesHidden] = useState(false);
  const [historyCollapsed, setHistoryCollapsed] = useState<boolean>(() => readSavedBool("nai-v5-history-collapsed", false));
  const toggleHistoryCollapsed = () => {
    setHistoryCollapsed((prev) => {
      const next = !prev;
      try { localStorage.setItem("nai-v5-history-collapsed", next ? "1" : "0"); } catch {}
      return next;
    });
  };
  const loader = useImageLoader();
  const [sideSlot, setSideSlot] = useState<HTMLDivElement | null>(null);
  const viewport = useVisualViewport();
  // Typing (editing) mode, NAI-011: a tag input is open on the board. Only this compacts
  // the header. The keyboard never switches layouts; it only changes the height left for
  // the board (the tool row rides on the keyboard, or sits at the bottom after Back hid it).
  // Leaving waits for the tap to end so the layout never moves under a finger.
  const [boardEditing, setBoardEditing] = useState(false);
  const settledTyping = useSettledFlag(boardEditing);
  const typing = !desktop && settledTyping;
  // Section switch with the keyboard up keeps editing: the tab's pointerdown keeps focus in
  // the input (no blur, so the IME stays), the click commits the typed tag, switches and
  // mounts the next board with its input focused — all in the same tap. `carryEditing` is
  // true only for the render that mounts that board.
  const boardTools = useRef<TagBoardTools | null>(null);
  const carryTap = useRef(false);
  const carryEditing = useRef(false);
  const startEditingOnMount = carryEditing.current;
  useLayoutEffect(() => {
    carryEditing.current = false;
  });
  const switchPointerDown = (event: { preventDefault: () => void }) => {
    carryTap.current = switchCarriesEditing({ editing: boardEditing, keyboard: viewport.keyboard });
    if (carryTap.current) event.preventDefault();
  };
  const switchSection = (change: () => void) => {
    if (!carryTap.current) {
      change();
      return;
    }
    carryTap.current = false;
    boardTools.current?.flush();
    carryEditing.current = true;
    flushSync(change);
  };
  // User-chosen editor size (session only): swipe up/down on the editor or its handle.
  const [expanded, setExpanded] = useState(false);
  const compactHeader = !desktop && (typing || expanded);
  const swipeStart = useRef<{ x: number; y: number; onHandle: boolean; listAtTop: boolean } | null>(null);

  const showNotice = (text: string, duration = 1800) => {
    if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    setNotice(text);
    noticeTimer.current = window.setTimeout(() => setNotice(null), duration);
  };

  const activeCharacter = chars.find((character) => character.id === characterId) ?? chars[0];

  const characterPromptKey = chars
    .map((character) => `${character.id}:${character.enabled ? 1 : 0}:${character.prompt}`)
    .join("␞");

  useEffect(() => {
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      for (const character of chars) {
        if (cancelled) return;

        if (!character.enabled || !character.prompt.trim()) {
          if (character.name) updateCharacter(character.id, { name: "" });
          continue;
        }

        const detected = await detectCharacterTagFromPrompt(character.prompt);
        if (cancelled) return;

        const current = useGenerationStore
          .getState()
          .characters
          .find((item) => item.id === character.id);
        if (!current || current.prompt !== character.prompt) continue;

        const nextName = containsCharacterTag(current.prompt, current.name) ? current.name : detected?.display ?? "";
        if (current.name !== nextName) updateCharacter(character.id, { name: nextName });
      }
    }, 220);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [characterPromptKey, updateCharacter]);

  // Keeps the usage numbers fresh while connected.
  useQuotaClock(connectionStatus === "connected", refreshQuota);

  useEffect(() => {
    if (connectionStatus === "connected" && status === "success") {
      void refreshQuota();
    }
  }, [connectionStatus, status, refreshQuota]);

  const selected = images[active];
  const selectedPick = selected?.randomCharacter;
  const selectedPickLabel = selectedPick ? randomPickLabel(selectedPick) : null;
  const viewed = viewerIndex !== null ? images[viewerIndex] : undefined;
  /** The image the 마무리 preview is made for: the one in the viewer, else the current one. */
  const previewTarget = viewed ?? selected;
  const busy = status === "generating" || status === "upscaling";
  const saving = saveState === "saving";
  const previewUrlFor = (image: GenerationImage | undefined) =>
    finishEnabled && image && finishPreview?.key === image.filePath ? finishPreview.url : null;
  const finishPreviewUrl = previewUrlFor(selected);
  const viewerPreviewUrl = previewUrlFor(viewed);
  const finishPending = finishEnabled && !!previewTarget && (finishBusy || !previewUrlFor(previewTarget)) && !finishError;
  const activeReferenceCount = references.filter((ref) => ref.enabled).length;
  const usageLabel = connectionStatus === "connected" ? formatUsageLabel(quota?.usage) : null;
  const isMediumEffort = settings.model === "nai-diffusion-5-full-medium";
  const effectiveSteps = isMediumEffort ? 14 : settings.steps;
  const cost = connectionStatus === "connected" && quota
    ? estimateAnlas({ width: settings.width, height: settings.height, steps: effectiveSteps, referenceCount: activeReferenceCount }, quota)
    : undefined;
  const anlasText = quota?.anlas !== null && quota?.anlas !== undefined ? `Anlas ${quota.anlas.toLocaleString()}` : null;

  useEffect(() => { prewarmFinish(); }, []);
  // Prepare the shown image's preview source ahead of time; the cache keeps the latest four.
  useEffect(() => {
    if (previewTarget && !imagesHidden) prepareFinishSourceWhenIdle(previewTarget);
  }, [previewTarget, imagesHidden]);

  // Live stage preview: a downscaled copy filtered in the worker; stale slider jobs are dropped.
  useEffect(() => {
    setFinishError(null);
    if (!finishEnabled || !previewTarget || imagesHidden) {
      setFinishBusy(false);
      return;
    }
    let cancelled = false;
    setFinishBusy(true);
    const timer = window.setTimeout(async () => {
      try {
        const { preview: source } = await finishPreviewSource(previewTarget);
        const filtered = await finishRunner.run(source, finishParams, { lane: "stage" });
        if (cancelled) return;
        const url = await imageObjectUrl(filtered);
        if (cancelled) {
          URL.revokeObjectURL(url);
          return;
        }
        if (finishPreviewUrlRef.current) URL.revokeObjectURL(finishPreviewUrlRef.current);
        finishPreviewUrlRef.current = url;
        setFinishPreview({ key: previewTarget.filePath, url });
        setFinishBusy(false);
      } catch (failure) {
        if (cancelled || failure instanceof FinishSupersededError) return;
        setFinishError(failure instanceof Error ? failure.message : String(failure));
        setFinishBusy(false);
      }
    }, 80);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [finishEnabled, finishParams, previewTarget, imagesHidden]);

  useEffect(() => () => {
    if (finishPreviewUrlRef.current) URL.revokeObjectURL(finishPreviewUrlRef.current);
  }, []);

  useEffect(() => () => {
    if (saveResetTimer.current !== null) window.clearTimeout(saveResetTimer.current);
    if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
  }, []);

  const toggleRandomCharacter = () => {
    if (!randomCharacterEnabled && !randomCharacterCount) {
      showNotice("내 도감과 랜덤 범위를 확인해 주세요.", 2200);
      setFinderRandom(true); setFinderAdd(false); setLibraryOpen(true);
      return;
    }
    const next = !randomCharacterEnabled;
    setRandomCharacterEnabled(next);
    showNotice(next ? `랜덤 캐릭터 ON · ${randomCharacterCount}명` : "랜덤 캐릭터 OFF", 1600);
  };

  const settleSaveState = (next: SaveState, delay: number) => {
    setSaveState(next);
    if (saveResetTimer.current !== null) window.clearTimeout(saveResetTimer.current);
    saveResetTimer.current = window.setTimeout(() => setSaveState("idle"), delay);
  };

  const saveImage = async (image: GenerationImage | undefined) => {
    const selected = image;
    if (!selected || saving) return;
    if (saveResetTimer.current !== null) window.clearTimeout(saveResetTimer.current);
    setSaveState("saving");
    setNotice(null);
    try {
      const original = await readImageBytes(selected.src);
      // The cached original is only read; WebP and filtered copies are new files with the NovelAI metadata.
      const prepared = await prepareSave(
        {
          original,
          baseName: imageFilename(selected.createdAt, selected.seed, selected.kind),
          format: saveFormat,
          finish: finishEnabled ? finishParams : null,
        },
        browserSaveDeps,
      );
      const target = await saveImageBytes(prepared.bytes, prepared.filename);
      settleSaveState("success", 1600);
      const size = formatFileSize(prepared.bytes.length);
      showNotice(
        prepared.fallback
          ? `WebP 변환에 실패해 PNG로 저장했습니다 · ${size}`
          : `저장됨 · ${savedName(target)} · ${size}`,
        prepared.fallback ? 3600 : 2400,
      );
    } catch (saveError) {
      settleSaveState("error", 2600);
      useGenerationStore.setState({
        status: "error",
        errorMessage: `저장 실패: ${saveError instanceof Error ? saveError.message : String(saveError)}`,
      });
    }
  };

  const copyImagePrompt = async (image: GenerationImage | undefined) => {
    if (!image) return;
    try {
      await navigator.clipboard.writeText(image.positivePrompt);
      showNotice("프롬프트를 복사했습니다");
    } catch {
      showNotice("복사하지 못했습니다");
    }
  };

  // ---- Current editor section --------------------------------------------------------
  const section: PromptSectionKey | null = tab === "character" || tab === "reference" ? null : tab === "fixed" ? fixedPart : tab;
  const sectionValue = section === "artist"
    ? artist
    : section === "other"
      ? other
      : section === "quality"
        ? quality
        : section === "negative"
          ? negative
          : activeCharacter?.prompt ?? "";
  const historyKey = section ? `prompt:${section}` : `character:${activeCharacter?.id ?? "none"}:prompt`;
  const sectionTitle = section ? SECTION_CONFIG[section].title : tab === "reference" ? "레퍼런스" : "캐릭터";
  const activeCharacterId = activeCharacter?.id;
  const setSectionValue = useCallback((next: string) => {
    if (section) setPrompt(section, next);
    else if (activeCharacterId) updateCharacter(activeCharacterId, { prompt: next });
  }, [section, activeCharacterId, setPrompt, updateCharacter]);

  const checkpointCharacter = () => {
    if (!activeCharacter) return;
    checkpoint(`character:${activeCharacter.id}:prompt`, {
      value: activeCharacter.prompt,
      selectionStart: activeCharacter.prompt.length,
      selectionEnd: activeCharacter.prompt.length,
      activeIndex: splitTags(activeCharacter.prompt).length,
    });
  };

  const selectFromLibrary = ({ row, mode, removed, add }: FinderSelection) => {
    let target: CharacterPrompt | undefined = activeCharacter;
    if (add || !target) {
      addCharacter();
      target = useGenerationStore.getState().characters.at(-1);
      setFinderAdd(false);
    } else checkpointCharacter();
    if (!target) return;
    updateCharacter(target.id, insertCharacter(target, row, mode, removed));
    setCharacterId(target.id);
    const slotIndex = useGenerationStore.getState().characters.findIndex((c) => c.id === target?.id);
    showNotice(`캐릭터 ${slotIndex >= 0 ? slotIndex + 1 : 1} · ${characterLabel(row.raw) ?? row.display}`, 1400);
  };

  const openDictionary = () => {
    if (tab === "character") {
      setFinderAdd(false);
      setFinderRandom(false);
      setInlineDictOpen(false);
      setLibraryOpen((open) => !open);
    } else {
      setLibraryOpen(false);
      setInlineDictOpen((open) => !open);
    }
  };

  const presetSection: PresetSectionKey | null = tab === "reference" ? null : tab === "character" ? "character" : section;

  useEffect(() => {
    if (presetSaveOpen) {
      setPresetSaveOpen(false);
      setPresetSaveName("");
      setPresetSaveTarget(null);
    }
  }, [tab, fixedPart, activeCharacterId]);

  const closePresetSave = () => {
    setPresetSaveOpen(false);
    setPresetSaveName("");
    setPresetSaveTarget(null);
  };

  const latestPromptForPresetSection = (sec: PresetSectionKey) => {
    const state = useGenerationStore.getState();
    if (sec === "artist") return state.artistPrompt;
    if (sec === "other") return state.otherPrompt;
    if (sec === "quality") return state.qualityPrompt;
    if (sec === "negative") return state.negativePrompt;
    const currentChar = state.characters.find((item) => item.id === activeCharacterId) ?? state.characters[0];
    return currentChar?.prompt ?? "";
  };

  const presetSectionTitle = (sec: PresetSectionKey) => (sec === "character" ? "캐릭터" : SECTION_CONFIG[sec].title);

  const openPresetSave = (overrideTarget?: string) => {
    if (!presetSection) return;
    boardTools.current?.flush();
    const raw = overrideTarget ?? latestPromptForPresetSection(presetSection);
    if (!raw.trim()) {
      showNotice(`저장할 ${presetSectionTitle(presetSection)} 태그가 없습니다`);
      return;
    }
    setPresetSaveTarget(overrideTarget ?? null);
    setPresetSaveDest(defaultPresetDestination(presetSection));
    setPresetSaveName("");
    setPresetSaveOpen(true);
  };

  const submitSectionPreset = async () => {
    if (!presetSection) return;
    boardTools.current?.flush();
    const targetSection = presetSection;
    const raw = presetSaveTarget ?? latestPromptForPresetSection(targetSection);
    const titleInput = presetSaveName;
    const destinationId = presetSaveDest;
    closePresetSave();
    const result = await savePresetToDestinationWithDefaults(destinationId, raw, titleInput);
    if (result.status === "empty") {
      showNotice(`저장할 ${presetSectionTitle(targetSection)} 태그가 없습니다`);
    } else if (result.status === "duplicate") {
      showNotice(`이미 태그사전 '${result.targetLabel}'에 있는 조합입니다`);
    } else if (result.status === "updated") {
      showNotice(`태그사전 '${result.targetLabel}' 업데이트 · ${result.title ?? ""}`);
    } else {
      const label = result.title || `${result.targetLabel} 조합`;
      showNotice(`태그사전 '${result.targetLabel}'에 저장됨 · ${label}`);
    }
  };

  const activeRating = useMemo(() => {
    const list = splitTags(other);
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const normalized = normalizeRatingTag(list[i]);
      if (RATING_TAG_SET.has(normalized)) return normalized;
    }
    return null;
  }, [other]);

  const toggleRating = (tag: string) => {
    const list = splitTags(other);
    const existingIndices: number[] = [];
    let alreadyActive = false;
    list.forEach((item, index) => {
      const normalized = normalizeRatingTag(item);
      if (RATING_TAG_SET.has(normalized)) {
        existingIndices.push(index);
        if (normalized === tag) alreadyActive = true;
      }
    });
    const withoutRating = existingIndices.length > 0 ? removeTagsAt(other, existingIndices) : other;
    const next = alreadyActive ? withoutRating : insertTagsAt(withoutRating, tag);
    setPrompt("other", next);
  };

  const toggleDictionaryTag = (tag: string) => {
    const isCharTarget = tab === "character" && !!activeCharacter;
    const targetSection: PromptSectionKey = section ?? "other";
    const currentText = isCharTarget
      ? (activeCharacter?.prompt ?? "")
      : targetSection === "artist"
        ? artist
        : targetSection === "other"
          ? other
          : targetSection === "quality"
            ? quality
            : negative;
    const norm = (v: string) => v.replace(/_/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
    const list = splitTags(currentText);
    const parts = splitTags(tag);
    if (!parts.length) return;
    const matchedIndices: number[] = [];
    const used = new Set<number>();
    for (const part of parts) {
      const target = norm(part);
      const found = list.findIndex((item, idx) => !used.has(idx) && norm(item) === target);
      if (found >= 0) {
        used.add(found);
        matchedIndices.push(found);
      }
    }
    if (isCharTarget && activeCharacter) {
      checkpointCharacter();
      const next = matchedIndices.length === parts.length
        ? removeTagsAt(currentText, matchedIndices)
        : insertTagsAt(currentText, tag);
      updateCharacter(activeCharacter.id, { prompt: next });
      return;
    }
    if (matchedIndices.length === parts.length) {
      setPrompt(targetSection, removeTagsAt(currentText, matchedIndices));
    } else {
      appendPrompt(targetSection, tag);
    }
  };

  const sendImageToReference = async (image: GenerationImage | undefined) => {
    if (!image) return;
    try {
      const bytes = await readImageBytes(image.src);
      const prepared = await prepareReferenceBytes(bytes, "image/png");
      addReference(prepared);
      setInlineDictOpen(false);
      setTab("reference");
      showNotice("레퍼런스에 추가했습니다", 1600);
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "레퍼런스 추가 실패", 2200);
    }
  };

  const copySection = async () => {
    try {
      const writer = isTauriRuntime()
        ? writeText
        : (text: string) => navigator.clipboard.writeText(text);
      await copyWholePrompt(sectionValue, writer);
      showNotice(`${sectionTitle} 전체를 복사했습니다`);
    } catch {
      showNotice("복사하지 못했습니다");
    }
  };

  const clearSection = () => {
    if (!sectionValue) return;
    checkpoint(historyKey, { value: sectionValue, selectionStart: 0, selectionEnd: sectionValue.length });
    setSectionValue("");
    showNotice(`${sectionTitle} 비움 · 되돌리기로 복구`, 2200);
  };

  // ---- Diff against the last generation ---------------------------------------------
  const currentPositive = joinPositivePrompt({ artistPrompt: artist, otherPrompt: other, qualityPrompt: quality });
  const lastPrompt = previousGenerationPrompt(images);
  const diff = useMemo(() => promptTagDiff(lastPrompt, currentPositive), [lastPrompt, currentPositive]);
  const diffLabel = formatTagDiff(diff);
  const viewerDiff = viewed && viewerIndex !== null ? promptTagDiff(previousGenerationPrompt(images, viewerIndex), viewed.positivePrompt) : null;

  // ---- Status pill -------------------------------------------------------------------
  const overLimit = quota?.usage?.isNegative === true;
  const statusPrimary = connectionStatus !== "connected"
    ? "연결 안 됨"
    : quotaStatus === "loading" && !quota
      ? "확인 중…"
      : overLimit
        ? "한도 초과"
        : usageLabel
          ? usageLabel.replace("사용 ", "")
          : anlasText ?? "Anlas —";
  // The pill shows only the usage percentage and the remaining Anlas (user, 2026-09-27).
  const statusSecondary = statusPrimary !== anlasText ? anlasText ?? "" : "";
  const statusTone = connectionStatus !== "connected" ? "off" : cost === 0 ? "free" : overLimit ? "warn" : "paid";
  const costLine = busy || cost === undefined ? null : cost === 0 ? "무료 · 한도 내" : formatAnlasCost(cost);

  const saveLabel = saveState === "saving" ? (
    <><span className="save-spinner" aria-hidden="true" />저장 중</>
  ) : saveState === "success" ? (
    <><svg className="save-check" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>저장됨</>
  ) : saveState === "error" ? (
    <>! 저장 실패</>
  ) : (
    <><Icon name="save" />{finishEnabled ? "저장 · 마무리" : "저장"}</>
  );

  const generateNow = (tools?: TagBoardTools) => {
    tools?.flush();
    void generate();
  };

  const upscaleImage = async (index: number, openViewer: boolean) => {
    const before = useGenerationStore.getState().images.length;
    await upscale(index);
    const after = useGenerationStore.getState().images;
    // The upscaled copy becomes current in the store; the full-screen viewer also follows it.
    if (openViewer && after.length > before && after[after.length - 1].kind === "upscale") setViewerIndex(after.length - 1);
  };

  const setViewer = (open: boolean) => setViewerIndex(open ? active : null);

  const togglePrivacy = () => {
    const next = !imagesHidden;
    setImagesHidden(next);
    if (next) setViewer(false);
  };

  // The current image is the big thumbnail; the row holds the rest, newest first.
  const sessionOthers = images
    .map((image, index) => ({ image, index }))
    .filter(({ index }) => index !== active)
    .reverse();

  const thumbSrc = selected ? finishPreviewUrl || selected.src : null;
  const aspect = selected ? `${selected.width} / ${selected.height}` : `${settings.width} / ${settings.height}`;

  const currentThumb = (small: boolean) => (
    <button
      type="button"
      className={`b2-thumb ${small ? "small" : ""}`}
      style={{ aspectRatio: aspect }}
      disabled={!selected || imagesHidden}
      aria-label="이미지 크게 보기"
      onClick={() => { if (selected && !imagesHidden) setViewer(true); }}
    >
      {/* Nothing is drawn over the image; progress shows on 생성, upscale state in the viewer. */}
      {selected && !imagesHidden && thumbSrc && (desktop ? <StageImage src={thumbSrc} /> : <img src={thumbSrc} alt="" />)}
      {selected && imagesHidden && <PrivacyGlyph />}
      {!selected && <span className={`b2-thumb-empty ${status === "generating" ? "pulse" : ""}`} aria-hidden="true">🖼️</span>}
    </button>
  );

  const tabs = (
    <div className="b2-tabs" role="tablist" aria-label="프롬프트 구역">
      {TABS.map((item) => {
        const count = item.key === "artist"
          ? splitTags(artist).length
          : item.key === "other"
            ? splitTags(other).length
            : item.key === "character"
              ? chars.filter((character) => character.enabled && character.prompt.trim()).length
              : item.key === "reference"
                ? activeReferenceCount
                : 0;
        return (
          <button
            type="button"
            role="tab"
            key={item.key}
            aria-selected={tab === item.key}
            className={tab === item.key ? "active" : ""}
            onPointerDown={switchPointerDown}
            onClick={() => switchSection(() => setTab(item.key))}
          >
            {item.dot && <span className={`tag-dot ${item.dot}`} />}
            {item.label}
            {count > 0 && <small>{count}</small>}
          </button>
        );
      })}
    </div>
  );

  const characterRow = tab === "character" && (
    <div className="b2-character-row">
      <div className="b2-character-pills">
        {chars.map((character, index) => (
          <button
            type="button"
            key={character.id}
            className={`${activeCharacter?.id === character.id ? "active" : ""} ${character.enabled ? "" : "disabled"}`}
            onPointerDown={switchPointerDown}
            onClick={() => switchSection(() => setCharacterId(character.id))}
          >
            <span className="b2-character-index">{index + 1}</span>
            {character.name || `캐릭터 ${index + 1}`}
          </button>
        ))}
        <button
          type="button"
          className="b2-character-add"
          aria-label="캐릭터 추가"
          onClick={() => {
            setFinderAdd(true); setFinderRandom(false); setLibraryOpen(true);
          }}
        >
          <Icon name="plus" />
        </button>
      </div>
      <button
        type="button"
        className={`b2-random ${randomCharacterEnabled ? "active" : ""}`}
        aria-pressed={randomCharacterEnabled}
        onClick={toggleRandomCharacter}
      >
        <Icon name="dice" />랜덤{randomCharacterEnabled ? ` · ${randomCharacterCount}명` : ""}
      </button>
      <button type="button" className="b2-character-settings" onClick={() => setCharacterSheet(true)}>
        <Icon name="sliders" />캐릭터 관리
      </button>
    </div>
  );

  const boardHeader = (
    <>
      {characterRow}
      {showHints && tab === "character" && randomCharacterEnabled && (
        <p className="b2-random-note">
          🎲 생성할 때마다 첫 캐릭터를 도감 {randomCharacterCount}명 중 하나로 바뀝니다 · 다시 뽑으려면 생성
          <button type="button" onClick={() => { setFinderRandom(true); setFinderAdd(false); setLibraryOpen(true); }}>범위 바꾸기</button>
        </p>
      )}
      {tab === "other" && (
        <div className="b2-rating-bar" role="group" aria-label="수위 태그">
          {RATING_OPTIONS.map((item) => {
            const active = activeRating === item.tag;
            return (
              <button
                key={item.tag}
                type="button"
                className={`b2-rating-pill ${active ? "active" : ""}`}
                aria-pressed={active}
                title={item.tag}
                onClick={() => toggleRating(item.tag)}
              >
                {item.label}
              </button>
            );
          })}
        </div>
      )}
      {tab === "fixed" && (
        <div className="b2-fixed-switch" role="tablist" aria-label="품질 또는 제외">
          <button type="button" role="tab" aria-selected={fixedPart === "quality"} className={fixedPart === "quality" ? "active" : ""} onPointerDown={switchPointerDown} onClick={() => switchSection(() => setFixedPart("quality"))}>
            품질 <small>{splitTags(quality).length}</small>
          </button>
          <button type="button" role="tab" aria-selected={fixedPart === "negative"} className={fixedPart === "negative" ? "active" : ""} onPointerDown={switchPointerDown} onClick={() => switchSection(() => setFixedPart("negative"))}>
            제외 <small>{splitTags(negative).length}</small>
          </button>
        </div>
      )}
      {!typing && (showHints || (showTagDiff && diffLabel)) && (
        <div className="b2-board-hint">
          <span>{showHints ? "누르면 선택 · 한 번 더 누르면 수정" : ""}</span>
          {showTagDiff && diffLabel && diff && (
            <button type="button" className={`b2-diff-chip ${diffOpen ? "open" : ""}`} aria-expanded={diffOpen} onClick={() => setDiffOpen(!diffOpen)}>
              직전 대비 <b className="plus">+{diff.added.length}</b> <b className="minus">−{diff.removed.length}</b>
            </button>
          )}
        </div>
      )}
      {!typing && showTagDiff && diffOpen && diff && diffLabel && (
        <div className="b2-diff-panel">
          {diff.added.map((tag, index) => <span key={`a${index}`} className="plus">+{tag}</span>)}
          {diff.removed.map((tag, index) => <span key={`r${index}`} className="minus">−{tag}</span>)}
        </div>
      )}
    </>
  );

  const [copyLabel, rawLabel, clearLabel] = promptMenuLabels();
  const promptMenuItems: MenuItem[] = [
    { label: copyLabel, hint: sectionTitle, disabled: !sectionValue, onSelect: () => void copySection() },
    { label: rawLabel, hint: "쉼표·줄바꿈·부분 가중치까지 그대로", onSelect: () => setRawEditor(true) },
    { label: clearLabel, hint: `${sectionTitle} · 되돌리기로 복구`, danger: true, disabled: !sectionValue, onSelect: clearSection },
  ];

  const imageMenuTarget = viewed ?? selected;
  const [copyImageLabel, loadSettingsLabel, fileLoadLabel, finishMenuLabel] = imageMenuLabels();
  const imageMenuItems: MenuItem[] = [
    { label: copyImageLabel, hint: "이 이미지의 기본 프롬프트", disabled: !imageMenuTarget, onSelect: () => void copyImagePrompt(imageMenuTarget) },
    {
      label: loadSettingsLabel,
      hint: "이 이미지의 프롬프트·캐릭터·설정 적용",
      disabled: !imageMenuTarget || loader.loading,
      onSelect: () => { if (imageMenuTarget) void loader.loadBytes(() => readImageBytes(imageMenuTarget.src)); },
    },
    { label: fileLoadLabel, hint: "다른 이미지 파일의 프롬프트·설정", disabled: loader.loading, onSelect: loader.pick },
    { label: finishMenuLabel, hint: "프리셋 · 세부 조절", onSelect: () => setFinishOpen(true) },
  ];

  // PC has one panel slot. Opening another panel replaces the previous panel before paint.
  const previousPanels = useRef<boolean[]>([]);
  useLayoutEffect(() => {
    const panels = [settingsScope !== null, quickCopy !== null, characterSheet, rawEditor, finishOpen, placementId !== null, referenceOpen];
    let opened = -1;
    panels.forEach((open, index) => { if (open && !previousPanels.current[index]) opened = index; });
    previousPanels.current = panels;
    if (!desktop || opened < 0) return;
    if (opened !== 0) setSettingsScope(null);
    if (opened !== 1) setQuickCopy(null);
    if (opened !== 2) setCharacterSheet(false);
    if (opened !== 3) setRawEditor(false);
    if (opened !== 4) setFinishOpen(false);
    if (opened !== 5) setPlacementId(null);
    if (opened !== 6) setReferenceOpen(false);
  }, [desktop, settingsScope, quickCopy, characterSheet, rawEditor, finishOpen, placementId, referenceOpen]);

  // Android Back closes the topmost of these (see app/backStack.ts).
  useBackLayer(menu !== null, () => setMenu(null));
  useBackLayer(settingsScope !== null, () => setSettingsScope(null));
  useBackLayer(quickCopy !== null, () => setQuickCopy(null));
  useBackLayer(characterSheet, () => setCharacterSheet(false));
  useBackLayer(rawEditor, () => setRawEditor(false));
  useBackLayer(placementId !== null, () => setPlacementId(null));
  useBackLayer(finishOpen, () => setFinishOpen(false));
  useBackLayer(referenceOpen, () => setReferenceOpen(false));
  useBackLayer(dictManagerTab !== null, () => setDictManagerTab(null));
  useBackLayer(presetSaveOpen, closePresetSave);
  useBackLayer(inlineDictOpen, () => setInlineDictOpen(false));
  useBackLayer(diffOpen, () => setDiffOpen(false));
  useBackLayer(viewer && !imagesHidden, () => setViewer(false));
  useBackLayer(!desktop && expanded, () => setExpanded(false));

  const finishHold = useHold(() => setFinishEnabled(!finishEnabled), () => setFinishOpen(true));
  const seedFixedFor = (image: GenerationImage | undefined) => !!image && image.seed !== null && settings.seed === image.seed;
  const upscaleBlockedFor = (image: GenerationImage | undefined) => !image || image.width * image.height > 1024 * 1024 || busy;

  const toggleSeed = (image: GenerationImage | undefined) => {
    if (!image || image.seed === null) return;
    const fixed = seedFixedFor(image);
    useSeed(fixed ? null : image.seed);
    showNotice(fixed ? "Seed 랜덤으로 돌아갑니다" : `Seed ${image.seed} 고정`);
  };

  const viewedPick = viewed?.randomCharacter ? randomPickLabel(viewed.randomCharacter) : null;
  const viewerMeta = viewed && (
    <>
      {viewedPick && (
        <span className="viewer-random">🎲 <b>{viewedPick.name}</b>{viewedPick.series && ` · ${viewedPick.series}`}</span>
      )}
      {viewed.seed !== null && <span>Seed {viewed.seed}</span>}
      <span>{viewed.width}×{viewed.height}</span>
      {viewed.kind === "upscale" && <span>업스케일</span>}
      {showTagDiff && viewerDiff && formatTagDiff(viewerDiff) && <span className="viewer-diff">직전 대비 {diffWords(viewerDiff)}</span>}
    </>
  );

  const imageActionButtons = (image: GenerationImage | undefined, variant: "side" | "viewer") => {
    const seedFixed = seedFixedFor(image);
    const upscaleBlocked = upscaleBlockedFor(image);
    const actionClass = variant === "viewer" ? "" : "b2-image-action";
    const menuClass = variant === "viewer" ? "viewer-more" : "b2-image-menu";
    return (
      <>
        <button type="button" className={`${variant === "viewer" ? "viewer-save" : "b2-save"} save-button ${saveState}`} disabled={!image || saving} aria-live="polite" onClick={() => void saveImage(image)}>
          {saveLabel}
        </button>
        <button type="button" className={`${actionClass} ${variant === "viewer" ? "viewer-finish" : ""} ${finishEnabled ? "active" : ""}`} disabled={!image} aria-pressed={finishEnabled} {...finishHold}>
          {finishPending ? <span className="finish-busy" aria-hidden="true" /> : <Icon name="sparkle" />}
          마무리{finishEnabled ? (finishError ? " !" : " ON") : ""}
        </button>
        <button type="button" className={`${actionClass} ${seedFixed ? "active" : ""}`} aria-pressed={seedFixed} disabled={!image || image.seed === null} onClick={() => toggleSeed(image)}>
          <Icon name="seed" />{seedFixed ? "Seed 고정됨" : "Seed"}
        </button>
        <button type="button" className={actionClass} disabled={upscaleBlocked} onClick={() => image && void upscaleImage(image === viewed ? (viewerIndex ?? active) : active, variant === "viewer")}>
          <Icon name="upscale" />{status === "upscaling" ? "업스케일 중…" : "업스케일"} <small>{formatAnlasCost(UPSCALE_ANLAS)}</small>
        </button>
        <button type="button" className={`${actionClass} ${menuClass}`} aria-label="이미지 메뉴" disabled={!image} onClick={() => setMenu("image")}>
          <Icon name="more" />{variant === "side" ? "이미지 메뉴" : null}
        </button>
      </>
    );
  };

  const viewerActions = viewed && imageActionButtons(viewed, "viewer");

  const generateLabel = status === "generating" ? "생성 중…" : status === "upscaling" ? "업스케일 중…" : "생성";
  const paidAnlasLabel = !busy && typeof cost === "number" && cost > 0 ? formatAnlasCost(cost) : null;
  const dictionaryLabel = tab === "character" ? "캐릭터 찾기" : "태그사전";
  const sectionMenuLabel = `${sectionTitle} 메뉴`;

  // The generation dock stays below the board. Undo/redo belong to the shared prompt toolbar.
  const bottomRow = (tools: TagBoardTools) => (
    <div className="b2-bottom">
      <button type="button" className="b2-gen-settings" onClick={() => setSettingsScope("generation")}>
        <Icon name="sliders" />
        <span>
          <strong>생성 설정</strong>
          <small>{settings.width}×{settings.height} · {settings.steps} · CFG {settings.guidance}{settings.seed !== null ? " · Seed 고정" : ""}</small>
        </span>
      </button>
      <button type="button" className={`b2-generate ${paidAnlasLabel ? "has-cost" : ""}`} disabled={busy} onClick={() => generateNow(tools)}>
        <strong>{generateLabel}</strong>
        {paidAnlasLabel && <small>{paidAnlasLabel}</small>}
      </button>
    </div>
  );

  const renderTools = (tools: TagBoardTools) => (
    <>
      {!desktop && !typing && sideSlot && createPortal(
        <div className="b2-side-grid">
          {imageActionButtons(selected, "side")}
        </div>,
        sideSlot,
      )}
      <PromptToolbar
        typing={typing}
        desktop={desktop}
        dictionaryLabel={dictionaryLabel}
        sectionMenuLabel={sectionMenuLabel}
        tools={tools}
        onDictionary={openDictionary}
        onMenu={() => setMenu("prompt")}
        onGenerate={() => generateNow(tools)}
        generateLabel={generateLabel}
        generateDisabled={busy}
      />
      {!typing && bottomRow(tools)}
    </>
  );

  useEffect(() => {
    if (!desktop) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.key === "Escape") {
        if (backStack.handleBack()) { event.preventDefault(); event.stopPropagation(); }
        return;
      }
      if (event.ctrlKey && event.key === "Enter") {
        event.preventDefault(); event.stopPropagation();
        if (!busy) generateNow(boardTools.current ?? undefined);
        return;
      }
      if (nativeTextTarget(event.target)) return;
      if (!event.ctrlKey) return;
      const key = event.key.toLowerCase();
      if (key === "s") { event.preventDefault(); void saveImage(selected); }
      if (key === "z") { event.preventDefault(); boardTools.current?.undo(); }
      if (key === "y") { event.preventDefault(); boardTools.current?.redo(); }
      if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        event.preventDefault(); boardTools.current?.weight(event.key === "ArrowUp" ? 0.1 : -0.1);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  const boardConfig = section
    ? SECTION_CONFIG[section]
    : { categories: CHARACTER_CATEGORIES, placeholder: "캐릭터 외형과 의상 태그", tagPrefix: undefined };

  const presetSaveForm = presetSection ? (() => {
    const pickedTags = presetSaveTarget ? splitTags(presetSaveTarget) : [];
    const placeholder = pickedTags.length === 1
      ? `'${pickedTags[0]}' 별명 (비우면 자동 이름)`
      : pickedTags.length > 1
        ? `선택 ${pickedTags.length}개 별명 (비우면 자동 이름)`
        : `${sectionTitle} 별명 입력 (비우면 자동 이름)`;
    return (
      <form
        className="s11-artist-save-form"
        onSubmit={(event) => {
          event.preventDefault();
          void submitSectionPreset();
        }}
      >
        <select
          className="s11-artist-save-select"
          aria-label="저장할 태그사전 구분"
          value={presetSaveDest}
          onChange={(event) => setPresetSaveDest(event.target.value)}
        >
          {(["작가", "캐릭터", "행동", "구도"] as const).map((group) => (
            <optgroup key={group} label={group}>
              {PRESET_SAVE_OPTIONS.filter((opt) => opt.group === group).map((opt) => (
                <option key={opt.id} value={opt.id}>{opt.label}</option>
              ))}
            </optgroup>
          ))}
        </select>
        <input
          className="s11-artist-save-input"
          type="text"
          value={presetSaveName}
          onChange={(event) => setPresetSaveName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && event.nativeEvent.isComposing) {
              event.preventDefault();
              return;
            }
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              closePresetSave();
            }
          }}
          placeholder={placeholder}
          aria-label={`${sectionTitle} 프리셋 별명`}
          autoFocus
        />
        <button type="submit" className="s11-fixed-btn active">저장</button>
        <button type="button" className="s11-fixed-btn" onClick={closePresetSave}>취소</button>
      </form>
    );
  })() : null;

  const presetSaveButton = presetSection ? (
    <button
      type="button"
      className="s11-fixed-btn"
      disabled={!sectionValue.trim()}
      onClick={() => openPresetSave()}
    >
      <Icon name="save" />프리셋 저장
    </button>
  ) : null;

  const s11BoardHeader = presetSaveOpen && presetSaveForm ? (
    presetSaveForm
  ) : tab === "artist" ? (
    presetSaveButton
  ) : tab === "character" ? (
    <>
      {chars.map((character, index) => (
        <button
          type="button"
          key={character.id}
          className={`s11-char-pill ${activeCharacter?.id === character.id ? "active" : ""}`}
          onClick={() => setCharacterId(character.id)}
        >
          {index + 1} · {character.name || `캐릭터 ${index + 1}`}
        </button>
      ))}
      <button
        type="button"
        className="s11-char-pill"
        aria-label="캐릭터 추가"
        onClick={() => { setFinderAdd(true); setFinderRandom(false); setLibraryOpen(true); }}
      >
        <Icon name="plus" />
      </button>
      <button
        type="button"
        className={`s11-char-pill ${randomCharacterEnabled ? "active" : ""}`}
        aria-pressed={randomCharacterEnabled}
        onClick={toggleRandomCharacter}
      >
        <Icon name="dice" />랜덤
      </button>
      <button type="button" className="s11-char-pill" onClick={() => setCharacterSheet(true)}>
        <Icon name="sliders" />관리
      </button>
      <span className="s11-header-sep" aria-hidden="true" />
      <button
        type="button"
        className={`s11-fixed-btn ${inlineDictOpen ? "active" : ""}`}
        onClick={() => {
          setLibraryOpen(false);
          setInlineDictOpen((open) => !open);
        }}
      >
        <Icon name="book" />태그사전
      </button>
      {presetSaveButton}
    </>
  ) : tab === "other" ? (
    <>
      <div className="s11-rating-bar" role="group" aria-label="수위 태그">
        {RATING_OPTIONS.map((item) => {
          const active = activeRating === item.tag;
          return (
            <button
              key={item.tag}
              type="button"
              className={`s11-fixed-btn ${active ? "active" : ""}`}
              aria-pressed={active}
              title={item.tag}
              onClick={() => toggleRating(item.tag)}
            >
              {item.label}
            </button>
          );
        })}
      </div>
      <span className="s11-header-sep" aria-hidden="true" />
      {presetSaveButton}
    </>
  ) : tab === "fixed" ? (
    <>
      <button type="button" className={`s11-fixed-btn ${fixedPart === "quality" ? "active" : ""}`} onClick={() => setFixedPart("quality")}>품질</button>
      <button type="button" className={`s11-fixed-btn ${fixedPart === "negative" ? "active" : ""}`} onClick={() => setFixedPart("negative")}>제외</button>
      <span className="s11-header-sep" aria-hidden="true" />
      {presetSaveButton}
    </>
  ) : null;

  const s11BottomDock = (tools?: TagBoardTools) => (
    <footer className="s11-bottom-dock">
      <button
        type="button"
        className={`s11-dock-btn ${inlineDictOpen || libraryOpen ? "active" : ""}`}
        onClick={openDictionary}
      >
        <Icon name={tab === "character" ? "search" : "book"} />
        {dictionaryLabel}
      </button>
      <button
        type="button"
        className="s11-dock-btn icon"
        aria-label="되돌리기"
        disabled={!tools?.canUndo}
        onClick={() => tools?.undo()}
      >
        <Icon name="undo" />
      </button>
      <button
        type="button"
        className="s11-dock-btn icon"
        aria-label="다시 실행"
        disabled={!tools?.canRedo}
        onClick={() => tools?.redo()}
      >
        <Icon name="redo" />
      </button>
      <button type="button" className="s11-dock-settings" onClick={() => setSettingsScope("generation")}>
        <strong>생성 설정</strong>
        <small>{settings.width}×{settings.height} · {isMediumEffort ? "Medium 14" : settings.steps} · CFG {settings.guidance}</small>
      </button>
      <button type="button" className={`s11-dock-generate ${paidAnlasLabel ? "has-cost" : ""}`} disabled={busy} onClick={() => generateNow(tools ?? boardTools.current ?? undefined)}>
        <strong>{generateLabel}</strong>
        {paidAnlasLabel && <small>{paidAnlasLabel}</small>}
      </button>
    </footer>
  );

  const sharedOverlays = (
    <>
      {error && <div className="error-toast b2-toast"><span>{error}</span><button onClick={clearError} aria-label="닫기">×</button></div>}
      {notice && <div className="success-toast b2-toast"><span>{notice}</span></div>}
      {loader.element}

      <div
        className="b2-panels"
        onClick={(event) => {
          if (event.target !== event.currentTarget) return;
          setSettingsScope(null);
          setQuickCopy(null);
          setCharacterSheet(false);
          setRawEditor(false);
          setFinishOpen(false);
          setPlacementId(null);
          setReferenceOpen(false);
          setDictManagerTab(null);
        }}
      >
        {placementId && (
          <div className="b2-placement">
            <div
              className="image-render-surface positioning"
              style={{
                aspectRatio: aspect,
                "--hw": selected ? selected.height / selected.width : settings.height / settings.width,
              } as CSSProperties}
            >
              {selected && !imagesHidden ? <img src={selected.src} alt="" /> : <div className="b2-placement-blank" />}
              <CharacterStageOverlay
                characters={chars}
                selectedId={placementId}
                onSelect={setPlacementId}
                onMove={(id, x, y) => updateCharacter(id, { position: { x, y } })}
                onDone={() => setPlacementId(null)}
              />
            </div>
          </div>
        )}

        {characterSheet && (
          <CharacterSheet
            onClose={() => setCharacterSheet(false)}
            onPlaceOnImage={(id) => {
              setCharacterSheet(false);
              setPlacementId(id);
            }}
          />
        )}
        <CharacterCatalogPrefetch />
        {quickCopy && <QuickCopySheet destination={quickCopy} onClose={() => setQuickCopy(null)} onInsert={(value) => appendPrompt(quickCopy, value)} />}
        {rawEditor && (
          <RawPromptSheet
            title={sectionTitle}
            value={sectionValue}
            historyKey={historyKey}
            onChange={setSectionValue}
            onClose={() => setRawEditor(false)}
          />
        )}
        {settingsScope && <SettingsSheet scope={settingsScope} onClose={() => setSettingsScope(null)} />}
        {referenceOpen && <ReferenceSheet currentImage={selected} onClose={() => setReferenceOpen(false)} />}
        {dictManagerTab && <TagDictionaryManagerSheet initialTab={dictManagerTab} onClose={() => setDictManagerTab(null)} />}
        {finishOpen && !viewer && <FinishSheet image={previewTarget} busy={finishPending} onClose={() => setFinishOpen(false)} />}
      </div>
      {viewer && !imagesHidden && (
        <ImageViewer
          images={images}
          index={viewerIndex ?? active}
          onIndex={setViewerIndex}
          onClose={() => setViewer(false)}
          displaySrc={viewerPreviewUrl}
          topRight={(
            <button type="button" className="viewer-round" aria-label="이미지 숨기기" onClick={togglePrivacy}>
              <Icon name="eye" />
            </button>
          )}
          meta={viewerMeta}
          actions={viewerActions}
        />
      )}
      {finishOpen && viewer && <FinishSheet image={previewTarget} busy={finishPending} onClose={() => setFinishOpen(false)} />}
      {menu === "prompt" && <MenuSheet title={sectionMenuLabel} items={promptMenuItems} onClose={() => setMenu(null)} />}
      {menu === "image" && <MenuSheet title="이미지 메뉴" items={imageMenuItems} onClose={() => setMenu(null)} />}
    </>
  );

  {
    const seedFixed = seedFixedFor(selected);
    const upscaleBlocked = upscaleBlockedFor(selected);
    return (
      <main
        ref={s11ShellRef}
        className={`s11-shell ${desktop ? "s11-wide" : ""} ${viewport.keyboard ? "s11-kb-open" : ""} ${resizingSplit ? "s11-resizing" : ""}`}
        style={{
          ...(viewport.pinned ? { "--vv-height": `${viewport.height}px`, "--vv-top": `${viewport.top}px` } : {}),
          "--s11-stage-ratio": `${stagePct.toFixed(2)}%`,
          "--s11-wide-canvas": `${wideCanvasPct.toFixed(2)}%`,
        } as CSSProperties}
      >
        <header className="s11-top-bar">
          <button
            type="button"
            className={`b2-status ${statusTone}`}
            onClick={() => (connectionStatus === "connected" ? void refreshQuota() : setSettingsScope("app"))}
            aria-label={connectionStatus === "connected" ? "사용량 새로고침" : "NovelAI 연결 설정"}
          >
            <span className="b2-status-dot" aria-hidden="true" />
            <span className="b2-status-text">
              <span className="b2-status-line">
                <strong>{statusPrimary}</strong>
                {statusSecondary && <span>· {statusSecondary}</span>}
              </span>
            </span>
          </button>
          <span className="b2-top-spacer" />
          <button type="button" className={`s11-top-btn ${imagesHidden ? "active" : ""}`} aria-pressed={imagesHidden} onClick={togglePrivacy}>
            <Icon name={imagesHidden ? "eyeoff" : "eye"} />가리기
          </button>
          <button type="button" className="s11-top-btn" onClick={() => setSettingsScope("app")}>
            <Icon name="cog" />설정
          </button>
        </header>

        <section className="s11-canvas-zone">
          <div className={`s11-stage-main ${images.length <= 1 ? "no-rail" : historyCollapsed ? "rail-collapsed" : ""}`}>
            <button
              type="button"
              className="s11-hero"
              disabled={!selected || imagesHidden}
              aria-label="이미지 크게 보기"
              onClick={() => { if (selected && !imagesHidden) setViewer(true); }}
            >
              {selected && !imagesHidden && thumbSrc && <img src={thumbSrc} alt="" />}
              {selected && imagesHidden && <PrivacyGlyph />}
              {!selected && <span className={`s11-hero-empty ${status === "generating" ? "pulse" : ""}`} aria-hidden="true">🖼️</span>}
            </button>

            {images.length > 1 && (
              historyCollapsed ? (
                <button
                  type="button"
                  className="s11-rail-expand"
                  aria-label={`이전 기록 펼치기 (${images.length}장)`}
                  aria-expanded={false}
                  title={`이전 기록 펼치기 (${images.length}장)`}
                  onClick={toggleHistoryCollapsed}
                >
                  <Icon name="left" />
                  <span>{images.length}</span>
                </button>
              ) : (
                <aside className="s11-session-rail" aria-label="세션 이미지">
                  <button
                    type="button"
                    className="s11-rail-collapse"
                    aria-label="이전 기록 접기"
                    aria-expanded={true}
                    title="이전 기록 접기"
                    onClick={toggleHistoryCollapsed}
                  >
                    <span>{images.length}</span>
                    <Icon name="right" />
                  </button>
                  <div className="s11-rail-list">
                    {images.map((image, index) => ({ image, index })).reverse().map(({ image, index }) => (
                      <button
                        type="button"
                        key={`${image.createdAt}-${index}`}
                        className={`s11-rail-item ${index === active ? "active" : ""}`}
                        aria-pressed={index === active}
                        onClick={() => { if (!imagesHidden) setActiveImage(index); }}
                      >
                        {imagesHidden ? <PrivacyGlyph /> : <img src={image.src} alt="" />}
                      </button>
                    ))}
                  </div>
                </aside>
              )
            )}
          </div>

          {selectedPick && selectedPickLabel && (
            <div className="s11-canvas-random-wrap">
              <div className="s11-random-banner" aria-live="polite">
                <span className="s11-random-banner-text">
                  <span aria-hidden="true">🎲</span> <b>{selectedPickLabel.name}</b>
                  {selectedPickLabel.series && <small> · {selectedPickLabel.series}</small>}
                </span>
                <button
                  type="button"
                  className="s11-random-keep"
                  onClick={() => {
                    void keepRandomCharacter(selectedPick).then(() => showNotice(`${selectedPickLabel.name} 고정`, 1600));
                  }}
                >
                  고정
                </button>
              </div>
            </div>
          )}

          <div className="s11-image-actions">
            <button type="button" className={`s11-act-btn primary save-button ${saveState}`} disabled={!selected || saving} onClick={() => void saveImage(selected)}>
              {saveState === "saving" ? "저장 중" : saveState === "success" ? "저장됨" : saveState === "error" ? "실패" : <><Icon name="save" />저장</>}
            </button>
            <button type="button" className={`s11-act-btn ${finishEnabled ? "active" : ""}`} disabled={!selected} aria-pressed={finishEnabled} {...finishHold}>
              <span className="s11-state-dot" aria-hidden="true" />
              {finishPending ? <span className="finish-busy" aria-hidden="true" /> : <Icon name="sparkle" />}
              마무리
            </button>
            <button type="button" className={`s11-act-btn ${seedFixed ? "active" : ""}`} disabled={!selected || selected.seed === null} aria-pressed={seedFixed} onClick={() => toggleSeed(selected)}>
              <span className="s11-state-dot" aria-hidden="true" />
              <Icon name="seed" />Seed
            </button>
            <button type="button" className="s11-act-btn" disabled={upscaleBlocked} onClick={() => selected && void upscaleImage(active, false)}>
              <Icon name="upscale" />{status === "upscaling" ? "처리 중" : "업스케일"}
            </button>
            <button type="button" className="s11-act-btn" disabled={!selected} onClick={() => void sendImageToReference(selected)}>
              <Icon name="image" />레퍼런스+
            </button>
            <button type="button" className="s11-act-btn icon-only" aria-label="이미지 메뉴" disabled={!selected} onClick={() => setMenu("image")}>
              <Icon name="more" />
            </button>
          </div>
        </section>

        <button
          type="button"
          className="s11-divider"
          aria-label="이미지 영역 크기 조절 (드래그 또는 클릭)"
          onPointerDown={(event) => {
            if (event.button !== 0 && event.pointerType === "mouse") return;
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
            splitDragRef.current = {
              pointerId: event.pointerId,
              startX: event.clientX,
              startY: event.clientY,
              moved: false,
              horizontal: desktop,
              lastPct: desktop ? wideCanvasPct : stagePct,
            };
            setResizingSplit(true);
          }}
          onPointerMove={(event) => {
            const drag = splitDragRef.current;
            if (!drag || drag.pointerId !== event.pointerId) return;
            const shell = s11ShellRef.current;
            if (!shell) return;
            if (!drag.moved && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) >= 4) {
              drag.moved = true;
            }
            if (!drag.moved) return;
            const rect = shell.getBoundingClientRect();
            if (drag.horizontal) {
              const raw = ((rect.right - event.clientX) / Math.max(rect.width, 1)) * 100;
              const next = Math.min(68, Math.max(28, raw));
              drag.lastPct = next;
              setWideCanvasPct(next);
            } else {
              const topBar = 46;
              const avail = Math.max(rect.height - topBar, 1);
              const raw = ((event.clientY - (rect.top + topBar)) / avail) * 100;
              const next = Math.min(74, Math.max(16, raw));
              drag.lastPct = next;
              setStagePct(next);
            }
          }}
          onPointerUp={(event) => {
            const drag = splitDragRef.current;
            if (!drag || drag.pointerId !== event.pointerId) return;
            splitDragRef.current = null;
            setResizingSplit(false);
            try { event.currentTarget.releasePointerCapture(event.pointerId); } catch {}
            if (drag.moved) {
              try {
                localStorage.setItem(
                  drag.horizontal ? "nai-v5-split-wide-pct" : "nai-v5-split-stage-pct",
                  String(Math.round(drag.lastPct * 10) / 10),
                );
              } catch {}
            } else if (drag.horizontal) {
              const nextIdx = (S11_WIDE_SNAPS.findIndex((p) => Math.abs(p - wideCanvasPct) < 4) + 1) % S11_WIDE_SNAPS.length;
              const next = S11_WIDE_SNAPS[nextIdx];
              setWideCanvasPct(next);
              try { localStorage.setItem("nai-v5-split-wide-pct", String(next)); } catch {}
            } else {
              const nextIdx = (S11_STAGE_SNAPS.findIndex((p) => Math.abs(p - stagePct) < 4) + 1) % S11_STAGE_SNAPS.length;
              const next = S11_STAGE_SNAPS[nextIdx];
              setStagePct(next);
              try { localStorage.setItem("nai-v5-split-stage-pct", String(next)); } catch {}
            }
          }}
          onPointerCancel={() => {
            splitDragRef.current = null;
            setResizingSplit(false);
          }}
        >
          <span aria-hidden="true" />
        </button>

        <section className="s11-workbench">
          {inlineDictOpen ? (
            <>
              <InlineTagDictionary
                destination={presetSection ?? "other"}
                currentValue={sectionValue}
                onToggleTag={toggleDictionaryTag}
                onOpenManager={(manageTab) => setDictManagerTab(manageTab)}
                onClose={() => setInlineDictOpen(false)}
              />
              {s11BottomDock(boardTools.current ?? undefined)}
            </>
          ) : libraryOpen ? (
            <>
              <CharacterFinderSheet
                inline
                onClose={() => setLibraryOpen(false)}
                onSelect={selectFromLibrary}
                current={activeCharacter}
                currentIndex={Math.max(0, chars.findIndex((c) => c.id === activeCharacter?.id))}
                initialAdd={finderAdd}
                initialRandom={finderRandom}
              />
              {s11BottomDock(boardTools.current ?? undefined)}
            </>
          ) : (
            <>
              <div className="s11-tabs" role="tablist" aria-label="프롬프트 구역">
                {TABS.map((item) => {
                  const count = item.key === "artist"
                    ? splitTags(artist).length
                    : item.key === "other"
                      ? splitTags(other).length
                      : item.key === "character"
                        ? chars.filter((character) => character.enabled && character.prompt.trim()).length
                        : item.key === "reference"
                          ? activeReferenceCount
                          : 0;
                  return (
                    <button
                      type="button"
                      role="tab"
                      key={item.key}
                      aria-selected={tab === item.key}
                      className={tab === item.key ? "active" : ""}
                      onClick={() => setTab(item.key)}
                    >
                      {item.dot && <span className={`tag-dot ${item.dot}`} />}
                      {item.label}
                      {count > 0 && <small>{count}</small>}
                    </button>
                  );
                })}
              </div>

              {tab === "reference" ? (
                <>
                  <ReferencePanel currentImage={selected} />
                  {s11BottomDock(boardTools.current ?? undefined)}
                </>
              ) : (
                <TagBoard
                  key={historyKey}
                  value={sectionValue}
                  onChange={setSectionValue}
                  historyKey={historyKey}
                  categories={boardConfig?.categories ?? CHARACTER_CATEGORIES}
                  tagPrefix={boardConfig?.tagPrefix}
                  onSelectTag={section ? undefined : (tag) => {
                    if (tag.category === "character" && activeCharacter) updateCharacter(activeCharacter.id, { name: tag.display });
                  }}
                  header={s11BoardHeader}
                  banner={undefined}
                  keyboardOpen={viewport.keyboard}
                  onQuickGenerate={() => generateNow(boardTools.current ?? undefined)}
                  generateDisabled={busy}
                  onSaveSelection={presetSection ? (picked) => openPresetSave(picked) : undefined}
                  renderTools={(tools) => {
                    boardTools.current = tools;
                    return s11BottomDock(tools);
                  }}
                />
              )}
            </>
          )}
        </section>

        {sharedOverlays}
      </main>
    );
  }

  return (
    <main
      onClickCapture={(event) => {
        if (!desktop) return;
        const button = (event.target as Element).closest(".b2-section-menu, .b2-image-menu, .viewer-more");
        if (!button) return;
        const rect = button.getBoundingClientRect();
        setMenuAnchor({ left: Math.max(12, Math.min(rect.left, window.innerWidth - 292)), bottom: Math.max(12, window.innerHeight - rect.top + 6) });
      }}
      className={`b2-shell ${typing ? "compact" : ""} ${!desktop && expanded && !typing ? "expanded" : ""} ${!desktop && viewport.keyboard ? "keyboard" : ""}`}
      style={!desktop && viewport.pinned ? { "--vv-height": `${viewport.height}px`, "--vv-top": `${viewport.top}px` } as CSSProperties : undefined}
    >
      {compactHeader ? (
        <header className="b2-top compact">
          {currentThumb(true)}
          {tabs}
        </header>
      ) : (
        <header className="b2-top">
          <div className="b2-top-row">
            <button
              type="button"
              className={`b2-status ${statusTone}`}
              onClick={() => (connectionStatus === "connected" ? void refreshQuota() : setSettingsScope("app"))}
              aria-label={connectionStatus === "connected" ? "사용량 새로고침" : "NovelAI 연결 설정"}
            >
              <span className="b2-status-dot" aria-hidden="true" />
              <span className="b2-status-text">
                <span className="b2-status-line">
                  <strong>{statusPrimary}</strong>
                  {statusSecondary && <span>· {statusSecondary}</span>}
                </span>
              </span>
            </button>
            <span className="b2-top-spacer" />
            <button
              type="button"
              className={`b2-icon ${activeReferenceCount > 0 || referenceOpen ? "active" : ""}`}
              aria-label="레퍼런스"
              aria-pressed={referenceOpen}
              onClick={() => setReferenceOpen((open) => !open)}
            >
              <Icon name="image" />
              <span className="b2-icon-label">레퍼런스{activeReferenceCount > 0 ? ` ${activeReferenceCount}` : ""}</span>
            </button>
            <button type="button" className={`b2-icon ${imagesHidden ? "active" : ""}`} aria-label={imagesHidden ? "보이기" : "가리기"} onClick={togglePrivacy}>
              <Icon name={imagesHidden ? "eyeoff" : "eye"} />
              <span className="b2-icon-label">{imagesHidden ? "보이기" : "가리기"}</span>
            </button>
            <button type="button" className="b2-icon" aria-label="앱 설정" onClick={() => setSettingsScope("app")}>
              <Icon name="cog" />
              <span className="b2-icon-label">앱 설정</span>
            </button>
          </div>
          <div className="b2-image-row">
            {currentThumb(false)}
            <div className="b2-image-side">
              <div className={`b2-session ${imagesHidden ? "privacy-hidden" : ""}`} aria-label="이번 세션 이미지">
                {sessionOthers.map(({ image, index }) => (
                  <button type="button" key={`${image.createdAt}-${index}`} onClick={() => { if (!imagesHidden) setViewerIndex(index); }} aria-label={`세션 이미지 ${index + 1}${image.randomCharacter ? ` (🎲 ${randomPickLabel(image.randomCharacter).name})` : ""} 크게 보기`}>
                    {imagesHidden ? <PrivacyGlyph /> : <img src={image.src} alt="" />}
                    {image.kind === "upscale" && <span className="b2-up-badge">UP</span>}
                  </button>
                ))}
              </div>
              <RandomPickLine
                pick={selectedPick}
                onKeep={() => {
                  if (!selectedPick || !selectedPickLabel) return;
                  void keepRandomCharacter(selectedPick).then(() => showNotice(`${selectedPickLabel.name} 고정 · 랜덤 OFF`, 1800));
                }}
              />
              <div className="b2-side-slot" ref={setSideSlot} />
            </div>
          </div>
          {tabs}
        </header>
      )}

      <section
        className="b2-editor"
        onTouchStart={(event) => {
          const touch = event.touches[0];
          const target = event.target as HTMLElement;
          // Typing, multi-touch and text fields keep their own gestures.
          if (desktop || typing || event.touches.length > 1 || !touch || target.closest("input, textarea")) {
            swipeStart.current = null;
            return;
          }
          const list = event.currentTarget.querySelector(".tag-board-scroll");
          swipeStart.current = {
            x: touch.clientX,
            y: touch.clientY,
            onHandle: !!target.closest(".b2-handle"),
            listAtTop: !list || list.scrollTop <= 0,
          };
        }}
        onTouchEnd={(event) => {
          const start = swipeStart.current;
          swipeStart.current = null;
          const touch = event.changedTouches[0];
          if (!start || !touch) return;
          const result = classifyEditorSwipe({
            dx: touch.clientX - start.x,
            dy: touch.clientY - start.y,
            expanded,
            listAtTop: start.listAtTop,
            onHandle: start.onHandle,
          });
          if (result === "expand") setExpanded(true);
          if (result === "collapse") setExpanded(false);
        }}
        onTouchCancel={() => { swipeStart.current = null; }}
      >
        {!typing && (
          <button
            type="button"
            className="b2-handle"
            aria-label={expanded ? "이미지 크게 보기로 돌아가기" : "편집 영역 넓히기"}
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            <span aria-hidden="true" />
          </button>
        )}
        {tab === "reference" ? (
          <ReferencePanel currentImage={selected} />
        ) : (
          <TagBoard
            key={historyKey}
            value={sectionValue}
            onChange={setSectionValue}
            historyKey={historyKey}
            categories={boardConfig?.categories ?? CHARACTER_CATEGORIES}
            tagPrefix={boardConfig?.tagPrefix}
            placeholder={showHints ? boardConfig?.placeholder ?? "캐릭터 외형과 의상 태그" : undefined}
            onSelectTag={section ? undefined : (tag) => {
              if (tag.category === "character" && activeCharacter) updateCharacter(activeCharacter.id, { name: tag.display });
            }}
            header={boardHeader}
            renderTools={(tools) => {
              boardTools.current = tools;
              return renderTools(tools);
            }}
            onEditingChange={setBoardEditing}
            startEditing={startEditingOnMount}
          />
        )}
      </section>


      {desktop && (
        <>
          <section className="pc-stage-col" aria-label="현재 이미지">
            <div className="pc-stage">{currentThumb(false)}</div>
            <RandomPickLine pick={selectedPick} onKeep={() => { if (selectedPick) void keepRandomCharacter(selectedPick); }} />
            <div className="pc-stage-bar">
              <div className="pc-meta">{notice ? <span className="pc-notice" role="status">{notice}</span> : selected && <><span>Seed <b>{selected.seed ?? "랜덤"}</b></span><span>{selected.width}×{selected.height}</span><span>{active + 1}/{images.length}</span></>}</div>
              {imageActionButtons(selected, "side")}
            </div>
          </section>
          <aside className="pc-history" aria-label="이번 세션 이미지">
            <div className="pc-history-head"><b>세션</b><span>{images.length}</span></div>
            <div className="pc-history-list">
              {images.map((image, index) => ({ image, index })).reverse().map(({ image, index }) => (
                <button type="button" key={`${image.createdAt}-${index}`} className={index === active ? "current" : ""} aria-pressed={index === active} aria-label={`세션 이미지 ${index + 1}`} onClick={() => { if (!imagesHidden) useGenerationStore.getState().setActiveImage(index); }} onDoubleClick={() => { if (!imagesHidden) setViewerIndex(index); }}>
                  {imagesHidden ? <PrivacyGlyph /> : <img src={image.src} alt="" />}
                  {image.kind === "upscale" && <span className="b2-up-badge">UP</span>}
                </button>
              ))}
            </div>
          </aside>
        </>
      )}

      {sharedOverlays}
    </main>
  );
}
