import * as RadixDialog from '@radix-ui/react-dialog';
import { useEffect, useState, type CSSProperties } from 'react';
import type { ConfigSnapshot } from '@cortex-agent/ui-contract';
import { fmt, useVocab } from '@/i18n';
import { BUILD_STAMP } from '@/lib/build-info';
import { useLoginFlow } from '@/features/auth/LoginFlowProvider';
import { preventSelectOutsideInteraction } from '@/design/select-outside-interaction';
import { getSettingsNavGroups, getSectionTitle, type SettingsSectionKey } from './settings-nav';
import { McpPanel } from '@/features/settings/panels/SettingsPanels';
import { PlatformPanel } from '@/features/settings/panels/PlatformPanel';
import { MachinesPanel } from '@/features/settings/panels/MachinesPanel';
import { ModelsPanel } from '@/features/settings/panels/ModelsPanel';
import { AdvancedPanel, NotificationsPanel } from '@/features/settings/panels/RuntimeSettingsPanels';
import { BudgetPanel } from '@/features/settings/panels/BudgetPanel';
import { HooksPanel } from '@/features/settings/panels/HooksPanel';
import { EnvironmentsPanel } from '@/features/settings/panels/EnvironmentsPanel';
import { AppearancePanel } from '@/features/settings/panels/AppearancePanel';
import { AccountsPanel } from '@/features/settings/panels/AccountsPanel';
import { PluginsPanel } from '@/features/settings/panels/PluginsPanel';
import { UsagePanel } from '@/features/settings/panels/UsagePanel';
import { StatsPanel } from '@/features/settings/panels/StatsPanel';
import { PrivacyPanel } from '@/features/settings/panels/PrivacyPanel';
import { SettingsHeaderSlotContext } from '@/features/settings/ui/settings-kit';
import { useConfigSnapshot } from '@/features/settings/controllers/useConfigSnapshot';
import '@/features/settings/ui/settings-style.css';

const BACKDROP_STYLE: CSSProperties = {
  position: 'fixed',
  inset: 0,
  background: 'var(--overlay-scrim)',
  backdropFilter: 'var(--material-scrim-filter)',
  WebkitBackdropFilter: 'var(--material-scrim-filter)',
  zIndex: 60,
};

// The sheet is a row, not a column: the nav owns the title and the content pane owns its own
// header. That is the prototype's arrangement, and it is also why the sheet no longer needs a
// full-width chrome bar — the only thing that spanned both columns was the word "Settings".
const MODAL_STYLE: CSSProperties = {
  position: 'fixed',
  left: '50%',
  top: '50%',
  transform: 'translate(-50%,-50%)',
  width: 1080,
  maxWidth: '94vw',
  height: 680,
  maxHeight: '90vh',
  // The sheet filters once; scrolling cards and controls carry unfiltered tint.
  background: 'var(--material-overlay-bg)',
  backdropFilter: 'var(--glass-filter)',
  WebkitBackdropFilter: 'var(--glass-filter)',
  borderRadius: 16,
  border: '1px solid var(--proto-line-2)',
  boxSizing: 'border-box',
  boxShadow: 'var(--material-overlay-shadow)',
  zIndex: 61,
  overflow: 'hidden',
  display: 'flex',
};

const SR_ONLY: CSSProperties = {
  position: 'absolute',
  width: 1,
  height: 1,
  padding: 0,
  margin: -1,
  overflow: 'hidden',
  clip: 'rect(0 0 0 0)',
  whiteSpace: 'nowrap',
  border: 0,
};

export interface SettingsModalProps {
  open: boolean;
  onClose: () => void;
  /** Section selected when the sheet opens; the nav takes over from there. */
  initialSection?: SettingsSectionKey;
}

function isBoundedPanel(section: SettingsSectionKey): boolean {
  return section === 'hooks' || section === 'environments' || section === 'plugins';
}

// Bounded panels (the master–detail editors) own their height and need a flex frame to stretch in.
// Scrolling ones stay a block, so the stack inside them measures at its natural height instead of
// being compressed by the scroller — a flex column here would shrink every card to fit.
function panelContentStyle(section: SettingsSectionKey): CSSProperties {
  const bounded = isBoundedPanel(section);
  return {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
    overflow: bounded ? 'hidden' : 'auto',
    scrollbarGutter: bounded ? undefined : 'stable',
    padding: 'var(--settings-panel-padding, 20px)',
    display: bounded ? 'flex' : 'block',
    flexDirection: bounded ? 'column' : undefined,
  };
}

// Every page shares the same compact section rhythm.
const PANEL_STACK_STYLE: CSSProperties = {
  display: 'flex', flexDirection: 'column', gap: 'var(--settings-section-gap, 20px)', alignItems: 'stretch',
};

function resetDirty(open: boolean, setDirty: (dirty: boolean) => void): void {
  if (!open) setDirty(false);
}

function requestSettingsClose(dirty: boolean, onClose: () => void): void {
  if (!dirty) onClose();
}

function dialogOpenChanged(next: boolean, requestClose: () => void): void {
  if (!next) requestClose();
}

function OpenSettingsBody(props: SettingsBodyProps & { open: boolean }) {
  if (!props.open) return null;
  const { open: _open, ...bodyProps } = props;
  return <SettingsBody {...bodyProps} />;
}

/** Open focus lands on the selected section's nav row, not the first one, so one row reads as current. */
function focusCurrentSection(event: Event): void {
  const current = (event.target as HTMLElement | null)?.querySelector<HTMLElement>('[data-settings-nav][aria-current]');
  if (!current) return;
  event.preventDefault();
  current.focus();
}

export function SettingsModal({ open, onClose, initialSection = 'appearance' }: SettingsModalProps) {
  const L = useVocab();
  // A panel holding an unsaved committed-on-save draft blocks nav and close: the Platform
  // connection forms and the plugin assignment form in the environments editor.
  const [dirty, setDirty] = useState(false);
  useEffect(() => resetDirty(open, setDirty), [open]);
  const requestClose = () => requestSettingsClose(dirty, onClose);
  return (
    <RadixDialog.Root open={open} onOpenChange={(next) => dialogOpenChanged(next, requestClose)}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay style={BACKDROP_STYLE} className="animate-cxfade motion-reduce:animate-none" />
        <RadixDialog.Content aria-describedby={undefined} style={MODAL_STYLE} className="settings-surface settings-modal animate-cxmodal focus:outline-none motion-reduce:animate-none"
          onPointerDownOutside={preventSelectOutsideInteraction} onOpenAutoFocus={focusCurrentSection}>
          <RadixDialog.Title style={SR_ONLY}>{L.settings}</RadixDialog.Title>
          <OpenSettingsBody open={open} onClose={requestClose} panelDirty={dirty}
            onPanelDirtyChange={setDirty} initialSection={initialSection} />
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}

// ── Navigation ──────────────────────────────────────────────────────────────

const NAV_STYLE: CSSProperties = {
  width: 'var(--settings-nav-width, 196px)', flex: 'none', display: 'flex', flexDirection: 'column',
  padding: '16px 10px 12px', borderRight: '1px solid var(--proto-line-2)',
  // A tint, not a fill: the nav has to read as the same pane as the content beside it, one shade
  // recessed. An opaque rail colour here would cut the sheet in two.
  background: 'var(--proto-alt)',
};

// The current section is the gray selected tint with ink text — the same row grammar as every
// list. No accent fill and no accent icon: the accent is for state, and "you are here" is not one.
function navButtonStyle(active: boolean, disabled: boolean): CSSProperties {
  return {
    width: '100%', border: 0, display: 'flex', alignItems: 'center', gap: 10,
    minHeight: 30, padding: '5px 10px', flex: 'none',
    // Undefined at rest, so the stylesheet's hover tint can show through.
    background: active ? 'var(--proto-gray)' : undefined,
    color: active ? 'var(--proto-ink)' : 'var(--proto-ink-3)',
    fontFamily: 'inherit', fontSize: 13, fontWeight: active ? 550 : 400,
    borderRadius: 'var(--r-control)', cursor: disabled ? 'not-allowed' : 'pointer',
    opacity: disabled ? 0.4 : 1, textAlign: 'left',
  };
}

function NavIcon({ path }: { path: string }) {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden
      style={{ flex: 'none', color: 'var(--proto-muted-2)' }}>
      <path d={path} />
    </svg>
  );
}

// Group headings are sentence case, set apart by weight and a quieter colour, not by caps.
function NavGroupLabel({ children }: { children: string }) {
  return (
    <div style={{
      fontSize: 12, fontWeight: 550, color: 'var(--proto-muted-3)', padding: '12px 10px 3px', flex: 'none',
    }}>
      {children}
    </div>
  );
}

interface SettingsNavProps {
  section: SettingsSectionKey;
  blocked: boolean;
  onSelect: (key: SettingsSectionKey) => void;
}

type NavEntry = ReturnType<typeof getSettingsNavGroups>[number]['entries'][number];

function SettingsNavEntry({ entry, ...props }: SettingsNavProps & { entry: NavEntry }) {
  const L = useVocab();
  const active = entry.key === props.section;
  const disabled = props.blocked && !active;
  return (
    <button className="settings-nav-button" type="button" disabled={disabled}
      onClick={() => props.onSelect(entry.key)} data-settings-nav={entry.key}
      aria-current={active ? 'page' : undefined}
      title={disabled ? L.setUnsavedLeave : undefined} style={navButtonStyle(active, disabled)}>
      <NavIcon path={entry.icon} />
      <span className="settings-nav-label" style={{ flex: 1, minWidth: 0 }}>{entry.label}</span>
    </button>
  );
}

function SettingsNav(props: SettingsNavProps) {
  const L = useVocab();
  const build = fmt(L.setNavBuild, { build: BUILD_STAMP });
  return (
    <div className="settings-nav" style={NAV_STYLE}>
      <div style={{ fontSize: 16, fontWeight: 620, color: 'var(--proto-ink)', padding: '2px 10px 6px', flex: 'none' }}>
        {L.settings}
      </div>
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'hidden' }}>
        {getSettingsNavGroups(L).map((group) => (
          <div key={group.key}>
            <NavGroupLabel>{group.label}</NavGroupLabel>
            {group.entries.map((entry) => <SettingsNavEntry key={entry.key} entry={entry} {...props} />)}
          </div>
        ))}
      </div>
      {/* One line, never broken inside the stamp: a narrow nav ellipsizes it and the title has it whole. */}
      <div className="settings-nav-build" title={build} style={{ padding: '10px 10px 0', fontSize: 11.5, fontVariantNumeric: 'tabular-nums',
        color: 'var(--proto-muted-3)', flex: 'none', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
        {build}
      </div>
    </div>
  );
}

// ── Content header ──────────────────────────────────────────────────────────

function CloseButton({ onClose, blocked, label, title }: {
  onClose: () => void;
  blocked: boolean;
  label: string;
  title?: string;
}) {
  const [hover, setHover] = useState(false);
  return (
    <button type="button" data-settings-close disabled={blocked} onClick={onClose}
      aria-label={label} title={title}
      onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
      style={{
        width: 34, height: 34, border: 0, borderRadius: 'var(--settings-control-radius, 8px)',
        background: hover && !blocked ? 'var(--proto-line-2)' : 'transparent',
        color: hover && !blocked ? 'var(--proto-ink)' : 'var(--proto-muted-2)',
        display: 'grid', placeItems: 'center', padding: 0, fontSize: 14, flex: 'none',
        cursor: blocked ? 'not-allowed' : 'pointer', opacity: blocked ? 0.4 : 1,
      }}>
      ✕
    </button>
  );
}

function SettingsPanelHeader(props: {
  section: SettingsSectionKey;
  onClose: () => void;
  closeBlocked: boolean;
  actionsRef: (node: HTMLDivElement | null) => void;
}) {
  const L = useVocab();
  const title = getSectionTitle(L, props.section);
  return (
    <div className="settings-panel-header" style={{ flex: 'none', display: 'flex', alignItems: 'center', gap: 12, borderBottom: '1px solid var(--proto-line-2)' }}>
      <div className="settings-panel-heading">
        <span className="settings-panel-title">{title}</span>
      </div>
      <div ref={props.actionsRef} data-settings-header-actions
        style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 10, flex: 'none' }} />
      <CloseButton onClose={props.onClose} blocked={props.closeBlocked} label={L.stEsc}
        title={props.closeBlocked ? L.setUnsavedLeave : L.stEsc} />
    </div>
  );
}

// ── Section routing ─────────────────────────────────────────────────────────

interface SectionContentProps {
  section: SettingsSectionKey;
  onClose: () => void;
  snapshot: ConfigSnapshot | undefined;
  configLoading: boolean;
  configError: { message: string } | null;
  onPanelDirtyChange: (dirty: boolean) => void;
}

type IndependentPanelProps = Pick<
  SectionContentProps,
  'section' | 'onClose' | 'onPanelDirtyChange'
>;

type IndependentPanelRenderer = (props: IndependentPanelProps) => JSX.Element;

const INDEPENDENT_PANEL_RENDERERS: Partial<Record<SettingsSectionKey, IndependentPanelRenderer>> = {
  appearance: () => <AppearancePanel />,
  usage: () => <UsagePanel />,
  stats: (props) => <StatsPanel onClose={props.onClose} />,
  plugins: () => <PluginsPanel />,
  privacy: () => <PrivacyPanel />,
};

function IndependentSettingsPanel(props: IndependentPanelProps) {
  const { openLogin, openEndpoint } = useLoginFlow();
  if (props.section === 'accounts') {
    return <AccountsPanel onLogin={openLogin} onEndpoint={openEndpoint} />;
  }
  const render = INDEPENDENT_PANEL_RENDERERS[props.section];
  return render ? render(props) : null;
}

function ConfiguredSettingsPanel(props: SectionContentProps) {
  const L = useVocab();
  if (props.configLoading) {
    return <div style={{ fontSize: 12, color: 'var(--proto-muted-3)' }}>{L.stLoadingConfig}</div>;
  }
  if (props.configError) {
    return <div style={{ fontSize: 12, color: 'var(--proto-danger)' }}>{L.stFailedLoadConfig} {props.configError.message}</div>;
  }
  if (!props.snapshot) return null;
  return <PanelBody {...props} snapshot={props.snapshot} />;
}

function SettingsSectionContent(props: SectionContentProps) {
  const independent = props.section === 'accounts' || INDEPENDENT_PANEL_RENDERERS[props.section] !== undefined;
  const panel = independent ? <IndependentSettingsPanel {...props} /> : <ConfiguredSettingsPanel {...props} />;
  if (isBoundedPanel(props.section)) return panel;
  return <div style={PANEL_STACK_STYLE}>{panel}</div>;
}

interface SettingsBodyProps {
  onClose: () => void;
  initialSection: SettingsSectionKey;
  panelDirty: boolean;
  onPanelDirtyChange: (dirty: boolean) => void;
}

function SettingsBody(props: SettingsBodyProps) {
  // The body mounts per open, so the initial section applies each time the sheet opens.
  const [section, setSection] = useState<SettingsSectionKey>(props.initialSection);
  const [headerSlot, setHeaderSlot] = useState<HTMLDivElement | null>(null);
  const config = useConfigSnapshot();
  const content = {
    section, onClose: props.onClose, snapshot: config.data,
    configLoading: config.isLoading,
    onPanelDirtyChange: props.onPanelDirtyChange,
    configError: config.isError ? config.error : null,
  };
  return (
    <>
      <SettingsNav section={section} blocked={props.panelDirty} onSelect={setSection} />
      <div className="settings-content-frame" style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
        <SettingsPanelHeader section={section} onClose={props.onClose} closeBlocked={props.panelDirty} actionsRef={setHeaderSlot} />
        <div className={`settings-panel-content${isBoundedPanel(section) ? ' settings-panel-content--bounded' : ''}`} style={panelContentStyle(section)}>
          <SettingsHeaderSlotContext.Provider value={headerSlot}>
            <SettingsSectionContent {...content} />
          </SettingsHeaderSlotContext.Provider>
        </div>
      </div>
    </>
  );
}

interface PanelBodyProps extends SectionContentProps {
  snapshot: ConfigSnapshot;
}

type PanelRenderer = (props: PanelBodyProps) => JSX.Element;

const PANEL_RENDERERS: Partial<Record<SettingsSectionKey, PanelRenderer>> = {
  platform: (props) => <PlatformPanel snapshot={props.snapshot} onDirtyChange={props.onPanelDirtyChange} />,
  models: (props) => <ModelsPanel snapshot={props.snapshot} />,
  budget: (props) => <BudgetPanel snapshot={props.snapshot} />,
  machines: () => <MachinesPanel />,
  environments: (props) => <EnvironmentsPanel onDirtyChange={props.onPanelDirtyChange} />,
  mcp: (props) => <McpPanel snapshot={props.snapshot} />,
  notifications: (props) => <NotificationsPanel snapshot={props.snapshot} />,
  hooks: () => <HooksPanel />,
  advanced: (props) => <AdvancedPanel snapshot={props.snapshot} />,
};

function PanelBody(props: PanelBodyProps) {
  const render = PANEL_RENDERERS[props.section];
  return render ? render(props) : null;
}
