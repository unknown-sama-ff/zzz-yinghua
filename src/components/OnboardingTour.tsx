import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import type { AppRoute } from '../lib/navigation';
import {
  buildTourSteps,
  computeTourGeometry,
  resolveTourContext,
  TOUR_META,
  type TourContextId,
} from '../lib/onboardingTour';
import { useFreeCreateStore } from '../store/useFreeCreateStore';
import { useToast } from '../store/useToast';
import { useTourStore } from '../store/useTourStore';

type PopoverElement = HTMLElement & {
  showPopover?: () => void;
  hidePopover?: () => void;
};

function isElementVisible(el: Element | null): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  if (el.hidden) return false;
  if (el.closest('[hidden]')) return false;
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden') return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 1 && rect.height > 1;
}

function resolveVisibleTarget(selectors: readonly string[]): HTMLElement | null {
  for (const selector of selectors) {
    try {
      const el = document.querySelector(selector);
      if (isElementVisible(el)) return el;
    } catch {
      // Ignore malformed selectors defensively.
    }
  }
  return null;
}

function showTopLayer(el: PopoverElement | null) {
  if (!el) return;
  el.hidden = false;
  if (typeof el.showPopover === 'function') {
    try {
      if (!el.matches(':popover-open')) el.showPopover();
    } catch {
      // Graceful fallback to fixed positioning z-index.
    }
  }
}

function hideTopLayer(el: PopoverElement | null) {
  if (!el) return;
  if (typeof el.hidePopover === 'function') {
    try {
      if (el.matches(':popover-open')) el.hidePopover();
    } catch {
      // Ignore if already closed or unsupported.
    }
  }
  el.hidden = true;
}

function isEditableFocused(): boolean {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) return false;
  const tag = active.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || active.isContentEditable;
}

function focusTriggerButton(ctx: TourContextId) {
  const triggerId = ctx === 'free-create' ? 'free-create-tour-trigger' : 'studio-tour-trigger';
  const btn = document.getElementById(triggerId) ?? document.getElementById('studio-tour-trigger');
  btn?.focus({ preventScroll: true });
}

interface OnboardingTourProps {
  route: AppRoute;
  blocked: boolean;
}

/**
 * Top-layer spotlight + tethered step card guided tour.
 * Auto-continues once per page/workspace and replays anytime from the lightbulb trigger.
 */
export function OnboardingTour({ route, blocked }: OnboardingTourProps) {
  const freeCreateOpen = useFreeCreateStore((s) => s.isOpen);
  const active = useTourStore((s) => s.active);
  const context = useTourStore((s) => s.context);
  const stepIndex = useTourStore((s) => s.stepIndex);
  const startedManually = useTourStore((s) => s.startedManually);
  const autoEnabled = useTourStore((s) => s.autoEnabled);
  const start = useTourStore((s) => s.start);
  const close = useTourStore((s) => s.close);
  const next = useTourStore((s) => s.next);
  const prev = useTourStore((s) => s.prev);
  const markAutoTried = useTourStore((s) => s.markAutoTried);
  const canAutoStart = useTourStore((s) => s.canAutoStart);
  const showToast = useToast((s) => s.show);

  const effectiveContext = resolveTourContext(route, freeCreateOpen && !blocked);
  const steps = useMemo(() => buildTourSteps(context), [context]);
  const currentStep = steps[Math.min(stepIndex, Math.max(0, steps.length - 1))];
  const meta = TOUR_META[context] ?? TOUR_META.home;

  const overlayRef = useRef<HTMLDivElement>(null);
  const spotRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDialogElement>(null);
  const nextButtonRef = useRef<HTMLButtonElement>(null);
  const rafRef = useRef(0);

  const closeAndReturnFocus = useCallback((markSeen = true) => {
    const ctx = useTourStore.getState().context;
    close({ markSeen });
    focusTriggerButton(ctx);
  }, [close]);

  const handleNext = useCallback(() => {
    const ctx = useTourStore.getState().context;
    const outcome = next();
    if (outcome === 'finished') {
      focusTriggerButton(ctx);
      showToast('✓ 引导已完成！以后随时点击右上角灯泡可重看。');
    }
  }, [next, showToast]);

  // Dismiss active tour immediately when a modal, lightbox, inpaint or fullscreen viewer opens.
  useEffect(() => {
    if (blocked && useTourStore.getState().active) {
      close({ markSeen: true });
    }
  }, [blocked, close]);

  // Dismiss previous context's tour when switching routes or opening/closing FreeCreate.
  useEffect(() => {
    const state = useTourStore.getState();
    if (state.active && state.context !== effectiveContext) {
      close({ markSeen: true });
    }
  }, [effectiveContext, close]);

  // Auto-start once per page/workspace after lazy panels finish rendering.
  useEffect(() => {
    if (blocked || !autoEnabled) return;
    if (!canAutoStart(effectiveContext)) return;

    let cancelled = false;
    let pollId = 0;
    const firstStep = buildTourSteps(effectiveContext)[0];
    const deadline = Date.now() + 2400;

    const tryLaunch = () => {
      if (cancelled) return;
      if (!useTourStore.getState().canAutoStart(effectiveContext)) return;
      // Wait for lazy-loaded Suspense content so step 1 spotlights the real UI element.
      const hasLoadingPlaceholder = Boolean(document.querySelector('.studio-loading'));
      const targetReady = firstStep ? Boolean(resolveVisibleTarget(firstStep.selectors)) : true;
      if ((!targetReady || hasLoadingPlaceholder) && Date.now() < deadline) {
        pollId = window.setTimeout(tryLaunch, 120);
        return;
      }
      markAutoTried(effectiveContext);
      start(effectiveContext, { manual: false });
    };

    const startTimer = window.setTimeout(tryLaunch, 260);
    return () => {
      cancelled = true;
      window.clearTimeout(startTimer);
      window.clearTimeout(pollId);
    };
  }, [effectiveContext, blocked, autoEnabled, canAutoStart, markAutoTried, start]);

  const positionElements = useCallback((shouldScroll: boolean) => {
    const overlay = overlayRef.current;
    const spot = spotRef.current;
    const card = cardRef.current;
    if (!overlay || !spot || !card || !currentStep) return;

    const target = resolveVisibleTarget(currentStep.selectors);
    if (shouldScroll && target) {
      const insideHeader = Boolean(target.closest('.studio-header'));
      const insideFreeCreate = Boolean(target.closest('#free-create-window'));
      const rect = target.getBoundingClientRect();
      const headerHeight = document.querySelector('.studio-header')?.getBoundingClientRect().height ?? 88;
      const vh = window.innerHeight || 800;

      if (insideFreeCreate) {
        if (rect.top < 16 || rect.bottom > vh - 16) {
          target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }
      } else if (!insideHeader && (rect.top < headerHeight + 12 || rect.bottom > vh - 24)) {
        target.scrollIntoView({ block: 'center', inline: 'nearest' });
      }
    }

    // Open overlay first and card second so the card always sits on top in the Top Layer.
    showTopLayer(overlay);
    showTopLayer(card);

    const vw = document.documentElement.clientWidth || window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const cardRect = card.getBoundingClientRect();
    const targetRect = target ? target.getBoundingClientRect() : null;

    const placement = computeTourGeometry(
      { width: vw, height: vh },
      targetRect,
      { width: cardRect.width || 372, height: cardRect.height || 220 },
    );

    if (!placement.spot) {
      overlay.classList.add('no-spot');
      spot.hidden = true;
    } else {
      overlay.classList.remove('no-spot');
      spot.hidden = false;
      spot.style.left = `${placement.spot.left}px`;
      spot.style.top = `${placement.spot.top}px`;
      spot.style.width = `${placement.spot.width}px`;
      spot.style.height = `${placement.spot.height}px`;
    }

    card.style.left = `${placement.card.left}px`;
    card.style.top = `${placement.card.top}px`;
  }, [currentStep]);

  // Synchronize top-layer visibility, spotlight coordinates, observers, and focus.
  useLayoutEffect(() => {
    const overlay = overlayRef.current;
    const card = cardRef.current;
    if (!active || !currentStep) {
      hideTopLayer(card);
      hideTopLayer(overlay);
      return;
    }

    positionElements(true);

    const scheduleReposition = () => {
      if (rafRef.current) return;
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = 0;
        positionElements(false);
      });
    };

    // Follow-up frame handles scroll/font/image settling after initial placement.
    const settleFrame = window.requestAnimationFrame(() => positionElements(false));

    if (startedManually) {
      nextButtonRef.current?.focus({ preventScroll: true });
    } else if (document.activeElement instanceof HTMLElement && card?.contains(document.activeElement)) {
      document.activeElement.blur();
    }

    window.addEventListener('resize', scheduleReposition);
    window.addEventListener('scroll', scheduleReposition, true);

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(scheduleReposition);
      const target = resolveVisibleTarget(currentStep.selectors);
      if (target) resizeObserver.observe(target);
      if (card) resizeObserver.observe(card);
    }

    return () => {
      window.cancelAnimationFrame(settleFrame);
      if (rafRef.current) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
      window.removeEventListener('resize', scheduleReposition);
      window.removeEventListener('scroll', scheduleReposition, true);
      resizeObserver?.disconnect();
    };
  }, [active, context, stepIndex, startedManually, currentStep, positionElements]);

  // Keyboard navigation: Esc closes, Left/Right moves between steps.
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeAndReturnFocus(true);
        return;
      }
      if (isEditableFocused()) return;
      if (event.key === 'ArrowRight') {
        event.preventDefault();
        handleNext();
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        prev();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [active, closeAndReturnFocus, handleNext, prev]);

  const isFirst = stepIndex === 0;
  const isLast = stepIndex >= steps.length - 1;
  const manualPopoverAttr = { popover: 'manual' } as Record<string, string>;

  return (
    <>
      <div
        id="studio-tour-overlay"
        ref={overlayRef}
        className="tour-overlay"
        hidden={!active}
        aria-hidden="true"
        {...manualPopoverAttr}
      >
        <div id="studio-tour-spot" ref={spotRef} className="tour-spot" />
      </div>

      <dialog
        id="studio-tour-card"
        ref={cardRef}
        className="tour-card"
        hidden={!active}
        aria-labelledby="studio-tour-title"
        aria-describedby="studio-tour-body"
        {...manualPopoverAttr}
      >
        <div className="tour-head">
          <span id="studio-tour-step-tag" className="tour-step-tag">
            {meta.label} · {Math.min(stepIndex + 1, steps.length)} / {steps.length}
          </span>
          <button
            type="button"
            id="studio-tour-close"
            className="tour-close"
            aria-label="关闭新手引导"
            title="关闭 (Esc)"
            onClick={() => closeAndReturnFocus(true)}
          >
            ×
          </button>
        </div>
        <h2 id="studio-tour-title" className="tour-title">
          {currentStep?.title ?? ''}
        </h2>
        <p id="studio-tour-body" className="tour-body">
          {currentStep?.body ?? ''}
        </p>
        <div id="studio-tour-dots" className="tour-dots" aria-hidden="true">
          {steps.map((step, index) => (
            <span
              key={step.id}
              className={`tour-dot${index === stepIndex ? ' active' : ''}`}
            />
          ))}
        </div>
        <div className="tour-foot">
          {!isLast && (
            <button
              type="button"
              id="studio-tour-skip"
              className="tour-skip"
              onClick={() => closeAndReturnFocus(true)}
            >
              跳过引导
            </button>
          )}
          <div className="tour-nav">
            {!isFirst && (
              <button
                type="button"
                id="studio-tour-prev"
                className="tour-btn-prev"
                onClick={prev}
              >
                上一步
              </button>
            )}
            <button
              ref={nextButtonRef}
              type="button"
              id="studio-tour-next"
              className="tour-btn-next"
              onClick={handleNext}
            >
              {isLast ? '完成引导' : '下一步'}
            </button>
          </div>
        </div>
      </dialog>
    </>
  );
}
