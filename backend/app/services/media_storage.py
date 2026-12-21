"""Bounded validation and generated filesystem paths for public catalog media."""
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import uuid
import warnings
from functools import lru_cache
from io import BytesIO

from app.config import settings
from app.services.catalog_errors import CatalogError
from app.services.decoder_client import decode, decoder_socket, receive_output

IMAGE_LIMIT = 100 * 1024 * 1024
VIDEO_LIMIT = 250 * 1024 * 1024
BODY_LIMIT = VIDEO_LIMIT + 10 * 1024 * 1024
PIXEL_LIMIT = 150_000_000
ALLOWED_IMAGE_FORMATS = {'JPEG', 'PNG', 'WEBP', 'HEIF', 'TIFF', 'DNG', 'MPO'}
ALLOWED_FORMATS_BY_EXT = {
    '.jpg': {'JPEG', 'MPO', 'HEIF'},
    '.jpeg': {'JPEG', 'MPO', 'HEIF'},
    '.png': {'PNG'},
    '.webp': {'WEBP'},
    '.heic': {'HEIF', 'JPEG'},
    '.heif': {'HEIF', 'JPEG'},
    '.dng': {'TIFF', 'DNG'},
}
MAX_WEB_DIM = 4096

TYPES = {
    '.jpg': ('image/jpeg', 'JPEG'),
    '.jpeg': ('image/jpeg', 'JPEG'),
    '.png': ('image/png', 'PNG'),
    '.webp': ('image/webp', 'WEBP'),
    '.heic': ('image/heic', 'HEIF'),
    '.heif': ('image/heif', 'HEIF'),
    '.dng': ('image/x-adobe-dng', ('TIFF', 'DNG')),
    '.mp4': ('video/mp4', ('h264', 'hevc', 'av1', 'vp9', 'dvhe', 'dvh1', 'mpeg4')),
    '.mov': ('video/quicktime', ('h264', 'hevc', 'mov', 'prores', 'dnxhd', 'dvhe', 'dvh1', 'mjpeg')),
    '.webm': ('video/webm', ('vp8', 'vp9', 'av1')),
}

CONTENT_TYPE_ALIASES = {
    '.jpg': {'image/jpeg', 'image/pjpeg', 'image/heic', 'image/heif', 'application/octet-stream'},
    '.jpeg': {'image/jpeg', 'image/pjpeg', 'image/heic', 'image/heif', 'application/octet-stream'},
    '.png': {'image/png', 'application/octet-stream'},
    '.webp': {'image/webp', 'application/octet-stream'},
    '.heic': {'image/heic', 'image/heif', 'image/jpeg', 'application/octet-stream'},
    '.heif': {'image/heif', 'image/heic', 'image/jpeg', 'application/octet-stream'},
    '.dng': {'image/x-adobe-dng', 'image/dng', 'image/tiff', 'application/octet-stream'},
    '.mp4': {'video/mp4', 'video/x-m4v', 'video/quicktime', 'application/octet-stream'},
    '.mov': {'video/quicktime', 'video/mp4', 'video/x-m4v', 'application/octet-stream'},
    '.webm': {'video/webm', 'video/x-matroska', 'application/octet-stream'},
}

HEIF_MIME_TYPES = {'image/heic-sequence', 'image/heif-sequence', 'image/x-heic', 'image/x-heif'}
QUICKTIME_MIME_TYPES = {'video/x-quicktime', 'video/mov', 'video/x-mov'}


@lru_cache(maxsize=1)
def load_pillow():
    from PIL import Image, ImageCms, ImageOps, UnidentifiedImageError

    Image.MAX_IMAGE_PIXELS = 250_000_000
    try:
        import pillow_heif
        pillow_heif.register_heif_opener()
    except ImportError:
        pass
    return Image, ImageCms, ImageOps, UnidentifiedImageError


def low_priority_cmd(command: list[str]) -> list[str]:
    """Prefix CPU/IO intensive tasks with lowest scheduling priority on POSIX."""
    if os.name != 'nt':
        prefix = []
        if shutil.which('nice'):
            prefix.extend(['nice', '-n', '19'])
        if shutil.which('ionice'):
            prefix.extend(['ionice', '-c', '3'])
        return prefix + command
    return command


def paths():
    root = settings.catalog_media_root.expanduser().resolve()
    root.mkdir(parents=True, exist_ok=True)
    for name in ('staging', 'objects', 'queue', 'trash'):
        directory = root / name
        if directory.is_symlink():
            raise RuntimeError('Media directories must not be symlinks')
        directory.mkdir(exist_ok=True)
        if directory.resolve().parent != root:
            raise RuntimeError('Unsafe media directory')
    return root / 'staging', root / 'objects'


def queue_dir():
    root = settings.catalog_media_root.expanduser().resolve()
    qdir = root / 'queue'
    if qdir.is_symlink():
        raise RuntimeError('Media directories must not be symlinks')
    qdir.mkdir(parents=True, exist_ok=True)
    if qdir.resolve().parent != root:
        raise RuntimeError('Unsafe media directory')
    return qdir


def queue_path(job_id: str, extension: str):
    if not re.fullmatch(r'[a-f0-9]{32}', job_id):
        raise CatalogError('invalid_storage_key', 'Invalid queue job ID', 400)
    ext = extension.lower()
    if ext not in TYPES:
        raise CatalogError('unsupported_media', 'Unsupported media extension', 400)
    qdir = queue_dir()
    path = qdir / f'{job_id}{ext}'
    if path.is_symlink() or path.resolve().parent != qdir:
        raise CatalogError('invalid_storage_key', 'Unsafe queue path', 400)
    return path


def object_path(key):
    if not re.fullmatch(r'[a-f0-9]{32}\.(jpg|png|webp|mp4|webm)', key):
        raise CatalogError('invalid_storage_key', 'Invalid media key', 404)
    _, objects = paths()
    path = objects / key
    if path.is_symlink() or path.resolve().parent != objects:
        raise CatalogError('invalid_storage_key', 'Unsafe media path', 404)
    return path


def trash_dir():
    root = settings.catalog_media_root.expanduser().resolve()
    tdir = root / 'trash'
    if tdir.is_symlink():
        raise RuntimeError('Media directories must not be symlinks')
    tdir.mkdir(parents=True, exist_ok=True)
    if tdir.resolve().parent != root:
        raise RuntimeError('Unsafe media directory')
    return tdir


def trash_path(key):
    if not re.fullmatch(r'[a-f0-9]{32}\.(jpg|jpeg|png|webp|heic|heif|dng|mp4|mov|webm)', key):
        raise CatalogError('invalid_storage_key', 'Invalid media key', 404)
    tdir = trash_dir()
    path = tdir / key
    if path.is_symlink() or path.resolve().parent != tdir:
        raise CatalogError('invalid_storage_key', 'Unsafe media path', 404)
    return path


VARIANT_SPECS = {
    'thumb': {'max_dim': 300, 'quality': 80, 'method': 4},
    'card': {'max_dim': 800, 'quality': 82, 'method': 4},
    'stage': {'max_dim': 1600, 'quality': 85, 'method': 4},
    'full': {'max_dim': 1600, 'quality': 85, 'method': 4},
    'zoom': {'max_dim': 2560, 'quality': 88, 'method': 4},
}


def variants_dir():
    root = settings.catalog_media_root.expanduser().resolve()
    vdir = root / 'variants'
    if vdir.is_symlink():
        raise RuntimeError('Media directories must not be symlinks')
    vdir.mkdir(parents=True, exist_ok=True)
    if vdir.resolve().parent != root:
        raise RuntimeError('Unsafe media directory')
    return vdir


def variant_path(key, variant):
    if variant not in VARIANT_SPECS:
        raise CatalogError('invalid_variant', 'Invalid image variant requested', 400)
    stem = Path(key).stem
    if not re.fullmatch(r'[a-f0-9]{32}', stem):
        raise CatalogError('invalid_storage_key', 'Invalid media key', 404)
    vdir = variants_dir()
    path = vdir / f'{stem}_{variant}.webp'
    if path.is_symlink() or path.resolve().parent != vdir:
        raise CatalogError('invalid_storage_key', 'Unsafe media path', 404)
    return path


def ensure_image_variant(key, variant):
    target = variant_path(key, variant)
    if target.is_file():
        return target
    src = object_path(key)
    if not src.is_file():
        raise CatalogError('media_not_found', 'Master media file not found', 404)
    tmp = target.with_name(f'{target.stem}_{uuid.uuid4().hex}.tmp')
    try:
        prepare_image_variant(src, tmp, variant)
        os.replace(tmp, target)
        return target
    finally:
        tmp.unlink(missing_ok=True)


def prepare_image_variant(src, target, variant):
    try:
        if socket_path := decoder_socket('catalog'):
            with src.open('rb') as source, decode(socket_path, source, src.stat().st_size,
                                                   'variant', 90, variant=variant) as (response, stream):
                receive_output(stream, target, response['size'], IMAGE_LIMIT)
                with target.open('rb') as output:
                    header = output.read(12)
                if header[:4] != b'RIFF' or header[8:] != b'WEBP':
                    raise ValueError('Invalid WebP rendition')
        else:
            render_image_variant(src, target, variant)
    except CatalogError:
        raise
    except Exception as error:
        raise CatalogError('variant_generation_failed', 'Could not generate image variant', 500) from error


def render_image_variant(src, target, variant):
    Image, _, ImageOps, _ = load_pillow()
    spec = VARIANT_SPECS[variant]
    max_dim = spec['max_dim']
    with warnings.catch_warnings():
        warnings.simplefilter('error', Image.DecompressionBombWarning)
        with Image.open(src) as img:
            img.load()
            clean = ImageOps.exif_transpose(img)
            alpha = clean.mode in ('RGBA', 'LA') or (clean.mode == 'P' and 'transparency' in clean.info)
            clean = clean.convert('RGBA' if alpha else 'RGB')
            clean.thumbnail((max_dim, max_dim), Image.Resampling.LANCZOS)
            clean.save(target, format='WEBP', quality=spec['quality'], method=spec.get('method', 4))
        with Image.open(target, formats=['WEBP']) as rendition:
            rendition.load()


def delete_variants(key):
    stem = Path(key).stem
    if not re.fullmatch(r'[a-f0-9]{32}', stem):
        return
    vdir = variants_dir()
    for variant in VARIANT_SPECS:
        vfile = vdir / f'{stem}_{variant}.webp'
        if vfile.is_file():
            vfile.unlink(missing_ok=True)


def extract_video_poster(video_path: Path, poster_path: Path, max_dim: int = 1600) -> bool:
    if not (socket_path := decoder_socket('catalog')):
        return extract_video_poster_native(video_path, poster_path, max_dim)
    tmp = poster_path.with_name(f'{uuid.uuid4().hex}.clean')
    try:
        with video_path.open('rb') as source, decode(socket_path, source, video_path.stat().st_size,
                                                      'poster', 145, max_dim=max_dim) as (response, stream):
            if response['size'] == 0:
                return False
            receive_output(stream, tmp, response['size'], IMAGE_LIMIT)
            with tmp.open('rb') as output:
                if output.read(2) != b'\xff\xd8':
                    raise ValueError('Invalid JPEG poster')
        os.replace(tmp, poster_path)
        return True
    finally:
        tmp.unlink(missing_ok=True)


def extract_video_poster_native(video_path: Path, poster_path: Path, max_dim: int) -> bool:
    """Extract a representative frame from video as high-quality JPEG poster."""
    scale = (f"scale=w='min({max_dim},iw)':h='min({max_dim},ih)':"
             'force_original_aspect_ratio=decrease:force_divisible_by=2:out_color_matrix=bt709')
    for timestamp in ('0.0', '0.5'):
        cmd = low_priority_cmd([
            'ffmpeg', '-y', '-v', 'error', '-nostdin', '-threads', '2', '-filter_threads', '2',
            '-protocol_whitelist', 'file,pipe', '-format_whitelist', 'mov,mp4,matroska,webm',
            '-i', str(video_path),
            '-ss', timestamp,
            '-map', '0:v:0',
            '-dn', '-sn',
            '-frames:v', '1',
            '-vf', scale + ',format=yuvj420p',
            '-f', 'image2', '-update', '1',
            '-c:v', 'mjpeg', '-threads:v', '2',
            str(poster_path)
        ])
        try:
            kwargs = {}
            if os.name == 'nt':
                kwargs['creationflags'] = subprocess.CREATE_NO_WINDOW
            subprocess.run(
                cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                timeout=settings.media_probe_timeout, check=True, **kwargs
            )
            if poster_path.is_file() and poster_path.stat().st_size > 0:
                return True
        except Exception:
            continue
    return False


def upload_type(filename, declared_type):
    # Filename is a display label, never a storage path. Reject path/control input.
    if not filename or len(filename) > 200 or re.search(r'[\\/\x00-\x1f\x7f]', filename):
        raise CatalogError('invalid_filename', 'Use a simple filename without paths')
    extension = Path(filename).suffix.lower()
    if extension not in TYPES:
        raise CatalogError('unsupported_media', 'Upload JPEG, PNG, WebP, HEIC, ProRAW DNG, MP4, MOV, or WebM')
    allowed = CONTENT_TYPE_ALIASES.get(extension, {TYPES[extension][0]})
    if extension in ('.heic', '.heif', '.jpg', '.jpeg'):
        allowed = allowed | HEIF_MIME_TYPES
    if extension in ('.mov', '.mp4'):
        allowed = allowed | QUICKTIME_MIME_TYPES
    declared_type = (declared_type or '').split(';', 1)[0].strip().lower()
    if declared_type and declared_type not in allowed and declared_type != 'application/octet-stream':
        raise CatalogError('unsupported_media', 'The file type reported by your device does not match the filename. Select the original camera file again.')
    kind = 'image' if extension not in {'.mp4', '.webm', '.mov'} else 'video'
    return kind, extension, IMAGE_LIMIT if kind == 'image' else VIDEO_LIMIT


def _probe(command, timeout):
    try:
        kwargs = {}
        if os.name == 'nt':
            kwargs['creationflags'] = subprocess.CREATE_NO_WINDOW
        result = subprocess.run(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, timeout=timeout, check=True, **kwargs)
        return result.stdout
    except FileNotFoundError:
        raise CatalogError('video_validator_unavailable', 'Video validation requires ffmpeg and ffprobe. Use the Docker API.', 503) from None
    except subprocess.TimeoutExpired:
        raise CatalogError('video_processing_timeout', 'Video processing timed out. Trim the clip and upload it again.') from None
    except subprocess.CalledProcessError:
        raise CatalogError('invalid_video', 'The video could not be decoded. Try exporting a fresh copy from Photos.') from None


def validate(path: Path, kind, extension, *, optimize=True, gentle=False):
    if not (socket_path := decoder_socket('catalog')):
        return validate_native(path, kind, extension, optimize=optimize, gentle=gentle)
    limit = IMAGE_LIMIT if kind == 'image' else VIDEO_LIMIT
    tmp = path.with_name(f'{uuid.uuid4().hex}.clean')
    try:
        with path.open('rb') as source, decode(socket_path, source, path.stat().st_size,
                'validate', 2000 if optimize and kind == 'video' else 270,
                kind=kind, extension=extension, optimize=optimize) as (response, stream):
            metadata = {key: response['metadata'][key] for key in
                        ('kind', 'content_type', 'width', 'height', 'duration_ms', 'checksum', 'byte_size')}
            output_extension = response['extension']
            allowed_extensions = {'.jpg', '.png', '.webp'} if kind == 'image' else {'.mp4', '.webm'}
            if (metadata['kind'] != kind or output_extension not in allowed_extensions
                    or metadata['content_type'] != TYPES[output_extension][0]
                    or any(type(metadata[key]) is not int or metadata[key] < 1 for key in ('width', 'height'))
                    or metadata['width'] * metadata['height'] > PIXEL_LIMIT
                    or (kind == 'image' and metadata['duration_ms'] is not None)
                    or (kind == 'video' and (type(metadata['duration_ms']) is not int
                                             or not 1 <= metadata['duration_ms'] <= 120_000))
                    or not re.fullmatch(r'[a-f0-9]{64}', metadata['checksum'])):
                raise ValueError('Invalid normalized metadata')
            receive_output(stream, tmp, metadata['byte_size'], limit, metadata['checksum'])
        os.replace(tmp, path)
        return metadata, output_extension
    finally:
        tmp.unlink(missing_ok=True)


def validate_native(path: Path, kind, extension, *, optimize=True, gentle=False):
    Image, ImageCms, ImageOps, UnidentifiedImageError = load_pillow()
    content_type, expected = TYPES[extension]
    orig_file_bytes = path.stat().st_size
    try:
        if kind == 'image':
            with warnings.catch_warnings():
                warnings.simplefilter('ignore', Image.DecompressionBombWarning)
                with Image.open(path) as image:
                    detected_format = image.format
                    allowed_for_ext = ALLOWED_FORMATS_BY_EXT.get(extension, ALLOWED_IMAGE_FORMATS)
                    if detected_format not in allowed_for_ext or image.width * image.height > PIXEL_LIMIT:
                        raise CatalogError('invalid_image', f'Image content/type must match and stay under {PIXEL_LIMIT // 1_000_000} megapixels')
                    image.verify()
                with Image.open(path) as image:
                    # Decode the primary HEIF still or the first frame of other formats.
                    # Saving a single frame below discards alternate frames and animation.
                    image.load()
                    clean = ImageOps.exif_transpose(image)
                    max_dim = 2560 if optimize else MAX_WEB_DIM
                    if max(clean.width, clean.height) > max_dim:
                        clean.thumbnail((max_dim, max_dim), Image.Resampling.LANCZOS)
                    width, height = clean.size

                    if optimize:
                        mode = 'RGBA' if ('A' in clean.getbands() or 'transparency' in clean.info) else 'RGB'
                        profile = clean.info.get('icc_profile')
                        if profile:
                            if clean.mode in ('P', 'LA', 'L', '1'):
                                clean = clean.convert(mode)
                            clean = ImageCms.profileToProfile(clean, BytesIO(profile), ImageCms.createProfile('sRGB'), outputMode=mode)
                        else:
                            clean = clean.convert(mode)
                        save_format, out_extension, out_content_type = 'WEBP', '.webp', 'image/webp'
                        save_kwargs = {'quality': 88, 'method': 6}
                    elif detected_format == 'PNG':
                        if clean.mode not in ('RGB', 'RGBA'):
                            clean = clean.convert('RGBA' if 'transparency' in clean.info else 'RGB')
                        save_format = 'PNG'
                        out_extension = '.png'
                        out_content_type = 'image/png'
                        save_kwargs = {}
                    elif detected_format == 'WEBP':
                        if clean.mode not in ('RGB', 'RGBA'):
                            clean = clean.convert('RGBA' if 'transparency' in clean.info else 'RGB')
                        save_format = 'WEBP'
                        out_extension = '.webp'
                        out_content_type = 'image/webp'
                        save_kwargs = {'quality': 92, 'method': 6}
                    else:
                        clean = clean.convert('RGB')
                        save_format = 'JPEG'
                        out_extension = '.jpg'
                        out_content_type = 'image/jpeg'
                        save_kwargs = {'quality': 95}

                    clean.info.clear()
                    normalized = path.with_suffix('.clean')
                    try:
                        clean.save(normalized, format=save_format, **save_kwargs)
                        if optimize and normalized.stat().st_size >= orig_file_bytes:
                            if detected_format == 'JPEG' and max(width, height) <= 2560:
                                clean.convert('RGB').save(normalized, format='JPEG', quality=88, optimize=True)
                                out_extension, out_content_type = '.jpg', 'image/jpeg'
                            elif detected_format == 'WEBP':
                                clean.save(normalized, format='WEBP', quality=82, method=6)
                        if optimize:
                            with Image.open(normalized) as rendition:
                                rendition.load()
                        if normalized.stat().st_size > IMAGE_LIMIT:
                            raise CatalogError('media_too_large', f'Validated image exceeds {IMAGE_LIMIT // (1024 * 1024)} MiB', 413)
                        # Multi-frame decoders can retain the source handle after load().
                        image.close()
                        os.replace(normalized, path)
                    finally:
                        normalized.unlink(missing_ok=True)
            duration_ms = None
            extension = out_extension
            content_type = out_content_type
        else:
            output = _probe(['ffprobe', '-v', 'error', '-protocol_whitelist', 'file,pipe',
                '-format_whitelist', 'mov,mp4,matroska,webm', '-show_format', '-show_streams', '-of', 'json', str(path)], settings.media_probe_timeout)
            data = json.loads(output)
            streams = data.get('streams', [])
            video_streams = [s for s in streams if s.get('codec_type') == 'video'
                             and not s.get('disposition', {}).get('attached_pic')]
            if not video_streams:
                raise CatalogError('invalid_video', 'Provide at least one valid video stream')

            # Pick primary video stream (highest resolution)
            stream = max(video_streams, key=lambda s: int(s.get('width', 0)) * int(s.get('height', 0)))
            audio_streams = [s for s in streams if s.get('codec_type') == 'audio']

            codec = stream.get('codec_name', '').lower()
            expected_codecs = expected if isinstance(expected, tuple) else (expected,)
            valid_codecs = {'h264', 'hevc', 'mov', 'prores', 'dnxhd', 'dvhe', 'dvh1', 'vp8', 'vp9', 'av1', 'mjpeg', 'mpeg4'}
            if codec not in expected_codecs and codec not in valid_codecs:
                raise CatalogError('invalid_video', 'Container and codec must match the chosen file type')

            with path.open('rb') as source: header = source.read(4096)
            if extension == '.webm' and b'\x42\x82\x84webm' not in header:
                raise CatalogError('invalid_video', 'Expected a WebM container')
            if extension in ('.mp4', '.mov') and not any(k in header[:64] for k in (b'ftyp', b'moov', b'wide', b'mdat', b'free', b'skip')):
                raise CatalogError('invalid_video', 'Expected an MP4 or QuickTime MOV container with supported brand')

            width, height = int(stream.get('width', 0)), int(stream.get('height', 0))
            duration = float(data.get('format', {}).get('duration') or stream.get('duration') or 0)
            if not math.isfinite(duration) or duration <= 0:
                raise CatalogError('invalid_video', 'The video has no readable duration. Try exporting it again from Photos.')
            if duration > 120:
                raise CatalogError('video_too_long', 'Catalog videos can be up to 2 minutes. Trim the video in Photos and upload it again.')
            if width <= 0 or height <= 0 or width * height > PIXEL_LIMIT:
                raise CatalogError('invalid_video', f'Video dimensions must be valid and under {PIXEL_LIMIT // 1_000_000} megapixels')

            color_trc = stream.get('color_trc', '')
            is_hdr = color_trc in ('arib-std-b67', 'smpte2084')
            is_oversized = (width > 1920 or height > 1920)
            needs_transcode = optimize or (extension == '.mov') or (codec in ('hevc', 'prores', 'dvhe', 'dvh1')) or is_hdr or is_oversized
            ffmpeg_threads = '1' if gentle else '2'

            if needs_transcode:
                normalized = path.with_suffix('.transcoded.mp4')
                video_idx = stream.get('index', 0)
                transcode_cmd = low_priority_cmd([
                    'ffmpeg', '-y', '-v', 'error', '-nostdin', '-threads', ffmpeg_threads, '-filter_threads', ffmpeg_threads,
                    '-protocol_whitelist', 'file,pipe', '-format_whitelist', 'mov,mp4,matroska,webm',
                    '-i', str(path),
                    '-map', f'0:{video_idx}',
                ])
                if audio_streams:
                    audio_idx = audio_streams[0].get('index', 1)
                    transcode_cmd.extend(['-map', f'0:{audio_idx}'])
                transcode_cmd.extend(['-dn', '-sn'])
                scale = "scale=w='min(1920,iw)':h='min(1920,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos"
                if is_hdr:
                    filters = [scale, 'zscale=t=linear:npl=100', 'format=gbrpf32le', 'zscale=p=bt709',
                               'tonemap=tonemap=mobius', 'zscale=t=bt709:m=bt709:r=tv']
                else:
                    filters = [scale + ':out_color_matrix=bt709']
                filters.append('format=yuv420p')
                transcode_cmd.extend([
                    '-vf', ','.join(filters), '-fpsmax', '30',
                    '-c:v', 'libx264', '-threads:v', ffmpeg_threads, '-preset', 'medium', '-crf', '20',
                    '-maxrate', '3.5M', '-bufsize', '7M',
                    '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709',
                    '-c:a', 'aac', '-b:a', '128k',
                    '-movflags', '+faststart', '-map_metadata', '-1', '-map_chapters', '-1',
                    str(normalized)
                ])
                try:
                    _probe(transcode_cmd, 1800 if optimize else max(settings.media_decode_timeout, 120))
                    if normalized.stat().st_size > VIDEO_LIMIT:
                        raise CatalogError('media_too_large', f'Transcoded video exceeds {VIDEO_LIMIT // (1024 * 1024)} MiB', 413)
                    os.replace(normalized, path)
                    extension = '.mp4'
                    content_type = 'video/mp4'
                    reprobe_out = _probe(['ffprobe', '-v', 'error', '-protocol_whitelist', 'file,pipe',
                        '-format_whitelist', 'mov,mp4,matroska,webm', '-show_format', '-show_streams',
                        '-of', 'json', str(path)], settings.media_probe_timeout)
                    reprobe_data = json.loads(reprobe_out)
                    v_stream = [s for s in reprobe_data.get('streams', []) if s.get('codec_type') == 'video'][0]
                    width, height = int(v_stream['width']), int(v_stream['height'])
                    output_duration = float(reprobe_data.get('format', {}).get('duration') or v_stream.get('duration') or 0)
                    if optimize and (v_stream.get('codec_name') != 'h264' or not math.isfinite(output_duration)
                                     or output_duration <= 0 or abs(output_duration - duration) > max(0.5, duration * 0.01)):
                        raise CatalogError('invalid_rendition', 'The encoded video did not pass verification')
                    # Encoding may round the last frame beyond the source limit.
                    duration = min(120, output_duration or duration)
                finally:
                    normalized.unlink(missing_ok=True)
            else:
                _probe(low_priority_cmd(['ffmpeg', '-v', 'error', '-xerror', '-nostdin', '-threads', '2',
                                         '-protocol_whitelist', 'file,pipe',
                                         '-format_whitelist', 'mov,mp4,matroska,webm',
                                         '-i', str(path), '-map', f"0:{stream.get('index', 0)}", '-f', 'null', '-']), settings.media_decode_timeout)
                content_type = TYPES[extension][0]
                if isinstance(content_type, tuple):
                    content_type = content_type[0]

            duration_ms = max(1, math.ceil(duration * 1000))

        digest = hashlib.sha256()
        with path.open('rb') as source:
            for chunk in iter(lambda: source.read(1024 * 1024), b''): digest.update(chunk)
        return dict(kind=kind, content_type=content_type, width=width, height=height,
                    duration_ms=duration_ms, checksum=digest.hexdigest(), byte_size=path.stat().st_size), extension
    except CatalogError:
        raise
    except (UnidentifiedImageError, OSError, ValueError, KeyError, ImageCms.PyCMSError, Image.DecompressionBombError, Image.DecompressionBombWarning):
        raise CatalogError('invalid_media', 'Media is corrupt, oversized or does not match its declared type') from None
