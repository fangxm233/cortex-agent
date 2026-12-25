import { MENU_FOCUS, MENU_SURFACE, useDismissMenu } from '@/design/MenuChrome';
import {
  memo, useRef, useState, useCallback, useEffect, useLayoutEffect, useMemo,
  type ReactNode, type RefObject,
} from 'react';
import { useLang, useVocab } from '@/i18n';
import type { SlashSuggestion } from '@/features/session/composer/composer-slash';
import { useSelectedSession } from '@/features/session/state/SelectedSessionProvider';
import {
  DRAFT_SENTINEL, resolveTransitionAllowedPaths, resolveTransitionClean,
} from '@/features/session/state/selected-session';
import { useComposerPaths } from '@/features/session/composer/useComposerPaths';
import { useComposerSend, type SlashFeedbackKey } from '@/features/session/chat/useComposerSend';
import { runStatusLine } from '@/features/session/chat/run-status-line';
import { useSessionSelection } from '@/features/session/composer/useSessionSelection';
import type { OptimisticUserMessages } from '@/features/session/transcript/useOptimisticUserMessages';
import { ComposerStatusLine } from './ComposerStatusLine';
import { SessionStatsModal } from './SessionStatsModal';
import { sessionStatsView } from '@/features/session/list/session-stats';
import { cacheRequestLabel } from '@/features/session/composer/cache-heat';
import { ComposerSendFailure } from './ComposerSendFailure';
import { ComposerAttachmentChip } from './ComposerAttachmentChip';
import { ComposerQuoteChip } from './ComposerQuoteChip';
import { ActivityStrip } from '@/features/session/rail/ActivityStrip';
import type { SessionWaitpoints } from '@/features/session/live/useSessionWaitpoints';
import { ComposerActionRow, ComposerSlashMenu } from './ComposerActionRow';
import { AgentSelectorView, CleanToggleView, CleanWorkspaceChip, SessionSelectorView } from './SessionSelector';
import type { ContextCompactAction } from '@/features/session/composer/ContextUsageControl';
import type { AllowedPath, EngineSelection, SessionCacheRequest, SessionTotals, TodoSnapshot } from '@cortex-agent/ui-contract';
import { awaitsModel, type TurnClock } from '@/features/session/transcript/transcript-vm';
import { DraftProjectSelector } from './DraftProjectSelector';
import { useFileDropTarget } from './useFileDropTarget';
import { ChatDropOverlay } from './ChatDropOverlay';
import { ComposerPathMenu } from './ComposerPathMenu';
import { ComposerSessionRefChips, ComposerSessionRefMenu } from './ComposerSessionRefMenu';
import { useSessionRefCompletion } from '@/features/session/composer/useSessionRefCompletion';
import { PathBrowserPanel } from './PathBrowserPanel';
import { AllowedPathsChip } from './AllowedPaths';
import { isImeKey } from '@/lib/ime';
import { useMobileLayout } from '@/lib/use-mobile-layout';
import { focusComposerOnOpen } from './composer-focus';

// Composer — a unified card: full-width input on top, one toolbar row below. The toolbar keeps the
// ＋ menu (attach · local slash commands) on the left and the model chip, context
// ring and Send/Stop cluster on the right.
// Three entry points for files: ＋ menu "attach" · paste (clipboard images) · drag & drop.
// Files upload to the server's tmp/attachments/<sessionId>/ and are referenced by path.
// Attachment chips show type badges, filenames, sizes, upload progress, and remove buttons.
// The send button enables when text is non-empty OR uploaded attachments are present.

// Auto-grow cap: ~14 lines at 14px × 1.5 line-height (21px/line), then internal scroll.
const COMPOSER_MAX_HEIGHT = 305;

export interface ComposerProps {
  sessionId: string;
  running: boolean;
  /** Foreground turn ended but a background task is still running (web bg-hold). `running` stays
   *  true; this only re-labels the running line "background" so the user knows the turn's own
   *  reply is done while background work continues. */
  backgroundRunning?: boolean;
  /** Armed waitpoints this session is waiting on (SessionInfo.waitingOn). Shown as an extra status
   *  segment so an idle session that is actually waiting for a machine does not read as plain idle. */
  waitingOn?: number;
  /** Real agent-turn count (snapshot + `session.turn` delta); null when unknown → rendered as —. */
  turns: number | null;
  /** Last run's total cost in USD (SessionInfo.costUsd snapshot); null while running / never-ran → —. */
  cost: number | null;
  /** Current turn's clock; ticks live while `running`, else renders the settled span. */
  turnClock: TurnClock | null;
  /** WHOLE-SESSION totals (SessionInfo.totals). The three fields above describe the current/last
   *  run only; this is the cumulative counterpart rendered as the status line's second segment.
   *  Null on a session that has never finished a run — the segment is then absent entirely. */
  totals?: SessionTotals | null;
  /** Wall-clock lifetime of the session, for the detail modal's "open since" row. */
  sessionSpanMs?: number | null;
  /** The latest request's cache use, for the detail modal's cache row. */
  cacheRequest?: SessionCacheRequest | null;
  isDraft?: boolean;
  currentSelection: EngineSelection | null | undefined;
  /** The agent it runs in, from that same row. Null = it follows the host's default. */
  currentAgent?: string | null;
  /** Clean mode and its workspace, from that same row. */
  currentClean?: boolean;
  workspaceDir?: string | null;
  /** A clean session's allowed folders, from that same row. */
  allowedPaths?: AllowedPath[];
  hasHistory: boolean;
  projectId?: string;
  /** The chat's optimistic sends: a send shows its row before the server answers, and a locally
   *  queued message reads as running before the authoritative session event arrives. */
  optimistic: Pick<OptimisticUserMessages, 'pendingUser' | 'prepare' | 'enqueue' | 'accept' | 'reject'>;
  /** The untouched New Session hides status until its first optimistic message appears. */
  showStatus?: boolean;
  /** Context-usage ring (modal trigger), rendered in the toolbar right cluster beside the model. */
  contextControl?: ReactNode;
  todos?: TodoSnapshot | null;
  /** What this session is waiting on from outside Cortex, and how to cancel one. Supplied by the
   *  host (useSessionWaitpoints) rather than fetched here — see ActivityStrip. */
  waitpoints?: SessionWaitpoints | null;
  compactAction?: ContextCompactAction;
  /** The larger surface that accepts file drops for this composer. */
  dropTargetRef: RefObject<HTMLElement>;
  onOpenSettings?: () => void;
  onOpenUsage?: () => void;
  /** Reply text the user chose to quote (see SelectionQuote); the next send carries it. */
  quote?: string | null;
  onClearQuote?: () => void;
}

function ComposerView({
  sessionId,
  running,
  backgroundRunning = false,
  waitingOn = 0,
  turns,
  cost,
  turnClock,
  totals = null,
  sessionSpanMs: spanMs = null,
  cacheRequest = null,
  isDraft = false,
  currentSelection,
  currentAgent = null,
  currentClean,
  workspaceDir = null,
  allowedPaths,
  hasHistory,
  projectId = 'general',
  optimistic,
  showStatus = true,
  contextControl,
  todos,
  waitpoints,
  compactAction,
  dropTargetRef,
  onOpenSettings = () => {},
  onOpenUsage = () => {},
  quote = null,
  onClearQuote = () => {},
}: ComposerProps): JSX.Element {
  const L = useVocab();
  const lang = useLang();
  const {
    selectCreatedSession, setSelectedSession, draftSelection, setDraftSelection, pendingCreatedSession,
    draftReloadToken,
  } = useSelectedSession();
  const engineSelection = useSessionSelection({
    sessionId, currentSelection, currentAgent, hasHistory, isDraft,
    draftSelection, setDraftSelection, pendingCreatedSession,
  });
  const [sendError, setSendError] = useState<Error | null>(null);
  const [slashErrorKey, setSlashErrorKey] = useState<SlashFeedbackKey>(null);
  const [statsOpen, setStatsOpen] = useState(false);
  const [slashOpen, setSlashOpen] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const [btnHover, setBtnHover] = useState(false);
  const [focused, setFocused] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const composerSend = useComposerSend({
    sessionId, isDraft, projectId, reloadToken: draftReloadToken, optimistic, running, compactAction,
    creation: { selection: draftSelection },
    slash: {
      modelOptions: engineSelection.favoriteOptions,
      backend: engineSelection.effective.backend,
      agentName: engineSelection.agentName,
      onNew: () => setSelectedSession(DRAFT_SENTINEL),
      onModel: engineSelection.pickModel,
      onSettings: onOpenSettings,
      onUsage: onOpenUsage,
    },
    onCreated: selectCreatedSession,
    onSendFailed: setSendError,
    quote: quote ? { text: quote, onSent: onClearQuote } : null,
    onSlashFeedback: setSlashErrorKey,
    onConsumed: () => {
      setSlashOpen(false);
      setSendError(null);
      if (inputRef.current) inputRef.current.style.height = 'auto';
    },
  });
  const { text: composer, setText: setComposer, uploads } = composerSend;
  const cleanSession = !isDraft && resolveTransitionClean(currentClean, pendingCreatedSession, sessionId);
  const paths = useComposerPaths({
    sessionId, isDraft, text: composer, setText: setComposer, inputRef,
    draft: draftSelection, setDraft: setDraftSelection, cleanSession,
    sessionPaths: resolveTransitionAllowedPaths(allowedPaths, pendingCreatedSession, sessionId),
  });
  const pathMenu = paths.completion;
  const refMenu = useSessionRefCompletion({
    text: composer, setText: setComposer, inputRef, sessionId: isDraft ? '' : sessionId, projectId,
    refs: composerSend.refs, onPick: composerSend.addRef,
  });
  const [browsing, setBrowsing] = useState(false);
  const closeBrowser = useCallback(() => setBrowsing(false), []);
  useDismissMenu(browsing, closeBrowser, closeBrowser);
  // Quoting is a step toward replying: the cursor goes where the reply is written.
  useEffect(() => { if (quote) inputRef.current?.focus(); }, [quote]);
  // Opening a conversation (another session, or New conversation) is a step toward replying too —
  // on the desktop only: on a phone or touch screen it would raise the keyboard over the transcript.
  const mobileLayout = useMobileLayout();
  const mobileLayoutRef = useRef(mobileLayout);
  mobileLayoutRef.current = mobileLayout;
  useEffect(() => {
    focusComposerOnOpen(inputRef.current, mobileLayoutRef.current);
  }, [sessionId, draftReloadToken]);
  useEffect(() => { setSlashErrorKey(null); }, [composer, composerSend.identity]);
  const slashSuggestions = slashOpen ? composerSend.slashSuggestions : [];
  // The highlight goes back to the first row whenever the typed text narrows or changes the list.
  const slashListKey = slashSuggestions.map((suggestion) => suggestion.command).join('\n');
  useEffect(() => { setSlashIndex(0); }, [slashListKey]);

  // Auto-grow the textarea up to a cap.
  const autoGrow = (el: HTMLTextAreaElement | null): void => {
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, COMPOSER_MAX_HEIGHT) + 'px';
  };

  // Re-fit the textarea height whenever `composer` changes for any reason — not just
  // on keystroke (onChange). Switching sessions loads the new scope's draft via
  // setComposer(), which does NOT go through onChange, so without this the height stayed
  // frozen at the previous session's size: a multi-line draft looked collapsed to one row
  // until the user typed, and switching to an empty/new session left the box tall. Layout
  // effect runs synchronously after the value commits, before paint, so there is no flicker.
  useLayoutEffect(() => {
    autoGrow(inputRef.current);
  }, [composer]);

  const attachments = uploads.items;
  // Re-fit the textarea whenever the chip row appears/disappears: its vertical padding changes with
  // attachments (2px→11px). Pasting an image mutates `attachments` but not `composer`, so the
  // `[composer]` effect above never re-fires and the box stayed fitted to the old padding — the text
  // was clipped. Keyed on the boolean edge so it runs once per toggle, not on every chip mutation.
  const hasAttachmentsForFit = attachments.length > 0;
  useLayoutEffect(() => {
    autoGrow(inputRef.current);
  }, [hasAttachmentsForFit]);

  const addFiles = uploads.addFiles;
  const { active: dragOver, fileCount: dragFileCount } = useFileDropTarget(dropTargetRef, addFiles);

  const hasAttachments = attachments.length > 0;
  const canSend = composerSend.canSend;
  const hasDraft = composer.trim().length > 0 || hasAttachments || composerSend.refs.length > 0;
  // Stop unmounts under a resting pointer once a draft appears, so its mouseleave never fires.
  useEffect(() => { setBtnHover(false); }, [hasDraft]);
  // The card's hairline firms up one step while focus is inside it, when the draft is sendable, and
  // while the slash palette is anchored to it. Deliberately neutral: the composer holds focus almost
  // all the time, so an accent ring here would be a permanent one, and the ink send button already
  // says "press ⏎".
  const composerRing = focused || canSend || slashOpen || pathMenu.open || refMenu.open || browsing;
  const statusLine = runStatusLine({
    isDraft, running, backgroundRunning, starting: awaitsModel(optimistic.pendingUser), turns, cost, turnClock,
    waitingOn,
  }, L, lang);
  // Second segment: the same three quantities for the WHOLE session. Independent of the run status —
  // totals are finalized numbers, so they stay on screen (and stay still) while a turn runs.
  const sessionStats = useMemo(
    () => sessionStatsView(totals, spanMs, {
      scope: L.wbSessionScope, turnsUnit: L.wbTurnsUnit, runsUnit: L.wbRunsUnit,
      runsLabel: L.wbStatRuns, turnsLabel: L.wbStatTurns, activeLabel: L.wbStatActive,
      spanLabel: L.wbStatSpan, costLabel: L.wbStatCost, subagentLabel: L.wbStatSubagent, cacheLabel: L.wbStatCache,
    }, lang, cacheRequestLabel(cacheRequest, L, lang, Date.now())),
    [totals, spanMs, cacheRequest, L, lang],
  );

  // ── Paste handler ──
  const onPaste = useCallback((e: React.ClipboardEvent): void => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      addFiles(files);
    }
  }, [addFiles]);

  const doSend = composerSend.submit;
  const doStop = composerSend.stop;
  const onSlashPick = (suggestion: SlashSuggestion): void => {
    if (composerSend.pickSlash(suggestion)) setSlashOpen(true);
  };

  // ↑↓ move through the open palette, ⏎ / Tab take the highlighted row. A disabled row falls
  // through to the ordinary submit, which says why it cannot run.
  const onSlashKey = (e: React.KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (slashSuggestions.length === 0 || isImeKey(e)) return false;
    const count = slashSuggestions.length;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setSlashIndex((index) => (Math.min(index, count - 1) + step + count) % count);
      return true;
    }
    if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey) {
      const suggestion = slashSuggestions[Math.min(slashIndex, count - 1)];
      if (suggestion.disabled && e.key === 'Enter') return false;
      e.preventDefault();
      if (!suggestion.disabled) onSlashPick(suggestion);
      return true;
    }
    return false;
  };

  const onKey = (e: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    // The input method owns Enter/Escape while it composes: Enter picks a candidate, Escape drops it.
    if (isImeKey(e)) return;
    if (pathMenu.onKey(e) || refMenu.onKey(e) || onSlashKey(e)) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      // Sending while a turn is running is intentional, not a fall-through: the server injects the
      // text into the live turn instead of queuing it. doSend owns the shared keyboard/click guard.
      doSend();
    } else if (e.key === 'Escape') {
      // The slash menu owns Escape while it is open; otherwise Escape is the Stop shortcut the
      // composer hint has always advertised ("Running · esc to stop") but never implemented.
      if (slashOpen) { setSlashOpen(false); return; }
      if (running) { e.preventDefault(); doStop(); }
    }
  };

  return (
    <div style={{ flex: 'none' }}>
      {/* The gutter sits OUTSIDE the card's own column, so the composer sheet is wider than the
          prose it answers rather than inset from it. */}
      <div style={{ position: 'relative', padding: '6px 32px 14px' }}>
        <div style={{ maxWidth: 760, margin: '0 auto', position: 'relative' }}>
          {/* `@` path completion, `#` conversations, else the slash palette; the ＋ menu's path browser */}
          {pathMenu.open ? <ComposerPathMenu completion={pathMenu} /> : refMenu.open ? <ComposerSessionRefMenu completion={refMenu} /> : slashOpen ? (
            <ComposerSlashMenu
              suggestions={slashSuggestions}
              activeIndex={slashIndex}
              onHover={setSlashIndex}
              onPick={onSlashPick}
            />
          ) : null}
          {browsing ? (
            <div data-menu="path-browser" style={{ position: 'absolute', left: 0, bottom: '100%', marginBottom: -2, width: 460, maxWidth: '100%', boxSizing: 'border-box', padding: 6, border: '1px solid var(--proto-line)', borderRadius: 'var(--r-card)', ...MENU_SURFACE, zIndex: 10 }}>
              <PathBrowserPanel mode="insert" onPick={(picked) => { setBrowsing(false); paths.insert(picked); }} />
            </div>
          ) : null}

          {/* The task list and the waitpoints, one capsule each, directly above the input: they answer
              "what is it doing now" and "why is nothing happening", which belong at the point of gaze.
              Renders nothing at all when there is neither. */}
          {!isDraft && (
            <ActivityStrip todos={todos ?? null} running={running} waitpoints={waitpoints ?? null} lang={lang} />
          )}

          {isDraft && <DraftProjectSelector disabled={composerSend.creating} />}

          {/* Composer card. The whole chat pane is the drop zone; ChatDropOverlay carries the drag cue. */}
          <div
            onFocus={() => setFocused(true)}
            onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false); }}
            style={{
              position: 'relative',
              borderRadius: 'var(--r-float)',
              // CenterChat gives the composer its own grid row, outside the transcript scroller.
              // A filter-free card also lets its floating menus sample the workspace backdrop.
              background: 'var(--material-card-bg)',
              // Floating-sheet lift and a hairline, one step firmer while focused or sendable.
              boxShadow: `var(--material-card-shadow), 0 0 0 1px ${composerRing ? 'var(--proto-line-3)' : 'var(--proto-line)'}`,
              transition: 'box-shadow .15s',
              padding: '12px 12px 10px 16px',
            }}
          >
            {quote && <ComposerQuoteChip text={quote} onRemove={onClearQuote} />}
            <ComposerSessionRefChips refs={composerSend.refs} onRemove={composerSend.removeRef} />

            {/* Attachment chips row */}
            {hasAttachments && (
              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  gap: 8,
                  padding: '2px 2px 10px',
                  borderBottom: '1px solid var(--proto-line-2)',
                }}
              >
                {attachments.map((attachment) => (
                  <ComposerAttachmentChip
                    key={attachment.id}
                    attachment={attachment}
                    onRetry={uploads.retry}
                    onRemove={uploads.remove}
                  />
                ))}
              </div>
            )}

            {/* Text input — full card width; every control lives in the toolbar row below. */}
            <textarea
              ref={inputRef}
              data-composer-input
              rows={1}
              value={composer}
              onChange={(e) => {
                const v = e.target.value;
                setComposer(v);
                setSendError(null);
                setSlashOpen(v.startsWith('/'));
                pathMenu.track(v, e.target.selectionStart ?? v.length);
                refMenu.track(v, e.target.selectionStart ?? v.length);
                // Height is re-fit by the useLayoutEffect on `composer`.
              }}
              onSelect={(e) => {
                pathMenu.track(e.currentTarget.value, e.currentTarget.selectionStart ?? 0);
                refMenu.track(e.currentTarget.value, e.currentTarget.selectionStart ?? 0);
              }}
              onKeyDown={onKey}
              onPaste={onPaste}
              placeholder={hasAttachments ? L.wbAttachPlaceholder : L.composerPh}
              style={{
                width: '100%',
                fontSize: 14,
                lineHeight: 1.5,
                color: 'var(--proto-ink)',
                fontFamily: 'inherit',
                padding: hasAttachments ? '11px 2px' : '2px 0',
                border: 'none',
                outline: 'none',
                resize: 'none',
                background: 'transparent',
                maxHeight: COMPOSER_MAX_HEIGHT,
                overflowY: 'auto',
                scrollbarGutter: 'stable',
              }}
            />

            {/* Toolbar: ＋ menu left; agent, model, context ring and Send/Stop right.
                While a turn is running the composer still sends — the server injects the text into
                the live turn rather than queuing it behind that turn. So mid-turn the one key is
                Stop while the input is empty and becomes Send as soon as there is a draft; esc
                still stops. */}
            <ComposerActionRow
              onAttach={() => fileInputRef.current?.click()}
              onCommands={() => { composerSend.openCommands(); setSlashOpen(true); }}
              onServerPath={() => setBrowsing(true)}
              cleanControl={isDraft ? (
                <>
                  <CleanToggleView on={!!draftSelection.clean} disabled={composerSend.creating}
                    onToggle={() => setDraftSelection({ clean: !draftSelection.clean })} />
                  {paths.allowed ? <AllowedPathsChip control={paths.allowed} disabled={composerSend.creating} /> : null}
                </>
              ) : cleanSession ? (
                <CleanWorkspaceChip workspaceDir={workspaceDir} allowed={paths.allowed} />
              ) : null}
              agentControl={<AgentSelectorView selection={engineSelection} />}
              selectionControl={<SessionSelectorView selection={engineSelection} />}
              contextControl={contextControl}
              sendControl={(
                <span style={{ flex: 'none', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  {(!running || hasDraft) && <button
                    type="button"
                    className={MENU_FOCUS}
                    data-action="send"
                    aria-label={L.wbSend}
                    title={`${L.wbSend} · ⏎`}
                    disabled={!canSend}
                    onClick={doSend}
                    style={{
                      flex: 'none',
                      width: 30,
                      height: 30,
                      padding: 0,
                      borderRadius: '50%',
                      // The ink circle when there is something to send, a faint gray disc when not.
                      background: canSend ? 'var(--ink-solid-bg)' : 'var(--proto-line)',
                      border: 'none',
                      boxSizing: 'border-box',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      cursor: canSend ? 'pointer' : 'default',
                    }}
                  >
                    <svg
                      width={13}
                      height={13}
                      viewBox="0 0 14 14"
                      fill="none"
                      stroke={canSend ? 'var(--ink-solid-fg)' : 'var(--proto-faint)'}
                      strokeWidth="1.8"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                    >
                      <path d="M7 12V2M3 6l4-4 4 4" />
                    </svg>
                  </button>}
                  {running && !hasDraft && (
                    <button
                      type="button"
                      className={MENU_FOCUS}
                      aria-label={L.stop}
                      disabled={composerSend.stopPending}
                      data-action="stop"
                      title={`${L.stop} · esc`}
                      onClick={doStop}
                      onMouseEnter={() => setBtnHover(true)}
                      onMouseLeave={() => setBtnHover(false)}
                      style={{
                        flex: 'none',
                        width: 30,
                        height: 30,
                        border: 0, padding: 0,
                        borderRadius: '50%',
                        background: btnHover ? 'var(--ink-solid-hover)' : 'var(--ink-solid-bg)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        cursor: composerSend.stopPending ? 'default' : 'pointer',
                      }}
                    >
                      <span aria-hidden="true" style={{ width: 10, height: 10, background: 'var(--ink-solid-fg)', borderRadius: 2 }} />
                    </button>
                  )}
                </span>
              )}
            />
          </div>

          {slashErrorKey && (
            <div data-slash-error role="alert" style={{ marginTop: 7, fontSize: 12, color: 'var(--proto-danger)' }}>
              {L[slashErrorKey]}
            </div>
          )}
          {sendError && <ComposerSendFailure error={sendError} />}

          {dragOver && (
            <ChatDropOverlay
              target={dropTargetRef.current}
              fileCount={dragFileCount}
              attachedCount={attachments.length}
            />
          )}

          {/* Hidden file input */}
          <input
            ref={fileInputRef}
            type="file"
            multiple
            onChange={(e) => {
              if (e.target.files && e.target.files.length > 0) {
                addFiles(e.target.files);
                e.target.value = '';
              }
            }}
            style={{ display: 'none' }}
          />

          {/* Session meta, below the input: it is low-frequency reference information and reads as a
              footer for the composer, so the rail above the input keeps the position closest to the
              user's gaze. */}
          {showStatus && (
            <ComposerStatusLine
              running={statusLine.active}
              text={statusLine.text}
              liveText={statusLine.liveText}
              sessionText={sessionStats?.summary}
              onOpenSessionStats={sessionStats ? () => setStatsOpen(true) : undefined}
            />
          )}
          {statsOpen && sessionStats && (
            <SessionStatsModal rows={sessionStats.rows} onClose={() => setStatsOpen(false)} />
          )}
        </div>
      </div>
    </div>
  );
}

/** Memoized: the chat re-renders with every streamed delta, and a composer whose props did not
 *  change (the host keeps them stable where it can) has nothing new to draw. */
export const Composer = memo(ComposerView);
