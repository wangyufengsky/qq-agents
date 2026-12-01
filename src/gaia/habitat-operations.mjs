// @ts-check
export const sceneOperations = {
  room_scene_read: "查看场景布局",
  room_scene_patch: "布置自己的房间",
  room_scene_undo: "恢复自己的房间布局",
};
export const gardenOperations = {
  garden_read: "查看花园",
  garden_act: "经营花园",
};
export const boardOperations = {
  board_read: "读取客厅留言板",
  board_post: "发帖",
  board_comment: "回复留言",
};
export const gameOperations = { game_view: "查看当前 QQ 会话关联的棋局" };

export const HABITAT_OPERATIONS = Object.freeze([
  ...Object.keys(sceneOperations),
  ...Object.keys(gardenOperations),
  ...Object.keys(boardOperations),
  ...Object.keys(gameOperations),
]);
