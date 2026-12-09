import { useRef } from 'react';
import { useNearViewport } from '@/features/media/useNearViewport';
import { downloadFile } from '@/lib/files';
import { HtmlBody } from '@/features/media/HtmlBody';
import { VIEW_HEIGHT_MIN } from '@/features/media/html-sandbox';
import { useDocViewer } from '@/features/media/DocViewer';
import { useMediaViewer } from '@/features/media/MediaViewer';
import { docKindOfAttachment } from '@/features/media/doc-kind';
import { mediaKindOf } from '@/features/media/media-kind';
import { useWorkspaceObjectUrl } from '@/features/media/useWorkspaceObjectUrl';
import { attachmentMediaGroup, groupMember } from '@/features/media/attachment-media-group';
import type { MediaItem } from '@/features/media/preview-item';
import { VideoThumb } from '@/features/media/VideoThumb';
import type { AttachmentMeta as Attachment } from '@/features/attachments/types';
import { useVocabOptional } from '@/i18n';
import { MC } from '@/mobile/ui/kit';
import type { PendingAttachmentVM } from './m-chat-vm';

const STRIPES = 'repeating-linear-gradient(45deg,var(--proto-line) 0 6px,var(--proto-rail) 6px 12px)';

/** A view in the chat. In the phone WebView its frame shares the app's main thread, so it loads
 *  only as it nears the screen, and a heavy one waits for a tap (see `view-weight.ts`). */
function ViewTile({ attachment }: { attachment: Attachment }): JSX.Element {
  const { openDoc } = useDocViewer();
  const vocab = useVocabOptional();
  const hostRef = useRef<HTMLDivElement>(null);
  const near = useNearViewport(hostRef);
  const item = { kind: 'html' as const, name: attachment.name, path: attachment.path, mimeType: attachment.mimeType, viewWidth: attachment.viewWidth };
  return (
    <div ref={hostRef} style={{ width: '100%', border: `1px solid ${MC.hairline}`, background: 'var(--proto-card)', borderRadius: 'var(--r-card)', overflow: 'hidden', boxSizing: 'border-box' }}>
      <div role="button" onClick={() => openDoc(item)} style={{ display: 'flex', alignItems: 'center', gap: 7, padding: '7px 10px', borderBottom: `1px solid ${MC.hairline}`, background: 'var(--material-control-bg)', cursor: 'pointer' }}>
        <span style={{ fontSize: 11.5, fontWeight: 600, color: MC.muted, background: 'var(--proto-gray)', borderRadius: 6, padding: '1px 6px', flex: 'none' }}>{vocab.wbViewBadge}</span>
        <span style={{ fontSize: 13, color: MC.body, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>{attachment.name}</span>
        <span style={{ fontSize: 13, color: MC.muted, flex: 'none' }}>↗</span>
      </div>
      {near ? <HtmlBody item={item} mode="inline" holdHeavy /> : <div style={{ height: VIEW_HEIGHT_MIN }} />}
    </div>
  );
}

function MediaTileBody({ attachment, url, kind }: {
  attachment: Attachment;
  url: string | null;
  kind: 'image' | 'video';
}): JSX.Element {
  return (
    <>
      {url && kind === 'image' && <img src={url} alt={attachment.name} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }} />}
      {url && kind === 'video' && <VideoThumb src={url} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }} />}
      {kind === 'video' && <span style={{ position: 'absolute', left: '50%', top: '50%', transform: 'translate(-50%,-50%)', width: 26, height: 26, borderRadius: '50%', background: 'var(--media-control-bg-dark)', color: 'var(--ink-solid-fg)', fontSize: 9, display: 'flex', alignItems: 'center', justifyContent: 'center', paddingLeft: 2, boxSizing: 'border-box' }}>▶</span>}
      <span style={{ position: 'absolute', left: 7, bottom: 6, maxWidth: (attachment.type === 'video' ? 104 : 74) - 14, fontSize: 11, color: MC.muted, background: 'var(--media-label-bg)', padding: '1px 5px', borderRadius: 4, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', boxSizing: 'border-box' }}>{attachment.name}</span>
    </>
  );
}

function MediaTile({ attachment, kind, group }: {
  attachment: Attachment;
  kind: 'image' | 'video';
  group: readonly MediaItem[];
}): JSX.Element {
  const { openMedia } = useMediaViewer();
  const hostRef = useRef<HTMLDivElement>(null);
  const near = useNearViewport(hostRef);
  const url = useWorkspaceObjectUrl(near ? attachment.path : null);
  const width = attachment.type === 'video' ? 104 : 74;
  return (
    <div ref={hostRef} role="button" onClick={() => openMedia(groupMember(group, attachment), group)} style={{ width, height: 74, borderRadius: 'var(--r-card)', background: url ? 'var(--media-stage-bg)' : STRIPES, position: 'relative', overflow: 'hidden', flex: 'none', cursor: 'pointer' }}>
      <MediaTileBody attachment={attachment} url={url} kind={kind} />
    </div>
  );
}

function FileTile({ attachment }: { attachment: Attachment }): JSX.Element {
  const { openDoc } = useDocViewer();
  const docKind = docKindOfAttachment(attachment);
  const onTap = docKind
    ? () => openDoc({ kind: docKind, name: attachment.name, path: attachment.path, mimeType: attachment.mimeType })
    : () => void downloadFile(attachment.path, attachment.name);
  return (
    <div role="button" onClick={onTap} style={{ display: 'flex', alignItems: 'center', gap: 6, background: 'var(--material-control-bg)', boxShadow: 'var(--material-control-shadow)', border: `1px solid ${MC.hairline}`, borderRadius: 'var(--r-chip)', padding: '6px 10px', minHeight: 44, boxSizing: 'border-box', minWidth: 0, maxWidth: '100%', cursor: 'pointer' }}>
      <svg width="11" height="11" viewBox="0 0 14 14" fill="none" stroke={MC.muted} strokeWidth="1.5"><path d="M3 1.5h5.5L11.5 4v8.5h-8.5z" /><path d="M8.5 1.5V4H11" /></svg>
      <span style={{ fontSize: 13, color: MC.body, minWidth: 0, overflowWrap: 'anywhere' }}>{attachment.name}</span>
    </div>
  );
}

function AttachmentTile({ attachment, group }: { attachment: Attachment; group: readonly MediaItem[] }): JSX.Element {
  const kind = mediaKindOf(attachment.type);
  if (kind) return <MediaTile attachment={attachment} kind={kind} group={group} />;
  return <FileTile attachment={attachment} />;
}

export function AttachmentGroup({ attachments, side = 'right' }: {
  attachments: Attachment[];
  side?: 'left' | 'right';
}): JSX.Element {
  const edge = side === 'left' ? 'flex-start' : 'flex-end';
  const views = attachments.filter((attachment) => attachment.type === 'view');
  const tiles = attachments.filter((attachment) => attachment.type !== 'view');
  const group = attachmentMediaGroup(tiles);
  return (
    <div style={{ alignSelf: views.length > 0 ? 'stretch' : edge, display: 'flex', flexDirection: 'column', gap: 6, alignItems: views.length > 0 ? 'stretch' : edge }}>
      {views.map((attachment, index) => <ViewTile key={`view-${index}`} attachment={attachment} />)}
      {tiles.length > 0 && <div style={{ alignSelf: edge, display: 'flex', gap: 6, flexWrap: 'wrap', justifyContent: edge, maxWidth: '100%', minWidth: 0 }}>
        {tiles.map((attachment, index) => <AttachmentTile key={index} attachment={attachment} group={group} />)}
      </div>}
    </div>
  );
}

function ComposerPreview({ attachment }: { attachment: PendingAttachmentVM }): JSX.Element | null {
  const { openMedia } = useMediaViewer();
  const kind = attachment.type ? mediaKindOf(attachment.type) : null;
  if (!attachment.previewUrl || !kind) return null;
  return (
    <span role="button" onClick={() => openMedia({ kind, name: attachment.name, url: attachment.previewUrl! })} style={{ position: 'relative', width: 26, height: 26, borderRadius: 6, overflow: 'hidden', background: 'var(--media-stage-bg)', flex: 'none', cursor: 'pointer' }}>
      {kind === 'image'
        ? <img src={attachment.previewUrl} alt={attachment.name} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
        : <VideoThumb src={attachment.previewUrl} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />}
      {kind === 'video' && <span style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--ink-solid-fg)', fontSize: 8, textShadow: 'var(--media-glyph-shadow)' }}>▶</span>}
    </span>
  );
}

function UploadStatus({ attachment, onRetry }: {
  attachment: PendingAttachmentVM;
  onRetry: () => void;
}): JSX.Element | null {
  const vocab = useVocabOptional();
  if (attachment.status === 'queued') return <span style={{ fontSize: 12, color: MC.muted }}>{vocab.cmQueued}</span>;
  if (attachment.status === 'uploading') {
    return <><div style={{ width: 34, height: 4, borderRadius: 'var(--r-pill)', background: 'var(--proto-line-2)', overflow: 'hidden' }}><div style={{ width: `${attachment.progress}%`, height: '100%', background: MC.run }} /></div><span style={{ fontSize: 12, color: MC.muted, fontVariantNumeric: 'tabular-nums' }}>{attachment.progress}%</span></>;
  }
  if (attachment.status === 'done') return <span style={{ fontSize: 11, color: MC.done, fontWeight: 700 }}>✓</span>;
  if (attachment.status === 'error') return <span role="button" onClick={onRetry} style={{ fontSize: 12, fontWeight: 600, color: MC.fail, cursor: 'pointer' }}>{vocab.cmRetry}</span>;
  return null;
}

function ComposerChip({ attachment, onRetry, onRemove }: {
  attachment: PendingAttachmentVM;
  onRetry: () => void;
  onRemove: () => void;
}): JSX.Element {
  const uploading = attachment.status === 'uploading';
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: uploading ? 7 : 6, background: 'var(--material-control-bg)', boxShadow: 'var(--material-control-shadow)', border: `1px solid ${MC.hairline}`, borderRadius: 'var(--r-chip)', padding: '5px 9px', flex: 'none', maxWidth: '100%', boxSizing: 'border-box' }}>
      <ComposerPreview attachment={attachment} />
      <span style={{ fontSize: 12.5, color: MC.body, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{attachment.name}</span>
      <UploadStatus attachment={attachment} onRetry={onRetry} />
      <span onClick={onRemove} style={{ color: MC.muted, fontSize: 11, cursor: 'pointer' }}>✕</span>
    </div>
  );
}

export function ComposerAttachmentStrip({ attachments, onRetry, onRemove }: {
  attachments: PendingAttachmentVM[];
  onRetry: (id: string) => void;
  onRemove: (id: string) => void;
}): JSX.Element | null {
  if (attachments.length === 0) return null;
  return (
    <div style={{ display: 'flex', gap: 6, padding: '0 2px 7px', overflowX: 'auto' }}>
      {attachments.map((attachment) => <ComposerChip key={attachment.id} attachment={attachment} onRetry={() => onRetry(attachment.id)} onRemove={() => onRemove(attachment.id)} />)}
    </div>
  );
}
