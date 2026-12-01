import { useEffect, useState } from 'react';
import type { UsagePolicyDraft } from './useUsage';
import type { UsagePolicyTarget, UsageWindowPolicyView } from './usage-vm';

export function formatThresholdDraft(value: number | null): string {
  return value === null ? '' : `${value}`;
}

export function parseThresholdDraft(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 1 || parsed > 100) return null;
  return Math.round(parsed * 100) / 100;
}

/** An empty stop field means no stop threshold; anything else must be a valid percent. */
function parseStopDraft(value: string): { valid: boolean; percent: number | null } {
  if (!value.trim()) return { valid: true, percent: null };
  const percent = parseThresholdDraft(value);
  return { valid: percent !== null, percent };
}

export interface UsagePolicyEditor {
  threshold: string;
  setThreshold: (value: string) => void;
  stop: string;
  setStop: (value: string) => void;
  /** Controls not ready. Inputs stay editable while a save is in flight, so moving between them keeps focus. */
  inputsDisabled: boolean;
  /** The stop applies only while the throttle is on. */
  stopDisabled: boolean;
  toggleDisabled: boolean;
  /** Called when an input loses focus: saves what changed, and puts an invalid field back to the saved value. */
  commit: () => void;
  toggle: () => void;
}

/** One row's throttle editor: both thresholds share one draft and save themselves on commit. */
export function usePolicyEditor(
  policy: UsageWindowPolicyView,
  controlsDisabled: boolean,
  pending: boolean,
  onSave: (target: UsagePolicyTarget, draft: UsagePolicyDraft) => void,
): UsagePolicyEditor {
  const [threshold, setThreshold] = useState(formatThresholdDraft(policy.thresholdPercent));
  const [stop, setStop] = useState(formatThresholdDraft(policy.stopPercent));
  useEffect(() => { setThreshold(formatThresholdDraft(policy.thresholdPercent)); }, [policy.thresholdPercent]);
  useEffect(() => { setStop(formatThresholdDraft(policy.stopPercent)); }, [policy.stopPercent]);

  const stopDisabled = controlsDisabled || !policy.enabled;

  const commit = () => {
    const parsedThreshold = parseThresholdDraft(threshold);
    const parsedStop = parseStopDraft(stop);
    // The draft, not the stored value, carries the other field, so a save still in flight is not undone.
    const thresholdChanged = parsedThreshold !== null && parsedThreshold !== policy.thresholdPercent;
    const stopChanged = policy.stoppable && !stopDisabled && parsedStop.valid && parsedStop.percent !== policy.stopPercent;
    if (!thresholdChanged) setThreshold(formatThresholdDraft(policy.thresholdPercent));
    if (!stopChanged) setStop(formatThresholdDraft(policy.stopPercent));
    if (controlsDisabled || !(thresholdChanged || stopChanged)) return;
    onSave(policy.target, {
      enabled: policy.enabled,
      // Saving only the stop keeps a default threshold unpinned.
      thresholdPercent: thresholdChanged ? parsedThreshold : policy.source === 'default' ? null : policy.thresholdPercent,
      ...(stopChanged ? { stopPercent: parsedStop.percent } : {}),
    });
  };

  return {
    threshold, setThreshold, stop, setStop, stopDisabled, commit,
    inputsDisabled: controlsDisabled,
    toggleDisabled: controlsDisabled || pending,
    toggle: () => {
      if (controlsDisabled || pending) return;
      onSave(policy.target, { enabled: !policy.enabled, thresholdPercent: parseThresholdDraft(threshold) ?? policy.thresholdPercent });
    },
  };
}
