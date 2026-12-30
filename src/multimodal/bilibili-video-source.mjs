import { bilibiliCues } from "./video-subtitles.mjs";
import { validateFetchUrl } from "../../vendor/social-reader/safe-fetch.js";
import { parseCards } from "../apps/cards.mjs";
import { publicUrl, requestAppUrl } from "../apps/urls.mjs";
import { downloadFile, validateWithSignal } from "./download.mjs";

const hosts = new Set(["www.bilibili.com", "m.bilibili.com", "bilibili.com"]);
const videoId = /^\/(?:video)\/(BV[A-Za-z0-9]{10}|av[1-9]\d{0,17})\/?$/;
const maxBytes = 192 * 1024 * 1024;
const maxDurationSeconds = 60 * 60;

function share(value) {
  const url = publicUrl(value);
  const part = url.searchParams.get("p") || "1";
  if (!/^[1-9]\d{0,3}$/.test(part)) throw Error("VIDEO_SOURCE_DENIED");
  const short = url.hostname === "b23.tv";
  const id = hosts.has(url.hostname) && videoId.exec(url.pathname)?.[1];
  if (!id && !(short && /^\/[A-Za-z0-9]{1,24}\/?$/.test(url.pathname)))
    throw Error("VIDEO_SOURCE_DENIED");
  const canonical = new URL(
    id
      ? `https://www.bilibili.com/video/${id}`
      : `https://b23.tv${url.pathname}`,
  );
  if (part !== "1") canonical.searchParams.set("p", part);
  return { url: canonical.href, id, part: Number(part) };
}

export function videoLinks(row) {
  return [
    ...new Set(
      parseCards(JSON.parse(row.payload).segments).flatMap(({ url }) => {
        if (!url) return [];
        try {
          return [share(url).url];
        } catch {
          return [];
        }
      }),
    ),
  ];
}

export async function resolveVideo(raw, signal, current) {
  const initial = share(raw);
  let next = initial;
  for (let i = 0; i < 5; i++) {
    current();
    if (next.id)
      return {
        ...next,
        part: initial.part === 1 ? next.part : initial.part,
      };
    const checked = await validateWithSignal(
      next.url,
      validateFetchUrl,
      signal,
    );
    const { redirect } = await requestAppUrl(checked.url, checked.addresses, {
      signal,
    });
    if (!redirect) break;
    next = share(new URL(redirect, next.url).href);
  }
  throw Error("VIDEO_SOURCE_DENIED");
}

const fixedHeaders = {
  "user-agent": "Mozilla/5.0",
  referer: "https://www.bilibili.com/",
};

async function getJson(endpoint, params, signal, current) {
  const url =
    "https://api.bilibili.com" + endpoint + "?" + new URLSearchParams(params);
  const { buffer } = await downloadFile(
    url,
    { signal, maxBytes: 1024 * 1024 },
    {
      validate(raw) {
        current();
        if (raw !== url) throw Error("VIDEO_SOURCE_DENIED");
        return validateFetchUrl(raw);
      },
      headers: fixedHeaders,
    },
  );
  const result = JSON.parse(buffer);
  if (result.code !== 0 || !result.data)
    throw Error("VIDEO_SOURCE_UNAVAILABLE");
  return result.data;
}

function tracks(stream) {
  return [
    stream.baseUrl ?? stream.base_url,
    ...(stream.backupUrl ?? stream.backup_url ?? []),
  ]
    .filter(Boolean)
    .slice(0, 3);
}

async function downloadTrack(stream, file, { signal, current, maxBytes }) {
  let cause;
  for (const candidate of tracks(stream)) {
    current();
    try {
      await downloadFile(
        candidate,
        { signal, maxBytes, destination: file },
        {
          validate(raw) {
            current();
            return validateFetchUrl(raw);
          },
          headers: { ...fixedHeaders, range: "bytes=0-" },
          allowFullRange: true,
        },
      );
      current();
      return;
    } catch (error) {
      signal.throwIfAborted();
      if (error.message === "FILE_TOO_LARGE")
        throw Error("VIDEO_LIMIT", { cause: error });
      cause = error;
    }
  }
  throw Error("VIDEO_SOURCE_UNAVAILABLE", { cause });
}

export function bilibiliVideoStreams(streams, seconds) {
  const shortEdge = ({ width, height }) => Math.min(width, height);
  const valid = (streams ?? []).filter(
    (stream) =>
      shortEdge(stream) > 0 &&
      shortEdge(stream) <= 480 &&
      stream.bandwidth > 0 &&
      /^(avc1|hev1|hvc1|av01)\./.test(stream.codecs),
  );
  const fits = ({ bandwidth }) => (bandwidth * seconds) / 8 <= maxBytes;
  return valid.sort(
    (a, b) =>
      Number(fits(b)) - Number(fits(a)) ||
      (fits(a) ? shortEdge(b) - shortEdge(a) : 0) ||
      a.bandwidth - b.bandwidth,
  );
}

export async function fetchBilibiliSubtitles(
  part,
  duration,
  signal,
  current,
  signedInTracks,
) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
  try {
    const info = await getJson("/x/player/wbi/v2", part, deadline, current);
    let list = info.subtitle?.subtitles;
    if (
      signedInTracks &&
      info.need_login_subtitle === true &&
      (!Array.isArray(list) || !list.some((item) => item?.subtitle_url))
    ) {
      current();
      list = await signedInTracks(part, deadline);
      current();
    }
    if (!Array.isArray(list)) return [];
    const candidates = list
      .slice(0, 24)
      .filter(
        (item) => typeof item?.subtitle_url === "string" && item.subtitle_url,
      );
    const preference = ({ lan, ai_type }) =>
      (/^(?:ai-)?zh(?:-|$)/i.test(lan || "") ? 0 : 2) +
      Number(ai_type === 1 || String(lan).startsWith("ai-"));
    candidates.sort((a, b) => preference(a) - preference(b));
    let loaded = false;
    let failure;
    for (const track of candidates.slice(0, 3)) {
      deadline.throwIfAborted();
      try {
        const raw = new URL(track.subtitle_url, "https://www.bilibili.com/");
        // Legacy manual-subtitle URLs may advertise HTTP even though the CDN serves HTTPS.
        if (raw.protocol === "http:") raw.protocol = "https:";
        const { buffer } = await downloadFile(
          raw.href,
          { signal: deadline, maxBytes: 1024 * 1024 },
          {
            validate(value) {
              current();
              const url = publicUrl(value);
              if (
                url.protocol !== "https:" ||
                ![
                  "aisubtitle.hdslb.com",
                  "i0.hdslb.com",
                  "i1.hdslb.com",
                  "i2.hdslb.com",
                ].includes(url.hostname) ||
                !/^\/bfs\/(?:subtitle|ai_subtitle)\//.test(url.pathname)
              )
                throw Error("VIDEO_SOURCE_DENIED");
              return validateFetchUrl(value);
            },
            headers: fixedHeaders,
          },
        );
        const body = JSON.parse(buffer.toString("utf8"));
        if (!Array.isArray(body?.body))
          throw Error("VIDEO_SUBTITLE_UNAVAILABLE");
        const cues = bilibiliCues(body, duration);
        loaded = true;
        if (cues.length) return cues;
      } catch (error) {
        deadline.throwIfAborted();
        failure = error;
      }
    }
    if (!loaded && failure) throw failure;
    return [];
  } catch (error) {
    signal.throwIfAborted();
    throw Error(
      deadline.aborted
        ? "VIDEO_SUBTITLE_TIMEOUT"
        : "VIDEO_SUBTITLE_UNAVAILABLE",
      { cause: error },
    );
  }
}

export async function fetchBilibiliVideo(raw, file, signal, current) {
  try {
    const { id, part } = await resolveVideo(raw, signal, current);
    const key = id.startsWith("BV") ? { bvid: id } : { aid: id.slice(2) };
    const pages = await getJson("/x/player/pagelist", key, signal, current);
    const page = pages?.find(({ page }) => page === part);
    if (!Number.isSafeInteger(page?.cid))
      throw Error("VIDEO_SOURCE_UNAVAILABLE");
    if (
      !Number.isFinite(page.duration) ||
      page.duration <= 0 ||
      page.duration > maxDurationSeconds
    )
      throw Error("VIDEO_LIMIT");
    const play = await getJson(
      "/x/player/playurl",
      {
        ...key,
        cid: page.cid,
        qn: 32,
        fnval: 16,
      },
      signal,
      current,
    );
    const streams = bilibiliVideoStreams(play.dash?.video, page.duration);
    if (!streams.length) throw Error("VIDEO_SOURCE_UNAVAILABLE");
    for (const [index, stream] of streams.entries()) {
      try {
        await downloadTrack(stream, file, { signal, current, maxBytes });
        break;
      } catch (error) {
        // A denser encoding may exceed the byte budget even when a smaller
        // rendition of the same part fits. Reuse the same capped download.
        if (error.message !== "VIDEO_LIMIT" || index === streams.length - 1)
          throw error;
      }
    }
    const audio = Array.isArray(play.dash?.audio)
      ? play.dash.audio
          .filter(({ codecs }) => /^mp4a\./.test(codecs))
          .sort((a, b) => a.bandwidth - b.bandwidth)[0]
      : undefined;
    return {
      part: { ...key, cid: page.cid },
      ...(audio && {
        fetchAudio: (target, signal, current) =>
          downloadTrack(audio, target, {
            signal,
            current,
            maxBytes: 24 * 1024 * 1024,
          }),
      }),
    };
  } catch (error) {
    signal.throwIfAborted();
    current();
    if (
      [
        "VIDEO_LIMIT",
        "VIDEO_SOURCE_DENIED",
        "APP_PERMISSION_DISABLED",
        "APP_RESTRICTED_CONTEXT",
        "APP_OUTSIDE_HOURS",
        "PROTECTED_WORK_OUTBOUND_DENIED",
        "VIDEO_SOURCE_UNAVAILABLE",
      ].includes(error.message)
    )
      throw error;
    throw Error("VIDEO_SOURCE_UNAVAILABLE", { cause: error });
  }
}
