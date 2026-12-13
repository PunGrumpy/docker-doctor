import { Code } from "@/components/mdx/elements";
import type { Change, ChangelogData } from "@/lib/changelog";
import { cn } from "@/lib/utils";

interface Segment {
  readonly code: boolean;
  // Offset of the segment in the source text, unique within it.
  readonly start: number;
  readonly text: string;
}

// `part` follows the index-th backtick. Odd parts sit inside a pair, except
// the last part when it follows an unmatched backtick.
const segmentOf = (
  part: string,
  index: number,
  pairedCount: number,
  start: number
): Segment | null => {
  if (index % 2 === 0) {
    return part === "" ? null : { code: false, start, text: part };
  }

  if (index >= pairedCount) {
    return { code: false, start, text: `\`${part}` };
  }

  return { code: part !== "", start, text: part === "" ? "``" : part };
};

// Release notes are markdown, so `apk add` is inline code. A backtick with
// no partner and an empty pair stay literal text.
const splitInlineCode = (text: string): Segment[] => {
  const parts = text.split("`");
  const pairedCount = parts.length % 2 === 1 ? parts.length : parts.length - 1;
  const segments: Segment[] = [];
  let start = 0;

  for (const [index, part] of parts.entries()) {
    const segment = segmentOf(part, index, pairedCount, start);

    if (segment) {
      segments.push(segment);
    }

    start += part.length + 1;
  }

  return segments;
};

const InlineText = ({ text }: { readonly text: string }) => (
  <>
    {splitInlineCode(text).map((segment) =>
      segment.code ? (
        <Code key={segment.start}>{segment.text}</Code>
      ) : (
        <span key={segment.start}>{segment.text}</span>
      )
    )}
  </>
);

const ChangeItem = ({ change }: { readonly change: Change }) => (
  <li>
    <div className="text-sm leading-relaxed">
      <a
        href={`https://github.com/PunGrumpy/docker-doctor/commit/${change.sha}`}
        target="_blank"
        rel="noopener noreferrer"
        className={cn(
          "bg-muted text-muted-foreground hover:text-foreground relative me-2 inline-flex h-5.5 items-center rounded-full px-2 font-mono text-[13px]",
          // 24px target. The rows sit too close for more without overlap.
          "after:absolute after:inset-x-0 after:-inset-y-px after:content-['']",
          "transition-[color] duration-150 ease-[var(--ease-out)]"
        )}
      >
        {change.sha}
      </a>
      <InlineText text={change.title} />
    </div>
    {change.details.length > 0 && (
      <ul className="mt-1 space-y-0.5">
        {change.details.map((detail, i) =>
          detail.kind === "paragraph" ? (
            <li key={`${change.sha}-${i}`}>
              <p className="text-muted-foreground py-1 text-sm">
                <InlineText text={detail.text} />
              </p>
            </li>
          ) : (
            <li
              key={`${change.sha}-${i}`}
              className="text-muted-foreground relative pl-4 text-sm"
            >
              <span
                className="text-muted-foreground/50 absolute top-0 left-0 select-none"
                aria-hidden="true"
              >
                –
              </span>
              <InlineText text={detail.text} />
            </li>
          )
        )}
      </ul>
    )}
  </li>
);

interface ChangeListProps {
  readonly changes: Change[];
  readonly title: string;
}

const ChangeList = ({ changes, title }: ChangeListProps) => (
  <div className="mb-4 last:mb-0">
    <h3 className="text-muted-foreground mb-1 text-sm">{title}</h3>
    <ul className="gap-3">
      {changes.map((change) => (
        // One commit can carry several changesets, so the hash alone
        // repeats within a list.
        <ChangeItem key={`${change.sha}-${change.title}`} change={change} />
      ))}
    </ul>
  </div>
);

interface ChangelogProps {
  readonly data: ChangelogData;
}

export const Changelog = ({ data }: ChangelogProps) => {
  const { versions } = data;

  if (versions.length === 0) {
    return (
      <p className="text-muted-foreground mt-8 text-sm">No releases yet.</p>
    );
  }

  return (
    <div className="mt-8 flex max-w-[600px] flex-col gap-4">
      {versions.map((version, index) => (
        <section
          className="bg-card shadow-custom rounded-xl p-5"
          key={version.version}
        >
          <div className="mb-4 flex items-center gap-2.5">
            <h2 className="text-[18.5px] leading-snug tracking-[-0.015em]">
              v<span className="tabular-nums">{version.version}</span>
            </h2>
            {index === 0 && (
              <span className="bg-brand-soft text-foreground inline-flex h-5.5 items-center rounded-full px-2.5 text-[13px]">
                Latest
              </span>
            )}
          </div>

          {version.minor.length > 0 && (
            <ChangeList changes={version.minor} title="Minor Changes" />
          )}
          {version.patch.length > 0 && (
            <ChangeList changes={version.patch} title="Patch Changes" />
          )}
        </section>
      ))}
    </div>
  );
};
