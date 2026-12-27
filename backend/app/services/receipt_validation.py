"""Receipt media validation shared with the isolated decoder."""
from app.services.catalog_errors import CatalogError

MAX_EVIDENCE_BYTES = 8 * 1024 * 1024
FORMATS = {'JPEG': 'image/jpeg', 'PNG': 'image/png', 'WEBP': 'image/webp'}
INVALID_PROOF = 'Choose a valid, single-image PNG, JPEG, or WebP payment proof.'


def validate_receipt_native(source):
    from PIL import Image

    try:
        with Image.open(source, formats=list(FORMATS)) as image:
            if image.width * image.height > 24_000_000 or getattr(image, 'n_frames', 1) != 1:
                raise ValueError('Unsupported evidence dimensions or frames')
            image.verify()
            content_type = FORMATS[image.format]
        source.seek(0)
        with Image.open(source, formats=list(FORMATS)) as image:
            image.load()
    except (OSError, SyntaxError, ValueError, Image.DecompressionBombError):
        raise CatalogError('invalid_receipt', INVALID_PROOF) from None
    return content_type
