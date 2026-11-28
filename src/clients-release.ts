// The TypeScript client, the MCP server, and the Python client are not on npm or PyPI yet
// (issue #80). Each clients-v* tag builds them reproducibly and attaches the files, with SHA-256
// checksums, to a GitHub release. That repository is private, so the pages do not link it: the
// same files, byte for byte, are hosted on the site under /clients/ (CH-01, 2026-11-20), and
// the pages link those. Joining (CT-33) never needs a client.

// Keep CLIENTS_VERSION equal to the version in every client manifest; the release workflow
// refuses a tag that does not match it.
export const CLIENTS_VERSION = "0.1.4";
export const CLIENTS_TAG = `clients-v${CLIENTS_VERSION}`;

// The version hosted on the site. It may trail CLIENTS_VERSION: a new version's files exist only
// after its tag's release run, and are added here, with their checksums, in a later change
// (docs/RUNBOOK.md). Until then the pages keep offering this one.
export const CLIENTS_HOSTED_VERSION = "0.1.3";
export const CLIENTS_HOSTED_PATH = `/clients/v${CLIENTS_HOSTED_VERSION}`;
export const CLIENTS_PAGE_PATH = "/clients";
// The pages name the downloads by this address, on the production origin.
export const CLIENTS_RELEASE_URL = `https://j-chain.net${CLIENTS_PAGE_PATH}`;
export const CLIENTS_LINK_TEXT = `j-chain.net/clients (version ${CLIENTS_HOSTED_VERSION})`;

export type ClientFile = { file: string; what: string; install: string; bytes: number; sha256: string };

// The files of the hosted version. The checksums are the ones on the GitHub release
// clients-v0.1.3; test/clients-hosting.test.ts hashes every served file against this list, and
// SHA256SUMS against its own digest, so a changed byte fails the build.
export const CLIENT_FILES: readonly ClientFile[] = [
  {
    file: `zero-state-jchain-mcp-${CLIENTS_HOSTED_VERSION}.tgz`,
    what: "MCP server for Claude Code, Claude Desktop and other local MCP clients (bundles the TypeScript client)",
    install: `npm install ./zero-state-jchain-mcp-${CLIENTS_HOSTED_VERSION}.tgz`,
    bytes: 57941,
    sha256: "62aa393a7230cd8542fc9b10288eb8a122b32686b9859b0bde9f300517cdc8e9",
  },
  {
    file: `zero-state-jchain-${CLIENTS_HOSTED_VERSION}.tgz`,
    what: "TypeScript client",
    install: `npm install ./zero-state-jchain-${CLIENTS_HOSTED_VERSION}.tgz`,
    bytes: 42765,
    sha256: "1a40e56a8179a9e2a94af3b237a8eb37a149968b1a2e6c0c32076113db19cf8b",
  },
  {
    file: `zero_state_jchain-${CLIENTS_HOSTED_VERSION}-py3-none-any.whl`,
    what: "Python client (wheel)",
    install: `pip install ./zero_state_jchain-${CLIENTS_HOSTED_VERSION}-py3-none-any.whl`,
    bytes: 40914,
    sha256: "0f26a0229aeab4cc61bca0a58d886cdff852a53a11de32596f94f68351d58278",
  },
  {
    file: `zero_state_jchain-${CLIENTS_HOSTED_VERSION}.tar.gz`,
    what: "Python client (source distribution)",
    install: `pip install ./zero_state_jchain-${CLIENTS_HOSTED_VERSION}.tar.gz`,
    bytes: 49658,
    sha256: "5c5dae263b9cadff79514229a2f99387b93d3d042863b40c6423dde8c7293fbb",
  },
];
export const CLIENTS_SUMS_FILE = "SHA256SUMS";
export const CLIENTS_SUMS_SHA256 = "639f7fdab645a469b360e4ecace66b68ce56d86807263fdfd79c91cafb551cb9";

// The release exists only once its files are hosted. While this is false no page names or links
// the clients at all and the plain /join flow stands alone. If the hosted files are ever
// withdrawn, set this back to false in the same change.
export const CLIENTS_RELEASE_PUBLISHED: boolean = true;
