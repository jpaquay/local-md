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
