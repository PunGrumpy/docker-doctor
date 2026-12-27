// The scripts typecheck covers the apps/web files that tests import, without
// Next's own types. Those also make NODE_ENV required in every ProcessEnv.
interface RequestInit {
  next?: { revalidate?: number | false };
}
