import '@/design/content-surfaces.css';
import { Button, Modal, useToast } from '@/design';
import { fmt, useVocab } from '@/i18n';
import { useMobileLayout } from '@/lib/use-mobile-layout';
import { MobileLoginSheet } from './LoginFlowModal';
import { ProviderEndpointField } from './ProviderEndpointField';
import { useEndpointForm } from './useProviderEndpoint';

export interface EndpointDialogProps {
  open: boolean;
  /** The PI provider whose endpoint is edited; its accounts all share it. */
  provider: string | null;
  onClose: () => void;
}

// The scrolling body clips overflow; this 4px gutter fits the focus ring around the full-width field.
const BODY_RING_GUTTER = { margin: -4, padding: 4 };

/** Change where a signed-in PI provider sends its traffic, without signing in again. */
export function EndpointDialog({ open, provider, onClose }: EndpointDialogProps) {
  const L = useVocab();
  const isMobile = useMobileLayout();
  const { toast } = useToast();
  const form = useEndpointForm(provider, open);
  const editable = !!form.endpoint?.editable;
  const canSave = editable && form.dirty && form.valid && !form.saving;
  const save = () => {
    if (!canSave) return;
    void form.save().then(saved => {
      if (!saved) return;
      toast({ title: L.endpointSaved, tone: 'done' });
      onClose();
    });
  };
  const titleText = fmt(L.endpointTitle, { provider: form.providerLabel });
  const body = !form.endpoint
    ? <p role="status" className="text-proto-muted">{L.accountsLoading}</p>
    : editable
      ? <ProviderEndpointField form={form} onEnter={save} disabled={form.saving} keyNote={false} />
      : <p data-endpoint-not-editable className="break-words text-proto-muted">{L.endpointNotEditable}</p>;
  const footer = <>
    <Button data-action="endpoint-cancel" onClick={onClose}>{L.cancel}</Button>
    {editable ? (
      <Button data-action="endpoint-save" variant="primary" disabled={!canSave} onClick={save}>{L.connSave}</Button>
    ) : null}
  </>;
  if (isMobile) {
    return open ? <MobileLoginSheet title={<span className="font-semibold text-state-ink">{titleText}</span>}
      titleText={titleText} body={<div data-endpoint-dialog>{body}</div>} footer={footer}
      inProgress={form.saving} onClose={onClose} closeLabel={L.authLoginClose} /> : <></>;
  }
  return (
    <Modal contentClassName="content-surface" layer="nested" open={open}
      onOpenChange={next => { if (!next) onClose(); }}
      contentDataAttributes={{ 'data-endpoint-dialog': true }}
      title={titleText} footer={footer} bodyStyle={BODY_RING_GUTTER}>
      {body}
    </Modal>
  );
}
