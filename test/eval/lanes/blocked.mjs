export const needsProduct = (...dependencies) => ({
  status: "blocked",
  reason: "needs phase 5/6 merged",
  dependencies,
});
