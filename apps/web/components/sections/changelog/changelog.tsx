import type { ChangelogData, ChangeDetail } from "@/lib/changelog";
import { cn } from "@/lib/utils";

interface ChangeItemProps {
  readonly change: {
    sha: string;
    title: string;
    details: ChangeDetail[];
  };
}

const ChangeItem = ({ change }: ChangeItemProps) => (
  <li>
    <div className="text-sm leading-relaxed">
      <a
        href={`https://github.com/PunGrumpy/docker-doctor/commit/${change.sha}`}
        target="_blank"
        rel="noopener noreferrer"
        className={cn(
          "text-muted-foreground hover:text-foreground font-mono text-xs",
          "transition-colors duration-200 ease-[var(--ease-out)]",
          "relative after:absolute after:-inset-x-1 after:-inset-y-2.5 after:content-['']"
        )}
      >
        {change.sha}
      </a>
      <span className="text-muted-foreground/40 mx-1.5" aria-hidden="true">
        —
      </span>
      <span>{change.title}</span>
    </div>
    {change.details.length > 0 && (
      <ul className="mt-1 space-y-0.5">
        {change.details.map((detail, i) =>
          detail.kind === "paragraph" ? (
            <li key={`${change.sha}-${i}`}>
              <p className="text-muted-foreground py-1 text-sm">
                {detail.text}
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
              {detail.text}
            </li>
          )
        )}
      </ul>
    )}
  </li>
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
              <span className="bg-brand-soft text-brand inline-flex h-5.5 items-center rounded-full px-2.5 text-[13px]">
                Latest
              </span>
            )}
          </div>

          {version.minor.length > 0 && (
            <div className="mb-4 last:mb-0">
              <h3 className="text-muted-foreground/70 mb-1 text-sm">
                Minor Changes
              </h3>
              <ul className="gap-3">
                {version.minor.map((change) => (
                  <ChangeItem key={change.sha} change={change} />
                ))}
              </ul>
            </div>
          )}

          {version.patch.length > 0 && (
            <div>
              <h3 className="text-muted-foreground/70 mb-1 text-sm">
                Patch Changes
              </h3>
              <ul className="gap-3">
                {version.patch.map((change) => (
                  <ChangeItem key={change.sha} change={change} />
                ))}
              </ul>
            </div>
          )}
        </section>
      ))}
    </div>
  );
};
