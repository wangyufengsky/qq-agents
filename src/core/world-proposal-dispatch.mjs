import { WORLD } from "./world-scope.mjs";
import { DESKTOP_CONVERSATION } from "../home/desktop-decision.mjs";
import { roleRest, roleTurnBusy, subjectInboxEnabled } from "./role-rest.mjs";
import { rhythmStatus } from "./rhythm.mjs";

export const SUBJECT_SOURCE_FEEDBACK_WAKE = "subject-inbox-feedback";
const CHAT = /^(?:group|private):\d+$/;
const RETRY_MS = 30_000;
const queued = new WeakMap();

export function acceptsWorldProposalFeedback(runtime, agent, source) {
  return (
    subjectInboxEnabled(agent) &&
    (source === WORLD ||
      source === DESKTOP_CONVERSATION ||
      CHAT.test(source)) &&
    runtime.writable(agent, source) &&
    (source === WORLD
      ? Boolean(runtime.worldResidents.presence(agent.id))
      : source === DESKTOP_CONVERSATION
        ? Boolean(runtime.desktopVisits?.proposalFeedbackVisit?.(agent.id))
        : runtime.transports.get(agent.connectionId)?.connected === true)
  );
}

function feedbackSources(runtime, agent) {
  return new Set([
    ...(runtime.subjectInbox.worldProposals?.feedbackSources(agent) ?? []),
    ...(runtime.subjectMail?.feedbackSources(agent) ?? []),
  ]);
}

export function worldProposalFeedbackPending(runtime, agent, source) {
  return feedbackSources(runtime, agent).has(source);
}

export function dispatchWorldProposalFeedback(runtime, agent) {
  if (
    (!runtime.subjectInbox.worldProposals && !runtime.subjectMail) ||
    !subjectInboxEnabled(agent) ||
    runtime.closed ||
    runtime.maintenance.active ||
    roleTurnBusy(runtime, agent.id) ||
    roleRest(runtime, agent) ||
    rhythmStatus(runtime, agent, true).state === "sleeping" ||
    runtime.games.busy(agent.backendId)
  )
    return false;

  const now = runtime.now();
  const memory = runtime.memory.bind(agent.id);
  for (const source of feedbackSources(runtime, agent)) {
    if (source === WORLD) continue; // The resident scheduler coalesces these with world signals.
    if (!acceptsWorldProposalFeedback(runtime, agent, source)) continue;
    const state = memory.state(source);
    if (source !== DESKTOP_CONVERSATION && state.pendingWakes?.length) {
      // A regular wake can present the feedback without cutting its inbound batch short.
      if (
        state.wakeDueAt <= now &&
        state.pendingWakes.some(
          ({ reason }) => reason === SUBJECT_SOURCE_FEEDBACK_WAKE,
        )
      )
        return Boolean(runtime.conversations.flush(agent.id, source).started);
      continue;
    }
    const visit =
      source === DESKTOP_CONVERSATION
        ? runtime.desktopVisits.proposalFeedbackVisit(agent.id)
        : undefined;
    if (
      state.worldProposalFeedbackRetryAt > now &&
      state.worldProposalFeedbackVisit === visit
    )
      continue;
    memory.setState(source, {
      ...state,
      worldProposalFeedbackRetryAt: now + RETRY_MS,
      worldProposalFeedbackVisit: visit,
    });
    if (source === DESKTOP_CONVERSATION)
      return runtime.desktopVisits.requestProposalFeedback(agent.id);
    return Boolean(
      runtime.conversations.request(
        agent.id,
        source,
        SUBJECT_SOURCE_FEEDBACK_WAKE,
        {
          immediate: true,
        },
      ).started,
    );
  }
  return false;
}

// Durable feedback was presented successfully. A subsequent message for the
// same source should not have to wait out the failure retry window.
export function confirmSubjectFeedback(runtime, agentId, source) {
  const memory = runtime.memory.bind(agentId);
  const state = memory.state(source);
  if (!state.worldProposalFeedbackRetryAt) return;
  delete state.worldProposalFeedbackRetryAt;
  delete state.worldProposalFeedbackVisit;
  memory.setState(source, state);
}

// The proposal store is authoritative. Rechecks also run on the normal tick, so
// a process exit before this microtask cannot lose a pending review or receipt.
export function requestWorldProposalDispatch(runtime, agentId) {
  if (
    runtime.closed ||
    (!runtime.subjectInbox?.worldProposals && !runtime.subjectMail)
  )
    return;
  let agents = queued.get(runtime);
  if (!agents) queued.set(runtime, (agents = new Set()));
  if (agents.has(agentId)) return;
  agents.add(agentId);
  queueMicrotask(() => {
    agents.delete(agentId);
    if (runtime.closed || runtime.maintenance.active) return;
    const agent = runtime.config.agents.find(({ id }) => id === agentId);
    if (!subjectInboxEnabled(agent) || roleTurnBusy(runtime, agentId)) return;
    try {
      if (
        (runtime.subjectInbox.worldProposals?.pending(agent).length ||
          runtime.subjectMail?.pending(agent).length) &&
        runtime.subjectInbox.dispatch(agent)
      )
        return;
      dispatchWorldProposalFeedback(runtime, agent);
    } catch (error) {
      runtime.diagnostics.report(error, { component: "runtime", agentId });
    }
  });
}
