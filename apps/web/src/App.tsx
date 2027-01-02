import {
  createPlanApplication,
  type AuthenticationSession,
  type Clock,
  type InteractivePlanRequest,
  type PlanApplication,
} from '@vidha/application';
import type { PlanLifecycle, PlanState } from '@vidha/domain';
import { MemoryPlanStore } from '@vidha/persistence/memory';
import { useCallback, useMemo, useRef, useState } from 'react';

import { currentBuildIdentity, currentBuildLabel } from './buildIdentity';
import {
  DocumentWorkspace,
  type FileReviewState,
} from './components/DocumentWorkspace';
import { OwnerGuide } from './components/OwnerGuide';
import { Overview } from './components/Overview';
import { RehearsalPeerNotice } from './components/RehearsalPeerNotice';
import { UpdateNotice } from './components/UpdateNotice';
import { createDemoPlan, demoEnvelopes, type DemoEnvelope } from './demo';
import {
  createSessionLossReview,
  emptyWorkspaceSessionState,
  type WorkspaceSessionState,
} from './sessionLossReview';
import { useRehearsalPeers } from './useRehearsalPeers';

type View = 'guide' | 'overview' | 'workspace';

type OwnerActionName =
  | 'advance'
  | 'arm'
  | 'check-in'
  | 'disable'
  | 'pause'
  | 'rehearse'
  | 'restart'
  | 'resume';

interface DemoClock extends Clock {
  set(at: number): void;
}

interface DemoRuntime {
  readonly application: PlanApplication;
  readonly clock: DemoClock;
  readonly initialPlan: PlanState;
  readonly ready: Promise<void>;
}

function createDemoRuntime(): DemoRuntime {
  const initialPlan = createDemoPlan();
  let currentTime = initialPlan.lastCommandAt;
  const clock: DemoClock = {
    now() {
      return currentTime;
    },
    set(at) {
      currentTime = at;
    },
  };
  const store = new MemoryPlanStore();
  return {
    application: createPlanApplication({
      clock,
      recentAuthenticationWindowMs: 5 * 60 * 1_000,
      sessionVerifier: {
        async verify(sessionId) {
          const match = /^synthetic-session-([0-9]+)$/u.exec(sessionId);
          if (match?.[1] === undefined) {
            return null;
          }
          const authenticatedAt = Number(match[1]);
          return Number.isSafeInteger(authenticatedAt)
            ? syntheticOwnerSession(authenticatedAt)
            : null;
        },
      },
      store,
    }),
    clock,
    initialPlan,
    ready: store.initialize(initialPlan),
  };
}

function syntheticOwnerSession(at: number): AuthenticationSession {
  return {
    sessionId: `synthetic-session-${at}`,
    principal: { principalId: 'synthetic-owner', role: 'owner' },
    authenticatedAt: at,
    expiresAt: at + 5 * 60 * 1_000,
  };
}

function nextStageTime(plan: PlanState): number | null {
  switch (plan.cycle.stage) {
    case 'on_time':
      return plan.cycle.reminderAt;
    case 'reminder':
      return plan.cycle.dueAt;
    case 'overdue':
      return plan.cycle.concernAt;
    case 'concern':
      return null;
  }
}

function createDemoEnvelopeSession(): DemoEnvelope[] {
  return demoEnvelopes.map((envelope) => ({
    ...envelope,
    documentDraft: { ...envelope.documentDraft },
    importSource:
      envelope.importSource === null
        ? null
        : {
            ...envelope.importSource,
            conversionWarnings: [...envelope.importSource.conversionWarnings],
            originalBytes: Uint8Array.from(envelope.importSource.originalBytes),
          },
    attachments: envelope.attachments.map((attachment) => ({
      ...attachment,
      originalBytes: Uint8Array.from(attachment.originalBytes),
      warnings: [...attachment.warnings],
    })),
  }));
}

function actionFailure(label: string, error: unknown): string {
  const detail =
    error instanceof Error
      ? error.message
      : 'The local action returned an unknown error.';
  return `The ${label} was not recorded. ${detail}`;
}

const emptyFileReviewState: FileReviewState = {
  busy: false,
  envelopeIds: [],
};

export function App() {
  const [runtime, setRuntime] = useState(createDemoRuntime);
  const [view, setView] = useState<View>('overview');
  const [selectedEnvelopeId, setSelectedEnvelopeId] = useState(
    demoEnvelopes[0]?.id ?? '',
  );
  const [plan, setPlan] = useState(runtime.initialPlan);
  const [envelopes, setEnvelopes] = useState<DemoEnvelope[]>(
    createDemoEnvelopeSession,
  );
  const [hasSessionWork, setHasSessionWork] = useState(false);
  const [fileReviewState, setFileReviewState] =
    useState<FileReviewState>(emptyFileReviewState);
  const [workspaceSessionState, setWorkspaceSessionState] =
    useState<WorkspaceSessionState>(emptyWorkspaceSessionState);
  const [sessionRevision, setSessionRevision] = useState(1);
  const [pendingAction, setPendingAction] = useState<OwnerActionName | null>(
    null,
  );
  const [actionIssue, setActionIssue] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState(
    'Synthetic rehearsal loaded.',
  );
  const commandSequence = useRef(0);
  const actionInFlight = useRef<{
    readonly action: OwnerActionName;
    readonly promise: Promise<void>;
  } | null>(null);
  const rehearsalPeers = useRehearsalPeers({
    actionPending: pendingAction !== null,
    fileReviewPending: fileReviewState.busy,
    hasSessionWork,
  });
  const otherTabBlocksDestructiveAction =
    rehearsalPeers.peerActionPending ||
    rehearsalPeers.peerFileReviewPending ||
    rehearsalPeers.peerHasSessionWork;

  const handleFileReviewStateChange = useCallback((next: FileReviewState) => {
    setFileReviewState((current) =>
      current.busy === next.busy &&
      current.envelopeIds.length === next.envelopeIds.length &&
      current.envelopeIds.every(
        (envelopeId, index) => envelopeId === next.envelopeIds[index],
      )
        ? current
        : next,
    );
  }, []);

  const handleWorkspaceSessionStateChange = useCallback(
    (next: WorkspaceSessionState) => {
      setWorkspaceSessionState((current) =>
        current.envelopes.length === next.envelopes.length &&
        current.envelopes.every((envelope, index) => {
          const nextEnvelope = next.envelopes[index];
          return (
            nextEnvelope !== undefined &&
            envelope.envelopeId === nextEnvelope.envelopeId &&
            envelope.redoSteps === nextEnvelope.redoSteps &&
            envelope.undoSteps === nextEnvelope.undoSteps &&
            envelope.versionCount === nextEnvelope.versionCount
          );
        })
          ? current
          : next,
      );
    },
    [],
  );

  const sessionLossReview = useMemo(
    () =>
      createSessionLossReview({
        baselineEnvelopes: demoEnvelopes,
        baselinePlan: runtime.initialPlan,
        envelopes,
        plan,
        workspace: workspaceSessionState,
      }),
    [envelopes, plan, runtime.initialPlan, workspaceSessionState],
  );

  const openEnvelope = useCallback((envelopeId: string) => {
    setSelectedEnvelopeId(envelopeId);
    setView('workspace');
  }, []);

  function commandKey(label: string) {
    commandSequence.current += 1;
    return `demo-${label}-${commandSequence.current}`;
  }

  function runOwnerAction(
    action: OwnerActionName,
    failureLabel: string,
    operation: () => Promise<void>,
  ): Promise<void> {
    if (actionInFlight.current !== null) {
      return actionInFlight.current.action === action
        ? actionInFlight.current.promise
        : Promise.reject(
            new Error(
              'Another synthetic Owner action is still being recorded.',
            ),
          );
    }
    setPendingAction(action);
    setActionIssue(null);
    const trackedPromise = Promise.resolve()
      .then(operation)
      .catch((error: unknown) => {
        const issue = actionFailure(failureLabel, error);
        setActionIssue(issue);
        throw error;
      })
      .finally(() => {
        if (actionInFlight.current?.promise === trackedPromise) {
          actionInFlight.current = null;
          setPendingAction(null);
        }
      });
    actionInFlight.current = { action, promise: trackedPromise };
    return trackedPromise;
  }

  function advanceStage() {
    const at = nextStageTime(plan);
    if (at === null) {
      return Promise.resolve();
    }
    return runOwnerAction('advance', 'synthetic timeline advance', async () => {
      await runtime.ready;
      runtime.clock.set(Math.max(at, plan.lastCommandAt));
      const result = await runtime.application.advanceScheduled(
        plan.planId,
        commandKey('advance'),
      );
      const next = result.state;
      setPlan(next);
      setHasSessionWork(true);
      setAnnouncement(
        `Rehearsal advanced to ${next.cycle.stage.replace('_', ' ')}.`,
      );
    });
  }

  function checkIn() {
    return runOwnerAction('check-in', 'synthetic Check-in', async () => {
      await executeOwnerAction(
        { type: 'OWNER_CHECK_IN' },
        commandKey('check-in'),
      );
      setAnnouncement('Synthetic authenticated Check-in recorded.');
    });
  }

  function changeLifecycle(
    lifecycle: Extract<PlanLifecycle, 'armed' | 'paused' | 'disabled'>,
  ) {
    const actionType =
      lifecycle === 'armed'
        ? 'RESUME_PLAN'
        : lifecycle === 'paused'
          ? 'PAUSE_PLAN'
          : 'DISABLE_PLAN';
    const actionName =
      lifecycle === 'armed'
        ? 'resume'
        : lifecycle === 'paused'
          ? 'pause'
          : 'disable';
    return runOwnerAction(actionName, `${lifecycle} action`, async () => {
      await executeOwnerAction(
        { type: actionType, expectedPolicyRevision: plan.policyRevision },
        commandKey(lifecycle),
      );
      setAnnouncement(`Synthetic Plan lifecycle changed to ${lifecycle}.`);
    });
  }

  function rehearsePlan(reviewIdentity: string) {
    return runOwnerAction('rehearse', 'Draft rehearsal', async () => {
      await executeOwnerAction(
        { type: 'REHEARSE_PLAN', expectedPolicyRevision: plan.policyRevision },
        `draft-rehearsal:${reviewIdentity}`,
      );
      setAnnouncement('Synthetic Draft rehearsal completed.');
    });
  }

  function armPlan() {
    return runOwnerAction('arm', 'Arm action', async () => {
      await executeOwnerAction(
        { type: 'ARM_PLAN', expectedPolicyRevision: plan.policyRevision },
        commandKey('arm'),
      );
      setAnnouncement('Synthetic Plan lifecycle changed to armed.');
    });
  }

  function restartLocalRehearsal() {
    if (otherTabBlocksDestructiveAction) {
      return Promise.reject(
        new Error(
          'Another tab contains changed rehearsal work or an unsettled Owner action. Close it before starting fresh here.',
        ),
      );
    }
    return runOwnerAction('restart', 'fresh local rehearsal', async () => {
      const freshRuntime = createDemoRuntime();
      await freshRuntime.ready;
      setRuntime(freshRuntime);
      setPlan(freshRuntime.initialPlan);
      setEnvelopes(createDemoEnvelopeSession());
      setSelectedEnvelopeId(demoEnvelopes[0]?.id ?? '');
      setView('overview');
      setSessionRevision((current) => current + 1);
      setHasSessionWork(false);
      setFileReviewState(emptyFileReviewState);
      setWorkspaceSessionState(emptyWorkspaceSessionState);
      commandSequence.current = 0;
      setAnnouncement(
        'Fresh disposable rehearsal loaded. The Disabled Plan was not resumed.',
      );
    });
  }

  async function executeOwnerAction(
    action: InteractivePlanRequest['action'],
    idempotencyKey: string,
  ) {
    await runtime.ready;
    const at = Math.max(Date.now(), plan.lastCommandAt);
    runtime.clock.set(at);
    const result = await runtime.application.execute(
      syntheticOwnerSession(at),
      {
        action,
        idempotencyKey,
        method: 'POST',
        planId: plan.planId,
        userPresence: true,
      },
    );
    setPlan(result.state);
    setHasSessionWork(true);
  }

  return (
    <div className="app-frame">
      <a className="skip-link" href="#main-content">
        Skip to content
      </a>
      <aside aria-label="Application navigation" className="app-rail">
        <button
          aria-label="Open overview"
          className="wordmark"
          onClick={() => setView('overview')}
          type="button"
        >
          <img alt="" height="512" src="/vidha-icon.svg" width="512" />
          <span className="wordmark-name">Vidha</span>
          <span className="wordmark-subtitle">Contingency relay</span>
        </button>
        <nav aria-label="Primary navigation">
          <button
            aria-current={view === 'overview' ? 'page' : undefined}
            className={view === 'overview' ? 'nav-item is-active' : 'nav-item'}
            onClick={() => setView('overview')}
            type="button"
          >
            <span className="nav-glyph" aria-hidden="true">
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <rect x="3" y="3" width="7" height="7" rx="2" />
                <rect x="14" y="3" width="7" height="7" rx="2" />
                <rect x="3" y="14" width="7" height="7" rx="2" />
                <rect x="14" y="14" width="7" height="7" rx="2" />
              </svg>
            </span>
            <span>Overview</span>
          </button>
          <button
            aria-current={view === 'workspace' ? 'page' : undefined}
            className={view === 'workspace' ? 'nav-item is-active' : 'nav-item'}
            onClick={() => setView('workspace')}
            type="button"
          >
            <span className="nav-glyph" aria-hidden="true">
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <rect x="3" y="5" width="18" height="14" rx="3" />
                <path d="m4 7 8 6 8-6" />
              </svg>
            </span>
            <span>Envelopes</span>
          </button>
          <button
            aria-current={view === 'guide' ? 'page' : undefined}
            className={view === 'guide' ? 'nav-item is-active' : 'nav-item'}
            onClick={() => setView('guide')}
            type="button"
          >
            <span className="nav-glyph" aria-hidden="true">
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M12 6C9 4 5 4 3 5v14c3-1 6-1 9 1 3-2 6-2 9-1V5c-2-1-6-1-9 1Zm0 0v14" />
              </svg>
            </span>
            <span>Guide</span>
          </button>
        </nav>
        <div className="rail-footnote">
          <span className="demo-pulse" aria-hidden="true" />
          <span>Local demo</span>
        </div>
      </aside>

      <div className="app-surface">
        <div className="app-header">
          <header className="topbar">
            <div className="build-label-wrap">
              <span
                aria-label={`Pre-alpha prototype with synthetic data. Build ${currentBuildIdentity}`}
                className="build-label"
              >
                Pre-alpha prototype · synthetic data · Build {currentBuildLabel}
              </span>
              <span className="topbar-motto">
                Brief the handoff. Rehearse the relay.
              </span>
            </div>
            <div className="owner-chip" aria-label="Synthetic Owner profile">
              <span>DO</span>
              <div>
                <strong>Demo Owner</strong>
                <small>Rehearsal only</small>
              </div>
            </div>
          </header>

          <UpdateNotice
            actionPending={pendingAction !== null}
            buildIdentity={currentBuildIdentity}
            fileReviewPending={fileReviewState.busy}
            hasSessionWork={hasSessionWork}
            onReviewEnvelope={openEnvelope}
            otherTabBlocksUpdate={otherTabBlocksDestructiveAction}
            sessionLossReview={sessionLossReview}
          />
        </div>
        <RehearsalPeerNotice {...rehearsalPeers} />

        <main id="main-content">
          <div hidden={view !== 'overview'}>
            <Overview
              actionIssue={actionIssue}
              actionPending={pendingAction !== null}
              envelopes={envelopes}
              fileReviewBusy={fileReviewState.busy}
              fileReviewEnvelopeIds={fileReviewState.envelopeIds}
              key={`overview-${sessionRevision}`}
              onArm={armPlan}
              onAdvance={advanceStage}
              onCheckIn={checkIn}
              onDisable={() => changeLifecycle('disabled')}
              onPause={() => changeLifecycle('paused')}
              onOpenEnvelope={openEnvelope}
              onRehearse={rehearsePlan}
              onRestart={restartLocalRehearsal}
              onResume={() => changeLifecycle('armed')}
              otherTabBlocksSessionReset={otherTabBlocksDestructiveAction}
              plan={plan}
              sessionLossReview={sessionLossReview}
            />
          </div>
          <div hidden={view !== 'workspace'}>
            <DocumentWorkspace
              envelopes={envelopes}
              key={`workspace-${sessionRevision}`}
              now={runtime.clock.now}
              onFileReviewStateChange={handleFileReviewStateChange}
              onSessionWork={() => setHasSessionWork(true)}
              onSelectEnvelope={setSelectedEnvelopeId}
              onWorkspaceSessionStateChange={handleWorkspaceSessionStateChange}
              selectedEnvelopeId={selectedEnvelopeId}
              sessionEnded={plan.lifecycle === 'disabled'}
              setEnvelopes={setEnvelopes}
            />
          </div>
          <div hidden={view !== 'guide'}>
            <OwnerGuide />
          </div>
        </main>
      </div>

      <p className="visually-hidden" aria-live="polite">
        {announcement}
      </p>
    </div>
  );
}
