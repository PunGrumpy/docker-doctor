import packageJson from "@docker-doctor/docker-doctor/package.json";

export const Footer = () => (
  <footer className="text-muted-foreground mt-18 max-w-[600px] border-t pt-4.5 text-[12.5px] leading-relaxed">
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <span className="bg-muted inline-flex h-5.5 items-center rounded-full px-2.5 text-[13px] tabular-nums select-none">
        v{packageJson.version}
      </span>
      <span>
        Created by{" "}
        <a
          className="hover:text-foreground py-2.5 transition-colors duration-150"
          href="https://www.pungrumpy.com"
          rel="noopener noreferrer"
          target="_blank"
        >
          Noppakorn Kaewsalabnil
        </a>
      </span>
    </div>
    <p className="mt-3">
      Docker Doctor is an independent open source project. It is not affiliated
      with or endorsed by Docker, Inc. Docker is a trademark of Docker, Inc.
    </p>
  </footer>
);
