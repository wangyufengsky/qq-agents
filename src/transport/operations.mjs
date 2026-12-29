// Legacy transports and test doubles may only expose the OneBot action
// interface. Keep those wire names at the transport boundary.
export function groupMember(transport, groupId, userId) {
  return transport.member
    ? transport.member(groupId, userId)
    : transport.call("get_group_member_info", {
        group_id: Number(groupId),
        user_id: Number(userId),
      });
}
export async function poke(transport, conversation, userId) {
  if (transport.poke) return transport.poke(conversation, userId);
  const group = conversation.startsWith("group:");
  await transport.call(group ? "group_poke" : "send_poke", {
    user_id: Number(userId),
    ...(group && { group_id: Number(conversation.split(":")[1]) }),
  });
  return { confirmed: true };
}
export function forwardMessages(transport, gateway, id) {
  return transport.readForward
    ? transport.readForward(id)
    : transport.call(
        "get_forward_msg",
        gateway === "onebot" ? { id } : { message_id: id },
      );
}
export async function fileUrl(
  transport,
  conversation,
  data,
  fileId,
  hash,
  self,
  signal,
) {
  if (transport.fileUrl)
    return transport.fileUrl(conversation, fileId, hash, self, signal);
  const group = conversation.startsWith("group:");
  const result = await transport.call(
    group ? "get_group_file_url" : "get_private_file_url",
    {
      file_id: fileId,
      ...(group && {
        group_id: conversation.split(":")[1],
        busid: data.busid ?? 102,
      }),
    },
    10000,
    { signal },
  );
  if (!result?.url) throw Error("FILE_URL_UNAVAILABLE");
  return result.url;
}
export function voiceRecord(transport, params, timeout, options) {
  if (!transport?.call) throw Error("VOICE_URL_UNAVAILABLE");
  return transport.call("get_record", params, timeout, options);
}
export function stickerList(transport) {
  return transport.stickers
    ? transport.stickers()
    : transport.call("fetch_custom_face", {});
}

export async function collectSticker(transport, asset, signal) {
  if (transport.collectSticker) return transport.collectSticker(asset, signal);
  if (!transport.call)
    throw Object.assign(Error("TOOL_DISABLED"), { gatewayRejected: true });
  const file = "base64://" + asset.bytes.toString("base64");
  const result = await transport.call("add_custom_face", { file });
  return { confirmed: true, emojiId: result?.emoji_id };
}
export async function remarkSticker(transport, id, remark) {
  await transport.call("modify_custom_face", { emoji_id: id, desc: remark });
  return { confirmed: true };
}
export function refreshImage(transport, file, signal) {
  return transport.call("get_image", { file }, 5000, {
    maxBytes: 64 * 1024,
    signal,
  });
}
