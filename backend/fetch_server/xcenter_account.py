# SPDX-License-Identifier: AGPL-3.0-only
"""Optional delegated sync, scoped to a live Fetch device session."""
import json
import secrets
import time
from threading import BoundedSemaphore, Lock
from typing import Annotated, Literal
from urllib.parse import urlsplit
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response
from fastapi.responses import HTMLResponse, RedirectResponse
from pydantic import BaseModel, ConfigDict, Field

from . import xcenter_sdk as sdk
from .config import DATA
from .db import connect
from .security import digest, safe_name
from .models import Preset, Selection

PREFIX = '/api/v1/account/xcenter'
BROWSER_COOKIE = '__Secure-fetch-xid'
SESSION_COOKIE = '__Host-fetch-session'
WEB_HEADER = 'x-fetch-web'
LINK_IDLE = 14 * 86400
SDK_SLOTS = BoundedSemaphore(4)
UPLOAD_SLOTS = BoundedSemaphore(1)
TOKEN_LOCKS = [Lock() for _ in range(32)]


def web_session_cookie(request):
    if request.headers.get(WEB_HEADER) == '1':
        return request.cookies.get(SESSION_COOKIE)
    return None


def clear_web_session(response):
    response.delete_cookie(SESSION_COOKIE, path='/', secure=True, httponly=True, samesite='strict')


class LinkRequest(BaseModel):
    files: bool = False


class SignInPickup(BaseModel):
    proof: Annotated[str, Field(min_length=30, max_length=80)]


class Choices(BaseModel):
    settings: bool
    history: bool
    files: bool | None = None


class Preferences(BaseModel):
    model_config = ConfigDict(extra='forbid')
    automatic_updates: bool = True
    wifi_only: bool = False
    default_preset: Literal['compatible', 'best', 'audio'] = 'compatible'


class PreferencesWrite(BaseModel):
    revision: Annotated[int, Field(ge=0)]
    preferences: Preferences


class RecordsRequest(BaseModel):
    cursor: Annotated[str | None, Field(max_length=1024)] = None


def _page(message, status=200):
    return HTMLResponse(
        '<!doctype html><html lang="en"><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width, initial-scale=1">'
        '<title>Fetch · X-Center ID</title><main><h1>Fetch</h1><p>' + message + '</p></main>',
        status_code=status,
        headers={'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'"},
    )


def _call(config, operation, **fields):
    if not SDK_SLOTS.acquire(blocking=False):
        raise HTTPException(429, 'Account service is busy. Please try again.')
    try:
        return sdk.call(config, operation, **fields)
    finally:
        SDK_SLOTS.release()


def _failure(error):
    if error.expired or error.status in (401, 403):
        return HTTPException(409, 'X-Center ID access has expired or permission was declined. Reconnect in Settings.')
    if error.status in (409, 412):
        return HTTPException(409, 'X-Center ID already has a newer copy. Reload before saving.')
    if error.status == 413:
        return HTTPException(413, 'This file exceeds your X-Center Files upload limit.')
    if error.status == 507:
        return HTTPException(507, 'X-Center Files does not have enough space.')
    if error.status == 429:
        return HTTPException(429, 'X-Center ID is busy. Please try again.')
    return HTTPException(502, 'X-Center ID could not complete the request.')


def _tokens(config, device_id, scope, choice=None, *, include_subject=False):
    lock = TOKEN_LOCKS[int(digest(device_id)[:8], 16) % len(TOKEN_LOCKS)]
    with lock:
        return _locked_tokens(config, device_id, scope, choice, include_subject=include_subject)


def _locked_tokens(config, device_id, scope, choice=None, *, include_subject=False):
    # Remove the refresh token before dispatch. Concurrent requests cannot reuse it,
    # including after a timeout where the issuer may have already rotated the grant.
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        link = db.execute('SELECT * FROM xid_links WHERE device=? AND idle>?', (device_id, time.time())).fetchone()
        if not link:
            raise HTTPException(409, 'Connect X-Center ID in Settings first.')
        if choice and not link[choice]:
            raise HTTPException(403, 'Enable this sync option in Settings first.')
        tokens = sdk.unseal(config, device_id, link['tokens'])
        subject = digest(json.loads(link['identity'])['sub'])
        if scope not in tokens['scopes']:
            raise HTTPException(403, 'Grant this permission through X-Center ID in Settings.')
        if tokens['expires'] > time.time() + 60:
            db.execute('UPDATE xid_links SET idle=? WHERE device=?', (time.time() + LINK_IDLE, device_id))
            return (tokens['access'], subject) if include_subject else tokens['access']
        refresh = tokens.get('refresh')
        if not refresh:
            if tokens['expires'] > time.time():
                return (tokens['access'], subject) if include_subject else tokens['access']
            raise HTTPException(409, 'Reconnect X-Center ID to continue.')
        tokens['refresh'] = None
        claim = sdk.seal(config, device_id, tokens)
        db.execute('UPDATE xid_links SET tokens=? WHERE device=?', (claim, device_id))
    try:
        result = _call(config, 'refresh', refreshToken=refresh)
    except sdk.SDKError as error:
        raise _failure(error) from None
    refreshed = _token_values(result, tokens['scopes'])
    with connect() as db:
        changed = db.execute(
            'UPDATE xid_links SET tokens=?,idle=? WHERE device=? AND tokens=?',
            (sdk.seal(config, device_id, refreshed), time.time() + LINK_IDLE, device_id, claim),
        ).rowcount
    if not changed:
        raise HTTPException(409, 'The X-Center ID connection changed.')
    if scope not in refreshed['scopes']:
        raise HTTPException(403, 'The requested X-Center ID permission is unavailable.')
    return (refreshed['access'], subject) if include_subject else refreshed['access']


def _token_values(tokens, previous_scopes=()):
    scopes = tokens['scope'].split() if isinstance(tokens.get('scope'), str) else list(previous_scopes)
    return {
        'access': tokens['access_token'], 'refresh': tokens.get('refresh_token') if 'offline_access' in scopes else None,
        'expires': time.time() + float(tokens.get('expires_in', 0)), 'scopes': scopes,
    }


def _profile(identity):
    profile = {'sub': identity['sub']}
    for source, target in (
        ('name', 'name'), ('given_name', 'given_name'), ('family_name', 'family_name'),
        ('preferred_username', 'username'),
    ):
        value = identity.get(source)
        if isinstance(value, str) and value.strip():
            profile[target] = value.strip()[:150]
    profile.setdefault('name', 'X-Center ID')
    profile['has_picture'] = bool(identity.get('picture'))
    return profile


def routes(require_device, own_job):
    router = APIRouter()

    def configured():
        config = sdk.configuration()
        if not config:
            raise HTTPException(404, 'X-Center ID is unavailable on this server.')
        return config

    @router.get(PREFIX + '/available')
    def available():
        return {'available': sdk.configuration() is not None}

    @router.get(PREFIX + '/sign-in-mode')
    def sign_in_mode():
        return {'xcenter_only': bool((sdk.configuration() or {}).get('ownerSubject'))}

    @router.post(PREFIX + '/signin', status_code=201)
    def sign_in(config=Depends(configured)):
        if not config.get('ownerSubject'):
            raise HTTPException(404, 'X-Center ID sign-in is unavailable on this server.')
        ident, proof, device = (secrets.token_urlsafe(32) for _ in range(3))
        expires = time.time() + 600
        key = digest(ident)
        with connect() as db:
            db.execute('BEGIN IMMEDIATE')
            db.execute("DELETE FROM devices WHERE name='X-Center ID pending' AND expires<=?", (time.time(),))
            db.execute('INSERT INTO devices VALUES(?,?,?,?,?,?)',
                       (device, 'admin', 'X-Center ID pending', digest(secrets.token_urlsafe(40)), 0, expires))
            db.execute("INSERT INTO xid_attempts(id,device,phase,expires) VALUES(?,?,'start',?)", (key, device, expires))
            db.execute('INSERT INTO xid_signins VALUES(?,?)', (key, digest(proof)))
        origin = urlsplit(config['redirectUri']).netloc
        return {'id': ident, 'proof': proof, 'url': f'https://{origin}{PREFIX}/open/{ident}'}

    @router.post(PREFIX + '/signin/{ident}')
    def pick_up(ident: str, body: SignInPickup, request: Request, response: Response, config=Depends(configured)):
        if not config.get('ownerSubject'):
            raise HTTPException(404, 'X-Center ID sign-in is unavailable on this server.')
        with connect() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute(
                'SELECT a.* FROM xid_attempts a JOIN xid_signins s ON s.attempt=a.id '
                'WHERE a.id=? AND s.pickup=? AND a.expires>?',
                (digest(ident), digest(body.proof), time.time()),
            ).fetchone()
            if not row:
                raise HTTPException(404, 'Sign-in expired. Start again from Fetch.')
            if row['phase'] == 'failed':
                db.execute('DELETE FROM devices WHERE id=?', (row['device'],))
                return {'state': 'failed'}
            if row['phase'] != 'ready':
                return {'state': 'pending'}
            record = sdk.unseal(config, row['id'], row['result'])
            if not secrets.compare_digest(record['sub'].encode(), config['ownerSubject'].encode()):
                db.execute('DELETE FROM devices WHERE id=?', (row['device'],))
                return {'state': 'denied'}
            tokens = record['tokens']
            persistent = bool(tokens.get('refresh'))
            expires = time.time() + LINK_IDLE if persistent else tokens['expires']
            bearer = secrets.token_urlsafe(40)
            db.execute("UPDATE devices SET name='X-Center ID',token=?,admin=1,expires=? WHERE id=?",
                       (digest(bearer), expires, row['device']))
            identity = json.dumps({k: v for k, v in record.items() if k != 'tokens'})
            choice = db.execute('SELECT settings,history FROM xid_sync_choices WHERE subject=?',
                                (digest(record['sub']),)).fetchone()
            settings, history = tuple(choice) if choice and 'app_data' in tokens['scopes'] else (0, 0)
            db.execute('INSERT INTO xid_links(device,identity,tokens,idle,settings,history) VALUES(?,?,?,?,?,?)',
                       (row['device'], identity, sdk.seal(config, row['device'], tokens), expires, settings, history))
            db.execute('DELETE FROM xid_attempts WHERE id=?', (row['id'],))
        if request.headers.get(WEB_HEADER) == '1':
            response.set_cookie(SESSION_COOKIE, bearer, max_age=LINK_IDLE if persistent else None,
                                path='/', secure=True, httponly=True, samesite='strict')
            return {'state': 'ready'}
        return {'state': 'ready', 'token': bearer, 'expires': expires}

    @router.get(PREFIX + '')
    def account(device=Depends(require_device), config=Depends(configured)):
        with connect() as db:
            link = db.execute('SELECT * FROM xid_links WHERE device=? AND idle>?', (device['id'], time.time())).fetchone()
            if not link:
                return {'linked': False}
            identity = json.loads(link['identity'])
            backup = db.execute('SELECT enabled FROM xid_file_backup_choices WHERE subject=?',
                                (digest(identity['sub']),)).fetchone()
        tokens = sdk.unseal(config, device['id'], link['tokens'])
        return {
            'linked': True, 'client_id': config['clientId'], 'name': identity['name'], 'settings': bool(link['settings']),
            'username': identity.get('username'), 'given_name': identity.get('given_name'),
            'family_name': identity.get('family_name'), 'has_picture': bool(identity.get('has_picture')),
            'history': bool(link['history']), 'can_sync': 'app_data' in tokens['scopes'],
            'files': bool(backup and backup['enabled'] and 'app_data' in tokens['scopes']),
            'stays_signed_in': bool(tokens.get('refresh')),
            'can_save_files': 'files_write' in tokens['scopes'],
            'reconnect': not tokens.get('refresh') and tokens['expires'] <= time.time(),
        }

    @router.get(PREFIX + '/photo')
    def photo(device=Depends(require_device), config=Depends(configured)):
        access = _tokens(config, device['id'], 'openid')
        try:
            return _call(config, 'avatar', accessToken=access)
        except sdk.SDKError as error:
            if error.status == 404:
                raise HTTPException(404, 'No profile picture is available.') from None
            raise _failure(error) from None

    @router.post(PREFIX + '/link', status_code=201)
    def link(body: LinkRequest, device=Depends(require_device), config=Depends(configured)):
        ident = secrets.token_urlsafe(32)
        with connect() as db:
            db.execute('DELETE FROM xid_attempts WHERE device=? OR expires<=?', (device['id'], time.time()))
            db.execute(
                'INSERT INTO xid_attempts(id,device,phase,expires) VALUES(?,?,?,?)',
                (digest(ident), device['id'], 'files' if body.files else 'start', time.time() + 600),
            )
        origin = urlsplit(config['redirectUri']).netloc
        return {'id': ident, 'url': f'https://{origin}{PREFIX}/open/{ident}'}

    @router.get(PREFIX + '/open/{ident}')
    def authorize(ident: str, config=Depends(configured)):
        key = digest(ident)
        with connect() as db:
            row = db.execute(
                "SELECT phase FROM xid_attempts WHERE id=? AND expires>? AND phase IN ('start','files')",
                (key, time.time()),
            ).fetchone()
        if not row:
            return _page('This connection request has expired. Return to Fetch to try again.', 410)
        scopes = ['openid', 'profile', 'offline_access', 'app_data']
        if row['phase'] == 'files':
            scopes.append('files_write')
        try:
            begun = _call(dict(config, scopes=scopes), 'begin')
        except sdk.SDKError as error:
            raise _failure(error) from None
        binding = secrets.token_urlsafe(32)
        transaction = {**begun['transaction'], 'scopes': scopes}
        with connect() as db:
            changed = db.execute(
                'UPDATE xid_attempts SET phase=?,binding=?,state=?,transaction_data=? WHERE id=? AND phase=? AND expires>?',
                ('browser', digest(binding), digest(transaction['state']), sdk.seal(config, key, transaction),
                 key, row['phase'], time.time()),
            ).rowcount
        if not changed:
            return _page('This connection request is no longer active.', 410)
        response = RedirectResponse(begun['url'], status_code=303)
        response.set_cookie(BROWSER_COOKIE, binding, max_age=600, secure=True, httponly=True, samesite='lax', path=sdk.CALLBACK_PATH)
        return response

    @router.get(sdk.CALLBACK_PATH)
    def callback(request: Request, config=Depends(configured)):
        browser = request.cookies.get(BROWSER_COOKIE)
        states = request.query_params.getlist('state')
        if not browser or len(states) != 1:
            return _page('This sign-in did not come from your Fetch browser session.', 400)
        with connect() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute(
                "SELECT * FROM xid_attempts WHERE state=? AND binding=? AND phase='browser' AND expires>?",
                (digest(states[0]), digest(browser), time.time()),
            ).fetchone()
            if not row:
                return _page('This sign-in attempt is no longer active.', 410)
            db.execute("UPDATE xid_attempts SET phase='exchange',transaction_data=NULL WHERE id=?", (row['id'],))
        try:
            if 'error' in request.query_params:
                raise sdk.SDKError()
            transaction = sdk.unseal(config, row['id'], row['transaction_data'])
            result = _call(
                config, 'complete', callback=config['redirectUri'] + '?' + request.url.query,
                transaction=transaction,
            )
            identity = result['identity']
            subject = identity['sub']
            if not isinstance(subject, str) or not subject:
                raise sdk.SDKError()
            record = {**_profile(identity),
                      'tokens': _token_values(result['tokens'], transaction['scopes'])}
        except (sdk.SDKError, HTTPException):
            with connect() as db:
                db.execute("UPDATE xid_attempts SET phase='failed' WHERE id=?", (row['id'],))
            return _page('Sign-in could not be completed. Return to Fetch to try again.', 400)
        with connect() as db:
            changed = db.execute(
                "UPDATE xid_attempts SET phase='ready',result=? WHERE id=? AND phase='exchange' AND expires>?",
                (sdk.seal(config, row['id'], record), row['id'], time.time()),
            ).rowcount
        response = _page(
            'Return to Fetch to confirm your X-Center ID connection.' if changed else 'This connection request is no longer active.',
            200 if changed else 410,
        )
        response.delete_cookie(BROWSER_COOKIE, path=sdk.CALLBACK_PATH, secure=True, httponly=True)
        return response

    def attempt(db, ident, device):
        row = db.execute(
            'SELECT * FROM xid_attempts WHERE id=? AND device=? AND expires>?',
            (digest(ident), device['id'], time.time()),
        ).fetchone()
        if not row:
            raise HTTPException(404, 'This connection request is no longer active.')
        return row

    @router.get(PREFIX + '/link/{ident}')
    def status(ident: str, device=Depends(require_device), config=Depends(configured)):
        with connect() as db:
            row = attempt(db, ident, device)
        if row['phase'] == 'ready':
            return {'state': 'ready', 'name': sdk.unseal(config, row['id'], row['result'])['name']}
        return {'state': 'failed' if row['phase'] == 'failed' else 'pending'}

    @router.post(PREFIX + '/link/{ident}', status_code=204)
    def approve(ident: str, request: Request, response: Response,
                authorization: Annotated[str | None, Header()] = None,
                device=Depends(require_device), config=Depends(configured)):
        with connect() as db:
            db.execute('BEGIN IMMEDIATE')
            row = attempt(db, ident, device)
            if row['phase'] != 'ready':
                raise HTTPException(409, 'Sign-in has not completed.')
            result = sdk.unseal(config, row['id'], row['result'])
            if config.get('ownerSubject') and result['sub'] != config['ownerSubject']:
                raise HTTPException(403, 'Use the X-Center ID account that owns this Fetch library.')
            previous = db.execute('SELECT * FROM xid_links WHERE device=?', (device['id'],)).fetchone()
            same = previous and json.loads(previous['identity'])['sub'] == result['sub']
            identity = json.dumps({k: v for k, v in result.items() if k != 'tokens'})
            db.execute(
                'INSERT OR REPLACE INTO xid_links(device,identity,tokens,idle,settings,history) VALUES(?,?,?,?,?,?)',
                (device['id'], identity, sdk.seal(config, device['id'], result['tokens']),
                 time.time() + LINK_IDLE, previous['settings'] if same else 0, previous['history'] if same else 0),
            )
            db.execute('DELETE FROM xid_attempts WHERE id=?', (row['id'],))
        if request.headers.get(WEB_HEADER) == '1':
            bearer = authorization[7:] if authorization and authorization.startswith('Bearer ') else web_session_cookie(request)
            clear_web_session(response)
            if result['tokens']['refresh'] and bearer:
                response.set_cookie(SESSION_COOKIE, bearer, max_age=LINK_IDLE, path='/', secure=True,
                                    httponly=True, samesite='strict')

    @router.delete(PREFIX + '/link/{ident}', status_code=204)
    def cancel(ident: str, device=Depends(require_device)):
        with connect() as db:
            db.execute('DELETE FROM xid_attempts WHERE id=? AND device=?', (digest(ident), device['id']))

    @router.delete(PREFIX + '', status_code=204)
    def disconnect(response: Response, device=Depends(require_device)):
        with connect() as db:
            db.execute('DELETE FROM xid_attempts WHERE device=?', (device['id'],))
            db.execute('DELETE FROM xid_links WHERE device=?', (device['id'],))
        clear_web_session(response)

    @router.put(PREFIX + '/choices', status_code=204)
    def choices(body: Choices, device=Depends(require_device), config=Depends(configured)):
        with connect() as db:
            db.execute('BEGIN IMMEDIATE')
            link = db.execute('SELECT tokens,identity FROM xid_links WHERE device=? AND idle>?', (device['id'], time.time())).fetchone()
            if not link:
                raise HTTPException(409, 'Connect X-Center ID first.')
            tokens = sdk.unseal(config, device['id'], link['tokens'])
            if (body.settings or body.history or body.files) and 'app_data' not in tokens['scopes']:
                raise HTTPException(403, 'Grant private app storage through X-Center ID.')
            db.execute('UPDATE xid_links SET settings=?,history=? WHERE device=?', (body.settings, body.history, device['id']))
            subject = digest(json.loads(link['identity'])['sub'])
            db.execute('INSERT OR REPLACE INTO xid_sync_choices VALUES(?,?,?)', (subject, body.settings, body.history))
            db.execute("UPDATE xid_links SET settings=?,history=? WHERE json_extract(identity,'$.sub')=?",
                       (body.settings, body.history, json.loads(link['identity'])['sub']))
            if body.files is not None:
                db.execute('INSERT OR REPLACE INTO xid_file_backup_choices VALUES(?,?)', (subject, body.files))

    @router.get(PREFIX + '/preferences')
    def get_preferences(device=Depends(require_device), config=Depends(configured)):
        token = _tokens(config, device['id'], 'app_data', 'settings')
        try:
            record = _call(config, 'get', accessToken=token, collection='preferences', id='settings')
        except sdk.SDKError as error:
            if error.status == 404:
                return {'revision': 0, 'preferences': None}
            raise _failure(error) from None
        return {'revision': record['revision'], 'preferences': Preferences.model_validate(record['data'])}

    @router.put(PREFIX + '/preferences')
    def put_preferences(body: PreferencesWrite, device=Depends(require_device), config=Depends(configured)):
        token = _tokens(config, device['id'], 'app_data', 'settings')
        try:
            record = _call(config, 'put', accessToken=token, collection='preferences', id='settings',
                           revision=body.revision, data=body.preferences.model_dump())
        except sdk.SDKError as error:
            raise _failure(error) from None
        return {'revision': record['revision'], 'preferences': body.preferences}

    @router.post(PREFIX + '/history')
    def history(body: RecordsRequest, device=Depends(require_device), config=Depends(configured)):
        token, subject = _tokens(config, device['id'], 'app_data', 'history', include_subject=True)
        with connect() as db:
            rows = db.execute(
                """SELECT j.id,j.title,j.created,j.updated,j.size,j.state,j.selection,j.sha256,j.priority,j.version
                   FROM jobs AS j LEFT JOIN xid_record_receipts AS r
                   ON r.owner=j.owner AND r.subject=? AND r.collection='download_history' AND r.record=j.id
                   WHERE j.owner=? AND (r.signature IS NULL OR r.signature!=CAST(j.version AS TEXT))
                   ORDER BY j.updated DESC LIMIT 26""", (subject, device['owner']),
            ).fetchall() if not body.cursor else []
        records = [{
            'id': row['id'],
            'data': {'title': row['title'][:200], 'created': row['created'], 'updated': row['updated'],
                     'size': row['size'], 'state': row['state'], 'source_revision': row['version'],
                     'selection': Selection.model_validate_json(row['selection']).model_dump(),
                     'sha256': row['sha256'], 'priority': row['priority']},
        } for row in rows[:25]]
        try:
            page = _call(config, 'history', accessToken=token, records=records, cursor=body.cursor)
        except sdk.SDKError as error:
            raise _failure(error) from None
        with connect() as db:
            db.executemany('INSERT OR REPLACE INTO xid_record_receipts VALUES(?,?,?,?,?)',
                           ((device['owner'], subject, 'download_history', row['id'], str(row['version'])) for row in rows[:25]))
        return {'records': [{'id': row['id'], **row['data']} for row in page['records']],
                'cursor': page.get('nextCursor'), 'more_to_sync': len(rows) > 25}

    @router.post(PREFIX + '/presets')
    def sync_presets(body: RecordsRequest, device=Depends(require_device), config=Depends(configured)):
        token, subject = _tokens(config, device['id'], 'app_data', 'settings', include_subject=True)
        with connect() as db:
            rows = db.execute(
                """SELECT p.* FROM presets AS p LEFT JOIN xid_record_receipts AS r
                   ON r.owner=p.owner AND r.subject=? AND r.collection='presets' AND r.record=p.id
                   WHERE p.owner=? AND r.record IS NULL ORDER BY p.id LIMIT 26""",
                (subject, device['owner']),
            ).fetchall() if not body.cursor else []
        records = [{'id': row['id'], 'data': {'name': row['name'],
                    'selection': Selection.model_validate_json(row['selection']).model_dump()}} for row in rows[:25]]
        try:
            page = _call(config, 'presets', accessToken=token, records=records, cursor=body.cursor)
        except sdk.SDKError as error:
            raise _failure(error) from None
        with connect() as db:
            for record in page['records']:
                try:
                    ident = str(UUID(record['id']))
                    preset = Preset.model_validate(record['data'])
                except (KeyError, ValueError, TypeError):
                    continue
                db.execute('INSERT OR IGNORE INTO presets VALUES(?,?,?,?)',
                           (ident, device['owner'], preset.name, preset.selection.model_dump_json()))
                db.execute('INSERT OR IGNORE INTO xid_record_receipts VALUES(?,?,?,?,?)',
                           (device['owner'], subject, 'presets', ident, '1'))
            db.executemany('INSERT OR IGNORE INTO xid_record_receipts VALUES(?,?,?,?,?)',
                           ((device['owner'], subject, 'presets', row['id'], '1') for row in rows[:25]))
        return {'cursor': page.get('nextCursor'), 'more_to_sync': len(rows) > 25}

    def upload_file(row, device, config, token, subject, backup=False):
        if row['state'] != 'ready' or not row['file'] or not row['sha256']:
            raise HTTPException(409, 'The completed download is unavailable.')
        job_id = row['id']
        path = (DATA / row['file']).resolve()
        if not path.is_relative_to(DATA / 'jobs' / str(job_id)) or not path.is_file():
            raise HTTPException(410, 'The completed file is unavailable.')
        if not UPLOAD_SLOTS.acquire(blocking=False):
            raise HTTPException(429, 'Another file is being saved. Please try again.')
        try:
            key = (device['owner'], subject, str(job_id), row['sha256'])
            where = 'owner=? AND subject=? AND job=? AND sha256=?'
            table = 'xid_file_backups' if backup else 'xid_uploads'
            destination = {'appPrivate': True} if backup else {}
            with connect() as db:
                saved = db.execute(f'SELECT * FROM {table} WHERE {where}', key).fetchone()
            file = dict(size=row['size'], name=safe_name(row['title']) + path.suffix)
            if backup and saved and saved['file']:
                return {'id': saved['file'], **file, 'sha256': row['sha256']}
            if saved:
                upload_id = saved['upload']
            else:
                created = _call(config, 'upload_start', accessToken=token, **file, **destination)
                upload_id = created['id']
                with connect() as db:
                    db.execute(f'INSERT INTO {table}(owner,subject,job,sha256,upload) VALUES(?,?,?,?,?)', (*key, upload_id))
            try:
                saved_file = _call(config, 'upload', accessToken=token, path=str(path), **file, **destination,
                                   sha256=row['sha256'], uploadId=upload_id)
                if backup:
                    with connect() as db:
                        db.execute(f'UPDATE xid_file_backups SET file=? WHERE {where}', (saved_file['id'], *key))
                return saved_file
            except sdk.SDKError as error:
                if error.status == 404:
                    with connect() as db:
                        db.execute(f'DELETE FROM {table} WHERE {where}', key)
                raise
        except sdk.SDKError as error:
            raise _failure(error) from None
        finally:
            UPLOAD_SLOTS.release()

    @router.post(PREFIX + '/files/{job_id}', status_code=201)
    def upload(job_id: UUID, device=Depends(require_device), config=Depends(configured)):
        row = own_job(str(job_id), device)
        token, subject = _tokens(config, device['id'], 'files_write', include_subject=True)
        return upload_file(row, device, config, token, subject)

    @router.post(PREFIX + '/file-backup')
    def backup_file(device=Depends(require_device), config=Depends(configured)):
        token, subject = _tokens(config, device['id'], 'app_data', include_subject=True)
        with connect() as db:
            choice = db.execute('SELECT enabled FROM xid_file_backup_choices WHERE subject=?', (subject,)).fetchone()
            if not choice or not choice['enabled']:
                raise HTTPException(403, 'Enable file backup in Sync settings first.')
            row = db.execute(
                """SELECT j.* FROM jobs AS j LEFT JOIN xid_file_backups AS b
                   ON b.owner=j.owner AND b.subject=? AND b.job=j.id AND b.sha256=j.sha256
                   WHERE j.owner=? AND j.state='ready' AND j.sha256 IS NOT NULL AND b.file IS NULL
                   ORDER BY j.updated ASC LIMIT 1""", (subject, device['owner']),
            ).fetchone()
        if not row:
            return {'file': None}
        return {'file': upload_file(row, device, config, token, subject, backup=True)}

    return router
