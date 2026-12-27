import { tourButtonLabel, type TourContextId } from '../lib/onboardingTour';
import { useTourStore } from '../store/useTourStore';

interface TourTriggerButtonProps {
  id: string;
  context: TourContextId;
  compact?: boolean;
  className?: string;
}

/** Lightbulb button that launches, replays, or dismisses the current view's guided tour. */
export function TourTriggerButton({ id, context, compact = false, className = '' }: TourTriggerButtonProps) {
  const active = useTourStore((s) => s.active && s.context === context);
  const toggle = useTourStore((s) => s.toggle);
  const label = tourButtonLabel(context);

  return (
    <button
      id={id}
      type="button"
      className={`tour-trigger${compact ? ' tour-trigger--compact' : ''}${active ? ' is-active' : ''}${className ? ` ${className}` : ''}`}
      aria-label={label}
      aria-expanded={active}
      aria-controls="studio-tour-card"
      title={label}
      onClick={() => toggle(context)}
    >
      <svg
        viewBox="0 0 24 24"
        width={compact ? 16 : 18}
        height={compact ? 16 : 18}
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M9 18h6" />
        <path d="M10 22h4" />
        <path d="M12 2a7 7 0 0 0-4 12.74V16a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1v-1.26A7 7 0 0 0 12 2z" />
      </svg>
    </button>
  );
}
