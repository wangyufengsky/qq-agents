// @ts-check
import { attachmentName } from "./attachments.mjs";
import { qqFaceText } from "./qq-faces.mjs";

/** @param {Array<{type:string,data?:any}>} segments */
export function segmentBody(segments) {
  return segments
    .map((s) =>
      s.type === "text"
        ? s.data?.text || ""
        : s.type === "file"
          ? `[文件: ${attachmentName(s.data).slice(0, 200) || "附件"}; 尚未下载或阅读]`
          : s.type === "video"
            ? "[视频附件; 尚未观看]"
            : s.type === "at"
              ? `[提及 QQ:${s.data?.qq}]`
              : s.type === "reply"
                ? `[引用:${s.data?.id}]`
                : s.type === "face"
                  ? qqFaceText(s.data)
                  : `[${s.type}; 尚未识别内容]`,
    )
    .join("");
}
