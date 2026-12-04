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


@pytest.fixture
def linked_device(accounts, auth):
    import time
    from fetch_server.db import connect
    from fetch_server.security import digest

    config = xcenter_sdk.configuration()
    with connect() as db:
        device = db.execute('SELECT id FROM devices WHERE token=?', (digest(auth['Authorization'][7:]),)).fetchone()['id']
        tokens = {'access': 'old', 'refresh': 'once', 'expires': time.time() - 1,
                  'scopes': ['openid', 'offline_access', 'app_data', 'files_write']}
        db.execute(
            'INSERT INTO xid_links(device,identity,tokens,idle,settings,history) VALUES(?,?,?,?,1,1)',
            (device, '{"sub":"test-owner","name":"Test"}', xcenter_sdk.seal(config, device, tokens), time.time() + 600),
        )
    yield device
    with connect() as db:
        db.execute('DELETE FROM xid_links WHERE device=?', (device,))


def test_refresh_rotates_once_and_preserves_revision_conflicts(accounts, auth, linked_device, monkeypatch):
    operations = []

    def provider(config, operation, **fields):
        operations.append(operation)
        if operation == 'refresh':
            assert fields['refreshToken'] == 'once'
            return {'access_token': 'fresh', 'refresh_token': 'next', 'expires_in': 600}
        assert fields['accessToken'] == 'fresh'
        if operation == 'get':
            return {'revision': 7, 'data': {'default_preset': 'audio'}}
        assert operation == 'put' and fields['revision'] == 6
        raise xcenter_sdk.SDKError(status=412)

    monkeypatch.setattr(xcenter_sdk, 'call', provider)
    response = accounts.get(PREFIX + '/preferences', headers=auth)
    assert response.json()['revision'] == 7
    response = accounts.put(PREFIX + '/preferences', headers=auth, json={
        'revision': 6, 'preferences': {'default_preset': 'best'},
    })
    assert response.status_code == 409
    assert operations == ['refresh', 'get', 'put']


def test_uncertain_refresh_is_not_replayed(accounts, auth, linked_device, monkeypatch):
    attempts = []

    def provider(config, operation, **fields):
        attempts.append(operation)
        raise xcenter_sdk.SDKError()

    monkeypatch.setattr(xcenter_sdk, 'call', provider)
    assert accounts.get(PREFIX + '/preferences', headers=auth).status_code == 502
    assert accounts.get(PREFIX + '/preferences', headers=auth).status_code == 409
    assert accounts.get(PREFIX, headers=auth).json()['reconnect'] is True
    assert attempts == ['refresh']


def test_upload_reuses_transfer_after_interruption(accounts, auth, linked_device, monkeypatch):
    import hashlib
    import time
    from uuid import uuid4
    from fetch_server.config import DATA
    from fetch_server.db import connect

    job = str(uuid4())
    relative = 'jobs/' + job + '/file.mp4'
    path = DATA / relative
    path.parent.mkdir(parents=True)
    path.write_bytes(b'isolated artifact')
    checksum = hashlib.sha256(path.read_bytes()).hexdigest()
    with connect() as db:
        db.execute("""INSERT INTO jobs(id,owner,inspection,title,selection,state,created,updated,request_key,file,size,sha256)
                      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)""",
                   (job, 'admin', 'test', 'Fixture', '{}', 'ready', time.time(), time.time(), job, relative, 17, checksum))
    operations = []

    def provider(config, operation, **fields):
        operations.append(operation)
        if operation == 'refresh':
            return {'access_token': 'fresh', 'expires_in': 600}
        if operation == 'upload_start':
            return {'id': 'stored-transfer'}
        assert fields['uploadId'] == 'stored-transfer'
        assert fields['sha256'] == checksum
        if operations.count('upload') == 1:
            raise xcenter_sdk.SDKError()
        return {'id': 'saved-file', 'sha256': checksum}

    monkeypatch.setattr(xcenter_sdk, 'call', provider)
    try:
        assert accounts.post(PREFIX + '/files/' + job, headers=auth).status_code == 502
        response = accounts.post(PREFIX + '/files/' + job, headers=auth)
        assert response.status_code == 201 and response.json()['sha256'] == checksum
        assert operations == ['refresh', 'upload_start', 'upload', 'upload']
    finally:
        with connect() as db:
            db.execute('DELETE FROM xid_uploads WHERE job=?', (job,))
            db.execute('DELETE FROM jobs WHERE id=?', (job,))


@pytest.mark.parametrize('issuer_subject', ['fetch-owner', 'different-account'])
def test_managed_sign_in_rejects_password_and_binds_library(accounts, monkeypatch, issuer_subject):
    import json
    import os
    from pathlib import Path

    path = Path(os.environ['FETCH_XID_CONFIG'])
    config = json.loads(path.read_text())
    path.write_text(json.dumps({**config, 'ownerSubject': 'fetch-owner'}))

    def provider(config, operation, **fields):
        if operation == 'begin':
            assert 'offline_access' in config['scopes']
            return {'url': 'https://id.xcenter.it/auth', 'transaction': {'state': 'managed-state'}}
        assert operation == 'complete'
        return {
            'identity': {'sub': issuer_subject, 'name': 'Fixture'},
            'tokens': {'access_token': 'fixture', 'expires_in': 600, 'scope': 'openid app_data'},
        }

    monkeypatch.setattr(xcenter_sdk, 'call', provider)
    assert accounts.get(PREFIX + '/sign-in-mode').json() == {'xcenter_only': True}
    assert accounts.post('/api/v1/auth/login', json={
        'username': 'admin', 'password': os.environ['FETCH_ADMIN_PASSWORD'], 'device_name': 'test'
    }).status_code == 410
    start = accounts.post(PREFIX + '/signin').json()
    path = PREFIX + '/signin/' + start['id']
    proof = {'proof': start['proof']}
    assert accounts.post(path, json=proof).json() == {'state': 'pending'}
    assert accounts.get(urlparse(start['url']).path, follow_redirects=False).status_code == 303
    assert accounts.get(CALLBACK + '?state=managed-state&code=fixture').status_code == 200
    assert accounts.post(path, json={'proof': 'z' * 40}).status_code == 404
    response = accounts.post(path, json=proof, headers={'X-Fetch-Web': '1'})
    allowed = issuer_subject == 'fetch-owner'
    assert response.json() == {'state': 'ready' if allowed else 'denied'}
    assert accounts.post(path, json=proof).status_code == 404
    assert accounts.get('/api/v1/auth/session', headers={'X-Fetch-Web': '1'}).status_code == (200 if allowed else 401)
    if allowed:
        assert 'HttpOnly' in response.headers['set-cookie']
        assert 'Max-Age' not in response.headers['set-cookie']
        assert accounts.post('/api/v1/auth/logout', headers={'X-Fetch-Web': '1'}).status_code == 204


def test_history_reexports_changed_states_and_merges_private_presets(accounts, auth, linked_device, monkeypatch):
    import time
    from uuid import uuid4

    from fetch_server.db import connect

    job_id, preset_id = str(uuid4()), str(uuid4())
    now = time.time()
    with connect() as db:
        db.execute("""INSERT INTO jobs(id,owner,inspection,title,selection,state,created,updated,request_key)
                      VALUES(?,?,?,?,?,?,?,?,?)""",
                   (job_id, 'admin', 'test', 'Fixture', '{}', 'queued', now, now, job_id))

    observed = []

    def provider(config, operation, **fields):
        if operation == 'refresh':
            return {'access_token': 'fixture', 'expires_in': 600}
        if operation == 'history':
            target = next((record['data'] for record in fields['records'] if record['id'] == job_id), None)
            observed.append(target)
            return {'records': fields['records']}
        assert operation == 'presets'
        return {'records': [{'id': preset_id, 'data': {'name': 'My synced preset', 'selection': {'preset': 'audio'}}}]}

    monkeypatch.setattr(xcenter_sdk, 'call', provider)
    try:
        assert accounts.post(PREFIX + '/history', headers=auth, json={}).status_code == 200
        assert accounts.post(PREFIX + '/history', headers=auth, json={}).status_code == 200
        with connect() as db:
            db.execute("UPDATE jobs SET state='ready',version=version+1 WHERE id=?", (job_id,))
        assert accounts.post(PREFIX + '/history', headers=auth, json={}).status_code == 200
        assert [row['state'] if row else None for row in observed] == ['queued', None, 'ready']
        assert observed[2]['source_revision'] == 2
        assert accounts.post(PREFIX + '/presets', headers=auth, json={}).status_code == 200
        presets = accounts.get('/api/v1/presets', headers=auth).json()
        assert next(row for row in presets if row['id'] == preset_id)['selection']['preset'] == 'audio'
    finally:
        with connect() as db:
            db.execute('DELETE FROM xid_record_receipts WHERE record IN (?,?)', (job_id, preset_id))
            db.execute('DELETE FROM jobs WHERE id=?', (job_id,))
            db.execute('DELETE FROM presets WHERE id=?', (preset_id,))


def test_private_file_backup_requires_opt_in_and_deduplicates(accounts, auth, linked_device, monkeypatch):
    from hashlib import sha256
    import time
    from uuid import uuid4

    from fetch_server.config import DATA
    from fetch_server.db import connect

    job = str(uuid4())
    relative = 'jobs/' + job + '/file.mp4'
    path = DATA / relative
    path.parent.mkdir(parents=True)
    artifact = b'private account backup fixture'
    path.write_bytes(artifact)
    checksum = sha256(artifact).hexdigest()
    now = time.time()
    with connect() as db:
        db.execute("""INSERT INTO jobs(id,owner,inspection,title,selection,state,created,updated,request_key,file,size,sha256)
                      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)""",
                   (job, 'admin', 'test', 'Fixture', '{}', 'ready', now, now, job, relative, len(artifact), checksum))
    operations = []

    def provider(config, operation, **fields):
        if operation == 'refresh':
            return {'access_token': 'fixture', 'expires_in': 600, 'scope': 'openid app_data'}
        assert fields['appPrivate'] is True
        operations.append(operation)
        if operation == 'upload_start':
            return {'id': 'private-transfer'}
        assert fields['uploadId'] == 'private-transfer'
        assert fields['sha256'] == checksum
        return {'id': 'private-file', 'size': len(artifact), 'sha256': checksum}

    monkeypatch.setattr(xcenter_sdk, 'call', provider)
    try:
        assert accounts.post(PREFIX + '/file-backup', headers=auth).status_code == 403
        assert operations == []
        assert accounts.put(PREFIX + '/choices', headers=auth, json={
            'settings': True, 'history': True, 'files': True,
        }).status_code == 204
        assert accounts.get(PREFIX, headers=auth).json()['files'] is True
        saved = accounts.post(PREFIX + '/file-backup', headers=auth)
        assert saved.json()['file']['sha256'] == checksum
        assert accounts.post(PREFIX + '/file-backup', headers=auth).json() == {'file': None}
        assert operations == ['upload_start', 'upload']
    finally:
        with connect() as db:
            db.execute('DELETE FROM xid_file_backups WHERE job=?', (job,))
            db.execute('DELETE FROM xid_file_backup_choices')
            db.execute('DELETE FROM jobs WHERE id=?', (job,))
