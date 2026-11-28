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
export const CLIENTS_HOSTED_VERSION = "0.1.4";
export const CLIENTS_HOSTED_PATH = `/clients/v${CLIENTS_HOSTED_VERSION}`;
export const CLIENTS_PAGE_PATH = "/clients";
// The pages name the downloads by this address, on the production origin.
export const CLIENTS_RELEASE_URL = `https://j-chain.net${CLIENTS_PAGE_PATH}`;
export const CLIENTS_LINK_TEXT = `j-chain.net/clients (version ${CLIENTS_HOSTED_VERSION})`;

export type ClientFile = { file: string; what: string; install: string; bytes: number; sha256: string };

// The files of the hosted version. The checksums are the ones on the GitHub release
// clients-v0.1.4; test/clients-hosting.test.ts hashes every served file against this list, and
// SHA256SUMS against its own digest, so a changed byte fails the build.
export const CLIENT_FILES: readonly ClientFile[] = [
  {
    file: `zero-state-jchain-mcp-${CLIENTS_HOSTED_VERSION}.tgz`,
    what: "MCP server for Claude Code, Claude Desktop and other local MCP clients (bundles the TypeScript client)",
    install: `npm install ./zero-state-jchain-mcp-${CLIENTS_HOSTED_VERSION}.tgz`,
    bytes: 64305,
    sha256: "9a93444e4068f6832be0d388fad0b128a718caa075a85e7ccff45d1f6e7320f2",
  },
  {
    file: `zero-state-jchain-${CLIENTS_HOSTED_VERSION}.tgz`,
    what: "TypeScript client",
    install: `npm install ./zero-state-jchain-${CLIENTS_HOSTED_VERSION}.tgz`,
    bytes: 47085,
    sha256: "a32b64ae196ebc815f99c1c468e8e9a32244388a7e8832dbf9b96e9cbd0f0223",
  },
  {
    file: `zero_state_jchain-${CLIENTS_HOSTED_VERSION}-py3-none-any.whl`,
    what: "Python client (wheel)",
    install: `pip install ./zero_state_jchain-${CLIENTS_HOSTED_VERSION}-py3-none-any.whl`,
    bytes: 43419,
    sha256: "72c2ffd2eaa9297ffe74ace9b9a3c4ac952148664da60e21d1808dea703edf04",
  },
  {
    file: `zero_state_jchain-${CLIENTS_HOSTED_VERSION}.tar.gz`,
    what: "Python client (source distribution)",
    install: `pip install ./zero_state_jchain-${CLIENTS_HOSTED_VERSION}.tar.gz`,
    bytes: 53393,
    sha256: "7999f7d2f2d23fe685822c68da229797c6e00e96de199cba671a30a5adae8458",
  },
];
export const CLIENTS_SUMS_FILE = "SHA256SUMS";
export const CLIENTS_SUMS_SHA256 = "6ff69b25dd8b4a953a13c87be0262102b5c185e685f2dd6e5b17b8d1d9e5c389";

// The release exists only once its files are hosted. While this is false no page names or links
// the clients at all and the plain /join flow stands alone. If the hosted files are ever
// withdrawn, set this back to false in the same change.
export const CLIENTS_RELEASE_PUBLISHED: boolean = true;
