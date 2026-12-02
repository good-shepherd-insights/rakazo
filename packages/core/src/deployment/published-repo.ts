/**
 * The GitHub repository a stock deployment tracks and whose CI fills the image namespace.
 * `publish-server-image.yml` pushes to `ghcr.io/${{ github.repository }}`, and the updater reads
 * release tags from this repository before pulling `sha-<commit>` images from the same namespace,
 * so both must name one repository.
 *
 * Files that cannot import this (Compose, env examples, installers, docs) carry copies written by
 * `node infra/published-repo.mjs`; `scripts/checks/published-repo.test.mjs` fails when one drifts.
 * A fork changes this line and runs that script.
 */
export const PUBLISHED_REPO = "good-shepherd-insights/rakazo";

/** The repository a stock Rakazo deployment tracks. */
export const OFFICIAL_REPO_URL = `https://github.com/${PUBLISHED_REPO}`;

/** Image names must be lowercase; a repository's owner or name may not be. */
export const PUBLISHED_IMAGE_NAMESPACE = `ghcr.io/${PUBLISHED_REPO.toLowerCase()}`;

/**
 * The images CI publishes, in the order `.github/actions/list-images/images.json` lists them;
 * `scripts/checks/kept-in-step.test.mjs` holds the two lists equal.
 */
export const PUBLISHED_IMAGES = ["app", "updater", "computer"] as const;
export type PublishedImageName = (typeof PUBLISHED_IMAGES)[number];

/** A published image's repository, without a tag. */
export function publishedImage(name: PublishedImageName): string {
  return `${PUBLISHED_IMAGE_NAMESPACE}/${name}`;
}
