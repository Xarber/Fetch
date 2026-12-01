# SPDX-License-Identifier: AGPL-3.0-only
from urllib.parse import urlparse

import pytest
from fastapi.testclient import TestClient

from fetch_server import xcenter_sdk

PREFIX = '/api/v1/account/xcenter'
CALLBACK = xcenter_sdk.CALLBACK_PATH


@pytest.fixture
def accounts(client, monkeypatch, tmp_path):
    import json
    from fetch_server.api import app

    settings = tmp_path / 'xid.json'
    settings.write_text(json.dumps({
        'clientId': 'fetch-test',
        'clientSecret': 'test-only',
        'redirectUri': 'https://testserver' + CALLBACK,
    }))
    monkeypatch.setenv('FETCH_XID_CONFIG', str(settings))
    with TestClient(app, base_url='https://testserver') as browser:
        yield browser


@pytest.mark.parametrize('persistent', (False, True))
def test_hosted_consent_and_web_session(accounts, auth, monkeypatch, persistent):
    observed = []

    def provider(config, operation, **fields):
        observed.append(operation)
        if operation == 'begin':
            assert 'offline_access' in config['scopes']
            assert 'files_write' not in config['scopes']
            return {
                'url': 'https://id.xcenter.it/auth',
                'transaction': {'state': 'issuer-state', 'nonce': 'issuer-nonce', 'verifier': 'test-proof'},
            }
        assert operation == 'complete'
        assert fields['callback'].startswith('https://testserver' + CALLBACK + '?')
        assert fields['transaction']['nonce'] == 'issuer-nonce'
        return {
            'identity': {'sub': 'subject', 'name': 'Test account'},
            'tokens': {
                'access_token': 'fixture-access',
                'expires_in': 600,
                'scope': 'openid app_data' + (' offline_access' if persistent else ''),
                'refresh_token': 'fixture-refresh' if persistent else None,
            },
        }

    monkeypatch.setattr(xcenter_sdk, 'call', provider)
    assert accounts.get(PREFIX + '/available').json() == {'available': True}
    assert accounts.get('/api/v1/auth/session').status_code == 401
    start = accounts.post(PREFIX + '/link', json={}, headers=auth).json()
    path = urlparse(start['url']).path
    assert accounts.get(path, follow_redirects=False).status_code == 303
    assert accounts.get(CALLBACK + '?state=wrong&code=test').status_code == 410
    assert accounts.get(CALLBACK + '?state=issuer-state&code=test').status_code == 200
    assert accounts.get(CALLBACK + '?state=issuer-state&code=test').status_code in (400, 410)
    link = PREFIX + '/link/' + start['id']
    assert accounts.get(link).status_code == 401
    assert accounts.get(link, headers=auth).json() == {'state': 'ready', 'name': 'Test account'}
    approved = accounts.post(link, headers={**auth, 'X-Fetch-Web': '1'})
    assert approved.status_code == 204
    assert accounts.post(link, headers=auth).status_code == 404
    assert accounts.get('/api/v1/auth/session').status_code == 401
    assert accounts.get('/api/v1/auth/session', headers={'X-Fetch-Web': '1'}).status_code == (200 if persistent else 401)
    assert accounts.get(PREFIX + '/preferences', headers=auth).status_code == 403
    assert accounts.get(PREFIX, headers=auth).json()['can_save_files'] is False
    assert accounts.delete(PREFIX, headers=auth).status_code == 204
    assert accounts.get('/api/v1/auth/session', headers={'X-Fetch-Web': '1'}).status_code == 401
    assert observed == ['begin', 'complete']


def test_credentials_are_bound_to_device():
    config = {'clientSecret': 'test-only'}
    encrypted = xcenter_sdk.seal(config, 'device-one', {'token': 'private'})
    assert xcenter_sdk.unseal(config, 'device-one', encrypted) == {'token': 'private'}
    with pytest.raises(ValueError):
        xcenter_sdk.unseal(config, 'device-two', encrypted)
