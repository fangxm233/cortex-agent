// The context one routed message carries through the runner. Its own module so the quota
// admission and deferred-dispatch modules can name it without importing the runner itself.
import type { PlatformAdapter, IncomingMessage } from '@platform/index.js';
import type { TurnMutationRelease } from './turn-mutation-lock.js';
import type { DeferredDeliveryBatch, DeferredDeliveryTarget } from '@store/deferred-delivery-repo.js';
import type { EngineSelection } from '@domain/agents/engine-selection.js';

/** The session a channel's turn would land on and the selection it would run with. */
export interface QuotaTurnContext { target: DeferredDeliveryTarget | null; selection: EngineSelection }

export interface AgentRunnerCtx {
  message: IncomingMessage;
  channel: string;
  adapter: PlatformAdapter;
  threadAnchorId: string | null;
  hasFiles: boolean;
  userMessage: string;
  agentMessage: string;
  mutationRelease?: TurnMutationRelease;
  /** Internal frozen outbox claim; never supplied by prompt text or an inbound platform payload. */
  deferredBatch?: DeferredDeliveryBatch;
  queuedDelivery?: DeferredDeliveryTarget;
  /** Once openTurn takes ownership, its receipt owns terminal transitions. */
  turnOpened?: boolean;
  /** Called instead of the refusal notice when a rebuild hold refuses this message: the sender has
   *  kept it to deliver after the restart, so nothing was lost. A throw falls back to the notice. */
  onRebuildHold?: () => Promise<void> | void;
  /** Quota admission's context, read once per routing pass and shared by its checks. The runner
   *  clears it before a queued turn is admitted again, since the binding may have moved. */
  quotaContext?: QuotaTurnContext;
  /** The source-retry check already found this automatic message not deferred, this pass. */
  notAlreadyDeferred?: boolean;
}
