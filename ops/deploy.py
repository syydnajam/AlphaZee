"""Linux VM release transaction. Invoked only by trusted main-branch automation.

No shell evaluation of environment files, no database downgrades or volume removal.
Configuration is root-owned /etc/alphazee-cicd.json; see the runbook before installing.
"""
from __future__ import annotations
import argparse
from contextlib import contextmanager
import hashlib
from datetime import datetime, timezone
import json
import os
import platform
from pathlib import Path, PurePosixPath
from queue import Empty, Queue
import re
import secrets
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Thread
import time
from urllib.request import urlopen


class DeploymentError(RuntimeError):
    pass


def migration_args():
    # compose run has no --no-build flag. No --build plus a pre-pulled digest avoids builds.
    return ['run', '--rm', '--no-deps', '--pull', 'never', 'migrate']


def run(args, *, output=None, stdin=None):
    try:
        result = subprocess.run([str(arg) for arg in args], stdout=output or subprocess.PIPE,
                                stderr=subprocess.PIPE, stdin=stdin)
    except FileNotFoundError:
        name = Path(str(args[0])).name
        hint = ' Run sudo bash ops/install_vm_prerequisites.sh on the VM.' if name == 'az' else ''
        raise DeploymentError(f'Required executable is missing: {name}.{hint}') from None
    if result.returncode:
        # Commands can contain environment configuration; never echo arguments/stderr.
        cmd_summary = [str(a) for a in args if not str(a).startswith('-') and '/' not in str(a) and '\\' not in str(a)][:3]
        cmd_name = ' '.join(cmd_summary) or Path(str(args[0])).name
        raise DeploymentError(f'External command failed ({cmd_name}, exit {result.returncode})')
    return (result.stdout or b'').decode().strip() if output is None else ''


def read_json(path):
    return json.loads(Path(path).read_text())


def atomic_json(path, data):
    path = Path(path)
    temporary = path.with_suffix('.tmp')
    with temporary.open('w', encoding='utf-8') as stream:
        json.dump(data, stream, indent=2)
        stream.write('\n')
        stream.flush()
        os.fsync(stream.fileno())
    temporary.replace(path)
    if os.name == 'posix':
        descriptor = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)


def validate_manifest(data):
    if not re.fullmatch('[0-9a-f]{40}', data.get('sha', '')):
        raise DeploymentError('Invalid release SHA')
    if not isinstance(data.get('sequence'), int) or data['sequence'] < 1:
        raise DeploymentError('Invalid workflow sequence')
    for name in ('api', 'web'):
        if not re.fullmatch(r'ghcr\.io/syydnajam/alphazee-' + name + r'@sha256:[a-f0-9]{64}', data.get(name, '')):
            raise DeploymentError('Only expected digest-pinned images may be deployed')
    approved = data.get('backward_compatible_heads', [])
    if not isinstance(approved, list) or any(not re.fullmatch('[a-f0-9]{12,40}', head) for head in approved):
        raise DeploymentError('Invalid migration compatibility policy')


def validate_config(config):
    if config.get('project') != 'alphazee-prod' or config.get('domain') != 'alphazee.tech':
        raise DeploymentError('Production project/domain must match the inventoried installation')
    for field in ('deployment_dir', 'env_file', 'state_dir', 'restore_proof'):
        if not PurePosixPath(config[field]).is_absolute():
            raise DeploymentError('Host paths must be absolute')
    if Path(config['state_dir']).resolve() == Path(config['deployment_dir']).resolve():
        raise DeploymentError('Release state must be separate from the live checkout')
    if config['state_dir'] != '/var/lib/alphazee-cicd':
        raise DeploymentError('Run Command transport requires /var/lib/alphazee-cicd')
    if set(config['volumes']) != {'pgdata', 'catalog_media', 'caddy_data', 'caddy_config'}:
        raise DeploymentError('All four existing volume identities must be specified')
    if any(not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]*', name) or 'REPLACE' in name for name in config['volumes'].values()):
        raise DeploymentError('Inspect and set existing volume names before deployment')
    if not isinstance(config.get('expected_checkout_enabled'), bool):
        raise DeploymentError('Record the existing checkout setting')
    if not isinstance(config.get('rolling_release_enabled', False), bool):
        raise DeploymentError('rolling_release_enabled must be a boolean')
    if config.get('rolling_release_enabled') and config.get('online_media_backup') is False:
        raise DeploymentError('Rolling releases require online media backups')
    if not config.get('compose_files') or any(not PurePosixPath(path).is_absolute() for path in config['compose_files']):
        raise DeploymentError('Existing Compose files must be explicitly inventoried')
    if not re.fullmatch('[a-z0-9]{3,24}', config.get('backup_storage_account', '')):
        raise DeploymentError('Configure the private Azure backup storage account')
    if not re.fullmatch('[a-z0-9][a-z0-9-]{1,61}[a-z0-9]', config.get('backup_container', '')):
        raise DeploymentError('Invalid backup container')
    if not config.get('product_slug') or 'REPLACE' in config['product_slug']:
        raise DeploymentError('Set an active product slug for live read-only checks')


def rollback_allowed(current_head, target_head, compatible):
    return current_head == target_head or current_head in compatible


def recent_restore_proof(path):
    try:
        info = Path(path).stat()
    except FileNotFoundError:
        raise DeploymentError(f'Restore proof is missing: {path}. Complete a real isolated DB/media restore with ops/verify_restore.py; do not fabricate proof.') from None
    if os.name == 'posix' and os.geteuid() == 0 and (info.st_uid != 0 or info.st_mode & 0o077):
        raise DeploymentError('Restore proof must be root-owned mode 600')
    try:
        proof = read_json(path)
        date = datetime.fromisoformat(proof['verified_at'].replace('Z', '+00:00'))
        if date.tzinfo is None or proof.get('restored_database_and_media') is not True or not isinstance(proof.get('backup_reference'), str) or not proof['backup_reference'].strip():
            raise ValueError('Invalid proof fields')
    except (ValueError, KeyError, TypeError, AttributeError):
        raise DeploymentError('Restore proof is malformed; generate it with a successful ops/verify_restore.py run.') from None
    age = (datetime.now(timezone.utc) - date).total_seconds()
    if not proof.get('restored_database_and_media') or not proof.get('backup_reference') or not 0 <= age <= 30 * 86400:
        raise DeploymentError('A demonstrated DB/media restore within 30 days is required')


class Deployer:
    def __init__(self, config):
        self.config = config
        self.state = Path(config['state_dir'])
        self.environment = Path(config['env_file'])

    def check_prerequisites(self, require_proof=True):
        issues = []
        for name in ('docker', 'az', 'tar', 'du'):
            if not shutil.which(name):
                issues.append(f'missing executable: {name}')
        for path in [self.environment, *self.config['compose_files']]:
            if not Path(path).is_file():
                issues.append(f'missing host configuration file: {path}')
        if require_proof:
            try:
                recent_restore_proof(self.config['restore_proof'])
            except DeploymentError as error:
                issues.append(str(error))
        if issues:
            raise DeploymentError('VM prerequisites incomplete: ' + '; '.join(issues))

    def compose_command(self, files, *args, env_file=None):
        command = ['docker', 'compose', '--project-name', self.config['project'], '--env-file', env_file or self.environment,
                   '--project-directory', self.config['deployment_dir']]
        for path in files:
            command += ['-f', path]
        return command + list(args)

    def compose(self, files, *args, env_file=None, **kwargs):
        return run(self.compose_command(files, *args, env_file=env_file), **kwargs)

    def live(self, *args, **kwargs):
        return self.compose(self.config['compose_files'], *args, **kwargs)

    def database_head(self):
        head = self.live('exec', '-T', 'db', 'sh', '-c',
                         'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "SELECT version_num FROM alembic_version"')
        if not re.fullmatch('[a-f0-9]{12,40}', head):
            raise DeploymentError('Expected exactly one current schema revision')
        return head

    def inventory(self):
        for volume in self.config['volumes'].values():
            run(['docker', 'volume', 'inspect', volume])  # Refuse to create substitute volumes.
        for service, expected in (('db', [('pgdata', '/var/lib/postgresql/data')]),
                                  ('api', [('catalog_media', '/var/lib/alphazee/catalog-media')]),
                                  ('web', [('caddy_data', '/data'), ('caddy_config', '/config')])):
            if service == 'api' and self.rolling_state.exists():
                release = read_json(self.rolling_state)['current']
                if release.get('slot'):
                    self.check_mounts(self.slot_compose(release, 'ps', '-q', 'release-api'), expected)
                    continue
            container = self.live('ps', '-q', service)
            if not container:
                try:
                    self.live('start', service)
                except DeploymentError:
                    self.live('up', '-d', '--no-deps', service)
                container = self.live('ps', '-q', service)
            self.check_mounts(container, expected)

    def check_mounts(self, container, expected):
        if not re.fullmatch(r'[0-9a-f]{12,64}', container):
            raise DeploymentError('Expected one running container for each production service')
        actual = json.loads(run(['docker', 'inspect', container]))[0]
        mounts = {(item.get('Name'), item['Destination']) for item in actual['Mounts'] if item['Type'] == 'volume'}
        if not {(self.config['volumes'][key], target) for key, target in expected} <= mounts:
            raise DeploymentError('Existing container mounts do not match the recorded volume identities')

    def override(self, directory, api, web, catalog_worker=False, media_decoders=False):
        path = Path(directory) / 'images.json'
        services = {'api': {'image': api}, 'migrate': {'image': api}, 'web': {'image': web}}
        if catalog_worker:
            services['api']['environment'] = {'CATALOG_UPLOAD_ENABLED': 'true'}
            services['catalog-worker'] = {'image': api}
        if media_decoders:
            services.update({name: {'image': api} for name in ('media-decoder', 'receipt-decoder')})
        atomic_json(path, {'services': services,
                           'volumes': {key: {'name': value, 'external': True} for key, value in self.config['volumes'].items()}})
        return path

    def running_catalog_worker(self):
        container = run(['docker', 'ps', '-q', '--filter', f"label=com.docker.compose.project={self.config['project']}",
                         '--filter', 'label=com.docker.compose.service=catalog-worker'])
        if container and not re.fullmatch(r'[0-9a-f]{12,64}', container):
            raise DeploymentError('Expected at most one catalog upload worker.')
        return container

    def snapshot_environment(self, directory):
        path = Path(directory) / '.env.snapshot'
        original = self.environment.read_bytes()
        path.write_bytes(original)
        path.chmod(0o600)
        return {'env_file': str(path), 'env_sha256': hashlib.sha256(original).hexdigest()}

    def snapshot_database_role_environment(self, directory):
        snapshot = self.snapshot_environment(directory)
        path = Path(snapshot['env_file'])
        original = path.read_bytes()
        keys = (b'MIGRATION_DATABASE_URL', b'RUNTIME_DATABASE_URL')
        declared = [key for key in keys if re.search(rb'(?m)^[ \t]*(?:export[ \t]+)?' + key + rb'[ \t]*=', original)]
        if declared:
            if len(declared) != len(keys):
                raise DeploymentError('Set both database role URLs together or let the release provision both.')
            return snapshot

        credentials = self.state / 'database-roles.env'
        if credentials.is_symlink():
            raise DeploymentError('Generated database role configuration must be a private regular file.')
        if not credentials.exists():
            database = self.live('exec', '-T', 'db', 'sh', '-c', 'printf %s "$POSTGRES_DB"')
            if not re.fullmatch('[a-zA-Z0-9_]{1,63}', database):
                raise DeploymentError('Configure individual database role URLs for this database name.')
            with TemporaryDirectory(dir=self.state) as temporary:
                filename = Path(temporary) / 'roles.env'
                suffix = secrets.token_hex(6)
                with filename.open('x', encoding='ascii') as stream:
                    filename.chmod(0o600)
                    for key, role in zip(keys, ('alphazee_migrate', 'alphazee_runtime')):
                        stream.write(f'{key.decode()}=postgresql://{role}_{suffix}:{secrets.token_urlsafe(32)}'
                                     f'@db:5432/{database}\n')
                filename.replace(credentials)
        if not credentials.is_file() or (os.name == 'posix' and (
                credentials.stat().st_uid != os.geteuid() or credentials.stat().st_mode & 0o077)):
            raise DeploymentError('Generated database role configuration must be owned by the deployment account and private.')
        supplement = credentials.read_bytes()
        with path.open('ab') as stream:
            stream.write(b'\n' + supplement)
        snapshot['database_roles_sha256'] = hashlib.sha256(supplement).hexdigest()
        return snapshot

    def snapshot_redis_environment(self, directory, snapshot):
        path = Path(snapshot['env_file'])
        original = path.read_bytes()
        if re.search(rb'(?m)^[ \t]*(?:export[ \t]+)?REDIS_PASSWORD[ \t]*=', original):
            return snapshot
        credentials = self.state / 'redis.env'
        if credentials.is_symlink():
            raise DeploymentError('Generated Redis configuration must be a private regular file.')
        if not credentials.exists():
            with TemporaryDirectory(dir=self.state) as temporary:
                filename = Path(temporary) / 'redis.env'
                with filename.open('x', encoding='ascii') as stream:
                    filename.chmod(0o600)
                    stream.write(f'REDIS_PASSWORD={secrets.token_hex(24)}\n')
                filename.replace(credentials)
        if not credentials.is_file() or (os.name == 'posix' and (
                credentials.stat().st_uid != os.geteuid() or credentials.stat().st_mode & 0o077)):
            raise DeploymentError('Generated Redis configuration must be owned by the deployment account and private.')
        supplement = credentials.read_bytes()
        with path.open('ab') as stream:
            stream.write(b'\n' + supplement)
        snapshot['redis_sha256'] = hashlib.sha256(supplement).hexdigest()
        return snapshot

    def can_restore(self, current_head, target, compatible):
        # Do not silently reopen checkout or restore old bank credentials after a deliberate config change.
        role_digest = target.get('database_roles_sha256')
        if role_digest:
            credentials = self.state / 'database-roles.env'
            if (credentials.is_symlink() or not credentials.is_file()
                    or hashlib.sha256(credentials.read_bytes()).hexdigest() != role_digest):
                return False
        redis_digest = target.get('redis_sha256')
        if redis_digest:
            credentials = self.state / 'redis.env'
            if (credentials.is_symlink() or not credentials.is_file()
                    or hashlib.sha256(credentials.read_bytes()).hexdigest() != redis_digest):
                return False
        return (hashlib.sha256(self.environment.read_bytes()).hexdigest() == target.get('env_sha256')
                and rollback_allowed(current_head, target['head'], compatible))

    def bootstrap(self, head):
        current_file = self.state / 'current.json'
        if current_file.exists():
            return read_json(current_file)
        directory = self.state / 'releases' / 'bootstrap'
        directory.mkdir(parents=True, exist_ok=True)
        files = []
        for index, original in enumerate(self.config['compose_files']):
            target = directory / f'compose-{index}.yml'
            shutil.copyfile(original, target)
            files.append(str(target))
        def image(service):
            container = self.live('ps', '-q', service)
            return run(['docker', 'inspect', '--format', '{{.Image}}', container])
        files.append(str(self.override(directory, image('api'), image('web'))))
        baseline = {'sha': 'bootstrap', 'sequence': 0, 'head': head, 'files': files, 'backward_compatible_heads': [],
                    **self.snapshot_environment(directory)}
        atomic_json(current_file, baseline)
        return baseline

    @contextmanager
    def media_backup_snapshot(self):
        # Keep the database snapshot alive for pg_dump. The media lock only needs
        # to cover establishing the snapshot and pinning its files.
        command = self.compose_command(self.config['compose_files'], 'exec', '-T', 'db', 'sh', '-c',
            'exec psql -XqAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"')
        with subprocess.Popen([str(arg) for arg in command], stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=0) as process:
            def read_lines(count):
                response = Queue(maxsize=1)
                Thread(target=lambda: response.put([process.stdout.readline() for _ in range(count)]),
                       daemon=True).start()
                return response.get(timeout=15)

            def release_media_lock():
                process.stdin.write(b"SELECT pg_advisory_unlock(7814620193981);\n")
                if read_lines(1)[0].strip() != b't':
                    raise DeploymentError('Could not release the media backup lock.')

            try:
                process.stdin.write(b"SET lock_timeout = '8s';\n"
                    b"SELECT json_build_object('lock', 1) FROM pg_advisory_lock(7814620193981);\n"
                    b"BEGIN ISOLATION LEVEL REPEATABLE READ; SET LOCAL idle_in_transaction_session_timeout = '5min';\n"
                    b"SELECT json_build_object('snapshot', pg_export_snapshot(), 'keys', "
                    b"ARRAY(SELECT storage_key FROM media_assets WHERE state='ready' ORDER BY storage_key));\n")
                acquired, snapshot = read_lines(2)
                if not acquired or json.loads(acquired).get('lock') != 1:
                    raise DeploymentError('Could not acquire the media backup lock.')
                result = json.loads(snapshot)
                if (not re.fullmatch(r'[0-9A-Fa-f-]+', result.get('snapshot', ''))
                        or any(not re.fullmatch(r'[0-9a-f]{32}\.(jpg|png|webp|mp4|webm)', key)
                               for key in result['keys'])):
                    raise DeploymentError('Invalid media backup manifest.')
                yield result, release_media_lock
                process.stdin.write(b"COMMIT;\n\\q\n")
                if process.wait(timeout=15):
                    raise DeploymentError('Media backup lost its database snapshot.')
            except (OSError, ValueError, KeyError, Empty, subprocess.TimeoutExpired):
                raise DeploymentError('Unable to capture a consistent online media backup.') from None
            finally:
                if process.poll() is None:
                    process.kill()

    def capture_online_backup(self, directory, mount):
        # A hard link preserves published bytes on the same filesystem if an owner
        # deletes or replaces the object while the database dump or archive runs.
        with TemporaryDirectory(prefix='.backup-', dir=mount) as temporary:
            pinned = Path(temporary) / 'objects'
            pinned.mkdir()
            with self.media_backup_snapshot() as (manifest, release_media_lock):
                for key in manifest['keys']:
                    source = Path(mount) / 'objects' / key
                    if source.is_symlink() or not source.is_file():
                        raise DeploymentError('A published media file is unavailable for backup.')
                    os.link(source, pinned / key)
                release_media_lock()
                with (directory / 'database.dump').open('wb') as stream:
                    self.live('exec', '-T', 'db', 'sh', '-c',
                              'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc --snapshot="$1"',
                              'pg_dump', manifest['snapshot'], output=stream)
            files = directory / 'media-objects.txt'
            files.write_text(''.join(f'objects/{key}\n' for key in manifest['keys']), encoding='ascii')
            run(['tar', '-C', temporary, '-czf', directory / 'media.tar.gz', '-T', files])

    def backup(self, sha):
        run(['az', 'login', '--identity', '--output', 'none'])
        public_access = run(['az', 'storage', 'container', 'show', '--auth-mode', 'login',
                             '--account-name', self.config['backup_storage_account'],
                             '--name', self.config['backup_container'], '--query', 'properties.publicAccess', '-o', 'tsv'])
        if public_access.lower() not in {'', 'none', 'off'}:
            raise DeploymentError('Backup container must be private')
        mount = run(['docker', 'volume', 'inspect', '--format', '{{.Mountpoint}}', self.config['volumes']['catalog_media']])
        media_bytes = int(run(['du', '-sb', mount]).split()[0])
        database_bytes = int(self.live('exec', '-T', 'db', 'sh', '-c',
                             'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "SELECT pg_database_size(current_database())"'))
        required = self.config.get('backup_headroom_bytes', 1024**3) + media_bytes + database_bytes * 2
        if shutil.disk_usage(self.state).free < required:
            try:
                run(['docker', 'image', 'prune', '-f'])
            except Exception:
                pass
            if shutil.disk_usage(self.state).free < required:
                try:
                    run(['docker', 'image', 'prune', '-a', '--force', '--filter', 'until=1h'])
                except Exception:
                    pass
        if shutil.disk_usage(self.state).free < required:
            raise DeploymentError('Not enough free disk to capture a backup without endangering the running database')
        directory = self.state / 'backups' / (sha + '-' + str(time.time_ns()))
        directory.mkdir(parents=True, mode=0o700)
        online_backup = self.config.get('online_media_backup', True) is not False
        if self.rolling_state.exists() and not online_backup:
            raise DeploymentError('Rolling releases require online media backups')
        if online_backup:
            self.capture_online_backup(directory, mount)
        else:
            worker = self.running_catalog_worker()
            if worker:
                run(['docker', 'stop', '--time', '60', worker])
            try:
                self.live('stop', '--timeout', '60', 'api')
                with (directory / 'database.dump').open('wb') as stream:
                    self.live('exec', '-T', 'db', 'sh', '-c',
                              'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc', output=stream)
                run(['tar', '-C', mount, '-czf', directory / 'media.tar.gz', '.'])
            finally:
                try:
                    self.live('start', 'api')
                except DeploymentError:
                    self.live('up', '-d', '--no-deps', 'api')
                finally:
                    if worker:
                        run(['docker', 'start', worker])
        with (directory / 'database.dump').open('rb') as stream:
            self.live('exec', '-T', 'db', 'pg_restore', '--list', stdin=stream)
        # Resume customer traffic before uploading the captured, consistent snapshot.
        account = self.config['backup_storage_account']
        container = self.config['backup_container']
        prefix = directory.name
        for name in ('database.dump', 'media.tar.gz'):
            path = directory / name
            remote = prefix + '/' + name
            run(['az', 'storage', 'blob', 'upload', '--auth-mode', 'login', '--account-name', account,
                 '--container-name', container, '--name', remote, '--file', path, '--overwrite', 'false', '--validate-content', '--output', 'none'])
            actual = run(['az', 'storage', 'blob', 'show', '--auth-mode', 'login', '--account-name', account,
                          '--container-name', container, '--name', remote, '--query', 'properties.contentLength', '-o', 'tsv'])
            if int(actual) != path.stat().st_size:
                raise DeploymentError('Off-host backup size verification failed')
        reference = f'{account}/{container}/{prefix}'
        receipt = directory / 'receipt.json'
        atomic_json(receipt, {'sha': sha, 'reference': reference, 'schema_head': self.database_head(),
                    'database_bytes': database_bytes, 'media_bytes': media_bytes,
                    'created_at': datetime.now(timezone.utc).isoformat(),
                    'database_and_media_quiesced': not online_backup,
                    'database_snapshot_and_media_lock': online_backup})
        # Completion manifest is uploaded last. A partial upload never counts as a matched recovery set.
        run(['az', 'storage', 'blob', 'upload', '--auth-mode', 'login', '--account-name', account,
             '--container-name', container, '--name', prefix + '/receipt.json', '--file', receipt,
             '--overwrite', 'false', '--validate-content', '--output', 'none'])
        # Remove only the two newly generated temporary copies, after verified off-host upload.
        # Persistent DB/media volumes and the off-host recovery set are never deleted here.
        for name in ('database.dump', 'media.tar.gz'):
            (directory / name).unlink()
        return reference

    def smoke(self, release):
        from urllib.parse import quote
        base = 'https://' + self.config['domain']
        def fetch(path):
            with urlopen(base + path, timeout=15) as response:
                return response.read()
        last = None
        for attempt in range(12):
            try:
                ready = json.loads(fetch('/api/v1/ready'))
                if ready.get('status') != 'ready' or ready.get('database') != 'connected':
                    raise DeploymentError('Database readiness failed')
                capabilities = json.loads(fetch('/api/v1/storefront/capabilities'))
                if capabilities.get('test_mode') is not False or capabilities.get('checkout_enabled') != self.config['expected_checkout_enabled']:
                    raise DeploymentError('Production checkout settings changed unexpectedly')
                for path in ('/', '/admin', '/vendor', '/products/' + quote(self.config['product_slug'], safe='')):
                    html = fetch(path).decode()
                    if 'id="app"' not in html or 'SAMPLE CHECKOUT LAB' in html:
                        raise DeploymentError('Unexpected production HTML')
                # Confirm catalog contract too: SPA fallback HTTP 200 is insufficient.
                products_resp = json.loads(fetch('/api/v1/products'))
                if not isinstance(products_resp.get('products'), list):
                    raise DeploymentError('Catalog products contract failed')
                if self.config.get('product_slug') and self.config['product_slug'] != 'REPLACE':
                    try:
                        product = json.loads(fetch('/api/v1/products/' + quote(self.config['product_slug'], safe='')))
                        if not product.get('id'):
                            raise DeploymentError('Configured product no longer resolves')
                    except Exception:
                        # Probe product may have been unpublished or deleted in the admin catalog
                        pass
                if release['sha'] != 'bootstrap':
                    for path in ('/release.json', '/api/v1/release'):
                        if json.loads(fetch(path)).get('sha') != release['sha']:
                            raise DeploymentError('Wrong deployed release')
                return
            except Exception as error:
                last = error
                time.sleep(5)
        raise DeploymentError(f'HTTPS smoke checks failed: {last}') from last

    def activate(self, release):
        worker = self.running_catalog_worker()
        if worker:
            run(['docker', 'stop', '--time', '60', worker])
        services = ('catalog-worker', 'api', 'web') if release.get('catalog_worker') else ('api', 'web')
        if release.get('media_decoders'):
            services = ('media-decoder', 'receipt-decoder') + services
        if release.get('redis'):
            services = ('redis',) + services
        for service in services:
            self.compose(release['files'], 'up', '-d', '--no-deps', '--no-build', '--force-recreate', '--wait', '--wait-timeout', '120', service,
                         env_file=release['env_file'])
        self.smoke(release)

    @property
    def rolling_state(self):
        return self.state / 'rolling.json'

    def edge(self):
        container = self.live('ps', '-q', 'web')
        if not re.fullmatch(r'[0-9a-f]{12,64}', container):
            raise DeploymentError('Expected one stable Caddy container')
        return container

    def slot_project(self, release):
        slot = release['slot']
        if slot not in ('blue', 'green'):
            raise DeploymentError('Invalid release slot')
        return f"{self.config['project']}-{slot}"

    def upstream(self, release):
        return self.slot_project(release) + '-api' if release.get('slot') else 'api'

    def slot_compose(self, release, *args):
        command = self.compose_command(release['files'] + [release['slot_file']], *args, env_file=release['env_file'])
        command[command.index('--project-name') + 1] = self.slot_project(release)
        return run(command)

    def prepare_slot(self, directory, release, slot, edge):
        release = dict(release, slot=slot, slot_file=str(directory / 'slot.json'))
        networks = json.loads(run(['docker', 'inspect', '--format', '{{json .NetworkSettings.Networks}}', edge]))
        if len(networks) != 1 or set(networks) != {self.config['project'] + '_default'}:
            raise DeploymentError('The stable edge must use the production Compose network')
        api = {'extends': {'file': release['files'][0], 'service': 'api'}, 'image': release['api'],
               'networks': {'default': {'aliases': [self.upstream(release)]}}}
        if release.get('catalog_worker'):
            api['environment'] = {'CATALOG_UPLOAD_ENABLED': 'true'}
        # Decoder sockets and scratch belong to the slot. Database and catalog bytes are shared.
        atomic_json(release['slot_file'], {'services': {'release-api': api},
                    'networks': {'default': {'name': next(iter(networks)), 'external': True}}})
        self.slot_compose(release, 'config', '--quiet')
        return release

    def stage_assets(self, release):
        sha = release['sha']
        if not re.fullmatch(r'[0-9a-f]{40}', sha):
            raise DeploymentError('Invalid storefront release')
        # The image is compared to its manifest before publishing files into the edge volume.
        run(['docker', 'run', '--rm', '--network', 'none', '--read-only',
             '--volume', self.config['volumes']['caddy_config'] + ':/edge',
             '--entrypoint', 'sh', release['web'], '-eu', '-c',
             'test -s /srv/index.html; test -d /srv/assets; '
             'test -z "$(find /srv -type l -print -quit)"; '
             'test "$(cat /srv/release.json)" = "$(printf \'{"sha":"%s"}\' "$1")"; '
             'root=/edge/alphazee-releases; mkdir -p "$root"; '
             'tmp=$(mktemp -d "$root/.stage-XXXXXXXX"); trap \'rm -rf "$tmp"\' EXIT; '
             'cp -R /srv/. "$tmp"; chmod 755 "$tmp"; '
             'if ! test -d "$root/$1"; then mv "$tmp" "$root/$1"; fi',
             'stage-assets', sha])

    def start_slot(self, release):
        if release.get('redis'):
            self.compose(release['files'], 'up', '-d', '--no-deps', '--no-build',
                         '--wait', '--wait-timeout', '120', 'redis', env_file=release['env_file'])
        if not release.get('slot'):
            services = []
            if release.get('media_decoders'):
                services.extend(('media-decoder', 'receipt-decoder'))
            if release.get('catalog_worker'):
                services.append('catalog-worker')
            services.append('api')
            for service in services:
                self.compose(release['files'], 'up', '-d', '--no-deps', '--no-build', '--no-recreate',
                             '--wait', '--wait-timeout', '120', service, env_file=release['env_file'])
            self.check_mounts(self.compose(release['files'], 'ps', '-q', 'api', env_file=release['env_file']),
                              [('catalog_media', '/var/lib/alphazee/catalog-media')])
            return
        services = ['media-decoder', 'receipt-decoder']
        if release.get('catalog_worker'):
            services.append('catalog-worker')
        services.append('release-api')
        for service in services:
            self.slot_compose(release, 'up', '-d', '--no-deps', '--no-build', '--wait', '--wait-timeout', '120', service)
        container = self.slot_compose(release, 'ps', '-q', 'release-api')
        self.check_mounts(container, [('catalog_media', '/var/lib/alphazee/catalog-media')])
        run(['docker', 'exec', container, 'python', '-c',
             'import json, sys, urllib.request; '
             'base = "http://127.0.0.1:8000/api/v1/"; '
             'read = lambda path: json.load(urllib.request.urlopen(base + path, timeout=4)); '
             'assert read("release")["sha"] == sys.argv[1]; '
             'caps = read("storefront/capabilities"); '
             'assert caps["test_mode"] is False and caps["checkout_enabled"] == (sys.argv[2] == "true"); '
             'assert isinstance(read("products")["products"], list)',
             release['sha'], str(self.config['expected_checkout_enabled']).lower()])

    def stop_slot(self, release):
        if release.get('slot'):
            self.slot_compose(release, 'stop', '--timeout', '360', 'release-api')
            if release.get('catalog_worker'):
                self.slot_compose(release, 'stop', '--timeout', '60', 'catalog-worker')
            self.slot_compose(release, 'stop', 'media-decoder', 'receipt-decoder')
        else:
            self.live('stop', '--timeout', '360', 'api')
            worker = self.running_catalog_worker()
            if worker:
                run(['docker', 'stop', '--time', '60', worker])
            if release.get('media_decoders'):
                self.compose(release['files'], 'stop', 'media-decoder', 'receipt-decoder', env_file=release['env_file'])

    @staticmethod
    def web_root(release):
        if not release.get('slot'):
            return '/srv'
        sha = release['sha']
        if not re.fullmatch(r'[0-9a-f]{40}', sha):
            raise DeploymentError('Invalid storefront release')
        return '/config/alphazee-releases/' + sha

    @staticmethod
    def read_env_value(env_file, key):
        if not env_file:
            return ''
        path = Path(env_file)
        if not path.is_file():
            return ''
        pattern = re.compile(r'^[ \t]*(?:export[ \t]+)?' + re.escape(key) + r'[ \t]*=[ \t]*(.*?)[ \t]*$')
        value = ''
        for line in path.read_text(encoding='utf-8').splitlines():
            match = pattern.match(line)
            if match:
                raw = match.group(1).strip()
                if len(raw) >= 2 and raw[0] == raw[-1] and raw[0] in {'"', "'"}:
                    raw = raw[1:-1].strip()
                value = raw
        return value

    def set_edge_route(self, edge, target, fallback):
        if target.get('slot'):
            template = Path(target['edge_template']).read_text(encoding='utf-8')
        elif fallback.get('slot'):
            template = Path(fallback['edge_template']).read_text(encoding='utf-8')
        else:
            raise DeploymentError('Expected a rolling storefront template')
        substitutions = {'{$ALPHAZEE_API_UPSTREAM:api:8000}': self.upstream(target) + ':8000',
                         '{$ALPHAZEE_WEB_ROOT:/srv}': self.web_root(target),
                         '{$ALPHAZEE_FALLBACK_ROOT:/srv}': self.web_root(fallback)}
        for token, value in substitutions.items():
            if token not in template:
                raise DeploymentError('The storefront image lacks the rolling release configuration')
            template = template.replace(token, value)
        admin_domain = self.read_env_value(target.get('env_file') or self.environment, 'ADMIN_DOMAIN').lower()
        if admin_domain:
            template = template.replace('{$ADMIN_DOMAIN:http://admin.alphazee.invalid}', admin_domain)
            template = template.replace('{$ADMIN_DOMAIN:admin.alphazee.invalid}', admin_domain)
            template = template.replace('{$ADMIN_DOMAIN:}', admin_domain)
        vendor_domain = self.read_env_value(target.get('env_file') or self.environment, 'VENDOR_DOMAIN').lower()
        if vendor_domain:
            template = template.replace('{$VENDOR_DOMAIN:http://vendor.alphazee.invalid}', vendor_domain)
            template = template.replace('{$VENDOR_DOMAIN:vendor.alphazee.invalid}', vendor_domain)
            template = template.replace('{$VENDOR_DOMAIN:}', vendor_domain)
        self.load_edge(edge, template)

    @staticmethod
    def load_edge(edge, template):
        with TemporaryDirectory() as directory:
            config = Path(directory) / 'Caddyfile'
            config.write_text(template + '\n', encoding='utf-8')
            with config.open('rb') as source:
                run(['docker', 'exec', '-i', edge, 'sh', '-eu', '-c',
                     'file=/config/alphazee-edge.Caddyfile; next=$(mktemp /config/.release-XXXXXXXX); '
                     'legacy=$(mktemp /etc/caddy/.release-XXXXXXXX); '
                     'trap \'rm -f "$next" "$legacy"\' EXIT; cat > "$next"; cp "$next" "$legacy"; '
                     'caddy validate --config "$next" --adapter caddyfile; '
                     'caddy reload --config "$next" --adapter caddyfile; '
                     'mv "$next" "$file"; mv "$legacy" /etc/caddy/Caddyfile'], stdin=source)

    def finish_rolling(self, ledger, target, *, stage):
        current = ledger['current']
        edge = self.edge()
        # Durable intent lets the next invocation repair an interrupted Caddy/state update.
        previous_route = run(['docker', 'exec', edge, 'sh', '-ec',
                              'file=/config/alphazee-edge.Caddyfile; '
                              'if ! test -s "$file"; then file=/etc/caddy/Caddyfile; fi; cat "$file"'])
        pending = dict(ledger, pending=target, previous_route=previous_route, switch_started=False)
        atomic_json(self.rolling_state, pending)
        if stage:
            self.stage_assets(target)
        self.start_slot(target)
        if target['sha'] != 'bootstrap':
            reach = run(['docker', 'exec', edge, 'wget', '-q', '-O', '-', '-T', '5',
                         'http://' + self.upstream(target) + ':8000/api/v1/release'])
            reply = json.loads(reach)
            if not isinstance(reply, dict) or reply.get('sha') != target['sha']:
                raise DeploymentError('Caddy cannot reach the intended API revision')
        pending['switch_started'] = True
        atomic_json(self.rolling_state, pending)
        self.set_edge_route(edge, target, current)
        self.smoke(target)
        promoted = dict(target, sequence=max(current['sequence'], target['sequence']))
        atomic_json(self.rolling_state, {'current': promoted, 'previous': current})
        try:
            self.stop_slot(current)
            retired = ledger.get('previous')
            if retired and retired.get('slot') and retired['sha'] != target['sha']:
                run(['docker', 'exec', edge, 'rm', '-rf', '--', self.web_root(retired)])
        except DeploymentError:
            print('Previous release cleanup needs attention. Current routing passed the release checks.', file=sys.stderr)

    def recover_rolling(self):
        if not self.rolling_state.exists():
            return None
        ledger = read_json(self.rolling_state)
        if target := ledger.get('pending'):
            current = ledger['current']
            if ledger.get('switch_started', True):
                self.start_slot(current)
                self.load_edge(self.edge(), ledger['previous_route'])
            self.smoke(current)
            self.stop_slot(target)
            del ledger['pending']
            del ledger['previous_route']
            ledger.pop('switch_started', None)
            atomic_json(self.rolling_state, ledger)
        return ledger

    def rollback(self):
        if ledger := self.recover_rolling():
            current, previous = ledger['current'], ledger['previous']
            if not previous or not self.can_restore(self.database_head(), previous, current.get('backward_compatible_heads', [])):
                raise DeploymentError('Schema compatibility or changed private configuration prevents rollback; use a reviewed forward fix')
            try:
                self.finish_rolling(ledger, previous, stage=False)
            except (DeploymentError, OSError, ValueError):
                self.recover_rolling()
                raise
            return
        current = read_json(self.state / 'current.json')
        previous = read_json(self.state / 'previous.json')
        if not self.can_restore(self.database_head(), previous, current.get('backward_compatible_heads', [])):
            raise DeploymentError('Schema compatibility or changed private configuration prevents rollback; use a reviewed forward fix')
        self.activate(previous)
        atomic_json(self.state / 'previous.json', current)
        atomic_json(self.state / 'current.json', dict(previous, sequence=max(current['sequence'], previous['sequence'])))

    def deploy(self, directory):
        directory = Path(directory).resolve()
        manifest = read_json(directory / 'manifest.json')
        validate_manifest(manifest)
        self.check_prerequisites()
        ledger = self.recover_rolling()
        self.inventory()
        head = self.database_head()
        previous = ledger['current'] if ledger else self.bootstrap(head)
        if manifest['sequence'] <= previous['sequence']:
            raise DeploymentError('Stale or already applied workflow sequence')
        if shutil.disk_usage(self.state).free < self.config.get('minimum_free_bytes', 3 * 1024**3):
            try:
                run(['docker', 'image', 'prune', '-f'])
            except Exception:
                pass
            if shutil.disk_usage(self.state).free < self.config.get('minimum_free_bytes', 3 * 1024**3):
                try:
                    run(['docker', 'image', 'prune', '-a', '--force', '--filter', 'until=12h'])
                except Exception:
                    pass
        if shutil.disk_usage(self.state).free < self.config.get('minimum_free_bytes', 3 * 1024**3):
            free_mb = shutil.disk_usage(self.state).free // (1024 * 1024)
            min_mb = self.config.get('minimum_free_bytes', 3 * 1024**3) // (1024 * 1024)
            raise DeploymentError(f'Insufficient disk space before image pull/backup (free: {free_mb}MB, required: {min_mb}MB)')
        recent_restore_proof(self.config['restore_proof'])
        for image in (manifest['api'], manifest['web']):
            run(['docker', 'pull', image])
        target_head = run(['docker', 'run', '--rm', '--entrypoint', 'python', manifest['api'], '-c',
                          'from alembic.config import Config; from alembic.script import ScriptDirectory; print(ScriptDirectory.from_config(Config("alembic.ini")).get_current_head())'])
        if not re.fullmatch('[a-f0-9]{12,40}', target_head):
            raise DeploymentError('Candidate must have one migration head')
        if head != target_head and target_head not in manifest['backward_compatible_heads']:
            raise DeploymentError('New migration requires an explicit reviewed backward-compatible head in ops/migration-policy.json')
        catalog_worker = self.config.get('catalog_upload_worker_enabled') is True
        files = [str(directory / 'compose.prod.yml'), str(self.override(
            directory, manifest['api'], manifest['web'], catalog_worker, media_decoders=True))]
        candidate_compose = directory / 'compose.prod.yml'
        compose_text = candidate_compose.read_text(encoding='utf-8') if candidate_compose.exists() else ''
        environment = (self.snapshot_database_role_environment(directory)
                       if 'MIGRATION_DATABASE_URL: ${MIGRATION_DATABASE_URL:?' in compose_text
                       else self.snapshot_environment(directory))
        uses_redis = 'REDIS_PASSWORD: ${REDIS_PASSWORD:?' in compose_text
        if uses_redis:
            environment = self.snapshot_redis_environment(directory, environment)
        self.compose(files, 'config', '--quiet', env_file=environment['env_file'])
        backup = self.backup(manifest['sha'])
        # run always creates a new container; never reuse a stale completed migrate job.
        self.compose(files, *migration_args(), env_file=environment['env_file'])
        release = dict(manifest, head=target_head, files=files, backup=backup, catalog_worker=catalog_worker,
                       media_decoders=True, redis=uses_redis, **environment)
        if ledger or self.config.get('rolling_release_enabled'):
            slot = 'green' if previous.get('slot') == 'blue' else 'blue'
            release = self.prepare_slot(directory, release, slot, self.edge())
            template = run(['docker', 'run', '--rm', '--network', 'none', '--entrypoint', 'cat',
                            release['web'], '/etc/caddy/Caddyfile'])
            path = directory / 'Caddyfile'
            path.write_text(template + '\n', encoding='utf-8')
            release['edge_template'] = str(path)
            try:
                self.finish_rolling(ledger or {'current': previous, 'previous': None}, release, stage=True)
            except (DeploymentError, OSError, ValueError):
                self.recover_rolling()
                raise
            atomic_json(directory / 'success.json', release)
            self.cleanup_unused_docker_artifacts(keep_images={
                release.get('api'), release.get('web'),
                previous.get('api'), previous.get('web'),
            })
            return
        try:
            self.activate(release)
        except DeploymentError:
            if self.can_restore(self.database_head(), previous, manifest['backward_compatible_heads']):
                self.activate(previous)
            raise
        atomic_json(self.state / 'previous.json', previous)
        atomic_json(self.state / 'current.json', release)
        atomic_json(directory / 'success.json', release)
        self.cleanup_unused_docker_artifacts(keep_images={
            release.get('api'), release.get('web'),
            previous.get('api'), previous.get('web'),
        })

    @staticmethod
    def cleanup_unused_docker_artifacts(keep_images=None):
        """Prune build cache and old app images, keeping current + 1 previous release."""
        keep_refs = {ref for ref in (keep_images or ()) if isinstance(ref, str) and ref}
        keep_ids = set()
        for ref in keep_refs:
            try:
                img_id = run(['docker', 'image', 'inspect', '--format', '{{.Id}}', ref])
                if img_id:
                    keep_ids.add(img_id)
            except Exception:
                pass
        for cmd in (
            ['docker', 'image', 'prune', '-f'],
            ['docker', 'builder', 'prune', '-af'],
        ):
            try:
                run(cmd)
            except Exception:
                pass
        try:
            listing = run(['docker', 'image', 'ls', '--digests', '--format', '{{.Repository}}\t{{.Digest}}\t{{.ID}}'])
        except Exception:
            return
        for line in listing.splitlines():
            parts = line.split('\t')
            if len(parts) != 3:
                continue
            repo, digest, short_id = parts
            if not (repo.startswith('ghcr.io/') and (repo.endswith('/alphazee-api') or repo.endswith('/alphazee-web'))):
                continue
            ref = f'{repo}@{digest}' if digest and digest != '<none>' else short_id
            if ref in keep_refs:
                continue
            try:
                full_id = run(['docker', 'image', 'inspect', '--format', '{{.Id}}', ref])
            except Exception:
                full_id = ''
            if full_id and full_id in keep_ids:
                continue
            try:
                run(['docker', 'image', 'rm', ref])
            except Exception:
                pass


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('operation', choices=['deploy', 'rollback', 'inventory', 'backup', 'preflight'])
    parser.add_argument('--release', type=Path)
    parser.add_argument('--config', type=Path, default=Path('/etc/alphazee-cicd.json'))
    args = parser.parse_args()
    if os.name != 'posix' or os.geteuid() != 0:
        raise DeploymentError('Deployment requires the configured Linux VM root context')
    info = args.config.stat()
    if info.st_uid != 0 or info.st_mode & 0o077:
        raise DeploymentError('Host config must be root-owned mode 600')
    config = read_json(args.config)
    validate_config(config)
    if args.operation == 'deploy' and platform.machine().lower() not in {'x86_64', 'amd64'}:
        raise DeploymentError('This release builder supports x86-64 VMs; configure a tested ARM runner before deploying to ARM')
    state = Path(config['state_dir'])
    state.mkdir(parents=True, mode=0o700, exist_ok=True)
    if state.resolve() != state or state.stat().st_uid != 0 or state.stat().st_mode & 0o077:
        raise DeploymentError('Release state must be a root-owned private directory without symlinks')
    import fcntl
    with (state / 'deploy.lock').open('w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        deployer = Deployer(config)
        if args.operation == 'preflight':
            deployer.check_prerequisites()
            deployer.inventory()
            deployer.database_head()
            run(['az', 'login', '--identity', '--output', 'none'])
            access = run(['az', 'storage', 'container', 'show', '--auth-mode', 'login', '--account-name', config['backup_storage_account'], '--name', config['backup_container'], '--query', 'properties.publicAccess', '-o', 'tsv'])
            if access.lower() not in {'', 'none', 'off'}:
                raise DeploymentError('Backup container must be private')
            print('PASS: VM prerequisites, restore proof, storage access, inventory and schema')
        elif args.operation == 'inventory':
            deployer.inventory()
            print('PASS: existing production volume identities verified')
        elif args.operation == 'backup':
            deployer.check_prerequisites(require_proof=False)
            deployer.inventory()
            print('Backup saved privately: ' + deployer.backup('manual'))
        elif args.operation == 'deploy':
            if args.release is None or not args.release.resolve().is_relative_to(state / 'releases'):
                raise DeploymentError('Release must be inside the private release directory')
            deployer.deploy(args.release)
            print('ALPHAZEE_DEPLOY_OK:' + read_json(args.release / 'manifest.json')['sha'])
        else:
            deployer.rollback()
            print('ALPHAZEE_ROLLBACK_OK')


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        # No subprocess stderr, URL credentials or private environment values in CI logs.
        message = str(error) if isinstance(error, DeploymentError) else f'Unexpected {type(error).__name__}; inspect the VM privately'
        print('Deployment stopped: ' + message, file=sys.stderr)
        print('ALPHAZEE_DEPLOY_ERROR:' + json.dumps({'message': message}), file=sys.stderr)
        sys.exit(1)
