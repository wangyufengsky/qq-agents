import { dreamDefinitions, dreamTool } from "./dream.mjs";
import { reactionDefinitions, reactionTool } from "./reactions.mjs";
import { groupReadDefinitions, groupReadTool } from "./group-read.mjs";
import { profileDefinitions, profileTool } from "./profile.mjs";
import { qzoneDefinitions, qzoneTool } from "./qzone.mjs";
import { gameDefinitions, gameTool } from "../games/framework/tools.mjs";
import { isDesktopActivity } from "../home/desktop-decision.mjs";
import { videoDefinitions, videoTool } from "../multimodal/video-tools.mjs";
import { definitions } from "./definitions.mjs";
import {
  DESKTOP_ACTIVITY_DECISION,
  DESKTOP_DECISION,
  DESKTOP_HISTORY,
  DESKTOP_ROLE_MAIL,
  DESKTOP_SCREEN_VIEW,
  DESKTOP_NATIVE_CONTROL,
  DESKTOP_BROWSER_CONTROL,
  DESKTOP_BODY_CONTROL,
  FUNCTIONAL_AGENT_RESULT,
  TOOL_NAMES,
  DREAM_STORY,
  DREAM_LIST,
  DREAM_SUBMIT,
} from "./names.mjs";
import { coreHandlers } from "./core-handlers.mjs";
import { recallFromChat } from "../core/memory-recall.mjs";
import { draftDefinitions, draftTool } from "./qq-drafts.mjs";
import { appDefinitions, appTool } from "../apps/tools.mjs";
import { githubDefinitions, githubTool } from "../github/tools.mjs";
import { mindDefinitions, mindTool } from "./mind.mjs";
import { fileDefinitions, fileTool } from "./file-tools.mjs";
import { workspaceDefinitions, workspaceTool } from "./workspace.mjs";
import { projectWorkDefinitions, projectWorkTool } from "./project-work.mjs";
import { savedMediaDefinitions, savedMediaTool } from "./saved-media.mjs";
import { screenshotDefinitions, screenshotTool } from "./screenshots.mjs";
import { legacyDefinitions, legacyTool } from "./legacy.mjs";
import {
  gaiaIntentionDefinitions,
  gaiaIntentionTool,
} from "./gaia-intention.mjs";
import { gaiaDefinitions } from "./gaia-definitions.mjs";
import { gaiaTool } from "./gaia.mjs";
import { gardenDefinitions, gardenTool } from "./garden.mjs";
import { homeDefinitions, homeTool } from "./home.mjs";
import { chatReadingDefinitions, chatReadingTool } from "./chat-reading.mjs";
import { storyDefinitions, storyTool } from "./story-circle.mjs";
import { boardDefinitions, boardTool } from "./board.mjs";

function desktopWorldTool(runtime, ctx, run, options) {
  return ctx.worldTurn
    ? runtime.worldResidents.desktopTool(ctx, run, options)
    : run();
}

// Discovery and dispatch use this same registry. Fail at load time on drift.
const handlers = {
  ...coreHandlers,
  [DESKTOP_ROLE_MAIL]: (runtime, ctx, args) =>
    runtime.desktopRoleMailbox.submit(ctx, args),
  [DESKTOP_HISTORY]: (runtime, ctx, args) =>
    runtime.desktopVisits.history(ctx, args),
  [DESKTOP_BODY_CONTROL]: (runtime, ctx, args) =>
    desktopWorldTool(
      runtime,
      ctx,
      () => runtime.desktopVisits.body.run(ctx, args),
      undefined,
    ),
  [DESKTOP_BROWSER_CONTROL]: (runtime, ctx, args) =>
    desktopWorldTool(
      runtime,
      ctx,
      () => runtime.desktopVisits.browser.run(ctx, args),
      { name: DESKTOP_BROWSER_CONTROL, operation: args.action, args },
    ),
  [DESKTOP_NATIVE_CONTROL]: (runtime, ctx, args) =>
    desktopWorldTool(
      runtime,
      ctx,
      () => runtime.desktopVisits.native.run(ctx, args),
      { name: DESKTOP_NATIVE_CONTROL, operation: args.type, args },
    ),
  [DESKTOP_SCREEN_VIEW]: (runtime, ctx) => {
    const access =
      ctx.desktopUnified || ctx.worldTurn
        ? runtime.desktopVisits.fullDesktop
        : runtime.desktopVisits.screen;
    if (!access) throw Error("DESKTOP_SCREEN_UNAVAILABLE");
    return desktopWorldTool(runtime, ctx, () => access.view(ctx), {
      name: DESKTOP_SCREEN_VIEW,
    });
  },
  memory_recall: recallFromChat,
  [DESKTOP_ACTIVITY_DECISION]: (_runtime, ctx, args) => {
    if (
      ctx.runtimeKind !== "desktop" ||
      (!ctx.desktopUnified && !isDesktopActivity(ctx.conversation))
    )
      throw Error("TOOL_DISABLED");
    return ctx.desktopDecision(args);
  },
  [DESKTOP_DECISION]: (_runtime, ctx, args) => {
    if (ctx.runtimeKind !== "desktop") throw Error("TOOL_DISABLED");
    return ctx.desktopDecision(args);
  },
  [FUNCTIONAL_AGENT_RESULT]: (runtime, ctx, args) => {
    runtime.validateFunctionalEvidence(ctx, args.evidenceIds);
    if (args.contribution) runtime.assertSafeOutput(ctx, args.contribution);
    return runtime.functionalDelegation.submit(ctx, args);
  },
  protected_work_submit: (runtime, ctx, args) =>
    runtime.protectedWork.submit(ctx, args),
};
for (const [group, dispatch] of [
  [appDefinitions, appTool],
  [videoDefinitions, videoTool],
  [gameDefinitions, gameTool],
  [reactionDefinitions, reactionTool],
  [groupReadDefinitions, groupReadTool],
  [profileDefinitions, profileTool],
  [qzoneDefinitions, qzoneTool],
  [githubDefinitions, githubTool],
  [mindDefinitions, mindTool],
  [fileDefinitions, fileTool],
  [workspaceDefinitions, workspaceTool],
  [projectWorkDefinitions, projectWorkTool],
  [savedMediaDefinitions, savedMediaTool],
  [screenshotDefinitions, screenshotTool],
  [legacyDefinitions, legacyTool],
  [draftDefinitions, draftTool],
  [dreamDefinitions, dreamTool],
  [boardDefinitions, boardTool],
  [homeDefinitions, homeTool],
  [gaiaDefinitions, gaiaTool],
  [gaiaIntentionDefinitions, gaiaIntentionTool],
  [gardenDefinitions, gardenTool],
  [storyDefinitions, storyTool],
  [chatReadingDefinitions, chatReadingTool],
])
  for (const name of Object.keys(group)) {
    if (Object.hasOwn(handlers, name)) throw Error("DUPLICATE_TOOL_HANDLER");
    handlers[name] = (runtime, ctx, args) => dispatch(runtime, ctx, name, args);
  }
const registeredNames = [
  DREAM_STORY,
  DREAM_LIST,
  DREAM_SUBMIT,
  ...TOOL_NAMES,
  FUNCTIONAL_AGENT_RESULT,
  DESKTOP_ACTIVITY_DECISION,
  DESKTOP_DECISION,
];
if (
  new Set(registeredNames).size !== registeredNames.length ||
  registeredNames.length !== Object.keys(definitions).length ||
  registeredNames.some((name) => !Object.hasOwn(definitions, name)) ||
  Object.keys(handlers).length !== Object.keys(definitions).length ||
  Object.keys(definitions).some((name) => typeof handlers[name] !== "function")
)
  throw Error("TOOL_REGISTRY_MISMATCH");
export const registry = Object.freeze(
  Object.fromEntries(
    Object.entries(definitions).map(([name, [description, schema]]) => [
      name,
      Object.freeze({ description, schema, handler: handlers[name] }),
    ]),
  ),
);
