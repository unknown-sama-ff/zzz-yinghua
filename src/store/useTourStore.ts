import { create } from 'zustand';
import {
  buildTourSteps,
  markTourSeen,
  readTourAutoEnabled,
  readTourSeen,
  resetAllTourSeen,
  writeTourAutoEnabled,
  type TourContextId,
} from '../lib/onboardingTour';

interface TourState {
  active: boolean;
  context: TourContextId;
  stepIndex: number;
  startedManually: boolean;
  autoEnabled: boolean;
  autoTried: Partial<Record<TourContextId, true>>;
  start: (context: TourContextId, options?: { manual?: boolean }) => void;
  toggle: (context: TourContextId) => void;
  close: (options?: { markSeen?: boolean }) => void;
  next: () => 'advanced' | 'finished' | 'noop';
  prev: () => void;
  goTo: (index: number) => void;
  markAutoTried: (context: TourContextId) => void;
  canAutoStart: (context: TourContextId) => boolean;
  setAutoEnabled: (enabled: boolean) => void;
  resetAll: () => void;
}

export const useTourStore = create<TourState>((set, get) => ({
  active: false,
  context: 'home',
  stepIndex: 0,
  startedManually: false,
  autoEnabled: readTourAutoEnabled(),
  autoTried: {},

  start: (context, options) => {
    const steps = buildTourSteps(context);
    if (!steps.length) return;
    set({
      active: true,
      context,
      stepIndex: 0,
      startedManually: options?.manual ?? true,
    });
  },

  toggle: (context) => {
    const state = get();
    if (state.active && state.context === context) {
      state.close({ markSeen: true });
      return;
    }
    state.start(context, { manual: true });
  },

  close: (options) => {
    const state = get();
    if (!state.active) return;
    if (options?.markSeen !== false) {
      markTourSeen(state.context);
    }
    set({ active: false });
  },

  next: () => {
    const state = get();
    if (!state.active) return 'noop';
    const total = buildTourSteps(state.context).length;
    if (state.stepIndex + 1 < total) {
      set({ stepIndex: state.stepIndex + 1, startedManually: true });
      return 'advanced';
    }
    markTourSeen(state.context);
    set({ active: false });
    return 'finished';
  },

  prev: () => {
    const state = get();
    if (!state.active || state.stepIndex <= 0) return;
    set({ stepIndex: state.stepIndex - 1, startedManually: true });
  },

  goTo: (index) => {
    const state = get();
    if (!state.active) return;
    const total = buildTourSteps(state.context).length;
    if (index < 0 || index >= total) return;
    set({ stepIndex: index, startedManually: true });
  },

  markAutoTried: (context) => {
    set((state) => (state.autoTried[context] ? state : { autoTried: { ...state.autoTried, [context]: true } }));
  },

  canAutoStart: (context) => {
    const state = get();
    if (!state.autoEnabled || state.active || state.autoTried[context]) return false;
    return !readTourSeen(context);
  },

  setAutoEnabled: (enabled) => {
    writeTourAutoEnabled(enabled);
    set({ autoEnabled: enabled });
  },

  resetAll: () => {
    resetAllTourSeen();
    writeTourAutoEnabled(true);
    set({ autoTried: {}, autoEnabled: true });
  },
}));
