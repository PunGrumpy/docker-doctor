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
  "tmpl",
  "tpl",
  "twig",
  "vm",
]);

export const isTemplateName = (file: string): boolean =>
  TEMPLATE_EXTENSIONS.has(path.extname(file).slice(1).toLowerCase());

const TAG_LINE_RE = /^(?:\{[#%{]|<%)/u;

/**
 * True for a line that starts with a tag of a template engine, such as
 * `{% if dev %}` and `<% end %>`. No line of a shell command does.
 */
export const isTagLine = (line: string): boolean => TAG_LINE_RE.test(line);

const PLACEHOLDER_LINE_RE = /^(?:__|[$%@])/u;

/**
 * True for a line that starts with a placeholder, such as `@BASE@` and
 * `$EXTRA_STEPS`. A shell command may start like that too, so this tells a
 * template only where an instruction should start.
 */
export const isPlaceholderLine = (line: string): boolean =>
  PLACEHOLDER_LINE_RE.test(line);

const PERCENT_NAME_RE = /%%[A-Z][A-Z\d_]*%%/u;

const TAGS = [
  ["{{", "}}"],
  ["{%", "%}"],
  ["<%", "%>"],
];

/**
 * True for an instruction that holds `%%NAME%%`, or a tag that goes on below
 * its last line. A tag that ends in the instruction says nothing, since
 * `docker inspect -f '{{.Id}}'` is a shell command.
 */
export const holdsTemplateText = (instruction: string): boolean =>
  PERCENT_NAME_RE.test(instruction) ||
  TAGS.some(
    ([open, close]) =>
      instruction.lastIndexOf(open) > instruction.lastIndexOf(close)
  );
