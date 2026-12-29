import { createSatori } from "./llbot-satori.mjs";
import { QQChannel } from "./qq-channel.mjs";
import { readGroupGateway } from "./group-read.mjs";
import {
  isSequence,
  validTime,
  isUin,
  milkySegments,
  normalizeMilkyEvent,
  resourceId,
} from "./milky-events.mjs";
import {
  compareProof,
  contentProof,
  milkyPeer,
  milkyRefusal,
  outgoingSegments,
  sequence,
  uin,
} from "./milky-content.mjs";

const text = (value) =>
  typeof value === "string" ? value.slice(0, 200) : null;
const version = (value) =>
  typeof value === "string" && /^[\w.+-]{1,40}$/.test(value) ? value : null;
const base64 = (buffer) => "base64://" + buffer.toString("base64");
const confirmed = () => ({ confirmed: true });

export class Milky extends QQChannel {
  #echoes = new Map();
  #waiting = new Map();

  constructor(config, options) {
    super(config, options);
    this.on("status", () => this.configureSatori(this.config.satori));
  }
  configureSatori(options) {
    this.config = { ...this.config, satori: options };
    this.satori?.close();
    this.satori =
      this.connected && this.gatewayInfo?.accountMatches && options
        ? createSatori(this.config.accountId, options, this.fetch)
        : undefined;
    // Method presence is part of the capability check for timers and approved drafts.
    this.qzoneRecent = this.satori?.qzoneRecent;
    this.peerQzoneRecent = this.satori?.peerQzoneRecent;
    this.qzonePost = this.satori?.qzonePost;
    this.collectSticker = this.satori?.collectSticker;
    this.setTyping = this.satori?.setTyping;
  }
  close() {
    super.close();
    this.stickerEntries = undefined;
    if (this.satori) this.configureSatori(this.config.satori);
  }
  baseUrl() {
    return this.config.httpUrl.replace(/\/+$/, "");
  }
  eventUrl() {
    return this.baseUrl().replace(/^http:/, "ws:") + "/event";
  }
  reportsOffline(raw) {
    return raw.event_type === "bot_offline";
  }
  #stop(code) {
    this.close();
    this.emit("fault", code);
    this.emit("status");
    throw milkyRefusal(code);
  }
  async #request(
    action,
    params = {},
    { timeoutMs = 10000, signal, maxBytes = 2 * 1024 * 1024 } = {},
  ) {
    if (!this.config.tokenEnv || !process.env[this.config.tokenEnv])
      this.#stop("MILKY_TOKEN_ENV_MISSING");
    const deadline = AbortSignal.timeout(timeoutMs);
    const abort = signal ? AbortSignal.any([deadline, signal]) : deadline;
    let response;
    try {
      response = await this.fetch(this.baseUrl() + "/api/" + action, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(params),
        signal: abort,
        redirect: "error",
      });
    } catch (cause) {
      abort.throwIfAborted();
      throw Error("MILKY_UNREACHABLE", { cause });
    }
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      if ([401, 403].includes(response.status)) this.#stop("MILKY_AUTH_FAILED");
      if (response.status === 404)
        throw milkyRefusal("MILKY_REJECTED", "ACTION_UNSUPPORTED");
      throw Error("MILKY_HTTP_ERROR");
    }
    let bytes = 0;
    const chunks = [];
    for await (const chunk of response.body ?? []) {
      bytes += chunk.length;
      if (bytes > maxBytes) throw Error("MILKY_RESPONSE_TOO_LARGE");
      chunks.push(Buffer.from(chunk));
    }
    abort.throwIfAborted();
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      // Do not attach a parser error that can contain gateway data.
      throw Error("MILKY_INVALID_RESPONSE");
    }
    if (body?.status === "failed") {
      if (body.retcode === 401) this.#stop("MILKY_AUTH_FAILED");
      if ([-400, -404].includes(body.retcode))
        throw milkyRefusal("MILKY_REJECTED");
      // Handler failures (including timeouts) can occur after dispatch.
      throw Error("MILKY_HTTP_ERROR");
    }
    if (
      body?.status !== "ok" ||
      body.retcode !== 0 ||
      !body.data ||
      typeof body.data !== "object" ||
      Array.isArray(body.data)
    )
      throw Error("MILKY_INVALID_RESPONSE");
    return body.data;
  }
  async status() {
    const impl = await this.#request("get_impl_info");
    if (
      !/^1\.3(?:\.\d+)?$/.test(impl.milky_version) ||
      !version(impl.impl_name) ||
      !version(impl.impl_version)
    )
      throw Error("MILKY_VERSION_UNSUPPORTED");
    this.gatewayInfo = {
      implementation: impl.impl_name,
      implementationVersion: impl.impl_version,
      protocolVersion: impl.milky_version,
      accountMatches: false,
    };
    const login = await this.#request("get_login_info");
    if (!isUin(login.uin) || String(login.uin) !== this.config.accountId)
      this.#stop("QQ_ACCOUNT_MISMATCH");
    this.gatewayInfo.accountMatches = true;
    // This API has no positive "QQ online" field.
    return { ...this.gatewayInfo, online: null, good: true };
  }
  async assertFriend(conversation, signal) {
    const { id, group } = milkyPeer(conversation);
    if (group) return;
    const result = await this.#request(
      "get_friend_info",
      { user_id: id, no_cache: true },
      { signal, maxBytes: 65536 },
    ).catch((error) => {
      if (error.message === "MILKY_REJECTED")
        throw milkyRefusal("MILKY_FRIEND_REQUIRED");
      throw error;
    });
    if (result.friend?.user_id !== id)
      throw milkyRefusal("MILKY_FRIEND_REQUIRED");
  }
  async #submit(conversation, message, proof) {
    const { group, params } = milkyPeer(conversation);
    const result = await this.#request(
      group ? "send_group_message" : "send_private_message",
      { ...params, message },
      { timeoutMs: 30000 },
    );
    if (!isSequence(result.message_seq) || !validTime(result.time))
      throw Error("DELIVERY_UNCONFIRMED");
    return {
      messageId: String(result.message_seq),
      gatewayTime: result.time,
      ...(proof && { proof }),
    };
  }
  send(conversation, segments) {
    const message = outgoingSegments(segments, milkyPeer(conversation).group);
    return this.#submit(
      conversation,
      message,
      segments.every((s) => s.type === "text") ? null : contentProof(segments),
    );
  }
  sendForward(conversation, nodes) {
    const { group } = milkyPeer(conversation);
    const messages = nodes.map(({ data }) => {
      if (!Array.isArray(data.content))
        throw milkyRefusal("MILKY_UNSUPPORTED_SEGMENT");
      return {
        user_id: uin(data.uin),
        sender_name: data.name,
        segments: outgoingSegments(data.content, group),
      };
    });
    return this.#submit(
      conversation,
      [{ type: "forward", data: { messages } }],
      contentProof(
        [{ type: "forward" }],
        nodes.map((n) => ({ message: n.data.content })),
      ),
    );
  }
  async sendFile(conversation, buffer, name) {
    const { group, params } = milkyPeer(conversation);
    const result = await this.#request(
      group ? "upload_group_file" : "upload_private_file",
      { ...params, file_uri: base64(buffer), file_name: name },
      { timeoutMs: 120000 },
    );
    if (!resourceId(result.file_id)) throw Error("DELIVERY_UNCONFIRMED");
    return { confirmed: true, fileId: result.file_id };
  }
  // An early echo must not wait for a send chain which is waiting for it.
  // Keep only the proof and opaque forward reference, never message contents.
  observeOwn(event) {
    const key = event.conversation + "|" + event.messageId;
    this.#echoes.set(key, {
      proof: contentProof(event.segments),
      time: Date.parse(event.occurredAt) / 1000,
    });
    for (const notify of this.#waiting.get(key) ?? [])
      notify(this.#echoes.get(key));
    if (this.#echoes.size > 64)
      this.#echoes.delete(this.#echoes.keys().next().value);
  }
  async verifyReceipt(conversation, receipt, echo) {
    const key = conversation + "|" + receipt.messageId;
    const matches = (item) =>
      item?.proof.digest === receipt.proof.digest &&
      item.time === receipt.gatewayTime;
    if (matches(this.#echoes.get(key))) return { verified: true };
    if (echo) return this.#readback(conversation, receipt, echo);
    const verified = Promise.withResolvers();
    const listeners = this.#waiting.get(key) ?? new Set();
    const observe = (evidence) => {
      if (matches(evidence)) verified.resolve({ verified: true });
    };
    listeners.add(observe);
    this.#waiting.set(key, listeners);
    const controller = new AbortController();
    try {
      return await Promise.race([
        verified.promise,
        this.#readback(conversation, receipt, null, controller.signal),
      ]);
    } finally {
      controller.abort();
      listeners.delete(observe);
      if (!listeners.size) this.#waiting.delete(key);
    }
  }
  async #readback(conversation, receipt, echo, signal) {
    const pending = { verified: false, reason: "MILKY_CONTENT_UNVERIFIED" };
    const { group, id } = milkyPeer(conversation);
    try {
      const event =
        echo ??
        normalizeMilkyEvent(
          {
            self_id: uin(this.config.accountId),
            event_type: "message_receive",
            data: (
              await this.#request(
                "get_message",
                {
                  message_scene: group ? "group" : "friend",
                  peer_id: id,
                  message_seq: sequence(receipt.messageId),
                },
                { timeoutMs: 5000, signal },
              )
            ).message,
          },
          this.config,
        );
      if (
        !event ||
        event.kind !== "message.received" ||
        event.senderId !== this.config.accountId ||
        event.conversation !== conversation ||
        event.messageId !== receipt.messageId ||
        Date.parse(event.occurredAt) / 1000 !== receipt.gatewayTime
      )
        return pending;
      const forward = event.segments.find((s) => s.type === "forward");
      const nodes =
        forward && receipt.proof.types.includes("forward")
          ? (await this.readForward(forward.data.id, signal)).messages
          : undefined;
      return compareProof(receipt.proof, event.segments, nodes);
    } catch {
      return pending;
    }
  }
  async recall(messageId, conversation) {
    const { group, params } = milkyPeer(conversation);
    await this.#request(
      group ? "recall_group_message" : "recall_private_message",
      { ...params, message_seq: sequence(messageId) },
    );
    return confirmed();
  }
  async react(messageId, faceId, conversation) {
    const { group, params } = milkyPeer(conversation);
    if (!group) throw milkyRefusal("MILKY_REJECTED", "ACTION_UNSUPPORTED");
    await this.#request("send_group_message_reaction", {
      ...params,
      message_seq: sequence(messageId),
      reaction: String(faceId),
      reaction_type: "face",
      is_add: true,
    });
    return confirmed();
  }
  async poke(conversation, userId) {
    const { group, id } = milkyPeer(conversation);
    const user_id = uin(userId);
    if (!group && id !== user_id) throw milkyRefusal("INVALID_TARGET");
    await this.#request(group ? "send_group_nudge" : "send_friend_nudge", {
      user_id,
      ...(group && { group_id: id }),
    });
    return confirmed();
  }
  async member(groupId, userId) {
    const group_id = uin(groupId),
      user_id = uin(userId);
    const { member } = await this.#request(
      "get_group_member_info",
      { group_id, user_id, no_cache: true },
      { maxBytes: 65536 },
    );
    if (member?.group_id !== group_id || member.user_id !== user_id)
      throw Error("PEER_PROFILE_IDENTITY_MISMATCH");
    return member;
  }
  async readGroupData(kind, groupId, options) {
    const info = kind === "info";
    const response = await this.#request(
      info ? "get_group_info" : "get_group_member_list",
      { group_id: uin(groupId), no_cache: true },
      options,
    );
    return info ? response.group : response.members;
  }
  groupInfo(args) {
    return readGroupGateway(this, "info", args);
  }
  groupMembers(args) {
    return readGroupGateway(this, "members", args);
  }
  async peerProfile({ userId, groupId }) {
    if (!groupId) {
      await this.assertFriend("private:" + userId);
      return { userId, ...(await this.profile(userId)) };
    }
    const member = await this.member(groupId, userId);
    return {
      userId,
      groupId,
      nickname: text(member.nickname),
      signature: null,
      card: text(member.card),
      title: text(member.title),
      role: ["owner", "admin", "member"].includes(member.role)
        ? member.role
        : null,
    };
  }
  async profile(userId = this.config.accountId) {
    const own = await this.#request(
      "get_user_profile",
      { user_id: uin(userId) },
      { maxBytes: 65536 },
    );
    if (typeof own.nickname !== "string") throw Error("MILKY_INVALID_RESPONSE");
    return { nickname: text(own.nickname), signature: text(own.bio) };
  }
  async updateProfile({ nickname, signature, image }) {
    const [action, params] =
      nickname !== undefined
        ? ["set_nickname", { new_nickname: nickname }]
        : signature !== undefined
          ? ["set_bio", { new_bio: signature }]
          : ["set_avatar", { uri: base64(image) }];
    await this.#request(action, params, { timeoutMs: 30000 });
    return confirmed();
  }
  async stickers() {
    const result = await this.#request("get_custom_face_url_list");
    if (
      !Array.isArray(result.urls) ||
      !result.urls.every((url) => typeof url === "string")
    )
      throw Error("MILKY_INVALID_RESPONSE");
    return result.urls;
  }
  async readForward(id, signal) {
    if (!resourceId(id)) throw Error("MILKY_INVALID_RESPONSE");
    const { messages } = await this.#request(
      "get_forwarded_messages",
      {
        forward_id: id,
      },
      { signal },
    );
    if (!Array.isArray(messages)) throw Error("MILKY_INVALID_RESPONSE");
    return {
      messages: messages.map((node) => {
        const message = milkySegments(node.segments);
        if (!message || !validTime(node.time))
          throw Error("MILKY_INVALID_RESPONSE");
        return {
          message,
          sender: { nickname: text(node.sender_name) },
          time: node.time,
        };
      }),
    };
  }
  async mediaUrl(id, signal) {
    if (!resourceId(id)) throw Error("MILKY_INVALID_RESPONSE");
    const { url } = await this.#request(
      "get_resource_temp_url",
      { resource_id: id },
      { signal, maxBytes: 65536 },
    );
    if (typeof url !== "string" || !/^https?:\/\//i.test(url))
      throw Error("MILKY_INVALID_RESPONSE");
    return url;
  }
  async fileUrl(conversation, fileId, hash, self, signal) {
    const { group, params } = milkyPeer(conversation);
    if (!resourceId(fileId) || (!group && !resourceId(hash)))
      throw Error("FILE_DOWNLOAD_UNAVAILABLE");
    const result = await this.#request(
      group ? "get_group_file_download_url" : "get_private_file_download_url",
      {
        ...params,
        file_id: fileId,
        ...(!group && { file_hash: hash, is_self_send: self }),
      },
      { signal, maxBytes: 65536 },
    );
    if (
      typeof result.download_url !== "string" ||
      !/^https?:\/\//i.test(result.download_url)
    )
      throw Error("MILKY_INVALID_RESPONSE");
    return result.download_url;
  }
}
