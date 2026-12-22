import { extensionOf } from "./dockerfile-start";

// A program reads a file with one of these extensions and writes the
// Dockerfile.
const TEMPLATE_EXTENSIONS = new Set([
  "ejs",
  "em",
  "erb",
  "ftl",
  "gotmpl",
  "handlebars",
  "hbs",
  "in",
  "j2",
  "jinja",
  "jinja2",
  "liquid",
  "m4",
  "mako",
  "mustache",
  "njk",
  "template",
  "tftpl",
  "tmpl",
  "tpl",
  "twig",
  "vm",
]);

// Behind another word only these say it. `linux-vm` and `built-in` are names of
// ordinary Dockerfiles.
const TEMPLATE_ENDING_RE = /[-_](?:template|tmpl|tpl)$/u;

/** True for a name like `Dockerfile.j2` or `Dockerfile.debian-template`. */
export const isTemplateName = (file: string): boolean => {
  const extension = extensionOf(file);

  return (
    TEMPLATE_EXTENSIONS.has(extension) || TEMPLATE_ENDING_RE.test(extension)
  );
};

// `{{ steps }}`, `{% if dev %}`, `<% end %>`, `@STEPS@`, `__STEPS__`, `$STEPS`
// and the like.
const PLACEHOLDER_RE = /^(?:[{%@$<]|__)/u;

// Where a tag starts or ends.
const TAG_EDGE_RE = /[{%]\{|\{%|[}%#]\}|<%|%>/u;

/**
 * True for a line that is no instruction because a program replaces it, or a
 * tag around it, before BuildKit reads the file. A shell command that lost the
 * backslash above it can look the same, and such a file is read as far as it
 * goes.
 */
export const isTemplateText = (line: string): boolean =>
  PLACEHOLDER_RE.test(line) || TAG_EDGE_RE.test(line);
