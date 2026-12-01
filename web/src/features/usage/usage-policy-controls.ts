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

function isSystemDefault(policy: UsageWindowPolicyView): boolean {
  return policy.enabled && policy.thresholdPercent === policy.defaultThresholdPercent && !policy.usesLegacyFallback;
}

export interface UsagePolicyEditor {
  threshold: string;
  setThreshold: (value: string) => void;
  stop: string;
  setStop: (value: string) => void;
  /** Controls not ready or a save in flight. */
  disabled: boolean;
  /** The stop applies only while the throttle is on. */
  stopDisabled: boolean;
  saveDisabled: boolean;
  /** The row carries its own threshold, so restoring the default changes something. */
  canReset: boolean;
  save: () => void;
  resetDefault: () => void;
  toggle: () => void;
}

/** One row's throttle editor: both thresholds share one draft and one Save. */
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

  const disabled = controlsDisabled || pending;
  const stopDisabled = disabled || !policy.enabled;
  const parsedThreshold = parseThresholdDraft(threshold);
  const parsedStop = parseStopDraft(stop);
  const thresholdChanged = parsedThreshold !== null && parsedThreshold !== policy.thresholdPercent;
  const stopChanged = policy.stoppable && !stopDisabled && parsedStop.valid && parsedStop.percent !== policy.stopPercent;
  const valid = parsedThreshold !== null && (!policy.stoppable || stopDisabled || parsedStop.valid);
  const saveDisabled = disabled || !valid || !(thresholdChanged || stopChanged);

  const save = () => {
    if (saveDisabled) return;
    onSave(policy.target, {
      enabled: policy.enabled,
      // Saving only the stop keeps a default threshold unpinned.
      thresholdPercent: thresholdChanged ? parsedThreshold : policy.source === 'default' ? null : policy.thresholdPercent,
      ...(stopChanged ? { stopPercent: parsedStop.percent } : {}),
    });
  };

  return {
    threshold, setThreshold, stop, setStop, disabled, stopDisabled, saveDisabled,
    canReset: !isSystemDefault(policy),
    save,
    resetDefault: () => { if (!disabled) onSave(policy.target, { enabled: true, thresholdPercent: null }); },
    toggle: () => { if (!disabled) onSave(policy.target, { enabled: !policy.enabled, thresholdPercent: policy.thresholdPercent }); },
  };
}
