import { act, create } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NoticeAction } from '@cortex-agent/ui-contract';
import { LangProvider } from '@/i18n';
import { ChatNotice } from './ChatNotice';

const openLogin = vi.hoisted(() => vi.fn());
vi.mock('@/features/auth/LoginFlowProvider', () => ({
  useOptionalLoginFlow: () => ({ openLogin }),
}));

describe('ChatNotice', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it.each([
    {
      label: 'hard quota pause', action: { kind: 'quota-paused', reason: 'hard' },
      en: 'Quota exhausted — new requests are waiting for reset or confirmed recovery. Human input is retained unsent: web chats keep it for you to resend, Slack and Feishu messages are sent again once quota allows when auto-resume is on; automatic reports stay queued. Active tools and external jobs continue.',
      zh: '配额已耗尽，新请求需等待重置或确认恢复。人工输入保留为未发送：网页对话里由你重新发送，开启自动恢复时 Slack 和飞书消息会在额度恢复后自动重发；自动报告保留在队列中。运行中的工具和外部任务继续执行。',
    },
    {
      label: 'soft quota pause', action: { kind: 'quota-paused', reason: 'soft' },
      en: 'Automatic turns are paused at the configured quota threshold. Reports are durably queued; active work continues.',
      zh: '已达到配置的配额阈值，自动轮次已暂停。报告已持久排队，正在进行的工作继续执行。',
    },
    {
      label: 'uncertain delivery', action: { kind: 'delivery-uncertain', batchId: 'batch-42' },
      en: 'Delivery acknowledgement is ambiguous after an interruption. Content is retained under batch batch-42 and will not be automatically replayed. You can inspect it and decide what to do.',
      zh: '中断后无法确认交付回执。内容已保留在批次 batch-42 下，不会自动重放。你可以检查内容并决定如何处理。',
    },
  ] satisfies { label: string; action: NoticeAction; en: string; zh: string }[])(
    'localizes $label without controls and preserves cancel-resume', ({ action, en, zh }) => {
      for (const [lang, expected] of [['en', en], ['zh', zh]]) {
        vi.stubGlobal('window', { localStorage: { getItem: () => lang } });
        const onAction = vi.fn();
        const renderer = create(
          <LangProvider>
            <ChatNotice level="warning" text="server fallback" noticeAction={action} onNoticeAction={onAction} />
          </LangProvider>,
        );
        expect(renderer.root.findAllByType('span')[2].children).toEqual([expected]);
        expect(renderer.root.findAllByType('button')).toHaveLength(0);
        expect(onAction).not.toHaveBeenCalled();

        const cancel = { kind: 'cancel-resume' as const };
        renderer.update(<LangProvider><ChatNotice level="warning" text="server fallback"
          noticeAction={cancel} onNoticeAction={onAction} /></LangProvider>);
        const button = renderer.root.findByType('button');
        expect(button.props.disabled).toBe(false);
        act(() => { button.props.onClick(); });
        expect(onAction).toHaveBeenCalledWith(cancel);
        renderer.update(<LangProvider><ChatNotice level="warning" text="server fallback"
          noticeAction={cancel} onNoticeAction={onAction} noticeActionDone /></LangProvider>);
        expect(renderer.root.findByType('button').props.disabled).toBe(true);
        renderer.unmount();
      }
    },
  );

  it('invokes the one-click auth action without rendering its metadata', () => {
    const action = {
      kind: 'auth-login' as const, noticeId: 'notice-web',
      backend: 'pi' as const, provider: 'deepseek', authType: 'api_key' as const,
    };
    const renderer = create(
      <LangProvider>
        <ChatNotice
          level="error" text="Authentication expired" authAction={action}
        />
      </LangProvider>,
    );

    const button = renderer.root.findByType('button');
    act(() => { button.props.onClick(); });
    expect(button.children).toEqual(['Log in again']);
    expect(openLogin).toHaveBeenCalledWith(action);
    expect(JSON.stringify(renderer.toJSON())).not.toContain('notice-web');
  });
});

const claudeUpdate = vi.hoisted(() => ({ update: vi.fn() }));
vi.mock('@/features/claude-code-update/useClaudeCodeUpdate', () => ({
  useClaudeCodeUpdate: () => ({ status: undefined, busy: false, check: vi.fn(), update: claudeUpdate.update }),
}));

describe('ChatNotice Claude Code update', () => {
  it('offers the update on an outdated-CLI error card without needing a session handler', () => {
    const renderer = create(
      <LangProvider>
        <ChatNotice level="error" text="API Error: 400 Claude Code 2.1.280 does not support this model"
          noticeAction={{ kind: 'update-claude-code', required: '2.1.290' }} />
      </LangProvider>,
    );
    const button = renderer.root.findByProps({ 'data-notice-action': 'update-claude-code' });
    expect(button.children).toEqual(['Update Claude Code']);
    act(() => { button.props.onClick(); });
    expect(claudeUpdate.update).toHaveBeenCalledTimes(1);
  });
});

describe('ChatNotice quota detail', () => {
  it('names the account, window, level and reset of a quota pause', () => {
    vi.stubGlobal('window', { localStorage: { getItem: () => 'en' } });
    const action: NoticeAction = {
      kind: 'quota-paused', reason: 'hard', provider: 'anthropic', route: 'school',
      window: { type: 'seven_day', utilization: 1, threshold: null, resetsAt: null },
    };
    const renderer = create(<LangProvider><ChatNotice level="warning" text="server fallback" noticeAction={action} /></LangProvider>);
    expect(renderer.root.findAllByType('span')[2].children).toEqual([
      'Anthropic (school) 7 days is used up and the provider refuses requests until —. Your messages stay unsent; reports stay queued.',
    ]);
    expect(renderer.root.findAllByType('button')).toHaveLength(0);
    vi.unstubAllGlobals();
  });
});
