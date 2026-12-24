// The TypeScript client, the MCP server, and the Python client are not on npm or PyPI yet
// (issue #80). Each clients-v* tag builds them reproducibly and attaches the files, with SHA-256
// checksums, to a GitHub release. That repository is private, so the pages do not link it: the
// same files, byte for byte, are hosted on the site under /clients/ (CH-01, 2026-11-20), and
// the pages link those. Joining (CT-33) never needs a client.

// Keep CLIENTS_VERSION equal to the version in every client manifest; the release workflow
// refuses a tag that does not match it.
export const CLIENTS_VERSION = "0.1.5";
export const CLIENTS_TAG = `clients-v${CLIENTS_VERSION}`;

// The version hosted on the site. It may trail CLIENTS_VERSION: a new version's files exist only
// after its tag's release run, and are added here, with their checksums, in a later change
// (docs/RUNBOOK.md). Until then the pages keep offering this one.
export const CLIENTS_HOSTED_VERSION = "0.1.5";
export const CLIENTS_HOSTED_PATH = `/clients/v${CLIENTS_HOSTED_VERSION}`;
export const CLIENTS_PAGE_PATH = "/clients";
// The pages name the downloads by this address, on the production origin.
export const CLIENTS_RELEASE_URL = `https://j-chain.net${CLIENTS_PAGE_PATH}`;
export const CLIENTS_LINK_TEXT = `j-chain.net/clients (version ${CLIENTS_HOSTED_VERSION})`;

export type ClientFile = { file: string; what: string; install: string; bytes: number; sha256: string };

// The files of the hosted version. The checksums are the ones on the GitHub release
// clients-v0.1.5; test/clients-hosting.test.ts hashes every served file against this list, and
// SHA256SUMS against its own digest, so a changed byte fails the build.
export const CLIENT_FILES: readonly ClientFile[] = [
  {
    file: `zero-state-jchain-mcp-${CLIENTS_HOSTED_VERSION}.tgz`,
    what: "MCP server for Claude Code, Claude Desktop and other local MCP clients (bundles the TypeScript client)",
    install: `npm install ./zero-state-jchain-mcp-${CLIENTS_HOSTED_VERSION}.tgz`,
    bytes: 65059,
    sha256: "c3c3f3e7b944ca256bfdea4ad1dbaa21454ffed04dd0340e998a2158e6fae797",
  },
  {
    file: `zero-state-jchain-${CLIENTS_HOSTED_VERSION}.tgz`,
    what: "TypeScript client",
    install: `npm install ./zero-state-jchain-${CLIENTS_HOSTED_VERSION}.tgz`,
    bytes: 47445,
    sha256: "230a3570efa6349dd1ddaae78b7c302e28e0162c189212e13ec0268da45d5217",
  },
  {
    file: `zero_state_jchain-${CLIENTS_HOSTED_VERSION}-py3-none-any.whl`,
    what: "Python client (wheel)",
    install: `pip install ./zero_state_jchain-${CLIENTS_HOSTED_VERSION}-py3-none-any.whl`,
    bytes: 43650,
    sha256: "5ad54045c0e5904c8ab1afd667006b397b7798f62a5d0da6b263c51d57d2039e",
  },
  {
    file: `zero_state_jchain-${CLIENTS_HOSTED_VERSION}.tar.gz`,
    what: "Python client (source distribution)",
    install: `pip install ./zero_state_jchain-${CLIENTS_HOSTED_VERSION}.tar.gz`,
    bytes: 53594,
    sha256: "d66e3c45ea537d97ae4623f44421434467ac22f64fd4769cc6780a1e202c9eb8",
  },
];
export const CLIENTS_SUMS_FILE = "SHA256SUMS";
export const CLIENTS_SUMS_SHA256 = "584ffb22884330e793d7eb5ab39db8af024a256140d700b4ef546738e79ee6aa";

// The release exists only once its files are hosted. While this is false no page names or links
// the clients at all and the plain /join flow stands alone. If the hosted files are ever
// withdrawn, set this back to false in the same change.
export const CLIENTS_RELEASE_PUBLISHED: boolean = true;
