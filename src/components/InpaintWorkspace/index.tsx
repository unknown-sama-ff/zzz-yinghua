import { useRef, useState, memo } from 'react';
import { useInpaintStore } from '../../store/useInpaintStore';
import { useToast } from '../../store/useToast';
import { ToolPanel } from './ToolPanel';
import { CanvasEditor } from './CanvasEditor';
import { PromptBar } from './PromptBar';
import { ZoomButton } from '../ImageLightbox';
import { GenerationErrorNotice } from '../GenerationErrorNotice';
import { GallerySaveButton } from '../GallerySaveButton';
import { downloadImage } from '../../lib/download';
import { canReplaceInpaintTarget, inpaintTargetLabel, replaceInpaintTarget, sameImageSource } from '../../lib/inpaintTarget';

export const InpaintWorkspace = memo(function InpaintWorkspace() {
  const isWorkspaceOpen = useInpaintStore((s) => s.isWorkspaceOpen);
  const targetImage = useInpaintStore((s) => s.targetImage);
  const setTargetImage = useInpaintStore((s) => s.setTargetImage);
  const closeWorkspace = useInpaintStore((s) => s.closeWorkspace);
  const versions = useInpaintStore((s) => s.versions);
  const currentVersionId = useInpaintStore((s) => s.currentVersionId);
  const currentVersionUrl = useInpaintStore((s) => s.currentVersionUrl);
  const selectVersion = useInpaintStore((s) => s.selectVersion);
  const isGenerating = useInpaintStore((s) => s.isGenerating);
  const generationError = useInpaintStore((s) => s.generationError);

  const showError = useToast((s) => s.show);
  const [isApplying, setIsApplying] = useState(false);
  const isYinghuaTarget = targetImage?.type === 'yinghua';
  const isDraftTarget = targetImage?.type === 'yinghua-draft';
  const isGalleryTarget = targetImage?.type === 'gallery';
  const canReplace = targetImage ? canReplaceInpaintTarget(targetImage) : false;
  const applyInProgress = useRef(false);
  const alreadyApplied = sameImageSource(targetImage?.url, currentVersionUrl ?? '');
  const currentVersion = versions.find((version) => version.id === currentVersionId) ?? null;
  const isEditedVersion = Boolean(currentVersion && currentVersion.parentId !== null);

  const applyCurrentVersion = async () => {
    if (!targetImage || !currentVersionUrl || applyInProgress.current || isGenerating || alreadyApplied) return;
    if (!canReplaceInpaintTarget(targetImage)) {
      showError('此图片仅可预览编辑结果，无法替换到可写模块');
      return;
    }
    applyInProgress.current = true;
    setIsApplying(true);
    try {
      const replaced = await replaceInpaintTarget(targetImage, currentVersionUrl);
      if (!replaced) {
        showError('原模块正在生成或图片已更新，未覆盖较新的结果；当前编辑版本仍已保留');
        return;
      }
      if (useInpaintStore.getState().versions[0]?.id === versions[0]?.id) {
        setTargetImage({ ...targetImage, url: currentVersionUrl });
      }
      showError(isDraftTarget ? '✓ 已替换零命动作底稿，可继续确认结构并生成零命' : isYinghuaTarget
        ? `✓ 已替换影画原图：${inpaintTargetLabel(targetImage)}`
        : `✓ 已应用到${inpaintTargetLabel(targetImage)}`);
    } catch (error) {
      showError(error instanceof Error ? `替换失败：${error.message}` : '替换失败，当前编辑版本仍已保留');
    } finally {
      applyInProgress.current = false;
      setIsApplying(false);
    }
  };

  if (!isWorkspaceOpen || !targetImage || !currentVersionUrl) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="连续图片编辑"
      className="fixed inset-0 z-[60] flex flex-col bg-black/90 backdrop-blur-sm"
      onClick={(e) => {
        if (e.target === e.currentTarget) closeWorkspace();
      }}
    >
      <div className="flex items-center justify-between gap-4 border-b border-[var(--zzz-text)]/10 bg-[var(--zzz-ink)]/80 px-4 py-3 backdrop-blur-md">
        <div className="min-w-0">
          <div className="flex items-center gap-3">
            <h2 className="font-mono text-sm font-bold tracking-wider text-[var(--zzz-primary)]">
              ✨ 连续编辑
            </h2>
            <span className="truncate font-mono text-[10px] text-[var(--zzz-text)]/40">
              {inpaintTargetLabel(targetImage)}
            </span>
          </div>
          <p className="mt-1 font-mono text-[10px] text-[var(--zzz-text)]/45">
            {isGalleryTarget
              ? '当前版本会成为下一轮修改的图片上下文；画廊原图不会被覆盖，编辑完成后可下载或另存为新作品到画廊。'
              : '当前版本会成为下一轮修改的图片上下文；未应用前不会覆盖页面原图。'}
            {isYinghuaTarget && ' 替换后只更新 04 对应图片，不会自动重新生成。'}
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
          <button
            type="button"
            onClick={() => void downloadImage(currentVersionUrl, 'inpaint-edit.png')}
            disabled={isGenerating}
            className="glass-btn px-3 py-1.5 font-mono text-xs text-[var(--zzz-text)]/80 hover:text-[var(--zzz-text)] disabled:opacity-40"
          >
            下载
          </button>
          {isEditedVersion && (
            <GallerySaveButton
              key={currentVersionId ?? currentVersionUrl}
              saveInfo={{
                imageUrl: currentVersionUrl,
                style: targetImage.style ? `${targetImage.style} · 局部编辑` : '局部编辑',
                characterName: targetImage.characterName ?? '',
                prompt: currentVersion?.instruction ?? '',
                provider: 'gpt-image',
              }}
            />
          )}
          {canReplace && (
            <button
              type="button"
              onClick={() => void applyCurrentVersion()}
              disabled={isApplying || isGenerating || alreadyApplied}
              title={isYinghuaTarget ? '将当前版本替换到 04 影画动作设计' : '将当前草稿应用到原模块'}
              className="glass-btn px-3 py-1.5 font-mono text-xs text-[var(--zzz-primary)] disabled:opacity-40"
            >
              {isApplying ? (isYinghuaTarget || isDraftTarget ? '替换中…' : '应用中…') : (isDraftTarget ? '替换动作底稿' : isYinghuaTarget ? '替换影画原图' : '应用当前版本')}
            </button>
          )}
          <button
            onClick={closeWorkspace}
            className="glass-btn px-3 py-1.5 font-mono text-xs text-[var(--zzz-text)]/70 hover:text-[var(--zzz-text)]"
          >
            ✕ 关闭
          </button>
        </div>
      </div>

      {generationError && (isYinghuaTarget || isDraftTarget) && <div className="max-h-[32vh] shrink-0 overflow-y-auto px-4 pb-2">
        <GenerationErrorNotice message={generationError.message} upstreamError={generationError.upstreamError} />
      </div>}

      <div className="border-b border-[var(--zzz-text)]/10 bg-[var(--zzz-ink)]/60 px-4 py-2.5">
        <div className="mb-1 flex items-center justify-between font-mono text-[10px] text-[var(--zzz-text)]/45">
          <span>编辑版本 · 点击任一版本可从它继续修改</span>
          <span>{versions.length} 个版本</span>
        </div>
        <div className="flex gap-2 overflow-x-auto pb-1">
          {versions.map((version, index) => {
            const isCurrent = version.id === currentVersionId;
            const parentIndex = version.parentId
              ? versions.findIndex((candidate) => candidate.id === version.parentId)
              : -1;
            const versionLabel = index === 0 ? '原图' : `编辑版本 ${index}`;
            const pick = () => { if (!isGenerating) selectVersion(version.id); };
            return (
              // role=button rather than a real <button> because the 放大 control
              // nests inside, and a button can't contain another button.
              <div
                key={version.id}
                role="button"
                tabIndex={isGenerating ? -1 : 0}
                aria-pressed={isCurrent}
                aria-disabled={isGenerating}
                onClick={pick}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); }
                }}
                className={`relative flex min-w-36 max-w-52 shrink-0 items-center gap-2 rounded-lg border p-1.5 text-left transition-colors ${
                  isGenerating ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'
                } ${
                  isCurrent
                    ? 'border-[var(--zzz-primary)] bg-[var(--zzz-primary)]/15 shadow-[0_0_12px_var(--zzz-primary)]/20'
                    : 'border-[var(--zzz-text)]/15 bg-black/20 hover:border-[var(--zzz-primary)]/55'
                }`}
              >
                <img
                  src={version.url}
                  alt={versionLabel}
                  className="h-10 w-12 rounded object-cover"
                />
                <ZoomButton src={version.url} alt={versionLabel} compact className="left-0.5 top-0.5" />
                <span className="min-w-0 font-mono text-[10px] text-[var(--zzz-text)]/75">
                  <strong className="block truncate font-semibold text-[var(--zzz-text)]">
                    {index === 0 ? '原图' : `v${index}`}{parentIndex >= 0 && parentIndex !== index - 1 ? ` · 来自 v${parentIndex}` : ''}
                  </strong>
                  <span className="block truncate text-[var(--zzz-text)]/45">
                    {version.instruction ?? '会话起点'}
                  </span>
                </span>
              </div>
            );
          })}
        </div>
      </div>

      <div className="flex flex-1 overflow-hidden">
        <ToolPanel />
        <CanvasEditor />
      </div>

      <PromptBar />
    </div>
  );
});
