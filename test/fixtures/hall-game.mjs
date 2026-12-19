export const hunt = {
  title: "月光寻宝",
  clues: [
    { id: "lamp", label: "小灯", text: "hidden-lamp" },
    { id: "box", label: "木匣", requiresClueId: "lamp", text: "hidden-box" },
  ],
  puzzles: [
    {
      id: "moon",
      prompt: "月色如何？",
      requiresClues: ["box"],
      acceptedAnswers: ["secret-moon"],
      hint: "想想夜色",
    },
  ],
  ending: "secret-ending",
};
