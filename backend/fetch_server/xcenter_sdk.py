# SPDX-License-Identifier: AGPL-3.0-only
"""Private process adapter for the maintained X-Center ID Node SDK."""
import base64
import hashlib
import json
import os
import subprocess
from pathlib import Path
from urllib.parse import urlsplit

from Cryptodome.Cipher import AES

CALLBACK_PATH = '/api/account/callback'
DEFAULT_BRIDGE = Path(__file__).resolve().parents[1] / 'xcenter-sdk' / 'bridge.mjs'


class SDKError(Exception):
    def __init__(self, status=0, expired=False):
        self.status = status
        self.expired = expired
        super().__init__('X-Center ID operation failed')


def configuration():
    path = os.getenv('FETCH_XID_CONFIG')
    if not path:
        return None
    with open(path, encoding='utf-8') as file:
        config = json.load(file)
    parsed = urlsplit(config['redirectUri'])
    if (
        not config['clientId'] or not config['clientSecret']
        or parsed.scheme != 'https' or not parsed.hostname or parsed.username
        or parsed.password or parsed.query or parsed.fragment or parsed.path != CALLBACK_PATH
    ):
        raise ValueError('Configure Fetch’s exact HTTPS X-Center ID callback')
    result = {name: config[name] for name in ('clientId', 'clientSecret', 'redirectUri')}
    owner = config.get('ownerSubject')
    if owner is not None:
        if not isinstance(owner, str) or not owner or len(owner) > 255:
            raise ValueError('Configure the verified Fetch owner subject')
        result['ownerSubject'] = owner
    return result


def call(config, operation, **fields):
    # Never place credentials in arguments or mirror SDK diagnostics into logs.
    environment = {
        'PATH': os.environ['PATH'],
        'FETCH_XID_SDK': os.getenv('FETCH_XID_SDK', '/opt/fetch-xcenter-sdk'),
    }
    bridge = os.getenv('FETCH_XID_BRIDGE', str(DEFAULT_BRIDGE))
    try:
        child = subprocess.run(
            ['node', bridge],
            input=json.dumps(dict(operation=operation, config=config, **fields)),
            text=True, capture_output=True, env=environment, check=True,
            timeout=115 if operation == 'upload' else 15,
        )
        response = json.loads(child.stdout)
    except (ValueError, OSError, subprocess.SubprocessError):
        raise SDKError() from None
    if 'error' in response:
        raise SDKError(**response['error'])
    return response['result']


def _key(config):
    return hashlib.sha256(('Fetch X-Center credentials v1\0' + config['clientSecret']).encode()).digest()


def seal(config, context, value):
    cipher = AES.new(_key(config), AES.MODE_GCM)
    cipher.update(context.encode())
    ciphertext, tag = cipher.encrypt_and_digest(json.dumps(value).encode())
    return base64.urlsafe_b64encode(cipher.nonce + tag + ciphertext).decode()


def unseal(config, context, encrypted):
    raw = base64.urlsafe_b64decode(encrypted)
    cipher = AES.new(_key(config), AES.MODE_GCM, nonce=raw[:16])
    cipher.update(context.encode())
    return json.loads(cipher.decrypt_and_verify(raw[32:], raw[16:32]))
