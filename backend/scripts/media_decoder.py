"""Run one native decode per subprocess without database or storage access."""
import argparse
import json
import logging
import os
from pathlib import Path
import select
import shutil
import signal
import socket
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import BoundedSemaphore, Thread
from time import monotonic

from app.services.catalog_errors import CatalogError
from app.services.decoder_client import HEADER_BYTES, read_header, write_header, receive_file, send_file
from app.services.receipt_validation import MAX_EVIDENCE_BYTES, validate_receipt_native

LOG = logging.getLogger('media-decoder')
SOCKET = '/var/run/alphazee-decoder/decoder.sock'
SCRATCH = Path('/var/lib/alphazee-decoder')
CHILD_ENV = {'PATH': '/usr/local/bin:/usr/bin:/bin', 'PYTHONDONTWRITEBYTECODE': '1'}


def limits(role, request):
    operation = request['operation']
    if role == 'receipt':
        if operation != 'receipt':
            raise ValueError('Unexpected receipt operation')
        return MAX_EVIDENCE_BYTES, 25
    from app.services import media_storage

    if operation == 'variant' and request['variant'] in media_storage.VARIANT_SPECS:
        return media_storage.IMAGE_LIMIT, 80
    if operation == 'poster' and type(request['max_dim']) is int and 1 <= request['max_dim'] <= 1920:
        return media_storage.VIDEO_LIMIT, 130
    if operation == 'validate' and type(request['optimize']) is bool:
        kind, _, limit = media_storage.upload_type('upload' + request['extension'], None)
        if kind != request['kind']:
            raise ValueError('Unexpected file kind')
        if request['optimize']:
            return 5 * 1024**3, 1970 if kind == 'video' else 240
        return limit, 250
    raise ValueError('Unexpected decoder operation')


def execute(request, directory):
    operation = request['operation']
    source = directory / 'input'
    output = directory / 'output'
    response = {'status': 'ok'}
    try:
        if operation == 'receipt':
            with source.open('rb') as image:
                response['content_type'] = validate_receipt_native(image)
        else:
            from app.services import media_storage

        if operation == 'validate':
            metadata, extension = media_storage.validate_native(
                source, request['kind'], request['extension'],
                optimize=request['optimize'],
                gentle=bool(request.get('gentle', False)),
            )
            source.replace(output)
            response.update(metadata=metadata, extension=extension)
        elif operation == 'variant':
            media_storage.render_image_variant(source, output, request['variant'])
        elif operation == 'poster':
            if not media_storage.extract_video_poster_native(source, output, request['max_dim']):
                output.unlink(missing_ok=True)
    except CatalogError as error:
        response = dict(status='invalid', code=error.detail['code'], message=str(error), http_status=error.status)
    except (OSError, ValueError) as error:
        LOG.warning('Decode failed during %s (%s)', operation, type(error).__name__)
        response = dict(status='invalid', code='invalid_media', message='The media could not be decoded.', http_status=422)
    if response['status'] == 'ok':
        response['size'] = output.stat().st_size if output.is_file() else 0
    (directory / 'response').write_text(json.dumps(response), encoding='utf-8')


def run_child(request, directory, timeout, connection):
    with subprocess.Popen(
        [sys.executable, '-m', 'scripts.media_decoder', '--execute', str(directory), json.dumps(request)],
        env=CHILD_ENV, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        start_new_session=True,
    ) as process:
        try:
            deadline = monotonic() + timeout
            while process.poll() is None:
                remaining = deadline - monotonic()
                if remaining <= 0:
                    raise subprocess.TimeoutExpired(process.args, timeout)
                # The client sends only one request. Readability now means it closed.
                if select.select([connection], [], [], min(remaining, 0.2))[0]:
                    raise ConnectionAbortedError('Decoder client disconnected')
            if process.returncode:
                raise ValueError('Decoder subprocess failed')
        finally:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass


def handle(connection, role, slots):
    try:
        with connection.makefile('rb') as stream:
            try:
                write_header(connection, {'status': 'ready'})
                if not (request := read_request(stream)):
                    return
                limit, timeout = limits(role, request)
                size = request['size']
                if type(size) is not int or not 0 < size <= limit:
                    write_header(connection, dict(status='invalid', code='invalid_upload_size',
                                                  message='The file is empty or exceeds the size limit.', http_status=413))
                    return
                if role == 'catalog' and shutil.disk_usage(SCRATCH).free < size + 384 * 1024**2:
                    raise ValueError('Insufficient decoder scratch space')
                with TemporaryDirectory(prefix='job-', dir=SCRATCH) as path:
                    directory = Path(path)
                    with (directory / 'input').open('xb') as destination:
                        receive_file(stream, destination, size)
                    run_child(request, directory, timeout, connection)
                    with (directory / 'response').open('rb') as result:
                        data = result.read(HEADER_BYTES)
                    response = json.loads(data)
                    write_header(connection, response)
                    if response.get('status') == 'ok' and response['size']:
                        with (directory / 'output').open('rb') as output:
                            send_file(connection, output, response['size'])
            except (CatalogError, KeyError, OSError, TypeError, ValueError, RecursionError, subprocess.TimeoutExpired) as error:
                LOG.warning('Decoder request ended (%s)', type(error).__name__)
    finally:
        slots.release()
        connection.close()


def read_request(stream):
    # Health checks close after the handshake. Read a framed request only if the client sends one.
    if not stream.peek(1):
        return None
    return read_header(stream)


def serve(role):
    os.umask(0o077)
    Path(SOCKET).unlink(missing_ok=True)
    for stale_job in SCRATCH.glob('job-*'):
        if stale_job.is_dir() and not stale_job.is_symlink():
            shutil.rmtree(stale_job)
    slots = BoundedSemaphore(2 if role == 'receipt' else 1)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
        listener.bind(SOCKET)
        listener.listen(8)
        while True:
            connection, _ = listener.accept()
            connection.settimeout(60)
            if slots.acquire(blocking=False):
                Thread(target=handle, args=(connection, role, slots), daemon=True).start()
            else:
                with connection:
                    connection.settimeout(0.5)
                    try:
                        write_header(connection, {'status': 'busy'})
                    except OSError:
                        pass


def health():
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
        connection.settimeout(2)
        connection.connect(SOCKET)
        with connection.makefile('rb') as stream:
            if read_header(stream).get('status') not in ('ready', 'busy'):
                raise SystemExit(1)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--serve', choices=['catalog', 'receipt'])
    mode.add_argument('--execute', nargs=2, metavar=('DIRECTORY', 'REQUEST'))
    mode.add_argument('--health', action='store_true')
    args = parser.parse_args()
    if args.serve:
        serve(args.serve)
    elif args.execute:
        execute(json.loads(args.execute[1]), Path(args.execute[0]))
    else:
        health()
