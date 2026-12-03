// @ts-check
export const defaultGarden = Object.freeze({
  gardenId: "garden",
  gardenName: "小窝花园",
  plotCount: 9,
});

/** @param {string} [gardenId] @param {string} [operation] */
export function gardenApiPath(
  gardenId = defaultGarden.gardenId,
  operation = "",
) {
  return (
    "/api/home-gardens/" +
    encodeURIComponent(gardenId) +
    (operation ? "/" + operation : "")
  );
}
