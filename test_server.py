# Copyright 2026 Google LLC
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS";
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

import getpass
import json
import socket
from fastapi.testclient import TestClient
import server

client = TestClient(server.app)


def test_api_health():
    """Verify API health endpoint works in CI environment without leaking user or host."""
    response = client.get("/api/health")
    assert response.status_code == 200
    data = response.json()
    assert data["status"] == "ok"
    payload = json.dumps(data)
    user = getpass.getuser()
    host = socket.gethostname()
    if user and len(user) > 2:
        assert user not in payload
    if host and len(host) > 2:
        assert host not in payload


def test_api_config():
    """Verify API config endpoint works in CI environment without leaking user or host."""
    response = client.get("/api/config")
    assert response.status_code == 200
    payload = json.dumps(response.json())
    user = getpass.getuser()
    host = socket.gethostname()
    if user and len(user) > 2:
        assert user not in payload
    if host and len(host) > 2:
        assert host not in payload


def test_deid_path_masks_user_and_host(monkeypatch):
    """Verify deid_path scrubs OS username and hostname."""
    monkeypatch.setattr(getpass, "getuser", lambda: "alice_test")
    monkeypatch.setattr(socket, "gethostname", lambda: "my-workstation-01")
    result = server.deid_path("/var/tmp/alice_test/my-workstation-01/docs")
    assert result == "/var/tmp/<user>/<host>/docs"
    assert "alice_test" not in result
    assert "my-workstation-01" not in result


def test_api_browse_path_traversal_blocked():
    """Verify safe_resolve blocks path traversal in browse endpoint."""
    response = client.get("/api/browse?path=../../etc")
    assert response.status_code == 403
    assert "Access denied" in response.json()["detail"]


def test_security_headers_present():
    """Verify baseline security headers and no-store on API responses."""
    response = client.get("/api/health")
    assert response.status_code == 200
    assert response.headers.get("x-content-type-options") == "nosniff"
    assert response.headers.get("x-frame-options") == "DENY"
    assert response.headers.get("referrer-policy") == "no-referrer"
    assert "script-src 'self'" in (response.headers.get("content-security-policy") or "")
    assert response.headers.get("cache-control") == "no-store"


def test_admin_token_required_on_upload_and_create(tmp_path, monkeypatch):
    """Verify ADMIN_TOKEN guards /api/upload and /api/file/create."""
    monkeypatch.setattr(server, "CURRENT_ROOT", tmp_path)
    monkeypatch.setattr(server, "STARTUP_PINNED_ROOT", tmp_path)
    monkeypatch.setattr(server, "LOCKED_ROOT", False)
    monkeypatch.setattr(server, "STARTUP_LOCK_ENFORCED", False)
    monkeypatch.setattr(server, "ADMIN_TOKEN", "s3cr3t-token")

    # Missing token rejected on /api/file/create
    res = client.post("/api/file/create", json={"filename": "notes.md", "content": "# Hello"})
    assert res.status_code == 401

    # Missing token rejected on /api/upload
    res = client.post("/api/upload", files={"file": ("notes.md", b"# Hello", "text/markdown")})
    assert res.status_code == 401

    # Valid token succeeds
    res = client.post(
        "/api/file/create",
        headers={"X-Local-Md-Token": "s3cr3t-token"},
        json={"filename": "notes.md", "content": "# Hello"},
    )
    assert res.status_code == 200
    assert (tmp_path / "notes.md").read_text(encoding="utf-8") == "# Hello"


def test_upload_rejects_symlink_overwrite_and_oversized(tmp_path, monkeypatch):
    """Verify file creation/upload refuses symlink overwrites and enforces size limits."""
    root = tmp_path / "root"
    root.mkdir()
    outside = tmp_path / "outside.txt"
    outside.write_text("do-not-overwrite", encoding="utf-8")
    (root / "escape.md").symlink_to(outside)

    monkeypatch.setattr(server, "CURRENT_ROOT", root)
    monkeypatch.setattr(server, "STARTUP_PINNED_ROOT", root)
    monkeypatch.setattr(server, "ADMIN_TOKEN", "")
    monkeypatch.setattr(server, "MAX_UPLOAD_BYTES", 64)

    # Refuses symlink overwrite
    res = client.post("/api/file/create", json={"filename": "escape.md", "content": "pwned"})
    assert res.status_code == 403
    assert outside.read_text(encoding="utf-8") == "do-not-overwrite"

    # Enforces size cap
    res_big = client.post("/api/upload", files={"file": ("big.md", b"A" * 128, "text/markdown")})
    assert res_big.status_code == 413


def test_search_blocks_non_markdown_content_and_symlink_escape(tmp_path, monkeypatch):
    """Verify /api/search never discloses non-markdown file contents or symlinked external files."""
    root = tmp_path / "root"
    root.mkdir()
    outside_md = tmp_path / "secret_outside.md"
    outside_md.write_text("TOP_SECRET_OUTSIDE_TOKEN", encoding="utf-8")
    (root / "linked.md").symlink_to(outside_md)
    (root / "config.py").write_text("PYTHON_SECRET_TOKEN = 'xyz'\n", encoding="utf-8")
    (root / "readme.md").write_text("PUBLIC_DOC_TOKEN\n", encoding="utf-8")

    monkeypatch.setattr(server, "CURRENT_ROOT", root)
    monkeypatch.setattr(server, "STARTUP_PINNED_ROOT", root)

    # Non-markdown secret must NOT be returned even with ext_filter=all
    res_py = client.get("/api/search?q=PYTHON_SECRET_TOKEN&ext_filter=all")
    assert res_py.status_code == 200
    assert res_py.json()["total_matches"] == 0

    # External symlinked markdown must NOT be read
    res_sym = client.get("/api/search?q=TOP_SECRET_OUTSIDE_TOKEN&ext_filter=md")
    assert res_sym.status_code == 200
    assert res_sym.json()["total_matches"] == 0

    # Legitimate in-root markdown is still searchable
    res_ok = client.get("/api/search?q=PUBLIC_DOC_TOKEN&ext_filter=md")
    assert res_ok.status_code == 200
    assert res_ok.json()["total_matches"] == 1


def test_locked_root_prevents_existence_oracle_and_env_injection(tmp_path, monkeypatch):
    """Verify LOCK_ROOT checks boundary before exists() and rejects control chars / env injection."""
    root = tmp_path / "locked_root"
    root.mkdir()
    monkeypatch.setattr(server, "CURRENT_ROOT", root)
    monkeypatch.setattr(server, "STARTUP_PINNED_ROOT", root)
    monkeypatch.setattr(server, "LOCKED_ROOT", True)
    monkeypatch.setattr(server, "STARTUP_LOCK_ENFORCED", True)
    monkeypatch.setattr(server, "ADMIN_TOKEN", "")

    # Non-existent path outside locked root must return 403 (not 404 oracle)
    res_missing = client.post("/api/config/root", json={"root_path": "/nonexistent_dir_xyz_12345"})
    assert res_missing.status_code == 403

    # Existing path outside locked root also returns 403
    res_exist = client.post("/api/config/root", json={"root_path": str(tmp_path)})
    assert res_exist.status_code == 403

    # Pin outside locked root returns 403
    res_pin = client.post("/api/config/pin", json={"path": str(tmp_path), "action": "pin"})
    assert res_pin.status_code == 403

    # Newline injection in root_path rejected with 400
    res_nl = client.post("/api/config/root", json={"root_path": f"{root}\nLOCK_ROOT=false"})
    assert res_nl.status_code == 400
