import path from "node:path";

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

export const isTemplateName = (file: string): boolean =>
  TEMPLATE_EXTENSIONS.has(path.extname(file).slice(1).toLowerCase());

// `{{.ID}}` is a format that `docker ps` reads, and `%{http_code}` one that curl
// reads.
const TAG_LINE_RES = [
  /^(?:\{\{(?!\.)|\{#|<%)/u,
  /^\{%[-+]?\s*[a-z]{2}/u,
  /^%\{~?\s*(?:else|end|for|if)/u,
];

/**
 * True for a line that starts with a tag of a template engine, such as
 * `{% if dev %}`, `<% end %>` and `%{ if dev }`. It may stand inside an
 * instruction.
 */
export const isTagLine = (line: string): boolean =>
  TAG_LINE_RES.some((regex) => regex.test(line));

const PLACEHOLDER_LINE_RES = [
  // Any tag, `% if dev:` of Mako and `@[if DEV]@` of EmPy.
  /^(?:\{[#%{]|%[\s{]|@[([{])/u,
  // `@STEPS@`, `%STEPS%` and `__STEPS__`.
  /^(?:@\w+@|%\w+%|__\w+__)/u,
  // `$STEPS` and nothing else.
  /^\$(?:\w+|\{\w+\})$/u,
];

/**
 * True for an unknown instruction that a program replaces before BuildKit reads
 * the file. Inside an instruction such text may belong to a shell command.
 */
export const isPlaceholderLine = (line: string): boolean =>
  PLACEHOLDER_LINE_RES.some((regex) => regex.test(line));

const PERCENT_NAME_RE = /%%[A-Z][A-Z\d_]*%%/u;

// What opens a tag, and what closes it. A shell command may hold `{%s}`, and
// `{{` in quotes.
const TAGS: readonly [RegExp, string][] = [
  [/\{\{-?(?:\s|$)/u, "}}"],
  [/\{%[-+]?(?:\s|$)/u, "%}"],
  [/\{#-?(?:\s|$)/u, "#}"],
  [/<%[-=]?(?:\s|$)/u, "%>"],
];

/**
 * True for an instruction that holds `%%NAME%%`, or a tag that goes on below
 * its last line. A tag that ends in the instruction says nothing, since
 * `docker inspect -f '{{ .Id }}'` is a shell command.
 */
export const holdsTemplateText = (instruction: string): boolean =>
  PERCENT_NAME_RE.test(instruction) ||
  TAGS.some(([open, close]) =>
    open.test(instruction.slice(Math.max(instruction.lastIndexOf(close), 0)))
  );
