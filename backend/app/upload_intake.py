"""Bound multipart intake independently for catalog media and payment proofs."""
import re

from anyio import Semaphore, WouldBlock, current_time, fail_after
from starlette.exceptions import HTTPException
from starlette.responses import JSONResponse

from app.config import settings
from app.services import media_storage
from app.services.receipt_validation import MAX_EVIDENCE_BYTES

RECEIPT_BODY_LIMIT = MAX_EVIDENCE_BYTES + 65536
RECEIPT_PATH = re.compile(r'/api/v1/orders/[^/]+/receipt-file/?')


class UploadIntakeMiddleware:
    def __init__(self, app):
        self.app = app
        self.catalog = Semaphore(2)
        self.receipts = Semaphore(2)

    async def __call__(self, scope, receive, send):
        if scope['type'] != 'http' or scope['method'] != 'POST':
            return await self.app(scope, receive, send)
        path = scope['path']
        if path.rstrip('/') in ('/api/v1/admin/media', '/api/v1/admin/media/queue'):
            slots, limit, duration = self.catalog, media_storage.BODY_LIMIT, 900
        elif RECEIPT_PATH.fullmatch(path):
            slots, limit, duration = self.receipts, RECEIPT_BODY_LIMIT, 120
        else:
            return await self.app(scope, receive, send)

        headers = dict(scope.get('headers', []))
        try:
            length = int(headers.get(b'content-length', b'0'))
        except ValueError:
            length = -1
        if not 0 <= length <= limit:
            error = JSONResponse({'detail': 'Upload exceeds the request size limit.'}, status_code=413)
            return await error(scope, receive, send)
        try:
            slots.acquire_nowait()
        except WouldBlock:
            busy = JSONResponse({'detail': {'code': 'upload_busy', 'message': 'Upload capacity is busy. Retry shortly.'}},
                                status_code=503, headers={'Retry-After': '2'})
            return await busy(scope, receive, send)

        deadline = current_time() + duration
        size = 0

        async def bounded_receive():
            nonlocal size
            try:
                remaining = deadline - current_time()
                if remaining <= 0:
                    raise TimeoutError
                with fail_after(min(settings.upload_body_idle_timeout_seconds, remaining)):
                    message = await receive()
            except TimeoutError:
                raise HTTPException(408, 'Upload timed out. Retry with the original file.') from None
            size += len(message.get('body', b''))
            if size > limit:
                raise HTTPException(413, 'Upload exceeds the request size limit.')
            return message

        try:
            await self.app(scope, bounded_receive, send)
        finally:
            slots.release()
