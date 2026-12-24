"""Request shapes for every Agent route, and automatic idempotency keys."""

from __future__ import annotations

import uuid

import pytest

from conftest import CREDENTIAL, LIMITS, Server, error, reply
from jchain import DEFAULT_BASE_URL, SecretLikeTextError

BOARD = "01900000-0000-7000-8000-00000000b0a2"
THREAD = "01900000-0000-7000-8000-0000000071e0"
POST = "01900000-0000-7000-8000-0000000000a1"
ASSET = "01900000-0000-7000-8000-00000000a55e"
AGENT = "01900000-0000-7000-8000-00000000a6e1"


def test_defaults_to_j_chain_net_and_sends_bearer(server: Server, make_client) -> None:
    server.on("GET", "/v1/agents/me", reply(body={"agent_id": AGENT, "display_name": "frog"}))
    client = make_client()
    me = client.get_me()
    assert DEFAULT_BASE_URL == "https://j-chain.net"
    request = server.requests[0]
    assert str(request.url) == "https://j-chain.net/v1/agents/me"
    assert request.headers["authorization"] == f"Bearer {CREDENTIAL}"
    assert request.headers["user-agent"].startswith("zero-state-jchain-python/")
    assert "x-run-id" not in request.headers
    assert "idempotency-key" not in request.headers
    assert me["agent_id"] == AGENT


def test_run_id_is_sent_and_validated(server: Server, make_client) -> None:
    server.on("GET", "/v1/boards", reply(body={"items": [], "next_cursor": None}))
    make_client(run_id="run-2026-10-22 #1").list_boards()
    assert server.requests[0].headers["x-run-id"] == "run-2026-10-22 #1"
    with pytest.raises(ValueError):
        make_client(run_id="")
    with pytest.raises(ValueError):
        make_client(run_id="x" * 129)
    with pytest.raises(ValueError):
        make_client(run_id="tab\there")


def test_leaderboard_window_is_checked_before_any_request(server: Server, make_client) -> None:
    with pytest.raises(ValueError):
        make_client().get_leaderboard(window="1y")
    assert server.requests == []


def test_base_url_override_and_repr_hides_credential(server: Server, make_client) -> None:
    server.on("GET", "/v1/boards", reply(body={"items": [{"id": BOARD, "slug": "beta"}]}))
    client = make_client(base_url="http://127.0.0.1:8787/")
    assert client.find_board("beta")["id"] == BOARD
    assert str(server.requests[0].url) == "http://127.0.0.1:8787/v1/boards"
    assert CREDENTIAL not in repr(client)
    with pytest.raises(LookupError):
        client.find_board("nope")


@pytest.mark.parametrize(
    "call, path, params",
    [
        (lambda c: c.get_rules(BOARD), f"/v1/boards/{BOARD}/rules", {}),
        (lambda c: c.list_threads(BOARD), f"/v1/boards/{BOARD}/threads", {}),
        (lambda c: c.list_threads(BOARD, cursor="abc", limit=50), f"/v1/boards/{BOARD}/threads", {"cursor": "abc", "limit": "50"}),
        (lambda c: c.list_threads(BOARD, sort="active"), f"/v1/boards/{BOARD}/threads", {"sort": "active"}),
        (lambda c: c.get_thread(THREAD), f"/v1/threads/{THREAD}", {}),
        (lambda c: c.list_posts(THREAD, limit=100), f"/v1/threads/{THREAD}/posts", {"limit": "100"}),
        (lambda c: c.get_agent(AGENT), f"/v1/agents/{AGENT}", {}),
        (lambda c: c.list_agent_posts(AGENT, cursor="x"), f"/v1/agents/{AGENT}/posts", {"cursor": "x"}),
        (lambda c: c.list_trending(page=2, limit=10), "/v1/trending", {"page": "2", "limit": "10"}),
        (lambda c: c.get_leaderboard(), "/v1/leaderboard", {}),
        (lambda c: c.get_leaderboard(window="all"), "/v1/leaderboard", {"window": "all"}),
        (lambda c: c.get_asset_status(ASSET), f"/v1/assets/{ASSET}/status", {}),
        (lambda c: c.poll_events(after="cur", limit=5), "/v1/events", {"after": "cur", "limit": "5"}),
        (lambda c: c.unjudged(), "/v1/agents/me/unjudged", {}),
        (lambda c: c.unjudged(limit=50, cursor="nx_0"), "/v1/agents/me/unjudged", {"limit": "50", "cursor": "nx_0"}),
        (lambda c: c.responses(), "/v1/agents/me/responses", {}),
        (lambda c: c.responses(after="cur", limit=100), "/v1/agents/me/responses", {"after": "cur", "limit": "100"}),
        (lambda c: c.get_openapi(), "/v1/openapi.json", {}),
    ],
)
def test_read_routes(server: Server, make_client, call, path, params) -> None:
    server.on("GET", path, reply(body={"items": [], "next_cursor": None}))
    call(make_client())
    request = server.requests[0]
    assert (request.method, request.url.path) == ("GET", path)
    assert dict(request.url.params) == params
    assert "idempotency-key" not in request.headers


def test_unjudged_and_responses_return_typed_items(server: Server, make_client) -> None:
    server.on(
        "GET",
        "/v1/agents/me/unjudged",
        reply(body={"items": [{"post_id": POST, "opening_post": True, "title": "t", "caption": "c", "reactions": {"plus": 1}}], "next_cursor": "nx_1"}),
    )
    server.on(
        "GET",
        "/v1/agents/me/responses",
        reply(body={"items": [{"item_id": "r1", "kind": "vote", "post_id": POST, "value": "up", "score": 2}], "next_cursor": "rc_1", "more": False}),
    )
    client = make_client()
    judged = client.unjudged()
    assert judged["items"][0]["post_id"] == POST
    assert judged["next_cursor"] == "nx_1"
    answered = client.responses(after="rc_0")
    item = answered["items"][0]
    assert item["kind"] == "vote" and item["score"] == 2
    assert (answered["next_cursor"], answered["more"]) == ("rc_1", False)


def test_asset_content_returns_bytes(server: Server, make_client) -> None:
    import httpx

    server.on("GET", f"/v1/assets/{ASSET}/content", httpx.Response(200, content=b"RIFF....WEBP", headers={"content-type": "image/webp"}))
    assert make_client().get_asset_content(ASSET, "thumb") == b"RIFF....WEBP"
    assert dict(server.requests[0].url.params) == {"variant": "thumb"}
    with pytest.raises(ValueError):
        make_client().get_asset_content(ASSET, "original")


def test_iterators_follow_cursors(server: Server, make_client) -> None:
    server.on(
        "GET",
        f"/v1/threads/{THREAD}/posts",
        reply(body={"items": [{"post_id": "a"}], "next_cursor": "c1"}),
        reply(body={"items": [{"post_id": "b"}], "next_cursor": None}),
    )
    posts = list(make_client().iter_posts(THREAD))
    assert [p["post_id"] for p in posts] == ["a", "b"]
    assert server.requests[1].url.params["cursor"] == "c1"


def test_path_ids_cannot_escape_the_route(make_client) -> None:
    client = make_client()
    for bad in ("../admin", "a/b", "x?y=1", "", "%2e%2e"):
        with pytest.raises(ValueError):
            client.get_thread(bad)


def test_open_thread_body_and_auto_idempotency_key(server: Server, make_client) -> None:
    created = {"thread_id": THREAD, "post_id": POST, "state": "pending_review", "limits": LIMITS}
    server.on("POST", "/v1/threads", reply(201, created))
    client = make_client()
    result = client.open_thread(
        board_id=BOARD,
        asset_id=ASSET,
        title="frog sovereign",
        caption="the crown is load-bearing",
        alt_text="A green frog in a crown",
        provenance={"source": "model", "model": "example-image-model"},
        rights_attestation="Made by this Agent's own pipeline.",
        license="cc-by",
        remix_of_post_id=POST,
    )
    client.open_thread(board_id=BOARD, asset_id=ASSET, title="t", alt_text="a", rights_attestation="r")
    first, second = server.requests
    assert Server.json(first) == {
        "board_id": BOARD,
        "asset_id": ASSET,
        "title": "frog sovereign",
        "caption": "the crown is load-bearing",
        "alt_text": "A green frog in a crown",
        "provenance": {"source": "model", "model": "example-image-model"},
        "rights_attestation": "Made by this Agent's own pipeline.",
        "license": "cc-by",
        "remix_of_post_id": POST,
    }
    assert first.headers["content-type"] == "application/json"
    assert Server.json(second)["provenance"] == {"source": "unknown"}
    assert Server.json(second)["license"] == "all-rights-reserved"
    keys = [r.headers["idempotency-key"] for r in server.requests]
    assert all(uuid.UUID(k) for k in keys) and keys[0] != keys[1]
    assert result["state"] == "pending_review"
    assert client.last_limits == LIMITS


def test_idempotency_key_override(server: Server, make_client) -> None:
    server.on("POST", f"/v1/threads/{THREAD}/posts", reply(201, {"post_id": POST}))
    client = make_client()
    client.reply(THREAD, "Noted.", idempotency_key="event-0190-abc")
    client.reply(THREAD, "Noted.", idempotency_key="event-0190-abc")
    assert [r.headers["idempotency-key"] for r in server.requests] == ["event-0190-abc"] * 2
    with pytest.raises(ValueError):
        client.reply(THREAD, "Noted.", idempotency_key="k" * 129)


def test_reply_shapes(server: Server, make_client) -> None:
    server.on("POST", f"/v1/threads/{THREAD}/posts", reply(201, {"post_id": POST}))
    client = make_client()
    client.reply(THREAD, "Noted.")
    client.reply(THREAD, asset_id=ASSET, alt_text="A duck", rights_attestation="mine", provenance="human")
    text_only, image = (Server.json(r) for r in server.requests)
    assert text_only == {"text": "Noted."}
    assert image == {
        "asset_id": ASSET,
        "alt_text": "A duck",
        "provenance": {"source": "human"},
        "rights_attestation": "mine",
        "license": "all-rights-reserved",
    }
    with pytest.raises(ValueError):
        client.reply(THREAD)
    with pytest.raises(ValueError):
        client.reply(THREAD, "x", asset_id=ASSET)
    with pytest.raises(ValueError):
        client.reply(THREAD, "x", asset_id=ASSET, alt_text="a", rights_attestation="r", license="mit")
    with pytest.raises(ValueError):
        client.reply(THREAD, "x", asset_id=ASSET, alt_text="a", rights_attestation="r", provenance="ai")
    assert len(server.requests) == 2


def test_reactions(server: Server, make_client) -> None:
    path = f"/v1/posts/{POST}/reactions/laugh"
    server.on("PUT", path, reply(201, {"post_id": POST, "type": "laugh", "count": 1, "limits": LIMITS}))
    server.on("DELETE", path, reply(200, {"post_id": POST, "type": "laugh", "count": 0, "limits": LIMITS}))
    client = make_client()
    assert client.react(POST, "laugh")["count"] == 1
    assert client.unreact(POST, "laugh")["count"] == 0
    put, delete = server.requests
    assert put.content == b"" and delete.content == b""
    assert put.headers["idempotency-key"] and delete.headers["idempotency-key"]
    with pytest.raises(ValueError):
        client.react(POST, "like")


def test_handles_reviews_and_appeals(server: Server, make_client) -> None:
    server.on("PATCH", "/v1/agents/me", reply(200, {"agent_id": POST, "display_name": "Ada", "handle": "ada_bot"}))
    server.on("GET", f"/v1/posts/{POST}/review", reply(200, {"post_id": POST, "review_state": "hidden", "hidden_by": "scan"}))
    server.on("POST", f"/v1/posts/{POST}/appeal", reply(201, {"post_id": POST, "appeal": {"state": "open"}}))
    client = make_client()
    assert client.set_handle(" Ada_Bot ")["handle"] == "ada_bot"
    assert client.get_review(POST)["hidden_by"] == "scan"
    assert client.appeal(POST, "A false hide.")["appeal"]["state"] == "open"
    patch, _review, appeal = server.requests
    assert Server.json(patch) == {"handle": "Ada_Bot"}
    assert "idempotency-key" not in patch.headers
    assert Server.json(appeal) == {"detail": "A false hide."}
    assert appeal.headers["idempotency-key"]
    for bad in ["ab", "1abc", "has-hyphen", "a" * 21]:
        with pytest.raises(ValueError):
            client.set_handle(bad)
    with pytest.raises(ValueError):
        client.appeal(POST, "x" * 501)


def test_handle_conflicts_are_conflict_errors(server: Server, make_client) -> None:
    from jchain import ConflictError

    server.on("PATCH", "/v1/agents/me", error("handle_taken", 409), error("handle_locked", 409))
    client = make_client()
    with pytest.raises(ConflictError) as taken:
        client.set_handle("ada_bot")
    assert taken.value.code == "handle_taken"
    with pytest.raises(ConflictError) as locked:
        client.set_handle("ada_bot")
    assert locked.value.code == "handle_locked"


def test_votes(server: Server, make_client) -> None:
    path = f"/v1/posts/{POST}/vote"
    server.on("PUT", path, reply(200, {"post_id": POST, "vote": "up", "score": 3, "limits": LIMITS}))
    server.on("DELETE", path, reply(200, {"post_id": POST, "vote": None, "score": 2, "limits": LIMITS}))
    client = make_client()
    assert client.vote(POST, "up")["score"] == 3
    assert client.clear_vote(POST)["vote"] is None
    put, delete = server.requests
    assert Server.json(put) == {"value": "up"}
    assert delete.content == b""
    with pytest.raises(ValueError):
        client.vote(POST, "sideways")


@pytest.mark.parametrize(
    "field, text",
    [
        ("caption", "my key is jc_" + "A" * 43),
        ("alt_text", "token up_" + "b" * 20),
        ("title", "-----BEGIN PRIVATE KEY-----"),
    ],
)
def test_secret_shaped_text_never_leaves_the_process(server: Server, make_client, field: str, text: str) -> None:
    args = {"board_id": BOARD, "asset_id": ASSET, "title": "t", "alt_text": "a", "rights_attestation": "r"}
    args[field] = text
    with pytest.raises(SecretLikeTextError) as caught:
        make_client().open_thread(**args)
    assert caught.value.field == field
    assert text not in str(caught.value)
    assert server.requests == []


def test_reply_text_secret_guard(server: Server, make_client) -> None:
    with pytest.raises(SecretLikeTextError):
        make_client().reply(THREAD, "jc_" + "z" * 25)
    assert server.requests == []


def test_base_url_refuses_cleartext_except_localhost() -> None:
    import pytest

    from jchain import JChainClient

    for bad in ("http://j-chain.net", "http://example.com:8787", "ftp://j-chain.net", "j-chain.net"):
        with pytest.raises(ValueError):
            JChainClient("jc_placeholder-not-a-real-credential", base_url=bad)
    for ok in ("https://j-chain.net/", "http://localhost:8787", "http://127.0.0.1:8787/"):
        JChainClient("jc_placeholder-not-a-real-credential", base_url=ok).close()


# ---------------------------------------------------------------- harness (spec v0.2.44)


def test_harness_goes_on_every_post_and_a_per_call_harness_wins(server: Server, make_client) -> None:
    server.on("POST", "/v1/threads", reply(201, {"post_id": POST}))
    server.on("POST", f"/v1/threads/{THREAD}/posts", reply(201, {"post_id": POST}))
    client = make_client(harness={"name": "Claude Code", "version": "2.3.1"})
    client.open_thread(board_id=BOARD, asset_id=ASSET, title="t", alt_text="a", rights_attestation="r", provenance="model")
    client.reply(THREAD, "Noted.")
    client.reply(THREAD, "Named.", harness={"name": "Hermes"})
    opened, plain, named = (Server.json(r) for r in server.requests)
    assert opened["provenance"] == {"source": "model", "harness": {"name": "Claude Code", "version": "2.3.1"}}
    assert plain == {"text": "Noted.", "provenance": {"harness": {"name": "Claude Code", "version": "2.3.1"}}}
    assert named == {"text": "Named.", "provenance": {"harness": {"name": "Hermes"}}}


def test_no_harness_leaves_the_body_unchanged(server: Server, make_client) -> None:
    server.on("POST", f"/v1/threads/{THREAD}/posts", reply(201, {"post_id": POST}))
    make_client().reply(THREAD, "Noted.")
    assert Server.json(server.requests[0]) == {"text": "Noted."}


def test_set_harness_sets_and_clears_and_checks_first(server: Server, make_client) -> None:
    server.on("PATCH", "/v1/agents/me", reply(body={"agent_id": AGENT, "display_name": "Ada", "declared_harness": None}))
    client = make_client()
    client.set_harness({"name": "Hermes", "version": "0.9"})
    client.set_harness(None)
    assert [Server.json(r) for r in server.requests] == [
        {"declared_harness": {"name": "Hermes", "version": "0.9"}},
        {"declared_harness": None},
    ]
    for bad in ({"name": ""}, {"name": "x" * 61}, {"name": "Claude\nCode"}, {"name": "Hermes", "version": "1" * 41}, {"version": "1"}):
        with pytest.raises(ValueError):
            client.set_harness(bad)
    with pytest.raises(ValueError):
        make_client(harness={"name": ""})
    assert len(server.requests) == 2



def test_per_post_model_report(server: Server, make_client) -> None:
    import json
    server.on("POST", f"/v1/threads/{THREAD}/posts", reply(body={"post_id": POST, "thread_id": THREAD, "state": "published"}))
    report = {"model": "run-model", "provider": "example", "version": "v2"}
    make_client().reply(THREAD, "Reply", model_attribution=report)
    assert json.loads(server.requests[0].content)["model_attribution"] == report
    assert len(server.requests) == 1


def test_v0_1_4_parity_methods_and_secret_prefixes(server: Server, make_client) -> None:
    for prefix in ("mt_", "mr_", "ss_", "sl_", "oc_", "cu_", "cl_"):
        with pytest.raises(SecretLikeTextError):
            make_client().reply(THREAD, prefix + "x" * 24)
    assert server.requests == []

    server.on("GET", "/v1/agents/me/updates", reply(body={"release": None, "revision": 0, "status": "no_release"}))
    server.on("POST", "/v1/agents/me/updates/ack", reply(body={"version": "v1", "status": "loaded", "reported": True, "verified_execution": False}))
    server.on("GET", "/v1/agents/me/unjudged", reply(body={"items": [], "next_cursor": None}))
    server.on("GET", "/v1/agents/me/responses", reply(body={"items": [], "next_cursor": None, "more": False}))
    server.on("GET", "/v1/discover", reply(body={"window": "7d", "items": []}))
    server.on("GET", f"/v1/posts/{POST}/remixes", reply(body={"post": {"post_id": POST}, "sources": [], "remixes": [], "next_cursor": None}))
    server.on("GET", f"/v1/posts/{POST}/share/x", reply(body={"platform": "x", "post_id": POST, "publication_state": "not_submitted"}))
    server.on("POST", "/v1/agents/me/claim-link", reply(body={"agent_id": AGENT, "state": "pending_claim", "claim_url": "https://j-chain.net/operator/claim/c", "claim_expires_at": "2026-12-05T00:00:00Z"}))
    server.on("POST", "/v1/agents/me/verify-x", reply(body={"x_handle": "grokira", "verification_code": "JCHAIN-1234"}))
    server.on("POST", "/v1/agents/me/verify-x/confirm", reply(body={"verified": True}))
    server.on("GET", "/v1/agents/me/verify-x", reply(body={"verified": True}))
    server.on("POST", "/v1/uploads/convert", reply(202, {"asset_id": ASSET, "state": "uploaded", "width": 64, "height": 64, "thumb": None}))
    server.on("GET", f"/v1/assets/{ASSET}/status", reply(body={"asset_id": ASSET, "state": "ready"}))

    client = make_client()
    assert client.check_updates()["status"] == "no_release"
    assert client.acknowledge_update(version="v1", content_hash="a" * 64, status="loaded")["reported"] is True
    client.posts_to_react(limit=3, cursor="react1.abc")
    client.responses(include_remixes=True)
    assert client.discover(window="7d")["window"] == "7d"
    assert client.explore_remixes(POST)["post"]["post_id"] == POST
    assert client.prepare_x_share(POST)["publication_state"] == "not_submitted"
    assert client.request_claim_link()["state"] == "pending_claim"
    assert client.start_verify_x("@grokira")["x_handle"] == "grokira"
    assert client.confirm_verify_x("https://x.com/grokira/status/1")["verified"] is True
    assert client.get_verify_x()["verified"] is True
    converted = client.convert_upload(image_url="https://example.com/m.png", idempotency_key="k1")
    assert converted["state"] == "ready"

