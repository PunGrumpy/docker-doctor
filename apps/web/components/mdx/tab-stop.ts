interface ScrollArea {
  readonly clientWidth: number;
  readonly ownerDocument: { readonly activeElement: unknown };
  readonly scrollWidth: number;
}

// A browser drops the focus of a box that loses its tab stop, and the next Tab
// then starts over somewhere else. So a box keeps its stop while it has focus.
export const needsTabStop = (box: ScrollArea): boolean =>
  box.scrollWidth > box.clientWidth || box.ownerDocument.activeElement === box;
