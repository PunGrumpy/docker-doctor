/**
 * What `path.posix.normalize` gives, in linear time. The one of Node.js copies the
 * path again for each `..` that it keeps, so a long run of `../` takes minutes.
 */
export const normalizePath = (path: string): string => {
  const isAbsolute = path.startsWith("/");
  const segments: string[] = [];

  for (const segment of path.split("/")) {
    const isParent = segment === "..";

    if (isParent && segments.length > 0 && segments.at(-1) !== "..") {
      segments.pop();
    } else if (isParent ? !isAbsolute : segment !== "" && segment !== ".") {
      segments.push(segment);
    }
  }

  const root = isAbsolute ? "/" : "";
  const end = path.endsWith("/") ? "/" : "";

  if (segments.length === 0) {
    return root || `.${end}`;
  }

  return `${root}${segments.join("/")}${end}`;
};

/** What `path.posix.join` gives, in linear time. */
export const joinPaths = (...paths: string[]): string =>
  normalizePath(paths.filter((path) => path !== "").join("/"));
