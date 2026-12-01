export const pluginNamespace = (id) =>
  `plugin:${id
    .split("")
    .map((char) => char.charCodeAt(0).toString(16).padStart(4, "0"))
    .join("")}:`;
