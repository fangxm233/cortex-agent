import { useId, type KeyboardEvent } from 'react';
import { fmt, useVocab } from '@/i18n';
import { ENDPOINT_ERROR_VOCAB_KEYS } from './endpoint-vm';
import type { EndpointForm } from './useProviderEndpoint';

// `border-solid` is needed: the global base rule strips input borders.
export const ENDPOINT_INPUT_CLASS =
  'box-border min-h-9 w-full min-w-0 rounded-[var(--r-control)] border border-solid border-proto-line-3 ' +
  '[background:var(--material-control-bg)] px-1.5g py-1g text-ui text-state-ink placeholder:text-proto-muted-3';

/** The endpoint a provider's traffic goes to, with PI's own URL one press away. */
export function ProviderEndpointField({ form, onEnter, disabled, keyNote = true }: {
  form: EndpointForm;
  /** Beside a key prompt: say when the stored endpoint's own key wins over the one being entered. */
  keyNote?: boolean;
  /** Enter in the field; IME composition never triggers it. */
  onEnter?: () => void;
  disabled?: boolean;
}) {
  const L = useVocab();
  const hintId = useId();
  const endpoint = form.endpoint;
  if (!endpoint) return null;
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229 || !onEnter) return;
    event.preventDefault();
    onEnter();
  };
  const vars = { provider: form.providerLabel };
  const hint = form.error
    ? L[ENDPOINT_ERROR_VOCAB_KEYS[form.error]]
    : fmt(form.canReset || endpoint.defaultBaseUrl === null ? L.endpointHintChanged : L.endpointHintDefault, vars);
  return (
    <div data-endpoint-field className="min-w-0 space-y-1g">
      <label className="block min-w-0 space-y-1g">
        <span className="flex min-w-0 items-baseline justify-between gap-1g">
          <span className="font-medium text-state-ink">{L.endpointLabel}</span>
          {form.canReset ? (
            <button type="button" data-action="endpoint-reset" disabled={disabled}
              onClick={form.reset}
              className="flex-none text-[12px] text-state-run hover:underline disabled:opacity-50">
              {L.endpointReset}
            </button>
          ) : null}
        </span>
        <input data-endpoint-input type="url" inputMode="url" autoComplete="off" spellCheck={false}
          aria-describedby={hintId} aria-invalid={form.error ? true : undefined} disabled={disabled}
          placeholder={endpoint.defaultBaseUrl ?? undefined} value={form.value}
          onChange={event => form.setValue(event.target.value)} onKeyDown={onKeyDown}
          className={ENDPOINT_INPUT_CLASS} />
      </label>
      <p id={hintId} data-endpoint-hint={form.error ? 'error' : 'info'}
        className={`break-words text-[12px] ${form.error ? 'text-state-fail' : 'text-proto-muted'}`}>
        {hint}
      </p>
      {keyNote && endpoint.overrideKeyed ? (
        <p data-endpoint-keyed className="break-words text-[12px] text-proto-muted">{L.endpointKeyed}</p>
      ) : null}
      {form.saveError ? (
        <p data-endpoint-error role="alert" className="break-words text-[12px] text-state-fail">{form.saveError}</p>
      ) : null}
    </div>
  );
}
