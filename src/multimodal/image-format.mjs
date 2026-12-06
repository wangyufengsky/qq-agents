export const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");

export function imageMime(buffer) {
  if (!Buffer.isBuffer(buffer)) throw Error("INVALID_IMAGE");
  if (buffer.length >= 24 && buffer.subarray(0, 8).equals(PNG_SIGNATURE))
    return "image/png";
  if (
    buffer.length >= 12 &&
    buffer[0] === 255 &&
    buffer[1] === 216 &&
    buffer[2] === 255
  )
    return "image/jpeg";
  if (buffer.length >= 13 && /^GIF8[79]a$/.test(buffer.toString("ascii", 0, 6)))
    return "image/gif";
  if (
    buffer.length >= 16 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WEBP"
  )
    return "image/webp";
  throw Error("INVALID_IMAGE");
}

export function* imageChunks(bytes, mimeType) {
  const png = mimeType === "image/png";
  const end = png
    ? bytes.length
    : Math.min(bytes.length, 8 + bytes.readUInt32LE(4));
  for (let offset = png ? 8 : 12; offset + (png ? 12 : 8) <= end;) {
    const size = png
      ? bytes.readUInt32BE(offset)
      : bytes.readUInt32LE(offset + 4);
    const next = offset + size + (png ? 12 : 8 + (size % 2));
    if (next > end) throw Error("INVALID_IMAGE");
    const start = offset + 8;
    const type = bytes.toString(
      "ascii",
      offset + (png ? 4 : 0),
      offset + (png ? 8 : 4),
    );
    yield { type, data: bytes.subarray(start, start + size) };
    if (type === "IEND") return;
    offset = next;
  }
}

function jpegDimensions(bytes) {
  for (let offset = 2; offset + 8 < bytes.length;) {
    if (bytes[offset++] !== 255) break;
    while (bytes[offset] === 255) offset++;
    const marker = bytes[offset++];
    if (marker === 0xda || marker === 0xd9 || offset + 7 > bytes.length) break;
    const size = bytes.readUInt16BE(offset);
    if (size < 2 || offset + size > bytes.length) break;
    if (
      [
        0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce,
        0xcf,
      ].includes(marker) &&
      size >= 7
    )
      return {
        width: bytes.readUInt16BE(offset + 5),
        height: bytes.readUInt16BE(offset + 3),
      };
    offset += size;
  }
  throw Error("INVALID_IMAGE");
}

export function imageDimensions(bytes, mimeType) {
  if (mimeType === "image/png")
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  if (mimeType === "image/jpeg") return jpegDimensions(bytes);
  if (mimeType === "image/gif")
    return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
  for (const { type, data } of imageChunks(bytes, mimeType)) {
    if (type === "VP8X" && data.length === 10)
      return {
        width: 1 + data.readUIntLE(4, 3),
        height: 1 + data.readUIntLE(7, 3),
      };
    if (type === "VP8 " && data.length >= 10)
      return {
        width: data.readUInt16LE(6) & 0x3fff,
        height: data.readUInt16LE(8) & 0x3fff,
      };
    if (type === "VP8L" && data.length >= 5 && data[0] === 0x2f) {
      const bits = data.readUInt32LE(1);
      return {
        width: 1 + (bits & 0x3fff),
        height: 1 + ((bits >>> 14) & 0x3fff),
      };
    }
  }
  throw Error("INVALID_IMAGE");
}

export function animationFormat(bytes, mimeType = imageMime(bytes)) {
  if (mimeType === "image/gif") return "gif";
  if (mimeType === "image/png" || mimeType === "image/webp")
    for (const { type, data } of imageChunks(bytes, mimeType)) {
      if (type === "acTL") return "apng";
      if (
        type === "ANIM" ||
        type === "ANMF" ||
        (type === "VP8X" && data[0] & 2)
      )
        return "webp";
      if (type === "IDAT" || type === "VP8 " || type === "VP8L") break;
    }
  return null;
}
