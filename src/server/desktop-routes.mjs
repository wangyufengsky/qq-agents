// @ts-check
import { z } from "zod";
import { desktopHabitatView } from "../gaia/client-view.mjs";
import { MAX_DESKTOP_ATTACHMENT_BODY } from "../home/desktop-attachments.mjs";
import { MAX_DESKTOP_CAPTURE_WIRE_BYTES } from "../home/desktop-capture-protocol.mjs";
import { desktopGarden } from "../home/desktop-garden.mjs";
import { MAX_DESKTOP_NATIVE_BODY } from "../home/desktop-native.mjs";
import { MAX_DESKTOP_SCREEN_BODY } from "../home/desktop-screen.mjs";
import { body, equal } from "./http-helpers.mjs";

const DESKTOP_POST_ENDPOINTS = new Set([
  "/api/desktop-home/habitat",
  "/api/desktop-home/garden",
  "/api/desktop-home/status-card",
  "/api/desktop-home/observation-review",
  "/api/desktop-home/observation-verify",
  "/api/desktop-home/attachment",
  "/api/desktop-home/shared-image",
  "/api/desktop-home/personal-drop",
  "/api/desktop-home/personal-history",
  "/api/desktop-home/video",
  "/api/desktop-home/screen-result",
  "/api/desktop-home/desktop-capture-result",
  "/api/desktop-home/screen-claim",
  "/api/desktop-home/native-result",
  "/api/desktop-home/native-claim",
  "/api/desktop-home/body-claim",
  "/api/desktop-home/body-result",
]);

/** @param {any} srv @param {any} reqCtx */
export async function handleDesktopRoutes(srv, reqCtx) {
  const { runtime, token, desktopKey, desktopLauncher } = srv;
  const { req, res, url, send, deny, readBody, localDesktop, desktopStatus } =
    reqCtx;

  if (url.pathname === "/api/desktop-home/events") {
    if (req.method !== "GET") return deny("METHOD", 405);
    const local = localDesktop();
    if (!local || !equal(req.headers["x-desktop-home-token"], desktopKey))
      return deny("UNAUTHORIZED", 401);
    if (srv.isStopping() || runtime.closed) throw Error("RUNTIME_CLOSING");
    const client = url.searchParams.get("client");
    const host = runtime.desktopVisits;
    const epoch = url.searchParams.get("roomEpoch");
    let started = false;
    /** @param {string} payload @param {boolean} [close] */
    const subscriber = (payload, close) => {
      if (!started) {
        started = true;
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
      }
      if (!res.destroyed) {
        if (res.writableLength > 256 * 1024) {
          res.destroy();
          return;
        }
        res.write(`data: ${payload}\n\n`);
        if (close) res.end();
      }
    };
    if (!host.subscribe(client, epoch, subscriber))
      return deny("DESKTOP_CONNECTION_FAILED", 409);
    res.on("close", () => host.unsubscribe(client, epoch, subscriber));
    return true;
  }
  if (url.pathname === "/api/desktop-home/heartbeat") {
    if (req.method !== "POST") return deny("METHOD", 405);
    const local = localDesktop();
    if (!local || !equal(req.headers["x-desktop-home-token"], desktopKey))
      return deny("UNAUTHORIZED", 401);
    const input = await body(req, 48 * 1024);
    if (input.action !== "sync") throw Error("INVALID_REQUEST");
    if (srv.isStopping() || runtime.closed) throw Error("RUNTIME_CLOSING");
    return send(
      runtime.desktopVisits.command(input, {
        heartbeat: true,
        epoch: req.headers["x-desktop-room-epoch"],
      }),
    );
  }
  if (url.pathname === "/api/desktop-home/client") {
    if (req.method !== "POST") return deny("METHOD", 405);
    const local = localDesktop();
    if (!local || !equal(req.headers["x-desktop-home-token"], desktopKey))
      return deny("UNAUTHORIZED", 401);
    // An existing desktop client can renew its lease while turns drain.
    // The desktop host closes admission until maintenance ends.
    const input = await body(req, 48 * 1024);
    if (srv.isStopping() || runtime.closed) throw Error("RUNTIME_CLOSING");
    const state = runtime.desktopVisits.command(input, {
      instance: req.headers["x-desktop-instance"],
      worldDoorProtocol:
        req.headers["x-desktop-world-door"] === "1" ? 1 : undefined,
    });
    if (state.room && !state.desktopUpgradeRequired)
      desktopLauncher?.connected();
    return send(state);
  }
  if (DESKTOP_POST_ENDPOINTS.has(url.pathname)) {
    if (req.method !== "POST") return deny("METHOD", 405);
    const local = localDesktop();
    if (!local || !equal(req.headers["x-desktop-home-token"], desktopKey))
      return deny("UNAUTHORIZED", 401);
    if (url.pathname.endsWith("/shared-image"))
      return send(
        await runtime.desktopVisits.sharedImage(await readBody(2048)),
      );
    if (url.pathname.endsWith("/habitat"))
      return send(desktopHabitatView(runtime, await readBody(1024)));
    if (url.pathname.endsWith("/garden"))
      return send(await desktopGarden(runtime, await readBody(8192)));
    if (url.pathname.endsWith("/status-card"))
      return send(runtime.desktopVisits.statusCards.open(await readBody(1024)));
    if (url.pathname.endsWith("/personal-history"))
      return send(runtime.desktopVisits.personal.history(await readBody(1024)));
    if (url.pathname.endsWith("/personal-drop"))
      return send(
        await runtime.desktopVisits.personal.drop(
          await readBody(MAX_DESKTOP_ATTACHMENT_BODY + 16 * 1024),
        ),
      );
    if (url.pathname.endsWith("/video"))
      return send(await runtime.desktopVisits.attachVideo(req.headers, req));
    if (url.pathname.endsWith("/observation-review"))
      return send(
        runtime.desktopVisits.observation.review(await readBody(1024)),
      );
    if (url.pathname.endsWith("/observation-verify"))
      return send(
        runtime.desktopVisits.observation.verifyResult(await readBody(512)),
      );
    if (url.pathname.endsWith("/screen-claim"))
      return send(runtime.desktopVisits.screen.claim(await readBody(512)));
    if (url.pathname.endsWith("/desktop-capture-result"))
      return send(
        runtime.desktopVisits.fullDesktop.receive(
          await readBody(MAX_DESKTOP_CAPTURE_WIRE_BYTES),
        ),
      );
    if (url.pathname.endsWith("/screen-result")) {
      const input = await readBody(MAX_DESKTOP_SCREEN_BODY);
      return send(runtime.desktopVisits.screen.receive(input));
    }
    if (url.pathname.endsWith("/native-result")) {
      const input = await readBody(MAX_DESKTOP_NATIVE_BODY);
      return send(runtime.desktopVisits.native.receive(input));
    }
    if (url.pathname.endsWith("/body-claim"))
      return send(runtime.desktopVisits.body.claim(await readBody(512)));
    if (url.pathname.endsWith("/body-result"))
      return send(
        runtime.desktopVisits.body.receive(await readBody(16 * 1024)),
      );
    if (url.pathname.endsWith("/native-claim")) {
      const input = await readBody(512);
      return send(runtime.desktopVisits.native.claim(input));
    }
    const input = await readBody(MAX_DESKTOP_ATTACHMENT_BODY);
    return send(await runtime.desktopVisits.attach(input));
  }
  if (url.pathname === "/api/desktop-home/observation-summaries") {
    if (req.method !== "POST") return deny("METHOD", 405);
    const local = localDesktop();
    if (!local || !equal(req.headers["x-admin-token"], token))
      return deny("UNAUTHORIZED", 401);
    return send(
      runtime.desktopVisits.observation.transfer(await readBody(1024 * 1024)),
    );
  }
  if (url.pathname === "/api/desktop-home/message") {
    if (req.method !== "POST") return deny("METHOD", 405);
    if (!equal(req.headers["x-admin-token"], token))
      return deny("UNAUTHORIZED", 401);
    if (srv.isStopping() || runtime.closed) throw Error("RUNTIME_CLOSING");
    return send({
      worldReceipt: runtime.desktopVisits.sendWorldMessage(
        await readBody(8192),
      ),
    });
  }
  if (url.pathname === "/api/desktop-home") {
    if (!equal(req.headers["x-admin-token"], token))
      return deny("UNAUTHORIZED", 401);
    const launcher = localDesktop() ? desktopLauncher : undefined;
    const desktop = runtime.desktopVisits;
    if (req.method === "GET") return send(desktopStatus());
    if (req.method !== "POST") return deny("METHOD", 405);
    const input = z
      .object({ enabled: z.boolean() })
      .strict()
      .safeParse(await readBody(512));
    if (!input.success) throw Error("INVALID_REQUEST");
    const { enabled } = input.data;
    if (enabled && launcher && !desktop.available())
      throw Error("DESKTOP_VISIT_UNAVAILABLE");
    if (enabled !== desktop.configured()) {
      await runtime.changeConfig(
        {
          ...runtime.config,
          desktopHome: { ...runtime.config.desktopHome, enabled },
        },
        runtime.configStore.revision,
      );
    }
    if (!desktop.configured()) desktopLauncher?.cancel();
    else if (enabled && desktop.available() && !desktop.connected()) {
      const port = srv.serverPort();
      if (port !== undefined) launcher?.open(port);
    }
    return send(desktopStatus());
  }
  return false;
}
